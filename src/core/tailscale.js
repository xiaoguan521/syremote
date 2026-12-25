'use strict';

/**
 * Pure helpers around the Tailscale CLI.
 *
 * SyRemote bundles its own tailscaled + tailscale CLI and always talks to the
 * bundled daemon through a dedicated socket, so it never hijacks an existing
 * official Tailscale installation. Everything in this module is side-effect
 * free and unit-tested; process execution lives in the Electron main process.
 */

const HOST_LOCAL_PORT = 17581; // tailremote host HTTP backend on 127.0.0.1
const SERVE_PORTS = [443, 7443]; // 443 primary (bare domain), 7443 compat

function trimDnsName(name) {
  return typeof name === 'string' ? name.replace(/\.+$/, '') : '';
}

function parseNode(node) {
  if (!node || typeof node !== 'object') return null;
  const dnsName = trimDnsName(node.DNSName);
  const ips = Array.isArray(node.TailscaleIPs) ? node.TailscaleIPs.slice() : [];
  const ipv4 = ips.find((ip) => ip.includes('.')) || '';
  const ipv6 = ips.find((ip) => ip.includes(':')) || '';
  const curAddr = typeof node.CurAddr === 'string' ? node.CurAddr.trim() : '';
  const relay = typeof node.Relay === 'string' ? node.Relay.trim() : '';
  // In Tailscale status --json, Relay is the peer's home DERP region (usually
  // populated even on direct P2P links); CurAddr non-empty indicates direct UDP.
  const isDirect = Boolean(curAddr);
  const rxBytes = Number.isFinite(node.RxBytes) && node.RxBytes >= 0 ? node.RxBytes : 0;
  const txBytes = Number.isFinite(node.TxBytes) && node.TxBytes >= 0 ? node.TxBytes : 0;
  return {
    id: node.ID || '',
    hostName: node.HostName || dnsName.split('.')[0] || '',
    dnsName,
    os: node.OS || '',
    online: node.Online === true,
    active: node.Active === true,
    ips,
    ipv4,
    ipv6,
    relay,
    curAddr,
    isDirect,
    rxBytes,
    txBytes,
    lastSeen: node.LastSeen || '',
    exitNodeOption: node.ExitNodeOption === true,
    exitNode: node.ExitNode === true,
  };
}

/** Parse `tailscale status --json` output (object or JSON string). */
function parseStatus(input) {
  const data = typeof input === 'string' ? JSON.parse(input) : input;
  if (!data || typeof data !== 'object') {
    throw new Error('Unexpected tailscale status output');
  }
  const peers = Object.values(data.Peer || {})
    .map(parseNode)
    .filter(Boolean)
    .sort((a, b) => Number(b.online) - Number(a.online) || a.hostName.localeCompare(b.hostName));
  return {
    backendState: data.BackendState || '',
    self: parseNode(data.Self),
    peers,
    certDomains: Array.isArray(data.CertDomains) ? data.CertDomains.slice() : [],
    health: Array.isArray(data.Health) ? data.Health.slice() : [],
  };
}

/** Candidate viewer URLs for a peer, bare-domain 443 first, 7443 fallback. */
function deviceUrls(peer) {
  if (!peer || !peer.dnsName) return [];
  return SERVE_PORTS.map((port) =>
    port === 443 ? `https://${peer.dnsName}` : `https://${peer.dnsName}:${port}`,
  );
}

