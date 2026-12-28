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
const ACCOUNT_KEY = 'syremote-mobile-account-v1';
const RECENT_PARTNERS_KEY = 'syremote-mobile-recent-partners-v1';
const IOS_HELPER_NODE_KEY = 'syremote-ios-helper-node-id';
const SVG_NS = 'http://www.w3.org/2000/svg';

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

// Async callback bridge for iOS WKScriptMessageHandler & Android async bridge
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
    }, 18000);
  });
}

function callAndroidAsync(methodName, ...args) {
  return new Promise((resolve, reject) => {
    const id = `and_${iosSeq++}`;
    iosPending.set(id, { resolve, reject });
    try {
      window.SyRemoteAndroid[methodName](id, ...args);
    } catch (err) {
      iosPending.delete(id);
      reject(err);
    }
    setTimeout(() => {
      if (iosPending.has(id)) {
        iosPending.delete(id);
        reject(new Error('Android bridge timeout'));
      }
    }, 18000);
  });
}

const state = {
  devices: [],
  selfNode: null,
  config: {},
  quota: null,
  vpnActive: false,
  refreshing: false,
  offlineOpen: false,
  selectedDevice: null,
  account: {
    loggedIn: false,
    serverUrl: '',
    token: '',
    username: '',
    displayName: '',
    plan: 'free',
    isAdmin: false,
    headscaleUserId: 0,
    devicesCount: 0,
  },
  accountDevices: [],
  assistGrants: [],
  authMode: 'login',
  assistTargetPartnerId: '',
};

function isProEnabled() {
  return Boolean(state.account && state.account.loggedIn && state.account.plan === 'pro');
}

function applyProVisibility() {
  document.querySelectorAll('[data-pro-feature="true"]').forEach((el) => {
    el.hidden = !isProEnabled();
  });
}

