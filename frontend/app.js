'use strict';

/**
 * SyRemote Tauri v2 Desktop Frontend
 * - Focused 2-tab workspace (Remote Devices + Settings); removes redundant Local tab.
 * - Defaults strictly to TailRemote-enabled remote hosts (`scope = 'remote'`),
 *   with an opt-in segmented toggle for all Tailscale peers (`scope = 'all'`).
 * - Architectural miniature workstation preview cards (zero untrusted DOM HTML).
 * - Persisted Obsidian Dark (default) / Porcelain Light themes + native <dialog> modals.
 */

const $ = (id) => document.getElementById(id);

const tauriCore = window.__TAURI__ && window.__TAURI__.core;
const tauriEvent = window.__TAURI__ && window.__TAURI__.event;
const tauriClipboard = window.__TAURI__ && window.__TAURI__.clipboardManager;
const tauriWindowApi = window.__TAURI__ && window.__TAURI__.window;

const THEME_STORAGE_KEY = 'syremote-theme';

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
  devices: [],
  scope: 'remote', // 'remote' (TailRemote-enabled only) | 'all' (all Tailscale peers)
  refreshing: false,
  timer: null,
  lastUpdateCheck: null,
  offlineGroupOpen: false,
  detailDevice: null,
};

function isDeviceControllable(device) {
  return Boolean(device && device.online && device.probe && device.probe.reachable && device.probe.url);
}

// --- Theme Management (Obsidian Dark Default + Persisted Toggle) ---
function applyTheme(theme) {
  const normalized = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = normalized;
  const btn = $('theme-toggle-btn');
  const label = $('theme-toggle-label');
  if (btn) {
    btn.setAttribute('aria-pressed', normalized === 'dark' ? 'true' : 'false');
    btn.title = normalized === 'dark' ? '当前深色模式，点击切换浅色' : '当前浅色模式，点击切换深色';
  }
  if (label) {
    label.textContent = normalized === 'dark' ? '深色' : '浅色';
  }
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, normalized);
  } catch {
    // ignore storage errors
  }
}

