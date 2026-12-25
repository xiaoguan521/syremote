'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  parseStatus,
  deviceUrls,
  buildUpArgs,
  redactArgs,
  buildServeArgs,
  probeDevice,
} = require('../src/core/tailscale');

const STATUS = {
  BackendState: 'Running',
  CertDomains: ['youmacbook-pro.tail.example.com'],
  Self: {
    ID: '9',
    HostName: 'youmacbook-pro',
    DNSName: 'youmacbook-pro.tail.example.com.',
    OS: 'windows',
    Online: true,
    TailscaleIPs: ['100.64.0.3'],
  },
  Peer: {
    a: {
      ID: '1',
      HostName: 'mini',
      DNSName: 'mini.tail.example.com.',
      OS: 'macOS',
      Online: true,
      TailscaleIPs: ['100.64.0.5'],
      ExitNodeOption: true,
    },
    b: {
      ID: '2',
      HostName: 'e490',
      DNSName: 'e490.tail.example.com.',
      OS: 'windows',
      Online: false,
      TailscaleIPs: ['100.64.0.2'],
      LastSeen: '2026-12-25T00:00:00Z',
    },
  },
};

test('parseStatus normalizes self and sorts online peers first', () => {
  const s = parseStatus(JSON.stringify(STATUS));
  assert.equal(s.backendState, 'Running');
  assert.equal(s.self.dnsName, 'youmacbook-pro.tail.example.com');
  assert.deepEqual(s.peers.map((p) => p.hostName), ['mini', 'e490']);
  assert.equal(s.peers[0].exitNodeOption, true);
  assert.equal(s.certDomains.length, 1);
});

test('deviceUrls prefers bare-domain 443, falls back to 7443', () => {
  const peer = parseStatus(STATUS).peers[0];
  assert.deepEqual(deviceUrls(peer), [
    'https://mini.tail.example.com',
    'https://mini.tail.example.com:7443',
  ]);
  assert.deepEqual(deviceUrls(null), []);
  assert.deepEqual(deviceUrls({ dnsName: '' }), []);
});

test('buildUpArgs enrolls against Headscale and redacts the auth key', () => {
  const args = buildUpArgs({
    loginServer: 'https://hs.example.com/',
    authKey: 'hskey-auth-secret',
    hostname: 'e490',
  });
  assert.ok(args.includes('--login-server=https://hs.example.com'));
  assert.ok(args.includes('--hostname=e490'));
  const redacted = redactArgs(args).join(' ');
  assert.ok(!redacted.includes('secret'));
  assert.ok(redacted.includes('--auth-key=***'));
});

test('buildUpArgs rejects non-https login servers and bad hostnames', () => {
  assert.throws(() => buildUpArgs({ loginServer: 'http://hs.example.com' }), /https/);
  assert.throws(() => buildUpArgs({ hostname: 'bad name!' }), /hostname/);
});

test('buildServeArgs exposes the host backend on 443 and 7443 only', () => {
  assert.deepEqual(buildServeArgs(443), [
    'serve',
    '--bg',
    '--https=443',
    'http://127.0.0.1:17581',
  ]);
  assert.throws(() => buildServeArgs(8443), /unsupported/);
});

test('probeDevice falls back from 443 to 7443', async () => {
  const peer = parseStatus(STATUS).peers[0];
  const calls = [];
  const fakeFetch = async (url) => {
    calls.push(url);
    if (url.startsWith('https://mini.tail.example.com/api/')) throw new Error('refused');
    return { ok: true, status: 200, json: async () => ({ name: 'mini', viewing: false }) };
  };
  const result = await probeDevice(peer, fakeFetch, 100);
  assert.equal(result.reachable, true);
  assert.equal(result.url, 'https://mini.tail.example.com:7443');
  assert.equal(result.info.name, 'mini');
  assert.equal(calls.length, 2);
});

test('probeDevice reports unreachable when both ports fail', async () => {
  const peer = parseStatus(STATUS).peers[0];
  const result = await probeDevice(peer, async () => { throw new Error('down'); }, 100);
  assert.equal(result.reachable, false);
});

test('buildSetExitNodeArgs and buildClearExitNodeArgs create correct arguments', () => {
  const { buildSetExitNodeArgs, buildClearExitNodeArgs, buildAdvertiseExitNodeArgs } = require('../src/core/tailscale');
  assert.deepEqual(buildSetExitNodeArgs('100.64.0.5', true), ['set', '--exit-node=100.64.0.5', '--exit-node-allow-lan-access=true']);
  assert.deepEqual(buildSetExitNodeArgs('mini', false), ['set', '--exit-node=mini']);
  assert.deepEqual(buildClearExitNodeArgs(), ['set', '--exit-node=']);
  assert.deepEqual(buildAdvertiseExitNodeArgs(true), ['set', '--advertise-exit-node=true']);
  assert.deepEqual(buildAdvertiseExitNodeArgs(false), ['set', '--advertise-exit-node=false']);
});

