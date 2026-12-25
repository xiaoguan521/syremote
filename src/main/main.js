'use strict';

/**
 * SyRemote shell (Windows first, cross-platform capable).
 *
 * One install, one tray icon, one window:
 *  - Bundled tailscaled runs as the SyRemoteNet Windows service
 *  - Tailremote host runs in user session (screen capture / input injection)
 *  - Devices are listed from `tailscale status --json` (bundled CLI, dedicated socket)
 *  - Remote desktop sessions open in optimized embedded viewer windows
 */

const { app, BrowserWindow, Tray, Menu, ipcMain, nativeImage, clipboard } = require('electron');
const { execFile, spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const {
  parseStatus,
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
  deviceUrls,
} = require('../core/tailscale');
const { loadConfig, saveConfig } = require('../core/config');
const {
  windowsPaths,
  cliSocketArgs,
  tailscaledArgs,
  buildServiceCreateArgs,
  buildServiceQueryArgs,
  buildServiceStartArgs,
  parseServiceStatus,
} = require('../core/service');
const { HostManager } = require('../core/host');

const isWindows = process.platform === 'win32';
const programData = process.env.ProgramData || 'C:\\ProgramData';
const installDir = app.isPackaged
  ? (process.resourcesPath || path.join(path.dirname(process.execPath), 'resources'))
  : path.join(__dirname, '..', '..');
const paths = windowsPaths(installDir, programData);
const configFile = isWindows
  ? paths.configFile
  : path.join(app.getPath('userData'), 'config.json');

let config = loadConfig(configFile);
let mainWindow = null;
let tray = null;
const host = new HostManager(paths.hostExe);

function cliPath() {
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

function runSc(args, timeoutMs = 10000) {
  if (!isWindows) return Promise.resolve('NOT_WINDOWS');
  return new Promise((resolve) => {
    execFile('sc.exe', args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      resolve(stdout || stderr || (err ? err.message : ''));
    });
  });
}

let daemonChild = null;

function isDaemonRunning() {
  return Boolean(daemonChild && !daemonChild.killed && daemonChild.exitCode === null);
}

function startDaemonDirectly() {
  if (isDaemonRunning()) {
    return { success: true, status: 'RUNNING', mode: 'direct' };
  }
  if (!fs.existsSync(paths.tailscaled)) {
    return { success: false, reason: 'tailscaled-not-found' };
  }
  try {
    fs.mkdirSync(paths.stateDir, { recursive: true });
    fs.mkdirSync(path.dirname(paths.logFile), { recursive: true });
    daemonChild = spawn(paths.tailscaled, tailscaledArgs(paths), {
      detached: false,
      stdio: 'ignore',
      windowsHide: true,
    });
    daemonChild.on('exit', () => {
      daemonChild = null;
    });
    return { success: true, status: 'RUNNING', mode: 'direct', pid: daemonChild.pid };
  } catch (err) {
    return { success: false, reason: err.message };
  }
}

async function getServiceStatus() {
  if (isDaemonRunning()) return 'RUNNING';
  if (!isWindows) return 'NOT_APPLICABLE';
  const out = await runSc(buildServiceQueryArgs());
  return parseServiceStatus(out);
}

async function startService() {
  if (!isWindows) {
    return startDaemonDirectly();
  }
  const currentStatus = await getServiceStatus();
  if (currentStatus === 'NOT_INSTALLED') {
    // Try service creation first (if elevated); otherwise fallback to portable direct daemon
    await runSc(buildServiceCreateArgs(paths));
    const startOut = await runSc(buildServiceStartArgs());
    const newStatus = parseServiceStatus(startOut);
    if (newStatus === 'RUNNING' || newStatus === 'START_PENDING') {
      return { success: true, status: newStatus, mode: 'service' };
    }
    return startDaemonDirectly();
  }
  const out = await runSc(buildServiceStartArgs());
  const status = parseServiceStatus(out);
  if (status === 'RUNNING' || status === 'START_PENDING') {
    return { success: true, status, mode: 'service', raw: out };
  }
  return startDaemonDirectly();
}

function cleanupOnQuit() {
  if (daemonChild) {
    try {
      daemonChild.kill();
    } catch {
      // ignore
    }
    daemonChild = null;
  }
  host.stop();
}

async function getStatus() {
  try {
    const out = await runCli(['status', '--json'], 15000);
    const parsed = parseStatus(out);
    const hostHealthy = await host.healthCheck(800);
    const serviceStatus = await getServiceStatus();

    let selfUrls = [];
    if (parsed.self) {
      selfUrls = deviceUrls(parsed.self);
    }

    return {
      ok: true,
      data: parsed,
      hostHealthy,
      serviceStatus,
      selfUrls,
      config,
    };
  } catch (err) {
    const serviceStatus = await getServiceStatus();
    return {
      ok: false,
      error: err.message,
      serviceStatus,
      hostHealthy: false,
      selfUrls: [],
      config,
    };
  }
}

async function ensureServe() {
  if (!config.hostEnabled) return;
  for (const port of config.servePorts) {
    try {
      await runCli(buildServeArgs(port), 20000);
    } catch (err) {
      // 443 may be bound by another app; 7443 compat still works
      console.warn(`SyRemote: serve port ${port} notice:`, err.message);
    }
  }
}

async function stopServe() {
  for (const port of config.servePorts) {
    try {
      await runCli(buildServeOffArgs(port), 10000);
    } catch {
      // ignore
    }
  }
}

async function enroll(opts) {
  const args = buildUpArgs({
    loginServer: opts.loginServer || config.loginServer,
    authKey: opts.authKey || '',
    hostname: opts.hostname || config.hostname,
    exitNode: config.exitNode || undefined,
    advertiseExitNode: config.advertiseExitNode,
  });

  await runCli(args, 60000);

  config = saveConfig(configFile, {
    ...config,
    loginServer: opts.loginServer !== undefined ? opts.loginServer : config.loginServer,
    hostname: opts.hostname !== undefined ? opts.hostname : config.hostname,
  });

  if (config.hostEnabled) {
    host.start();
  }
  await ensureServe();
  return getStatus();
}

async function disconnect() {
  await stopServe();
  await runCli(buildDownArgs(), 15000);
  return getStatus();
}

async function logout() {
  await stopServe();
  host.stop();
  await runCli(buildLogoutArgs(), 15000);
  return getStatus();
}

async function setExitNode(target, allowLan = true) {
  if (target) {
    await runCli(buildSetExitNodeArgs(target, allowLan), 15000);
    config = saveConfig(configFile, { ...config, exitNode: target });
  } else {
    await runCli(buildClearExitNodeArgs(), 15000);
    config = saveConfig(configFile, { ...config, exitNode: '' });
  }
  return getStatus();
}

async function toggleAdvertiseExitNode(enabled) {
  await runCli(buildAdvertiseExitNodeArgs(enabled), 15000);
  config = saveConfig(configFile, { ...config, advertiseExitNode: enabled });
  return getStatus();
}

async function toggleHost(enabled) {
  config = saveConfig(configFile, { ...config, hostEnabled: enabled });
  if (enabled) {
    host.start();
    await ensureServe();
  } else {
    await stopServe();
    host.stop();
  }
  return getStatus();
}

async function listDevices() {
  const res = await getStatus();
  if (!res.ok || !res.data) {
    return { ok: false, error: res.error, serviceStatus: res.serviceStatus, devices: [] };
  }

  const peers = res.data.peers || [];
  const devices = [];
  for (const peer of peers) {
    const probe = peer.online
      ? await probeDevice(peer, fetch, 2000)
      : { reachable: false, url: null, status: 0, info: null };
    devices.push({ ...peer, probe });
  }

  return {
    ok: true,
    status: res.data,
    devices,
    hostHealthy: res.hostHealthy,
    serviceStatus: res.serviceStatus,
    selfUrls: res.selfUrls,
  };
}

function openDevice(url, title = 'SyRemote Remote Desktop') {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 600,
    title: `SyRemote — ${title}`,
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  // Enable full keyboard navigation and common accelerators
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown') {
      if (input.key === 'F11') {
        win.setFullScreen(!win.isFullScreen());
        event.preventDefault();
      } else if (input.key === 'F5' || (input.control && input.key.toLowerCase() === 'r')) {
        win.reload();
        event.preventDefault();
      }
    }
  });

  win.loadURL(url);
  return { opened: true, url };
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 960,
    height: 720,
    minWidth: 780,
    minHeight: 560,
    title: 'SyRemote',
    backgroundColor: '#0f172a',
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
  tray.setToolTip('SyRemote - 组网与远程桌面');

  const contextMenu = Menu.buildFromTemplate([
    {
      label: '打开 SyRemote',
      click: () => {
        createWindowIfNeeded();
        mainWindow.show();
      },
    },
    { type: 'separator' },
    {
      label: '刷新设备列表',
      click: () => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('syremote:triggerRefresh');
        }
      },
    },
    { type: 'separator' },
    {
      label: '退出',
      click: () => {
        app.isQuitting = true;
        cleanupOnQuit();
        app.quit();
      },
    },
  ]);

  tray.setContextMenu(contextMenu);
  tray.on('click', () => {
    createWindowIfNeeded();
    mainWindow.isVisible() ? mainWindow.hide() : mainWindow.show();
  });
}

