'use strict';

/**
 * Relay traffic quota tracker ("Direct Free, 200 MB DERP Relay Cap").
 *
 * Accounting policy:
 *  - Direct P2P traffic (peer.isDirect === true, i.e. CurAddr non-empty)
 *    is tracked only for display and NEVER counts against the quota.
 *  - Relayed traffic via DERP (peer.isDirect === false) accumulates against
 *    the configured relay limit (default 200 MiB).
 *  - When cumulative relayed traffic reaches limitBytes, the tracker marks
 *    the node expired so the shell closes active viewer sessions, stops the
 *    host, and logs out of the tailnet until re-enrolled with a new key.
 */

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_RELAY_LIMIT_MB = 200;
const DEFAULT_RELAY_LIMIT_BYTES = DEFAULT_RELAY_LIMIT_MB * 1024 * 1024; // 209,715,200 bytes

function resolveRelayLimitBytes(env = process.env) {
  const raw = env && env.SYREMOTE_RELAY_LIMIT_MB;
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const mb = Number(raw);
    if (Number.isFinite(mb) && mb > 0) {
      return Math.round(mb * 1024 * 1024);
    }
  }
  return DEFAULT_RELAY_LIMIT_BYTES;
}

function normalizeQuotaState(raw, limitBytes = DEFAULT_RELAY_LIMIT_BYTES) {
  const obj = raw && typeof raw === 'object' ? raw : {};
  const limit = Number.isFinite(limitBytes) && limitBytes > 0 ? Math.round(limitBytes) : DEFAULT_RELAY_LIMIT_BYTES;
  const relayBytesUsed = Number.isFinite(obj.relayBytesUsed) && obj.relayBytesUsed >= 0 ? Math.floor(obj.relayBytesUsed) : 0;
  const directBytesUsed = Number.isFinite(obj.directBytesUsed) && obj.directBytesUsed >= 0 ? Math.floor(obj.directBytesUsed) : 0;
  const expired = obj.expired === true || relayBytesUsed >= limit;
  return {
    nodeId: typeof obj.nodeId === 'string' ? obj.nodeId.trim() : '',
    limitBytes: limit,
    relayBytesUsed,
    directBytesUsed,
    expired,
    expiredAt: typeof obj.expiredAt === 'string' ? obj.expiredAt : '',
    updatedAt: typeof obj.updatedAt === 'string' ? obj.updatedAt : '',
  };
}

function loadQuotaState(file, limitBytes = DEFAULT_RELAY_LIMIT_BYTES) {
  try {
    return normalizeQuotaState(JSON.parse(fs.readFileSync(file, 'utf8')), limitBytes);
  } catch {
    return normalizeQuotaState(null, limitBytes);
  }
}

function saveQuotaState(file, state) {
  const normalized = normalizeQuotaState(state, state && state.limitBytes);
  if (!file) return normalized;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(normalized, null, 2) + '\n', 'utf8');
  return normalized;
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

class RelayQuotaTracker {
  constructor(filePath, options = {}) {
    this.filePath = filePath || '';
    this.limitBytes = options.limitBytes || resolveRelayLimitBytes(options.env);
    this.nowFn = options.nowFn || (() => new Date().toISOString());
    this.state = this.filePath
      ? loadQuotaState(this.filePath, this.limitBytes)
      : normalizeQuotaState(null, this.limitBytes);
    this.peerBaselines = new Map();
    this.activeDirectPeers = 0;
    this.activeRelayedPeers = 0;
  }

  snapshot() {
    const { nodeId, limitBytes, relayBytesUsed, directBytesUsed, expired, expiredAt, updatedAt } = this.state;
    const remainingBytes = Math.max(0, limitBytes - relayBytesUsed);
    const percent = limitBytes > 0
      ? Math.min(100, Number(((relayBytesUsed / limitBytes) * 100).toFixed(1)))
      : 0;
    return {
      nodeId,
      limitBytes,
      relayBytesUsed,
      directBytesUsed,
      remainingBytes,
      percent,
      expired,
      expiredAt,
      updatedAt,
      activeDirectPeers: this.activeDirectPeers,
      activeRelayedPeers: this.activeRelayedPeers,
    };
  }

  persist() {
    this.state.updatedAt = this.nowFn();
    if (this.filePath) {
      this.state = saveQuotaState(this.filePath, this.state);
    }
  }

