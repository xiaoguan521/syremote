'use strict';

/**
 * SyRemote Compact UU-Style Master-Detail Frontend (860 × 580)
 * - Left sidebar lists online TailRemote-enabled hosts + "全部设备" + "设置".
 * - Clean user-focused UI: hides meaningless raw internal IPs & MagicDNS domains.
 * - Host mode (`hostEnabled`) defaults to OFF; enabling always prompts via native <dialog>.
 * - Zero untrusted DOM HTML insertion (strict textContent & createElementNS).
 */

const $ = (id) => document.getElementById(id);

const tauriCore = window.__TAURI__ && window.__TAURI__.core;
const tauriEvent = window.__TAURI__ && window.__TAURI__.event;
const tauriClipboard = window.__TAURI__ && window.__TAURI__.clipboardManager;
const tauriWindowApi = window.__TAURI__ && window.__TAURI__.window;

const THEME_STORAGE_KEY = 'syremote-theme-v2';

function isProEnabled() {
  return Boolean(state.account && state.account.loggedIn && state.account.plan === 'pro');
}

async function invoke(cmd, args = {}) {
  if (!tauriCore || typeof tauriCore.invoke !== 'function') {
    throw new Error('Tauri runtime 不可用');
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
  assistCodeVisible: false,
  assistTargetPartnerId: '',
  authMode: 'login',
  view: 'spotlight', // 'spotlight' | 'all' | 'assist' | 'settings'
  selectedDeviceId: null,
  scope: 'remote', // 'remote' (TailRemote-only) | 'all' (all Tailscale peers)
  refreshing: false,
  timer: null,
  lastUpdateCheck: null,
  offlineGroupOpen: false,
  detailDevice: null,
  confirmOpen: false,
  openedDeviceIds: new Set(),
};

function isDeviceControllable(device) {
  return Boolean(device && device.online && device.probe && device.probe.reachable && device.probe.url);
}

function createSessionMiniSvg() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', '11');
  svg.setAttribute('height', '11');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2.1');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');

  const rect = document.createElementNS(ns, 'rect');
  rect.setAttribute('x', '3');
  rect.setAttribute('y', '4');
  rect.setAttribute('width', '18');
  rect.setAttribute('height', '12');
  rect.setAttribute('rx', '2');
  svg.appendChild(rect);

  for (const d of ['M8 20h8', 'M12 16v4']) {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}

function getDeviceSessionInfo(device) {
  const count = Number(device && device.probe && device.probe.activeSessions) || 0;
  if (count <= 0) {
    return { count: 0, isSelfControlling: false, controllerNames: [], bannerText: '', stageTitle: '', stageSub: '', ctaLabel: '进入桌面' };
  }

  const selfNode = state.status && state.status.selfNode;
  const selfId = selfNode ? selfNode.id : '';
  const peerIds = Array.isArray(device.probe && device.probe.controllerPeerIds)
    ? device.probe.controllerPeerIds
    : [];

  let isSelfControlling = false;
  const controllerNames = [];
  if (peerIds.length > 0) {
    for (const pid of peerIds) {
      if (selfId && pid === selfId) {
        isSelfControlling = true;
      } else {
        const matched = state.devices.find((d) => d.id === pid);
        controllerNames.push((matched && matched.hostName) || '其他设备');
      }
    }
  } else if (device && device.id && state.openedDeviceIds.has(device.id)) {
    isSelfControlling = true;
  }

  let bannerText;
  let stageTitle;
  let stageSub;
  let ctaLabel;

  if (isSelfControlling && controllerNames.length === 0 && count === 1) {
    bannerText = '本机正在控制此电脑';
    stageTitle = '已建立远程连接';
    stageSub = '本机正在远程控制此电脑';
    ctaLabel = '显示远控窗口';
  } else if (controllerNames.length > 0) {
    const who = controllerNames.length === 1
      ? controllerNames[0]
      : `${controllerNames.slice(0, 2).join('、')} 等 ${count} 台设备`;
    bannerText = `${who} 正在控制此电脑`;
    stageTitle = '其他设备正在远程控制';
    stageSub = `${who} 正在使用此电脑 · 共 ${count} 路连接`;
    ctaLabel = '进入桌面';
  } else {
    bannerText = count === 1
      ? '其他设备正在远程控制此电脑'
      : `当前有 ${count} 台设备正在远程控制此电脑`;
    stageTitle = '其他设备正在远程控制';
    stageSub = `当前共 ${count} 路远控连接 · 可直接进入协助或接管`;
    ctaLabel = '进入桌面';
  }

  return { count, isSelfControlling, controllerNames, bannerText, stageTitle, stageSub, ctaLabel };
}

// --- Theme Management (UU Porcelain Light Default + Obsidian Dark Toggle) ---
function applyTheme(theme) {
  const normalized = theme === 'dark' ? 'dark' : 'light';
  document.documentElement.dataset.theme = normalized;
  const btn = $('theme-toggle-btn');
  if (btn) {
    btn.setAttribute('aria-pressed', normalized === 'dark' ? 'true' : 'false');
    btn.title = normalized === 'dark' ? '当前深色模式，点击切换浅色' : '当前浅色模式，点击切换深色';
  }
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, normalized);
  } catch {
    // ignore
  }
}

function initTheme() {
  let saved = 'light';
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === 'light' || stored === 'dark') saved = stored;
  } catch {
    // ignore
  }
  applyTheme(saved);
}

// --- Frameless Window Controls ---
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

// --- Native Modal Confirmation Dialog ---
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