function initTheme() {
  let saved = 'dark';
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    if (stored === 'light' || stored === 'dark') {
      saved = stored;
    }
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
  const minBtn = $('win-min-btn');
  const maxBtn = $('win-max-btn');
  const closeBtn = $('win-close-btn');

  if (minBtn) {
    minBtn.addEventListener('click', async () => {
      const win = getCurrentTauriWindow();
      if (win && typeof win.minimize === 'function') await win.minimize();
    });
  }

  if (maxBtn) {
    maxBtn.addEventListener('click', async () => {
      const win = getCurrentTauriWindow();
      if (win && typeof win.toggleMaximize === 'function') await win.toggleMaximize();
    });
  }

  if (closeBtn) {
    closeBtn.addEventListener('click', async () => {
      const win = getCurrentTauriWindow();
      if (win && typeof win.close === 'function') await win.close();
    });
  }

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
function confirmAction(title, message, confirmLabel = '确定') {
  const dialog = $('confirm-dialog');
  $('confirm-title').textContent = title;
  $('confirm-message').textContent = message;
  $('confirm-ok-btn').textContent = confirmLabel;
  dialog.returnValue = '';

  return new Promise((resolve) => {
    const onClose = () => {
      const accepted = dialog.returnValue === 'confirm';
      dialog.returnValue = '';
      resolve(accepted);
    };
    dialog.addEventListener('close', onClose, { once: true });
    dialog.showModal();
  });
}

// --- Toast Notification (popover="manual" + ARIA live fallback) ---
let toastTimer = null;
function showToast(message, duration = 3400) {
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

// --- Navigation Tabs (2 Focused Destinations) ---
const PAGE_TITLES = {
  'tab-devices': '远程设备',
  'tab-settings': '网络与设置',
};

function switchTab(targetId) {
  document.querySelectorAll('.nav-tab').forEach((b) => {
    const isTarget = b.getAttribute('data-tab') === targetId;
    b.classList.toggle('active', isTarget);
    if (isTarget) {
      b.setAttribute('aria-current', 'page');
    } else {
      b.removeAttribute('aria-current');
    }
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    const isTarget = p.id === targetId;
    p.classList.toggle('active', isTarget);
    p.hidden = !isTarget;
  });
  const pageTitle = $('page-title');
  if (pageTitle && PAGE_TITLES[targetId]) {
    pageTitle.textContent = PAGE_TITLES[targetId];
  }
}

function setScope(scope) {
  state.scope = scope === 'all' ? 'all' : 'remote';
  const remoteBtn = $('scope-remote-btn');
  const allBtn = $('scope-all-btn');
  if (remoteBtn && allBtn) {
    const isRemote = state.scope === 'remote';
    remoteBtn.classList.toggle('active', isRemote);
    remoteBtn.setAttribute('aria-selected', isRemote ? 'true' : 'false');
    allBtn.classList.toggle('active', !isRemote);
    allBtn.setAttribute('aria-selected', !isRemote ? 'true' : 'false');
  }
  renderDevices();
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// --- Architectural Miniature Desktop SVG Builders (Zero innerHTML) ---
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

function createDesktopPreviewSvg(osKind, controllable) {
  const svg = svgEl('svg', {
    class: 'screen-wallpaper-svg',
    viewBox: '0 0 320 150',
    preserveAspectRatio: 'xMidYMid slice',
    'aria-hidden': 'true',
  });

  // Subtle architectural radial highlight (no loud candy colors)
  const defs = svgEl('defs');
  const gradId = `desk-glow-${osKind}-${controllable ? 'on' : 'off'}`;
  const rad = svgEl('radialGradient', { id: gradId, cx: '72%', cy: '28%', r: '75%' });
  const stopColor = !controllable
    ? '#64748b'
    : osKind === 'macos'
      ? '#94a3b8'
      : osKind === 'linux'
        ? '#38bdf8'
        : '#3b82f6';
  rad.append(
    svgEl('stop', { offset: '0%', 'stop-color': stopColor, 'stop-opacity': controllable ? '0.22' : '0.08' }),
    svgEl('stop', { offset: '100%', 'stop-color': stopColor, 'stop-opacity': '0' }),
  );
  defs.appendChild(rad);
  svg.appendChild(defs);
  svg.appendChild(svgEl('rect', { x: 0, y: 0, width: 320, height: 150, fill: `url(#${gradId})` }));

  const winFill = controllable ? 'rgba(255,255,255,0.055)' : 'rgba(255,255,255,0.03)';
  const winStroke = controllable ? 'rgba(255,255,255,0.11)' : 'rgba(255,255,255,0.06)';
  const lineFill = controllable ? 'rgba(255,255,255,0.14)' : 'rgba(255,255,255,0.07)';
  const subLineFill = controllable ? 'rgba(255,255,255,0.07)' : 'rgba(255,255,255,0.04)';

  if (osKind === 'macos') {
    // Minimal macOS menu bar
    svg.appendChild(svgEl('rect', { x: 0, y: 0, width: 320, height: 11, fill: 'rgba(255,255,255,0.04)' }));
    // Floating frosted workstation window
    svg.appendChild(svgEl('rect', { x: 52, y: 34, width: 216, height: 86, rx: 7, fill: winFill, stroke: winStroke, 'stroke-width': 1 }));
    svg.appendChild(svgEl('circle', { cx: 63, cy: 44, r: 2.3, fill: 'rgba(255,255,255,0.28)' }));
    svg.appendChild(svgEl('circle', { cx: 71, cy: 44, r: 2.3, fill: 'rgba(255,255,255,0.20)' }));
    svg.appendChild(svgEl('circle', { cx: 79, cy: 44, r: 2.3, fill: 'rgba(255,255,255,0.15)' }));
    // Left sidebar + content skeleton inside miniature window
    svg.appendChild(svgEl('rect', { x: 60, y: 55, width: 42, height: 56, rx: 3, fill: subLineFill }));
    svg.appendChild(svgEl('rect', { x: 110, y: 57, width: 88, height: 6, rx: 3, fill: lineFill }));
    svg.appendChild(svgEl('rect', { x: 110, y: 69, width: 142, height: 4, rx: 2, fill: subLineFill }));
    svg.appendChild(svgEl('rect', { x: 110, y: 78, width: 118, height: 4, rx: 2, fill: subLineFill }));
    svg.appendChild(svgEl('rect', { x: 110, y: 92, width: 58, height: 18, rx: 4, fill: subLineFill }));
    svg.appendChild(svgEl('rect', { x: 174, y: 92, width: 58, height: 18, rx: 4, fill: subLineFill }));
    // Subtle centered Dock pill
    svg.appendChild(svgEl('rect', { x: 112, y: 132, width: 96, height: 10, rx: 5, fill: 'rgba(255,255,255,0.09)', stroke: 'rgba(255,255,255,0.12)', 'stroke-width': 0.8 }));
    for (let i = 0; i < 5; i += 1) {
      svg.appendChild(svgEl('rect', { x: 124 + i * 16, y: 134.5, width: 8, height: 5, rx: 1.5, fill: i === 2 && controllable ? '#3b82f6' : 'rgba(255,255,255,0.24)' }));
    }
  } else if (osKind === 'linux') {
    // Sleek dark terminal workstation preview
    svg.appendChild(svgEl('rect', { x: 46, y: 34, width: 228, height: 92, rx: 7, fill: winFill, stroke: winStroke, 'stroke-width': 1 }));
    svg.appendChild(svgEl('line', { x1: 46, y1: 49, x2: 274, y2: 49, stroke: winStroke, 'stroke-width': 1 }));
    svg.appendChild(svgEl('rect', { x: 58, y: 40, width: 42, height: 3.5, rx: 1.5, fill: lineFill }));
    // Prompt chevron + command lines
    svg.appendChild(svgEl('path', { d: 'M60 63 l5 4 -5 4', fill: 'none', stroke: controllable ? '#38bdf8' : '#94a3b8', 'stroke-width': 1.6, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
    svg.appendChild(svgEl('rect', { x: 72, y: 65, width: 86, height: 4.5, rx: 2, fill: lineFill }));
    svg.appendChild(svgEl('rect', { x: 60, y: 78, width: 156, height: 4, rx: 2, fill: subLineFill }));
    svg.appendChild(svgEl('rect', { x: 60, y: 88, width: 122, height: 4, rx: 2, fill: subLineFill }));
    svg.appendChild(svgEl('rect', { x: 60, y: 98, width: 94, height: 4, rx: 2, fill: subLineFill }));
    svg.appendChild(svgEl('rect', { x: 60, y: 110, width: 7, height: 9, rx: 1.5, fill: controllable ? '#3b82f6' : 'rgba(255,255,255,0.22)' }));
  } else {
    // Refined Windows 11 desktop preview: dual crisp panes + centered taskbar
    svg.appendChild(svgEl('rect', { x: 36, y: 36, width: 146, height: 86, rx: 6, fill: winFill, stroke: winStroke, 'stroke-width': 1 }));
    svg.appendChild(svgEl('rect', { x: 46, y: 46, width: 64, height: 5, rx: 2.5, fill: lineFill }));
    svg.appendChild(svgEl('rect', { x: 46, y: 58, width: 124, height: 4, rx: 2, fill: subLineFill }));
    svg.appendChild(svgEl('rect', { x: 46, y: 67, width: 100, height: 4, rx: 2, fill: subLineFill }));
    svg.appendChild(svgEl('rect', { x: 46, y: 80, width: 124, height: 32, rx: 4, fill: subLineFill }));

    svg.appendChild(svgEl('rect', { x: 190, y: 44, width: 94, height: 78, rx: 6, fill: winFill, stroke: winStroke, 'stroke-width': 1 }));
    svg.appendChild(svgEl('rect', { x: 200, y: 55, width: 48, height: 5, rx: 2.5, fill: lineFill }));
    svg.appendChild(svgEl('rect', { x: 200, y: 67, width: 72, height: 4, rx: 2, fill: subLineFill }));
    svg.appendChild(svgEl('rect', { x: 200, y: 76, width: 58, height: 4, rx: 2, fill: subLineFill }));
    svg.appendChild(svgEl('rect', { x: 200, y: 92, width: 42, height: 14, rx: 3.5, fill: controllable ? 'rgba(59,130,246,0.38)' : subLineFill }));

    // Bottom Windows 11 taskbar strip
    svg.appendChild(svgEl('rect', { x: 0, y: 134, width: 320, height: 16, fill: 'rgba(255,255,255,0.055)' }));
    svg.appendChild(svgEl('line', { x1: 0, y1: 134, x2: 320, y2: 134, stroke: 'rgba(255,255,255,0.08)', 'stroke-width': 0.8 }));
    for (let i = 0; i < 4; i += 1) {
      svg.appendChild(svgEl('rect', { x: 134 + i * 14, y: 138.5, width: 8, height: 7, rx: 1.6, fill: i === 0 && controllable ? '#3b82f6' : 'rgba(255,255,255,0.22)' }));
    }
  }

  return svg;
}

function createPlayIcon(size = 13) {
  const svg = svgEl('svg', {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'currentColor',
    'aria-hidden': 'true',
  });
  svg.appendChild(svgEl('polygon', { points: '6 4 20 12 6 20 6 4' }));
  return svg;
}

function createMoreIcon() {
  const svg = svgEl('svg', {
    width: 14,
    height: 14,
    viewBox: '0 0 24 24',
    fill: 'currentColor',
    'aria-hidden': 'true',
  });
  svg.append(
    svgEl('circle', { cx: 5, cy: 12, r: 1.9 }),
    svgEl('circle', { cx: 12, cy: 12, r: 1.9 }),
    svgEl('circle', { cx: 19, cy: 12, r: 1.9 }),
  );
  return svg;
}

// --- Shared Device Actions ---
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
    showToast(device && device.online ? '该设备未开启 TailRemote 被控或受 ACL 限制' : '设备当前离线');
    return;
  }
  try {
    await invoke('open_device', {
      rawUrl: device.probe.url,
      title: device.hostName || device.dnsName,
    });
    showToast(`正在连接到 ${device.hostName || device.dnsName}...`);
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
      showToast(`已将 ${device.hostName || device.dnsName} 设为出口节点`);
    }
    await refresh();
  } catch (err) {
    showToast(`设置出口节点失败: ${err}`);
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

// --- Device Detail Native <dialog> ---
function openDeviceDetail(device, currentExitNode) {
  state.detailDevice = device;
  const dialog = $('device-detail-dialog');
  const reachable = isDeviceControllable(device);
  const isSelf = Boolean(state.status && state.status.selfNode && state.status.selfNode.id === device.id);
  const isCurrentExit = isDeviceCurrentExit(device, currentExitNode);

  $('detail-title').textContent = device.hostName || device.dnsName || '未知节点';
  $('detail-os-badge').textContent = formatOsLabel(device.os);

  const statusBadge = $('detail-status-badge');
  statusBadge.textContent = device.online ? '在线' : '离线';
  statusBadge.className = `status-tag${device.online ? ' online' : ''}`;

  const connBadge = $('detail-conn-badge');
  if (device.online) {
    connBadge.classList.remove('hidden');
    connBadge.className = `status-tag ${device.isDirect ? 'direct' : 'relay'}`;
    connBadge.textContent = device.isDirect
      ? 'P2P 直连 · 免流量'
      : (device.relay ? `DERP (${device.relay}) · 计中转` : '中继 · 计中转');
  } else {
    connBadge.classList.add('hidden');
  }

  $('detail-ip').textContent = device.ipv4 || '-';
  $('detail-dns').textContent = device.dnsName || '-';
  $('detail-dns').title = device.dnsName || '';

  const remoteEl = $('detail-remote');
  remoteEl.textContent = reachable
    ? 'TailRemote 已就绪 (可远控)'
    : (device.online ? '仅组网节点（未开启 TailRemote）' : '设备离线');
  remoteEl.style.color = reachable ? 'var(--success-text)' : 'var(--text-muted)';

  const tagsEl = $('detail-tags');
  const tagNodes = [];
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
    none.textContent = '无标签';
    tagsEl.replaceChildren(none);
  }

  $('detail-connect-btn').classList.toggle('hidden', !reachable);

  const exitBtn = $('detail-exit-btn');
  const showExit = Boolean(device.exitNodeOption && device.online && !isSelf);
  exitBtn.classList.toggle('hidden', !showExit);
  if (showExit) {
    exitBtn.textContent = isCurrentExit ? '取消使用此出口节点' : '设为出口节点';
  }

  if (!dialog.open) dialog.showModal();
}

// --- Flagship Remote Desktop Card ---
function createDeviceCard(device, currentExitNode) {
  const reachable = isDeviceControllable(device);
  const isCurrentExit = isDeviceCurrentExit(device, currentExitNode);
  const osKind = detectOsKind(device.os);
  const displayName = device.hostName || device.dnsName || '未知节点';

  const card = document.createElement('article');
  card.className = `device-card${device.online ? '' : ' is-offline'}${reachable ? ' is-controllable' : ''}`;

  if (reachable) {
    card.addEventListener('dblclick', (e) => {
      if (e.target.closest('button')) return;
      connectToDevice(device);
    });
  }

  // Dark Cinema-Bezel Monitor Preview Stage
  const stageWrap = document.createElement('div');
  stageWrap.className = 'screen-stage-wrap';

  const stage = document.createElement('div');
  stage.className = `screen-stage os-${osKind}`;
  stage.appendChild(createDesktopPreviewSvg(osKind, reachable));

  const topRow = document.createElement('div');
  topRow.className = 'screen-top-row';

  const statusPill = document.createElement('span');
  statusPill.className = 'glass-pill';
  const dot = document.createElement('span');
  dot.className = `glass-pill-dot ${device.online ? 'online' : 'offline'}`;
  const statusText = document.createElement('span');
  statusText.textContent = device.online ? (reachable ? '可远控' : '在线') : '离线';
  statusPill.append(dot, statusText);
  topRow.appendChild(statusPill);

  const rightPills = document.createElement('div');
  rightPills.className = 'screen-pills-right';

  if (isCurrentExit) {
    const exitPill = document.createElement('span');
    exitPill.className = 'glass-pill route-exit';
    exitPill.textContent = '当前出口';
    rightPills.appendChild(exitPill);
  }

  if (device.online) {
    const connPill = document.createElement('span');
    connPill.className = `glass-pill ${device.isDirect ? 'route-direct' : 'route-relay'}`;
    connPill.textContent = device.isDirect
      ? 'P2P 直连'
      : (device.relay ? `DERP · ${device.relay}` : 'DERP 中转');
    connPill.title = device.isDirect ? 'P2P 直连免流量' : '经 DERP 中转，计入 200 MB 额度';
    rightPills.appendChild(connPill);
  }
  topRow.appendChild(rightPills);

  // Hover / Focus Curtain
  const curtain = document.createElement('div');
  curtain.className = 'screen-hover-curtain';

  if (reachable) {
    const connectBtn = document.createElement('button');
    connectBtn.type = 'button';
    connectBtn.className = 'btn-curtain-connect';
    const label = document.createElement('span');
    label.textContent = '连接桌面';
    connectBtn.append(createPlayIcon(11), label);
    connectBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      connectToDevice(device);
    });

    const hint = document.createElement('span');
    hint.className = 'curtain-hint';
    hint.textContent = '双击卡片快速直连';
    curtain.append(connectBtn, hint);
  } else {
    const pill = document.createElement('span');
    pill.className = 'curtain-readonly-pill';
    pill.textContent = device.online ? '未开启 TailRemote 被控' : '设备离线';
    curtain.appendChild(pill);
  }

  stage.append(topRow, curtain);
  stageWrap.appendChild(stage);
  card.appendChild(stageWrap);

  // Crisp Card Footer
  const footer = document.createElement('div');
  footer.className = 'device-card-footer';

  const metaCol = document.createElement('div');
  metaCol.className = 'device-meta-col';

  const titleRow = document.createElement('div');
  titleRow.className = 'device-title-row';
  const nameEl = document.createElement('div');
  nameEl.className = 'device-name';
  nameEl.title = displayName;
  nameEl.textContent = displayName;
  titleRow.appendChild(nameEl);

  const submeta = document.createElement('div');
  submeta.className = 'device-submeta';
  const metaParts = [];
  if (device.ipv4) metaParts.push(device.ipv4);
  metaParts.push(formatOsLabel(device.os));
  submeta.textContent = metaParts.join(' · ');
  submeta.title = [device.ipv4, device.dnsName, ...(device.tags || [])].filter(Boolean).join(' | ');

  metaCol.append(titleRow, submeta);

  const actions = document.createElement('div');
  actions.className = 'device-actions';

  if (reachable) {
    const connectBtn = document.createElement('button');
    connectBtn.type = 'button';
    connectBtn.className = 'card-connect-btn';
    connectBtn.title = `远控 ${displayName}`;
    connectBtn.textContent = '连接';
    connectBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      connectToDevice(device);
    });
    actions.appendChild(connectBtn);
  }

  const moreBtn = document.createElement('button');
  moreBtn.type = 'button';
  moreBtn.className = 'card-more-btn';
  moreBtn.title = '设备详情与出口设置';
  moreBtn.setAttribute('aria-label', `${displayName} 详情与更多操作`);
  moreBtn.appendChild(createMoreIcon());
  moreBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openDeviceDetail(device, currentExitNode);
  });
  actions.appendChild(moreBtn);

  footer.append(metaCol, actions);
  card.appendChild(footer);
  return card;
}