  /** Reset counters after enrolling a fresh node with a new pre-auth key. */
  resetForNewEnrollment(nodeId = '') {
    this.peerBaselines.clear();
    this.activeDirectPeers = 0;
    this.activeRelayedPeers = 0;
    this.state = normalizeQuotaState(
      {
        nodeId,
        relayBytesUsed: 0,
        directBytesUsed: 0,
        expired: false,
        expiredAt: '',
      },
      this.limitBytes,
    );
    this.persist();
    return this.snapshot();
  }

  /**
   * Ingest a parsed `tailscale status --json` object, update relay/direct byte
   * deltas, and return whether the relay limit was reached on this tick.
   */
  ingestStatus(parsedStatus) {
    if (!parsedStatus || typeof parsedStatus !== 'object') {
      return {
        changed: false,
        addedRelayBytes: 0,
        addedDirectBytes: 0,
        newlyExpired: false,
        shouldEnforceExpiry: false,
        snapshot: this.snapshot(),
      };
    }

    let changed = false;
    const selfId = parsedStatus.self && typeof parsedStatus.self.id === 'string'
      ? parsedStatus.self.id.trim()
      : '';

    if (selfId) {
      if (!this.state.nodeId) {
        this.state.nodeId = selfId;
        changed = true;
      } else if (this.state.nodeId !== selfId) {
        // Node re-enrolled under a different Tailscale/Headscale ID -> fresh quota.
        this.resetForNewEnrollment(selfId);
        changed = true;
      }
    }

    let addedRelayBytes = 0;
    let addedDirectBytes = 0;
    let activeDirect = 0;
    let activeRelayed = 0;

    const peers = Array.isArray(parsedStatus.peers) ? parsedStatus.peers : [];
    for (const peer of peers) {
      if (!peer) continue;
      const key = peer.id || peer.dnsName || peer.hostName;
      if (!key) continue;

      const rx = Number.isFinite(peer.rxBytes) && peer.rxBytes >= 0 ? peer.rxBytes : 0;
      const tx = Number.isFinite(peer.txBytes) && peer.txBytes >= 0 ? peer.txBytes : 0;

      if (peer.online && peer.active) {
        if (peer.isDirect) activeDirect += 1;
        else activeRelayed += 1;
      }

      const prev = this.peerBaselines.get(key);
      if (!prev) {
        // Record initial baseline without double-counting pre-existing daemon counters.
        this.peerBaselines.set(key, { rx, tx });
        continue;
      }

      const deltaRx = rx >= prev.rx ? rx - prev.rx : rx;
      const deltaTx = tx >= prev.tx ? tx - prev.tx : tx;
      const deltaTotal = deltaRx + deltaTx;

      this.peerBaselines.set(key, { rx, tx });

      if (deltaTotal > 0) {
        if (peer.isDirect) {
          addedDirectBytes += deltaTotal;
        } else {
          addedRelayBytes += deltaTotal;
        }
      }
    }

    this.activeDirectPeers = activeDirect;
    this.activeRelayedPeers = activeRelayed;

    if (addedDirectBytes > 0) {
      this.state.directBytesUsed += addedDirectBytes;
      changed = true;
    }
    if (addedRelayBytes > 0) {
      this.state.relayBytesUsed += addedRelayBytes;
      changed = true;
    }

    let newlyExpired = false;
    if (!this.state.expired && this.state.relayBytesUsed >= this.state.limitBytes) {
      this.state.expired = true;
      this.state.expiredAt = this.nowFn();
      newlyExpired = true;
      changed = true;
    }

    if (changed) {
      this.persist();
    }

    const running = parsedStatus.backendState === 'Running';
    const shouldEnforceExpiry = this.state.expired && running;

    return {
      changed,
      addedRelayBytes,
      addedDirectBytes,
      newlyExpired,
      shouldEnforceExpiry,
      snapshot: this.snapshot(),
    };
  }
}

module.exports = {
  DEFAULT_RELAY_LIMIT_MB,
  DEFAULT_RELAY_LIMIT_BYTES,
  resolveRelayLimitBytes,
  normalizeQuotaState,
  loadQuotaState,
  saveQuotaState,
  formatBytes,
  RelayQuotaTracker,
};
