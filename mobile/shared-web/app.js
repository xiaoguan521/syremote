'use strict';

/**
 * SyRemote Mobile Frontend Controller (UU Remote Dark Tech Style).
 * Automatically adapts to:
 *  1) Android standalone app with built-in Tailscale VpnService (`window.SyRemoteAndroid`)
 *  2) iOS lightweight companion app (`window.webkit.messageHandlers.syremote`)
 *  3) Mobile Safari / Chrome PWA fallback (direct TailRemote links + Headscale sync)
 */

const $ = (id) => document.getElementById(id);
const THEME_KEY = 'syremote-mobile-theme';
const SAVED_HOSTS_KEY = 'syremote-ios-hosts';
const HS_SYNC_KEY = 'syremote-ios-hs-sync';
const SVG_NS = 'http://www.w3.org/2000/svg';
// Pro features (All-Tailnet node view, Exit Node routing) are kept intact behind this flag for future Pro release.
const PRO_FEATURES_ENABLED = false;

const platform = detectPlatform();

function detectPlatform() {
  if (window.SyRemoteAndroid && typeof window.SyRemoteAndroid.getDevicesJSON === 'function') {
    return 'android';
  }
  if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.syremote) {
    return 'ios';
  }
  return 'pwa';
}

// Async callback bridge for iOS WKScriptMessageHandler
const iosPending = new Map();
let iosSeq = 1;

window.__syremoteNativeResolve = function (id, ok, payload) {
  const entry = iosPending.get(id);
  if (!entry) return;
  iosPending.delete(id);
  if (ok) entry.resolve(payload);
  else entry.reject(new Error(String(payload || 'native error')));
};

function callIOS(action, payload = {}) {
  return new Promise((resolve, reject) => {
    const id = `req_${iosSeq++}`;
    iosPending.set(id, { resolve, reject });
    try {
      window.webkit.messageHandlers.syremote.postMessage({ id, action, payload });
    } catch (err) {
      iosPending.delete(id);
      reject(err);
    }
    setTimeout(() => {
      if (iosPending.has(id)) {
        iosPending.delete(id);
        reject(new Error('iOS native bridge timeout'));
      }
    }, 15000);
  });
}

const state = {
  devices: [],
  config: {},
  quota: null,
  vpnActive: false,
  refreshing: false,
  offlineOpen: false,
  selectedDevice: null,
};

let toastTimer = null;
function showToast(msg, duration = 3000) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), duration);
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function applyTheme(theme) {
  const mode = theme === 'light' ? 'light' : 'dark';
  document.documentElement.dataset.theme = mode;
  try {
    localStorage.setItem(THEME_KEY, mode);
  } catch {
    // ignore
  }
}

function initTheme() {
  let saved = 'dark';
  try {
    const s = localStorage.getItem(THEME_KEY);
    if (s === 'light' || s === 'dark') saved = s;
  } catch {
    // ignore
  }
  applyTheme(saved);
}

function switchTab(targetId) {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    const active = btn.getAttribute('data-tab') === targetId;
    btn.classList.toggle('active', active);
    if (active) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    const active = panel.id === targetId;
    panel.classList.toggle('active', active);
    panel.hidden = !active;
  });
}

function svgEl(tag, attrs = {}) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) {
    el.setAttribute(k, String(v));
  }
  return el;
}

function detectOsKind(osName) {
  const lower = String(osName || '').toLowerCase();
  if (lower.includes('mac') || lower.includes('darwin')) return 'macos';
  if (lower.includes('linux') || lower.includes('ubuntu') || lower.includes('debian')) return 'linux';
  return 'windows';
}

function createOsIcon(kind) {
  const svg = svgEl('svg', {
    width: 22,
    height: 22,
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
      svgEl('path', { d: 'M2 18.5h20M9 15v3.5M15 15v3.5' }),
    );
  } else if (kind === 'linux') {
    svg.append(
      svgEl('rect', { x: 3, y: 4, width: 18, height: 16, rx: 2.5 }),
      svgEl('path', { d: 'm7.5 10 3 2.5-3 2.5M12.5 15h4' }),
    );
  } else {
    svg.append(
      svgEl('rect', { x: 2.5, y: 3.5, width: 19, height: 13.5, rx: 2.5 }),
      svgEl('path', { d: 'M8 20.5h8M12 17v3.5M7.5 10.25h9M12 6.75v7' }),
    );
  }
  return svg;
}