function renderDevices() {
  const container = $('devices-container');
  const query = ($('device-search').value || '').trim().toLowerCase();
  const currentExitNode = (state.config && state.config.exitNode) || '';

  const controllableDevices = state.devices.filter(isDeviceControllable);
  const allCount = state.devices.length;
  const remoteCount = controllableDevices.length;

  $('scope-remote-count').textContent = String(remoteCount);
  $('scope-all-count').textContent = String(allCount);

  const navBadge = $('remote-count-badge');
  if (navBadge) {
    navBadge.textContent = String(remoteCount);
    navBadge.classList.toggle('is-zero', remoteCount === 0);
  }

  const baseList = state.scope === 'remote' ? controllableDevices : state.devices;
  const filtered = baseList.filter((d) => {
    if (!query) return true;
    const tagStr = Array.isArray(d.tags) ? d.tags.join(' ').toLowerCase() : '';
    return (
      (d.hostName || '').toLowerCase().includes(query) ||
      (d.dnsName || '').toLowerCase().includes(query) ||
      (d.ipv4 || '').includes(query) ||
      (d.os || '').toLowerCase().includes(query) ||
      tagStr.includes(query)
    );
  });

  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';

    const iconWrap = document.createElement('div');
    iconWrap.className = 'empty-state-icon';
    const icon = svgEl('svg', {
      width: 22,
      height: 22,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 1.8,
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    });
    icon.append(
      svgEl('rect', { x: 2.5, y: 3.5, width: 19, height: 13.5, rx: 2.5 }),
      svgEl('path', { d: 'M8 20.5h8' }),
      svgEl('path', { d: 'M12 17v3.5' }),
    );
    iconWrap.appendChild(icon);

    const heading = document.createElement('h3');
    const desc = document.createElement('p');
    const actionsWrap = document.createElement('div');
    actionsWrap.className = 'empty-state-actions';

    if (!state.devices.length) {
      heading.textContent = '暂无同网络设备';
      desc.textContent = '在目标电脑运行 SyRemote 或 TailRemote 并加入同一 Headscale 网络后，设备将自动出现在这里。';
      const goNetBtn = document.createElement('button');
      goNetBtn.type = 'button';
      goNetBtn.className = 'btn btn-primary btn-sm';
      goNetBtn.textContent = '前往入网设置';
      goNetBtn.addEventListener('click', () => switchTab('tab-settings'));
      actionsWrap.appendChild(goNetBtn);
    } else if (state.scope === 'remote' && !query) {
      heading.textContent = '暂无已开启 TailRemote 的在线设备';
      desc.textContent = `当前组网内有 ${allCount} 个 Tailscale 节点，但尚未探测到运行中的 TailRemote 被控端。`;
      const showAllBtn = document.createElement('button');
      showAllBtn.type = 'button';
      showAllBtn.className = 'btn btn-secondary btn-sm';
      showAllBtn.textContent = `查看全部组网节点 (${allCount})`;
      showAllBtn.addEventListener('click', () => setScope('all'));
      actionsWrap.appendChild(showAllBtn);
    } else {
      heading.textContent = '没有匹配的设备';
      desc.textContent = '请尝试更换搜索关键词，或切换至「全部组网」查看。';
    }

    empty.append(iconWrap, heading, desc);
    if (actionsWrap.childElementCount > 0) empty.appendChild(actionsWrap);
    container.replaceChildren(empty);
    return;
  }

  // Sort reachable TailRemote hosts first, then online peers, then offline
  const primaryList = filtered
    .filter((d) => d.online)
    .sort((a, b) => Number(isDeviceControllable(b)) - Number(isDeviceControllable(a)));
  const offlineList = filtered.filter((d) => !d.online);

  const nodes = [];

  if (primaryList.length > 0) {
    const grid = document.createElement('div');
    grid.className = 'devices-grid';
    grid.append(...primaryList.map((d) => createDeviceCard(d, currentExitNode)));
    nodes.push(grid);
  }

  if (offlineList.length > 0) {
    const details = document.createElement('details');
    details.className = 'secondary-group';
    details.open = Boolean(state.offlineGroupOpen || query || primaryList.length === 0);
    details.addEventListener('toggle', () => {
      if (!query && primaryList.length > 0) state.offlineGroupOpen = details.open;
    });

    const summary = document.createElement('summary');
    summary.textContent = `离线节点 (${offlineList.length})`;

    const wrap = document.createElement('div');
    wrap.className = 'secondary-grid-wrap';
    const offlineGrid = document.createElement('div');
    offlineGrid.className = 'devices-grid';
    offlineGrid.append(...offlineList.map((d) => createDeviceCard(d, currentExitNode)));
    wrap.appendChild(offlineGrid);

    details.append(summary, wrap);
    nodes.push(details);
  }

  container.replaceChildren(...nodes);
}

