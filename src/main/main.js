'use strict';

/**
 * SyRemote shell (Windows first, portable primary).
 *
 * One portable exe, one tray icon, one window:
 *  - Bundled tailscaled runs as a child process in portable mode
 *    (elevated, for the TUN adapter), or as the SyRemoteNet service
 *    when the optional NSIS installer was used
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
  validateViewerUrl,
} = require('../core/tailscale');
const { loadConfig, saveConfig } = require('../core/config');
const {
  windowsPaths,
  cliSocketArgs,
  tailscaledArgs,
  buildServiceQueryArgs,
  parseServiceStatus,
} = require('../core/service');
const { HostManager } = require('../core/host');

const isWindows = process.platform === 'win32';
// Portable is the primary form: electron-builder's portable target sets
// PORTABLE_EXECUTABLE_DIR to the folder holding the exe the user launched.
// Data lives in SyRemoteData next to the exe (falls back to LocalAppData
// when that folder is not writable); never in the temp extraction dir.
const portableDir = process.env.PORTABLE_EXECUTABLE_DIR || '';
const isPortable = Boolean(portableDir);
const programData = process.env.ProgramData || 'C:\\ProgramData';
const resourceDir = app.isPackaged
  ? (process.resourcesPath || path.join(path.dirname(process.execPath), 'resources'))
  : path.join(__dirname, '..', '..');

function resolveDataRoot() {
  if (!isPortable) return { root: programData, options: {} };
  const candidate = path.join(portableDir, 'SyRemoteData');
  try {
    fs.mkdirSync(candidate, { recursive: true });
    fs.accessSync(candidate, fs.constants.W_OK);
    return { root: candidate, options: { dataSubdir: '' } };
  } catch {
    const local = process.env.LOCALAPPDATA || programData;
    return { root: path.join(local, 'SyRemoteData'), options: { dataSubdir: '' } };
  }
}
const dataRoot = resolveDataRoot();
const paths = windowsPaths(resourceDir, dataRoot.root, dataRoot.options);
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

function logTail(file, lines = 20) {
  try {
    return fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(-lines).join('\n');
  } catch {
    return '';
  }
}

async function startDaemonDirectly() {
  if (isDaemonRunning()) {
    return { success: true, status: 'RUNNING', mode: 'portable-daemon' };
  }
  if (!fs.existsSync(paths.tailscaled)) {
    return { success: false, reason: 'tailscaled-not-found' };
  }
  fs.mkdirSync(paths.stateDir, { recursive: true });
  fs.mkdirSync(path.dirname(paths.logFile), { recursive: true });
  const logFd = fs.openSync(paths.logFile, 'a');
  daemonChild = spawn(paths.tailscaled, tailscaledArgs(paths), {
    detached: false,
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
  });
  daemonChild.on('exit', () => {
    daemonChild = null;
  });
  // TUN creation needs elevation; a non-elevated daemon exits quickly.
  // Verify the daemon actually answers before claiming success.
  for (let i = 0; i < 20; i++) {
    if (!isDaemonRunning()) break;
    try {
      await runCli(['status', '--json'], 3000);
      return { success: true, status: 'RUNNING', mode: 'portable-daemon', pid: daemonChild.pid };
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
  }
  const tail = logTail(paths.logFile);
  if (daemonChild) {
    try { daemonChild.kill(); } catch { /* ignore */ }
    daemonChild = null;
  }
  return {
    success: false,
    reason: 'daemon-did-not-start',
    hint: '便携模式需要管理员权限创建虚拟网卡，请右键以管理员身份运行；日志见 SyRemoteData\\logs\\tailscaled.log',
    logTail: tail,
  };
}

async function getServiceStatus() {
  if (isDaemonRunning()) return 'RUNNING';
  if (!isWindows) return 'NOT_APPLICABLE';
  const out = await runSc(buildServiceQueryArgs());
  return parseServiceStatus(out);
}

async function startService() {
  // Portable primary: the daemon is our child process. The SyRemoteNet
  // service only exists when the optional NSIS installer registered it;
  // the shell never creates services (a portable exe lives in a temp
  // extraction dir, so a service binPath pointing there would break).
  const serviceStatus = await getServiceStatus();
  if (serviceStatus === 'RUNNING' || serviceStatus === 'START_PENDING') {
    return { success: true, status: serviceStatus, mode: 'service' };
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
    host.stop(true);
  }
  return getStatus();
}

async function listDevices() {
  const res = await getStatus();
  if (!res.ok || !res.data) {
    return { ok: false, error: res.error, serviceStatus: res.serviceStatus, devices: [] };
  }

  const peers = res.data.peers || [];
  const devices = await Promise.all(
    peers.map(async (peer) => {
      const probe = peer.online
        ? await probeDevice(peer, fetch, 2000)
        : { reachable: false, url: null, status: 0, info: null };
      return { ...peer, probe };
    }),
  );

  return {
    ok: true,
    status: res.data,
    devices,
    hostHealthy: res.hostHealthy,
    serviceStatus: res.serviceStatus,
    selfUrls: res.selfUrls,
  };
}

function openDevice(rawUrl, title = 'SyRemote Remote Desktop') {
  const url = validateViewerUrl(rawUrl);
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
  const trayIconPath = path.join(__dirname, '..', '..', 'assets', 'tray.png');
  tray = new Tray(
    fs.existsSync(trayIconPath) ? nativeImage.createFromPath(trayIconPath) : nativeImage.createEmpty(),
  );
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

function applyAutoStart() {
  if (!isWindows || !app.isPackaged) return;
  try {
    app.setLoginItemSettings({
      openAtLogin: config.autoStart !== false,
      path: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath,
    });
  } catch {
    // login item is best-effort
  }
}

app.whenReady().then(() => {
  // IPC Handlers
  ipcMain.handle('syremote:getConfig', () => config);
  ipcMain.handle('syremote:saveConfig', (_event, newCfg) => {
    config = saveConfig(configFile, { ...config, ...(newCfg || {}) });
    applyAutoStart();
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
  applyAutoStart();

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
