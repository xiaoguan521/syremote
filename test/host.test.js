'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { HostManager } = require('../src/core/host');

test('HostManager returns error when executable does not exist', () => {
  const host = new HostManager('C:\\nonexistent\\TailRemote.exe');
  const res = host.start();
  assert.equal(res.started, false);
  assert.equal(res.reason, 'executable-not-found');
});

test('HostManager spawns process and tracks running state', () => {
  class MockChild extends EventEmitter {
    constructor() {
      super();
      this.pid = 4321;
      this.killed = false;
      this.exitCode = null;
    }
    kill() {
      this.killed = true;
      this.exitCode = 0;
      this.emit('exit');
    }
  }

  const mockSpawn = () => new MockChild();
  // Using an existing file so fs.existsSync passes
  const host = new HostManager(__filename, mockSpawn);

  assert.equal(host.running, false);
  const startRes = host.start();
  assert.equal(startRes.started, true);
  assert.equal(startRes.pid, 4321);
  assert.equal(host.running, true);

  // Second start fails because already running
  const dupRes = host.start();
  assert.equal(dupRes.started, false);
  assert.equal(dupRes.reason, 'already-running');

  // Stop process
  const stopRes = host.stop();
  assert.equal(stopRes.stopped, true);
  assert.equal(host.running, false);
});

test('HostManager healthCheck returns false when port is not listening', async () => {
  const host = new HostManager(__filename);
  const ok = await host.healthCheck(100);
  assert.equal(ok, false);
});
