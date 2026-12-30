'use strict';

/**
 * SyRemote Desktop Frontend — Redesigned Task-First UI (860x580 / min 740x500)
 * - Strictly preserves all Tauri IPC, permissions, security checks, and safe DOM construction.
 * - Theme follows OS preference by default while preserving existing user choices.
 */

const $ = (id) => document.getElementById(id);

const tauriCore = window.__TAURI__ && window.__TAURI__.core;
const tauriEvent = window.__TAURI__ && window.__TAURI__.event;
const tauriClipboard = window.__TAURI__ && window.__TAURI__.clipboardManager;
const tauriWindowApi = window.__TAURI__ && window.__TAURI__.window;

const THEME_STORAGE_KEY = 'syremote-theme-v2';

const state = {
  meta: null,
  config: null,
  status: null,
  selfUrls: [],
  devices: [],
  account: {
    loggedIn: false,
    serverUrl: '',
    username: '',
    displayName: '',
    plan: 'free',
    isAdmin: false,
    headscaleUserId: 0,
    devicesCount: 0,
  },
  accountDevices: [],
  assistSelf: null,
  assistMode: 'out', // 'out' | 'in'
  assistCodeVisible: false,
  assistTargetPartnerId: '',
  authMode: 'login',
  authReturnView: null,
  view: 'devices', // 'devices' | 'assist' | 'access' | 'settings'
  settingsSub: null, // null | 'account' | 'connection' | 'appearance' | 'about' | 'advanced'
  scope: 'remote', // 'remote' | 'all' (Pro only)
  themeChoice: 'system', // 'system' | 'light' | 'dark'
  refreshing: false,
  timer: null,
  lastUpdateCheck: null,
  offlineGroupOpen: false,
  detailDevice: null,
  confirmOpen: false,
  connectingIds: new Set(),
  deviceOrder: [],
  lastListSignature: '',
  editAuthServer: false,
  hostHealthy: false,
  unlockActive: false,
  unlockBusy: false,
  unlockAvailable: false,
  unlockRevision: 0,
  networkIssue: '',
  awaitingMacStartup: false,
  serveHint: '',
  contextEpoch: 1,
  assistSelfSeq: 0,
  pendingAssistWrite: null,
};

function bumpDesktopContextEpoch() {
  state.contextEpoch += 1;
  state.awaitingMacStartup = false;
  state.pendingAssistWrite = null;
  state.assistSelfSeq += 1;
  state.accountSessionSeq = (state.accountSessionSeq || 0) + 1;
  state.accountDevicesSeq = (state.accountDevicesSeq || 0) + 1;
  if (typeof desktopAssistExpiryTimer !== 'undefined' && desktopAssistExpiryTimer) {
    clearTimeout(desktopAssistExpiryTimer);
    desktopAssistExpiryTimer = null;
  }
  return state.contextEpoch;
}

function isProEnabled() {
  return Boolean(state.account && state.account.loggedIn && state.account.plan === 'pro');
}

async function invoke(cmd, args = {}) {
  if (!tauriCore || typeof tauriCore.invoke !== 'function') {
    throw new Error('Tauri 运行环境不可用');
  }
  return tauriCore.invoke(cmd, args);
}

async function copyText(text) {
  if (tauriClipboard && typeof tauriClipboard.writeText === 'function') {
    await tauriClipboard.writeText(text);
    return;
  }
  await navigator.clipboard.writeText(text);
}

async function readClipboardText() {
  if (tauriClipboard && typeof tauriClipboard.readText === 'function') {
    return tauriClipboard.readText();
  }
  return navigator.clipboard.readText();
}

// --- Theme (Follows OS by default, preserves user choice) ---
const systemThemeMq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;

function resolveTheme(choice) {
  if (choice === 'light' || choice === 'dark') return choice;
  return systemThemeMq && systemThemeMq.matches ? 'dark' : 'light';
}

function applyThemeChoice(choice, persist = true) {
  const normalized = choice === 'light' || choice === 'dark' ? choice : 'system';
  state.themeChoice = normalized;
  document.documentElement.dataset.theme = resolveTheme(normalized);
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, normalized);
    } catch {
      // ignore storage errors
    }
  }
  const labels = { system: '跟随系统', light: '浅色', dark: '深色' };
  const summary = $('settings-theme-summary');
  if (summary) summary.textContent = labels[normalized];
  document.querySelectorAll('.theme-option').forEach((btn) => {
    btn.setAttribute('aria-checked', btn.dataset.themeChoice === normalized ? 'true' : 'false');
  });
}

function initTheme() {
  let saved = 'system';
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') saved = raw;
  } catch {
    // ignore
  }
  applyThemeChoice(saved, false);
  if (systemThemeMq && typeof systemThemeMq.addEventListener === 'function') {
    systemThemeMq.addEventListener('change', () => {
      if (state.themeChoice === 'system') applyThemeChoice('system', false);
    });
  }
}

// --- Window Controls ---
function getCurrentTauriWindow() {
  if (tauriWindowApi && typeof tauriWindowApi.getCurrentWindow === 'function') {
    return tauriWindowApi.getCurrentWindow();
  }
  return null;
}

function setupWindowControls() {
  $('win-min-btn').addEventListener('click', async () => {
    const win = getCurrentTauriWindow();
    if (win && typeof win.minimize === 'function') await win.minimize();
  });
  $('win-max-btn').addEventListener('click', async () => {
    const win = getCurrentTauriWindow();
    if (win && typeof win.toggleMaximize === 'function') await win.toggleMaximize();
  });
  $('win-close-btn').addEventListener('click', async () => {
    const win = getCurrentTauriWindow();
    if (win && typeof win.close === 'function') await win.close();
  });
  const topbar = document.querySelector('.workspace-topbar');
  if (topbar) {
    topbar.addEventListener('dblclick', async (e) => {
      if (e.target.closest('button, input, a')) return;
      const win = getCurrentTauriWindow();
      if (win && typeof win.toggleMaximize === 'function') await win.toggleMaximize();
    });
  }
}

// --- Modal Confirmation Dialog (Positional arguments only) ---
function confirmAction(title, message, confirmLabel = '确定', cancelLabel = '取消', isDanger = false) {
  const dialog = $('confirm-dialog');
  if (state.confirmOpen || dialog.open) return Promise.resolve(false);
  state.confirmOpen = true;

  $('confirm-title').textContent = title;
  $('confirm-message').textContent = message;
  const okBtn = $('confirm-ok-btn');
  okBtn.textContent = confirmLabel;
  okBtn.className = `btn btn-sm ${isDanger ? 'btn-danger' : 'btn-primary'}`;
  $('confirm-cancel-btn').textContent = cancelLabel;
  dialog.returnValue = '';

  return new Promise((resolve) => {
    const onClose = () => {
      state.confirmOpen = false;
      const accepted = dialog.returnValue === 'confirm';
      dialog.returnValue = '';
      resolve(accepted);
    };
    dialog.addEventListener('close', onClose, { once: true });
    dialog.showModal();
  });
}

// --- Toast ---
let toastTimer = null;
function showToast(message, duration = 3200) {
  const toast = $('toast');
  $('toast-text').textContent = message;
  const live = $('sr-live-region');
  if (live) {
    live.textContent = '';
    requestAnimationFrame(() => { live.textContent = message; });
  }
  try {
    if (typeof toast.showPopover === 'function') {
      if (toast.matches(':popover-open')) toast.hidePopover();
      toast.showPopover();
    } else {
      toast.classList.add('open');
    }
  } catch {
    // ignore
  }
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    try {
      if (typeof toast.hidePopover === 'function' && toast.matches(':popover-open')) {
        toast.hidePopover();
      } else {
        toast.classList.remove('open');
      }
    } catch {
      // ignore
    }
  }, duration);
}

// --- Formatting & Safe SVG Builders ---
function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function stripErrorPrefix(err) {
  return String(err || '').replace(/^\[[A-Z0-9_]+\]\s*/, '').trim();
}

function formatPartnerId(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length !== 9) return digits || '--- --- ---';
  return `${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6, 9)}`;
}

function formatRemainingTime(isoStr) {
  if (!isoStr) return '';
  const diffMs = Date.parse(isoStr) - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return '已过期，请重新获取';
  const mins = Math.ceil(diffMs / 60000);
  if (mins >= 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m > 0 ? `剩余 ${h} 小时 ${m} 分钟` : `剩余 ${h} 小时`;
  }
  return `剩余 ${mins} 分钟`;
}

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

function detectOsKind(osName) {
  const lower = String(osName || '').toLowerCase();
  if (lower.includes('mac') || lower.includes('darwin') || lower.includes('osx')) return 'macos';
  if (lower.includes('win')) return 'windows';
  if (lower.includes('linux') || lower.includes('ubuntu') || lower.includes('debian') || lower.includes('fedora') || lower.includes('arch')) return 'linux';
  if (lower.includes('android')) return 'android';
  if (lower.includes('ios')) return 'ios';
  return 'unknown';
}

function formatOsLabel(osName) {
  const kind = detectOsKind(osName);
  if (kind === 'windows') return 'Windows';
  if (kind === 'macos') return 'macOS';
  if (kind === 'linux') return 'Linux';
  if (kind === 'android') return 'Android';
  if (kind === 'ios') return 'iOS';
  return osName ? String(osName) : '电脑';
}

function createDeviceIcon(osKind) {
  const svg = svgEl('svg', { width: 38, height: 32, viewBox: '0 0 40 34', fill: 'none', 'aria-hidden': 'true' });
  const palettes = {
    windows: ['#3B6FE8', '#7FA7FF'],
    macos: ['#E88A5A', '#F4B88F'],
    linux: ['#7E6BE3', '#B0A0F4'],
    unknown: ['#64748B', '#94A3B8'],
    android: ['#22A06B', '#6EE7B7'],
    ios: ['#475569', '#94A3B8'],
  };
  const [c1, c2] = palettes[osKind] || palettes.unknown;
  const gradId = `g-${osKind}-${Math.random().toString(36).slice(2, 7)}`;
  const defs = svgEl('defs');
  const lg = svgEl('linearGradient', { id: gradId, x1: '0', y1: '0', x2: '1', y2: '1' });
  lg.append(
    svgEl('stop', { offset: '0%', 'stop-color': c1 }),
    svgEl('stop', { offset: '100%', 'stop-color': c2 }),
  );
  defs.appendChild(lg);
  svg.appendChild(defs);

  if (osKind === 'macos') {
    svg.append(
      svgEl('rect', { x: 5, y: 3, width: 30, height: 21, rx: 3.5, fill: '#334155' }),
      svgEl('rect', { x: 7.5, y: 5.5, width: 25, height: 16, rx: 2, fill: `url(#${gradId})` }),
      svgEl('path', { d: 'M2 25.5h36l-1.5 2.5a2 2 0 0 1-1.7 1H5.2a2 2 0 0 1-1.7-1L2 25.5Z', fill: '#94A3B8' }),
    );
  } else {
    svg.append(
      svgEl('rect', { x: 3, y: 2, width: 34, height: 23, rx: 4, fill: '#334155' }),
      svgEl('rect', { x: 5.5, y: 4.5, width: 29, height: 18, rx: 2.2, fill: `url(#${gradId})` }),
      svgEl('rect', { x: 17, y: 25, width: 6, height: 4, fill: '#94A3B8' }),
      svgEl('rect', { x: 11, y: 29, width: 18, height: 2.5, rx: 1.25, fill: '#94A3B8' }),
    );
  }
  return svg;
}

function createKebabSvg() {
  const svg = svgEl('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': 'true' });
  svg.append(
    svgEl('circle', { cx: 5, cy: 12, r: 1.8 }),
    svgEl('circle', { cx: 12, cy: 12, r: 1.8 }),
    svgEl('circle', { cx: 19, cy: 12, r: 1.8 }),
  );
  return svg;
}

