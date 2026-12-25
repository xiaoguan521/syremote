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
