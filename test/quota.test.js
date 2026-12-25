'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DEFAULT_RELAY_LIMIT_BYTES,
  resolveRelayLimitBytes,
  formatBytes,
  RelayQuotaTracker,
} = require('../src/core/quota');

function makeStatus(peers, opts = {}) {
  return {
    backendState: opts.backendState || 'Running',
    self: { id: opts.selfId || 'node-1', hostName: 'me', dnsName: 'me.tail.example.com' },
    peers,
  };
}

test('direct P2P traffic does not count toward relay quota', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syremote-quota-'));
  const file = path.join(dir, 'quota.json');
  const tracker = new RelayQuotaTracker(file, { limitBytes: 1000 });

  // Baseline observation
  const r1 = tracker.ingestStatus(makeStatus([
    { id: 'p1', online: true, active: true, isDirect: true, rxBytes: 100, txBytes: 100 },
  ]));
  assert.equal(r1.addedRelayBytes, 0);
  assert.equal(r1.addedDirectBytes, 0);
  assert.equal(r1.snapshot.expired, false);

  // Heavy direct transfer (5000 bytes > 1000 byte relay cap) must NEVER expire
  const r2 = tracker.ingestStatus(makeStatus([
    { id: 'p1', online: true, active: true, isDirect: true, rxBytes: 3100, txBytes: 2100 },
  ]));
  assert.equal(r2.addedRelayBytes, 0);
  assert.equal(r2.addedDirectBytes, 5000);
  assert.equal(r2.newlyExpired, false);
  assert.equal(r2.shouldEnforceExpiry, false);
  assert.equal(r2.snapshot.relayBytesUsed, 0);
  assert.equal(r2.snapshot.directBytesUsed, 5000);
  assert.equal(r2.snapshot.remainingBytes, 1000);
  assert.equal(r2.snapshot.activeDirectPeers, 1);
  assert.equal(r2.snapshot.activeRelayedPeers, 0);
});

test('relayed DERP traffic accumulates across restarts and expires at limit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syremote-quota-'));
  const file = path.join(dir, 'quota.json');
  const tracker1 = new RelayQuotaTracker(file, {
    limitBytes: 1000,
    nowFn: () => '2026-12-25T12:00:00Z',
  });

  // Initial baseline
  tracker1.ingestStatus(makeStatus([
    { id: 'p1', online: true, active: true, isDirect: false, rxBytes: 500, txBytes: 500 },
  ]));

  // +600 bytes relayed (rx +400, tx +200) -> 60% used
  const t2 = tracker1.ingestStatus(makeStatus([
    { id: 'p1', online: true, active: true, isDirect: false, rxBytes: 900, txBytes: 700 },
  ]));
  assert.equal(t2.addedRelayBytes, 600);
  assert.equal(t2.newlyExpired, false);
  assert.equal(t2.snapshot.relayBytesUsed, 600);
  assert.equal(t2.snapshot.percent, 60);
  assert.equal(t2.snapshot.activeRelayedPeers, 1);

  // Simulate app restart loading persisted quota.json
  const tracker2 = new RelayQuotaTracker(file, {
    limitBytes: 1000,
    nowFn: () => '2026-12-25T12:05:00Z',
  });
  assert.equal(tracker2.snapshot().relayBytesUsed, 600);

  // First tick after restart records existing daemon counters as baseline (no double count)
  const t3 = tracker2.ingestStatus(makeStatus([
    { id: 'p1', online: true, active: true, isDirect: false, rxBytes: 900, txBytes: 700 },
  ]));
  assert.equal(t3.addedRelayBytes, 0);
  assert.equal(t3.snapshot.relayBytesUsed, 600);

  // +400 bytes more relayed -> hits 1000 byte limit and triggers expiry
  const t4 = tracker2.ingestStatus(makeStatus([
    { id: 'p1', online: true, active: true, isDirect: false, rxBytes: 1100, txBytes: 900 },
  ]));
  assert.equal(t4.addedRelayBytes, 400);
  assert.equal(t4.newlyExpired, true);
  assert.equal(t4.shouldEnforceExpiry, true);
  assert.equal(t4.snapshot.expired, true);
  assert.equal(t4.snapshot.expiredAt, '2026-12-25T12:05:00Z');
  assert.equal(t4.snapshot.remainingBytes, 0);
  assert.equal(t4.snapshot.percent, 100);
});

test('handles tailscaled counter reset and fresh enrollment quota reset', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syremote-quota-'));
  const file = path.join(dir, 'quota.json');
  const tracker = new RelayQuotaTracker(file, { limitBytes: 1000 });

  tracker.ingestStatus(makeStatus([
    { id: 'p1', online: true, active: true, isDirect: false, rxBytes: 5000, txBytes: 5000 },
  ]));
  // Daemon restarted: counters dropped below baseline -> count new counters as delta
  const afterDaemonRestart = tracker.ingestStatus(makeStatus([
    { id: 'p1', online: true, active: true, isDirect: false, rxBytes: 250, txBytes: 150 },
  ]));
  assert.equal(afterDaemonRestart.addedRelayBytes, 400);
  assert.equal(afterDaemonRestart.snapshot.relayBytesUsed, 400);

  // Explicit reset on new enrollment clears usage and expiry
  const reset = tracker.resetForNewEnrollment('node-2');
  assert.equal(reset.relayBytesUsed, 0);
  assert.equal(reset.directBytesUsed, 0);
  assert.equal(reset.expired, false);
  assert.equal(reset.nodeId, 'node-2');
});

test('auto-resets quota when self node ID changes to a newly enrolled node', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syremote-quota-'));
  const file = path.join(dir, 'quota.json');
  const tracker = new RelayQuotaTracker(file, { limitBytes: 500 });

  tracker.ingestStatus(makeStatus([{ id: 'p1', online: true, active: true, isDirect: false, rxBytes: 0, txBytes: 0 }], { selfId: 'old-node' }));
  tracker.ingestStatus(makeStatus([{ id: 'p1', online: true, active: true, isDirect: false, rxBytes: 600, txBytes: 0 }], { selfId: 'old-node' }));
  assert.equal(tracker.snapshot().expired, true);

  // New node ID after re-enrolling with a new key
  const fresh = tracker.ingestStatus(makeStatus([{ id: 'p1', online: true, active: true, isDirect: false, rxBytes: 10, txBytes: 10 }], { selfId: 'new-node' }));
  assert.equal(fresh.snapshot.expired, false);
  assert.equal(fresh.snapshot.relayBytesUsed, 0);
  assert.equal(fresh.snapshot.nodeId, 'new-node');
});

test('resolveRelayLimitBytes defaults to 200 MiB and honors SYREMOTE_RELAY_LIMIT_MB', () => {
  assert.equal(resolveRelayLimitBytes({}), DEFAULT_RELAY_LIMIT_BYTES);
  assert.equal(DEFAULT_RELAY_LIMIT_BYTES, 200 * 1024 * 1024);
  assert.equal(resolveRelayLimitBytes({ SYREMOTE_RELAY_LIMIT_MB: '50' }), 50 * 1024 * 1024);
  assert.equal(resolveRelayLimitBytes({ SYREMOTE_RELAY_LIMIT_MB: 'invalid' }), DEFAULT_RELAY_LIMIT_BYTES);
});

test('formatBytes formats sizes cleanly', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(200 * 1024 * 1024), '200.0 MB');
  assert.equal(formatBytes(1.5 * 1024 * 1024 * 1024), '1.50 GB');
});