function createArrowOutSvg() {
  const svg = svgEl('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': 2.1, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
  svg.append(svgEl('path', { d: 'M7 17 17 7' }), svgEl('path', { d: 'M8 7h9v9' }));
  return svg;
}

// --- Device Status Helpers ---
function isDeviceControllable(device) {
  return Boolean(device && device.online && device.probe && device.probe.reachable && device.probe.url);
}

function isExitNodeOption(device) {
  if (!device) return false;
  if (device.exitNodeOption) return true;
  const owned = typeof findOwnedAccountDevice === 'function' ? findOwnedAccountDevice(device) : null;
  return Boolean(owned && owned.exitNodeOption);
}

function isDeviceCurrentExit(device, currentExitNode) {
  return Boolean(
    currentExitNode && (
      currentExitNode === device.dnsName ||
      currentExitNode === device.ipv4 ||
      (Array.isArray(device.ips) && device.ips.includes(currentExitNode))
    ),
  );
}

function getDeviceSessionInfo(device) {
  const count = Number(device && device.probe && device.probe.activeSessions) || 0;
  if (count <= 0) return { count: 0, label: '', isOccupied: false };

  const selfId = state.status && state.status.selfNode ? state.status.selfNode.id : '';
  const peerIds = Array.isArray(device.probe && device.probe.controllerPeerIds)
    ? device.probe.controllerPeerIds
    : [];

  let others = 0;
  if (peerIds.length > 0) {
    for (const pid of peerIds) {
      if (!selfId || pid !== selfId) others += 1;
    }
    if (others > 0) return { count, label: '有人使用', isOccupied: true };
    return { count, label: '使用中', isOccupied: true };
  }
  return { count, label: '使用中', isOccupied: true };
}

function getDeviceStatusMeta(device) {
  if (device?.directoryOnly) return { text: '组网未同步', dot: 'dot-yellow', cls: 'warn' };
  if (!device || !device.online) {
    return { text: '离线', dot: 'dot-gray', cls: 'offline' };
  }
  if (!isDeviceControllable(device)) {
    if (isProEnabled() && isExitNodeOption(device)) {
      return { text: '在线 · 可作出口', dot: 'dot-green', cls: '' };
    }
    return { text: '在线 · 未开远控', dot: 'dot-gray', cls: 'offline' };
  }
  const sess = getDeviceSessionInfo(device);
  if (sess.isOccupied) {
    return { text: sess.label, dot: 'dot-yellow', cls: 'warn' };
  }
  if (device.isDirect === false) {
    return { text: '中转 · 计入额度', dot: 'dot-green', cls: '' };
  }
  return { text: '可连接', dot: 'dot-green', cls: '' };
}

function formatRouteLabel(device) {
  if (!device || !device.online) return '离线';
  if (device.isDirect === true) return '直连';
  if (device.isDirect === false) {
    return device.relay ? `中转 (${device.relay}) · 估算` : '中转 · 估算';
  }
  return '通道未知';
}

function accountMatchesNetwork() {
  const local = state.config?.loginServer?.replace(/\/+$/, '');
  const server = state.account?.serverUrl?.replace(/\/+$/, '');
  return !local || !server || local === server;
}

function findOwnedAccountDevice(device) {
  if (!accountMatchesNetwork()) return null;
  if (!device || !Array.isArray(state.accountDevices) || !state.accountDevices.length) return null;
  const numId = Number(device.id);
  if (!Number.isFinite(numId) || numId <= 0) return null;
  // C05/D03: Match strictly by numeric node ID + publicKey/nodeKey. Never infer ownership by DNS or incomplete key.
  const row = state.accountDevices.find((item) => Number(item.id) === numId);
  const ad = row?.pendingRemoval ? { ...row, ...row.pendingRemoval } : row;
  if (device.epoch != null && Boolean(ad?.pendingRemoval) !== device.removing) return null;
  if (!ad) return null;
  const localKey = String(device.publicKey || device.nodeKey || '').trim().toLowerCase();
  const accKey = String(ad.nodeKey || ad.publicKey || '').trim().toLowerCase();
  if (!localKey || localKey !== accKey || !ad.deviceId || !(ad.bindingGeneration > 0)) return null;
  if (device.binding && (device.binding.deviceId !== ad.deviceId ||
      device.binding.bindingGeneration !== ad.bindingGeneration)) return null;
  return ad;
}

function detailSnapshot(device) {
  const ad = findOwnedAccountDevice(device);
  const binding = ad && Object.freeze({
    nodeKey: ad.nodeKey || ad.publicKey,
    deviceId: ad.deviceId,
    bindingGeneration: ad.bindingGeneration,
  });
  return Object.freeze({ ...device, binding, removing: Boolean(ad?.pendingRemoval), epoch: state.contextEpoch,
    server: state.account?.serverUrl, username: state.account?.username });
}

function currentDetail(device) {
  return device && device.epoch === state.contextEpoch &&
    device.server === state.account?.serverUrl && device.username === state.account?.username;
}

function managementTarget(device) {
  if (!state.account?.loggedIn || !currentDetail(device) || !device.binding) return null;
  const owned = findOwnedAccountDevice(device);
  return owned && { nodeId: owned.id, binding: device.binding };
}

// --- Navigation & Views ---
function showView(viewName, subPage = null) {
  if (state.view === 'assist' && viewName !== 'assist') {
    state.assistCodeVisible = false;
  }
  state.view = viewName;
  $('view-devices').hidden = viewName !== 'devices';
  $('view-assist').hidden = viewName !== 'assist';
  $('view-access').hidden = viewName !== 'access';
  $('view-settings').hidden = viewName !== 'settings';

  const navMap = {
    devices: 'nav-devices',
    assist: 'nav-assist',
    access: 'nav-access',
    settings: 'nav-settings',
  };
  Object.entries(navMap).forEach(([v, id]) => {
    const el = $(id);
    const active = v === viewName;
    el.classList.toggle('active', active);
    if (active) el.setAttribute('aria-current', 'page');
    else el.removeAttribute('aria-current');
  });

  if (viewName === 'settings') {
    showSettingsSub(subPage);
  }
  if (viewName === 'assist') {
    renderAssistView();
    if (state.account && state.account.loggedIn) loadAssistSelf(true);
  }
  if (viewName === 'access') {
    renderAccessView();
  }
}

function showSettingsSub(subPage) {
  state.settingsSub = subPage || null;
  $('settings-home').hidden = Boolean(subPage);
  $('settings-sub-account').hidden = subPage !== 'account';
  $('settings-sub-connection').hidden = subPage !== 'connection';
  $('settings-sub-appearance').hidden = subPage !== 'appearance';
  $('settings-sub-about').hidden = subPage !== 'about';
  $('settings-sub-advanced').hidden = subPage !== 'advanced';
}

function applyProVisibility() {
  if (!isProEnabled() && state.scope === 'all') {
    state.scope = 'remote';
  }
  document.querySelectorAll('[data-pro-feature="true"]').forEach((el) => {
    el.hidden = !isProEnabled();
  });
  $('scope-remote-btn').classList.toggle('active', state.scope === 'remote');
  $('scope-remote-btn').setAttribute('aria-selected', state.scope === 'remote' ? 'true' : 'false');
  $('scope-all-btn').classList.toggle('active', state.scope === 'all');
  $('scope-all-btn').setAttribute('aria-selected', state.scope === 'all' ? 'true' : 'false');
}

// --- Connect Action ---
async function connectToDevice(device) {
  // G05/A02: Resolve bound devices from latest state.devices and lock identity across confirmation.
  const hasId = Boolean(device && device.id !== undefined && device.id !== null && String(device.id) !== '');
  const resolveLatest = () => {
    if (!hasId) return device;
    if (!Array.isArray(state.devices)) return null;
    return state.devices.find((d) => String(d.id) === String(device.id)) || null;
  };
  let latest = resolveLatest();
  if (!latest) {
    showToast('设备已不在当前列表中，请刷新后重试');
    return;
  }
  if (!isDeviceControllable(latest)) {
    showToast(latest.online ? '暂时连不上这台电脑，请检查对方是否允许远程控制' : '设备当前离线');
    return;
  }
  const key = latest.id || latest.probe.url;
  if (state.connectingIds.has(key)) return;

  const expectedEpoch = state.contextEpoch;
  const expectedPubKey = String(device.publicKey || device.nodeKey || latest.publicKey || latest.nodeKey || '').trim().toLowerCase();
  const initPubKey = String(latest.publicKey || latest.nodeKey || '').trim().toLowerCase();
  if (device.removing || (expectedPubKey && initPubKey !== expectedPubKey) ||
      (device.epoch != null && !currentDetail(device)) || (device.binding && !findOwnedAccountDevice(device))) {
    showToast('目标设备身份已变化，请重新选择');
    return;
  }
  const sess = getDeviceSessionInfo(latest);

  state.connectingIds.add(key);
  renderDevicesList(true);
  try {
    if (sess.isOccupied) {
      const devName = deviceLabel(latest) || '这台电脑';
      const desc = sess.label === '有人使用'
        ? `其他设备正在控制 ${devName}。继续连接可能会共享画面和键鼠操作。`
        : `检测到 ${devName} 当前存在远控会话。继续连接可能会共享画面和键鼠操作。`;
      const ok = await confirmAction('这台电脑有人在用', desc, '继续连接', '取消', false);
      if (!ok) return;
      if (state.contextEpoch !== expectedEpoch) {
        showToast('账号上下文已变化，已取消连接');
        return;
      }
      // Re-check target existence, identity, and latest reachable URL after dialog wait.
      latest = resolveLatest();
      if (!latest || !isDeviceControllable(latest)) {
        showToast('目标状态已变化，已取消连接');
        return;
      }
      const latestPubKey = String(latest.publicKey || latest.nodeKey || '').trim().toLowerCase();
      if ((expectedPubKey && latestPubKey !== expectedPubKey) || (device.binding && !managementTarget(device))) {
        showToast('目标设备身份已变化，已取消连接');
        return;
      }
    }

    await invoke('open_device', {
      rawUrl: latest.probe.url,
      title: deviceLabel(latest) || '远程桌面',
    });
    showToast(`已打开 ${deviceLabel(latest) || '远程桌面'} 控制窗口，正在等待连接...`);
  } catch (err) {
    showToast(`连接失败: ${stripErrorPrefix(err)}`, 4500);
  } finally {
    state.connectingIds.delete(key);
    renderDevicesList(true);
  }
}

// --- Device List Rendering (Stable order + minimal DOM churn) ---
function createDeviceRow(device) {
  const row = document.createElement('div');
  row.className = 'device-row';
  row.dataset.deviceId = String(device.id || device.hostName || '');

  const iconWrap = document.createElement('span');
  iconWrap.className = 'device-icon-wrap';
  iconWrap.appendChild(createDeviceIcon(detectOsKind(device.os)));

  const mainBtn = document.createElement('button');
  mainBtn.type = 'button';
  mainBtn.className = 'device-main-btn';
  mainBtn.title = device.hostName || '未命名设备';
  const nameEl = document.createElement('span');
  nameEl.className = 'device-name';
  nameEl.textContent = device.hostName || '未命名设备';
  const osEl = document.createElement('span');
  osEl.className = 'device-os';
  osEl.textContent = formatOsLabel(device.os);
  mainBtn.append(nameEl, osEl);
  mainBtn.addEventListener('click', () => openDeviceDetail(device));

  const statusMeta = getDeviceStatusMeta(device);
  const statusEl = document.createElement('div');
  statusEl.className = `device-status-cell${statusMeta.cls ? ` ${statusMeta.cls}` : ''}`;
  const dot = document.createElement('span');
  dot.className = `status-dot ${statusMeta.dot}`;
  const stText = document.createElement('span');
  stText.textContent = statusMeta.text;
  statusEl.append(dot, stText);

  const actionSlot = document.createElement('div');
  const key = device.id || (device.probe && device.probe.url) || '';
  if (isDeviceControllable(device)) {
    const connBtn = document.createElement('button');
    connBtn.type = 'button';
    connBtn.className = 'btn-connect';
    connBtn.disabled = state.connectingIds.has(key);
    if (connBtn.disabled) {
      connBtn.textContent = '连接中';
    } else {
      const label = document.createElement('span');
      label.textContent = '连接';
      connBtn.append(label, createArrowOutSvg());
    }
    connBtn.setAttribute('aria-label', `连接 ${device.hostName || '电脑'}`);
    connBtn.addEventListener('click', () => connectToDevice(device));
    actionSlot.appendChild(connBtn);
  } else {
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'btn btn-secondary btn-sm';
    retryBtn.textContent = '详情';
    retryBtn.addEventListener('click', () => openDeviceDetail(device));
    actionSlot.appendChild(retryBtn);
  }

  const kebabBtn = document.createElement('button');
  kebabBtn.type = 'button';
  kebabBtn.className = 'device-kebab';
  kebabBtn.title = '更多';
  kebabBtn.setAttribute('aria-label', `${device.hostName || '电脑'} 更多操作`);
  kebabBtn.appendChild(createKebabSvg());
  kebabBtn.addEventListener('click', () => openDeviceDetail(device));

  row.append(iconWrap, mainBtn, statusEl, actionSlot, kebabBtn);
  return row;
}

function getOrderedDevices(list) {
  const rank = new Map();
  state.deviceOrder.forEach((id, idx) => rank.set(id, idx));
  const sorted = [...list].sort((a, b) => {
    const ra = rank.has(a.id) ? rank.get(a.id) : Number.MAX_SAFE_INTEGER;
    const rb = rank.has(b.id) ? rank.get(b.id) : Number.MAX_SAFE_INTEGER;
    if (ra !== rb) return ra - rb;
    const ca = Number(isDeviceControllable(b)) - Number(isDeviceControllable(a));
    if (ca !== 0) return ca;
    return String(a.hostName || '').localeCompare(String(b.hostName || ''));
  });
  sorted.forEach((d) => {
    if (d.id && !rank.has(d.id)) {
      state.deviceOrder.push(d.id);
      rank.set(d.id, state.deviceOrder.length - 1);
    }
  });
  return sorted;
}

function deviceLabel(device) {
  return findOwnedAccountDevice(device)?.displayName || device?.hostName;
}

function visibleComputers(showAll) {
  const desktop = os => /^(windows|darwin|macos|linux)$/i.test(os);
  const rows = state.devices.filter(d => {
    if (showAll) return true;
    return isDeviceControllable(d);
  }).map(d => ({ ...d, hostName: deviceLabel(d) }));

  // Directory-only entries have no verified peer key or URL and only appear in 全部组网.
  const self = state.status?.selfNode;
  if (showAll && state.account?.loggedIn && accountMatchesNetwork() && self && state.status.backendState === 'Running') {
    const known = new Set([self, ...state.devices].map(d => String(d.id)));
    for (const d of state.accountDevices || []) {
      if (known.has(String(d.id)) || !d.online || !desktop(d.os) || !d.deviceId ||
          !d.nodeKey || !(d.bindingGeneration > 0) || d.pendingRemoval) continue;
      rows.push({ id: String(d.id), os: d.os, online: true, directoryOnly: true,
        hostName: d.displayName || d.hostname || d.givenName });
    }
  }
  return rows;
}

function renderDevicesList(force = false) {
  const wrap = $('devices-list-wrap');
  const query = ($('device-search').value || '').trim().toLowerCase();
  const controllable = state.devices.filter(isDeviceControllable);
  const countLabel = $('devices-count-label');

  if (!state.devices.length) {
    countLabel.textContent = '0 台可连接';
  } else {
    countLabel.textContent = `${controllable.length} 台可连接`;
  }

  const baseList = visibleComputers(isProEnabled() && state.scope === 'all');
  const filtered = baseList.filter((d) => {
    if (!query) return true;
    return (
      String(d.hostName || '').toLowerCase().includes(query) ||
      formatOsLabel(d.os).toLowerCase().includes(query)
    );
  });

  const sig = JSON.stringify({
    query,
    scope: state.scope,
    loggedIn: state.account.loggedIn,
    network: state.status?.backendState,
    issue: state.networkIssue,
    enrolling: state.autoEnrolling,
    connecting: [...state.connectingIds],
    items: filtered.map((d) => [d.id, d.publicKey, d.directoryOnly, d.probe?.failure, d.hostName, d.os, d.online, isDeviceControllable(d), d.probe && d.probe.url, d.isDirect, d.probe && d.probe.activeSessions]),
  });
  if (!force && sig === state.lastListSignature) return;
  state.lastListSignature = sig;

  const focusedBtn = document.activeElement && wrap.contains(document.activeElement)
    ? {
        id: document.activeElement.closest('.device-row')?.dataset.deviceId || '',
        cls: document.activeElement.className || '',
      }
    : null;

  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const h = document.createElement('h3');
    const p = document.createElement('p');
    const actions = document.createElement('div');
    actions.className = 'empty-state-actions';

    if (query) {
      h.textContent = '没有匹配的电脑';
      p.textContent = '请更换关键词或清空搜索条件。';
      const clearBtn = document.createElement('button');
      clearBtn.type = 'button';
      clearBtn.className = 'btn btn-secondary btn-sm';
      clearBtn.textContent = '清空搜索';
      clearBtn.addEventListener('click', () => {
        $('device-search').value = '';
        renderDevicesList(true);
        $('device-search').focus();
      });
      actions.appendChild(clearBtn);
    } else if (!state.account.loggedIn && !state.devices.length) {
      h.textContent = '登录后，在这里连接你的电脑';
      p.textContent = '登录账号自动同步名下电脑，也可使用邀请链接加入网络。';
      const loginBtn = document.createElement('button');
      loginBtn.type = 'button';
      loginBtn.className = 'btn btn-primary btn-sm';
      loginBtn.textContent = '登录';
      loginBtn.addEventListener('click', () => openAuthDialog('login'));
      const invBtn = document.createElement('button');
      invBtn.type = 'button';
      invBtn.className = 'btn btn-secondary btn-sm';
      invBtn.textContent = '使用邀请链接';
      invBtn.addEventListener('click', () => showView('settings', 'advanced'));
      actions.append(loginBtn, invBtn);
    } else if (state.networkIssue) {
      h.textContent = '本机网络服务尚未就绪';
      p.textContent = state.networkIssue;
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'btn btn-primary btn-sm';
      retry.textContent = state.meta?.platform === 'macos' ? '授权并启动网络服务' : '重试启动';
      retry.addEventListener('click', () => $('btn-start-service').click());
      actions.appendChild(retry);
    } else if (state.account.loggedIn && state.status?.backendState !== 'Running') {
      h.textContent = state.autoEnrolling ? '正在自动接入网络...' : '本机尚未接入网络';
      p.textContent = `已登录账号 @${state.account.username || ''}，点击接入后即可同步并连接名下电脑。`;
      const enrollBtn = document.createElement('button');
      enrollBtn.type = 'button';
      enrollBtn.className = 'btn btn-primary btn-sm';
      enrollBtn.textContent = state.autoEnrolling ? '接入中...' : '接入网络';
      enrollBtn.disabled = Boolean(state.autoEnrolling);
      enrollBtn.addEventListener('click', () => runAutoEnrollForAccount(false));
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn btn-secondary btn-sm';
      retryBtn.textContent = '重新检测';
      retryBtn.addEventListener('click', () => refresh(true));
      actions.append(enrollBtn, retryBtn);
    } else {
      h.textContent = '暂时没有可连接的电脑';
      p.textContent = '在另一台电脑登录同一账号，开启「允许远程控制本机」。';
      const retryBtn = document.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'btn btn-secondary btn-sm';
      retryBtn.textContent = '重新检测';
      retryBtn.addEventListener('click', () => refresh(true));
      actions.appendChild(retryBtn);
    }

    empty.append(h, p, actions);
    wrap.replaceChildren(empty);
    return;
  }

  const ordered = getOrderedDevices(filtered);
  const online = ordered.filter((d) => d.online);
  const offline = ordered.filter((d) => !d.online);

  const nodes = online.map((d) => createDeviceRow(d));
  if (offline.length > 0) {
    const details = document.createElement('details');
    details.className = 'offline-group';
    details.open = Boolean(state.offlineGroupOpen || query || online.length === 0);
    details.addEventListener('toggle', () => {
      if (!query && online.length > 0) state.offlineGroupOpen = details.open;
    });
    const summary = document.createElement('summary');
    summary.textContent = `离线设备 (${offline.length})`;
    details.append(summary, ...offline.map((d) => createDeviceRow(d)));
    nodes.push(details);
  }

  wrap.replaceChildren(...nodes);

  if (focusedBtn && focusedBtn.id) {
    const row = wrap.querySelector(`.device-row[data-device-id="${CSS.escape(focusedBtn.id)}"]`);
    if (row) {
      const target = row.querySelector(focusedBtn.cls.includes('btn-connect') ? '.btn-connect' : focusedBtn.cls.includes('device-kebab') ? '.device-kebab' : '.device-main-btn');
      if (target) target.focus({ preventScroll: true });
    }
  }
}