async function callSyRemoteAPI(method, apiPath, bodyObj = null, overrideServerUrl = '') {
  const serverUrl = (overrideServerUrl || (state.account && state.account.serverUrl) || '').trim().replace(/\/+$/, '');
  const token = (state.account && state.account.token) || '';
  const bodyJson = bodyObj ? JSON.stringify(bodyObj) : '';

  if (!serverUrl) {
    throw new Error('请先填写控制服务器地址');
  }

  let env;
  if (platform === 'android' && window.SyRemoteAndroid && typeof window.SyRemoteAndroid.accountApiAsync === 'function') {
    env = await callAndroidAsync('accountApiAsync', method, serverUrl, apiPath, token, bodyJson);
  } else if (platform === 'ios') {
    env = await callIOS('syremoteApi', { method, serverUrl, path: apiPath, token, bodyJson });
  } else {
    const headers = { Accept: 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (bodyJson && method !== 'GET') headers['Content-Type'] = 'application/json';
    const resp = await fetch(`${serverUrl}/syremote/api${apiPath}`, {
      method,
      headers,
      body: bodyJson && method !== 'GET' ? bodyJson : undefined,
    });
    const parsed = await resp.json().catch(() => ({}));
    env = resp.ok
      ? { ok: true, status: resp.status, data: parsed }
      : { ok: false, status: resp.status, error: parsed.error || `HTTP ${resp.status}`, errorCode: parsed.errorCode || 'HTTP_ERROR' };
  }

  if (typeof env === 'string') {
    try {
      env = JSON.parse(env);
    } catch {
      env = { ok: false, error: env };
    }
  }
  if (!env || !env.ok) {
    const err = new Error((env && env.error) || '请求失败');
    err.code = (env && env.errorCode) || 'ERROR';
    err.status = (env && env.status) || 0;
    throw err;
  }
  return env.data || {};
}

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
  if (targetId === 'tab-assist') {
    renderAssistTab();
    if (state.account && state.account.loggedIn) {
      loadAssistGrants();
    }
  }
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

  const owned = findOwnedAccountDevice(device);
  const canManageAccount = Boolean(state.account && state.account.loggedIn && owned);
  $('detail-connect-btn').classList.toggle('hidden', !reachable);
  $('detail-rename-btn').classList.toggle('hidden', !canManageAccount);
  $('detail-delete-btn').classList.toggle('hidden', !(device.manualSaved || canManageAccount));

  const showExit = isProEnabled() && platform === 'android' && Boolean(device.exitNodeOption && device.online);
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
  const showAll = isProEnabled() && $('filter-online-only').checked;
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
  state.selfNode = self || null;
  const running = Boolean(res.ok);
  $('status-dot').className = `status-dot ${running ? 'dot-green' : 'dot-yellow'}`;
  $('status-text').textContent = running
    ? `${(self && self.hostName) || '本机'} · 内置 VPN 运行中`
    : '未入网或 VPN 未启动';

  $('android-self-name').textContent = (self && self.hostName) || '未入网';
  $('android-self-ip').textContent = (self && self.ipv4)
    ? `${self.ipv4} · ${self.dnsName || ''}`
    : '请在底部「账号」登录自动入网';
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

  if (state.account && state.account.loggedIn) {
    try {
      const data = await callSyRemoteAPI('GET', '/devices');
      if (Array.isArray(data.devices)) {
        state.accountDevices = data.devices;
        state.account.devicesCount = data.devices.length;
        renderAccountCard();
        renderIOSHelperNodeSelector();
        synced = data.devices.map((d) => ({
          id: String(d.id),
          hostName: d.givenName || d.hostname || '未命名设备',
          dnsName: d.dnsName || '',
          os: 'windows',
          ipv4: '',
          online: Boolean(d.online),
          accountDevice: true,
        }));
      }
    } catch (err) {
      console.warn('account /devices sync failed:', err);
    }
  } else if (platform === 'ios' && hsCfg.serverUrl && hsCfg.apiKey) {
    try {
      const nodes = await callIOS('fetchHeadscaleNodes', hsCfg);
      if (Array.isArray(nodes)) {
        synced = nodes;
      }
    } catch (err) {
      $('ios-sync-feedback').textContent = `同步失败: ${err.message}`;
    }
  }

  // Merge manual saved hosts + synced nodes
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
        return { ...item, probe: { reachable: false, url: item.url, activeSessions: 0 } };
      }
      const probe = await probeHostOnIOSOrPWA(item);
      const isReachable = Boolean(probe && probe.reachable);
      return {
        ...item,
        online: item.manualSaved ? isReachable : Boolean(item.online),
        probe: {
          reachable: isReachable,
          url: (probe && probe.url) || item.url,
          activeSessions: Number(probe && probe.activeSessions) || 0,
        },
      };
    }),
  );

  state.devices = probed;
  const onlineCount = probed.filter((d) => d.online && d.probe && d.probe.reachable).length;
  $('online-count').textContent = String(onlineCount);
  $('status-dot').className = `status-dot ${onlineCount > 0 ? 'dot-green' : 'dot-yellow'}`;
  $('status-text').textContent = onlineCount > 0
    ? `${onlineCount} 台电脑可远程控制`
    : (state.account && state.account.loggedIn ? '请开启官方 Tailscale 并确保目标电脑允许被控' : '请前往「账号」登录或添加电脑');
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

  $('detail-rename-btn').addEventListener('click', () => {
    const dev = state.selectedDevice;
    const owned = findOwnedAccountDevice(dev);
    if (!owned) return;
    dialog.close();
    const dlg = $('rename-dialog');
    dlg.dataset.nodeId = String(owned.id);
    $('mobile-rename-input').value = owned.givenName || dev.hostName || '';
    $('mobile-rename-error').classList.add('hidden');
    dlg.showModal();
  });

  $('detail-delete-btn').addEventListener('click', async () => {
    const dev = state.selectedDevice;
    if (!dev) return;
    if (dev.manualSaved) {
      const next = loadSavedHosts().filter((h) => h.id !== dev.id && normalizeHostUrl(h.url) !== normalizeHostUrl(dev.url));
      saveSavedHosts(next);
      dialog.close();
      showToast('已移除保存的电脑');
      refresh(true);
      return;
    }
    const owned = findOwnedAccountDevice(dev);
    if (!owned) return;
    dialog.close();
    try {
      await callSyRemoteAPI('DELETE', `/devices/${owned.id}`);
      showToast('已从账号分组中移除该设备');
      await refreshAccountDevices();
      await refresh(true);
    } catch (err) {
      showToast(`移除失败: ${err.message}`);
    }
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

  setupAccountAndAssistEvents();
}

// --- Multi-User Account, Device Management & Cross-User Remote Assistance (v0.3.1) ---

function formatPartnerId(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length !== 9) return digits || '--- --- ---';
  return `${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6, 9)}`;
}