const HOSTNAME_RE = /^[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;

function validateEnrollOptions(opts) {
  const errors = [];
  if (!opts || typeof opts !== 'object') return ['options required'];
  if (opts.loginServer) {
    let url;
    try {
      url = new URL(opts.loginServer);
    } catch {
      errors.push('loginServer must be a valid URL');
    }
    if (url && url.protocol !== 'https:') {
      errors.push('loginServer must use https');
    }
  }
  if (opts.hostname && !HOSTNAME_RE.test(opts.hostname)) {
    errors.push('hostname must be a single DNS label');
  }
  return errors;
}

/**
 * Build `tailscale up` arguments for enrollment.
 * The auth key is a one-time secret: it is only ever passed as a CLI
 * argument, never persisted. Use redactArgs() before logging.
 */
function buildUpArgs(opts = {}) {
  const errors = validateEnrollOptions(opts);
  if (errors.length) throw new Error(errors.join('; '));
  const args = ['up', '--accept-dns=true', '--accept-routes=false'];
  if (opts.loginServer) args.push(`--login-server=${opts.loginServer.replace(/\/+$/, '')}`);
  if (opts.authKey) args.push(`--auth-key=${opts.authKey}`);
  if (opts.hostname) args.push(`--hostname=${opts.hostname}`);
  if (opts.exitNode) args.push(`--exit-node=${opts.exitNode}`);
  if (opts.advertiseExitNode) args.push('--advertise-exit-node');
  return args;
}

function redactArgs(args) {
  return args.map((a) => (a.startsWith('--auth-key=') ? '--auth-key=***' : a));
}

/** `tailscale serve` arguments exposing the tailremote host on one port. */
function buildServeArgs(port) {
  if (!SERVE_PORTS.includes(port)) throw new Error(`unsupported serve port ${port}`);
  return ['serve', '--bg', `--https=${port}`, `http://127.0.0.1:${HOST_LOCAL_PORT}`];
}

function buildServeOffArgs(port) {
  if (!SERVE_PORTS.includes(port)) throw new Error(`unsupported serve port ${port}`);
  return ['serve', `--https=${port}`, 'off'];
}

/** `tailscale set --exit-node=<node>` argument builder. */
function buildSetExitNodeArgs(nodeOrIp, allowLanAccess = true) {
  if (!nodeOrIp || typeof nodeOrIp !== 'string') {
    throw new Error('exit-node target must be a non-empty string');
  }
  const args = ['set', `--exit-node=${nodeOrIp.trim()}`];
  if (allowLanAccess) args.push('--exit-node-allow-lan-access=true');
  return args;
}

/** Clear active exit node. */
function buildClearExitNodeArgs() {
  return ['set', '--exit-node='];
}

/** Toggle advertising本机 as an exit node. */
function buildAdvertiseExitNodeArgs(enabled = true) {
  return ['set', enabled ? '--advertise-exit-node=true' : '--advertise-exit-node=false'];
}

/** Disconnect from tailnet. */
function buildDownArgs() {
  return ['down'];
}

/** Logout / clear credentials from tailnet. */
function buildLogoutArgs() {
  return ['logout'];
}

/**
 * Parse an enrollment input string, supporting:
 * - Direct preauth key string: "tskey-auth-..." or "hskey-auth-..."
 * - Invite URL with search params: "https://hs.example.com?key=..."
 * - JSON config string
 */
function parseEnrollString(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed);
      return {
        loginServer: typeof obj.loginServer === 'string' ? obj.loginServer.trim() : '',
        authKey: typeof obj.authKey === 'string' ? obj.authKey.trim() : (typeof obj.auth_key === 'string' ? obj.auth_key.trim() : ''),
        hostname: typeof obj.hostname === 'string' ? obj.hostname.trim() : '',
      };
    } catch {
      // ignore
    }
  }

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const keyFromParam = url.searchParams.get('key') || url.searchParams.get('authkey') || url.searchParams.get('auth_key');
      return {
        loginServer: url.origin,
        authKey: keyFromParam || '',
        hostname: url.searchParams.get('hostname') || '',
      };
    } catch {
      // ignore
    }
  }

  return {
    loginServer: '',
    authKey: trimmed,
    hostname: '',
  };
}

/**
 * Probe a peer for a running tailremote host via /api/device.
 * Tries 443 first, then 7443, so mixed SyRemote/official fleets still
 * discover each other. fetchImpl is injected for tests.
 */
async function probeDevice(peer, fetchImpl = globalThis.fetch, timeoutMs = 2500) {
  const urls = deviceUrls(peer);
  for (const base of urls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(`${base}/api/device`, { signal: controller.signal });
      if (res && (res.ok || res.status === 401)) {
        let info = null;
        try {
          info = await res.json();
        } catch {
          info = null;
        }
        return { reachable: true, url: base, status: res.status, info };
      }
    } catch {
      // try next candidate
    } finally {
      clearTimeout(timer);
    }
  }
  return { reachable: false, url: urls[0] || null, status: 0, info: null };
}

/**
 * Validate a viewer URL before opening it in an embedded window.
 * Only https MagicDNS-style hostnames on 443/7443 are allowed; anything
 * else (file:, http:, credentials, arbitrary ports) is rejected so a
 * compromised renderer cannot turn the viewer into a general browser.
 * When allowedHosts is provided (e.g. peers from `tailscale status --json`),
 * the hostname must also match a known tailnet device.
 */
function validateViewerUrl(input, allowedHosts) {
  let url;
  try {
    url = new URL(input);
  } catch {
    throw new Error('invalid viewer URL');
  }
  if (url.protocol !== 'https:') throw new Error('viewer URL must use https');
  if (url.username || url.password) throw new Error('viewer URL must not carry credentials');
  if (url.port && url.port !== '443' && url.port !== '7443') {
    throw new Error('viewer URL port must be 443 or 7443');
  }
  const host = url.hostname.toLowerCase();
  if (!host.includes('.') || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(host)) {
    throw new Error('viewer URL host must be a MagicDNS name');
  }
  if (allowedHosts !== undefined && allowedHosts !== null) {
    const allowed = new Set();
    for (const h of allowedHosts) {
      const normalized = trimDnsName(h).toLowerCase();
      if (normalized) allowed.add(normalized);
    }
    if (!allowed.has(host)) {
      throw new Error('viewer URL host is not a known tailnet device');
    }
  }
  url.hash = '';
  return url.toString();
}

module.exports = {
  HOST_LOCAL_PORT,
  SERVE_PORTS,
  trimDnsName,
  parseNode,
  parseStatus,
  deviceUrls,
  validateEnrollOptions,
  buildUpArgs,
  redactArgs,
  buildServeArgs,
  buildServeOffArgs,
  buildSetExitNodeArgs,
  buildClearExitNodeArgs,
  buildAdvertiseExitNodeArgs,
  buildDownArgs,
  buildLogoutArgs,
  parseEnrollString,
  probeDevice,
  validateViewerUrl,
};