// --- Device Detail Modal ---
function openDeviceDetail(device) {
  device = detailSnapshot(device);
  state.detailDevice = device;
  const dialog = $('device-detail-dialog');
  const reachable = isDeviceControllable(device);
  const isSelf = Boolean(state.status && state.status.selfNode && state.status.selfNode.id === device.id);
  const currentExitNode = (state.config && state.config.exitNode) || '';
  const isCurrentExit = isDeviceCurrentExit(device, currentExitNode);

  $('detail-title').textContent = device.hostName || '未命名设备';
  $('detail-os-text').textContent = formatOsLabel(device.os);
  const statusMeta = getDeviceStatusMeta(device);
  $('detail-status-text').textContent = statusMeta.text;
  let remoteStatus = device.online ? device.probe?.failure || '未检测到远控服务' : '离线';
  if (device.directoryOnly) remoteStatus = '账号设备在线，本机组网尚未同步，请检查网络连接后刷新';
  $('detail-remote').textContent = reachable ? '就绪' : remoteStatus;
  $('detail-channel-text').textContent = formatRouteLabel(device);
  $('detail-ip-text').textContent = device.ipv4 || (Array.isArray(device.ips) && device.ips[0]) || '-';

  const tagsEl = $('detail-tags');
  const tagNodes = [];
  if (isProEnabled() && isCurrentExit) {
    const chip = document.createElement('span');
    chip.className = 'acl-chip';
    chip.textContent = '当前出口';
    tagNodes.push(chip);
  } else if (isProEnabled() && isExitNodeOption(device)) {
    const chip = document.createElement('span');
    chip.className = 'acl-chip';
    chip.textContent = '可作出口';
    tagNodes.push(chip);
  }
  if (Array.isArray(device.tags)) {
    device.tags.forEach((t) => {
      const chip = document.createElement('span');
      chip.className = 'acl-chip';
      chip.textContent = t;
      tagNodes.push(chip);
    });
  }
  if (tagNodes.length) {
    tagsEl.replaceChildren(...tagNodes);
  } else {
    const span = document.createElement('span');
    span.className = 'muted';
    span.textContent = '默认';
    tagsEl.replaceChildren(span);
  }

  $('detail-connect-btn').classList.toggle('hidden', !reachable);
  const owned = findOwnedAccountDevice(device);
  const canManage = Boolean(state.account && state.account.loggedIn && owned);
  $('detail-rename-btn').classList.toggle('hidden', !canManage || device.removing);
  $('detail-delete-btn').textContent = device.removing ? '重试移除' : '移除设备';
  $('detail-delete-btn').classList.toggle('hidden', !canManage);

  const exitBtn = $('detail-exit-btn');
  const showExit = isProEnabled() && !isSelf && (isCurrentExit || (device.online && isExitNodeOption(device)));
  exitBtn.classList.toggle('hidden', !showExit);
  if (showExit) exitBtn.textContent = isCurrentExit ? '取消出口节点' : '设为出口节点';

  if (!dialog.open) dialog.showModal();
}

// --- Local Host Access View ---
function renderUnlock() {
  const windows = state.meta?.platform === 'windows';
  $('win-unlock-row').hidden = !windows;
  if (!windows) return;
  const toggle = $('toggle-win-unlock');
  toggle.checked = state.unlockActive;
  toggle.disabled = state.unlockBusy || (!state.unlockActive && (!state.unlockAvailable || Boolean(state.meta.isPortable)));
  $('win-unlock-hint').textContent = state.unlockBusy
    ? '正在切换远控服务。如出现授权提示，请在本机确认。'
    : state.unlockActive
      ? '已允许获授权设备操作锁屏和管理员提示。仍需 Windows 登录验证。暂停网络、关闭本机访问或退出应用后失效。'
      : state.meta.isPortable
        ? '便携版仅支持普通远控。锁屏控制需要安装到默认目录。'
        : !state.unlockAvailable
          ? '请先接入网络并开启本机访问，等待远控服务就绪。'
          : '仅本次运行有效。需要本机管理员授权，切换会断开当前远控连接，仍需 Windows 登录验证。';
}