function formatRemaining(isoStr) {
  if (!isoStr) return '';
  const ms = Date.parse(isoStr) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return '即将过期';
  const mins = Math.ceil(ms / 60000);
  if (mins >= 60) {
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return m > 0 ? `剩余 ${h} 小时 ${m} 分钟` : `剩余 ${h} 小时`;
  }
  return `剩余 ${mins} 分钟`;
}

function loadSavedAccount() {
  try {
    const raw = localStorage.getItem(ACCOUNT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && parsed.token && parsed.serverUrl) return parsed;
  } catch {
    // ignore
  }
  return null;
}

function saveAccount(acc) {
  try {
    localStorage.setItem(ACCOUNT_KEY, JSON.stringify(acc));
  } catch {
    // ignore
  }
}

function clearSavedAccount() {
  try {
    localStorage.removeItem(ACCOUNT_KEY);
  } catch {
    // ignore
  }
}

function loadRecentPartners() {
  try {
    const raw = localStorage.getItem(RECENT_PARTNERS_KEY);
    const list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function saveRecentPartners(list) {
  try {
    localStorage.setItem(RECENT_PARTNERS_KEY, JSON.stringify(list.slice(0, 8)));
  } catch {
    // ignore
  }
}

function recordRecentPartner(partnerId, label) {
  const digits = String(partnerId || '').replace(/\D/g, '');
  if (digits.length !== 9) return;
  const list = loadRecentPartners().filter((p) => p.partnerId !== digits);
  list.unshift({ partnerId: digits, label: String(label || '').trim() });
  saveRecentPartners(list);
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

function renderAccountCard() {
  const acc = state.account || {};
  const loggedIn = Boolean(acc.loggedIn);
  $('mobile-account-badge').textContent = loggedIn ? (acc.plan === 'pro' ? 'Pro' : '已登录') : '未登录';
  $('mobile-account-logged-out').classList.toggle('hidden', loggedIn);
  $('mobile-account-logged-in').classList.toggle('hidden', !loggedIn);
  if (loggedIn) {
    $('mobile-account-user').textContent = acc.displayName && acc.displayName !== acc.username
      ? `${acc.displayName} (@${acc.username})`
      : acc.username;
    $('mobile-account-plan').textContent = acc.plan === 'pro' ? 'Pro 专业版' : '免费版';
    $('mobile-account-devcount').textContent = `${acc.devicesCount || state.accountDevices.length || 0} 台`;
  }
  applyProVisibility();
  renderAssistTab();
}

function renderIOSHelperNodeSelector() {
  const card = $('ios-helper-node-card');
  const select = $('ios-helper-node-select');
  if (platform === 'android' || !state.account || !state.account.loggedIn) {
    card.classList.add('hidden');
    return;
  }
  card.classList.remove('hidden');
  const devices = Array.isArray(state.accountDevices) ? state.accountDevices : [];
  if (!devices.length) {
    select.replaceChildren(new Option('暂无可用设备节点（请先在官方 Tailscale 登录此账号）', ''));
    return;
  }
  const savedId = (() => {
    try { return localStorage.getItem(IOS_HELPER_NODE_KEY) || ''; } catch { return ''; }
  })();
  let selectedId = savedId;
  if (!devices.some((d) => String(d.id) === selectedId)) {
    const mobileGuess = devices.find((d) => /iphone|ipad|ios|mobile|phone/i.test(`${d.givenName || ''} ${d.hostname || ''}`));
    selectedId = String((mobileGuess || devices[0]).id);
    try { localStorage.setItem(IOS_HELPER_NODE_KEY, selectedId); } catch { /* ignore */ }
  }
  const opts = devices.map((d) => {
    const label = `${d.givenName || d.hostname || '设备'}${d.online ? '（在线）' : '（离线）'}`;
    return new Option(label, String(d.id), false, String(d.id) === selectedId);
  });
  select.replaceChildren(...opts);
}

function setMobileAuthMode(mode) {
  state.authMode = mode === 'register' ? 'register' : 'login';
  const isReg = state.authMode === 'register';
  $('mobile-auth-tab-login').classList.toggle('active', !isReg);
  $('mobile-auth-tab-login').setAttribute('aria-selected', !isReg ? 'true' : 'false');
  $('mobile-auth-tab-register').classList.toggle('active', isReg);
  $('mobile-auth-tab-register').setAttribute('aria-selected', isReg ? 'true' : 'false');
  $('mobile-auth-displayname-group').classList.toggle('hidden', !isReg);
  $('mobile-auth-invite-group').classList.toggle('hidden', !isReg);
  $('mobile-auth-password').autocomplete = isReg ? 'new-password' : 'current-password';
  $('btn-mobile-auth-submit').textContent = isReg
    ? (platform === 'android' ? '注册并自动入网' : '注册并同步设备')
    : (platform === 'android' ? '登录并自动入网' : '登录并同步设备');
  $('mobile-auth-error').classList.add('hidden');
}

async function refreshAccountDevices() {
  if (!state.account || !state.account.loggedIn) return;
  try {
    const data = await callSyRemoteAPI('GET', '/devices');
    if (Array.isArray(data.devices)) {
      state.accountDevices = data.devices;
      state.account.devicesCount = data.devices.length;
      renderAccountCard();
      renderIOSHelperNodeSelector();
    }
  } catch {
    // ignore transient offline error
  }
}

async function autoEnrollAndroidWithAccount() {
  if (platform !== 'android' || !state.account || !state.account.loggedIn) return;
  const ek = await callSyRemoteAPI('POST', '/devices/enroll');
  const hostname = ($('input-hostname') && $('input-hostname').value.trim()) || '';
  window.SyRemoteAndroid.enroll(ek.loginServer || state.account.serverUrl, ek.authKey, hostname);
  showToast('已自动签发入网凭据，请同意系统 VPN 授权');
  setTimeout(() => refresh(true), 2200);
}

async function initAccountSession() {
  const saved = loadSavedAccount();
  if (!saved) {
    renderAccountCard();
    return;
  }
  state.account = { ...saved, loggedIn: true };
  if (saved.serverUrl && !$('mobile-auth-server').value) {
    $('mobile-auth-server').value = saved.serverUrl;
  }
  renderAccountCard();
  try {
    const res = await callSyRemoteAPI('GET', '/auth/me');
    if (res && res.account) {
      state.account = {
        ...state.account,
        loggedIn: true,
        username: res.account.username,
        displayName: res.account.displayName || res.account.username,
        plan: res.account.plan || 'free',
        isAdmin: Boolean(res.account.isAdmin),
        headscaleUserId: Number(res.account.headscaleUserId) || 0,
        devicesCount: Number(res.account.devicesCount) || 0,
      };
      saveAccount(state.account);
      renderAccountCard();
    }
    await refreshAccountDevices();
    await loadAssistGrants();
  } catch (err) {
    if (err && err.status === 401) {
      clearSavedAccount();
      state.account = { loggedIn: false };
      renderAccountCard();
    }
  }
}

function updateAssistTabBadge(count) {
  const badge = $('assist-tab-badge');
  const n = Number(count) || 0;
  badge.textContent = String(n);
  badge.classList.toggle('hidden', n <= 0);
}

function renderAssistTab() {
  const loggedIn = Boolean(state.account && state.account.loggedIn);
  $('mobile-assist-gate').classList.toggle('hidden', loggedIn);
  $('mobile-assist-workspace').classList.toggle('hidden', !loggedIn);
  if (!loggedIn) {
    updateAssistTabBadge(0);
    return;
  }

  renderIOSHelperNodeSelector();

  // Render Recent Partners
  const recents = loadRecentPartners();
  $('mobile-assist-recent-block').classList.toggle('hidden', recents.length === 0);
  const recentList = $('mobile-assist-recent-list');
  if (recents.length > 0) {
    const nodes = recents.map((item) => {
      const chip = document.createElement('span');
      chip.className = 'recent-chip';

      const main = document.createElement('button');
      main.type = 'button';
      main.className = 'recent-chip-main';
      main.textContent = item.label && item.label !== item.partnerId
        ? `${item.partnerId} · ${item.label}`
        : item.partnerId;
      main.addEventListener('click', () => {
        $('mobile-assist-partner-id').value = formatPartnerId(item.partnerId);
        openMobileAssistCodeDialog(item.partnerId);
      });

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'recent-chip-del';
      del.textContent = '×';
      del.setAttribute('aria-label', `移除 ${item.partnerId}`);
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        saveRecentPartners(loadRecentPartners().filter((p) => p.partnerId !== item.partnerId));
        renderAssistTab();
      });

      chip.append(main, del);
      return chip;
    });
    recentList.replaceChildren(...nodes);
  } else {
    recentList.replaceChildren();
  }

  // Render Active Temporary Grants
  const grants = Array.isArray(state.assistGrants) ? state.assistGrants : [];
  updateAssistTabBadge(grants.length);
  $('mobile-assist-grants-card').classList.toggle('hidden', grants.length === 0);
  $('mobile-assist-grants-count').textContent = `${grants.length} 个活跃`;
  const grantsList = $('mobile-assist-grants-list');

  if (grants.length > 0) {
    const rows = grants.map((g) => {
      const row = document.createElement('div');
      row.className = 'assist-grant-item';

      const info = document.createElement('div');
      info.className = 'assist-grant-info';
      const title = document.createElement('div');
      title.className = 'assist-grant-title';
      title.textContent = `${g.direction === 'incoming' ? '对方协助' : '正在协助'} · ${g.peerName || '远端电脑'}`;
      const sub = document.createElement('div');
      sub.className = 'assist-grant-sub';
      const parts = [];
      if (g.peerPartnerId) parts.push(`ID ${formatPartnerId(g.peerPartnerId)}`);
      const rem = formatRemaining(g.expiresAt);
      if (rem) parts.push(rem);
      sub.textContent = parts.join(' · ');
      info.append(title, sub);

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'btn btn-danger btn-sm';
      btn.textContent = '断开协助';
      btn.addEventListener('click', async () => {
        btn.disabled = true;
        try {
          await callSyRemoteAPI('DELETE', `/assist/grants/${g.id}`);
          showToast('已断开协助连接');
          await loadAssistGrants();
          await refresh(true);
        } catch (err) {
          showToast(`断开失败: ${err.message}`);
          btn.disabled = false;
        }
      });

      row.append(info, btn);
      return row;
    });
    grantsList.replaceChildren(...rows);
  } else {
    grantsList.replaceChildren();
  }
}

async function loadAssistGrants() {
  if (!state.account || !state.account.loggedIn) return;
  try {
    const data = await callSyRemoteAPI('GET', '/assist/grants');
    state.assistGrants = Array.isArray(data.grants) ? data.grants : [];
    renderAssistTab();
  } catch {
    // ignore transient offline error
  }
}

function openMobileAssistCodeDialog(rawPartnerId) {
  const digits = String(rawPartnerId || '').replace(/\D/g, '');
  if (digits.length !== 9) {
    showToast('请输入完整的 9 位伙伴 ID');
    $('mobile-assist-partner-id').focus();
    return;
  }
  state.assistTargetPartnerId = digits;
  $('assist-code-sub').textContent = `正在对 ${formatPartnerId(digits)} 发起远程协助`;
  const input = $('mobile-assist-code-input');
  input.value = '';
  input.type = 'password';
  input.classList.remove('is-error');
  $('mobile-assist-code-error').classList.add('hidden');
  const dlg = $('assist-code-dialog');
  if (!dlg.open) dlg.showModal();
  input.focus();
}

function resolveMobileHelperIdentity() {
  if (platform === 'android') {
    const self = state.selfNode;
    if (!self) {
      throw new Error('请先在「账号」完成 Android 内置 VPN 入网');
    }
    return {
      helperNodeId: Number(self.id) || 0,
      helperNodeKey: self.publicKey || '',
    };
  }
  const selVal = Number(($('ios-helper-node-select') && $('ios-helper-node-select').value) || 0);
  if (!selVal) {
    throw new Error('请先在上方选择本台 iPhone / iPad 在账号中对应的 Tailscale 节点');
  }
  return { helperNodeId: selVal, helperNodeKey: '' };
}

function setupAccountAndAssistEvents() {
  $('btn-assist-go-login').addEventListener('click', () => switchTab('tab-network'));
  $('mobile-auth-tab-login').addEventListener('click', () => setMobileAuthMode('login'));
  $('mobile-auth-tab-register').addEventListener('click', async () => {
    setMobileAuthMode('register');
    const srv = $('mobile-auth-server').value.trim();
    if (srv.startsWith('http')) {
      try {
        const h = await callSyRemoteAPI('GET', '/health', null, srv);
        $('mobile-auth-invite-label').textContent = h && h.requireInviteCode ? '邀请码（必填）' : '邀请码（可选）';
      } catch { /* ignore */ }
    }
  });

  $('btn-mobile-auth-submit').addEventListener('click', async () => {
    const serverUrl = $('mobile-auth-server').value.trim().replace(/\/+$/, '');
    const username = $('mobile-auth-username').value.trim();
    const password = $('mobile-auth-password').value;
    const displayName = $('mobile-auth-displayname').value.trim();
    const inviteCode = $('mobile-auth-invite').value.trim();
    const errEl = $('mobile-auth-error');
    const btn = $('btn-mobile-auth-submit');

    errEl.classList.add('hidden');
    if (!serverUrl || !username || !password) {
      errEl.textContent = '请完整填写服务器地址、用户名和密码';
      errEl.classList.remove('hidden');
      return;
    }

    btn.disabled = true;
    btn.textContent = state.authMode === 'register' ? '正在注册...' : '正在登录...';
    try {
      const path = state.authMode === 'register' ? '/auth/register' : '/auth/login';
      const body = state.authMode === 'register'
        ? { username, password, displayName, inviteCode }
        : { username, password };
      const res = await callSyRemoteAPI('POST', path, body, serverUrl);
      state.account = {
        loggedIn: true,
        serverUrl,
        token: res.token,
        username: res.account.username,
        displayName: res.account.displayName || res.account.username,
        plan: res.account.plan || 'free',
        isAdmin: Boolean(res.account.isAdmin),
        headscaleUserId: Number(res.account.headscaleUserId) || 0,
        devicesCount: Number(res.account.devicesCount) || 0,
      };
      saveAccount(state.account);
      $('mobile-auth-password').value = '';
      renderAccountCard();

      if (platform === 'android') {
        await autoEnrollAndroidWithAccount();
      } else {
        showToast(`登录成功，正在同步 ${state.account.displayName} 的设备...`);
      }
      await refreshAccountDevices();
      await loadAssistGrants();
      await refresh(true);
      switchTab('tab-devices');
    } catch (err) {
      errEl.textContent = err.message || '认证失败';
      errEl.classList.remove('hidden');
    } finally {
      btn.disabled = false;
      setMobileAuthMode(state.authMode);
    }
  });

  $('btn-mobile-account-enroll').addEventListener('click', async () => {
    try {
      if (platform === 'android') {
        await autoEnrollAndroidWithAccount();
      } else {
        await refreshAccountDevices();
        await refresh(true);
        showToast('已重新同步账号下的隔离设备列表');
      }
    } catch (err) {
      showToast(`同步失败: ${err.message}`);
    }
  });

  $('btn-mobile-account-logout').addEventListener('click', () => {
    clearSavedAccount();
    state.account = { loggedIn: false };
    state.accountDevices = [];
    state.assistGrants = [];
    if (platform === 'android') {
      try { window.SyRemoteAndroid.logout(); } catch { /* ignore */ }
    }
    renderAccountCard();
    refresh(true);
    showToast('已退出账号');
  });

  $('ios-helper-node-select').addEventListener('change', (e) => {
    try { localStorage.setItem(IOS_HELPER_NODE_KEY, e.target.value); } catch { /* ignore */ }
  });

  // Partner ID input auto-spacing
  const partnerInput = $('mobile-assist-partner-id');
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
  $('btn-mobile-assist-connect').addEventListener('click', () => openMobileAssistCodeDialog(partnerInput.value));
  $('btn-mobile-clear-recent').addEventListener('click', () => {
    saveRecentPartners([]);
    renderAssistTab();
    showToast('已清除最近连接记录');
  });

  // Verification Code Sheet ("输入设备验证码")
  const codeDlg = $('assist-code-dialog');
  $('assist-code-close').addEventListener('click', () => codeDlg.close());
  $('assist-code-cancel').addEventListener('click', () => codeDlg.close());
  $('btn-mobile-code-eye').addEventListener('click', () => {
    const inp = $('mobile-assist-code-input');
    inp.type = inp.type === 'password' ? 'text' : 'password';
  });

  $('assist-code-submit').addEventListener('click', async () => {
    const codeInput = $('mobile-assist-code-input');
    const errEl = $('mobile-assist-code-error');
    const submitBtn = $('assist-code-submit');
    const code = codeInput.value.trim();
    if (!code) {
      codeInput.classList.add('is-error');
      errEl.textContent = '请输入设备验证码';
      errEl.classList.remove('hidden');
      return;
    }

    let helper;
    try {
      helper = resolveMobileHelperIdentity();
    } catch (err) {
      codeInput.classList.add('is-error');
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
      return;
    }

    codeInput.classList.remove('is-error');
    errEl.classList.add('hidden');
    submitBtn.disabled = true;
    submitBtn.textContent = '正在建立加密通道...';
    try {
      const resp = await callSyRemoteAPI('POST', '/assist/connect', {
        helperNodeId: helper.helperNodeId,
        helperNodeKey: helper.helperNodeKey,
        partnerId: state.assistTargetPartnerId,
        code,
      });
      const target = resp.target || {};
      const label = target.givenName || target.name || target.partnerId || state.assistTargetPartnerId;
      recordRecentPartner(target.partnerId || state.assistTargetPartnerId, label);
      codeDlg.close();
      showToast(`协助通道已建立，正在探测 ${label}...`, 4000);
      await loadAssistGrants();

      const fallbackUrl = (Array.isArray(target.urls) && target.urls[0])
        || (target.dnsName ? `https://${target.dnsName}/` : '');
      let finalUrl = fallbackUrl;

      if (platform === 'android' && window.SyRemoteAndroid && typeof window.SyRemoteAndroid.waitAssistTargetAsync === 'function') {
        try {
          const probeRes = await callAndroidAsync(
            'waitAssistTargetAsync',
            String(target.nodeId || ''),
            target.dnsName || '',
            fallbackUrl,
          );
          if (probeRes && probeRes.url) finalUrl = probeRes.url;
        } catch { /* fallback to fallbackUrl */ }
      } else if (platform === 'ios' && fallbackUrl) {
        for (let i = 0; i < 6; i += 1) {
          const pr = await probeHostOnIOSOrPWA({ url: fallbackUrl, dnsName: target.dnsName });
          if (pr && pr.reachable && pr.url) {
            finalUrl = pr.url;
            break;
          }
          await new Promise((r) => setTimeout(r, 900));
        }
      }

      if (finalUrl) {
        openRemoteDesktop({
          hostName: `协助 · ${label}`,
          dnsName: target.dnsName || '',
          online: true,
          probe: { reachable: true, url: finalUrl },
        });
      } else {
        showToast('通道已建立，但未获取到对方远程桌面地址');
      }
    } catch (err) {
      codeInput.classList.add('is-error');
      errEl.textContent = (err && err.message) || '验证码错误，请重新输入';
      errEl.classList.remove('hidden');
      codeInput.select();
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = '连接';
    }
  });

  // Rename Device Sheet
  const renameDlg = $('rename-dialog');
  $('rename-close').addEventListener('click', () => renameDlg.close());
  $('rename-cancel').addEventListener('click', () => renameDlg.close());
  $('rename-save').addEventListener('click', async () => {
    const nodeId = Number(renameDlg.dataset.nodeId || 0);
    const name = $('mobile-rename-input').value.trim();
    const errEl = $('mobile-rename-error');
    if (!nodeId || !name) {
      errEl.textContent = '请输入有效的设备名称';
      errEl.classList.remove('hidden');
      return;
    }
    errEl.classList.add('hidden');
    const saveBtn = $('rename-save');
    saveBtn.disabled = true;
    try {
      await callSyRemoteAPI('PATCH', `/devices/${nodeId}`, { name });
      renameDlg.close();
      showToast(`已重命名为 ${name}`);
      await refreshAccountDevices();
      await refresh(true);
    } catch (err) {
      errEl.textContent = err.message || '重命名失败';
      errEl.classList.remove('hidden');
    } finally {
      saveBtn.disabled = false;
    }
  });
}

window.__syremoteRefresh = () => refresh(true);

async function init() {
  initTheme();
  setupUIForPlatform();
  setupEvents();
  await initAccountSession();
  await refresh(true);
  setInterval(() => {
    if (!document.hidden && platform === 'android') {
      refresh(false);
    }
  }, 5000);
}

window.addEventListener('DOMContentLoaded', init);