// --- Toast Popover ---
let toastTimer = null;
function showToast(message, duration = 3200) {
  const toast = $('toast');
  $('toast-text').textContent = message;

  if (typeof document.ariaNotify === 'function') {
    document.ariaNotify(message);
  } else {
    const live = $('sr-live-region');
    if (live) {
      live.textContent = '';
      requestAnimationFrame(() => {
        live.textContent = message;
      });
    }
  }

  try {
    if (typeof toast.showPopover === 'function') {
      if (toast.matches(':popover-open')) toast.hidePopover();
      toast.showPopover();
    } else {
      toast.classList.add(':popover-open');
    }
  } catch {
    // ignore if a modal dialog is open
  }

  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    if (toast.contains(document.activeElement)) return;
    try {
      if (typeof toast.hidePopover === 'function' && toast.matches(':popover-open')) {
        toast.hidePopover();
      } else {
        toast.classList.remove(':popover-open');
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
  if (lower.includes('mac') || lower.includes('darwin') || lower.includes('ios')) return 'macos';
  if (
    lower.includes('linux') ||
    lower.includes('ubuntu') ||
    lower.includes('debian') ||
    lower.includes('fedora') ||
    lower.includes('arch') ||
    lower.includes('android')
  ) {
    return 'linux';
  }
  return 'windows';
}

function formatOsLabel(osName) {
  const lower = String(osName || '').toLowerCase();
  if (lower.includes('win')) return 'Windows';
  if (lower.includes('mac') || lower.includes('darwin')) return 'macOS';
  if (lower.includes('ios')) return 'iOS';
  if (lower.includes('android')) return 'Android';
  if (lower.includes('linux')) return 'Linux';
  return osName || '未知系统';
}

function formatRouteLabel(device, detailed = false) {
  if (!device || !device.online) return '设备离线';
  if (device.isDirect) return detailed ? 'P2P 直连 · 免流量' : 'P2P 直连';
  return device.relay
    ? (detailed ? `中转通道 (${device.relay}) · 计入中转额度` : `中转 · ${device.relay}`)
    : (detailed ? '中转通道 · 计入中转额度' : '中转连接');
}

function createOsMiniSvg(osKind) {
  const svg = svgEl('svg', {
    width: 12,
    height: 12,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 2.1,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  });
  if (osKind === 'macos') {
    svg.append(
      svgEl('rect', { x: 3.5, y: 4.5, width: 17, height: 11.5, rx: 2 }),
      svgEl('path', { d: 'M2 19h20' }),
    );
  } else if (osKind === 'linux') {
    svg.append(
      svgEl('path', { d: 'm6 8 4 4-4 4' }),
      svgEl('path', { d: 'M12 16h6' }),
    );
  } else {
    svg.append(
      svgEl('rect', { x: 3, y: 3, width: 8, height: 8, rx: 1.4, fill: 'currentColor', stroke: 'none' }),
      svgEl('rect', { x: 13, y: 3, width: 8, height: 8, rx: 1.4, fill: 'currentColor', stroke: 'none' }),
      svgEl('rect', { x: 3, y: 13, width: 8, height: 8, rx: 1.4, fill: 'currentColor', stroke: 'none' }),
      svgEl('rect', { x: 13, y: 13, width: 8, height: 8, rx: 1.4, fill: 'currentColor', stroke: 'none' }),
    );
  }
  return svg;
}

// Atmospheric scenic + architectural desktop wallpaper for UU-style Hero Spotlight
function createHeroSceneSvg(osKind) {
  const svg = svgEl('svg', {
    class: 'hero-scene-svg',
    viewBox: '0 0 640 330',
    preserveAspectRatio: 'xMidYMid slice',
    'aria-hidden': 'true',
  });

  const defs = svgEl('defs');
  const uid = `h-${osKind}-${Math.random().toString(36).slice(2, 7)}`;
  const sky = svgEl('linearGradient', { id: `${uid}-sky`, x1: '0%', y1: '0%', x2: '100%', y2: '100%' });
  if (osKind === 'macos') {
    sky.append(
      svgEl('stop', { offset: '0%', 'stop-color': '#090c14' }),
      svgEl('stop', { offset: '55%', 'stop-color': '#141b29' }),
      svgEl('stop', { offset: '100%', 'stop-color': '#0a0f18' }),
    );
  } else if (osKind === 'linux') {
    sky.append(
      svgEl('stop', { offset: '0%', 'stop-color': '#081016' }),
      svgEl('stop', { offset: '60%', 'stop-color': '#0f202a' }),
      svgEl('stop', { offset: '100%', 'stop-color': '#080e14' }),
    );
  } else {
    sky.append(
      svgEl('stop', { offset: '0%', 'stop-color': '#081124' }),
      svgEl('stop', { offset: '54%', 'stop-color': '#122547' }),
      svgEl('stop', { offset: '100%', 'stop-color': '#0a1220' }),
    );
  }

  const glow = svgEl('radialGradient', { id: `${uid}-glow`, cx: '58%', cy: '34%', r: '58%' });
  glow.append(
    svgEl('stop', { offset: '0%', 'stop-color': osKind === 'macos' ? '#60a5fa' : '#3b82f6', 'stop-opacity': '0.28' }),
    svgEl('stop', { offset: '100%', 'stop-color': '#3b82f6', 'stop-opacity': '0' }),
  );

  const ridgeGrad = svgEl('linearGradient', { id: `${uid}-ridge`, x1: '0%', y1: '0%', x2: '0%', y2: '100%' });
  ridgeGrad.append(
    svgEl('stop', { offset: '0%', 'stop-color': '#27354d', 'stop-opacity': '0.78' }),
    svgEl('stop', { offset: '100%', 'stop-color': '#0c121e', 'stop-opacity': '0.96' }),
  );

  defs.append(sky, glow, ridgeGrad);
  svg.appendChild(defs);

  svg.appendChild(svgEl('rect', { x: 0, y: 0, width: 640, height: 330, fill: `url(#${uid}-sky)` }));
  svg.appendChild(svgEl('rect', { x: 0, y: 0, width: 640, height: 330, fill: `url(#${uid}-glow)` }));

  const stars = [
    [68, 44, 1.1], [142, 28, 0.9], [218, 56, 1.2], [296, 32, 0.8],
    [388, 46, 1.3], [462, 30, 0.9], [534, 54, 1.1], [590, 36, 0.8],
    [110, 78, 0.8], [498, 82, 1.0],
  ];
  for (const [cx, cy, r] of stars) {
    svg.appendChild(svgEl('circle', { cx, cy, r, fill: 'rgba(255,255,255,0.42)' }));
  }

  // Layered night-horizon terrain ridges
  svg.appendChild(svgEl('path', {
    d: 'M0 248 Q115 186 225 216 T445 194 T640 228 L640 330 L0 330 Z',
    fill: 'rgba(30, 41, 59, 0.45)',
  }));
  svg.appendChild(svgEl('path', {
    d: 'M0 272 Q150 212 300 240 T530 218 T640 256 L640 330 L0 330 Z',
    fill: `url(#${uid}-ridge)`,
  }));

  // Floating frosted workstation window silhouette
  if (osKind === 'macos') {
    svg.appendChild(svgEl('rect', { x: 0, y: 0, width: 640, height: 20, fill: 'rgba(255,255,255,0.05)' }));
    svg.appendChild(svgEl('rect', { x: 175, y: 52, width: 290, height: 146, rx: 12, fill: 'rgba(15,23,42,0.52)', stroke: 'rgba(255,255,255,0.15)', 'stroke-width': 1 }));
    svg.appendChild(svgEl('circle', { cx: 191, cy: 67, r: 3.2, fill: 'rgba(255,255,255,0.34)' }));
    svg.appendChild(svgEl('circle', { cx: 203, cy: 67, r: 3.2, fill: 'rgba(255,255,255,0.22)' }));
    svg.appendChild(svgEl('circle', { cx: 215, cy: 67, r: 3.2, fill: 'rgba(255,255,255,0.16)' }));
    svg.appendChild(svgEl('rect', { x: 191, y: 84, width: 64, height: 98, rx: 6, fill: 'rgba(255,255,255,0.06)' }));
    svg.appendChild(svgEl('rect', { x: 268, y: 86, width: 132, height: 9, rx: 4.5, fill: 'rgba(255,255,255,0.2)' }));
    svg.appendChild(svgEl('rect', { x: 268, y: 105, width: 178, height: 5.5, rx: 2.7, fill: 'rgba(255,255,255,0.09)' }));
    svg.appendChild(svgEl('rect', { x: 268, y: 118, width: 146, height: 5.5, rx: 2.7, fill: 'rgba(255,255,255,0.08)' }));
    svg.appendChild(svgEl('rect', { x: 268, y: 138, width: 78, height: 42, rx: 7, fill: 'rgba(255,255,255,0.06)' }));
    svg.appendChild(svgEl('rect', { x: 356, y: 138, width: 90, height: 42, rx: 7, fill: 'rgba(255,255,255,0.06)' }));
  } else if (osKind === 'linux') {
    svg.appendChild(svgEl('rect', { x: 165, y: 50, width: 310, height: 150, rx: 12, fill: 'rgba(10,16,24,0.58)', stroke: 'rgba(255,255,255,0.15)', 'stroke-width': 1 }));
    svg.appendChild(svgEl('path', { d: 'M186 88 l8 6 -8 6', fill: 'none', stroke: '#38bdf8', 'stroke-width': 2.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
    svg.appendChild(svgEl('rect', { x: 204, y: 90, width: 128, height: 7, rx: 3.5, fill: 'rgba(255,255,255,0.22)' }));
    svg.appendChild(svgEl('rect', { x: 186, y: 112, width: 226, height: 5.5, rx: 2.7, fill: 'rgba(255,255,255,0.1)' }));
    svg.appendChild(svgEl('rect', { x: 186, y: 128, width: 178, height: 5.5, rx: 2.7, fill: 'rgba(255,255,255,0.08)' }));
    svg.appendChild(svgEl('rect', { x: 186, y: 144, width: 132, height: 5.5, rx: 2.7, fill: 'rgba(255,255,255,0.07)' }));
  } else {
    svg.appendChild(svgEl('rect', { x: 146, y: 50, width: 212, height: 144, rx: 12, fill: 'rgba(15,23,42,0.52)', stroke: 'rgba(255,255,255,0.15)', 'stroke-width': 1 }));
    svg.appendChild(svgEl('rect', { x: 164, y: 68, width: 96, height: 8, rx: 4, fill: 'rgba(255,255,255,0.22)' }));
    svg.appendChild(svgEl('rect', { x: 164, y: 86, width: 174, height: 5.5, rx: 2.7, fill: 'rgba(255,255,255,0.1)' }));
    svg.appendChild(svgEl('rect', { x: 164, y: 99, width: 140, height: 5.5, rx: 2.7, fill: 'rgba(255,255,255,0.08)' }));
    svg.appendChild(svgEl('rect', { x: 164, y: 118, width: 174, height: 58, rx: 8, fill: 'rgba(255,255,255,0.055)' }));
    svg.appendChild(svgEl('rect', { x: 370, y: 64, width: 124, height: 130, rx: 12, fill: 'rgba(15,23,42,0.46)', stroke: 'rgba(255,255,255,0.14)', 'stroke-width': 1 }));
    svg.appendChild(svgEl('rect', { x: 386, y: 82, width: 64, height: 7, rx: 3.5, fill: 'rgba(255,255,255,0.2)' }));
    svg.appendChild(svgEl('rect', { x: 386, y: 100, width: 92, height: 5.5, rx: 2.7, fill: 'rgba(255,255,255,0.09)' }));
    svg.appendChild(svgEl('rect', { x: 386, y: 114, width: 74, height: 5.5, rx: 2.7, fill: 'rgba(255,255,255,0.08)' }));
    svg.appendChild(svgEl('rect', { x: 386, y: 142, width: 58, height: 22, rx: 7, fill: 'rgba(59,130,246,0.38)' }));
  }

  return svg;
}

function createMoreIcon() {
  const svg = svgEl('svg', { width: 14, height: 14, viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': 'true' });
  svg.append(
    svgEl('circle', { cx: 5, cy: 12, r: 1.9 }),
    svgEl('circle', { cx: 12, cy: 12, r: 1.9 }),
    svgEl('circle', { cx: 19, cy: 12, r: 1.9 }),
  );
  return svg;
}

// --- View Switching ---
function showView(viewName) {
  state.view = viewName;
  $('view-spotlight').hidden = viewName !== 'spotlight';
  $('view-all').hidden = viewName !== 'all';
  $('view-assist').hidden = viewName !== 'assist';
  $('view-settings').hidden = viewName !== 'settings';

  $('nav-all-devices').classList.toggle('active', viewName === 'all');
  $('nav-assist').classList.toggle('active', viewName === 'assist');
  $('nav-settings').classList.toggle('active', viewName === 'settings');

  document.querySelectorAll('.sidebar-dev-btn').forEach((btn) => {
    const isSel = viewName === 'spotlight' && btn.dataset.deviceId === state.selectedDeviceId;
    btn.classList.toggle('active', isSel);
    btn.setAttribute('aria-selected', isSel ? 'true' : 'false');
  });

  if (viewName === 'assist') {
    renderAssistView();
    if (state.account && state.account.loggedIn) {
      loadAssistSelf();
    }
  }
}

function selectDevice(deviceId) {
  state.selectedDeviceId = deviceId;
  showView('spotlight');
  renderSpotlight();
}

function applyProFeatureVisibility() {
  document.querySelectorAll('[data-pro-feature="true"]').forEach((el) => {
    el.hidden = !isProEnabled();
  });
}

function setScope(scope) {
  state.scope = isProEnabled() && scope === 'all' ? 'all' : 'remote';
  const remoteBtn = $('scope-remote-btn');
  const allBtn = $('scope-all-btn');
  const isRemote = state.scope === 'remote';
  remoteBtn.classList.toggle('active', isRemote);
  remoteBtn.setAttribute('aria-selected', isRemote ? 'true' : 'false');
  allBtn.classList.toggle('active', !isRemote);
  allBtn.setAttribute('aria-selected', !isRemote ? 'true' : 'false');
  renderAllGrid();
}

// --- Device Actions ---
function isDeviceCurrentExit(device, currentExitNode) {
  return Boolean(
    currentExitNode && (
      currentExitNode === device.dnsName ||
      currentExitNode === device.ipv4 ||
      (Array.isArray(device.ips) && device.ips.includes(currentExitNode))
    ),
  );
}

async function connectToDevice(device) {
  if (!isDeviceControllable(device)) {
    showToast(device && device.online ? '该设备未开启远程被控或受权限限制' : '设备当前离线');
    return;
  }

  const sess = getDeviceSessionInfo(device);
  if (sess.count > 0 && !sess.isSelfControlling) {
    const ok = await confirmAction({
      title: '该设备当前正在被远程控制',
      message: `${sess.bannerText}（当前 ${sess.count} 路远控连接）。继续进入可能会与当前控制端共享画面或接管控制，是否继续？`,
      confirmLabel: '仍要进入桌面',
      cancelLabel: '暂不连接',
      danger: false,
    });
    if (!ok) return;
  }

  try {
    await invoke('open_device', {
      rawUrl: device.probe.url,
      title: device.hostName || '远程桌面',
    });
    if (device.id) state.openedDeviceIds.add(device.id);
    showToast(`正在连接到 ${device.hostName || '远程桌面'}...`);
  } catch (err) {
    showToast(`无法打开远程窗口: ${err}`);
  }
}

async function toggleExitNodeForDevice(device, isCurrentExit, btnEl) {
  if (btnEl) btnEl.disabled = true;
  try {
    if (isCurrentExit) {
      await invoke('set_exit_node', { target: '', allowLan: true });
      showToast('已取消出口节点');
    } else {
      await invoke('set_exit_node', {
        target: device.dnsName || device.ipv4,
        allowLan: true,
      });
      showToast(`已将 ${device.hostName || '所选设备'} 设为出口节点`);
    }
    await refresh();
  } catch (err) {
    showToast(`设置出口节点失败: ${err}`);
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

// --- Opt-In Host Confirmation Flow (Never Default-On) ---
function syncHostCheckboxes(enabled, hostHealthy, online) {
  const checked = Boolean(enabled);
  $('toggle-host').checked = checked;
  $('toggle-host-settings').checked = checked;

  const dot = $('sidebar-host-dot');
  const label = $('sidebar-host-label');
  const badge = $('settings-host-badge');
  const footerCta = $('spotlight-host-cta');

  if (!checked) {
    dot.className = 'host-dot';
    label.textContent = '仅主控';
    badge.textContent = '已关闭';
    badge.className = 'pill-badge';
    if (footerCta) {
      footerCta.textContent = '本机仅主控 · 开启被控';
      footerCta.classList.remove('hidden');
    }
  } else if (online && hostHealthy) {
    dot.className = 'host-dot on';
    label.textContent = '允许被控';
    badge.textContent = '运行中';
    badge.className = 'pill-badge badge-success';
    if (footerCta) {
      footerCta.textContent = '本机允许被控中';
      footerCta.classList.remove('hidden');
    }
  } else {
    dot.className = 'host-dot starting';
    label.textContent = '被控启动中';
    badge.textContent = '启动中';
    badge.className = 'pill-badge badge-warn';
    if (footerCta) {
      footerCta.textContent = '被控启动中';
      footerCta.classList.remove('hidden');
    }
  }
}

async function requestToggleHost(wantEnable, triggerEl = null) {
  if (wantEnable) {
    if (triggerEl) triggerEl.checked = false;
    const confirmed = await confirmAction(
      '确认允许其他设备远程控制本机？',
      '开启后本机将开放远程桌面接入权限，同网络内经授权的设备均可控制本机屏幕与键鼠。如仅需控制其他电脑，建议保持关闭。',
      '确认开启被控',
      '保持关闭',
      false,
    );
    if (!confirmed) {
      syncHostCheckboxes(false, false, false);
      return;
    }
  }

  showToast(wantEnable ? '正在开启本机远程被控...' : '正在关闭本机远程被控...');
  try {
    await invoke('toggle_host', { enabled: wantEnable });
    await refresh();
    showToast(wantEnable ? '已开启本机远程被控' : '已关闭被控（仅主控模式）');
  } catch (err) {
    showToast(`切换远程服务失败: ${err}`);
    await refresh();
  }
}

// --- Render Master Sidebar Device List (TailRemote-Only) ---
function renderSidebarDevices() {
  const listEl = $('sidebar-device-list');
  const controllable = state.devices.filter(isDeviceControllable);

  $('remote-count-badge').textContent = String(controllable.length);
  $('sidebar-all-count').textContent = String(
    isProEnabled() ? state.devices.length : controllable.length,
  );

  if (controllable.length === 0) {
    const hint = document.createElement('div');
    hint.className = 'sidebar-empty-hint';
    hint.textContent = state.devices.length > 0
      ? '暂无在线的可远控设备'
      : '请先在「设置」加入网络';
    listEl.replaceChildren(hint);
    return;
  }

  if (!state.selectedDeviceId || !controllable.some((d) => d.id === state.selectedDeviceId)) {
    state.selectedDeviceId = controllable[0].id;
  }

  // Prune local opened markers once a device has no active sessions anymore.
  for (const d of state.devices) {
    const cnt = Number(d && d.probe && d.probe.activeSessions) || 0;
    if (cnt === 0 && d.id) state.openedDeviceIds.delete(d.id);
  }

  const items = controllable.map((d) => {
    const osKind = detectOsKind(d.os);
    const name = d.hostName || '未命名设备';
    const isSel = state.view === 'spotlight' && state.selectedDeviceId === d.id;
    const sess = getDeviceSessionInfo(d);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `sidebar-item sidebar-dev-btn${isSel ? ' active' : ''}`;
    btn.dataset.deviceId = d.id;
    btn.setAttribute('role', 'option');
    btn.setAttribute('aria-selected', isSel ? 'true' : 'false');
    btn.title = sess.count > 0
      ? `${name} · ${sess.bannerText}`
      : `${name} · ${formatOsLabel(d.os)}`;

    const dot = document.createElement('span');
    dot.className = 'dev-online-dot';

    const badge = document.createElement('span');
    badge.className = `dev-os-badge os-${osKind}`;
    badge.appendChild(createOsMiniSvg(osKind));

    const label = document.createElement('span');
    label.className = 'sidebar-item-label';
    label.textContent = name;

    btn.append(dot, badge, label);

    if (sess.count > 0) {
      const sessPill = document.createElement('span');
      sessPill.className = 'sidebar-session-badge mono';
      sessPill.title = sess.bannerText;
      const cntSpan = document.createElement('span');
      cntSpan.textContent = String(sess.count);
      sessPill.append(createSessionMiniSvg(), cntSpan);
      btn.appendChild(sessPill);
    }

    btn.addEventListener('click', () => selectDevice(d.id));
    return btn;
  });

  listEl.replaceChildren(...items);
}

// --- Render View A: UU-Style Hero Spotlight ---
function getSelectedDevice() {
  const controllable = state.devices.filter(isDeviceControllable);
  if (!controllable.length) return null;
  return controllable.find((d) => d.id === state.selectedDeviceId) || controllable[0];
}

function renderSpotlight() {
  const device = getSelectedDevice();
  if (!device) {
    if (state.view === 'spotlight') showView('all');
    return;
  }

  state.selectedDeviceId = device.id;
  const osKind = detectOsKind(device.os);
  const name = device.hostName || '未命名设备';
  const sess = getDeviceSessionInfo(device);

  $('spotlight-name').textContent = name;
  $('spotlight-os-pill').textContent = formatOsLabel(device.os);
  $('spotlight-online-text').textContent = device.online ? '在线' : '离线';
  $('spotlight-online-pill').classList.toggle('is-offline', !device.online);

  const routeBadge = $('spotlight-route-badge');
  routeBadge.className = `route-badge${device.isDirect ? '' : ' relay'}`;
  routeBadge.textContent = device.isDirect ? 'P2P 直连 · 免流量' : formatRouteLabel(device, false);

  // UU-Style Active Remote Session Banner & Stage Overlay
  const banner = $('spotlight-session-banner');
  const stage = $('spotlight-stage');
  const enterCta = $('spotlight-enter-cta');
  const activeOverlay = $('spotlight-active-overlay');
  const isActive = sess.count > 0;

  banner.hidden = !isActive;
  stage.classList.toggle('is-controlled', isActive);
  enterCta.hidden = isActive;
  activeOverlay.hidden = !isActive;

  if (isActive) {
    $('spotlight-session-desc').textContent = sess.bannerText;
    $('spotlight-active-title').textContent = sess.stageTitle;
    $('spotlight-active-sub').textContent = sess.stageSub;
    $('spotlight-active-cta').textContent = sess.ctaLabel;
    $('spotlight-footer-note').textContent = `${sess.bannerText} · 可随时刷新或进入协作`;
  } else {
    $('spotlight-footer-note').textContent = device.isDirect
      ? '点按上方画面即刻连接 · 当前 P2P 直连免计中转额度'
      : '点按上方画面即刻连接 · 当前走中转通道，计入 200 MB 额度';
  }

  $('spotlight-scene').replaceChildren(createHeroSceneSvg(osKind));
}

// --- Render View B: All Devices Grid (No Raw IP/Domain Clutter) ---
function createCompactCard(device, currentExitNode) {
  const reachable = isDeviceControllable(device);
  const osKind = detectOsKind(device.os);
  const displayName = device.hostName || '未命名设备';
  const sess = getDeviceSessionInfo(device);

  const card = document.createElement('article');
  card.className = `device-card${device.online ? '' : ' is-offline'}${reachable ? ' is-controllable' : ''}`;

  if (reachable) {
    card.addEventListener('dblclick', (e) => {
      if (e.target.closest('button')) return;
      connectToDevice(device);
    });
  }

  const stage = document.createElement('div');
  stage.className = 'card-stage';
  stage.appendChild(createHeroSceneSvg(osKind));

  const top = document.createElement('div');
  top.className = 'card-stage-top';

  const stPill = document.createElement('span');
  if (sess.count > 0) {
    stPill.className = 'glass-pill controlled';
    const stText = document.createElement('span');
    stText.textContent = `被控中 · ${sess.count}`;
    stPill.append(createSessionMiniSvg(), stText);
  } else {
    stPill.className = 'glass-pill';
    const dot = document.createElement('span');
    dot.className = `glass-dot${device.online ? '' : ' offline'}`;
    const stText = document.createElement('span');
    stText.textContent = device.online ? (reachable ? '可远控' : '在线') : '离线';
    stPill.append(dot, stText);
  }
  top.appendChild(stPill);

  if (device.online) {
    const rt = document.createElement('span');
    rt.className = `glass-pill ${device.isDirect ? 'direct' : 'relay'}`;
    rt.textContent = formatRouteLabel(device, false);
    top.appendChild(rt);
  }

  stage.appendChild(top);
  card.appendChild(stage);

  const footer = document.createElement('div');
  footer.className = 'device-card-footer';

  const meta = document.createElement('div');
  meta.className = 'device-meta-col';
  const titleEl = document.createElement('div');
  titleEl.className = 'device-name';
  titleEl.textContent = displayName;
  titleEl.title = displayName;
  const subEl = document.createElement('div');
  subEl.className = 'device-submeta';
  subEl.textContent = sess.count > 0
    ? `${formatOsLabel(device.os)} · ${sess.bannerText}`
    : `${formatOsLabel(device.os)} · ${reachable ? '远控就绪' : (device.online ? '仅组网' : '离线')}`;
  meta.append(titleEl, subEl);

  const actions = document.createElement('div');
  actions.className = 'device-actions';

  if (reachable) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'card-connect-btn';
    btn.textContent = '连接';
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      connectToDevice(device);
    });
    actions.appendChild(btn);
  }

  const moreBtn = document.createElement('button');
  moreBtn.type = 'button';
  moreBtn.className = 'card-more-btn';
  moreBtn.title = '查看设备信息';
  moreBtn.setAttribute('aria-label', `${displayName} 信息`);
  moreBtn.appendChild(createMoreIcon());
  moreBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openDeviceDetail(device, currentExitNode);
  });
  actions.appendChild(moreBtn);

  footer.append(meta, actions);
  card.appendChild(footer);
  return card;
}

function renderAllGrid() {
  const container = $('devices-container');
  const query = ($('device-search').value || '').trim().toLowerCase();
  const currentExitNode = (state.config && state.config.exitNode) || '';

  const controllable = state.devices.filter(isDeviceControllable);
  $('scope-remote-count').textContent = String(controllable.length);
  $('scope-all-count').textContent = String(state.devices.length);

  const baseList = (!isProEnabled() || state.scope === 'remote') ? controllable : state.devices;
  const filtered = baseList.filter((d) => {
    if (!query) return true;
    const tagStr = Array.isArray(d.tags) ? d.tags.join(' ').toLowerCase() : '';
    return (
      (d.hostName || '').toLowerCase().includes(query) ||
      (d.os || '').toLowerCase().includes(query) ||
      tagStr.includes(query)
    );
  });

  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const h = document.createElement('h3');
    const p = document.createElement('p');
    const act = document.createElement('div');
    act.className = 'empty-state-actions';

    if (!state.devices.length) {
      h.textContent = '尚未加入网络或暂无设备';
      p.textContent = '前往「设置」粘贴一次性邀请链接入网后，已开启远控的电脑会自动出现在左侧列表。';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-primary btn-sm';
      btn.textContent = '前往入网';
      btn.addEventListener('click', () => showView('settings'));
      act.appendChild(btn);
    } else if ((!isProEnabled() || state.scope === 'remote') && !query) {
      h.textContent = '暂无已开启远控的在线设备';
      if (isProEnabled()) {
        p.textContent = `当前组网内共有 ${state.devices.length} 个设备，但尚未探测到开启远控的主机。`;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn btn-secondary btn-sm';
        btn.textContent = `查看全部组网 (${state.devices.length})`;
        btn.addEventListener('click', () => setScope('all'));
        act.appendChild(btn);
      } else {
        p.textContent = '请在目标电脑的 SyRemote 中开启「允许被控」，开启后将自动显示在这里。';
      }
    } else {
      h.textContent = '没有匹配的设备';
      p.textContent = isProEnabled() ? '请调整搜索关键词或切换筛选范围。' : '请调整搜索关键词。';
    }

    empty.append(h, p);
    if (act.childElementCount > 0) empty.appendChild(act);
    container.replaceChildren(empty);
    return;
  }

  const online = filtered
    .filter((d) => d.online)
    .sort((a, b) => Number(isDeviceControllable(b)) - Number(isDeviceControllable(a)));
  const offline = filtered.filter((d) => !d.online);

  const nodes = [];
  if (online.length > 0) {
    const grid = document.createElement('div');
    grid.className = 'devices-grid';
    grid.append(...online.map((d) => createCompactCard(d, currentExitNode)));
    nodes.push(grid);
  }
  if (offline.length > 0) {
    const details = document.createElement('details');
    details.className = 'secondary-group';
    details.open = Boolean(state.offlineGroupOpen || query || online.length === 0);
    details.addEventListener('toggle', () => {
      if (!query && online.length > 0) state.offlineGroupOpen = details.open;
    });
    const summary = document.createElement('summary');
    summary.textContent = `离线设备 (${offline.length})`;
    const wrap = document.createElement('div');
    wrap.className = 'secondary-grid-wrap';
    const grid = document.createElement('div');
    grid.className = 'devices-grid';
    grid.append(...offline.map((d) => createCompactCard(d, currentExitNode)));
    wrap.appendChild(grid);
    details.append(summary, wrap);
    nodes.push(details);
  }

  container.replaceChildren(...nodes);
}

// --- Device Detail Modal (Clean User Info, No Raw IP/Domain Noise) ---
function openDeviceDetail(device, currentExitNode) {
  state.detailDevice = device;
  const dialog = $('device-detail-dialog');
  const reachable = isDeviceControllable(device);
  const isSelf = Boolean(state.status && state.status.selfNode && state.status.selfNode.id === device.id);
  const isCurrentExit = isDeviceCurrentExit(device, currentExitNode);

  $('detail-title').textContent = device.hostName || '未命名设备';
  $('detail-os-badge').textContent = formatOsLabel(device.os);
  $('detail-os-text').textContent = formatOsLabel(device.os);
  $('detail-channel-text').textContent = formatRouteLabel(device, true);

  const statusBadge = $('detail-status-badge');
  statusBadge.textContent = device.online ? '在线' : '离线';
  statusBadge.className = `status-tag${device.online ? ' online' : ''}`;

  const connBadge = $('detail-conn-badge');
  if (device.online) {
    connBadge.classList.remove('hidden');
    connBadge.className = `status-tag ${device.isDirect ? 'direct' : 'relay'}`;
    connBadge.textContent = formatRouteLabel(device, false);
  } else {
    connBadge.classList.add('hidden');
  }

  const remoteEl = $('detail-remote');
  remoteEl.textContent = reachable
    ? '远控就绪（可直接连接）'
    : (device.online ? '未开启被控或受权限限制' : '设备离线');
  remoteEl.style.color = reachable ? 'var(--success-text)' : 'var(--text-muted)';

  const tagsEl = $('detail-tags');
  const tagNodes = [];
  if (isProEnabled()) {
    if (isCurrentExit) {
      const ex = document.createElement('span');
      ex.className = 'acl-chip';
      ex.textContent = '当前出口';
      tagNodes.push(ex);
    } else if (device.exitNodeOption) {
      const exOpt = document.createElement('span');
      exOpt.className = 'acl-chip';
      exOpt.textContent = '支持出口';
      tagNodes.push(exOpt);
    }
  }
  if (Array.isArray(device.tags)) {
    for (const t of device.tags) {
      const pill = document.createElement('span');
      pill.className = 'acl-chip';
      pill.textContent = t;
      tagNodes.push(pill);
    }
  }
  if (tagNodes.length > 0) {
    tagsEl.replaceChildren(...tagNodes);
  } else {
    const none = document.createElement('span');
    none.className = 'muted';
    none.textContent = '默认权限';
    tagsEl.replaceChildren(none);
  }

  $('detail-connect-btn').classList.toggle('hidden', !reachable);

  const ownedAccountDev = findOwnedAccountDevice(device);
  const canManage = Boolean(state.account && state.account.loggedIn && ownedAccountDev);
  $('detail-rename-btn').classList.toggle('hidden', !canManage);
  $('detail-delete-btn').classList.toggle('hidden', !canManage);

  const exitBtn = $('detail-exit-btn');
  const showExit = isProEnabled() && Boolean(device.exitNodeOption && device.online && !isSelf);
  exitBtn.classList.toggle('hidden', !showExit);
  if (showExit) {
    exitBtn.textContent = isCurrentExit ? '取消此出口节点' : '设为出口节点';
  }

  if (!dialog.open) dialog.showModal();
}

// --- Settings Helpers ---
function renderExitNodeSelect(devices, currentExitNode) {
  const select = $('exit-node-select');
  const clearBtn = $('btn-clear-exit');
  const selfId = state.status && state.status.selfNode ? state.status.selfNode.id : '';
  const options = [new Option('不使用出口节点（本地直连上网）', '')];

  let matched = false;
  for (const d of (devices || [])) {
    if (!d.exitNodeOption || d.id === selfId) continue;
    const val = d.dnsName || d.ipv4 || '';
    if (!val) continue;
    const opt = new Option(`${d.hostName || '出口节点'}${d.online ? '' : '（离线）'}`, val);
    if (isDeviceCurrentExit(d, currentExitNode)) {
      opt.selected = true;
      matched = true;
    }
    options.push(opt);
  }
  if (currentExitNode && !matched) {
    options.push(new Option('已启用自定义出口节点', currentExitNode, true, true));
  }
  select.replaceChildren(...options);
  if (!currentExitNode) select.value = '';
  clearBtn.classList.toggle('hidden', !currentExitNode);
}

function renderQuota(quota) {
  if (!quota || typeof quota !== 'object') return;
  const usedStr = formatBytes(quota.relayBytesUsed);
  const limitStr = formatBytes(quota.limitBytes);
  const directStr = formatBytes(quota.directBytesUsed);
  const pct = Math.min(100, Math.max(0, Number(quota.percent) || 0));
  const sev = quota.expired || pct >= 90 ? ' danger' : pct >= 75 ? ' warn' : '';

  $('header-quota-pill').textContent = quota.expired
    ? `中转耗尽 (${limitStr})`
    : `中转 ${usedStr} / ${limitStr}`;

  const sideFill = $('sidebar-quota-fill');
  sideFill.style.width = `${pct}%`;
  sideFill.className = `topbar-quota-fill${sev}`;

  const alertEl = $('quota-expired-alert');
  alertEl.classList.toggle('hidden', !quota.expired);
  if (quota.expired) {
    $('quota-expired-msg').textContent = `中转流量已达 ${limitStr} 上限，本机已自动注销。请重新申请一次性 Key 入网（直连免计）。`;
  }

  $('quota-used-label').textContent = `${usedStr} / ${limitStr}`;
  $('quota-percent-label').textContent = `${pct}%`;
  $('quota-direct-label').textContent = `${directStr} (免费 ∞)`;
  $('quota-progress-track').setAttribute('aria-valuenow', String(Math.round(pct)));

  const fill = $('quota-bar-fill');
  fill.style.width = `${pct}%`;
  fill.className = `quota-fill${sev}`;

  const badge = $('quota-status-badge');
  if (quota.expired) {
    badge.textContent = '已失效';
    badge.className = 'pill-badge badge-danger';
  } else if (pct >= 75) {
    badge.textContent = '余量偏低';
    badge.className = 'pill-badge badge-warn';
  } else {
    badge.textContent = '正常';
    badge.className = 'pill-badge badge-success';
  }
}

async function loadMeta() {
  try {
    const meta = await invoke('get_app_meta');
    state.meta = meta;
    $('header-version-chip').textContent = `v${meta.version}`;
    $('app-version-val').textContent = `v${meta.version}`;
    $('app-mode-badge').textContent = meta.platform === 'macos'
      ? 'macOS Apple Silicon'
      : (meta.isPortable ? '便携单文件版' : '标准安装版');
  } catch (err) {
    console.warn('loadMeta failed:', err);
  }
}

async function refresh(isManual = false) {
  if (state.refreshing) return;
  state.refreshing = true;

  const refreshIcon = $('refresh-icon');
  if (isManual && refreshIcon) refreshIcon.classList.add('spinning');

  try {
    const devRes = await invoke('list_devices');
    const cfg = devRes.config || (await invoke('get_config'));
    state.config = cfg;
    state.selfUrls = Array.isArray(devRes.selfUrls) ? devRes.selfUrls : [];

    if (devRes.quota) renderQuota(devRes.quota);

    if (!devRes.ok) {
      syncHostCheckboxes(Boolean(cfg.hostEnabled), false, false);
      $('header-dot').className = 'status-dot dot-yellow';
      $('header-status-text').textContent = devRes.quota && devRes.quota.expired ? '中转已耗尽' : '未入网';

      if (devRes.daemonHint) {
        $('service-alert').classList.remove('hidden');
        $('service-alert-msg').textContent = devRes.daemonHint;
      } else if (devRes.serviceStatus === 'STOPPED' || devRes.serviceStatus === 'NOT_INSTALLED') {
        $('service-alert').classList.remove('hidden');
        $('service-alert-msg').textContent = '内置网络服务未启动，可在「设置」入网或点击右侧启动';
      } else {
        $('service-alert').classList.add('hidden');
      }

      $('my-backend-badge').textContent = '未连接';
      $('my-backend-badge').className = 'pill-badge';
      state.devices = [];
      renderExitNodeSelect([], cfg.exitNode || '');
      renderSidebarDevices();
      renderAllGrid();
      if (state.view === 'spotlight') showView('all');
      return;
    }

    if (devRes.serveHint && cfg.hostEnabled) {
      $('service-alert').classList.remove('hidden');
      $('service-alert-msg').textContent = devRes.serveHint;
    } else {
      $('service-alert').classList.add('hidden');
    }

    state.status = devRes.status;
    state.devices = devRes.devices || [];

    const self = devRes.status && devRes.status.selfNode;
    const backendState = (devRes.status && devRes.status.backendState) || 'Running';
    const isOnline = backendState === 'Running';

    syncHostCheckboxes(Boolean(cfg.hostEnabled), Boolean(devRes.hostHealthy), isOnline);

    if (isOnline) {
      $('header-dot').className = 'status-dot dot-green';
      $('header-status-text').textContent = self ? `本机 · ${self.hostName}` : '已入网';
    } else {
      $('header-dot').className = 'status-dot dot-yellow';
      $('header-status-text').textContent = `状态：${backendState}`;
    }

    $('my-backend-badge').textContent = isOnline ? '已连接' : backendState;
    $('my-backend-badge').className = `pill-badge ${isOnline ? 'badge-success' : ''}`;

    $('toggle-advertise-exit').checked = Boolean(cfg.advertiseExitNode);
    renderExitNodeSelect(state.devices, cfg.exitNode || '');

    if (cfg.loginServer && !$('input-login-server').value) {
      $('input-login-server').value = cfg.loginServer;
    }
    if (cfg.hostname && !$('input-hostname').value) {
      $('input-hostname').value = cfg.hostname;
    }

    renderSidebarDevices();
    renderAllGrid();

    const controllableCount = state.devices.filter(isDeviceControllable).length;
    if (state.view === 'spotlight') {
      if (controllableCount > 0) {
        renderSpotlight();
      } else {
        showView('all');
      }
    }
  } catch (err) {
    console.error('Refresh error:', err);
    $('header-dot').className = 'status-dot dot-red';
    $('header-status-text').textContent = '状态读取异常';
  } finally {
    state.refreshing = false;
    if (refreshIcon) refreshIcon.classList.remove('spinning');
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

async function runUpdateCheck(silent = false) {
  const btn = $('btn-check-update');
  const installBtn = $('btn-install-update');
  const statusEl = $('update-status-text');
  const navDot = $('update-nav-dot');
  btn.disabled = true;
  if (!silent) statusEl.textContent = '正在检查 GitHub Releases...';

  try {
    const res = await invoke('check_for_updates');
    state.lastUpdateCheck = res;
    if (res.updateAvailable) {
      statusEl.textContent = `发现新版本 v${res.latestVersion}`;
      installBtn.classList.remove('hidden');
      $('update-banner').classList.remove('hidden');
      $('update-banner-msg').textContent = `发现 SyRemote 新版本 v${res.latestVersion}（当前 v${res.currentVersion}）`;
      navDot.classList.remove('hidden');
      if (!silent) showToast(`发现新版本 v${res.latestVersion}`);
    } else {
      statusEl.textContent = `已是最新版本 (v${res.currentVersion})`;
      installBtn.classList.add('hidden');
      $('update-banner').classList.add('hidden');
      navDot.classList.add('hidden');
      if (!silent) showToast(`当前已是最新版本 v${res.currentVersion}`);
    }
  } catch (err) {
    statusEl.textContent = `检查失败: ${err}`;
    if (!silent) showToast(`检查更新失败: ${err}`, 5000);
  } finally {
    btn.disabled = false;
  }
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

// --- Multi-User Account, Device Management & UU-Style Remote Assistance (v0.3.0) ---

function formatPartnerId(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length !== 9) return digits || '--- --- ---';
  return `${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6, 9)}`;
}

function stripErrorPrefix(err) {
  const raw = String(err || '');
  return raw.replace(/^\[[A-Z0-9_]+\]\s*/, '').trim();
}

function formatRemainingTime(isoStr) {
  if (!isoStr) return '';
  const diffMs = Date.parse(isoStr) - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return '即将过期';
  const mins = Math.ceil(diffMs / 60000);
  if (mins >= 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m > 0 ? `剩余 ${h} 小时 ${m} 分钟` : `剩余 ${h} 小时`;
  }
  return `剩余 ${mins} 分钟`;
}

function findOwnedAccountDevice(device) {
  if (!device || !Array.isArray(state.accountDevices) || !state.accountDevices.length) return null;
  const numId = Number(device.id);
  const dns = String(device.dnsName || '').replace(/\.$/, '').toLowerCase();
  return state.accountDevices.find((ad) => (
    (Number.isFinite(numId) && numId > 0 && Number(ad.id) === numId) ||
    (dns && String(ad.dnsName || '').replace(/\.$/, '').toLowerCase() === dns)
  )) || null;
}

function renderAccountUI() {
  const acc = state.account || {};
  const loggedIn = Boolean(acc.loggedIn);

  const avatar = $('sidebar-account-avatar');
  const nameEl = $('sidebar-account-name');
  const subEl = $('sidebar-account-sub');
  const planBadge = $('sidebar-account-plan');

  if (loggedIn) {
    const display = acc.displayName || acc.username || '已登录';
    avatar.textContent = display.slice(0, 1).toUpperCase();
    avatar.classList.add('logged-in');
    nameEl.textContent = display;
    subEl.textContent = `@${acc.username}`;
    planBadge.classList.toggle('hidden', acc.plan !== 'pro');
  } else {
    avatar.textContent = '?';
    avatar.classList.remove('logged-in');
    nameEl.textContent = '登录 / 注册账号';
    subEl.textContent = '多用户独立分组';
    planBadge.classList.add('hidden');
  }

  const badge = $('settings-account-badge');
  badge.textContent = loggedIn ? '已登录' : '未登录';
  badge.className = `pill-badge ${loggedIn ? 'badge-success' : ''}`;
  $('settings-account-logged-out').hidden = loggedIn;
  $('settings-account-logged-in').hidden = !loggedIn;
  if (loggedIn) {
    $('settings-account-user').textContent = acc.displayName && acc.displayName !== acc.username
      ? `${acc.displayName} (@${acc.username})`
      : acc.username;
    $('settings-account-plan').textContent = acc.plan === 'pro' ? 'Pro 专业版' : '免费版';
    $('settings-account-devcount').textContent = `${acc.devicesCount || state.accountDevices.length || 0} 台`;
  }

  applyProFeatureVisibility();
  renderAssistView();
}

async function loadAccountSession(refreshRemote = false) {
  try {
    const sess = await invoke('account_get_session', { refresh: refreshRemote });
    state.account = sess || { loggedIn: false };
    renderAccountUI();
    if (state.account.loggedIn) {
      invoke('account_list_devices')
        .then((devs) => {
          if (Array.isArray(devs)) {
            state.accountDevices = devs;
            state.account.devicesCount = devs.length;
            renderAccountUI();
          }
        })
        .catch(() => {});
      loadAssistSelf(true);
    } else {
      state.accountDevices = [];
      state.assistSelf = null;
      updateSidebarAssistBadge(0);
    }
  } catch (err) {
    console.warn('loadAccountSession failed:', err);
  }
}

function updateSidebarAssistBadge(count) {
  const badge = $('sidebar-assist-badge');
  const n = Number(count) || 0;
  badge.textContent = String(n);
  badge.classList.toggle('hidden', n <= 0);
}

function renderAssistView() {
  const loggedIn = Boolean(state.account && state.account.loggedIn);
  $('assist-login-gate').hidden = loggedIn;
  $('assist-workspace').hidden = !loggedIn;
  if (!loggedIn) {
    updateSidebarAssistBadge(0);
    return;
  }

  const selfInfo = state.assistSelf;
  $('toggle-assist-enabled').checked = Boolean(selfInfo && selfInfo.assistEnabled);
  $('assist-partner-id').textContent = selfInfo && selfInfo.partnerId
    ? formatPartnerId(selfInfo.partnerId)
    : '--- --- ---';

  $('assist-code-label').textContent = selfInfo && selfInfo.isCustomCode
    ? '设备验证码（自定义）'
    : '设备验证码';

  const rawCode = (selfInfo && selfInfo.code) || '';
  if (!rawCode) {
    $('assist-code-value').textContent = '••••••';
  } else if (state.assistCodeVisible) {
    $('assist-code-value').textContent = rawCode;
  } else {
    $('assist-code-value').textContent = '•'.repeat(Math.max(6, rawCode.length));
  }

  $('assist-self-hint').textContent = selfInfo && selfInfo.assistEnabled
    ? '已开启远程协助：对方凭伙伴 ID 和验证码可临时连接本机（默认 2 小时自动失效，关闭开关将立即断开所有协助连接）。'
    : '当前未开启远程协助：开启后将同步启用本机远控权限，对方凭伙伴 ID 和验证码可临时协助本机。';

  // Render Recent Partners chips
  const recents = (state.config && Array.isArray(state.config.recentPartners))
    ? state.config.recentPartners
    : [];
  const recentBlock = $('assist-recent-block');
  const recentList = $('assist-recent-list');
  recentBlock.hidden = recents.length === 0;
  if (recents.length > 0) {
    const chips = recents.map((item) => {
      const chip = document.createElement('span');
      chip.className = 'recent-partner-chip';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'recent-chip-btn';
      btn.textContent = item.label && item.label !== item.partnerId
        ? `${item.partnerId} · ${item.label}`
        : item.partnerId;
      btn.title = `向 ${formatPartnerId(item.partnerId)} 发起远程协助`;
      btn.addEventListener('click', () => {
        $('input-assist-partner-id').value = formatPartnerId(item.partnerId);
        openAssistCodeDialog(item.partnerId);
      });

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'recent-chip-del';
      del.textContent = '×';
      del.title = '移除记录';
      del.setAttribute('aria-label', `移除 ${item.partnerId}`);
      del.addEventListener('click', async (e) => {
        e.stopPropagation();
        try {
          state.config = await invoke('assist_remove_recent', { partnerId: item.partnerId });
          renderAssistView();
        } catch (err) {
          showToast(`移除记录失败: ${err}`);
        }
      });

      chip.append(btn, del);
      return chip;
    });
    recentList.replaceChildren(...chips);
  } else {
    recentList.replaceChildren();
  }

  // Render Active Temporary Grants
  const grants = (selfInfo && Array.isArray(selfInfo.activeGrants)) ? selfInfo.activeGrants : [];
  updateSidebarAssistBadge(grants.length);
  const grantsCard = $('assist-grants-card');
  const grantsList = $('assist-grants-list');
  grantsCard.hidden = grants.length === 0;
  $('assist-grants-count').textContent = `${grants.length} 个活跃`;

  if (grants.length > 0) {
    const rows = grants.map((g) => {
      const row = document.createElement('div');
      row.className = 'assist-grant-row';

      const info = document.createElement('div');
      info.className = 'assist-grant-info';

      const title = document.createElement('div');
      title.className = 'assist-grant-title';
      const dir = document.createElement('span');
      dir.className = `assist-grant-dir${g.direction === 'incoming' ? ' incoming' : ''}`;
      dir.textContent = g.direction === 'incoming' ? '对方协助本机' : '正在协助对方';
      const peerText = document.createElement('span');
      peerText.textContent = g.peerName || '远端设备';
      title.append(dir, peerText);

      const meta = document.createElement('div');
      meta.className = 'assist-grant-meta';
      const parts = [];
      if (g.peerUsername) parts.push(`@${g.peerUsername}`);
      if (g.peerPartnerId) parts.push(`ID ${formatPartnerId(g.peerPartnerId)}`);
      const rem = formatRemainingTime(g.expiresAt);
      if (rem) parts.push(rem);
      meta.textContent = parts.join(' · ');

      info.append(title, meta);

      const revokeBtn = document.createElement('button');
      revokeBtn.type = 'button';
      revokeBtn.className = 'btn btn-danger-subtle btn-sm';
      revokeBtn.textContent = '断开协助';
      revokeBtn.addEventListener('click', async () => {
        revokeBtn.disabled = true;
        try {
          await invoke('assist_revoke_grant', { grantId: g.id });
          showToast('已断开协助连接并恢复账号隔离');
          await loadAssistSelf();
          await refresh(true);
        } catch (err) {
          showToast(`断开失败: ${stripErrorPrefix(err)}`);
          revokeBtn.disabled = false;
        }
      });

      row.append(info, revokeBtn);
      return row;
    });
    grantsList.replaceChildren(...rows);
  } else {
    grantsList.replaceChildren();
  }
}

async function loadAssistSelf(silent = false) {
  if (!state.account || !state.account.loggedIn) return;
  try {
    state.assistSelf = await invoke('assist_get_self');
    renderAssistView();
  } catch (err) {
    if (!silent) {
      $('assist-self-hint').textContent = stripErrorPrefix(err);
    }
  }
}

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
  $('account-auth-submit-btn').textContent = isReg ? '注册并自动入网' : '登录并自动入网';
  $('auth-error-msg').hidden = true;
}

async function probeServerInviteRequirement(serverUrl) {
  if (!serverUrl || !serverUrl.startsWith('http')) return;
  try {
    const health = await invoke('account_server_health', { serverUrl });
    if (health && health.requireInviteCode) {
      $('auth-invite-label').textContent = '邀请码（必填）';
    } else {
      $('auth-invite-label').textContent = '邀请码（可选）';
    }
  } catch {
    // Ignore probe errors until user submits.
  }
}

function openAuthDialog(mode = 'login') {
  setAuthModalMode(mode);
  const serverInput = $('auth-server-input');
  if (!serverInput.value) {
    serverInput.value =
      (state.account && state.account.serverUrl) ||
      (state.config && state.config.loginServer) ||
      $('input-login-server').value ||
      '';
  }
  $('auth-error-msg').hidden = true;
  const dlg = $('account-auth-dialog');
  if (!dlg.open) dlg.showModal();
  probeServerInviteRequirement(serverInput.value.trim());
}

function openAssistCodeDialog(rawPartnerId) {
  const digits = String(rawPartnerId || '').replace(/\D/g, '');
  if (digits.length !== 9) {
    showToast('请输入完整的 9 位伙伴 ID');
    $('input-assist-partner-id').focus();
    return;
  }
  state.assistTargetPartnerId = digits;
  $('assist-code-dialog-sub').textContent = `正在对 ${formatPartnerId(digits)} 发起远程协助`;
  const input = $('input-assist-verify-code');
  input.value = '';
  input.type = 'password';
  input.classList.remove('is-error');
  $('assist-code-error').hidden = true;
  const dlg = $('assist-code-dialog');
  if (!dlg.open) dlg.showModal();
  input.focus();
}

function openCustomCodeDialog() {
  const input = $('input-assist-custom-code');
  input.value = state.assistSelf && state.assistSelf.isCustomCode ? (state.assistSelf.code || '') : '';
  $('assist-custom-error').hidden = true;
  const dlg = $('assist-custom-code-dialog');
  if (!dlg.open) dlg.showModal();
  input.focus();
}

function openRenameDeviceDialog(device) {
  const owned = findOwnedAccountDevice(device);
  if (!owned) {
    showToast('仅支持重命名当前账号下的设备');
    return;
  }
  const input = $('input-rename-device');
  input.value = owned.givenName || device.hostName || '';
  $('rename-device-error').hidden = true;
  const dlg = $('rename-device-dialog');
  dlg.dataset.nodeId = String(owned.id);
  if (!dlg.open) dlg.showModal();
  input.focus();
  input.select();
}

function setupEvents() {
  setupWindowControls();
  setupDialogLightDismissFallback();

  // Sidebar navigation
  $('nav-all-devices').addEventListener('click', () => {
    showView('all');
    renderAllGrid();
  });

  $('nav-assist').addEventListener('click', () => showView('assist'));
  $('nav-settings').addEventListener('click', () => showView('settings'));

  // Sidebar Account Pill + Settings Account buttons
  $('sidebar-account-btn').addEventListener('click', () => {
    if (state.account && state.account.loggedIn) {
      showView('settings');
    } else {
      openAuthDialog('login');
    }
  });
  $('btn-assist-go-login').addEventListener('click', () => openAuthDialog('login'));
  $('btn-settings-open-login').addEventListener('click', () => openAuthDialog('login'));
  $('btn-settings-open-register').addEventListener('click', () => openAuthDialog('register'));

  // Account Auth Modal events
  const authDialog = $('account-auth-dialog');
  $('account-auth-close-btn').addEventListener('click', () => authDialog.close());
  $('account-auth-cancel-btn').addEventListener('click', () => authDialog.close());
  $('auth-tab-login').addEventListener('click', () => setAuthModalMode('login'));
  $('auth-tab-register').addEventListener('click', () => {
    setAuthModalMode('register');
    probeServerInviteRequirement($('auth-server-input').value.trim());
  });
  $('auth-server-input').addEventListener('blur', () => {
    probeServerInviteRequirement($('auth-server-input').value.trim());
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
      errEl.textContent = '请完整填写服务器地址、用户名和密码';
      errEl.hidden = false;
      return;
    }

    submitBtn.disabled = true;
    submitBtn.textContent = state.authMode === 'register' ? '正在注册并入网...' : '正在登录并入网...';
    try {
      const res = state.authMode === 'register'
        ? await invoke('account_register', {
            serverUrl,
            username,
            password,
            displayName,
            inviteCode,
            autoEnroll: true,
          })
        : await invoke('account_login', {
            serverUrl,
            username,
            password,
            autoEnroll: true,
          });
      state.account = res.session;
      $('auth-password-input').value = '';
      authDialog.close();
      renderAccountUI();
      await refresh(true);
      await loadAccountSession(true);
      if (res.enrollError) {
        showToast(`账号已登录，但自动入网失败：${res.enrollError}`, 6000);
      } else {
        showToast(`欢迎回来，${res.session.displayName || res.session.username}！设备已自动入网`);
      }
    } catch (err) {
      errEl.textContent = stripErrorPrefix(err);
      errEl.hidden = false;
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = state.authMode === 'register' ? '注册并自动入网' : '登录并自动入网';
    }
  };
  $('account-auth-submit-btn').addEventListener('click', submitAccountAuth);
  $('auth-password-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitAccountAuth();
    }
  });

  $('btn-account-auto-enroll').addEventListener('click', async () => {
    const btn = $('btn-account-auto-enroll');
    btn.disabled = true;
    btn.textContent = '正在同步入网...';
    try {
      await invoke('account_auto_enroll', { hostname: $('input-hostname').value.trim() || null });
      showToast('本机已重新入网并同步至当前账号分组');
      await refresh(true);
      await loadAccountSession(true);
    } catch (err) {
      showToast(`自动入网失败: ${stripErrorPrefix(err)}`, 5000);
    } finally {
      btn.disabled = false;
      btn.textContent = '一键入网 / 同步本机';
    }
  });

  $('btn-account-logout').addEventListener('click', async () => {
    const ok = await confirmAction(
      '退出当前账号？',
      '退出后本机将清除登录凭据并注销当前分组网络。',
      '退出账号',
      '取消',
      true,
    );
    if (!ok) return;
    try {
      await invoke('account_logout', { disconnectNetwork: true });
      state.account = { loggedIn: false };
      state.accountDevices = [];
      state.assistSelf = null;
      renderAccountUI();
      await refresh(true);
      showToast('已退出账号');
    } catch (err) {
      showToast(`退出失败: ${err}`);
    }
  });

  // Device Rename & Delete actions in Device Detail Modal
  $('detail-rename-btn').addEventListener('click', () => {
    const dev = state.detailDevice;
    if (!dev) return;
    $('device-detail-dialog').close();
    openRenameDeviceDialog(dev);
  });

  $('detail-delete-btn').addEventListener('click', async () => {
    const dev = state.detailDevice;
    const owned = findOwnedAccountDevice(dev);
    if (!owned) return;
    $('device-detail-dialog').close();
    const ok = await confirmAction(
      `移除设备「${dev.hostName || owned.givenName}」？`,
      '移除后该设备将从当前账号的私密组网中解绑，并断开关联的远程协助通道。',
      '确认移除',
      '取消',
      true,
    );
    if (!ok) return;
    try {
      await invoke('account_delete_device', { nodeId: owned.id });
      showToast('已移除设备');
      await loadAccountSession(true);
      await refresh(true);
    } catch (err) {
      showToast(`移除设备失败: ${stripErrorPrefix(err)}`, 5000);
    }
  });

  const renameDlg = $('rename-device-dialog');
  $('rename-device-close-btn').addEventListener('click', () => renameDlg.close());
  $('rename-device-cancel-btn').addEventListener('click', () => renameDlg.close());
  $('rename-device-save-btn').addEventListener('click', async () => {
    const nodeId = Number(renameDlg.dataset.nodeId || 0);
    const name = $('input-rename-device').value.trim();
    const errEl = $('rename-device-error');
    if (!nodeId || !name) {
      errEl.textContent = '请输入有效的设备名称';
      errEl.hidden = false;
      return;
    }
    const saveBtn = $('rename-device-save-btn');
    saveBtn.disabled = true;
    errEl.hidden = true;
    try {
      await invoke('account_rename_device', { nodeId, name });
      renameDlg.close();
      showToast(`已将设备重命名为 ${name}`);
      await loadAccountSession(true);
      await refresh(true);
    } catch (err) {
      errEl.textContent = stripErrorPrefix(err);
      errEl.hidden = false;
    } finally {
      saveBtn.disabled = false;
    }
  });

  // UU-Style Remote Assistance View Controls
  $('toggle-assist-enabled').addEventListener('change', async (e) => {
    const wantEnable = e.target.checked;
    if (wantEnable) {
      e.target.checked = false;
      const ok = await confirmAction(
        '确认允许他人远程协助本机？',
        '开启后，其他账号用户输入本机 9 位伙伴 ID 与 6 位设备验证码即可临时连接本机桌面（默认 2 小时后自动断开，您可随时一键关闭）。开启协助将同步启用本机远控服务。',
        '确认开启协助',
        '暂不开启',
        false,
      );
      if (!ok) return;
    }
    try {
      state.assistSelf = await invoke('assist_update_config', {
        assistEnabled: wantEnable,
        refreshCode: false,
        customCode: null,
      });
      renderAssistView();
      await refresh(true);
      showToast(wantEnable ? '已开启「允许他人远程协助」' : '已关闭远程协助并断开所有临时协助连接');
    } catch (err) {
      showToast(`更新协助状态失败: ${stripErrorPrefix(err)}`, 5000);
      await loadAssistSelf(true);
    }
  });

  $('btn-assist-eye').addEventListener('click', () => {
    state.assistCodeVisible = !state.assistCodeVisible;
    renderAssistView();
  });

  $('btn-assist-refresh').addEventListener('click', async () => {
    try {
      state.assistSelf = await invoke('assist_update_config', {
        assistEnabled: null,
        refreshCode: true,
        customCode: null,
      });
      renderAssistView();
      showToast('已生成新的 6 位随机验证码');
    } catch (err) {
      showToast(`刷新验证码失败: ${stripErrorPrefix(err)}`);
    }
  });

  $('btn-assist-custom').addEventListener('click', () => openCustomCodeDialog());

  $('btn-assist-copy-share').addEventListener('click', async () => {
    if (!state.assistSelf || !state.assistSelf.partnerId) {
      showToast('尚未获取到本机伙伴 ID，请先完成入网');
      return;
    }
    const shareText = `SyRemote 远程协助\n伙伴 ID：${formatPartnerId(state.assistSelf.partnerId)}\n设备验证码：${state.assistSelf.code || ''}`;
    try {
      await copyText(shareText);
      showToast('已复制伙伴 ID 和设备验证码，可直接发送给协助者');
    } catch {
      showToast('复制失败，请手动选中复制');
    }
  });

  // Partner ID input formatting & connect button
  const partnerInput = $('input-assist-partner-id');
  partnerInput.addEventListener('input', () => {
    const digits = partnerInput.value.replace(/\D/g, '').slice(0, 9);
    if (digits.length > 6) {
      partnerInput.value = `${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6)}`;
    } else if (digits.length > 3) {
      partnerInput.value = `${digits.slice(0, 3)} ${digits.slice(3)}`;
    } else {
      partnerInput.value = digits;
    }
  });
  partnerInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      openAssistCodeDialog(partnerInput.value);
    }
  });
  $('btn-assist-connect').addEventListener('click', () => openAssistCodeDialog(partnerInput.value));

  $('btn-assist-clear-recent').addEventListener('click', async () => {
    try {
      state.config = await invoke('assist_clear_recent');
      renderAssistView();
      showToast('已清空最近连接记录');
    } catch (err) {
      showToast(`清空失败: ${err}`);
    }
  });

  // Verification Code Modal ("输入设备验证码")
  const codeDlg = $('assist-code-dialog');
  $('assist-code-close-btn').addEventListener('click', () => codeDlg.close());
  $('assist-code-cancel-btn').addEventListener('click', () => codeDlg.close());
  $('btn-assist-verify-eye').addEventListener('click', () => {
    const inp = $('input-assist-verify-code');
    inp.type = inp.type === 'password' ? 'text' : 'password';
  });

  const submitAssistConnect = async () => {
    const codeInput = $('input-assist-verify-code');
    const errEl = $('assist-code-error');
    const submitBtn = $('assist-code-submit-btn');
    const code = codeInput.value.trim();
    if (!code) {
      codeInput.classList.add('is-error');
      errEl.textContent = '请输入设备验证码';
      errEl.hidden = false;
      codeInput.focus();
      return;
    }

    codeInput.classList.remove('is-error');
    errEl.hidden = true;
    submitBtn.disabled = true;
    submitBtn.textContent = '正在建立加密通道...';
    try {
      const res = await invoke('assist_connect', {
        partnerId: state.assistTargetPartnerId,
        code,
      });
      if (res && res.config) state.config = res.config;
      codeDlg.close();
      showToast(`已建立临时协助连接，正在打开 ${(res && res.target && (res.target.givenName || res.target.name)) || '远程桌面'}...`, 5000);
      await loadAssistSelf(true);
      await refresh(true);
    } catch (err) {
      codeInput.classList.add('is-error');
      errEl.textContent = stripErrorPrefix(err) || '验证码错误，请重新输入';
      errEl.hidden = false;
      codeInput.select();
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = '连接';
    }
  };
  $('assist-code-submit-btn').addEventListener('click', submitAssistConnect);
  $('input-assist-verify-code').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitAssistConnect();
    }
  });

  // Custom Fixed Code Modal
  const customDlg = $('assist-custom-code-dialog');
  $('assist-custom-close-btn').addEventListener('click', () => customDlg.close());
  $('assist-custom-cancel-btn').addEventListener('click', () => customDlg.close());
  $('btn-assist-restore-random').addEventListener('click', async () => {
    try {
      state.assistSelf = await invoke('assist_update_config', {
        assistEnabled: null,
        refreshCode: true,
        customCode: '',
      });
      customDlg.close();
      renderAssistView();
      showToast('已恢复为 6 位随机验证码');
    } catch (err) {
      $('assist-custom-error').textContent = stripErrorPrefix(err);
      $('assist-custom-error').hidden = false;
    }
  });
  $('assist-custom-save-btn').addEventListener('click', async () => {
    const val = $('input-assist-custom-code').value.trim();
    const errEl = $('assist-custom-error');
    if (val.length < 6 || val.length > 16 || /\s/.test(val)) {
      errEl.textContent = '自定义验证码需为 6-16 位非空白字符';
      errEl.hidden = false;
      return;
    }
    errEl.hidden = true;
    try {
      state.assistSelf = await invoke('assist_update_config', {
        assistEnabled: null,
        refreshCode: false,
        customCode: val,
      });
      customDlg.close();
      renderAssistView();
      showToast('已保存自定义设备验证码');
    } catch (err) {
      errEl.textContent = stripErrorPrefix(err);
      errEl.hidden = false;
    }
  });

  // Spotlight Hero Stage & Quick Action Dock
  const connectSelected = () => {
    const dev = getSelectedDevice();
    if (dev) connectToDevice(dev);
  };

  $('spotlight-stage').addEventListener('click', connectSelected);
  $('spotlight-stage').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      connectSelected();
    }
  });
  $('dock-connect-btn').addEventListener('click', connectSelected);
  $('dock-refresh-btn').addEventListener('click', () => {
    refresh(true);
    showToast('正在重新检测设备通道...');
  });
  $('spotlight-session-refresh-btn').addEventListener('click', () => {
    refresh(true);
    showToast('正在刷新远程连接状态...');
  });

  const openSelectedDetail = () => {
    const dev = getSelectedDevice();
    if (dev) openDeviceDetail(dev, (state.config && state.config.exitNode) || '');
  };
  $('dock-detail-btn').addEventListener('click', openSelectedDetail);
  $('spotlight-more-btn').addEventListener('click', openSelectedDetail);

  $('spotlight-host-cta').addEventListener('click', () => {
    const cur = Boolean(state.config && state.config.hostEnabled);
    requestToggleHost(!cur, $('toggle-host'));
  });

  // All-Devices filter
  $('scope-remote-btn').addEventListener('click', () => setScope('remote'));
  $('scope-all-btn').addEventListener('click', () => setScope('all'));
  $('device-search').addEventListener('input', renderAllGrid);

  // Topbar controls
  $('theme-toggle-btn').addEventListener('click', () => {
    applyTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark');
  });
  $('refresh-btn').addEventListener('click', () => refresh(true));

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r') {
      e.preventDefault();
      refresh(true);
    }
  });

  // Opt-in Host Toggles (always confirm when enabling)
  $('toggle-host').addEventListener('change', (e) => {
    requestToggleHost(e.target.checked, e.target);
  });
  $('toggle-host-settings').addEventListener('change', (e) => {
    requestToggleHost(e.target.checked, e.target);
  });

  $('btn-copy-url').addEventListener('click', async () => {
    const url = state.config && state.config.hostEnabled && state.selfUrls[0] ? state.selfUrls[0] : '';
    if (url) {
      await copyText(url);
      showToast('已复制本机远程控制链接（可粘贴到手机端）');
    } else {
      showToast('请先入网并确认开启「允许被控」');
    }
  });

  // Detail modal controls
  const detailDialog = $('device-detail-dialog');
  $('detail-close-btn').addEventListener('click', () => detailDialog.close());
  $('detail-connect-btn').addEventListener('click', async () => {
    const dev = state.detailDevice;
    detailDialog.close();
    if (dev) await connectToDevice(dev);
  });
  $('detail-exit-btn').addEventListener('click', async () => {
    const dev = state.detailDevice;
    if (!dev) return;
    const cur = (state.config && state.config.exitNode) || '';
    await toggleExitNodeForDevice(dev, isDeviceCurrentExit(dev, cur), $('detail-exit-btn'));
    detailDialog.close();
  });

  // Exit node & advertise controls
  $('exit-node-select').addEventListener('change', async (e) => {
    const target = e.target.value || '';
    try {
      await invoke('set_exit_node', { target, allowLan: true });
      showToast(target ? '已切换出口节点' : '已取消出口节点');
      await refresh();
    } catch (err) {
      showToast(`设置出口节点失败: ${err}`);
      await refresh();
    }
  });

  $('toggle-advertise-exit').addEventListener('change', async (e) => {
    const enabled = e.target.checked;
    try {
      await invoke('toggle_advertise_exit_node', { enabled });
      await refresh();
      showToast(enabled ? '已开启出口节点广播' : '已关闭出口节点广播');
    } catch (err) {
      showToast(`切换出口广播失败: ${err}`);
      e.target.checked = !enabled;
    }
  });

  $('btn-clear-exit').addEventListener('click', async () => {
    try {
      await invoke('set_exit_node', { target: '', allowLan: true });
      showToast('已取消出口节点');
      await refresh();
    } catch (err) {
      showToast(`取消出口节点失败: ${err}`);
    }
  });

  // Service & Enrollment
  $('btn-start-service').addEventListener('click', async () => {
    const btn = $('btn-start-service');
    btn.disabled = true;
    btn.textContent = '启动中...';
    try {
      const res = await invoke('start_service');
      showToast(res.success ? '网络守护进程已启动' : (res.hint || `启动失败: ${res.status || res.reason}`), 4500);
      setTimeout(() => refresh(true), 1500);
    } catch (err) {
      showToast(`启动服务错误: ${err}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '启动服务';
    }
  });

  $('btn-toggle-eye').addEventListener('click', () => {
    const input = $('input-auth-key');
    input.type = input.type === 'password' ? 'text' : 'password';
  });

  $('btn-smart-paste').addEventListener('click', async () => {
    try {
      const text = await readClipboardText();
      const ok = await applySmartParse(text);
      showToast(ok ? '已自动从剪贴板提取入网配置' : '剪贴板中未识别到有效 Key 或邀请链接');
    } catch {
      showToast('读取剪贴板失败');
    }
  });

  $('input-auth-key').addEventListener('paste', async (e) => {
    const text = (e.clipboardData && e.clipboardData.getData('text')) || '';
    const trimmed = text.trim();
    const looksLikeInvite =
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.includes('://') && /(?:^|[?&\s])(key|authkey|auth_key)=/i.test(trimmed));
    if (looksLikeInvite) {
      e.preventDefault();
      if (await applySmartParse(trimmed)) showToast('已自动解析一次性邀请链接');
    }
  });

  $('btn-enroll').addEventListener('click', async () => {
    const rawKeyInput = $('input-auth-key').value.trim();
    if (
      (rawKeyInput.startsWith('{') && rawKeyInput.endsWith('}')) ||
      (rawKeyInput.includes('://') && /(?:^|[?&\s])(key|authkey|auth_key)=/i.test(rawKeyInput))
    ) {
      await applySmartParse(rawKeyInput);
    }
    const loginServer = $('input-login-server').value.trim();
    const authKey = $('input-auth-key').value.trim();
    const hostname = $('input-hostname').value.trim();
    const feedback = $('enroll-feedback');
    const enrollBtn = $('btn-enroll');

    feedback.textContent = '正在加入网络...';
    enrollBtn.disabled = true;

    try {
      await invoke('enroll', { opts: { loginServer, authKey, hostname } });
      $('input-auth-key').value = '';
      feedback.textContent = '';
      showToast('入网成功！');
      await refresh(true);
      if (state.devices.some(isDeviceControllable)) {
        showView('spotlight');
        renderSpotlight();
      } else {
        showView('all');
      }

      if (!state.config || !state.config.hostEnabled) {
        const wantEnable = await confirmAction(
          '入网成功 — 是否允许本机被远程控制？',
          '出于安全考虑，SyRemote 默认仅作为主控端（不开放本机屏幕）。如果这台电脑需要被其他设备远程控制，请点击「开启被控」；否则保持关闭即可。',
          '开启允许被控',
          '保持关闭（仅主控）',
          false,
        );
        if (wantEnable) {
          await invoke('toggle_host', { enabled: true });
          await refresh(true);
          showToast('已开启本机远程被控');
        }
      }
    } catch (err) {
      feedback.textContent = `入网失败: ${err}`;
      showToast(`入网失败: ${err}`, 5000);
    } finally {
      enrollBtn.disabled = false;
    }
  });

  $('btn-disconnect').addEventListener('click', async () => {
    const ok = await confirmAction(
      '断开网络连接',
      '确定要暂停断开当前的组网连接吗？认证状态将保留，随时可重连。',
      '断开连接',
      '取消',
      true,
    );
    if (!ok) return;
    try {
      await invoke('disconnect');
      showToast('已断开网络连接');
      await refresh(true);
    } catch (err) {
      showToast(`断开连接失败: ${err}`);
    }
  });

  $('btn-logout').addEventListener('click', async () => {
    const ok = await confirmAction(
      '退出当前网络',
      '确定要注销当前网络凭据吗？退出后需要重新输入一次性预授权 Key 才能再次入网。',
      '确认退出',
      '取消',
      true,
    );
    if (!ok) return;
    try {
      await invoke('logout');
      showToast('已退出网络');
      await refresh(true);
    } catch (err) {
      showToast(`退出网络失败: ${err}`);
    }
  });

  $('btn-go-reenroll').addEventListener('click', () => showView('settings'));
  $('btn-banner-update').addEventListener('click', () => showView('settings'));
  $('btn-check-update').addEventListener('click', () => runUpdateCheck(false));

  $('btn-install-update').addEventListener('click', async () => {
    const btn = $('btn-install-update');
    btn.disabled = true;
    btn.textContent = '下载并校验中...';
    try {
      const res = await invoke('install_update');
      showToast(res.message || '更新已启动', 6000);
      if (!res.started || res.mode !== 'portable') {
        btn.disabled = false;
        btn.textContent = '下载并更新';
      }
    } catch (err) {
      showToast(`更新失败: ${err}`, 6000);
      btn.disabled = false;
      btn.textContent = '下载并更新';
    }
  });

  if (tauriEvent && typeof tauriEvent.listen === 'function') {
    tauriEvent.listen('syremote:trigger-refresh', () => refresh(true));
    tauriEvent.listen('syremote:trigger-update-check', () => {
      showView('settings');
      runUpdateCheck(false);
    });
    tauriEvent.listen('syremote:request-enable-host', () => {
      requestToggleHost(true, $('toggle-host'));
    });
    tauriEvent.listen('syremote:quota-expired', (ev) => {
      if (ev && ev.payload) renderQuota(ev.payload);
      showToast('中转流量已达 200 MB 上限，本机已自动注销，请重新申请 Key 入网', 6000);
      refresh(true);
    });
  }
}

function startPolling() {
  if (state.timer) clearInterval(state.timer);
  state.timer = setInterval(() => {
    if (!document.hidden) refresh(false);
  }, 5000);
}

async function init() {
  initTheme();
  applyProFeatureVisibility();
  setupEvents();
  await loadMeta();
  await refresh(true);
  await loadAccountSession(true);
  startPolling();
  if (!state.config || state.config.autoCheckUpdates !== false) {
    runUpdateCheck(true);
  }
}

window.addEventListener('DOMContentLoaded', init);