async function requestUnlock(enabled) {
  if (state.unlockBusy || state.meta?.platform !== 'windows' ||
      (enabled && (state.meta.isPortable || !state.unlockAvailable))) {
    renderUnlock();
    return;
  }
  state.unlockBusy = true;
  state.unlockRevision++;
  renderUnlock();
  try {
    await invoke('toggle_remote_unlock', { enabled });
    state.unlockActive = enabled;
    showToast(enabled ? '已允许锁屏远程控制' : '已恢复普通远控');
  } catch (err) {
    showToast(stripErrorPrefix(err), 5000);
  } finally {
    state.unlockBusy = false;
    state.unlockRevision++;
    renderUnlock();
    await refresh(true);
  }
}

function syncHostState(enabled, hostHealthy, online) {
  state.unlockAvailable = Boolean(enabled && hostHealthy && online && !state.serveHint);
  renderUnlock();
  const checked = Boolean(enabled);
  $('toggle-host').checked = checked;

  const sideState = $('sidebar-host-state');
  const desc = $('access-status-desc');
  const shareRow = $('access-share-row');
  const stateHint = $('access-state-hint');
  const macHint = $('mac-perm-hint');

  const isMac = state.meta && state.meta.platform === 'macos';
  if (!checked) {
    sideState.textContent = '关闭';
    sideState.className = 'nav-state';
    desc.textContent = '关闭时，你仍可连接其他电脑。开启后，获授权的设备可以查看本机屏幕并操作键盘和鼠标。';
    shareRow.hidden = true;
    macHint.classList.add('hidden');
  } else if (online && hostHealthy && !state.serveHint) {
    sideState.textContent = '开启';
    sideState.className = 'nav-state on';
    desc.textContent = '已开启本机访问。同账号或已获临时授权的设备可以连接这台电脑。';
    const hasUrl = Boolean(state.selfUrls && state.selfUrls[0]);
    shareRow.hidden = !hasUrl;
    stateHint.textContent = hasUrl ? '远控服务已就绪' : '正在准备连接地址...';
    macHint.classList.toggle('hidden', !isMac);
  } else {
    sideState.textContent = '启动中';
    sideState.className = 'nav-state warn';
    desc.textContent = online && state.serveHint ? state.serveHint : online ? '正在启动本机远控服务，请稍候。' : '本机尚未连接到网络，接入后即可接受远程控制。';
    shareRow.hidden = true;
    macHint.classList.toggle('hidden', !isMac);
  }
  $('mac-open-host').disabled = !hostHealthy;

  $('diag-host-health').textContent = !checked ? '已关闭' : (hostHealthy ? '就绪' : '未就绪');
}

function renderAccessView() {
  const selfNode = state.status && state.status.selfNode;
  const owned = findOwnedAccountDevice(selfNode);
  $('btn-rename-self').hidden = !state.account?.loggedIn || !owned || Boolean(owned.pendingRemoval);
  const hostName = deviceLabel(selfNode) || (state.config && state.config.hostname) || '这台电脑';
  const osRaw = (state.meta && state.meta.platform) || (selfNode && selfNode.os) || '';
  $('access-self-name').textContent = hostName;
  $('access-self-sub').textContent = `这台电脑 · ${formatOsLabel(osRaw)}`;
  const iconWrap = $('access-self-icon');
  iconWrap.replaceChildren(createDeviceIcon(detectOsKind(osRaw)));
}

async function requestToggleHost(wantEnable, triggerEl = null) {
  if (wantEnable) {
    if (triggerEl) triggerEl.checked = false;
    const confirmed = await confirmAction(
      '允许远程控制本机？',
      '开启后，同账号或获临时授权的设备可以查看本机屏幕并操作键盘和鼠标。仅连接其他电脑无需开启。',
      '开启',
      '取消',
      false,
    );
    if (!confirmed) {
      syncHostState(false, false, false);
      return;
    }
  }
  try {
    await invoke('toggle_host', { enabled: wantEnable });
    await refresh(true);
    if (wantEnable && state.meta?.platform === 'macos') {
      showToast('已开启本机访问，请在 TailRemote 确认屏幕录制和辅助功能权限。', 5000);
      try { await invoke('open_mac_privacy', {kind:'host'}); }
      catch { showToast('请在本机访问页点击「打开授权窗口」。'); }
    } else {
      showToast(wantEnable ? '已开启本机访问' : '已关闭本机访问');
    }
  } catch (err) {
    showToast(`操作失败: ${stripErrorPrefix(err)}`, 4500);
    await refresh(true);
  }
}

// --- Quota & Exit Node ---
function renderQuota(quota) {
  if (!quota || typeof quota !== 'object') return;
  const server = quota.serverManaged;
  const reported = quota.serverStatus;
  const proExempt = isProEnabled();
  const exempt = proExempt || (server && reported && !reported.metered);
  const unavailable = !proExempt && server && !reported;
  const blocked = !proExempt && server && reported?.metered && reported.blocked;
  const expired = !proExempt && Boolean(quota.expired);
  const usedStr = formatBytes(quota.relayBytesUsed);
  const limitStr = formatBytes(quota.limitBytes);
  const directStr = formatBytes(quota.directBytesUsed);
  const pct = Math.min(100, Math.max(0, Number(quota.percent) || 0));
  const sev = expired || pct >= 90 ? ' danger' : pct >= 75 ? ' warn' : '';

  $('quota-expired-alert').classList.toggle('hidden', !expired);
  if (expired) {
    $('quota-expired-msg').textContent = `本机中转额度已用完（${limitStr}）。`;
  }
  $('quota-used-label').textContent = unavailable ? '服务端用量待同步' : exempt ? (proExempt && !(server && reported && !reported.metered) ? 'Pro 豁免' : '服务端豁免') :
    `${usedStr} / ${limitStr} · ${server ? '服务端' : '本机估算'}`;
  $('quota-percent-label').textContent = `${pct}%`;
  $('quota-direct-label').textContent = directStr;
  $('quota-progress-track').setAttribute('aria-valuenow', String(Math.round(pct)));
  const fill = $('quota-bar-fill');
  fill.style.width = `${pct}%`;
  fill.className = `quota-fill${sev}`;

  const badge = $('quota-status-badge');
  if (unavailable || exempt) {
    badge.textContent = unavailable ? '待同步' : '不计量';
    badge.className = 'pill-badge';
    fill.style.width = '0%';
    $('quota-percent-label').textContent = '—';
    $('quota-progress-track').removeAttribute('aria-valuenow');
  } else if (quota.expired || blocked) {
    badge.textContent = blocked ? '中转受限' : '已用完';
    badge.className = 'pill-badge badge-danger';
  } else if (pct >= 90) {
    badge.textContent = '即将耗尽';
    badge.className = 'pill-badge badge-danger';
  } else if (pct >= 75) {
    badge.textContent = '余量偏低';
    badge.className = 'pill-badge badge-warn';
  } else {
    badge.textContent = '正常';
    badge.className = 'pill-badge badge-success';
  }
}

function renderExitNodeSelect(devices, currentExitNode) {
  const select = $('exit-node-select');
  const clearBtn = $('btn-clear-exit');
  const selfId = state.status && state.status.selfNode ? state.status.selfNode.id : '';
  const options = [new Option('不使用出口节点', '')];
  let matched = false;
  for (const d of (devices || [])) {
    if (!isExitNodeOption(d) || d.id === selfId) continue;
    const val = d.dnsName || d.ipv4 || '';
    if (!val) continue;
    const opt = new Option(`${d.hostName || '出口节点'}${d.online ? '' : '（离线）'}`, val);
    opt.disabled = !d.online;
    if (isDeviceCurrentExit(d, currentExitNode)) {
      opt.selected = true;
      matched = true;
    }
    options.push(opt);
  }
  if (currentExitNode && !matched) {
    options.push(new Option('已启用出口节点', currentExitNode, true, true));
  }
  select.replaceChildren(...options);
  if (!currentExitNode) select.value = '';
  clearBtn.classList.toggle('hidden', !currentExitNode);
}

// --- Refresh ---
async function refresh(isManual = false) {
  if (state.refreshing) return;
  state.refreshing = true;
  const refreshIcon = $('refresh-icon');
  if (isManual && refreshIcon) refreshIcon.classList.add('spinning');
  if (isManual && state.account?.loggedIn && !state.account.mustChangePassword) void refreshAccountDevices();

  try {
    const unlockRevision = state.unlockRevision;
    const devRes = await invoke('list_devices');
    if (!state.unlockBusy && unlockRevision === state.unlockRevision) state.unlockActive = Boolean(devRes.unlockActive);
    const cfg = devRes.config || (await invoke('get_config'));
    state.config = cfg;
    state.selfUrls = Array.isArray(devRes.selfUrls) ? devRes.selfUrls : [];
    if (devRes.quota) renderQuota(devRes.quota);

    state.networkIssue = '';
    if (!devRes.ok) {
      state.devices = [];
      state.status = null;
      syncHostState(Boolean(cfg.hostEnabled), false, false);
      $('header-dot').className = 'status-dot dot-yellow';
      $('header-status-text').textContent = devRes.quota && devRes.quota.expired ? '额度已用完' : (state.account.loggedIn ? '本机未连接' : '未连接');
      $('settings-conn-summary').textContent = '未连接';
      $('my-backend-badge').textContent = '未连接';
      $('my-backend-badge').className = 'pill-badge';
      $('diag-backend-state').textContent = devRes.serviceStatus || 'Disconnected';
      $('diag-node-count').textContent = '0';

      if (devRes.daemonHint || devRes.serviceStatus === 'STOPPED' || devRes.serviceStatus === 'NOT_INSTALLED') {
        $('service-alert').classList.remove('hidden');
        state.networkIssue = devRes.daemonHint || (state.meta?.platform === 'macos'
          ? '内置 Tailscale 需要管理员授权以创建 VPN 虚拟网卡。' : '内置网络服务未启动');
        $('service-alert-msg').textContent = state.networkIssue;
      } else {
        $('service-alert').classList.add('hidden');
      }

      renderExitNodeSelect([], cfg.exitNode || '');
      renderDevicesList();
      renderAccessView();
      return;
    }

    $('service-alert').classList.toggle('hidden', !(devRes.serveHint && cfg.hostEnabled));
    if (devRes.serveHint && cfg.hostEnabled) $('service-alert-msg').textContent = devRes.serveHint;

    state.status = devRes.status;
    if (state.awaitingMacStartup && state.status?.backendState) {
      state.awaitingMacStartup = false;
      if (['NeedsLogin', 'NoState'].includes(state.status.backendState)) {
        void runAutoEnrollForAccount(false);
      }
    }
    state.devices = Array.isArray(devRes.devices) ? devRes.devices : [];

    const backendState = (devRes.status && devRes.status.backendState) || 'Running';
    const isOnline = backendState === 'Running';
    state.hostHealthy = Boolean(devRes.hostHealthy);
    state.serveHint = devRes.serveHint || '';
    syncHostState(Boolean(cfg.hostEnabled), state.hostHealthy, isOnline);

    $('header-dot').className = `status-dot ${isOnline ? 'dot-green' : 'dot-yellow'}`;
    $('header-status-text').textContent = isOnline ? '网络已连接' : `状态：${backendState}`;
    $('settings-conn-summary').textContent = isOnline ? '已连接' : backendState;
    $('my-backend-badge').textContent = isOnline ? '已连接' : backendState;
    $('my-backend-badge').className = `pill-badge ${isOnline ? 'badge-success' : ''}`;
    $('diag-backend-state').textContent = backendState;
    $('diag-node-count').textContent = String(state.devices.length);

    $('toggle-advertise-exit').checked = Boolean(cfg.advertiseExitNode);
    renderExitNodeSelect(state.devices, cfg.exitNode || '');
    if (cfg.loginServer && !$('input-login-server').value) $('input-login-server').value = cfg.loginServer;
    if (cfg.hostname && !$('input-hostname').value) $('input-hostname').value = cfg.hostname;

    renderDevicesList();
    renderAccessView();
  } catch (err) {
    console.error('Refresh error:', err);
    $('header-dot').className = 'status-dot dot-red';
    $('header-status-text').textContent = '状态读取异常';
  } finally {
    state.refreshing = false;
    if (refreshIcon) refreshIcon.classList.remove('spinning');
  }
}