function createWindowIfNeeded() {
  if (!mainWindow || mainWindow.isDestroyed()) {
    createWindow();
  }
}

// Certificate bypass for tailnet nodes & Headscale ACME domains
app.on('certificate-error', (event, webContents, url, error, certificate, callback) => {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname;
    // Allow tailnet MagicDNS names, tailscale IPs, and local dev
    if (
      host === '127.0.0.1' ||
      host === 'localhost' ||
      host.startsWith('100.') ||
      host.includes('.ts.net') ||
      (config.loginServer && host.includes(new URL(config.loginServer).hostname))
    ) {
      event.preventDefault();
      callback(true);
      return;
    }
  } catch {
    // fallback
  }
  callback(false);
});

app.whenReady().then(() => {
  // IPC Handlers
  ipcMain.handle('syremote:getConfig', () => config);
  ipcMain.handle('syremote:saveConfig', (_event, newCfg) => {
    config = saveConfig(configFile, { ...config, ...(newCfg || {}) });
    return config;
  });
  ipcMain.handle('syremote:getStatus', () => getStatus());
  ipcMain.handle('syremote:listDevices', () => listDevices());
  ipcMain.handle('syremote:enroll', (_event, opts) => enroll(opts || {}));
  ipcMain.handle('syremote:disconnect', () => disconnect());
  ipcMain.handle('syremote:logout', () => logout());
  ipcMain.handle('syremote:setExitNode', (_event, target, allowLan) => setExitNode(target, allowLan));
  ipcMain.handle('syremote:toggleAdvertiseExitNode', (_event, enabled) => toggleAdvertiseExitNode(enabled));
  ipcMain.handle('syremote:toggleHost', (_event, enabled) => toggleHost(enabled));
  ipcMain.handle('syremote:openDevice', (_event, url, title) => openDevice(url, title));
  ipcMain.handle('syremote:hostHealth', () => host.healthCheck());
  ipcMain.handle('syremote:getServiceStatus', () => getServiceStatus());
  ipcMain.handle('syremote:startService', () => startService());
  ipcMain.handle('syremote:parseEnrollString', (_event, str) => parseEnrollString(str));
  ipcMain.handle('syremote:copyToClipboard', (_event, text) => {
    clipboard.writeText(text || '');
    return true;
  });

  createWindow();
  createTray();

  startService().catch(() => {});

  if (config.hostEnabled) {
    host.start();
  }
});

app.on('before-quit', () => {
  cleanupOnQuit();
});

app.on('window-all-closed', () => {
  // Stays resident in tray until explicitly quit
});