function renderExitNodeSelect(devices, currentExitNode) {
  const select = $('exit-node-select');
  const clearBtn = $('btn-clear-exit');
  if (!select) return;

  const selfId = state.status && state.status.selfNode ? state.status.selfNode.id : '';
  const options = [new Option('不使用出口节点（本地直连上网）', '')];
  const exitCandidates = (devices || []).filter((d) => d.exitNodeOption && d.id !== selfId);

  let matchedCurrent = false;
  for (const d of exitCandidates) {
    const val = d.dnsName || d.ipv4 || '';
    if (!val) continue;
    const statusSuffix = d.online ? '' : '（离线）';
    const label = `${d.hostName || val} · ${d.ipv4 || ''}${statusSuffix}`;
    const opt = new Option(label, val);
    if (isDeviceCurrentExit(d, currentExitNode)) {
      opt.selected = true;
      matchedCurrent = true;
    }
    options.push(opt);
  }

  if (currentExitNode && !matchedCurrent) {
    const fallbackOpt = new Option(`当前出口：${currentExitNode}`, currentExitNode, true, true);
    options.push(fallbackOpt);
  }

  select.replaceChildren(...options);
  if (!currentExitNode) select.value = '';
  if (clearBtn) clearBtn.classList.toggle('hidden', !currentExitNode);
}