// --- Account & Assist ---
function renderAccountUI() {
  const acc = state.account || {};
  const loggedIn = Boolean(acc.loggedIn);
  const display = loggedIn ? (acc.displayName || acc.username || '已登录') : '登录账号';
  const initial = loggedIn ? display.slice(0, 1).toUpperCase() : '?';

  $('sidebar-account-avatar').textContent = initial;
  $('sidebar-account-name').textContent = display;
  $('sidebar-account-sub').textContent = loggedIn ? `@${acc.username}` : '同步你的电脑';

  $('settings-card-avatar').textContent = initial;
  $('settings-card-name').textContent = loggedIn ? display : '登录 / 注册账号';
  $('settings-card-sub').textContent = loggedIn ? `@${acc.username}` : '点击登录';

  $('settings-account-logged-out').hidden = loggedIn;
  $('settings-account-logged-in').hidden = !loggedIn;
  if (loggedIn) {
    $('settings-account-user').textContent = acc.displayName && acc.displayName !== acc.username
      ? `${acc.displayName} (@${acc.username})`
      : acc.username;
    $('settings-account-plan').textContent = acc.plan === 'pro' ? 'Pro 专业版' : '免费版';
    $('settings-account-devcount').textContent = `${acc.devicesCount || state.accountDevices.length || 0} 台`;
  }

  applyProVisibility();
  renderAssistView();
}

async function refreshAccountDevices() {
  const epoch = state.contextEpoch;
  const seq = state.accountDevicesSeq = (state.accountDevicesSeq || 0) + 1;
  try {
    const devices = await invoke('account_list_devices');
    if (epoch !== state.contextEpoch || seq !== state.accountDevicesSeq || !state.account?.loggedIn) return;
    if (Array.isArray(devices)) {
      state.accountDevices = devices;
      state.account.devicesCount = devices.length;
      renderAccountUI();
    }
  } catch (error) {
    if (epoch !== state.contextEpoch || seq !== state.accountDevicesSeq) return;
    state.accountDevices = [];
    console.warn('设备目录暂不可用', error);
  }
  renderAccessView();
  renderDevicesList();
}

function openForcePasswordDialog(prefillCurrent = '') {
  const dlg = $('force-password-dialog');
  if (!dlg || dlg.open) return;
  $('force-current-password').value = prefillCurrent || '';
  $('force-new-password').value = '';
  $('force-confirm-password').value = '';
  $('force-password-error').hidden = true;
  if (!dlg.open) dlg.showModal();
  if (prefillCurrent) {
    $('force-new-password').focus();
  } else {
    $('force-current-password').focus();
  }
}

async function runAutoEnrollForAccount(silent = true) {
  if (!state.account?.loggedIn || state.account.mustChangePassword || state.autoEnrolling) return;
  const epoch = state.contextEpoch;
  state.awaitingMacStartup = false;
  state.autoEnrolling = true;
  renderDevicesList(true);
  try {
    const hostname = $('input-hostname')?.value.trim() || null;
    await invoke('account_auto_enroll', { hostname });
    if (epoch !== state.contextEpoch) return;
    await refresh(true);
    await refreshAccountDevices();
    await loadAssistSelf(true);
    if (!silent) showToast('本机已成功接入网络');
  } catch (err) {
    if (epoch !== state.contextEpoch) return;
    if (!silent) {
      showToast(`接入网络失败：${stripErrorPrefix(err)}`);
    } else {
      console.warn('auto enroll failed:', err);
    }
  } finally {
    state.autoEnrolling = false;
    if (epoch === state.contextEpoch) renderDevicesList(true);
  }
}

async function loadAccountSession(refreshRemote = false, startup = false) {
  state.accountSessionSeq = (state.accountSessionSeq || 0);
  state.accountDevicesSeq = (state.accountDevicesSeq || 0);
  const epoch = state.contextEpoch;
  const sessSeq = (state.accountSessionSeq += 1);
  try {
    const sess = await invoke('account_get_session', { refresh: refreshRemote });
    // C06: Discard stale session responses after logout/account switch or newer request.
    if (epoch !== state.contextEpoch || sessSeq !== state.accountSessionSeq) return;
    state.account = sess || { loggedIn: false };
    renderAccountUI();
    renderDevicesList(true);
    if (state.account.loggedIn && state.account.mustChangePassword) {
      state.accountDevices = [];
      state.assistSelf = null;
      if (!$('force-password-dialog').open) openForcePasswordDialog();
    } else if (state.account.loggedIn) {
      refreshAccountDevices();
      loadAssistSelf(true);
      // A session refresh after login, rename or delete must never issue a
      // second enrollment request. Respect pause and pending device approval.
      if (startup && refreshRemote && state.meta?.platform === 'macos' && !state.status) {
        // The native launch may still be waiting for the system password prompt.
        state.awaitingMacStartup = true;
      } else if (startup && refreshRemote && ['NoState', 'NeedsLogin'].includes(state.status?.backendState)) {
        runAutoEnrollForAccount(true);
      }
    } else {
      state.accountDevices = [];
      state.assistSelf = null;
      $('sidebar-assist-badge').classList.add('hidden');
    }
  } catch (err) {
    if (epoch !== state.contextEpoch || sessSeq !== state.accountSessionSeq) return;
    console.warn('loadAccountSession failed:', err);
  }
}

function setAssistMode(mode) {
  state.assistMode = mode === 'in' ? 'in' : 'out';
  const isOut = state.assistMode === 'out';
  $('assist-tab-out').classList.toggle('active', isOut);
  $('assist-tab-out').setAttribute('aria-selected', isOut ? 'true' : 'false');
  $('assist-tab-in').classList.toggle('active', !isOut);
  $('assist-tab-in').setAttribute('aria-selected', !isOut ? 'true' : 'false');
  $('assist-panel-out').hidden = !isOut;
  $('assist-panel-in').hidden = isOut;
  if (isOut) state.assistCodeVisible = false;
  renderAssistView();
}

function getActiveAssistGrants(list) {
  const now = Date.now();
  return (Array.isArray(list) ? list : []).filter((g) => {
    if (!g || !g.expiresAt) return false;
    const ts = Date.parse(g.expiresAt);
    return Number.isFinite(ts) && ts > now;
  });
}

let desktopAssistExpiryTimer = null;
function scheduleDesktopAssistExpiry(grants) {
  if (desktopAssistExpiryTimer) {
    clearTimeout(desktopAssistExpiryTimer);
    desktopAssistExpiryTimer = null;
  }
  if (!grants.length) return;
  const now = Date.now();
  const nextExpiry = Math.min(...grants.map((g) => Date.parse(g.expiresAt)));
  const delay = Math.min(60 * 60 * 1000, Math.max(250, nextExpiry - now + 50));
  desktopAssistExpiryTimer = setTimeout(() => {
    desktopAssistExpiryTimer = null;
    renderAssistView();
    if (state.account && state.account.loggedIn) loadAssistSelf(true);
  }, delay);
}

function renderAssistView() {
  const loggedIn = Boolean(state.account && state.account.loggedIn);
  $('assist-login-gate').hidden = loggedIn;
  $('assist-workspace').hidden = !loggedIn;
  if (!loggedIn) {
    if (desktopAssistExpiryTimer) {
      clearTimeout(desktopAssistExpiryTimer);
      desktopAssistExpiryTimer = null;
    }
    $('assist-grants-card').hidden = true;
    $('sidebar-assist-badge').classList.add('hidden');
    return;
  }

  const selfInfo = state.assistSelf;
  const grants = getActiveAssistGrants(selfInfo && selfInfo.activeGrants);
  scheduleDesktopAssistExpiry(grants);
  const badge = $('sidebar-assist-badge');
  badge.textContent = String(grants.length);
  badge.classList.toggle('hidden', grants.length <= 0);

  // Active Grants Banner (Top of both modes)
  const grantsCard = $('assist-grants-card');
  grantsCard.hidden = grants.length === 0;
  $('assist-grants-count').textContent = `${grants.length} 项`;
  if (grants.length > 0) {
    const rows = grants.map((g) => {
      const row = document.createElement('div');
      row.className = 'assist-grant-row';

      const info = document.createElement('div');
      info.className = 'assist-grant-info';
      const title = document.createElement('div');
      title.className = 'assist-grant-title';
      title.textContent = `${g.direction === 'incoming' ? '对方协助本机' : '协助对方'} · ${g.peerName || '远端设备'}`;
      const meta = document.createElement('div');
      meta.className = 'assist-grant-meta';
      const parts = [];
      if (g.peerPartnerId) parts.push(formatPartnerId(g.peerPartnerId));
      const rem = formatRemainingTime(g.expiresAt);
      if (rem) parts.push(rem);
      meta.textContent = parts.join(' · ');
      info.append(title, meta);

      const endBtn = document.createElement('button');
      endBtn.type = 'button';
      endBtn.className = 'btn btn-danger-subtle btn-sm';
      endBtn.textContent = '结束协助';
      endBtn.addEventListener('click', async () => {
        endBtn.disabled = true;
        try {
          await invoke('assist_revoke_grant', { grantId: g.id });
          showToast('授权已撤销，尚未确认画面断开');
          await loadAssistSelf();
          await refresh(true);
        } catch (err) {
          showToast(`结束失败: ${stripErrorPrefix(err)}`);
          endBtn.disabled = false;
        }
      });
      row.append(info, endBtn);
      return row;
    });
    $('assist-grants-list').replaceChildren(...rows);
  }

  // Recent Partners
  const recents = (state.config && Array.isArray(state.config.recentPartners)) ? state.config.recentPartners : [];
  $('assist-recent-block').hidden = recents.length === 0;
  if (recents.length > 0) {
    const rows = recents.map((item) => {
      const row = document.createElement('div');
      row.className = 'recent-row';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'recent-row-btn';
      const name = document.createElement('span');
      name.className = 'recent-row-name';
      name.textContent = item.label || '伙伴电脑';
      const pid = document.createElement('span');
      pid.className = 'recent-row-id mono';
      pid.textContent = formatPartnerId(item.partnerId);
      btn.append(name, pid);
      btn.addEventListener('click', () => {
        $('input-assist-partner-id').value = formatPartnerId(item.partnerId);
        openAssistCodeDialog(item.partnerId);
      });

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'recent-del-btn';
      del.textContent = '×';
      del.title = '删除记录';
      del.setAttribute('aria-label', `删除 ${item.label || item.partnerId}`);
      del.addEventListener('click', async () => {
        try {
          state.config = await invoke('assist_remove_recent', { partnerId: item.partnerId });
          renderAssistView();
        } catch (err) {
          showToast(`删除失败: ${stripErrorPrefix(err)}`);
        }
      });
      row.append(btn, del);
      return row;
    });
    $('assist-recent-list').replaceChildren(...rows);
  }

  // Incoming Assist Panel
  const enabled = Boolean(selfInfo && selfInfo.assistEnabled);
  $('assist-in-off').hidden = enabled;
  $('assist-in-on').hidden = !enabled;
  if (enabled) {
    $('assist-partner-id').textContent = selfInfo.partnerId ? formatPartnerId(selfInfo.partnerId) : '--- --- ---';
    $('assist-code-label').textContent = selfInfo.isCustomCode ? '自定义密码' : '临时验证码';
    const rawCode = selfInfo.code || '';
    $('assist-code-value').textContent = !rawCode
      ? '••••••'
      : (state.assistCodeVisible ? rawCode : '•'.repeat(Math.max(6, rawCode.length)));

    const hostOn = Boolean(state.config && state.config.hostEnabled);
    const readiness = $('assist-in-readiness');
    if (!hostOn) {
      readiness.classList.remove('hidden');
      $('assist-in-readiness-text').textContent = '本机访问当前关闭，对方暂时无法连入。';
    } else if (!state.status || state.status.backendState !== 'Running') {
      readiness.classList.remove('hidden');
      $('assist-in-readiness-text').textContent = '本机网络未就绪，请检查连接状态。';
    } else if (!state.hostHealthy) {
      readiness.classList.remove('hidden');
      $('assist-in-readiness-text').textContent = '本机远控服务未就绪，请点击修复或检查权限。';
    } else if (state.serveHint) {
      readiness.classList.remove('hidden');
      $('assist-in-readiness-text').textContent = `服务发布异常：${state.serveHint}`;
    } else {
      readiness.classList.add('hidden');
    }
  }
}

