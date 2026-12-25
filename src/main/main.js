'use strict';

/**
 * SyRemote shell (Windows first).
 *
 * One install, one tray icon, one window:
 *  - bundled tailscaled runs as the SyRemoteNet Windows service
 *  - the tailremote host runs in the user session, managed from here
 *  - devices are listed from `tailscale status --json` (bundled CLI,
 *    dedicated socket) and opened in an embedded viewer window
 */

const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage } = require('electron');
const { execFile } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const {
  parseStatus,
  buildUpArgs,
  redactArgs,
  buildServeArgs,
  probeDevice,
} = require('../core/tailscale');
const { loadConfig, saveConfig } = require('../core/config');
const { windowsPaths, cliSocketArgs } = require('../core/service');
const { HostManager } = require('../core/host');

const isWindows = process.platform === 'win32';
const programData = process.env.ProgramData || 'C:\\ProgramData';
const installDir = app.isPackaged ? path.dirname(process.execPath) : path.join(__dirname, '..', '..');
const paths = windowsPaths(installDir, programData);
const configFile = isWindows
  ? paths.configFile
  : path.join(app.getPath('userData'), 'config.json');

let config = loadConfig(configFile);
let mainWindow = null;
let tray = null;
const host = new HostManager(paths.hostExe);

function cliPath() {
  // Prefer the bundled CLI; fall back to a system install for development.
  if (fs.existsSync(paths.tailscaleCli)) return paths.tailscaleCli;
  return isWindows ? 'tailscale.exe' : 'tailscale';
}

function runCli(args, timeoutMs = 30000) {
  const fullArgs = [...cliSocketArgs(), ...args];
  return new Promise((resolve, reject) => {
    execFile(cliPath(), fullArgs, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      if (err) {
        err.message = `${err.message}\n${redactArgs(fullArgs).join(' ')}\n${stderr || ''}`;
        reject(err);
      } else {
        resolve(stdout);
      }
    });
  });
}

async function getStatus() {
  const out = await runCli(['status', '--json'], 15000);
  return parseStatus(out);
}

async function ensureServe() {
  for (const port of config.servePorts) {
    try {
      await runCli(buildServeArgs(port), 20000);
    } catch (err) {
      // 443 may be taken by another app; 7443 compat entry still applies.
      console.error(`serve ${port} failed:`, err.message);
    }
  }
}

async function enroll(opts) {
  const args = buildUpArgs({
    loginServer: opts.loginServer || config.loginServer,
    authKey: opts.authKey || '',
    hostname: opts.hostname || config.hostname,
  });
  await runCli(args, 60000);
  config = saveConfig(configFile, {
    ...config,
    loginServer: opts.loginServer || config.loginServer,
    hostname: opts.hostname || config.hostname,
  });
  if (config.hostEnabled && fs.existsSync(paths.hostExe)) host.start();
  await ensureServe();
  return getStatus();
}

async function listDevices() {
  const status = await getStatus();
  const devices = [];
  for (const peer of status.peers) {
    const probe = peer.online
      ? await probeDevice(peer, fetch)
      : { reachable: false, url: null, info: null };
    devices.push({ ...peer, probe });
  }
  return { status, devices };
}

function openDevice(url) {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    title: 'SyRemote',
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false },
  });
  win.loadURL(url);
  return { opened: true, url };
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 880,
    height: 640,
    title: 'SyRemote',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));
  mainWindow.on('close', (event) => {
    if (!app.isQuitting) {
      event.preventDefault();
      mainWindow.hide();
    }
  });
}

function createTray() {
  tray = new Tray(nativeImage.createEmpty());
  tray.setToolTip('SyRemote');
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: '打开 SyRemote', click: () => { createWindowIfNeeded(); mainWindow.show(); } },
      { type: 'separator' },
      {
        label: '退出',
        click: () => {
          app.isQuitting = true;
          host.stop();
          app.quit();
        },
      },
    ]),
  );
  tray.on('click', () => {
    createWindowIfNeeded();
    mainWindow.isVisible() ? mainWindow.hide() : mainWindow.show();
  });
}

function createWindowIfNeeded() {
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
}

app.whenReady().then(() => {
  ipcMain.handle('syremote:getConfig', () => config);
  ipcMain.handle('syremote:getStatus', () => getStatus());
  ipcMain.handle('syremote:listDevices', () => listDevices());
  ipcMain.handle('syremote:enroll', (_event, opts) => enroll(opts || {}));
  ipcMain.handle('syremote:openDevice', (_event, url) => openDevice(url));
  ipcMain.handle('syremote:hostHealth', () => host.healthCheck());

  createWindow();
  createTray();
  if (config.hostEnabled && fs.existsSync(paths.hostExe)) host.start();
});

app.on('window-all-closed', () => {
  // Tray app: stay resident until explicitly quit.
});
