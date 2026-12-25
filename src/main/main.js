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
  SOCKET_PIPE,
  windowsPaths,
  cliSocketArgs,
  tailscaledArgs,
  buildServiceQueryArgs,
  parseServiceStatus,
} = require('../core/service');
const { HostManager } = require('../core/host');
const { RelayQuotaTracker } = require('../core/quota');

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
const quotaFile = isWindows
  ? paths.quotaFile
  : path.join(app.getPath('userData'), 'quota.json');

let config = loadConfig(configFile);
const quota = new RelayQuotaTracker(quotaFile);
let mainWindow = null;
let tray = null;
const viewerWindows = new Set();
let quotaTimer = null;
let quotaExpiryInFlight = false;
const host = new HostManager(paths.hostExe, undefined, {
  SYREMOTE_TAILSCALE_CLI: paths.tailscaleCli,
  SYREMOTE_TAILSCALE_SOCKET: SOCKET_PIPE,
  SYREMOTE_TAILSCALED_EXE: paths.tailscaled,
});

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
let lastDaemonHint = '';
const knownPeerHosts = new Set();

function isDaemonRunning() {
  return Boolean(daemonChild && !daemonChild.killed && daemonChild.exitCode === null);
}

function hasExistingState() {
  try {
    const stateFile = path.join(paths.stateDir, 'tailscaled.state');
    if (fs.existsSync(stateFile) && fs.statSync(stateFile).size > 0) return true;
  } catch {
    // ignore
  }
  return Boolean(config.loginServer);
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
    lastDaemonHint = '';
    return { success: true, status: 'RUNNING', mode: 'portable-daemon' };
  }
  if (!fs.existsSync(paths.tailscaled)) {
    lastDaemonHint = '未找到内置 tailscaled.exe，请重新获取完整安装包或运行 npm run fetch-vendor';
    return { success: false, reason: 'tailscaled-not-found', hint: lastDaemonHint };
  }
  fs.mkdirSync(paths.stateDir, { recursive: true });
  fs.mkdirSync(path.dirname(paths.logFile), { recursive: true });
  const logFd = fs.openSync(paths.logFile, 'a');
  try {
    daemonChild = spawn(paths.tailscaled, tailscaledArgs(paths), {
      detached: false,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    });
  } finally {
    fs.closeSync(logFd);
  }
  daemonChild.on('exit', () => {
    daemonChild = null;
  });
  // TUN creation needs elevation; a non-elevated daemon exits quickly.
  // Verify the daemon actually answers before claiming success.
  for (let i = 0; i < 20; i++) {
    if (!isDaemonRunning()) break;
    try {
      await runCli(['status', '--json'], 3000);
      lastDaemonHint = '';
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
  lastDaemonHint = '便携模式需要管理员权限创建虚拟网卡，请右键以管理员身份运行；日志见 SyRemoteData\\logs\\tailscaled.log';
  return {
    success: false,
    reason: 'daemon-did-not-start',
    hint: lastDaemonHint,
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
    lastDaemonHint = '';
    return { success: true, status: serviceStatus, mode: 'service' };
  }
  return startDaemonDirectly();
}

function closeAllViewerWindows() {
  for (const win of Array.from(viewerWindows)) {
    try {
      if (!win.isDestroyed()) win.close();
    } catch {
      // ignore
    }
  }
  viewerWindows.clear();
}

async function enforceRelayQuotaExpiry() {
  if (quotaExpiryInFlight) return;
  quotaExpiryInFlight = true;
  try {
    closeAllViewerWindows();
    await stopServe();
    host.stop(true);
    try {
      await runCli(buildLogoutArgs(), 15000);
    } catch (err) {
      console.warn('SyRemote: relay quota logout failed:', err.message);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('syremote:quotaExpired', quota.snapshot());
      if (!mainWindow.isVisible()) mainWindow.show();
    }
  } finally {
    quotaExpiryInFlight = false;
  }
}

function startQuotaMonitor() {
  if (quotaTimer) return;
  quotaTimer = setInterval(async () => {
    if (quotaExpiryInFlight) return;
    if (!isDaemonRunning() && !hasExistingState()) return;
    try {
      const out = await runCli(['status', '--json'], 8000);
      const parsed = parseStatus(out);
      updateKnownPeerHosts(parsed);
      const update = quota.ingestStatus(parsed);
      if (update.shouldEnforceExpiry) {
        await enforceRelayQuotaExpiry();
      }
    } catch {
      // Daemon not ready or logged out; ignore background tick
    }
  }, 3000);
}

function cleanupOnQuit() {
  if (quotaTimer) {
    clearInterval(quotaTimer);
    quotaTimer = null;
  }
  closeAllViewerWindows();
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

function updateKnownPeerHosts(parsed) {
  knownPeerHosts.clear();
  if (!parsed) return;
  if (parsed.self && parsed.self.dnsName) {
    knownPeerHosts.add(parsed.self.dnsName.toLowerCase());
  }
  for (const peer of parsed.peers || []) {
    if (peer && peer.dnsName) {
      knownPeerHosts.add(peer.dnsName.toLowerCase());
    }
  }
}

async function getStatus() {
  try {
    const out = await runCli(['status', '--json'], 15000);
    const parsed = parseStatus(out);
    updateKnownPeerHosts(parsed);
    const quotaUpdate = quota.ingestStatus(parsed);
    if (quotaUpdate.shouldEnforceExpiry) {
      enforceRelayQuotaExpiry().catch(() => {});
    }
    lastDaemonHint = '';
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
      daemonHint: '',
      selfUrls,
      quota: quotaUpdate.snapshot,
      config,
    };
  } catch (err) {
    const serviceStatus = await getServiceStatus();
    return {
      ok: false,
      error: err.message,
      serviceStatus,
      daemonHint: lastDaemonHint,
      hostHealthy: false,
      selfUrls: [],
      quota: quota.snapshot(),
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

  const svc = await startService();
  if (!svc.success) {
    throw new Error(svc.hint || svc.reason || '网络守护进程未能启动');
  }

  await runCli(args, 60000);
  // Fresh enrollment with a new pre-auth key starts with a clean relay quota.
  quota.resetForNewEnrollment();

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
    return {
      ok: false,
      error: res.error,
      serviceStatus: res.serviceStatus,
      daemonHint: res.daemonHint || '',
      quota: res.quota || quota.snapshot(),
      devices: [],
    };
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
    daemonHint: '',
    quota: res.quota || quota.snapshot(),
    selfUrls: res.selfUrls,
  };
}

function openDevice(rawUrl, title = 'SyRemote Remote Desktop') {
  if (quota.snapshot().expired) {
    throw new Error('中转流量已达 200 MB 上限，本机已失效，请重新申请预授权 Key 入网');
  }
  const url = validateViewerUrl(rawUrl, knownPeerHosts);
  const allowedOrigin = new URL(url).origin;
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

  viewerWindows.add(win);
  win.on('closed', () => {
    viewerWindows.delete(win);
  });

  // Restrict embedded viewer to its validated tailnet origin only
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, targetUrl) => {
    try {
      if (new URL(targetUrl).origin !== allowedOrigin) {
        event.preventDefault();
      }
    } catch {
      event.preventDefault();
    }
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

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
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
  // Portable builds stay zero-install (no registry Run entries, and Windows
  // ignores HKCU\Run entries for admin-elevated executables anyway).
  if (!isWindows || !app.isPackaged || isPortable) return;
  try {
    app.setLoginItemSettings({
      openAtLogin: config.autoStart !== false,
      path: process.execPath,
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
  ipcMain.handle('syremote:getQuota', () => quota.snapshot());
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
  startQuotaMonitor();

  // Only spin up the network daemon & host automatically if the node has
  // previously enrolled or the installed Windows service is already running.
  if (hasExistingState()) {
    startService()
      .then((res) => {
        if (res && res.success && config.hostEnabled && !quota.snapshot().expired) {
          host.start();
        }
      })
      .catch((err) => {
        console.warn('SyRemote: initial daemon start failed:', err.message);
      });
  } else {
    getServiceStatus()
      .then((svcStatus) => {
        if (svcStatus === 'RUNNING' && config.hostEnabled && !quota.snapshot().expired) {
          host.start();
        }
      })
      .catch(() => {});
  }
});

app.on('before-quit', () => {
  cleanupOnQuit();
});

app.on('window-all-closed', () => {
  // Stays resident in tray until explicitly quit
});