async function updateAssistConfigWithGuard(payload) {
  const epoch = state.contextEpoch;
  const seq = ++state.assistSelfSeq;
  const current = () => epoch === state.contextEpoch && seq === state.assistSelfSeq && state.account?.loggedIn;
  const stale = { stale: true, res: null };
  const previous = state.pendingAssistWrite;
  const run = async () => {
    if (previous) await previous.catch(() => {});
    if (!current()) return stale;
    try {
      const res = await invoke('assist_update_config', payload);
      if (!current()) return stale;
      state.assistSelf = res;
      return { stale: false, res };
    } catch (err) {
      if (!current()) return stale;
      // A transport error can follow an already-committed server change.
      setTimeout(() => { if (current()) loadAssistSelf(true); }, 0);
      throw err;
    }
  };
  const write = run();
  state.pendingAssistWrite = write;
  try {
    return await write;
  } finally {
    if (state.pendingAssistWrite === write) state.pendingAssistWrite = null;
  }
}

async function loadAssistSelf(silent = false) {
  // A successful write already returns a complete snapshot. A background
  // read must not supersede it, even if that read fails.
  if (!state.account?.loggedIn || state.account.mustChangePassword || state.pendingAssistWrite) return;
  const epoch = state.contextEpoch;
  const seq = (state.assistSelfSeq += 1);
  try {
    const res = await invoke('assist_get_self');
    // A06: Discard stale or out-of-order responses after account switch/logout.
    if (epoch !== state.contextEpoch || seq !== state.assistSelfSeq || !state.account || !state.account.loggedIn) {
      return;
    }
    state.assistSelf = res;
    renderAssistView();
  } catch (err) {
    if (epoch !== state.contextEpoch || seq !== state.assistSelfSeq) return;
    if (!silent) showToast(`读取协助状态失败: ${stripErrorPrefix(err)}`);
  }
}

// --- Auth Dialog ---
function setAuthModalMode(mode) {
  state.authMode = mode === 'register' ? 'register' : 'login';
  const isReg = state.authMode === 'register';
  $('auth-tab-login').classList.toggle('active', !isReg);
  $('auth-tab-login').setAttribute('aria-selected', !isReg ? 'true' : 'false');
  $('auth-tab-register').classList.toggle('active', isReg);
  $('auth-tab-register').setAttribute('aria-selected', isReg ? 'true' : 'false');
  $('auth-displayname-group').hidden = !isReg;
  $('auth-invite-group').hidden = !isReg;
  $('auth-password-input').autocomplete = isReg ? 'new-password' : 'current-password';
  $('account-auth-submit-btn').textContent = isReg ? '注册' : '登录';
  $('auth-error-msg').hidden = true;
}

function updateAuthServerFields() {
  const saved = (state.account && state.account.serverUrl) || (state.config && state.config.loginServer) || '';
  const showInput = !saved || state.editAuthServer;
  $('auth-server-summary-group').hidden = showInput;
  $('auth-server-input-group').hidden = !showInput;
  if (!showInput) {
    $('auth-server-summary-text').textContent = saved;
  }
  if (!$('auth-server-input').value && saved) {
    $('auth-server-input').value = saved;
  }
}

async function probeServerInviteRequirement(serverUrl) {
  if (!serverUrl || !serverUrl.startsWith('http')) return;
  try {
    const health = await invoke('account_server_health', { serverUrl });
    $('auth-invite-label').textContent = health && health.requireInviteCode ? '邀请码（必填）' : '邀请码（可选）';
  } catch {
    // ignore
  }
}

function openAuthDialog(mode = 'login', returnView = null) {
  state.authReturnView = returnView;
  state.editAuthServer = false;
  setAuthModalMode(mode);
  updateAuthServerFields();
  $('auth-error-msg').hidden = true;
  const dlg = $('account-auth-dialog');
  if (!dlg.open) dlg.showModal();
  const s = $('auth-server-input').value.trim();
  if (s) probeServerInviteRequirement(s);
}

// --- Assist Code & Custom Password Dialogs ---
function openAssistCodeDialog(rawPartnerId) {
  const digits = String(rawPartnerId || '').replace(/\D/g, '');
  if (digits.length !== 9) {
    showToast('请输入完整的 9 位伙伴 ID');
    $('input-assist-partner-id').focus();
    return;
  }
  state.assistTargetPartnerId = digits;
  $('assist-code-dialog-sub').textContent = `正在连接 ${formatPartnerId(digits)}`;
  const inp = $('input-assist-verify-code');
  inp.value = '';
  inp.type = 'password';
  $('assist-code-error').hidden = true;
  const dlg = $('assist-code-dialog');
  if (!dlg.open) dlg.showModal();
  inp.focus();
}

function openCustomCodeDialog() {
  const inp = $('input-assist-custom-code');
  inp.value = state.assistSelf && state.assistSelf.isCustomCode ? (state.assistSelf.code || '') : '';
  $('assist-custom-error').hidden = true;
  const dlg = $('assist-custom-code-dialog');
  if (!dlg.open) dlg.showModal();
  inp.focus();
}

function openRenameDeviceDialog(device) {
  const owned = findOwnedAccountDevice(device);
  if (!owned || device.removing) {
    showToast('仅支持重命名当前账号下的设备');
    return;
  }
  const inp = $('input-rename-device');
  inp.value = owned.displayName || device.hostName || owned.givenName || '';
  $('rename-device-error').hidden = true;
  const dlg = $('rename-device-dialog');
  state.renameDevice = device;
  if (!dlg.open) dlg.showModal();
  inp.focus();
  inp.select();
}

// --- Meta & Update ---
async function loadMeta() {
  try {
    const meta = await invoke('get_app_meta');
    state.meta = meta;
    $('app-version-val').textContent = `v${meta.version}`;
    $('settings-version-summary').textContent = `v${meta.version}`;
    $('app-mode-badge').textContent = meta.platform === 'macos'
      ? 'macOS Apple Silicon'
      : (meta.isPortable ? '便携单文件版' : '标准安装版');
  } catch (err) {
    console.warn('loadMeta failed:', err);
  }
}

async function runUpdateCheck(silent = false) {
  const btn = $('btn-check-update');
  const installBtn = $('btn-install-update');
  const statusEl = $('update-status-text');
  const navDot = $('update-nav-dot');
  btn.disabled = true;
  if (!silent) statusEl.textContent = '正在检查更新...';
  try {
    const res = await invoke('check_for_updates');
    state.lastUpdateCheck = res;
    if (res.updateAvailable) {
      statusEl.textContent = `发现新版本 v${res.latestVersion}`;
      installBtn.textContent = res.mode === 'browser' ? '前往下载' : '下载并更新';
      installBtn.classList.remove('hidden');
      navDot.classList.remove('hidden');
      if (!silent) showToast(`发现新版本 v${res.latestVersion}`);
    } else {
      statusEl.textContent = `已是最新版本 (v${res.currentVersion})`;
      installBtn.classList.add('hidden');
      navDot.classList.add('hidden');
      if (!silent) showToast(`当前已是最新版本 v${res.currentVersion}`);
    }
  } catch (err) {
    statusEl.textContent = `检查失败: ${stripErrorPrefix(err)}`;
    if (!silent) showToast(`检查更新失败: ${stripErrorPrefix(err)}`, 4500);
  } finally {
    btn.disabled = false;
  }
}

async function applySmartParse(rawText) {
  const parsed = await invoke('parse_enroll', { input: rawText });
  if (!parsed) return false;
  if (parsed.loginServer) $('input-login-server').value = parsed.loginServer;
  if (parsed.authKey) $('input-auth-key').value = parsed.authKey;
  if (parsed.hostname) $('input-hostname').value = parsed.hostname;
  return Boolean(parsed.loginServer || parsed.authKey || parsed.hostname);
}

function setupDialogLightDismissFallback() {
  if ('closedBy' in HTMLDialogElement.prototype) return;
  const outside = (e, dialog) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  document.querySelectorAll('dialog[closedby="any"]').forEach((dialog) => {
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => { pressedOutside = outside(e, dialog); });
    dialog.addEventListener('pointerup', (e) => { if (pressedOutside && outside(e, dialog)) dialog.close(); });
  });
}