test('buildDownArgs and buildLogoutArgs create correct arguments', () => {
  const { buildDownArgs, buildLogoutArgs, buildServeOffArgs } = require('../src/core/tailscale');
  assert.deepEqual(buildDownArgs(), ['down']);
  assert.deepEqual(buildLogoutArgs(), ['logout']);
  assert.deepEqual(buildServeOffArgs(443), ['serve', '--https=443', 'off']);
});

test('parseEnrollString parses plain keys, invite URLs, and JSON strings', () => {
  const { parseEnrollString } = require('../src/core/tailscale');
  // Plain key
  assert.deepEqual(parseEnrollString('tskey-auth-abc123xyz'), {
    loginServer: '',
    authKey: 'tskey-auth-abc123xyz',
    hostname: '',
  });

  // URL with query param
  const urlRes = parseEnrollString('https://hs.example.com/register?key=hskey-auth-999&hostname=node-1');
  assert.equal(urlRes.loginServer, 'https://hs.example.com');
  assert.equal(urlRes.authKey, 'hskey-auth-999');
  assert.equal(urlRes.hostname, 'node-1');

  // JSON string
  const jsonRes = parseEnrollString('{"loginServer":"https://hs.example.com","authKey":"hskey-secret","hostname":"box"}');
  assert.equal(jsonRes.loginServer, 'https://hs.example.com');
  assert.equal(jsonRes.authKey, 'hskey-secret');
  assert.equal(jsonRes.hostname, 'box');

  assert.equal(parseEnrollString(''), null);
  assert.equal(parseEnrollString(null), null);
});

test('parseNode extracts IPv4, IPv6 and direct connection indicators', () => {
  const status = parseStatus(STATUS);
  const mini = status.peers[0];
  assert.equal(mini.ipv4, '100.64.0.5');
  assert.equal(mini.ipv6, '');
  assert.equal(status.self.ipv4, '100.64.0.3');
});

const { validateViewerUrl } = require('../src/core/tailscale');

test('validateViewerUrl only allows https MagicDNS on 443/7443', () => {
  assert.equal(validateViewerUrl('https://mini.tail.example.com'), 'https://mini.tail.example.com/');
  assert.equal(validateViewerUrl('https://mini.tail.example.com:7443'), 'https://mini.tail.example.com:7443/');
  assert.throws(() => validateViewerUrl('http://mini.tail.example.com'), /https/);
  assert.throws(() => validateViewerUrl('file:///C:/Windows/win.ini'), /https/);
  assert.throws(() => validateViewerUrl('https://mini.tail.example.com:8443'), /port/);
  assert.throws(() => validateViewerUrl('https://user:pass@mini.tail.example.com'), /credentials/);
  assert.throws(() => validateViewerUrl('https://localhost'), /MagicDNS/);
});

test('validateViewerUrl enforces known tailnet peer allowlist when provided', () => {
  const allowed = new Set(['mini.tail.example.com', 'e490.tail.example.com.']);
  assert.equal(validateViewerUrl('https://mini.tail.example.com', allowed), 'https://mini.tail.example.com/');
  assert.equal(validateViewerUrl('https://E490.TAIL.EXAMPLE.COM:7443', allowed), 'https://e490.tail.example.com:7443/');
  assert.throws(() => validateViewerUrl('https://evil.com', allowed), /known tailnet device/);
  assert.throws(() => validateViewerUrl('https://mini.tail.example.com.evil.com', allowed), /known tailnet device/);
  assert.throws(() => validateViewerUrl('https://mini.tail.example.com', new Set()), /known tailnet device/);
});

test('parseNode treats CurAddr non-empty as direct even when home Relay is set and parses byte counters', () => {
  const { parseNode } = require('../src/core/tailscale');
  const direct = parseNode({
    ID: '10',
    HostName: 'direct-box',
    DNSName: 'direct-box.tail.example.com.',
    Online: true,
    Active: true,
    Relay: 'hkg',
    CurAddr: '203.0.113.10:41641',
    RxBytes: 123456,
    TxBytes: 654321,
  });
  assert.equal(direct.isDirect, true);
  assert.equal(direct.relay, 'hkg');
  assert.equal(direct.rxBytes, 123456);
  assert.equal(direct.txBytes, 654321);

  const relayed = parseNode({
    ID: '11',
    HostName: 'relay-box',
    DNSName: 'relay-box.tail.example.com.',
    Online: true,
    Active: true,
    Relay: 'hkg',
    CurAddr: '',
    RxBytes: 500,
    TxBytes: 700,
  });
  assert.equal(relayed.isDirect, false);
  assert.equal(relayed.rxBytes, 500);
  assert.equal(relayed.txBytes, 700);
});
