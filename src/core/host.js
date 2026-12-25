'use strict';

const { spawn, spawnSync } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs');
const { HOST_LOCAL_PORT } = require('./tailscale');

/**
 * Lifecycle for the bundled tailremote host process.
 * The host runs in the user session (screen capture / input injection
 * require it); the network daemon runs as a system service.
 */
class HostManager {
  constructor(hostExe, spawnImpl = spawn, extraEnv = null) {
    this.hostExe = hostExe;
    this.spawnImpl = spawnImpl || spawn;
    this.extraEnv = extraEnv && typeof extraEnv === 'object' ? { ...extraEnv } : null;
    this.child = null;
    this.startedByUs = false;
  }

  get running() {
    return !!this.child && !this.child.killed && this.child.exitCode === null;
  }

  start(args = ['start', '--headless']) {
    if (this.running) return { started: false, reason: 'already-running' };
    if (!this.hostExe || !fs.existsSync(this.hostExe)) {
      return { started: false, reason: 'executable-not-found' };
    }

    try {
      const env = this.extraEnv ? { ...process.env, ...this.extraEnv } : process.env;
      this.child = this.spawnImpl(this.hostExe, args, {
        cwd: path.dirname(this.hostExe),
        detached: false,
        stdio: 'ignore',
        windowsHide: true,
        env,
      });

      this.startedByUs = true;
      this.child.on('exit', () => {
        this.child = null;
      });

      return { started: true, pid: this.child.pid };
    } catch (err) {
      return { started: false, reason: err.message };
    }
  }

  stop(force = false) {
    // Do not kill a host started outside SyRemote (e.g. official app)
    // unless the user explicitly toggles the host off in SyRemote.
    if (!force && !this.startedByUs) return { stopped: false, reason: 'not-started-by-us' };
    let stoppedAny = false;
    if (this.child) {
      this.child.kill();
      this.child = null;
      stoppedAny = true;
    }

    // Attempt graceful shutdown via host CLI stop
    if (this.hostExe && fs.existsSync(this.hostExe)) {
      try {
        spawnSync(this.hostExe, ['stop'], {
          cwd: path.dirname(this.hostExe),
          windowsHide: true,
          timeout: 3000,
        });
        stoppedAny = true;
      } catch {
        // ignore
      }
    }

    this.startedByUs = false;
    return { stopped: stoppedAny };
  }

  /** TCP-level health check against the host backend on 127.0.0.1:17581. */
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