// --- Event Wiring ---
function setupEvents() {
  setupWindowControls();
  setupDialogLightDismissFallback();

  // Sidebar navigation
  $('nav-devices').addEventListener('click', () => showView('devices'));
  $('nav-assist').addEventListener('click', () => showView('assist'));
  $('nav-access').addEventListener('click', () => showView('access'));
  $('nav-settings').addEventListener('click', () => showView('settings', null));
  $('sidebar-account-btn').addEventListener('click', () => {
    if (state.account && state.account.loggedIn) showView('settings', 'account');
    else openAuthDialog('login');
  });

  // Devices header
  $('device-search').addEventListener('input', () => renderDevicesList(true));
  $('refresh-btn').addEventListener('click', () => refresh(true));
  $('scope-remote-btn').addEventListener('click', () => {
    state.scope = 'remote';
    applyProVisibility();
    renderDevicesList(true);
  });
  $('scope-all-btn').addEventListener('click', () => {
    if (!isProEnabled()) return;
    state.scope = 'all';
    applyProVisibility();
    renderDevicesList(true);
  });

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r') {
      e.preventDefault();
      refresh(true);
    }
  });

  // How to add computer modal
  const howDlg = $('how-to-add-dialog');
  $('btn-how-to-add').addEventListener('click', () => howDlg.showModal());
  $('how-add-close-btn').addEventListener('click', () => howDlg.close());
  $('how-add-ok-btn').addEventListener('click', () => howDlg.close());
  $('how-add-invite-btn').addEventListener('click', () => {
    howDlg.close();
    showView('settings', 'advanced');
  });

  // Access view
  $('toggle-win-unlock').addEventListener('change', e => requestUnlock(e.target.checked));
  $('toggle-host').addEventListener('change', (e) => requestToggleHost(e.target.checked, e.target));
  $('btn-copy-url').addEventListener('click', async () => {
    const url = state.config && state.config.hostEnabled && state.selfUrls[0] ? state.selfUrls[0] : '';
    if (!url) {
      showToast('本机控制链接尚未就绪');
      return;
    }
    await copyText(url);
    showToast('已复制本机控制链接');
  });
  $('btn-access-to-assist').addEventListener('click', () => {
    showView('assist');
    setAssistMode('in');
  });

  // Settings navigation
  $('settings-go-account').addEventListener('click', () => {
    if (state.account && state.account.loggedIn) showSettingsSub('account');
    else openAuthDialog('login');
  });
  document.querySelectorAll('[data-settings-sub]').forEach((btn) => {
    btn.addEventListener('click', () => showSettingsSub(btn.dataset.settingsSub));
  });
  document.querySelectorAll('[data-settings-back]').forEach((btn) => {
    btn.addEventListener('click', () => showSettingsSub(null));
  });

  // Theme options
  document.querySelectorAll('.theme-option').forEach((btn) => {
    btn.addEventListener('click', () => applyThemeChoice(btn.dataset.themeChoice, true));
  });

  // Account actions
  $('btn-settings-open-login').addEventListener('click', () => openAuthDialog('login'));
  $('btn-settings-open-register').addEventListener('click', () => openAuthDialog('register'));
  $('btn-assist-go-login').addEventListener('click', () => openAuthDialog('login', 'assist'));

  const authDialog = $('account-auth-dialog');
  $('account-auth-close-btn').addEventListener('click', () => authDialog.close());
  $('account-auth-cancel-btn').addEventListener('click', () => authDialog.close());
  $('auth-tab-login').addEventListener('click', () => setAuthModalMode('login'));
  $('auth-tab-register').addEventListener('click', () => {
    setAuthModalMode('register');
    probeServerInviteRequirement($('auth-server-input').value.trim());
  });
  $('btn-auth-edit-server').addEventListener('click', () => {
    state.editAuthServer = true;
    updateAuthServerFields();
    $('auth-server-input').focus();
  });
  $('btn-auth-use-invite').addEventListener('click', () => {
    authDialog.close();
    showView('settings', 'advanced');
  });

  const submitAccountAuth = async () => {
    const serverUrl = $('auth-server-input').value.trim();
    const username = $('auth-username-input').value.trim();
    const password = $('auth-password-input').value;
    const displayName = $('auth-displayname-input').value.trim();
    const inviteCode = $('auth-invite-input').value.trim();
    const errEl = $('auth-error-msg');
    const submitBtn = $('account-auth-submit-btn');

    errEl.hidden = true;
    if (!serverUrl || !username || !password) {
      errEl.textContent = '请填写服务器地址、用户名和密码';
      errEl.hidden = false;
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = state.authMode === 'register' ? '注册中...' : '登录中...';
    try {
      const res = state.authMode === 'register'
        ? await invoke('account_register', { serverUrl, username, password, displayName, inviteCode, autoEnroll: true })
        : await invoke('account_login', { serverUrl, username, password, autoEnroll: true });
      bumpDesktopContextEpoch();
      state.account = res.session;
      state.assistSelf = null;
      state.accountDevices = [];
      $('auth-password-input').value = '';
      authDialog.close();
      renderAccountUI();
      if (res.session.mustChangePassword) {
        openForcePasswordDialog(password);
        showToast('密码已被重置，请先设置新密码');
        return;
      }
      await refresh(true);
      await loadAccountSession(true);
      if (state.authReturnView === 'assist') {
        showView('assist');
        state.authReturnView = null;
      }
      showToast(res.enrollError ? `已登录，但本机接入失败：${res.enrollError}` : `欢迎，${res.session.displayName || res.session.username}`);
    } catch (err) {
      errEl.textContent = stripErrorPrefix(err);
      errEl.hidden = false;
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = state.authMode === 'register' ? '注册' : '登录';
    }
  };
  $('account-auth-submit-btn').addEventListener('click', submitAccountAuth);
  $('auth-password-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); submitAccountAuth(); }
  });

  // Force password change dialog (after admin reset)
  const forcePwdDialog = $('force-password-dialog');
  if (forcePwdDialog) {
    forcePwdDialog.addEventListener('cancel', (e) => {
      e.preventDefault();
    });
    const submitForcePwd = async () => {
      if ($('force-password-submit-btn').disabled) return;
      const currentPassword = $('force-current-password').value;
      const newPassword = $('force-new-password').value;
      const confirmPassword = $('force-confirm-password').value;
      const errEl = $('force-password-error');
      const submitBtn = $('force-password-submit-btn');
      errEl.hidden = true;
      if (!currentPassword || !newPassword) {
        errEl.textContent = '请填写当前临时密码和新密码';
        errEl.hidden = false;
        return;
      }
      if (newPassword.length < 6 || newPassword.length > 128) {
        errEl.textContent = '新密码长度需在 6-128 位之间';
        errEl.hidden = false;
        return;
      }
      if (newPassword !== confirmPassword) {
        errEl.textContent = '两次输入的新密码不一致';
        errEl.hidden = false;
        return;
      }
      submitBtn.disabled = true;
      submitBtn.textContent = '提交中...';
      try {
        const res = await invoke('account_change_password', {
          currentPassword,
          newPassword,
          autoEnroll: true,
        });
        bumpDesktopContextEpoch();
        state.account = res.session;
        $('force-current-password').value = '';
        $('force-new-password').value = '';
        $('force-confirm-password').value = '';
        forcePwdDialog.close();
        renderAccountUI();
        await refresh(true);
        await loadAccountSession(true);
        showToast(res.enrollError ? `密码已更新，但本机接入失败：${res.enrollError}` : '新密码已设置成功');
      } catch (err) {
        errEl.textContent = stripErrorPrefix(err);
        errEl.hidden = false;
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = '确认修改';
      }
    };
    $('force-password-submit-btn').addEventListener('click', submitForcePwd);
    $('force-confirm-password').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); submitForcePwd(); }
    });
    $('force-password-logout-btn').addEventListener('click', logoutAccount);
  }

  $('btn-account-auto-enroll').addEventListener('click', async () => {
    const btn = $('btn-account-auto-enroll');
    btn.disabled = true;
    try {
      await runAutoEnrollForAccount(false);
    } finally {
      btn.disabled = false;
    }
  });

  async function logoutAccount() {
    if ($('force-password-submit-btn').disabled) return;
    const ok = await confirmAction('退出账号？', '退出后将清除本机登录状态并退出当前分组网络。', '退出账号', '取消', true);
    if (!ok || $('force-password-submit-btn').disabled) return;
    if (forcePwdDialog?.open) forcePwdDialog.close();
    for (const id of ['force-current-password','force-new-password','force-confirm-password']) {
      $(id).value = '';
    }
    let result;
    try {
      result = await invoke('account_logout', { disconnectNetwork: true });
      if (!result?.localCleared) throw new Error('未能确认退出状态');
    } catch (err) {
      showToast(`退出状态待确认: ${stripErrorPrefix(err)}`, 4500);
      // Keep the old identity out of write actions until a fresh IPC read succeeds.
      bumpDesktopContextEpoch();
      state.accountDevices = [];
      state.assistSelf = null;
      state.account = { loggedIn: false };
      renderAccountUI();
      await loadAccountSession(false);
      return;
    }
    const issues = [...(result.cleanupErrors || [])];
    if (result.diskError) issues.unshift(`${result.diskError}，重启后可能仍会登录`);
    bumpDesktopContextEpoch();
    state.account = { loggedIn: false };
    state.accountDevices = [];
    state.assistSelf = null;
    renderAccountUI();
    showSettingsSub(null);
    await refresh(true);
    showToast(issues.length ? `当前会话已结束。${issues.join('；')}` : '已退出账号', issues.length ? 8000 : 2800);
  }
  $('btn-account-logout').addEventListener('click', logoutAccount);

  // Assist controls
  $('assist-tab-out').addEventListener('click', () => setAssistMode('out'));
  $('assist-tab-in').addEventListener('click', () => setAssistMode('in'));

  const partnerInput = $('input-assist-partner-id');
  partnerInput.addEventListener('input', () => {
    const digits = partnerInput.value.replace(/\D/g, '').slice(0, 9);
    partnerInput.value = digits.length > 6
      ? `${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6)}`
      : digits.length > 3
        ? `${digits.slice(0, 3)} ${digits.slice(3)}`
        : digits;
  });
  partnerInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); openAssistCodeDialog(partnerInput.value); }
  });
  $('btn-assist-next').addEventListener('click', () => openAssistCodeDialog(partnerInput.value));

  $('btn-assist-clear-recent').addEventListener('click', async () => {
    try {
      state.config = await invoke('assist_clear_recent');
      renderAssistView();
      showToast('已清空最近记录');
    } catch (err) {
      showToast(`清空失败: ${stripErrorPrefix(err)}`);
    }
  });

  $('btn-assist-enable-in').addEventListener('click', async () => {
    const ok = await confirmAction(
      '开启接收远程协助？',
      '开启后将同时启用「本机访问」，对方可凭伙伴 ID 和验证码临时控制本机。',
      '开启',
      '取消',
      false,
    );
    if (!ok) return;
    try {
      const out = await updateAssistConfigWithGuard({
        assistEnabled: true,
        refreshCode: false,
        customCode: null,
        closeHost: false,
      });
      if (out.stale) return;
      await refresh(true);
      renderAssistView();
      showToast('已开启接收协助');
    } catch (err) {
      showToast(`开启失败: ${stripErrorPrefix(err)}`, 4500);
    }
  });

  $('btn-assist-disable-in').addEventListener('click', async () => {
    const hostOn = Boolean(state.config && state.config.hostEnabled);
    let closeHost = false;
    if (hostOn) {
      closeHost = await confirmAction(
        '同时关闭本机访问？',
        '选择「同时关闭」将关闭接收协助与本机访问；选择「仅关闭协助」则保留本机访问开启。',
        '同时关闭',
        '仅关闭协助',
        false,
      );
    }
    try {
      const out = await updateAssistConfigWithGuard({
        assistEnabled: false,
        refreshCode: false,
        customCode: null,
        closeHost,
      });
      if (out.stale) return;
      state.assistCodeVisible = false;
      await refresh(true);
      renderAssistView();
      if (!closeHost && state.config && state.config.hostEnabled) {
        showToast('已关闭接收协助，本机访问仍开启', 4500);
      } else {
        showToast('已关闭接收协助与本机访问');
      }
    } catch (err) {
      showToast(`关闭失败: ${stripErrorPrefix(err)}`);
    }
  });

  $('btn-assist-repair').addEventListener('click', async () => {
    try {
      await invoke('toggle_host', { enabled: true });
      await refresh(true);
      renderAssistView();
      showToast('已重新检查并启动本机访问');
    } catch (err) {
      showToast(`修复失败: ${stripErrorPrefix(err)}`);
    }
  });

  $('btn-assist-eye').addEventListener('click', () => {
    state.assistCodeVisible = !state.assistCodeVisible;
    renderAssistView();
  });

  $('btn-assist-refresh').addEventListener('click', async () => {
    try {
      const out = await updateAssistConfigWithGuard({
        assistEnabled: null,
        refreshCode: true,
        customCode: null,
        closeHost: false,
      });
      if (out.stale) return;
      renderAssistView();
      showToast('已刷新验证码');
    } catch (err) {
      showToast(`刷新失败: ${stripErrorPrefix(err)}`);
    }
  });

  $('btn-assist-copy-id').addEventListener('click', async () => {
    if (!state.assistSelf || !state.assistSelf.partnerId) return;
    await copyText(formatPartnerId(state.assistSelf.partnerId));
    showToast('已复制伙伴 ID');
  });

  $('btn-assist-copy-both').addEventListener('click', async () => {
    if (!state.assistSelf || !state.assistSelf.partnerId) return;
    const text = `SyRemote 远程协助\n伙伴 ID：${formatPartnerId(state.assistSelf.partnerId)}\n验证码：${state.assistSelf.code || ''}`;
    await copyText(text);
    showToast('已复制 ID 和验证码');
  });

  $('btn-assist-custom').addEventListener('click', openCustomCodeDialog);

  // Assist verify dialog
  const codeDlg = $('assist-code-dialog');
  $('assist-code-close-btn').addEventListener('click', () => codeDlg.close());
  $('assist-code-cancel-btn').addEventListener('click', () => codeDlg.close());
  $('btn-assist-verify-eye').addEventListener('click', () => {
    const inp = $('input-assist-verify-code');
    inp.type = inp.type === 'password' ? 'text' : 'password';
  });
  const submitAssistConnect = async () => {
    const inp = $('input-assist-verify-code');
    const errEl = $('assist-code-error');
    const btn = $('assist-code-submit-btn');
    const code = inp.value.trim();
    if (!code) {
      errEl.textContent = '请输入验证码';
      errEl.hidden = false;
      inp.focus();
      return;
    }
    errEl.hidden = true;
    btn.disabled = true;
    btn.textContent = '连接中...';
    const epoch = state.contextEpoch;
    try {
      const res = await invoke('assist_connect', { partnerId: state.assistTargetPartnerId, code });
      if (epoch !== state.contextEpoch) return;
      if (res.config) state.config = res.config;
      codeDlg.close();
      const title = res.target.givenName || res.target.name || '远程协助';
      if (res.activeSessions !== 0) {
        const busy = res.activeSessions > 0;
        const ok = await confirmAction(busy ? '这台电脑有人在用' : '无法确认占用状态',
          `连接 ${title} 可能与其他人共享画面和键鼠操作。取消后仍可在协助列表结束授权。`,
          '继续连接', '取消', false);
        if (epoch !== state.contextEpoch) return;
        if (!ok) {
          await loadAssistSelf(true);
          return;
        }
      }
      const self = await invoke('assist_get_self');
      if (epoch !== state.contextEpoch) return;
      if (!self.activeGrants?.some(g => g.id === res.grantId && g.targetNodeId === res.target.nodeId &&
          g.helperNodeId === self.nodeId && Date.parse(g.expiresAt) > Date.now())) {
        showToast('协助授权已失效，请重新连接');
        await loadAssistSelf(true);
        return;
      }
      await invoke('open_device', { rawUrl: res.url, title: `协助 · ${title}` });
      if (epoch !== state.contextEpoch) return;
      showToast('已打开协助窗口，正在等待远控画面连接');
      await loadAssistSelf(true);
      await refresh(true);
    } catch (err) {
      if (epoch !== state.contextEpoch) return;
      if (!codeDlg.open) showToast(stripErrorPrefix(err) || '打开协助失败');
      errEl.textContent = stripErrorPrefix(err) || '验证码错误，请重试';
      errEl.hidden = false;
      inp.select();
      // G07: Refresh grants on failure so a newly created grant remains visible and revocable.
      await loadAssistSelf(true);
    } finally {
      btn.disabled = false;
      btn.textContent = '连接';
    }
  };
  $('assist-code-submit-btn').addEventListener('click', submitAssistConnect);
  $('input-assist-verify-code').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); submitAssistConnect(); }
  });

  // Custom password dialog
  const customDlg = $('assist-custom-code-dialog');
  $('assist-custom-close-btn').addEventListener('click', () => customDlg.close());
  $('assist-custom-cancel-btn').addEventListener('click', () => customDlg.close());
  $('btn-assist-restore-random').addEventListener('click', async () => {
    try {
      const out = await updateAssistConfigWithGuard({
        assistEnabled: null,
        refreshCode: true,
        customCode: '',
        closeHost: false,
      });
      if (out.stale) return;
      customDlg.close();
      renderAssistView();
      showToast('已恢复 6 位随机验证码');
    } catch (err) {
      $('assist-custom-error').textContent = stripErrorPrefix(err);
      $('assist-custom-error').hidden = false;
    }
  });
  $('assist-custom-save-btn').addEventListener('click', async () => {
    const val = $('input-assist-custom-code').value.trim();
    const errEl = $('assist-custom-error');
    if (val.length < 6 || val.length > 16 || /\s/.test(val)) {
      errEl.textContent = '请输入 6–16 位非空白字符';
      errEl.hidden = false;
      return;
    }
    errEl.hidden = true;
    try {
      const out = await updateAssistConfigWithGuard({
        assistEnabled: null,
        refreshCode: false,
        customCode: val,
        closeHost: false,
      });
      if (out.stale) return;
      customDlg.close();
      renderAssistView();
      showToast('已保存自定义密码');
    } catch (err) {
      errEl.textContent = stripErrorPrefix(err);
      errEl.hidden = false;
    }
  });

  // Detail dialog
  const detailDlg = $('device-detail-dialog');
  $('detail-close-btn').addEventListener('click', () => detailDlg.close());
  $('detail-connect-btn').addEventListener('click', async () => {
    const dev = state.detailDevice;
    detailDlg.close();
    if (dev) await connectToDevice(dev);
  });
  $('detail-rename-btn').addEventListener('click', () => {
    const dev = state.detailDevice;
    if (!dev) return;
    detailDlg.close();
    openRenameDeviceDialog(dev);
  });
  $('detail-delete-btn').addEventListener('click', async () => {
    const dev = state.detailDevice;
    const owned = managementTarget(dev);
    if (!owned) return showToast('设备状态已变化，请刷新后重试');
    detailDlg.close();
    const ok = await confirmAction(
      `移除设备「${dev.hostName || "未命名设备"}」？`,
      '移除后该设备将从当前账号解绑，并断开关联的协助通道。',
      '移除设备',
      '取消',
      true,
    );
    if (!ok) return;
    const target = managementTarget(dev);
    if (!target) return showToast('设备状态已变化，请刷新后重试');
    try {
      await invoke('account_delete_device', target);
      if (!currentDetail(dev)) return;
      showToast('已移除设备');
      await loadAccountSession(true);
      await refresh(true);
    } catch (err) {
      showToast(`移除失败: ${stripErrorPrefix(err)}`, 4500);
    }
  });
  $('detail-exit-btn').addEventListener('click', async () => {
    const dev = state.detailDevice;
    if (!dev || !currentDetail(dev) || !isProEnabled()) return;
    const cur = (state.config && state.config.exitNode) || '';
    const isCur = isDeviceCurrentExit(dev, cur);
    const peer = state.devices.find(d => d.id === dev.id && d.publicKey === dev.publicKey);
    if (!isCur && (!peer?.online || !isExitNodeOption(peer) || !(peer.dnsName || peer.ipv4))) {
      return showToast('出口节点状态已变化，请刷新后重试');
    }
    try {
      await invoke('set_exit_node', { target: isCur ? '' : (peer.dnsName || peer.ipv4), allowLan: !isCur });
      showToast(isCur ? '已取消出口节点' : '已设为出口节点');
      detailDlg.close();
      await refresh(true);
    } catch (err) {
      showToast(`操作失败: ${stripErrorPrefix(err)}`);
    }
  });

  $('btn-rename-self').addEventListener('click', () => {
    const self = state.status?.selfNode;
    if (self) openRenameDeviceDialog(detailSnapshot({ ...self, selfRename: true }));
  });

  // Rename dialog
  const renameDlg = $('rename-device-dialog');
  $('rename-device-close-btn').addEventListener('click', () => renameDlg.close());
  $('rename-device-cancel-btn').addEventListener('click', () => renameDlg.close());
  $('rename-device-save-btn').addEventListener('click', async () => {
    const dev = state.renameDevice;
    const self = state.status?.selfNode;
    const selfChanged = dev?.selfRename && (!self || self.id !== dev.id || self.publicKey !== dev.publicKey);
    const target = selfChanged ? null : managementTarget(dev);
    const name = $('input-rename-device').value.trim();
    const errEl = $('rename-device-error');
    if (!target) {
      errEl.textContent = "设备状态已变化，请刷新后重试";
      errEl.hidden = false;
      return;
    }
    if (!name) {
      errEl.textContent = '请输入有效名称';
      errEl.hidden = false;
      return;
    }
    try {
      await invoke('account_rename_device', { ...target, name });
      if (!currentDetail(dev)) return;
      renameDlg.close();
      showToast(`已重命名为 ${name}`);
      if (!dev.selfRename) $('device-search').value = '';
      await refreshAccountDevices();
    } catch (err) {
      errEl.textContent = stripErrorPrefix(err);
      errEl.hidden = false;
    }
  });

  // Exit node & advertise (Pro)
  async function changeExitNode(target) {
    if (!isProEnabled()) return;
    const select = $('exit-node-select');
    const clear = $('btn-clear-exit');
    select.disabled = clear.disabled = true;
    try {
      await invoke('set_exit_node', { target, allowLan: Boolean(target) });
      showToast(target ? '已切换出口节点' : '已取消出口节点');
      await refresh(true);
    } catch (err) {
      renderExitNodeSelect(state.devices, state.config?.exitNode || '');
      showToast(`设置失败: ${stripErrorPrefix(err)}`);
    } finally {
      select.disabled = clear.disabled = false;
    }
  }
  $('exit-node-select').addEventListener('change', e => changeExitNode(e.target.value || ''));
  $('btn-clear-exit').addEventListener('click', () => changeExitNode(''));
  $('toggle-advertise-exit').addEventListener('change', async (e) => {
    const enabled = e.target.checked;
    try {
      await invoke('toggle_advertise_exit_node', { enabled });
      await refresh(true);
      showToast(enabled ? '已广播为出口节点' : '已关闭出口节点广播');
    } catch (err) {
      e.target.checked = !enabled;
      showToast(`操作失败: ${stripErrorPrefix(err)}`);
    }
  });

  for (const [id, kind] of [['mac-open-host', 'host'], ['mac-screen', 'screen'], ['mac-control', 'control']]) {
    $(id).addEventListener('click', async () => {
      if (state.meta?.platform !== 'macos') return;
      try { await invoke('open_mac_privacy', { kind }); }
      catch (err) { showToast(stripErrorPrefix(err)); }
    });
  }
  // Service & Network Actions
  $('btn-start-service').addEventListener('click', async () => {
    const btn = $('btn-start-service');
    btn.disabled = true;
    try {
      state.awaitingMacStartup = false;
      btn.textContent = '启动中…';
      const res = await invoke('start_service');
      showToast(res.success ? '网络服务已启动' : (res.hint || '启动失败'), 4500);
      await refresh(true);
      if (res.success && state.meta?.platform === 'macos' && ['NeedsLogin', 'NoState'].includes(state.status?.backendState)) {
        await runAutoEnrollForAccount(false);
      }
    } catch (err) {
      showToast(stripErrorPrefix(err));
    } finally {
      btn.textContent = '重试启动';
      btn.disabled = false;
    }
  });
  $('btn-go-reenroll').addEventListener('click', () => showView('settings', 'connection'));
  $('btn-disconnect').addEventListener('click', async () => {
    const ok = await confirmAction('暂停连接？', '认证状态将保留，随时可恢复连接。', '暂停连接', '取消', false);
    if (!ok) return;
    try {
      await invoke('disconnect');
      showToast('已暂停连接');
      await refresh(true);
    } catch (err) {
      showToast(`暂停失败: ${stripErrorPrefix(err)}`);
    }
  });
  $('btn-logout').addEventListener('click', async () => {
    const ok = await confirmAction('退出网络？', '退出后将注销当前网络凭据，需重新登录或使用邀请链接入网。', '退出网络', '取消', true);
    if (!ok) return;
    try {
      await invoke('logout');
      showToast('已退出网络');
      await refresh(true);
    } catch (err) {
      showToast(`退出失败: ${stripErrorPrefix(err)}`);
    }
  });

  // Manual Invite Enroll
  $('btn-toggle-eye').addEventListener('click', () => {
    const inp = $('input-auth-key');
    inp.type = inp.type === 'password' ? 'text' : 'password';
  });
  $('btn-smart-paste').addEventListener('click', async () => {
    try {
      const ok = await applySmartParse(await readClipboardText());
      showToast(ok ? '已解析剪贴板信息' : '未识别到有效邀请链接');
    } catch {
      showToast('读取剪贴板失败');
    }
  });
  $('btn-enroll').addEventListener('click', async () => {
    const loginServer = $('input-login-server').value.trim();
    const authKey = $('input-auth-key').value.trim();
    const hostname = $('input-hostname').value.trim();
    const fb = $('enroll-feedback');
    const btn = $('btn-enroll');
    btn.disabled = true;
    fb.textContent = '正在加入...';
    try {
      await invoke('enroll', { opts: { loginServer, authKey, hostname } });
      $('input-auth-key').value = '';
      fb.textContent = '';
      showToast('已加入网络');
      await refresh(true);
      showView('devices');
    } catch (err) {
      fb.textContent = stripErrorPrefix(err);
    } finally {
      btn.disabled = false;
    }
  });

  // Updates
  $('btn-check-update').addEventListener('click', () => runUpdateCheck(false));
  $('btn-install-update').addEventListener('click', async () => {
    const btn = $('btn-install-update');
    const isBrowser = state.lastUpdateCheck?.mode === 'browser';
    btn.disabled = true;
    btn.textContent = isBrowser ? '打开中...' : '下载中...';
    try {
      const res = await invoke('install_update');
      showToast(res.message || '已开始更新', 5000);
      if (!res.started || res.mode === 'browser') {
        btn.disabled = false;
        btn.textContent = state.lastUpdateCheck?.mode === 'browser' ? '前往下载' : '下载并更新';
      }
    } catch (err) {
      showToast(`更新失败: ${stripErrorPrefix(err)}`, 5000);
      btn.disabled = false;
      btn.textContent = state.lastUpdateCheck?.mode === 'browser' ? '前往下载' : '下载并更新';
    }
  });

  // Tauri Events
  if (tauriEvent && typeof tauriEvent.listen === 'function') {
    tauriEvent.listen('syremote:trigger-refresh', () => refresh(true));
    tauriEvent.listen('syremote:trigger-update-check', () => {
      showView('settings', 'about');
      runUpdateCheck(false);
    });
    tauriEvent.listen('syremote:request-enable-host', () => {
      showView('access');
      requestToggleHost(true, $('toggle-host'));
    });
    tauriEvent.listen('syremote:quota-expired', (ev) => {
      if (ev && ev.payload) renderQuota(ev.payload);
      showToast('本机中转额度已用完', 5000);
      refresh(true);
    });
  }
}

function startPolling() {
  if (state.timer) clearInterval(state.timer);
  let visibleTicks = 0;
  state.timer = setInterval(() => {
    if (document.hidden) return;
    refresh(false);
    if (state.account?.loggedIn && !state.account.mustChangePassword && ++visibleTicks % 6 === 0) refreshAccountDevices();
  }, 5000);
}

async function init() {
  initTheme();
  applyProVisibility();
  setupEvents();
  await loadMeta();
  await loadAccountSession(false);
  await refresh(true);
  await loadAccountSession(true, true);
  startPolling();
  if (!state.config || state.config.autoCheckUpdates !== false) {
    runUpdateCheck(true);
  }
}

window.addEventListener('DOMContentLoaded', init);