function createMoreIcon() {
  const svg = svgEl('svg', { width: 16, height: 16, viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': 'true' });
  svg.append(
    svgEl('circle', { cx: 5, cy: 12, r: 2 }),
    svgEl('circle', { cx: 12, cy: 12, r: 2 }),
    svgEl('circle', { cx: 19, cy: 12, r: 2 }),
  );
  return svg;
}

// --- Saved Host Storage (iOS / PWA mode) ---
function loadSavedHosts() {
  try {
    const raw = localStorage.getItem(SAVED_HOSTS_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function saveSavedHosts(list) {
  try {
    localStorage.setItem(SAVED_HOSTS_KEY, JSON.stringify(list));
  } catch {
    // ignore
  }
}

function loadHsSyncConfig() {
  try {
    const raw = localStorage.getItem(HS_SYNC_KEY);
    return raw ? JSON.parse(raw) : { serverUrl: '', apiKey: '' };
  } catch {
    return { serverUrl: '', apiKey: '' };
  }
}

function saveHsSyncConfig(cfg) {
  try {
    localStorage.setItem(HS_SYNC_KEY, JSON.stringify(cfg));
  } catch {
    // ignore
  }
}

function normalizeHostUrl(input) {
  const trimmed = String(input || '').trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
  return `https://${trimmed.replace(/\/+$/, '')}:7443/`;
}

function openRemoteDesktop(device) {
  const url = device && device.probe && device.probe.url;
  if (!url) {
    showToast(device && device.online ? '该电脑未开启被控或暂不可达' : '设备当前离线');
    return;
  }
  const title = device.hostName || device.dnsName || '远程桌面';
  if (platform === 'android') {
    window.SyRemoteAndroid.openRemoteViewer(url, title);
    return;
  }
  if (platform === 'ios') {
    callIOS('openRemoteViewer', { url, title }).catch((err) => showToast(`打开失败: ${err.message}`));
    return;
  }
  window.open(url, '_blank', 'noopener');
}

function openDetailDialog(device) {
  state.selectedDevice = device;
  const dialog = $('detail-dialog');
  const reachable = Boolean(device.probe && device.probe.reachable && device.probe.url);

  $('detail-title').textContent = device.hostName || device.dnsName || '未知电脑';
  $('detail-os').textContent = device.os || '未知';
  $('detail-ip').textContent = device.ipv4 || '-';
  $('detail-url').textContent = (device.probe && device.probe.url) || device.dnsName || '-';
  $('detail-status').textContent = reachable
    ? '可远程控制'
    : (device.online ? '在线（未开启被控或 ACL 限制）' : '离线');

  $('detail-connect-btn').classList.toggle('hidden', !reachable);
  $('detail-delete-btn').classList.toggle('hidden', !device.manualSaved);

  const showExit = PRO_FEATURES_ENABLED && platform === 'android' && Boolean(device.exitNodeOption && device.online);
  $('detail-exit-btn').classList.toggle('hidden', !showExit);
  if (showExit) {
    const isCur = state.config && state.config.exitNode &&
      (state.config.exitNode === device.dnsName || state.config.exitNode === device.ipv4);
    $('detail-exit-btn').textContent = isCur ? '取消出口节点' : '设为出口节点';
  }

  dialog.showModal();
}

function createDeviceCard(device) {
  const reachable = Boolean(device.probe && device.probe.reachable && device.probe.url);
  const osKind = detectOsKind(device.os);
  const title = device.hostName || device.dnsName || '未知电脑';

  const card = document.createElement('article');
  card.className = `device-card${device.online ? '' : ' is-offline'}`;

  const screen = document.createElement('div');
  screen.className = `device-screen${osKind === 'macos' ? ' os-macos' : osKind === 'linux' ? ' os-linux' : ''}`;

  const top = document.createElement('div');
  top.className = 'screen-top';

  const activeSessions = Number(device.probe && device.probe.activeSessions) || 0;
  const stTag = document.createElement('span');
  if (activeSessions > 0) {
    stTag.className = 'tag tag-direct';
    stTag.textContent = `被控中 · ${activeSessions}`;
  } else {
    stTag.className = `tag ${device.online ? 'tag-online' : 'tag-offline'}`;
    stTag.textContent = device.online ? '在线' : '离线';
  }
  top.appendChild(stTag);

  if (device.online && platform === 'android') {
    const connTag = document.createElement('span');
    connTag.className = `tag ${device.isDirect ? 'tag-direct' : 'tag-relay'}`;
    connTag.textContent = device.isDirect ? '直连 · 免流量' : (device.relay ? `DERP · ${device.relay}` : '中继');
    top.appendChild(connTag);
  } else if (reachable) {
    const readyTag = document.createElement('span');
    readyTag.className = 'tag tag-direct';
    readyTag.textContent = '可远控';
    top.appendChild(readyTag);
  }

  const iconWrap = document.createElement('div');
  iconWrap.className = 'screen-icon';
  iconWrap.appendChild(createOsIcon(osKind));

  screen.append(top, iconWrap);
  if (reachable) {
    screen.addEventListener('click', () => openRemoteDesktop(device));
  }

  const footer = document.createElement('div');
  footer.className = 'device-footer';

  const metaCol = document.createElement('div');
  metaCol.className = 'device-meta-col';
  const nameEl = document.createElement('div');
  nameEl.className = 'device-name';
  nameEl.textContent = title;
  const subEl = document.createElement('div');
  subEl.className = 'device-sub code-val';
  subEl.textContent = [device.ipv4, device.os].filter(Boolean).join(' · ') || device.dnsName || '';
  metaCol.append(nameEl, subEl);

  const ctaGroup = document.createElement('div');
  ctaGroup.className = 'device-cta-group';

  if (reachable) {
    const connectBtn = document.createElement('button');
    connectBtn.type = 'button';
    connectBtn.className = 'btn-connect-pill';
    connectBtn.textContent = '连接电脑';
    connectBtn.addEventListener('click', () => openRemoteDesktop(device));
    ctaGroup.appendChild(connectBtn);
  }

  const moreBtn = document.createElement('button');
  moreBtn.type = 'button';
  moreBtn.className = 'btn-more';
  moreBtn.setAttribute('aria-label', `${title} 详情`);
  moreBtn.appendChild(createMoreIcon());
  moreBtn.addEventListener('click', () => openDetailDialog(device));
  ctaGroup.appendChild(moreBtn);

  footer.append(metaCol, ctaGroup);
  card.append(screen, footer);
  return card;
}

function renderDevices() {
  const container = $('devices-container');
  const query = ($('device-search').value || '').trim().toLowerCase();
  const showAll = PRO_FEATURES_ENABLED && $('filter-online-only').checked;
  const filtered = state.devices.filter((d) => {
    const isRemoteReady = Boolean((d.probe && d.probe.reachable && d.probe.url) || d.manualSaved);
    if (!showAll && !isRemoteReady) return false;
    if (!query) return true;
    return (
      (d.hostName || '').toLowerCase().includes(query) ||
      (d.dnsName || '').toLowerCase().includes(query) ||
      (d.ipv4 || '').includes(query) ||
      (d.os || '').toLowerCase().includes(query)
    );
  });

  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const title = document.createElement('strong');
    const desc = document.createElement('p');
    desc.className = 'muted small';
    if (!state.devices.length) {
      title.textContent = platform === 'android' ? '尚未发现可远控电脑' : '还没有添加电脑设备';
      desc.textContent = platform === 'android'
        ? '请先在底部「入网」粘贴 Headscale 邀请链接，并确保目标电脑已开启 SyRemote 允许被控。'
        : '点上方「+ 添加电脑链接」粘贴电脑版 SyRemote 复制的控制链接，或配置 Headscale 自动同步。';
    } else {
      title.textContent = '没有匹配的电脑';
      desc.textContent = '请调整搜索关键词或筛选条件。';
    }
    empty.append(title, desc);
    container.replaceChildren(empty);
    return;
  }

  const online = filtered
    .filter((d) => d.online)
    .sort((a, b) => Number(Boolean(b.probe && b.probe.reachable)) - Number(Boolean(a.probe && a.probe.reachable)));
  const offline = filtered.filter((d) => !d.online);

  const nodes = [];
  if (online.length > 0) {
    const grid = document.createElement('div');
    grid.className = 'devices-grid';
    grid.append(...online.map(createDeviceCard));
    nodes.push(grid);
  }

  if (offline.length > 0) {
    const details = document.createElement('details');
    details.className = 'offline-group';
    details.open = Boolean(state.offlineOpen || query || online.length === 0);
    details.addEventListener('toggle', () => {
      if (!query && online.length > 0) state.offlineOpen = details.open;
    });
    const summary = document.createElement('summary');
    summary.textContent = `离线设备 (${offline.length})`;
    const wrap = document.createElement('div');
    wrap.className = 'offline-wrap';
    const grid = document.createElement('div');
    grid.className = 'devices-grid';
    grid.append(...offline.map(createDeviceCard));
    wrap.appendChild(grid);
    details.append(summary, wrap);
    nodes.push(details);
  }

  container.replaceChildren(...nodes);
}

function callAndroidDevicesAsync() {
  if (window.SyRemoteAndroid && typeof window.SyRemoteAndroid.requestDevicesAsync === 'function') {
    return new Promise((resolve, reject) => {
      const id = `and_${iosSeq++}`;
      iosPending.set(id, { resolve, reject });
      try {
        window.SyRemoteAndroid.requestDevicesAsync(id);
      } catch (err) {
        iosPending.delete(id);
        reject(err);
      }
      setTimeout(() => {
        if (iosPending.has(id)) {
          iosPending.delete(id);
          reject(new Error('Android bridge timeout'));
        }
      }, 10000);
    });
  }
  const raw = window.SyRemoteAndroid.getDevicesJSON();
  return Promise.resolve(JSON.parse(raw || '{}'));
}

async function refreshAndroid() {
  const res = (await callAndroidDevicesAsync()) || {};
  state.config = res.config || {};
  state.quota = res.quota || null;
  state.vpnActive = Boolean(res.vpnActive);

  if (state.quota) {
    const used = formatBytes(state.quota.relayBytesUsed);
    const limit = formatBytes(state.quota.limitBytes);
    const pct = Math.min(100, Math.max(0, Number(state.quota.percent) || 0));
    const sev = state.quota.expired || pct >= 90 ? ' danger' : pct >= 75 ? ' warn' : '';
    $('android-quota-text').textContent = state.quota.expired ? `中转耗尽 (${limit})` : `中转 ${used} / ${limit}`;
    const fill = $('android-quota-fill');
    fill.style.width = `${pct}%`;
    fill.className = `quota-fill${sev}`;
    $('about-direct-bytes').textContent = `${formatBytes(state.quota.directBytesUsed)} (免费 ∞)`;
    $('quota-alert').classList.toggle('hidden', !state.quota.expired);
  }

  if (state.config.loginServer && !$('input-login-server').value) {
    $('input-login-server').value = state.config.loginServer;
  }
  if (state.config.hostname && !$('input-hostname').value) {
    $('input-hostname').value = state.config.hostname;
  }

  const self = res.status && res.status.selfNode;
  const running = Boolean(res.ok);
  $('status-dot').className = `status-dot ${running ? 'dot-green' : 'dot-yellow'}`;
  $('status-text').textContent = running
    ? `${(self && self.hostName) || '本机'} · 内置 VPN 运行中`
    : '未入网或 VPN 未启动';

  $('android-self-name').textContent = (self && self.hostName) || '未入网';
  $('android-self-ip').textContent = (self && self.ipv4)
    ? `${self.ipv4} · ${self.dnsName || ''}`
    : '请在底部「入网」粘贴一次性邀请链接';
  $('btn-vpn-toggle').textContent = running ? '断开 VPN' : '连接组网';

  state.devices = Array.isArray(res.devices) ? res.devices : [];
  $('online-count').textContent = String(state.devices.filter((d) => d.online).length);
  renderDevices();
}

async function probeHostOnIOSOrPWA(host) {
  const url = normalizeHostUrl(host.url || host.dnsName);
  if (!url) return { reachable: false };
  if (platform === 'ios') {
    try {
      const r = await callIOS('probeHost', { url });
      return r || { reachable: false, url };
    } catch {
      return { reachable: false, url };
    }
  }
  // PWA mode: allow direct opening even if CORS blocks /api/info
  return { reachable: true, url };
}

async function refreshIOSOrPWA() {
  const saved = loadSavedHosts();
  const hsCfg = loadHsSyncConfig();
  let synced = [];

  if (platform === 'ios' && hsCfg.serverUrl && hsCfg.apiKey) {
    try {
      const nodes = await callIOS('fetchHeadscaleNodes', hsCfg);
      if (Array.isArray(nodes)) {
        synced = nodes;
      }
    } catch (err) {
      $('ios-sync-feedback').textContent = `同步失败: ${err.message}`;
    }
  }

  // Merge manual saved hosts + Headscale synced nodes
  const merged = [];
  const seen = new Set();

  for (const h of saved) {
    const key = normalizeHostUrl(h.url);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    merged.push({
      id: h.id || key,
      hostName: h.name || new URL(key).hostname.split('.')[0],
      dnsName: new URL(key).hostname,
      os: h.os || 'windows',
      ipv4: h.ipv4 || '',
      online: true,
      manualSaved: true,
      url: key,
    });
  }

  for (const n of synced) {
    const url = normalizeHostUrl(n.dnsName || n.ipv4);
    if (!url || seen.has(url)) continue;
    seen.add(url);
    merged.push({
      ...n,
      manualSaved: false,
      url,
    });
  }

  const probed = await Promise.all(
    merged.map(async (item) => {
      if (!item.online && !item.manualSaved) {
        return { ...item, probe: { reachable: false, url: item.url } };
      }
      const probe = await probeHostOnIOSOrPWA(item);
      const isReachable = Boolean(probe && probe.reachable);
      return {
        ...item,
        online: item.manualSaved ? isReachable : Boolean(item.online),
        probe: {
          reachable: isReachable,
          url: (probe && probe.url) || item.url,
        },
      };
    }),
  );

  state.devices = probed;
  const onlineCount = probed.filter((d) => d.online).length;
  $('online-count').textContent = String(onlineCount);
  $('status-dot').className = `status-dot ${onlineCount > 0 ? 'dot-green' : 'dot-yellow'}`;
  $('status-text').textContent = onlineCount > 0
    ? `${onlineCount} 台电脑可远程控制`
    : '请确保已开启官方 Tailscale 并添加电脑';
  renderDevices();
}

async function refresh(manual = false) {
  if (state.refreshing) return;
  state.refreshing = true;
  const icon = $('refresh-icon');
  if (manual && icon) icon.classList.add('spinning');
  try {
    if (platform === 'android') {
      await refreshAndroid();
    } else {
      await refreshIOSOrPWA();
    }
  } catch (err) {
    console.error('refresh error:', err);
    $('status-dot').className = 'status-dot dot-red';
    $('status-text').textContent = '状态读取异常';
  } finally {
    state.refreshing = false;
    if (icon) icon.classList.remove('spinning');
  }
}

function setupUIForPlatform() {
  if (platform === 'android') {
    $('platform-badge').textContent = 'Android 独立版';
    $('about-mode').textContent = 'Android 内置 Tailscale VpnService（免装官方 App）';
    $('android-vpn-card').classList.remove('hidden');
    $('android-enroll-panel').classList.remove('hidden');
  } else if (platform === 'ios') {
    $('platform-badge').textContent = 'iOS 轻量版';
    $('about-mode').textContent = 'iOS WKWebView 远控壳（配合官方 Tailscale）';
    $('ios-companion-card').classList.remove('hidden');
    $('ios-sync-panel').classList.remove('hidden');
  } else {
    $('platform-badge').textContent = 'Web PWA';
    $('about-mode').textContent = '移动端浏览器 / Safari PWA 模式';
    $('ios-companion-card').classList.remove('hidden');
    $('ios-sync-panel').classList.remove('hidden');
  }

  const hsCfg = loadHsSyncConfig();
  if (hsCfg.serverUrl) $('ios-hs-url').value = hsCfg.serverUrl;
  if (hsCfg.apiKey) $('ios-hs-apikey').value = hsCfg.apiKey;
  if (hsCfg.magicDnsSuffix) $('ios-hs-domain').value = hsCfg.magicDnsSuffix;
}

function setupEvents() {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
  });

  $('btn-theme').addEventListener('click', () => {
    applyTheme(document.documentElement.dataset.theme === 'light' ? 'dark' : 'light');
  });
  $('btn-refresh').addEventListener('click', () => refresh(true));
  $('device-search').addEventListener('input', renderDevices);
  $('filter-online-only').addEventListener('change', renderDevices);
  $('btn-alert-enroll').addEventListener('click', () => switchTab('tab-network'));

  // Android VPN & Enrollment Events
  $('btn-vpn-toggle').addEventListener('click', () => {
    if (platform !== 'android') return;
    try {
      if ($('btn-vpn-toggle').textContent.includes('断开')) {
        window.SyRemoteAndroid.disconnect();
        showToast('已断开内置 VPN');
      } else {
        window.SyRemoteAndroid.connect();
        showToast('正在拉起内置 VPN...');
      }
      setTimeout(() => refresh(true), 1200);
    } catch (err) {
      showToast(`操作失败: ${err}`);
    }
  });

  $('btn-smart-paste').addEventListener('click', async () => {
    try {
      const text = platform === 'android'
        ? window.SyRemoteAndroid.readClipboard()
        : await navigator.clipboard.readText();
      if (!text) {
        showToast('剪贴板为空');
        return;
      }
      const parsedRaw = platform === 'android' ? window.SyRemoteAndroid.parseEnrollJSON(text) : '{}';
      const parsed = JSON.parse(parsedRaw || '{}');
      if (parsed.loginServer) $('input-login-server').value = parsed.loginServer;
      if (parsed.authKey) $('input-auth-key').value = parsed.authKey;
      if (parsed.hostname) $('input-hostname').value = parsed.hostname;
      showToast(parsed.authKey || parsed.loginServer ? '已自动提取入网信息' : '未识别到有效邀请链接');
    } catch {
      showToast('读取剪贴板失败');
    }
  });

  $('btn-enroll').addEventListener('click', () => {
    if (platform !== 'android') return;
    const server = $('input-login-server').value.trim();
    const key = $('input-auth-key').value.trim();
    const host = $('input-hostname').value.trim();
    const fb = $('enroll-feedback');
    if (!key) {
      fb.textContent = '请粘贴预授权 Key 或一次性邀请链接';
      return;
    }
    fb.textContent = '正在向 Headscale 注册并拉起内置 VPN...';
    try {
      window.SyRemoteAndroid.enroll(server, key, host);
      $('input-auth-key').value = '';
      showToast('入网请求已提交，请同意系统 VPN 授权');
      switchTab('tab-devices');
      setTimeout(() => refresh(true), 2000);
    } catch (err) {
      fb.textContent = `入网失败: ${err}`;
    }
  });

  $('btn-disconnect').addEventListener('click', () => {
    if (platform !== 'android') return;
    window.SyRemoteAndroid.disconnect();
    showToast('已暂停内置 VPN 连接');
    setTimeout(() => refresh(true), 800);
  });

  $('btn-logout').addEventListener('click', () => {
    if (platform !== 'android') return;
    window.SyRemoteAndroid.logout();
    showToast('已退出网络并注销凭据');
    setTimeout(() => refresh(true), 1000);
  });

  // iOS / PWA Companion Events
  $('btn-open-tailscale').addEventListener('click', () => {
    if (platform === 'ios') {
      callIOS('openTailscaleApp', {}).catch(() => showToast('未检测到官方 Tailscale App，请先在 App Store 安装'));
    } else {
      window.location.href = 'tailscale://';
    }
  });

  $('btn-quick-add-host').addEventListener('click', () => switchTab('tab-network'));

  $('btn-save-host').addEventListener('click', async () => {
    const rawUrl = $('ios-host-url').value.trim();
    const name = $('ios-host-name').value.trim();
    const os = $('ios-host-os').value;
    const normalized = normalizeHostUrl(rawUrl);
    if (!normalized) {
      showToast('请输入有效的电脑控制链接或域名');
      return;
    }
    const list = loadSavedHosts();
    list.unshift({
      id: `manual_${Date.now()}`,
      url: normalized,
      name: name || new URL(normalized).hostname.split('.')[0],
      os,
    });
    saveSavedHosts(list);
    $('ios-host-url').value = '';
    $('ios-host-name').value = '';
    showToast('已保存电脑，正在探测在线状态...');
    switchTab('tab-devices');
    await refresh(true);
  });

  $('btn-save-hs-sync').addEventListener('click', async () => {
    const serverUrl = $('ios-hs-url').value.trim().replace(/\/+$/, '');
    const apiKey = $('ios-hs-apikey').value.trim();
    const magicDnsSuffix = $('ios-hs-domain').value.trim().replace(/^\.+|\.+$/g, '');
    saveHsSyncConfig({ serverUrl, apiKey, magicDnsSuffix });
    $('ios-sync-feedback').textContent = '正在同步 Headscale 节点...';
    await refresh(true);
    $('ios-sync-feedback').textContent = `同步完成，当前共 ${state.devices.length} 台设备`;
    switchTab('tab-devices');
  });

  $('btn-clear-hs-sync').addEventListener('click', () => {
    saveHsSyncConfig({ serverUrl: '', apiKey: '', magicDnsSuffix: '' });
    $('ios-hs-url').value = '';
    $('ios-hs-apikey').value = '';
    $('ios-hs-domain').value = '';
    $('ios-sync-feedback').textContent = '已清除 Headscale 自动同步配置';
    refresh(true);
  });

  // Detail Sheet Events
  const dialog = $('detail-dialog');
  $('detail-close').addEventListener('click', () => dialog.close());
  dialog.addEventListener('click', (e) => {
    if (e.target === dialog) dialog.close();
  });

  $('detail-connect-btn').addEventListener('click', () => {
    const dev = state.selectedDevice;
    dialog.close();
    if (dev) openRemoteDesktop(dev);
  });

  $('detail-delete-btn').addEventListener('click', () => {
    const dev = state.selectedDevice;
    if (!dev) return;
    const next = loadSavedHosts().filter((h) => h.id !== dev.id && normalizeHostUrl(h.url) !== normalizeHostUrl(dev.url));
    saveSavedHosts(next);
    dialog.close();
    showToast('已移除保存的电脑');
    refresh(true);
  });

  $('detail-exit-btn').addEventListener('click', () => {
    const dev = state.selectedDevice;
    if (!dev || platform !== 'android') return;
    const isCur = state.config && state.config.exitNode &&
      (state.config.exitNode === dev.dnsName || state.config.exitNode === dev.ipv4);
    window.SyRemoteAndroid.setExitNode(isCur ? '' : (dev.dnsName || dev.ipv4));
    dialog.close();
    showToast(isCur ? '已取消出口节点' : `已将 ${dev.hostName} 设为出口节点`);
    setTimeout(() => refresh(true), 1000);
  });
}

window.__syremoteRefresh = () => refresh(true);

function init() {
  initTheme();
  setupUIForPlatform();
  setupEvents();
  refresh(true);
  setInterval(() => {
    if (!document.hidden && platform === 'android') {
      refresh(false);
    }
  }, 5000);
}

window.addEventListener('DOMContentLoaded', init);
