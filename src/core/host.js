'use strict';

const { spawn } = require('node:child_process');
const net = require('node:net');
const { HOST_LOCAL_PORT } = require('./tailscale');

/**
 * Lifecycle for the bundled tailremote host process.
 * The host runs in the user session (screen capture / input injection
 * require it); the network daemon runs as a system service.
 */
class HostManager {
  constructor(hostExe, spawnImpl = spawn) {
    this.hostExe = hostExe;
    this.spawnImpl = spawnImpl;
    this.child = null;
  }

  get running() {
    return !!this.child && !this.child.killed && this.child.exitCode === null;
  }

  start() {
    if (this.running) return { started: false, reason: 'already-running' };
    this.child = this.spawnImpl(this.hostExe, [], {
      detached: false,
      stdio: 'ignore',
      windowsHide: true,
    });
    this.child.on('exit', () => {
      this.child = null;
    });
    return { started: true, pid: this.child.pid };
  }

  stop() {
    if (!this.running) return { stopped: false, reason: 'not-running' };
    this.child.kill();
    this.child = null;
    return { stopped: true };
  }

  /** TCP-level health check against the host backend on 127.0.0.1. */
  healthCheck(timeoutMs = 1500) {
    return new Promise((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port: HOST_LOCAL_PORT });
      const done = (ok) => {
        socket.destroy();
        resolve(ok);
      };
      socket.setTimeout(timeoutMs);
      socket.once('connect', () => done(true));
      socket.once('timeout', () => done(false));
      socket.once('error', () => done(false));
    });
  }
}

module.exports = { HostManager };
