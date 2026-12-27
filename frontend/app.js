'use strict';

/**
 * SyRemote Tauri v2 Frontend Application (UU Remote PC Style).
 * - Uses Tauri v2 IPC (`window.__TAURI__.core.invoke`), window API, and events.
 * - Zero untrusted DOM HTML insertion (all node/peer strings via textContent & createElementNS).
 * - Default dark tech theme with persisted manual light/dark toggle.
 * - Frameless custom titlebar controls (minimize / toggle-maximize / close-to-tray).
 * - Compact monitor-preview cards with hover connect overlay, double-click connect,
 *   native <dialog> device details/actions, and collapsible offline <details> group.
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
  onlineCount: 0,
  refreshing: false,
  timer: null,
  lastUpdateCheck: null,
  offlineGroupOpen: false,
  detailDevice: null,
};

// --- Theme Management (Default Dark + Manual Toggle) ---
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
      if (win && typeof win.minimize === 'function') {
        await win.minimize();
      }
    });
  }

  if (maxBtn) {
    maxBtn.addEventListener('click', async () => {
      const win = getCurrentTauriWindow();
      if (win && typeof win.toggleMaximize === 'function') {
        await win.toggleMaximize();
      }
    });
  }

  if (closeBtn) {
    closeBtn.addEventListener('click', async () => {
      const win = getCurrentTauriWindow();
      if (win && typeof win.close === 'function') {
        // Main window CloseRequested hides to tray unless quitting from tray
        await win.close();
      }
    });
  }

  const topbar = document.querySelector('.workspace-topbar');
  if (topbar) {
    topbar.addEventListener('dblclick', async (e) => {
      if (e.target.closest('button, input, a')) return;
      const win = getCurrentTauriWindow();
      if (win && typeof win.toggleMaximize === 'function') {
        await win.toggleMaximize();
      }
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

// --- Toast Notification (popover="manual" + ariaNotify/live fallback) ---
let toastTimer = null;
function showToast(message, duration = 3500) {
  const toast = $('toast');
  const textEl = $('toast-text');
  textEl.textContent = message;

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
      if (toast.matches(':popover-open')) {
        toast.hidePopover();
      }
      toast.showPopover();
    } else {
      toast.classList.add(':popover-open');
    }
  } catch {
    // ignore if dialog is modal
  }

  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    if (toast.contains(document.activeElement)) return;
    try {
      if (typeof toast.hidePopover === 'function' && toast.matches(':popover-open')) {
        toast.hidePopover();
      }
    } catch {
      // ignore
    }
  }, duration);
}

// --- Navigation Tabs ---
const PAGE_TITLES = {
  'tab-devices': '我的设备',
  'tab-local': '本机与权限',
  'tab-network': '入网与更新',
};

function switchTab(targetId) {
  const tabBtns = document.querySelectorAll('.nav-tab');
  tabBtns.forEach((b) => {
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

function setupTabs() {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
  });
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// --- Safe SVG Icon Builders (zero untrusted DOM HTML) ---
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
  if (lower.includes('mac') || lower.includes('darwin') || lower.includes('ios')) {
    return 'macos';
  }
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

function createDeviceOsIcon(kind) {
  const svg = svgEl('svg', {
    width: 24,
    height: 24,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 1.9,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  });

  if (kind === 'macos') {
    svg.append(
      svgEl('rect', { x: 4, y: 4, width: 16, height: 11, rx: 2 }),
      svgEl('path', { d: 'M2 18.5h20' }),
      svgEl('path', { d: 'M9 15v3.5' }),
      svgEl('path', { d: 'M15 15v3.5' }),
    );
  } else if (kind === 'linux') {
    svg.append(
      svgEl('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2.5 }),
      svgEl('path', { d: 'm7.5 10 3 2.5-3 2.5' }),
      svgEl('path', { d: 'M12.5 15h4' }),
    );
  } else {
    svg.append(
      svgEl('rect', { x: 2.5, y: 3.5, width: 19, height: 13.5, rx: 2.5 }),
      svgEl('path', { d: 'M8 20.5h8' }),
      svgEl('path', { d: 'M12 17v3.5' }),
      svgEl('path', { d: 'M7.5 10.25h9' }),
      svgEl('path', { d: 'M12 6.75v7' }),
    );
  }
  return svg;
}

function createRemoteActionIcon(size = 15) {
  const svg = svgEl('svg', {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 2.1,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  });
  svg.append(
    svgEl('rect', { x: 2, y: 3, width: 20, height: 14, rx: 2.5 }),
    svgEl('path', { d: 'M8 21h8' }),
    svgEl('path', { d: 'M12 17v4' }),
    svgEl('polygon', { points: '10 7.5 15.5 10 10 12.5 10 7.5', fill: 'currentColor', stroke: 'none' }),
  );
  return svg;
}

function createMoreIcon() {
  const svg = svgEl('svg', {
    width: 15,
    height: 15,
    viewBox: '0 0 24 24',
    fill: 'currentColor',
    'aria-hidden': 'true',
  });
  svg.append(
    svgEl('circle', { cx: 5, cy: 12, r: 2 }),
    svgEl('circle', { cx: 12, cy: 12, r: 2 }),
    svgEl('circle', { cx: 19, cy: 12, r: 2 }),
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
  if (!device || !device.probe || !device.probe.reachable || !device.probe.url) {
    showToast(device && device.online ? '该设备未开启被控或受 ACL 限制' : '设备当前离线');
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
  const reachable = Boolean(device.probe && device.probe.reachable && device.probe.url);
  const isSelf = Boolean(state.status && state.status.selfNode && state.status.selfNode.id === device.id);
  const isCurrentExit = isDeviceCurrentExit(device, currentExitNode);

  $('detail-title').textContent = device.hostName || device.dnsName || '未知节点';
  $('detail-os-badge').textContent = device.os || '未知';

  const statusBadge = $('detail-status-badge');
  statusBadge.textContent = device.online ? '在线' : '离线';
  statusBadge.className = `tag ${device.online ? 'tag-online' : 'tag-offline'}`;

  const connBadge = $('detail-conn-badge');
  if (device.online) {
    connBadge.classList.remove('hidden');
    connBadge.className = `tag ${device.isDirect ? 'tag-direct' : 'tag-relay'}`;
    connBadge.textContent = device.isDirect
      ? '直连 · 免流量'
      : (device.relay ? `DERP (${device.relay}) · 计中转` : '中继 · 计中转');
  } else {
    connBadge.classList.add('hidden');
  }

  $('detail-ip').textContent = device.ipv4 || '-';
  $('detail-dns').textContent = device.dnsName || '-';
  $('detail-dns').title = device.dnsName || '';

  const remoteEl = $('detail-remote');
  remoteEl.textContent = reachable
    ? '已就绪 (可控制)'
    : (device.online ? '未开启被控或 ACL 限制' : '设备离线');
  remoteEl.style.color = reachable ? 'var(--success)' : 'var(--text-muted)';

  const tagsEl = $('detail-tags');
  const tagNodes = [];
  if (isCurrentExit) {
    const ex = document.createElement('span');
    ex.className = 'tag tag-exit';
    ex.textContent = '当前出口';
    tagNodes.push(ex);
  } else if (device.exitNodeOption) {
    const exOpt = document.createElement('span');
    exOpt.className = 'tag tag-acl';
    exOpt.textContent = '支持出口';
    tagNodes.push(exOpt);
  }
  if (Array.isArray(device.tags)) {
    for (const t of device.tags) {
      const pill = document.createElement('span');
      pill.className = 'tag tag-acl';
      pill.textContent = t;
      tagNodes.push(pill);
    }
  }
  if (tagNodes.length > 0) {
    tagsEl.replaceChildren(...tagNodes);
  } else {
    const none = document.createElement('span');
    none.className = 'muted small';
    none.textContent = '无标签';
    tagsEl.replaceChildren(none);
  }

  const connectBtn = $('detail-connect-btn');
  connectBtn.classList.toggle('hidden', !reachable);

  const exitBtn = $('detail-exit-btn');
  const showExit = Boolean(device.exitNodeOption && device.online && !isSelf);
  exitBtn.classList.toggle('hidden', !showExit);
  if (showExit) {
    exitBtn.textContent = isCurrentExit ? '取消使用此出口节点' : '设为此设备作为出口';
  }

  if (!dialog.open) {
    dialog.showModal();
  }
}

// --- Compact UU Remote Preview Device Card ---
function createDeviceCard(device, currentExitNode) {
  const reachable = Boolean(device.probe && device.probe.reachable && device.probe.url);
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

  // Top Monitor Wallpaper Preview Banner
  const banner = document.createElement('div');
  banner.className = `device-screen-banner${osKind === 'macos' ? ' os-macos' : osKind === 'linux' ? ' os-linux' : ''}`;

  const topBadges = document.createElement('div');
  topBadges.className = 'screen-top-badges';

  const onlineTag = document.createElement('span');
  onlineTag.className = `tag ${device.online ? 'tag-online' : 'tag-offline'}`;
  onlineTag.textContent = device.online ? '在线' : '离线';
  topBadges.appendChild(onlineTag);

  const rightBadges = document.createElement('div');
  rightBadges.className = 'screen-badges-right';

  if (isCurrentExit) {
    const exitTag = document.createElement('span');
    exitTag.className = 'tag tag-exit';
    exitTag.textContent = '当前出口';
    rightBadges.appendChild(exitTag);
  }

  if (device.online) {
    const connTag = document.createElement('span');
    connTag.className = `tag ${device.isDirect ? 'tag-direct' : 'tag-relay'}`;
    connTag.textContent = device.isDirect
      ? '直连'
      : (device.relay ? `DERP · ${device.relay}` : '中继');
    connTag.title = device.isDirect ? 'P2P 直连免流量' : '经 DERP 中转，计入 200 MB 额度';
    rightBadges.appendChild(connTag);
  }
  topBadges.appendChild(rightBadges);

  const centerIcon = document.createElement('div');
  centerIcon.className = 'screen-center-icon';
  centerIcon.appendChild(createDeviceOsIcon(osKind));

  // Hover / Focus-Within Connect Overlay
  const overlay = document.createElement('div');
  overlay.className = 'screen-hover-overlay';

  if (reachable) {
    const connectBtn = document.createElement('button');
    connectBtn.type = 'button';
    connectBtn.className = 'btn-overlay-connect';
    const textSpan = document.createElement('span');
    textSpan.textContent = '发起远程控制';
    connectBtn.append(createRemoteActionIcon(14), textSpan);
    connectBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      connectToDevice(device);
    });

    const subhint = document.createElement('span');
    subhint.className = 'overlay-subhint';
    subhint.textContent = '双击卡片也可直连';
    overlay.append(connectBtn, subhint);
  } else {
    const statusPill = document.createElement('span');
    statusPill.className = 'overlay-status-pill';
    statusPill.textContent = device.online ? '未开启被控或 ACL 限制' : '设备当前离线';
    overlay.appendChild(statusPill);
  }

  banner.append(topBadges, centerIcon, overlay);
  card.appendChild(banner);

  // Compact Footer Strip
  const footer = document.createElement('div');
  footer.className = 'device-card-footer';

  const footerMain = document.createElement('div');
  footerMain.className = 'device-footer-main';

  const nameLine = document.createElement('div');
  nameLine.className = 'device-name-line';
  const nameEl = document.createElement('div');
  nameEl.className = 'device-name';
  nameEl.title = displayName;
  nameEl.textContent = displayName;
  nameLine.appendChild(nameEl);

  const submeta = document.createElement('div');
  submeta.className = 'device-submeta';
  const metaParts = [];
  if (device.ipv4) metaParts.push(device.ipv4);
  if (device.os) metaParts.push(device.os);
  if (Array.isArray(device.tags) && device.tags.length > 0) {
    metaParts.push(device.tags[0]);
  }
  const metaText = metaParts.join(' · ') || device.dnsName || '未知信息';
  submeta.textContent = metaText;
  submeta.title = [device.ipv4, device.dnsName, ...(device.tags || [])].filter(Boolean).join(' | ');

  footerMain.append(nameLine, submeta);

  const footerActions = document.createElement('div');
  footerActions.className = 'device-footer-actions';

  if (reachable) {
    const quickBtn = document.createElement('button');
    quickBtn.type = 'button';
    quickBtn.className = 'card-icon-btn primary';
    quickBtn.title = `远控 ${displayName}`;
    quickBtn.setAttribute('aria-label', `发起远程控制 ${displayName}`);
    quickBtn.appendChild(createRemoteActionIcon(14));
    quickBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      connectToDevice(device);
    });
    footerActions.appendChild(quickBtn);
  }

  const moreBtn = document.createElement('button');
  moreBtn.type = 'button';
  moreBtn.className = 'card-icon-btn';
  moreBtn.title = '查看详情与出口节点设置';
  moreBtn.setAttribute('aria-label', `${displayName} 详情与更多操作`);
  moreBtn.appendChild(createMoreIcon());
  moreBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openDeviceDetail(device, currentExitNode);
  });
  footerActions.appendChild(moreBtn);

  footer.append(footerMain, footerActions);
  card.appendChild(footer);
  return card;
}

function renderDevices() {
  const container = $('devices-container');
  const query = ($('device-search').value || '').trim().toLowerCase();
  const onlineOnly = $('filter-online-only').checked;
  const controllableOnly = $('filter-controllable-only').checked;
  const currentExitNode = (state.config && state.config.exitNode) || '';

  const filtered = state.devices.filter((d) => {
    if (onlineOnly && !d.online) return false;
    if (controllableOnly && !(d.probe && d.probe.reachable)) return false;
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
    const heading = document.createElement('h3');
    const desc = document.createElement('p');
    desc.className = 'muted';
    if (!state.devices.length) {
      heading.textContent = '暂无其他设备';
      desc.textContent = '在另一台电脑运行同一份 SyRemote 便携包并入网，谁控制谁通过本机开关和 Headscale ACL 控制。';
    } else {
      heading.textContent = '没有匹配的设备';
      desc.textContent = '请调整搜索关键词或筛选条件。';
    }
    empty.append(heading, desc);
    container.replaceChildren(empty);
    return;
  }

  // Sort controllable online devices first for instant access
  const onlineDevices = filtered
    .filter((d) => d.online)
    .sort((a, b) => Number(Boolean(b.probe && b.probe.reachable)) - Number(Boolean(a.probe && a.probe.reachable)));
  const offlineDevices = filtered.filter((d) => !d.online);

  const nodes = [];

  if (onlineDevices.length > 0) {
    const onlineGrid = document.createElement('div');
    onlineGrid.className = 'devices-grid';
    onlineGrid.append(...onlineDevices.map((d) => createDeviceCard(d, currentExitNode)));
    nodes.push(onlineGrid);
  }

  if (offlineDevices.length > 0) {
    const details = document.createElement('details');
    details.className = 'offline-group';
    // Auto-open if user is searching or if there are no online devices; otherwise preserve toggle state
    details.open = Boolean(state.offlineGroupOpen || query || onlineDevices.length === 0);
    details.addEventListener('toggle', () => {
      if (!query && onlineDevices.length > 0) {
        state.offlineGroupOpen = details.open;
      }
    });

    const summary = document.createElement('summary');
    summary.textContent = `离线设备 (${offlineDevices.length})`;

    const wrap = document.createElement('div');
    wrap.className = 'offline-grid-wrap';
    const offlineGrid = document.createElement('div');
    offlineGrid.className = 'devices-grid';
    offlineGrid.append(...offlineDevices.map((d) => createDeviceCard(d, currentExitNode)));
    wrap.appendChild(offlineGrid);

    details.append(summary, wrap);
    nodes.push(details);
  }

  container.replaceChildren(...nodes);
}

function renderHostQuickSwitch(hostEnabled, hostHealthy) {
  const btn = $('header-host-btn');
  const label = $('header-host-label');
  if (!btn || !label) return;
  btn.classList.toggle('off', !hostEnabled);
  btn.setAttribute('aria-pressed', hostEnabled ? 'true' : 'false');
  if (!hostEnabled) {
    label.textContent = '仅主控';
    btn.title = '当前仅主控模式（拒绝一切远控接入），点击开启允许被控';
  } else if (hostHealthy) {
    label.textContent = '已允许';
    btn.title = '允许被控 · 运行中，点击切换为仅主控模式';
  } else {
    label.textContent = '被控中';
    btn.title = '已开启允许被控（服务启动中），点击切换为仅主控模式';
  }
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
    pill.textContent = quota.expired
      ? `中转耗尽 (${limitStr})`
      : `中转 ${usedStr} / ${limitStr}`;
    pill.className = `quota-pill${severity}`;
  }

  const sideFill = $('sidebar-quota-fill');
  if (sideFill) {
    sideFill.style.width = `${pct}%`;
    sideFill.className = `hero-quota-fill${severity}`;
  }

  const alertEl = $('quota-expired-alert');
  if (alertEl) {
    alertEl.classList.toggle('hidden', !quota.expired);
    if (quota.expired) {
      $('quota-expired-msg').textContent = `中转流量已达 ${limitStr} 上限，本机已自动注销退出网络。请重新申请一次性 Key 入网（直连不计入额度）。`;
    }
  }

  $('quota-used-label').textContent = `${usedStr} / ${limitStr}`;
  $('quota-percent-label').textContent = `${pct}%`;
  $('quota-remaining-label').textContent = quota.expired ? '0 B（已失效）' : remStr;
  $('quota-direct-label').textContent = `${directStr} (免费 ∞)`;
  $('quota-progress-track').setAttribute('aria-valuenow', String(Math.round(pct)));

  const fill = $('quota-bar-fill');
  fill.style.width = `${pct}%`;
  fill.className = `quota-bar-fill${severity}`;

  const badge = $('quota-status-badge');
  if (quota.expired) {
    badge.textContent = '已失效 (需重新入网)';
    badge.className = 'badge tag-relay';
  } else if (pct >= 75) {
    badge.textContent = '余量偏低';
    badge.className = 'badge tag-relay';
  } else {
    badge.textContent = '正常';
    badge.className = 'badge tag-online';
  }
}

function syncLocalHeroCard({ online, hostname, ipv4, dnsName, hostEnabled, hostHealthy }) {
  const heroName = $('hero-hostname');
  const heroIp = $('hero-ipv4');
  const heroDns = $('hero-dns');
  const heroPill = $('hero-host-pill');

  if (heroName) heroName.textContent = online ? (hostname || '本机设备') : '未入网';
  if (heroIp) heroIp.textContent = online ? (ipv4 || '-') : '-';
  if (heroDns) {
    const dnsText = online ? (dnsName || '已入网') : '请先在「入网」加入网络';
    heroDns.textContent = dnsText;
    heroDns.title = dnsText;
  }

  if (heroPill) {
    if (!online) {
      heroPill.textContent = '未连接';
      heroPill.className = 'status-pill pill-gray';
    } else if (hostEnabled && hostHealthy) {
      heroPill.textContent = '可被远控 · 运行中';
      heroPill.className = 'status-pill pill-green';
    } else if (hostEnabled && !hostHealthy) {
      heroPill.textContent = '被控服务启动中';
      heroPill.className = 'status-pill pill-yellow';
    } else {
      heroPill.textContent = '仅主控模式';
      heroPill.className = 'status-pill pill-gray';
    }
  }
}

async function loadMeta() {
  try {
    const meta = await invoke('get_app_meta');
    state.meta = meta;
    $('header-version-chip').textContent = `v${meta.version}`;
    $('app-version-val').textContent = `v${meta.version}`;
    $('app-data-dir').textContent = meta.dataDir || '-';
    if (meta.platform === 'macos') {
      $('app-mode-badge').textContent = 'macOS Apple Silicon 版';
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
    renderHostQuickSwitch(Boolean(cfg.hostEnabled), Boolean(devRes.hostHealthy));
    $('toggle-host').checked = Boolean(cfg.hostEnabled);

    if (!devRes.ok) {
      $('header-dot').className = 'status-dot dot-yellow';
      $('header-status-text').textContent = devRes.quota && devRes.quota.expired
        ? '中转额度已耗尽 · 已注销'
        : '未加入网络或服务未连接';

      if (devRes.daemonHint) {
        $('service-alert').classList.remove('hidden');
        $('service-alert-msg').textContent = devRes.daemonHint;
      } else if (devRes.serviceStatus === 'STOPPED' || devRes.serviceStatus === 'NOT_INSTALLED') {
        $('service-alert').classList.remove('hidden');
        $('service-alert-msg').textContent = '内置网络守护进程尚未启动，可在「入网」中加入网络或点击右侧启动';
      } else {
        $('service-alert').classList.add('hidden');
      }

      syncLocalHeroCard({
        online: false,
        hostname: '',
        ipv4: '',
        dnsName: '',
        hostEnabled: Boolean(cfg.hostEnabled),
        hostHealthy: false,
      });
      $('my-remote-url').value = '';
      state.devices = [];
      $('online-count').textContent = '0';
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
      $('header-status-text').textContent = self ? `${self.hostName} · 已入网` : '已连接网络';
    } else {
      $('header-dot').className = 'status-dot dot-yellow';
      $('header-status-text').textContent = `网络状态: ${backendState}`;
    }

    state.onlineCount = state.devices.filter((d) => d.online).length;
    $('online-count').textContent = String(state.onlineCount);

    const selfIp = self ? (self.ipv4 || (self.ips && self.ips[0]) || '-') : '-';
    if (self) {
      $('my-hostname').textContent = self.hostName || '-';
      $('my-ipv4').textContent = selfIp;
      $('my-dns').textContent = self.dnsName || '-';
      $('my-login-server').textContent = cfg.loginServer || 'Tailscale 官方控制面';
      $('my-remote-url').value = cfg.hostEnabled && devRes.selfUrls && devRes.selfUrls[0]
        ? devRes.selfUrls[0]
        : '';
      $('my-backend-badge').textContent = backendState;
      $('my-backend-badge').className = `badge ${backendState === 'Running' ? 'tag-online' : ''}`;

      const tagsWrap = $('my-acl-tags');
      if (Array.isArray(self.tags) && self.tags.length > 0) {
        tagsWrap.replaceChildren(
          ...self.tags.map((t) => {
            const el = document.createElement('span');
            el.className = 'tag tag-acl';
            el.textContent = t;
            return el;
          }),
        );
      } else {
        const emptyTag = document.createElement('span');
        emptyTag.className = 'muted small';
        emptyTag.textContent = '无标签 (用户归属)';
        tagsWrap.replaceChildren(emptyTag);
      }
    }

    syncLocalHeroCard({
      online: backendState === 'Running',
      hostname: self ? self.hostName : '',
      ipv4: selfIp,
      dnsName: self ? self.dnsName : '',
      hostEnabled: Boolean(cfg.hostEnabled),
      hostHealthy: Boolean(devRes.hostHealthy),
    });

    const hostPill = $('my-host-pill');
    if (cfg.hostEnabled && devRes.hostHealthy) {
      hostPill.textContent = '运行中 (127.0.0.1:17581)';
      hostPill.className = 'status-pill pill-green';
    } else if (cfg.hostEnabled && !devRes.hostHealthy) {
      hostPill.textContent = '启动中 / 端口探测中';
      hostPill.className = 'status-pill pill-yellow';
    } else {
      hostPill.textContent = '已停用 (仅主控模式)';
      hostPill.className = 'status-pill pill-gray';
    }

    $('toggle-advertise-exit').checked = Boolean(cfg.advertiseExitNode);

    const exitNodeLabel = $('active-exit-node-label');
    const clearExitBtn = $('btn-clear-exit');
    if (cfg.exitNode) {
      exitNodeLabel.textContent = `已启用 (${cfg.exitNode})`;
      exitNodeLabel.className = 'code-val';
      clearExitBtn.classList.remove('hidden');
    } else {
      exitNodeLabel.textContent = '未启用（直接通过本地网络上网）';
      exitNodeLabel.className = 'muted';
      clearExitBtn.classList.add('hidden');
    }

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
    showToast(enabled ? '本机已允许被远程控制' : '已切换为仅主控模式（拒绝一切远控接入）');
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
      if (!silent) showToast(`发现新版本 v${res.latestVersion}`);
    } else {
      statusEl.textContent = `已是最新版本 (v${res.currentVersion})`;
      installBtn.classList.add('hidden');
      $('update-banner').classList.add('hidden');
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
    showToast('已复制 IPv4 地址');
  } else {
    showToast('当前尚未分配虚拟 IP');
  }
}

async function copyLocalRemoteUrl() {
  const url = $('my-remote-url').value;
  if (url) {
    await copyText(url);
    showToast('已复制本机远程桌面控制链接');
  } else {
    showToast('请先入网并开启远程被控');
  }
}

function setupDetailDialogEvents() {
  const dialog = $('device-detail-dialog');
  $('detail-close-btn').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });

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

  $('theme-toggle-btn').addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    applyTheme(next);
  });

  $('refresh-btn').addEventListener('click', () => refresh(true));
  $('device-search').addEventListener('input', renderDevices);
  $('filter-online-only').addEventListener('change', renderDevices);
  $('filter-controllable-only').addEventListener('change', renderDevices);

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r') {
      e.preventDefault();
      refresh(true);
    }
  });

  $('header-host-btn').addEventListener('click', () => {
    const current = Boolean(state.config && state.config.hostEnabled);
    handleToggleHost(!current);
  });

  $('toggle-host').addEventListener('change', (e) => {
    handleToggleHost(e.target.checked);
  });

  $('btn-copy-ip').addEventListener('click', copyLocalIp);
  $('btn-hero-copy-ip').addEventListener('click', copyLocalIp);

  $('btn-copy-url').addEventListener('click', copyLocalRemoteUrl);
  $('btn-hero-copy-url').addEventListener('click', copyLocalRemoteUrl);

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

  // Auto-parse when pasting an invite URL directly into the Auth Key input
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
      await invoke('enroll', {
        opts: { loginServer, authKey, hostname },
      });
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

  $('btn-go-reenroll').addEventListener('click', () => switchTab('tab-network'));
  $('btn-banner-update').addEventListener('click', () => switchTab('tab-network'));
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
      switchTab('tab-network');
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
  setupTabs();
  setupEvents();
  await loadMeta();
  await refresh(true);
  startPolling();
  if (!state.config || state.config.autoCheckUpdates !== false) {
    runUpdateCheck(true);
  }
}

window.addEventListener('DOMContentLoaded', init);