function renderQuota(quota) {
  if (!quota || typeof quota !== 'object') return;
  const usedStr = formatBytes(quota.relayBytesUsed);
  const limitStr = formatBytes(quota.limitBytes);
  const remStr = formatBytes(quota.remainingBytes);
  const directStr = formatBytes(quota.directBytesUsed);
  const pct = Math.min(100, Math.max(0, Number(quota.percent) || 0));
  const severity = quota.expired || pct >= 90 ? ' danger' : pct >= 75 ? ' warn' : '';

  const pill = $('header-quota-pill');
  if (pill) {
    pill.textContent = quota.expired ? `中转耗尽 (${limitStr})` : `中转 ${usedStr} / ${limitStr}`;
    pill.className = `strip-quota-text mono${severity}`;
  }

  const sideFill = $('sidebar-quota-fill');
  if (sideFill) {
    sideFill.style.width = `${pct}%`;
    sideFill.className = `strip-quota-fill${severity}`;
  }

  const alertEl = $('quota-expired-alert');
  if (alertEl) {
    alertEl.classList.toggle('hidden', !quota.expired);
    if (quota.expired) {
      $('quota-expired-msg').textContent = `中转流量已达 ${limitStr} 上限，本机已自动注销退出网络。请重新申请一次性 Key 入网（直连免计）。`;
    }
  }

  $('quota-used-label').textContent = `${usedStr} / ${limitStr}`;
  $('quota-percent-label').textContent = `${pct}%`;
  $('quota-remaining-label').textContent = quota.expired ? '0 B（已失效）' : remStr;
  $('quota-direct-label').textContent = `${directStr} (免费 ∞)`;
  $('quota-progress-track').setAttribute('aria-valuenow', String(Math.round(pct)));

  const fill = $('quota-bar-fill');
  fill.style.width = `${pct}%`;
  fill.className = `quota-fill${severity}`;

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

function syncLocalStrip({ online, hostname, ipv4, dnsName, hostEnabled, hostHealthy }) {
  $('hero-hostname').textContent = online ? (hostname || '本机设备') : '未入网';
  $('hero-ipv4').textContent = online ? (ipv4 || '-') : '-';

  const dnsEl = $('hero-dns');
  const dnsText = online ? (dnsName || '已入网') : '请先在「设置」加入网络';
  dnsEl.textContent = dnsText;
  dnsEl.title = dnsText;

  const dot = $('hero-host-dot');
  const label = $('hero-host-label');
  if (!online) {
    dot.className = 'host-state-dot';
    label.textContent = '允许被控';
  } else if (hostEnabled && hostHealthy) {
    dot.className = 'host-state-dot on';
    label.textContent = '被控就绪';
  } else if (hostEnabled && !hostHealthy) {
    dot.className = 'host-state-dot starting';
    label.textContent = '被控启动中';
  } else {
    dot.className = 'host-state-dot';
    label.textContent = '仅主控';
  }
}

async function loadMeta() {
  try {
    const meta = await invoke('get_app_meta');
    state.meta = meta;
    $('header-version-chip').textContent = `v${meta.version}`;
    $('app-version-val').textContent = `v${meta.version}`;
    $('app-data-dir').textContent = meta.dataDir || '-';
    $('app-data-dir').title = meta.dataDir || '';
    if (meta.platform === 'macos') {
      $('app-mode-badge').textContent = 'macOS Apple Silicon';
    } else {
      $('app-mode-badge').textContent = meta.isPortable ? '便携单文件版' : '标准安装版';
    }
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

    if (devRes.quota) renderQuota(devRes.quota);
    $('toggle-host').checked = Boolean(cfg.hostEnabled);

    if (!devRes.ok) {
      $('header-dot').className = 'status-dot dot-yellow';
      $('header-status-text').textContent = devRes.quota && devRes.quota.expired
        ? '中转额度已耗尽'
        : '未加入网络';

      if (devRes.daemonHint) {
        $('service-alert').classList.remove('hidden');
        $('service-alert-msg').textContent = devRes.daemonHint;
      } else if (devRes.serviceStatus === 'STOPPED' || devRes.serviceStatus === 'NOT_INSTALLED') {
        $('service-alert').classList.remove('hidden');
        $('service-alert-msg').textContent = '内置网络守护进程尚未启动，可在「设置」加入网络或点击启动。';
      } else {
        $('service-alert').classList.add('hidden');
      }

      syncLocalStrip({
        online: false,
        hostname: '',
        ipv4: '',
        dnsName: '',
        hostEnabled: Boolean(cfg.hostEnabled),
        hostHealthy: false,
      });
      $('my-remote-url').value = '';
      $('my-backend-badge').textContent = '未连接';
      $('my-backend-badge').className = 'pill-badge';
      state.devices = [];
      renderExitNodeSelect([], cfg.exitNode || '');
      renderDevices();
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

    if (backendState === 'Running') {
      $('header-dot').className = 'status-dot dot-green';
      $('header-status-text').textContent = self ? `已入网 · ${self.hostName}` : '已连接网络';
    } else {
      $('header-dot').className = 'status-dot dot-yellow';
      $('header-status-text').textContent = `状态：${backendState}`;
    }

    const selfIp = self ? (self.ipv4 || (self.ips && self.ips[0]) || '-') : '-';
    if (self) {
      $('my-hostname').textContent = self.hostName || '-';
      $('my-ipv4').textContent = selfIp;
      $('my-dns').textContent = self.dnsName || '-';
      $('my-dns').title = self.dnsName || '';
      $('my-login-server').textContent = cfg.loginServer || 'Tailscale 官方控制面';
      $('my-login-server').title = cfg.loginServer || '';
      $('my-remote-url').value = cfg.hostEnabled && devRes.selfUrls && devRes.selfUrls[0]
        ? devRes.selfUrls[0]
        : '';
      $('my-backend-badge').textContent = backendState === 'Running' ? '已连接' : backendState;
      $('my-backend-badge').className = `pill-badge ${backendState === 'Running' ? 'badge-success' : ''}`;

      const tagsWrap = $('my-acl-tags');
      if (Array.isArray(self.tags) && self.tags.length > 0) {
        tagsWrap.replaceChildren(
          ...self.tags.map((t) => {
            const el = document.createElement('span');
            el.className = 'acl-chip';
            el.textContent = t;
            return el;
          }),
        );
      } else {
        const emptyTag = document.createElement('span');
        emptyTag.className = 'muted';
        emptyTag.textContent = '无标签';
        tagsWrap.replaceChildren(emptyTag);
      }
    }

    syncLocalStrip({
      online: backendState === 'Running',
      hostname: self ? self.hostName : '',
      ipv4: selfIp,
      dnsName: self ? self.dnsName : '',
      hostEnabled: Boolean(cfg.hostEnabled),
      hostHealthy: Boolean(devRes.hostHealthy),
    });

    $('toggle-advertise-exit').checked = Boolean(cfg.advertiseExitNode);
    renderExitNodeSelect(state.devices, cfg.exitNode || '');

    if (cfg.loginServer && !$('input-login-server').value) {
      $('input-login-server').value = cfg.loginServer;
    }
    if (cfg.hostname && !$('input-hostname').value) {
      $('input-hostname').value = cfg.hostname;
    }

    renderDevices();
  } catch (err) {
    console.error('Refresh error:', err);
    $('header-dot').className = 'status-dot dot-red';
    $('header-status-text').textContent = '状态读取异常';
  } finally {
    state.refreshing = false;
    if (refreshIcon) refreshIcon.classList.remove('spinning');
  }
}

async function handleToggleHost(enabled) {
  showToast(enabled ? '正在开启本机远程被控...' : '正在关闭本机远程被控...');
  try {
    await invoke('toggle_host', { enabled });
    await refresh();
    showToast(enabled ? '本机已允许被远程控制' : '已切换为仅主控模式');
  } catch (err) {
    showToast(`切换远程服务失败: ${err}`);
    await refresh();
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
      if (navDot) navDot.classList.remove('hidden');
      if (!silent) showToast(`发现新版本 v${res.latestVersion}`);
    } else {
      statusEl.textContent = `已是最新版本 (v${res.currentVersion})`;
      installBtn.classList.add('hidden');
      $('update-banner').classList.add('hidden');
      if (navDot) navDot.classList.add('hidden');
      if (!silent) showToast(`当前已是最新版本 v${res.currentVersion}`);
    }
  } catch (err) {
    statusEl.textContent = `检查失败: ${err}`;
    if (!silent) showToast(`检查更新失败: ${err}`, 5000);
  } finally {
    btn.disabled = false;
  }
}

async function copyLocalIp() {
  const ip = $('my-ipv4').textContent;
  if (ip && ip !== '-') {
    await copyText(ip);
    showToast('已复制本机 IPv4');
  } else {
    showToast('当前尚未分配虚拟 IP');
  }
}

async function copyLocalRemoteUrl() {
  const url = $('my-remote-url').value;
  if (url) {
    await copyText(url);
    showToast('已复制本机远程控制链接');
  } else {
    showToast('请先入网并开启允许被控');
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
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = outside(e, dialog);
    });
    dialog.addEventListener('pointerup', (e) => {
      if (pressedOutside && outside(e, dialog)) dialog.close();
    });
  });
}

function setupDetailDialogEvents() {
  const dialog = $('device-detail-dialog');
  $('detail-close-btn').addEventListener('click', () => dialog.close());
  setupDialogLightDismissFallback();

  $('detail-copy-ip').addEventListener('click', async () => {
    const ip = $('detail-ip').textContent;
    if (ip && ip !== '-') {
      await copyText(ip);
      showToast('已复制设备虚拟 IP');
    }
  });

  $('detail-copy-dns').addEventListener('click', async () => {
    const dns = $('detail-dns').textContent;
    if (dns && dns !== '-') {
      await copyText(dns);
      showToast('已复制 MagicDNS 域名');
    }
  });

  $('detail-connect-btn').addEventListener('click', async () => {
    const device = state.detailDevice;
    dialog.close();
    if (device) await connectToDevice(device);
  });

  $('detail-exit-btn').addEventListener('click', async () => {
    const device = state.detailDevice;
    if (!device) return;
    const currentExitNode = (state.config && state.config.exitNode) || '';
    const isCurrentExit = isDeviceCurrentExit(device, currentExitNode);
    await toggleExitNodeForDevice(device, isCurrentExit, $('detail-exit-btn'));
    dialog.close();
  });
}

function setupEvents() {
  setupWindowControls();
  setupDetailDialogEvents();

  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
  });

  $('scope-remote-btn').addEventListener('click', () => setScope('remote'));
  $('scope-all-btn').addEventListener('click', () => setScope('all'));

  $('theme-toggle-btn').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    applyTheme(next);
  });

  $('refresh-btn').addEventListener('click', () => refresh(true));
  $('device-search').addEventListener('input', renderDevices);

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r') {
      e.preventDefault();
      refresh(true);
    }
  });

  $('toggle-host').addEventListener('change', (e) => {
    handleToggleHost(e.target.checked);
  });

  $('btn-copy-ip').addEventListener('click', copyLocalIp);
  $('btn-hero-copy-ip').addEventListener('click', copyLocalIp);
  $('btn-copy-url').addEventListener('click', copyLocalRemoteUrl);
  $('btn-hero-copy-url').addEventListener('click', copyLocalRemoteUrl);

  $('exit-node-select').addEventListener('change', async (e) => {
    const target = e.target.value || '';
    try {
      await invoke('set_exit_node', { target, allowLan: true });
      showToast(target ? `已切换出口节点：${target}` : '已取消出口节点');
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

  $('btn-start-service').addEventListener('click', async () => {
    const btn = $('btn-start-service');
    btn.disabled = true;
    btn.textContent = '启动中...';
    try {
      const res = await invoke('start_service');
      if (res.success) {
        showToast('网络守护进程已启动');
      } else {
        showToast(res.hint || `启动服务失败: ${res.status || res.reason}`, 5000);
      }
      setTimeout(() => refresh(true), 1500);
    } catch (err) {
      showToast(`启动服务错误: ${err}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '启动网络服务';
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
    if (text.includes('://') && (text.includes('key=') || text.includes('authkey='))) {
      e.preventDefault();
      if (await applySmartParse(text)) {
        showToast('已自动解析一次性邀请链接');
      }
    }
  });

  $('btn-enroll').addEventListener('click', async () => {
    const loginServer = $('input-login-server').value.trim();
    const authKey = $('input-auth-key').value.trim();
    const hostname = $('input-hostname').value.trim();
    const feedback = $('enroll-feedback');
    const enrollBtn = $('btn-enroll');

    feedback.textContent = '正在连接控制服务器并加入网络...';
    enrollBtn.disabled = true;

    try {
      await invoke('enroll', { opts: { loginServer, authKey, hostname } });
      $('input-auth-key').value = '';
      feedback.textContent = '';
      showToast('入网成功！');
      switchTab('tab-devices');
      await refresh(true);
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

  $('btn-go-reenroll').addEventListener('click', () => switchTab('tab-settings'));
  $('btn-banner-update').addEventListener('click', () => switchTab('tab-settings'));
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
      switchTab('tab-settings');
      runUpdateCheck(false);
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
  setupEvents();
  await loadMeta();
  await refresh(true);
  startPolling();
  if (!state.config || state.config.autoCheckUpdates !== false) {
    runUpdateCheck(true);
  }
}

window.addEventListener('DOMContentLoaded', init);
