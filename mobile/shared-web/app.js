'use strict';

/**
 * SyRemote Mobile Shared Frontend (Android / iOS / PWA)
 * - Clean task-first UI aligned with SyRemote desktop design language.
 * - Preserves all native bridge contracts, account sync, invite enrollment, and remote assist flows.
 */

const $ = (id) => document.getElementById(id);
const THEME_KEY = 'syremote-mobile-theme';
const SAVED_HOSTS_KEY = 'syremote-ios-hosts';
const HS_SYNC_KEY = 'syremote-ios-hs-sync';
const ACCOUNT_KEY = 'syremote-mobile-account-v1';
const RECENT_PARTNERS_KEY_V2_PREFIX = 'syremote-mobile-recent-partners-v2:';
const VPN_OFFERED_KEY = 'syremote-vpn-offered-v1';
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
const nativePending = new Map();
let nativeSeq = 1;

window.__syremoteNativeResolve = function (id, ok, payload) {
  const entry = nativePending.get(id);
  if (!entry) return;
  nativePending.delete(id);
  if (ok) entry.resolve(payload);
  else entry.reject(new Error(String(payload || 'native error')));
};

function callIOS(action, payload = {}) {
  return new Promise((resolve, reject) => {
    const id = `req_${nativeSeq++}`;
    nativePending.set(id, { resolve, reject });
    try {
      window.webkit.messageHandlers.syremote.postMessage({ id, action, payload });
    } catch (err) {
      nativePending.delete(id);
      reject(err);
    }
    setTimeout(() => {
      if (nativePending.has(id)) {
        nativePending.delete(id);
        reject(new Error('iOS 原生桥接超时'));
      }
    }, 18000);
  });
}

function callAndroidAsync(methodName, ...args) {
  const vpn = methodName === 'prepareVpnWithOp' || methodName === 'enrollWithOp' || methodName === 'connectWithOp';
  return new Promise((resolve, reject) => {
    const id = `and_${nativeSeq++}`;
    nativePending.set(id, { resolve, reject });
    try {
      window.SyRemoteAndroid[methodName](id, ...args);
    } catch (err) {
      nativePending.delete(id);
      reject(err);
    }
    setTimeout(() => {
      if (nativePending.has(id)) {
        nativePending.delete(id);
        if (vpn) window.SyRemoteAndroid.cancelVpnOp?.(id);
        reject(new Error('Android 原生桥接超时'));
      }
    }, vpn ? 90000 : 18000);
  });
}

const state = {
  contextEpoch: 1,
  activeRefreshEpoch: 0,
  devices: [],
  selfNode: null,
  config: {},
  quota: null,
  vpnRunning: false,
  vpnError: '',
  syncError: '',
  resumeVpn: false,
  vpnBusy: false,
  vpnPending: false,
  vpnBackend: '',
  vpnEvents: [],
  refreshing: false,
  offlineOpen: false,
  selectedDevice: null,
  exitEdit: null,
  exitBusy: false,
  refreshAfterExit: false,
  themeChoice: 'system',
  currentTab: 'tab-devices',
  meSub: null,
  editAuthServer: false,
  confirmOpen: false,
  loggedOutThisSession: false,
  account: {
    loggedIn: false,
    serverUrl: '',
    token: '',
    expiresAt: '',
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
  pendingAssistAfterNodePick: false,
};

// Thin adapter aligning shared web actions with real Android/iOS native bridge contracts (R02)
const nativeBridge = {
  openRemoteViewer(url, title) {
    if (platform === 'android') {
      if (window.SyRemoteAndroid && typeof window.SyRemoteAndroid.openRemoteViewer === 'function') {
        window.SyRemoteAndroid.openRemoteViewer(url, title);
        return Promise.resolve({ opened: true });
      }
      return Promise.reject(new Error('当前 Android 客户端缺少原生远控查看器'));
    }
    if (platform === 'ios') {
      return callIOS('openRemoteViewer', { url, title });
    }
    window.open(url, '_blank', 'noopener');
    return Promise.resolve({ opened: true, external: true });
  },
  openTailscaleApp() {
    if (platform === 'ios') {
      return callIOS('openTailscaleApp');
    }
    return Promise.reject(new Error('当前平台不支持唤起外部 Tailscale'));
  },
  requestDevicesAsync() {
    if (window.SyRemoteAndroid && typeof window.SyRemoteAndroid.requestDevicesAsync === 'function') {
      return callAndroidAsync('requestDevicesAsync').then((raw) => (typeof raw === 'string' ? JSON.parse(raw || '{}') : raw));
    }
    return Promise.resolve(JSON.parse(window.SyRemoteAndroid.getDevicesJSON() || '{}'));
  },
  waitAssistTargetAsync(targetNodeId, targetDnsName, fallbackUrl) {
    if (window.SyRemoteAndroid && typeof window.SyRemoteAndroid.waitAssistTargetAsync === 'function') {
      return callAndroidAsync('waitAssistTargetAsync', String(targetNodeId || ''), String(targetDnsName || ''), String(fallbackUrl || ''))
        .then((raw) => (typeof raw === 'string' ? JSON.parse(raw || '{}') : raw));
    }
    return Promise.resolve({ reachable: false, url: fallbackUrl || '' });
  },
};

function openMobileForcePasswordDialog(prefillCurrent = '') {
  const dlg = $('mobile-force-password-dialog');
  if (!dlg) return;
  $('mobile-force-current-password').value = prefillCurrent || '';
  $('mobile-force-new-password').value = '';
  $('mobile-force-confirm-password').value = '';
  $('mobile-force-password-error').hidden = true;
  if (!dlg.open) dlg.showModal();
}

function parseAuthResponse(data) {
  if (!data || typeof data !== 'object') {
    throw new Error('登录响应格式无效');
  }
  const token = typeof data.token === 'string' ? data.token.trim() : '';
  const account = data.account && typeof data.account === 'object' ? data.account : null;
  if (!token || !account || typeof account.username !== 'string' || !account.username.trim()) {
    throw new Error('服务器返回缺少必要的账号凭据字段');
  }
  return {
    token,
    expiresAt: typeof data.expiresAt === 'string' ? data.expiresAt : '',
    username: account.username.trim(),
    displayName: (account.displayName || account.username).trim(),
    plan: account.plan || 'free',
    isAdmin: Boolean(account.isAdmin),
    mustChangePassword: Boolean(account.mustChangePassword),
    headscaleUserId: Number(account.headscaleUserId) || 0,
    devicesCount: Number(account.devicesCount) || 0,
  };
}

function getActiveAssistGrants(list = state.assistGrants) {
  const now = Date.now();
  return (Array.isArray(list) ? list : []).filter((g) => {
    if (!g || !g.expiresAt) return false;
    const ts = Date.parse(g.expiresAt);
    return Number.isFinite(ts) && ts > now;
  });
}

let assistExpiryTimer = null;
function scheduleAssistGrantExpiry(list = state.assistGrants) {
  if (assistExpiryTimer) {
    clearTimeout(assistExpiryTimer);
    assistExpiryTimer = null;
  }
  const active = getActiveAssistGrants(list);
  if (!active.length) return;
  const now = Date.now();
  const nextExpiry = Math.min(...active.map((g) => Date.parse(g.expiresAt)));
  const delay = Math.min(60 * 60 * 1000, Math.max(250, nextExpiry - now + 50));
  assistExpiryTimer = setTimeout(() => {
    assistExpiryTimer = null;
    renderAssistTab();
    if (state.account.loggedIn) loadAssistGrants();
  }, delay);
}

function getRecentPartnersKey() {
  const server = (state.account && state.account.serverUrl || '').trim().toLowerCase();
  const user = (state.account && state.account.username || '').trim().toLowerCase();
  if (!server || !user) return `${RECENT_PARTNERS_KEY_V2_PREFIX}local`;
  return `${RECENT_PARTNERS_KEY_V2_PREFIX}${server}::${user}`;
}

function getAndroidHelperIdentity() {
  const self = state.selfNode;
  if (!self) return null;
  const pubKey = String(self.publicKey || '').trim();
  const idNum = Number(self.id);
  const payload = {};
  if (Number.isFinite(idNum) && idNum > 0) payload.helperNodeId = idNum;
  if (pubKey) payload.helperNodeKey = pubKey;
  return Object.keys(payload).length > 0 ? payload : null;
}

function bumpContextEpoch() {
  state.exitEdit = null;
  state.exitBusy = false;
  state.refreshAfterExit = false;
  if ($('exit-dialog').open) $('exit-dialog').close();
  state.vpnPending = false;
  state.vpnBackend = '';
  state.vpnEvents = [];
  $('vpn-diagnostics').textContent = '';
  state.vpnError = state.syncError = '';
  state.resumeVpn = false;
  state.contextEpoch += 1;
  return state.contextEpoch;
}

function isProEnabled() {
  return Boolean(state.account && state.account.loggedIn && state.account.plan === 'pro');
}

function applyProVisibility() {
  const pro = isProEnabled();
  renderExitEntry();
  document.querySelectorAll('[data-pro-feature="true"]').forEach((el) => {
    el.hidden = !pro;
  });
  if (!pro) {
    const chk = $('filter-online-only');
    if (chk) chk.checked = false;
  }
}

function isDeviceControllable(device) {
  return Boolean(device && device.online && device.probe && device.probe.reachable && device.probe.url);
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
  const resolved = resolveTheme(normalized);
  document.documentElement.dataset.theme = resolved;
  const meta = $('meta-theme-color');
  if (meta) meta.content = resolved === 'dark' ? '#10151E' : '#FFFFFF';
  if (persist) {
    try { localStorage.setItem(THEME_KEY, normalized); } catch { /* ignore */ }
  }
  const labels = { system: '跟随系统', light: '浅色', dark: '深色' };
  const sum = $('me-theme-summary');
  if (sum) sum.textContent = labels[normalized];
  document.querySelectorAll('.theme-option').forEach((btn) => {
    btn.setAttribute('aria-checked', btn.dataset.themeChoice === normalized ? 'true' : 'false');
  });
}

function initTheme() {
  let saved = 'system';
  try {
    const raw = localStorage.getItem(THEME_KEY);
    if (raw === 'light' || raw === 'dark' || raw === 'system') saved = raw;
  } catch { /* ignore */ }
  applyThemeChoice(saved, false);
  if (systemThemeMq && typeof systemThemeMq.addEventListener === 'function') {
    systemThemeMq.addEventListener('change', () => {
      if (state.themeChoice === 'system') applyThemeChoice('system', false);
    });
  }
}

// --- Toast & Confirm ---
let toastTimer = null;
function showToast(msg, duration = 2800) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), duration);
}

function confirmAction(title, message, okLabel = '确定', cancelLabel = '取消', danger = false) {
  const dlg = $('confirm-dialog');
  if (state.confirmOpen || dlg.open) return Promise.resolve(false);
  state.confirmOpen = true;
  $('confirm-title').textContent = title;
  $('confirm-message').textContent = message;
  const okBtn = $('confirm-ok');
  okBtn.textContent = okLabel;
  okBtn.className = `btn ${danger ? 'btn-danger' : 'btn-primary'}`;
  $('confirm-cancel').textContent = cancelLabel;
  dlg.returnValue = '';
  return new Promise((resolve) => {
    dlg.addEventListener('close', () => {
      state.confirmOpen = false;
      const accepted = dlg.returnValue === 'confirm';
      dlg.returnValue = '';
      resolve(accepted);
    }, { once: true });
    dlg.showModal();
  });
}

// --- Formatting & Safe SVG ---
function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function formatPartnerId(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length !== 9) return digits || '--- --- ---';
  return `${digits.slice(0, 3)} ${digits.slice(3, 6)} ${digits.slice(6, 9)}`;
}

function formatRemainingTime(isoStr) {
  if (!isoStr) return '';
  const diffMs = Date.parse(isoStr) - Date.now();
  if (!Number.isFinite(diffMs) || diffMs <= 0) return '已过期';
  const mins = Math.ceil(diffMs / 60000);
  if (mins >= 60) return `剩余 ${Math.floor(mins / 60)} 小时 ${mins % 60} 分钟`;
  return `剩余 ${mins} 分钟`;
}

function normalizeHostUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s.replace(/\/+$/, '');
  return `https://${s.replace(/\/+$/, '')}:7443`;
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
  if (lower.includes('mac') || lower.includes('darwin') || lower.includes('osx')) return 'macos';
  if (lower.includes('win')) return 'windows';
  if (lower.includes('linux') || lower.includes('ubuntu') || lower.includes('debian')) return 'linux';
  return 'unknown';
}

function formatOsLabel(osName) {
  const kind = detectOsKind(osName);
  if (kind === 'windows') return 'Windows';
  if (kind === 'macos') return 'macOS';
  if (kind === 'linux') return 'Linux';
  return osName ? String(osName) : '电脑';
}

function createDeviceIcon(osKind) {
  const svg = svgEl('svg', { width: 38, height: 32, viewBox: '0 0 40 34', fill: 'none', 'aria-hidden': 'true' });
  const palettes = {
    windows: ['#3B6FE8', '#7FA7FF'],
    macos: ['#E88A5A', '#F4B88F'],
    linux: ['#7E6BE3', '#B0A0F4'],
    unknown: ['#64748B', '#94A3B8'],
  };
  const [c1, c2] = palettes[osKind] || palettes.unknown;
  const gid = `mg-${osKind}-${Math.random().toString(36).slice(2, 7)}`;
  const defs = svgEl('defs');
  const lg = svgEl('linearGradient', { id: gid, x1: '0', y1: '0', x2: '1', y2: '1' });
  lg.append(svgEl('stop', { offset: '0%', 'stop-color': c1 }), svgEl('stop', { offset: '100%', 'stop-color': c2 }));
  defs.appendChild(lg);
  svg.appendChild(defs);
  if (osKind === 'macos') {
    svg.append(
      svgEl('rect', { x: 5, y: 3, width: 30, height: 21, rx: 3.5, fill: '#334155' }),
      svgEl('rect', { x: 7.5, y: 5.5, width: 25, height: 16, rx: 2, fill: `url(#${gid})` }),
      svgEl('path', { d: 'M2 25.5h36l-1.5 2.5a2 2 0 0 1-1.7 1H5.2a2 2 0 0 1-1.7-1L2 25.5Z', fill: '#94A3B8' }),
    );
  } else {
    svg.append(
      svgEl('rect', { x: 3, y: 2, width: 34, height: 23, rx: 4, fill: '#334155' }),
      svgEl('rect', { x: 5.5, y: 4.5, width: 29, height: 18, rx: 2.2, fill: `url(#${gid})` }),
      svgEl('rect', { x: 17, y: 25, width: 6, height: 4, fill: '#94A3B8' }),
      svgEl('rect', { x: 11, y: 29, width: 18, height: 2.5, rx: 1.25, fill: '#94A3B8' }),
    );
  }
  return svg;
}

function createKebabSvg() {
  const svg = svgEl('svg', { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'currentColor', 'aria-hidden': 'true' });
  svg.append(svgEl('circle', { cx: 5, cy: 12, r: 1.9 }), svgEl('circle', { cx: 12, cy: 12, r: 1.9 }), svgEl('circle', { cx: 19, cy: 12, r: 1.9 }));
  return svg;
}

// --- Storage Helpers ---
function loadSavedHosts() {
  try {
    const arr = JSON.parse(localStorage.getItem(SAVED_HOSTS_KEY) || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}
function saveHosts(arr) {
  try { localStorage.setItem(SAVED_HOSTS_KEY, JSON.stringify(arr)); } catch { /* ignore */ }
}
function loadHsSyncConfig() {
  try { return JSON.parse(localStorage.getItem(HS_SYNC_KEY) || '{}') || {}; } catch { return {}; }
}
function saveHsSyncConfig(cfg) {
  try { localStorage.setItem(HS_SYNC_KEY, JSON.stringify(cfg)); } catch { /* ignore */ }
}
function loadAccount() {
  try {
    const data = JSON.parse(localStorage.getItem(ACCOUNT_KEY) || 'null');
    if (data && data.token && data.serverUrl) {
      state.account = { ...state.account, ...data, loggedIn: true };
    }
  } catch { /* ignore */ }
}
function saveAccount() {
  try {
    if (state.account && state.account.loggedIn && state.account.token) {
      localStorage.setItem(ACCOUNT_KEY, JSON.stringify(state.account));
    } else {
      localStorage.removeItem(ACCOUNT_KEY);
    }
  } catch { /* ignore */ }
}
function loadRecentPartners() {
  try {
    const arr = JSON.parse(localStorage.getItem(getRecentPartnersKey()) || '[]');
    return Array.isArray(arr) ? arr : [];
  } catch { return []; }
}
function saveRecentPartners(list) {
  try { localStorage.setItem(getRecentPartnersKey(), JSON.stringify(list.slice(0, 10))); } catch { /* ignore */ }
}
function addRecentPartner(partnerId, label) {
  const clean = String(partnerId || '').replace(/\D/g, '');
  if (clean.length !== 9) return;
  const list = loadRecentPartners().filter((i) => i.partnerId !== clean);
  list.unshift({ partnerId: clean, label: label || '伙伴电脑' });
  saveRecentPartners(list);
}

// --- API Helper ---
async function callSyRemoteAPI(method, apiPath, bodyObj = null, overrideServerUrl = '') {
  const serverUrl = (overrideServerUrl || (state.account && state.account.serverUrl) || '').trim().replace(/\/+$/, '');
  const token = (state.account && state.account.token) || '';
  const bodyJson = bodyObj ? JSON.stringify(bodyObj) : '';
  if (!serverUrl) throw new Error('请先填写服务器地址');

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
    try { env = JSON.parse(env); } catch { env = { ok: false, error: env }; }
  }
  if (!env || !env.ok) {
    const err = new Error((env && env.error) || '请求失败');
    err.code = (env && env.errorCode) || 'ERROR';
    throw err;
  }
  return env.data || {};
}

// --- Navigation (3 Tabs + Compatibility redirect from old tab-network) ---
function switchTab(targetId, sub = null) {
  let resolvedTab = targetId;
  let resolvedSub = sub;
  if (targetId === 'tab-network') {
    resolvedTab = 'tab-me';
    resolvedSub = resolvedSub || 'account';
  } else if (targetId === 'tab-about') {
    resolvedTab = 'tab-me';
    resolvedSub = resolvedSub || 'about';
  }

  state.currentTab = resolvedTab;
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    const active = btn.getAttribute('data-tab') === resolvedTab;
    btn.classList.toggle('active', active);
    if (active) btn.setAttribute('aria-current', 'page');
    else btn.removeAttribute('aria-current');
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    const active = panel.id === resolvedTab;
    panel.classList.toggle('active', active);
    panel.hidden = !active;
  });

  if (resolvedTab === 'tab-me') {
    showMeSub(resolvedSub);
  }
  if (resolvedTab === 'tab-assist') {
    renderAssistTab();
    if (state.account.loggedIn) loadAssistGrants();
  }
}

function showMeSub(sub) {
  state.meSub = sub || null;
  $('me-home').hidden = Boolean(sub);
  $('me-sub-account').hidden = sub !== 'account';
  $('me-sub-connection').hidden = sub !== 'connection';
  $('me-sub-appearance').hidden = sub !== 'appearance';
  $('me-sub-help').hidden = sub !== 'help';
  $('me-sub-about').hidden = sub !== 'about';
  $('me-sub-advanced').hidden = sub !== 'advanced';
  if (sub === 'account') updateMobileAuthServerFields();
}

// --- Device Actions & Rendering ---
async function connectDevice(device) {
  const snapshot = device;
  const epoch = state.contextEpoch;
  const resolve = () => {
    if (snapshot.removing || epoch !== state.contextEpoch || (snapshot.epoch != null && snapshot.epoch !== epoch)) return null;
    if (snapshot.manualSaved || !snapshot.id) return snapshot;
    const latest = state.devices.find(item => String(item.id) === String(snapshot.id));
    if (!latest || (snapshot.binding && !findVerifiedOwnedAccountDevice(snapshot))) return null;
    const key = snapshot.publicKey || snapshot.nodeKey;
    if (key && key !== (latest.publicKey || latest.nodeKey)) return null;
    if (snapshot.deviceId && (snapshot.deviceId !== latest.deviceId ||
        snapshot.bindingGeneration !== latest.bindingGeneration)) return null;
    return latest;
  };
  device = resolve();
  if (!device) return showToast('设备状态已变化，请刷新后重试');
  if (!isDeviceControllable(device)) {
    showToast(device && device.online ? '暂时连不上这台电脑，请检查对方是否允许远程控制' : '设备当前离线');
    return;
  }
  const activeSessions = Number(device.probe && device.probe.activeSessions) || 0;
  if (activeSessions > 0) {
    const ok = await confirmAction(
      '这台电脑有人在用',
      `检测到 ${device.hostName || '这台电脑'} 当前存在远控会话。继续连接可能会共享画面和键鼠操作。`,
      '继续连接',
      '取消',
      false,
    );
    if (!ok) return;
  }
  device = resolve();
  if (!device || !isDeviceControllable(device)) return showToast('设备状态已变化，请刷新后重试');
  const url = device.probe.url;
  const title = device.hostName || '远程桌面';
  try {
    await nativeBridge.openRemoteViewer(url, title);
  } catch (err) {
    showToast(`打开失败: ${err.message || err}`);
  }
}

function peerLabel(d) {
  return findVerifiedOwnedAccountDevice(d)?.displayName || d.hostName || d.dnsName || d.ipv4 || '未命名设备';
}

function currentExit(d) {
  if (platform !== 'android') return false;
  const target = state.config?.exitNode;
  return target ? [String(d.id), d.ipv4, d.ipv6].includes(target) : Boolean(d.exitNode);
}

function exitCandidate(d) {
  return d.online && d.exitNodeOption && d.id && d.publicKey && String(d.id) !== String(state.selfNode?.id);
}

function renderExitEntry() {
  const visible = isProEnabled() && (platform === 'android' || platform === 'ios');
  $('exit-entry').hidden = $('connection-exit').hidden = !visible;
  if (!visible) return;
  const current = state.devices.find(currentExit);
  let label = '不使用';
  if (platform === 'ios') label = '在 Tailscale 中选择';
  else if (current) label = peerLabel(current) + (current.online ? '' : '（离线）');
  else if (state.config?.exitNode) label = '已选节点暂不可用';
  else if (!state.vpnRunning) label = '请先连接 VPN';
  else label = '不使用 · ' + state.devices.filter(exitCandidate).length + ' 个可选';
  $('exit-summary').textContent = state.exitBusy ? '正在切换…' : label;
}

function openExitPicker(preselect = null) {
  if (!isProEnabled() || state.exitBusy) return;
  if (platform === 'ios') {
    showToast('请在 Tailscale 的出口节点菜单中选择或取消出口');
    $('btn-open-tailscale').click();
    return;
  }
  if (platform !== 'android') return;
  const candidates = state.devices.filter(exitCandidate);
  const current = state.devices.find(currentExit);
  const selected = preselect || current;
  const select = $('exit-select');
  const opts = candidates.map(d => new Option(peerLabel(d) + (d.ipv4 ? ' · ' + d.ipv4 : ''), String(d.id)));
  select.replaceChildren(new Option('不使用出口节点', ''), ...opts);
  state.exitEdit = {
    epoch: state.contextEpoch,
    keys: new Map(candidates.map(d => [String(d.id), d.publicKey])),
    previous: state.config?.exitNode || '',
  };
  select.value = selected && candidates.includes(selected) ? String(selected.id) : '';
  $('exit-lan').checked = current ? Boolean(state.config?.exitAllowLan) : true;
  $('exit-lan').disabled = !select.value;
  $('exit-save').disabled = !candidates.length && !current && !state.config?.exitNode;
  $('exit-error').hidden = true;
  $('exit-note').textContent = state.config?.exitNode && !candidates.includes(current)
    ? '已选出口不可用。请选择其他节点，或应用「不使用出口节点」恢复本机网络。'
    : !state.vpnRunning ? '请先连接 VPN。'
    : !candidates.length ? '暂无在线出口。请在目标电脑广播出口节点，并确认服务端已批准。'
    : '选择后，互联网流量将经过该设备。只选择你信任的设备。';
  $('exit-dialog').showModal();
}

async function applyExit() {
  const edit = state.exitEdit;
  if (!edit || edit.epoch !== state.contextEpoch || state.exitBusy || !isProEnabled() || platform !== 'android') return;
  const id = $('exit-select').value;
  const key = edit.keys.get(id);
  const lan = Boolean(id && $('exit-lan').checked);
  const error = $('exit-error');
  if (edit.previous !== (state.config?.exitNode || '') || (id && (!state.vpnRunning || !key ||
      !state.devices.some(p => String(p.id) === id && p.publicKey === key && exitCandidate(p))))) {
    error.textContent = '节点状态已变化，请重新选择';
    error.hidden = false;
    return;
  }
  state.exitBusy = true;
  $('exit-save').disabled = true;
  error.hidden = true;
  renderExitEntry();
  try {
    await callAndroidAsync('setExitNodeAsync', id, key || '', lan);
    if (edit.epoch !== state.contextEpoch) return;
    $('exit-dialog').close();
    showToast(id ? '已保存出口设置，正在刷新' : '已取消出口节点');
    if (state.refreshing) state.refreshAfterExit = true;
    else await refresh(true);
  } catch (err) {
    if (edit.epoch !== state.contextEpoch) return;
    error.textContent = err.message || '切换出口失败，请刷新后重试';
    error.hidden = false;
    if (!$('exit-dialog').open) showToast(error.textContent);
  } finally {
    if (edit.epoch === state.contextEpoch) {
      state.exitBusy = false;
      $('exit-save').disabled = false;
      renderExitEntry();
    }
  }
}

function deviceStatusText(d) {
  const exit = isProEnabled() && currentExit(d);
  if (!d.online) return exit ? '离线 · 已选出口' : '离线';
  const role = exit ? '当前出口' : isProEnabled() && d.exitNodeOption ? '可作出口' : '';
  if (!isDeviceControllable(d)) return '在线 · ' + (role || '未检测到远控');
  let status = '可连接';
  if (d.probe.activeSessions > 0) {
    const others = state.selfNode?.id && d.probe.controllerPeerIds?.some(id => String(id) !== String(state.selfNode.id));
    status = others ? '有人使用' : '使用中';
  } else if (d.isDirect === false) status = '中转 · 可连接';
  else if (d.isDirect === true) status = '直连 · 可连接';
  return role ? status + ' · ' + role : status;
}

function createDeviceRow(device) {
  const row = document.createElement('div');
  row.className = 'device-row';

  const reachable = isDeviceControllable(device);
  const sessions = Number(device.probe && device.probe.activeSessions) || 0;

  const mainBtn = document.createElement('button');
  mainBtn.type = 'button';
  mainBtn.className = 'device-row-main';
  mainBtn.setAttribute('aria-label', reachable ? `连接 ${device.hostName || '电脑'}` : `${device.hostName || '电脑'} 详情`);

  const iconWrap = document.createElement('span');
  iconWrap.className = 'device-icon-wrap';
  iconWrap.appendChild(createDeviceIcon(detectOsKind(device.os)));

  const info = document.createElement('span');
  info.className = 'device-info';
  const name = document.createElement('span');
  name.className = 'device-name';
  name.textContent = device.hostName || '未命名设备';

  const status = document.createElement('span');
  const dot = document.createElement('span');
  const stText = document.createElement('span');
  const busy = reachable && sessions > 0;
  status.className = 'device-status' + (!device.online ? ' offline' : busy ? ' warn' : '');
  dot.className = 'status-dot ' + (!device.online ? 'dot-gray' : busy ? 'dot-yellow' : 'dot-green');
  stText.textContent = deviceStatusText(device);
  status.append(dot, stText);
  info.append(name, status);

  const hint = document.createElement('span');
  hint.className = `device-connect-hint${reachable ? '' : ' disabled'}`;
  hint.textContent = reachable ? '连接' : '详情';

  mainBtn.append(iconWrap, info, hint);
  mainBtn.addEventListener('click', () => {
    if (reachable) connectDevice(device);
    else openDetailSheet(device);
  });

  const moreBtn = document.createElement('button');
  moreBtn.type = 'button';
  moreBtn.className = 'device-more-btn';
  moreBtn.setAttribute('aria-label', `${device.hostName || '电脑'} 更多`);
  moreBtn.appendChild(createKebabSvg());
  moreBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    openDetailSheet(device);
  });

  row.append(mainBtn, moreBtn);
  return row;
}

function renderDevices() {
  renderExitEntry();
  const container = $('devices-container');
  const query = ($('device-search').value || '').trim().toLowerCase();
  const showAll = isProEnabled() && Boolean($('filter-online-only') && $('filter-online-only').checked);
  const controllable = state.devices.filter(isDeviceControllable);
  const total = showAll ? state.devices.filter(d => d.online).length + ' 台在线 · ' : '';
  $('online-summary-text').textContent = total + `${controllable.length} 台可连接`;

  const base = state.devices.flatMap(d => {
    const owned = findVerifiedOwnedAccountDevice(d);
    if (!showAll && !isDeviceControllable(d) && !d.manualSaved) return [];
    return [owned?.displayName ? { ...d, hostName: owned.displayName } : d];
  });
  const filtered = base.filter((d) => {
    if (!query) return true;
    return (
      String(d.hostName || '').toLowerCase().includes(query) ||
      formatOsLabel(d.os).toLowerCase().includes(query)
    );
  });

  if (!filtered.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    const h = document.createElement('h3');
    const p = document.createElement('p');
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-secondary btn-sm';
    if (query) {
      h.textContent = '没有匹配的电脑';
      p.textContent = '请更换关键词或清空搜索。';
      btn.textContent = '清空搜索';
      btn.addEventListener('click', () => {
        $('device-search').value = '';
        renderDevices();
      });
    } else if (!state.account.loggedIn && !state.devices.length) {
      h.textContent = '登录后，在这里连接你的电脑';
      p.textContent = platform === 'ios' ? '也可点击右上角＋直接添加电脑链接。' : '登录账号后自动同步你的设备。';
      btn.textContent = '登录';
      btn.addEventListener('click', () => switchTab('tab-me', 'account'));
    } else if (platform === 'android' && state.account.loggedIn && !state.vpnRunning) {
      const waiting = state.vpnPending || ['Starting', 'NeedsMachineAuth'].includes(state.vpnBackend);
      h.textContent = state.vpnBackend === 'NeedsMachineAuth' ? '等待管理员审批' :
        state.vpnBusy || waiting ? '正在接入网络…' : '本机尚未接入网络';
      p.textContent = state.vpnError || state.syncError || '请允许系统建立 VPN 连接。已授权时系统会直接连接。';
      btn.className = 'btn btn-primary btn-sm';
      btn.textContent = state.vpnBusy ? '接入中...' : (state.resumeVpn ? '恢复 VPN 连接' : '授权并接入网络');
      if (waiting) {
        p.textContent = state.vpnError || '请在「我的」中查看本机网络诊断。';
        btn.textContent = '重新检测';
      }
      btn.disabled = Boolean(state.vpnBusy);
      btn.addEventListener('click', () => waiting ? refresh(true) : state.resumeVpn ? $('btn-vpn-toggle').click() : autoEnrollAndroid());
    } else if (state.syncError) {
      h.textContent = '设备同步失败';
      p.textContent = state.syncError;
      btn.textContent = '重新检测';
      btn.addEventListener('click', () => refresh(true));
    } else if (platform === 'ios') {
      h.textContent = '检查 Tailscale 连接';
      p.textContent = '在官方 Tailscale 中连接同一网络，首次连接时允许添加 VPN 配置。返回后会重新检测。';
      btn.textContent = '打开 Tailscale';
      btn.addEventListener('click', () => $('btn-open-tailscale').click());
    } else {
      h.textContent = '暂时没有可连接的电脑';
      p.textContent = '在另一台电脑登录同一账号，开启「允许远程控制本机」。';
      btn.textContent = '重新检测';
      btn.addEventListener('click', () => refresh(true));
    }
    empty.append(h, p, btn);
    container.replaceChildren(empty);
    return;
  }

  const online = filtered.filter((d) => d.online);
  const offline = filtered.filter((d) => !d.online);
  const nodes = online.map(createDeviceRow);

  if (offline.length > 0) {
    const details = document.createElement('details');
    details.className = 'offline-group';
    details.open = Boolean(state.offlineOpen || query || online.length === 0);
    details.addEventListener('toggle', () => {
      if (!query && online.length > 0) state.offlineOpen = details.open;
    });
    const summary = document.createElement('summary');
    summary.textContent = `离线设备 (${offline.length})`;
    details.append(summary, ...offline.map(createDeviceRow));
    nodes.push(details);
  }
  container.replaceChildren(...nodes);
}

// Only fixed stage names are recorded. Never log credentials, URLs or native errors.
function vpnStage(message) {
  if (state.vpnEvents[state.vpnEvents.length - 1]?.message === message) return;
  state.vpnEvents.push({time: new Date().toLocaleTimeString(), message});
  state.vpnEvents = state.vpnEvents.slice(-12);
  $('vpn-diagnostics').textContent = state.vpnEvents.map(e => e.time + '  ' + e.message).join('\n');
}

function watchVpnStartup(epoch) {
  if (epoch !== state.contextEpoch) return;
  const token = {};
  state.vpnPending = token;
  vpnStage('已提交接入请求，等待节点上线');
  setTimeout(() => {
    if (state.vpnPending !== token || epoch !== state.contextEpoch) return;
    state.vpnPending = false;
    state.vpnError = state.vpnBackend === 'Starting'
      ? '节点仍在启动，请检查网络诊断，或暂停连接后重新连接。'
      : '接入超时，请查看网络诊断后重试。';
    vpnStage('等待接入超时');
    renderDevices();
  }, 25000);
  const check = async () => {
    if (state.vpnPending !== token || epoch !== state.contextEpoch) return;
    await refresh(false);
    if (state.vpnPending !== token || epoch !== state.contextEpoch) return;
    setTimeout(check, 2500);
  };
  void check();
}

async function autoEnrollAndroid() {
  if (platform !== 'android' || !state.account.loggedIn || state.account.mustChangePassword) return;
  const enrollBtn = $('btn-mobile-account-enroll');
  if (state.vpnBusy || enrollBtn?.disabled) return;
  if (state.vpnPending || state.vpnBackend === 'NeedsMachineAuth' || state.vpnBackend === 'Starting') {
    showToast('正在等待节点上线或审批，已重新检测');
    return refresh(false);
  }
  if (state.vpnRunning && state.vpnBackend === 'Running') return refresh(false);
  const epoch = state.contextEpoch;
  state.vpnBusy = true;
  state.vpnError = '';
  $('status-text').textContent = '正在接入';
  $('status-dot').className = 'status-dot dot-yellow';
  if (enrollBtn) enrollBtn.disabled = true;
  renderDevices();
  try {
    if (typeof window.SyRemoteAndroid.prepareVpnWithOp === 'function') {
      try { localStorage.setItem(VPN_OFFERED_KEY, '1'); } catch { /* storage disabled */ }
      vpnStage('请求系统 VPN 授权');
      await callAndroidAsync('prepareVpnWithOp');
      if (epoch !== state.contextEpoch || !state.account.loggedIn) return;
      vpnStage('VPN 已授权');
    }
    vpnStage('请求入网凭据');
    const res = await callSyRemoteAPI('POST', '/devices/enroll');
    // G02: Discard stale enroll credentials if user logged out or switched context.
    if (epoch !== state.contextEpoch || !state.account.loggedIn) return;
    if (!res || !res.loginServer || !res.authKey) {
      throw new Error('服务器未返回有效的入网凭据');
    }
    vpnStage('已取得入网凭据，启动 VPN');
    showToast('正在启动本机 VPN…');
    await callAndroidAsync('enrollWithOp', res.loginServer, res.authKey, '');
    if (epoch === state.contextEpoch && state.account.loggedIn) {
      watchVpnStartup(epoch);
    }
  } catch (err) {
    if (epoch !== state.contextEpoch || !state.account.loggedIn) return;
    vpnStage('接入请求失败或已取消');
    state.vpnError = err.message || '接入失败，请重试';
    $('status-text').textContent = '未接入';
    $('status-dot').className = 'status-dot dot-red';
    showToast(`接入失败: ${state.vpnError}`);
  } finally {
    state.vpnBusy = false;
    if (enrollBtn) enrollBtn.disabled = false;
    $('btn-vpn-toggle').disabled = false;
    $('btn-vpn-toggle').textContent = state.vpnRunning ? '断开连接' : '连接网络';
    if (epoch === state.contextEpoch) renderDevices();
  }
}

function normalizeServerBase(raw) {
  return String(raw || '').trim().replace(/\/+$/, '').toLowerCase();
}

// A01: Strictly match a device against the current account directory by ID + server + nodeKey.
// Never grant rename/delete when keys conflict, server differs, or identity cannot be verified.
function findVerifiedOwnedAccountDevice(device) {
  if (!device || !state.account || !state.account.loggedIn || device.manualSaved) return null;
  if (platform === 'android') {
    const localServer = normalizeServerBase(state.config && state.config.loginServer);
    const accServer = normalizeServerBase(state.account.serverUrl);
    if (localServer && accServer && localServer !== accServer) return null;
  }
  const row = (Array.isArray(state.accountDevices) ? state.accountDevices : [])
    .find((item) => String(item.id) === String(device.id));
  const ad = row?.pendingRemoval ? { ...row, ...row.pendingRemoval } : row;
  if (!ad || (device.epoch != null && Boolean(ad.pendingRemoval) !== device.removing)) return null;
  const localKey = String(device.publicKey || device.nodeKey || '').trim().toLowerCase();
  const accKey = String(ad.nodeKey || ad.publicKey || '').trim().toLowerCase();
  if (!localKey || localKey !== accKey || !ad.deviceId || !(ad.bindingGeneration > 0)) return null;
  if (device.epoch != null && (device.epoch !== state.contextEpoch ||
      device.server !== state.account.serverUrl || !device.binding)) return null;
  // C05/D03: Reject if product deviceId or bindingGeneration changed OR disappeared from the opened snapshot.
  const snapDeviceId = String(device.deviceId || '').trim();
  const accDeviceId = String(ad.deviceId || '').trim();
  if (snapDeviceId && accDeviceId !== snapDeviceId) return null;
  const snapGen = Number(device.bindingGeneration) || 0;
  const accGen = Number(ad.bindingGeneration) || 0;
  if (snapGen > 0 && accGen !== snapGen) return null;
  return ad;
}

function openDetailSheet(device) {
  const accountDevice = findVerifiedOwnedAccountDevice(device);
  const binding = accountDevice && Object.freeze({
    nodeKey: accountDevice.nodeKey || accountDevice.publicKey,
    deviceId: accountDevice.deviceId,
    bindingGeneration: accountDevice.bindingGeneration,
  });
  device = Object.freeze({ ...device, ...binding, binding, removing: Boolean(accountDevice?.pendingRemoval), epoch: state.contextEpoch,
    server: state.account?.serverUrl });
  state.selectedDevice = device;
  const dlg = $('detail-dialog');
  const reachable = isDeviceControllable(device);
  $('detail-title').textContent = device.hostName || '设备详情';
  $('detail-os').textContent = formatOsLabel(device.os);
  $('detail-status').textContent = deviceStatusText(device);
  $('detail-ip').textContent = device.ipv4 || '-';
  $('detail-url').textContent = (device.probe && device.probe.url) || device.url || '-';
  $('detail-connect-btn').hidden = !reachable;

  const owned = findVerifiedOwnedAccountDevice(device);
  $('detail-rename-btn').hidden = !owned || device.removing;
  const delBtn = $('detail-delete-btn');
  if (device.manualSaved) {
    delBtn.hidden = false;
    delBtn.textContent = '移除本地快捷方式';
  } else if (owned) {
    delBtn.hidden = false;
    delBtn.textContent = device.removing ? '重试移除' : '从账号移除设备';
  } else {
    delBtn.hidden = true;
  }

  const exitBtn = $('detail-exit-btn');
  exitBtn.hidden = !(platform === 'android' && isProEnabled() && (exitCandidate(device) || currentExit(device)));
  exitBtn.textContent = currentExit(device) ? '管理当前出口' : '设为出口节点';
  if (!dlg.open) dlg.showModal();
}

// --- Platform Refresh ---
function callAndroidDevicesAsync() {
  return nativeBridge.requestDevicesAsync();
}

async function refreshAndroid(epoch = state.contextEpoch) {
  const res = (await callAndroidDevicesAsync()) || {};
  if (epoch !== state.contextEpoch) return;
  state.config = res.config || {};
  state.quota = res.quota || null;
  state.vpnRunning = Boolean(res.ok && res.vpnActive && (!res.status?.backendState || res.status.backendState === 'Running'));
  state.resumeVpn = Boolean(res.ok && !res.vpnActive);
  const backend = res.status?.backendState;
  state.vpnBackend = backend || '';
  const phase = ({NeedsLogin:'等待节点登录', Starting:'节点启动中', NeedsMachineAuth:'等待管理员审批',
    Running:'节点已上线', Stopped:'已暂停', NoState:'尚未初始化'})[backend] || '状态未知';
  vpnStage(phase + (res.vpnActive ? ' · 虚拟网卡已建立' : ' · 暂无虚拟网卡'));
  if (state.vpnRunning || backend === 'NeedsMachineAuth') state.vpnPending = false;
  if (state.account.loggedIn && !state.vpnBusy && !res.vpnActive && !res.error &&
      ['NoState', 'NeedsLogin'].includes(backend) && !res.status?.selfNode?.id &&
      typeof window.SyRemoteAndroid.prepareVpnWithOp === 'function') {
    let offered = true;
    try { offered = Boolean(localStorage.getItem(VPN_OFFERED_KEY)); } catch { /* manual enrollment remains available */ }
    if (!offered) {
      state.devices = [];
      void autoEnrollAndroid();
      return;
    }
  }
  if (state.vpnRunning) state.vpnError = '';
  state.syncError = res.error ? '本机网络服务尚未就绪，请重新接入。' : '';

  if (state.quota) {
    const used = formatBytes(state.quota.relayBytesUsed);
    const limit = formatBytes(state.quota.limitBytes);
    const pct = Math.min(100, Math.max(0, Number(state.quota.percent) || 0));
    const sev = state.quota.expired || pct >= 90 ? ' danger' : pct >= 75 ? ' warn' : '';
    const server = state.quota.serverManaged;
    const report = state.quota.serverStatus;
    $('android-quota-text').textContent = server && !report ? '服务端用量待同步' :
      server && !report.metered ? '服务端豁免' :
      server && report.blocked ? `中转受限 (${limit})` :
      state.quota.expired ? `已用完 (${limit})` : `${used} / ${limit} · ${server ? '服务端' : '本机估算'}`;
    const fill = $('android-quota-fill');
    fill.style.width = server && !report?.metered ? '0%' : `${pct}%`;
    fill.className = `quota-fill${sev}`;
    $('about-direct-bytes').textContent = formatBytes(state.quota.directBytesUsed);
    $('quota-alert').hidden = !state.quota.expired;
  }

  if (state.config.loginServer && !$('input-login-server').value) $('input-login-server').value = state.config.loginServer;
  if (state.config.hostname && !$('input-hostname').value) $('input-hostname').value = state.config.hostname;

  const self = res.status && res.status.selfNode;
  state.selfNode = self || null;
  $('android-self-name').textContent = state.vpnRunning ? ((self && self.hostName) || '已连接') : '未连接';
  $('btn-vpn-toggle').textContent = state.vpnBusy ? '处理中...' : (state.vpnRunning ? '断开连接' : '连接网络');
  $('btn-vpn-toggle').disabled = state.vpnBusy;

  $('status-dot').className = `status-dot ${state.vpnRunning ? 'dot-green' : 'dot-yellow'}`;
  $('status-text').textContent = state.vpnRunning ? '网络已连接' : '未连接';
  $('me-conn-summary').textContent = state.vpnRunning ? '已连接' : '未连接';

  state.devices = state.vpnRunning && Array.isArray(res.devices)
    ? res.devices.filter(d => !(self?.id && String(d.id) === String(self.id)) && !(self?.publicKey && d.publicKey === self.publicKey))
    : [];
  renderDevices();

  // G06: Also sync account device directory on Android so owned device actions work.
  if (state.account.loggedIn) {
    try {
      const data = await callSyRemoteAPI('GET', '/devices');
      if (epoch !== state.contextEpoch) return;
      if (Array.isArray(data.devices)) {
        state.accountDevices = data.devices;
        state.account.devicesCount = data.devices.length;
        renderAccountCard();
        renderDevices();
      }
    } catch (err) {
      if (epoch !== state.contextEpoch) return;
      state.accountDevices = [];
      renderDevices();
      console.warn('android account /devices sync failed:', err);
    }
  }
}

async function probeHostOnIOSOrPWA(host) {
  const url = normalizeHostUrl(host.url || host.dnsName);
  if (!url) return { reachable: false };
  if (platform === 'ios') {
    try { return (await callIOS('probeHost', { url })) || { reachable: false, url }; } catch { return { reachable: false, url }; }
  }
  return { reachable: true, url };
}

async function refreshIOSOrPWA(epoch = state.contextEpoch) {
  const saved = loadSavedHosts();
  const hsCfg = loadHsSyncConfig();
  let synced = [];
  let syncError = '';

  if (state.account.loggedIn) {
    try {
      const data = await callSyRemoteAPI('GET', '/devices');
      if (epoch !== state.contextEpoch) return;
      if (Array.isArray(data.devices)) {
        state.accountDevices = data.devices;
        state.account.devicesCount = data.devices.length;
        renderAccountCard();
        updateIOSHelperNodeUI();
        synced = data.devices.map((d) => ({
          id: String(d.id),
          deviceId: d.deviceId || '',
          bindingGeneration: Number(d.bindingGeneration) || 0,
          nodeKey: d.nodeKey || '',
          hostName: d.displayName || d.givenName || d.hostname || '未命名设备',
          dnsName: d.dnsName || '',
          exitNodeOption: Boolean(d.exitNodeOption),
          os: d.os || '', // Do not fabricate 'windows' when backend omits os
          ipv4: d.ipv4 || '',
          online: Boolean(d.online),
          accountDevice: true,
        }));
      }
    } catch (err) {
      if (epoch !== state.contextEpoch) return;
      syncError = '无法获取账号设备，请检查网络和登录状态。';
      console.warn('account /devices sync failed:', err);
    }
  } else if (platform === 'ios' && !state.loggedOutThisSession && hsCfg.enabled !== false && hsCfg.serverUrl && hsCfg.apiKey) {
    try {
      const nodes = await callIOS('fetchHeadscaleNodes', hsCfg);
      if (epoch !== state.contextEpoch) return;
      if (Array.isArray(nodes)) synced = nodes;
    } catch (err) {
      if (epoch !== state.contextEpoch) return;
      $('ios-sync-feedback').textContent = `同步失败: ${err.message}`;
    }
  }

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
      os: h.os || '',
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
    merged.push({ ...n, manualSaved: false, url });
  }

  const probed = await Promise.all(merged.map(async (item) => {
    if (!item.online && !item.manualSaved) {
      return { ...item, probe: { reachable: false, url: item.url, activeSessions: 0 } };
    }
    const probe = await probeHostOnIOSOrPWA(item);
    const reachable = Boolean(probe && probe.reachable);
    return {
      ...item,
      online: item.manualSaved ? reachable : Boolean(item.online),
      probe: {
        reachable,
        url: (probe && probe.url) || item.url,
        activeSessions: Number(probe && probe.activeSessions) || 0,
      },
    };
  }));

  if (epoch !== state.contextEpoch) return;
  state.syncError = syncError;
  state.devices = probed;
  const count = probed.filter(isDeviceControllable).length;
  $('status-dot').className = `status-dot ${count > 0 ? 'dot-green' : 'dot-yellow'}`;
  $('status-text').textContent = count > 0 ? '已就绪' : '待检测';
  $('me-conn-summary').textContent = count > 0 ? '已连接' : '待连接';
  renderDevices();
}

async function refresh(manual = false) {
  if (state.account.loggedIn && state.account.mustChangePassword) return;
  const epoch = state.contextEpoch;
  if (state.refreshing && state.activeRefreshEpoch === epoch) return;
  state.refreshing = true;
  state.activeRefreshEpoch = epoch;
  const icon = $('refresh-icon');
  if (manual && icon) icon.classList.add('spinning');
  try {
    if (platform === 'android') await refreshAndroid(epoch);
    else await refreshIOSOrPWA(epoch);
  } catch (err) {
    if (epoch !== state.contextEpoch) return;
    console.error('refresh error:', err);
    $('status-dot').className = 'status-dot dot-red';
    state.syncError = '无法读取本机网络状态，请检查网络服务后重试。';
    state.devices = [];
    if (platform === 'android') {
      state.vpnRunning = false;
      state.selfNode = null;
      $('btn-vpn-toggle').disabled = state.vpnBusy;
      $('btn-vpn-toggle').textContent = '连接网络';
    }
    $('status-text').textContent = '网络检测失败';
    $('me-conn-summary').textContent = '网络检测失败';
    renderDevices();
  } finally {
    if (state.activeRefreshEpoch === epoch) {
      state.refreshing = false;
      if (icon) icon.classList.remove('spinning');
      if (state.refreshAfterExit) {
        state.refreshAfterExit = false;
        void refresh(true);
      }
    }
  }
}

// --- Account & Assist ---
function renderAccountCard() {
  const acc = state.account || {};
  const loggedIn = Boolean(acc.loggedIn);
  const display = loggedIn ? (acc.displayName || acc.username || '已登录') : '登录 / 注册账号';
  $('me-account-avatar').textContent = loggedIn ? display.slice(0, 1).toUpperCase() : '?';
  $('me-account-name').textContent = display;
  $('me-account-sub').textContent = loggedIn ? `@${acc.username}` : '点击登录';

  $('mobile-account-logged-out').hidden = loggedIn;
  $('mobile-account-logged-in').hidden = !loggedIn;
  if (loggedIn) {
    $('mobile-account-user').textContent = acc.displayName && acc.displayName !== acc.username ? `${acc.displayName} (@${acc.username})` : acc.username;
    $('mobile-account-plan').textContent = acc.plan === 'pro' ? 'Pro 专业版' : '免费版';
    $('mobile-account-devcount').textContent = `${acc.devicesCount || state.accountDevices.length || 0} 台`;
  }
  applyProVisibility();
  renderAssistTab();
}

function updateMobileAuthServerFields() {
  const saved = (state.account && state.account.serverUrl) || (state.config && state.config.loginServer) || '';
  const showInput = !saved || state.editAuthServer;
  $('mobile-auth-server-summary-group').hidden = showInput;
  $('mobile-auth-server-input-group').hidden = !showInput;
  if (!showInput) $('mobile-auth-server-summary').textContent = saved;
  if (!$('mobile-auth-server').value && saved) $('mobile-auth-server').value = saved;
}

function setMobileAuthMode(mode) {
  state.authMode = mode === 'register' ? 'register' : 'login';
  const isReg = state.authMode === 'register';
  $('mobile-auth-tab-login').classList.toggle('active', !isReg);
  $('mobile-auth-tab-login').setAttribute('aria-selected', !isReg ? 'true' : 'false');
  $('mobile-auth-tab-register').classList.toggle('active', isReg);
  $('mobile-auth-tab-register').setAttribute('aria-selected', isReg ? 'true' : 'false');
  $('mobile-auth-displayname-group').hidden = !isReg;
  $('mobile-auth-invite-group').hidden = !isReg;
  $('btn-mobile-auth-submit').textContent = isReg ? '注册' : '登录';
  $('mobile-auth-error').hidden = true;
}

function getValidatedIOSHelperNode() {
  if (platform === 'android') return null;
  let savedId = '';
  try { savedId = localStorage.getItem(IOS_HELPER_NODE_KEY) || ''; } catch { /* ignore */ }
  return state.accountDevices.find((d) => String(d.id) === savedId) || null;
}

function updateIOSHelperNodeUI() {
  const btn = $('ios-helper-node-btn');
  if (platform === 'android' || !state.account.loggedIn) {
    btn.hidden = true;
    return;
  }
  btn.hidden = false;
  const picked = getValidatedIOSHelperNode();
  $('ios-helper-node-summary').textContent = picked
    ? `本机 · ${picked.displayName || picked.givenName || picked.hostname || '已选择节点'}`
    : '请选择本机对应的节点';
}

function openIOSHelperDialog(continueAssist = false) {
  state.pendingAssistAfterNodePick = continueAssist;
  const sel = $('ios-helper-node-select');
  const devices = Array.isArray(state.accountDevices) ? state.accountDevices : [];
  if (!devices.length) {
    sel.replaceChildren(new Option('暂无可用节点', ''));
  } else {
    const savedId = (() => { try { return localStorage.getItem(IOS_HELPER_NODE_KEY) || ''; } catch { return ''; } })();
    sel.replaceChildren(...devices.map((d) => new Option(`${d.displayName || d.givenName || d.hostname || '设备'}${d.online ? '（在线）' : ''}`, String(d.id), false, String(d.id) === savedId)));
  }
  $('ios-helper-dialog').showModal();
}

function renderAssistTab() {
  const loggedIn = Boolean(state.account.loggedIn);
  $('mobile-assist-gate').hidden = loggedIn;
  $('mobile-assist-workspace').hidden = !loggedIn;
  if (!loggedIn) {
    $('mobile-assist-grants-card').hidden = true;
    $('assist-tab-badge').hidden = true;
    return;
  }
  updateIOSHelperNodeUI();

  const grants = getActiveAssistGrants();
  scheduleAssistGrantExpiry(grants);
  $('assist-tab-badge').hidden = grants.length === 0;
  $('mobile-assist-grants-card').hidden = grants.length === 0;
  $('mobile-assist-grants-count').textContent = `${grants.length} 项`;
  if (grants.length > 0) {
    const rows = grants.map((g) => {
      const row = document.createElement('div');
      row.className = 'assist-grant-row';
      const info = document.createElement('div');
      const title = document.createElement('div');
      title.style.fontWeight = '600';
      title.textContent = g.peerName || '远端电脑';
      const meta = document.createElement('div');
      meta.className = 'muted small';
      meta.textContent = [formatPartnerId(g.peerPartnerId), formatRemainingTime(g.expiresAt)].filter(Boolean).join(' · ');
      info.append(title, meta);
      const endBtn = document.createElement('button');
      endBtn.type = 'button';
      endBtn.className = 'btn btn-danger-subtle btn-sm';
      endBtn.textContent = '结束';
      endBtn.addEventListener('click', async () => {
        try {
          await callSyRemoteAPI('DELETE', `/assist/grants/${g.id}`);
          showToast('授权已撤销，尚未确认画面断开');
          await loadAssistGrants();
          await refresh(true);
        } catch (err) {
          showToast(`结束失败: ${err.message}`);
        }
      });
      row.append(info, endBtn);
      return row;
    });
    $('mobile-assist-grants-list').replaceChildren(...rows);
  }

  const recents = loadRecentPartners();
  $('mobile-assist-recent-block').hidden = recents.length === 0;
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
        $('mobile-assist-partner-id').value = formatPartnerId(item.partnerId);
        openAssistCodeDialog(item.partnerId);
      });
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'recent-del-btn';
      del.textContent = '×';
      del.setAttribute('aria-label', `删除 ${item.label || item.partnerId}`);
      del.addEventListener('click', () => {
        saveRecentPartners(loadRecentPartners().filter((r) => r.partnerId !== item.partnerId));
        renderAssistTab();
      });
      row.append(btn, del);
      return row;
    });
    $('mobile-assist-recent-list').replaceChildren(...rows);
  }
}

async function loadAssistGrants() {
  if (!state.account.loggedIn || state.account.mustChangePassword) return;
  const epoch = state.contextEpoch;
  try {
    const data = await callSyRemoteAPI('GET', '/assist/grants');
    if (epoch !== state.contextEpoch) return;
    state.assistGrants = getActiveAssistGrants(data.grants);
    renderAssistTab();
  } catch { /* ignore */ }
}

function openAssistCodeDialog(rawPartnerId) {
  const digits = String(rawPartnerId || '').replace(/\D/g, '');
  if (digits.length !== 9) {
    showToast('请输入完整的 9 位伙伴 ID');
    return;
  }
  if (platform !== 'android' && !getValidatedIOSHelperNode()) {
    openIOSHelperDialog(true);
    return;
  }
  state.assistTargetPartnerId = digits;
  $('assist-code-sub').textContent = `正在连接 ${formatPartnerId(digits)}`;
  $('mobile-assist-code-input').value = '';
  $('mobile-assist-code-error').hidden = true;
  $('assist-code-dialog').showModal();
  $('mobile-assist-code-input').focus();
}

// --- Platform Setup ---
function setupUIForPlatform() {
  if (platform === 'android') {
    $('about-mode').textContent = 'Android（内置网络）';
    $('android-conn-card').hidden = false;
    $('android-enroll-panel').hidden = false;
    $('btn-quick-add-host').hidden = true;
  } else if (platform === 'ios') {
    $('about-mode').textContent = 'iOS（配合官方 Tailscale）';
    $('ios-conn-card').hidden = false;
    $('ios-network-actions').hidden = false;
    $('ios-sync-panel').hidden = false;
    $('btn-quick-add-host').hidden = false;
  } else {
    $('about-mode').textContent = '浏览器 / PWA';
    $('ios-conn-card').hidden = false;
    $('ios-sync-panel').hidden = false;
    $('btn-quick-add-host').hidden = false;
    $('btn-open-tailscale').hidden = true;
  }
  const hsCfg = loadHsSyncConfig();
  if (hsCfg.serverUrl) $('ios-hs-url').value = hsCfg.serverUrl;
  if (hsCfg.apiKey) $('ios-hs-apikey').value = hsCfg.apiKey;
  if (hsCfg.magicDnsSuffix) $('ios-hs-domain').value = hsCfg.magicDnsSuffix;
}

// --- Events ---
function setupEvents() {
  document.querySelectorAll('.nav-tab').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
  });
  $('btn-refresh').addEventListener('click', () => refresh(true));
  $('device-search').addEventListener('input', renderDevices);
  $('filter-online-only').addEventListener('change', renderDevices);
  $('btn-alert-enroll').addEventListener('click', () => switchTab('tab-me', 'connection'));

  // Quick add host (iOS / PWA)
  const addDlg = $('add-host-dialog');
  $('btn-quick-add-host').addEventListener('click', () => addDlg.showModal());
  $('add-host-close').addEventListener('click', () => addDlg.close());
  $('btn-save-host').addEventListener('click', () => {
    const url = normalizeHostUrl($('ios-host-url').value);
    if (!url) { showToast('请输入有效链接'); return; }
    const name = $('ios-host-name').value.trim();
    const os = $('ios-host-os').value || '';
    const list = loadSavedHosts().filter((h) => normalizeHostUrl(h.url) !== url);
    list.unshift({ id: `manual_${Date.now()}`, url, name, os });
    saveHosts(list);
    $('ios-host-url').value = '';
    $('ios-host-name').value = '';
    addDlg.close();
    showToast('已添加电脑');
    refresh(true);
  });

  // How to add
  const howDlg = $('how-add-dialog');
  $('btn-how-to-add').addEventListener('click', () => howDlg.showModal());
  $('how-add-close').addEventListener('click', () => howDlg.close());
  $('how-add-primary-btn').addEventListener('click', () => howDlg.close());

  // Me navigation
  $('me-go-account').addEventListener('click', () => showMeSub('account'));
  document.querySelectorAll('[data-me-sub]').forEach((btn) => {
    btn.addEventListener('click', () => showMeSub(btn.dataset.meSub));
  });
  document.querySelectorAll('[data-me-back]').forEach((btn) => {
    btn.addEventListener('click', () => showMeSub(null));
  });
  document.querySelectorAll('.theme-option').forEach((btn) => {
    btn.addEventListener('click', () => applyThemeChoice(btn.dataset.themeChoice, true));
  });

  // P0 Fix: VPN toggle uses real state (never button text)
  $('btn-vpn-toggle').addEventListener('click', async () => {
    if (platform !== 'android' || state.vpnBusy) return;
    if (state.vpnPending) return showToast('正在接入，请稍候');
    state.vpnBusy = true;
    $('btn-vpn-toggle').disabled = true;
    $('btn-vpn-toggle').textContent = '处理中...';
    try {
      if (state.vpnRunning) {
        window.SyRemoteAndroid.disconnect();
        showToast('正在断开连接...');
      } else {
        await callAndroidAsync('connectWithOp');
        showToast('已发起连接');
      }
    } catch (err) {
      state.vpnError = err.message || 'VPN 连接失败';
      showToast(`操作失败: ${state.vpnError}`);
    } finally {
      setTimeout(() => {
        state.vpnBusy = false;
        refresh(true);
      }, 1200);
    }
  });

  $('btn-disconnect').addEventListener('click', async () => {
    if (platform !== 'android') return;
    const ok = await confirmAction('暂停连接？', '保留认证状态，随时可重新连接。', '暂停', '取消', false);
    if (!ok) return;
    state.vpnPending = false;
    window.SyRemoteAndroid.disconnect();
    setTimeout(() => refresh(true), 800);
  });

  $('btn-logout').addEventListener('click', async () => {
    if (platform !== 'android') return;
    const ok = await confirmAction('退出网络？', '将清除本机入网凭据，下次需重新登录或使用邀请链接。', '退出网络', '取消', true);
    if (!ok) return;
    state.vpnPending = false;
    window.SyRemoteAndroid.logout();
    setTimeout(() => refresh(true), 800);
  });

  $('ios-connect').addEventListener('click', () => $('btn-open-tailscale').click());
  $('ios-settings').addEventListener('click', () => {
    if (platform === 'ios') callIOS('openSettings').catch(() => showToast('请在系统设置中打开 SyRemote 的本地网络权限'));
  });
  $('btn-open-tailscale').addEventListener('click', () => {
    if (platform === 'ios') {
      nativeBridge.openTailscaleApp().catch((err) => showToast(`打开 Tailscale 失败: ${err.message || err}`));
    }
  });
  $('btn-ios-recheck').addEventListener('click', () => {
    switchTab('tab-devices');
    refresh(true);
  });

  // Smart paste & enroll (Android)
  $('btn-smart-paste').addEventListener('click', () => {
    if (platform !== 'android') return;
    try {
      const text = window.SyRemoteAndroid.readClipboard();
      const parsed = JSON.parse(window.SyRemoteAndroid.parseEnrollJSON(text || '') || '{}');
      if (parsed.loginServer) $('input-login-server').value = parsed.loginServer;
      if (parsed.authKey) $('input-auth-key').value = parsed.authKey;
      if (parsed.hostname) $('input-hostname').value = parsed.hostname;
      showToast(parsed.authKey || parsed.loginServer ? '已解析邀请信息' : '未识别到有效邀请链接');
    } catch { showToast('读取剪贴板失败'); }
  });
  $('btn-enroll').addEventListener('click', async () => {
    if (platform !== 'android') return;
    if (state.vpnBusy || state.vpnPending) return showToast('请等待当前接入完成');
    const server = $('input-login-server').value.trim();
    const key = $('input-auth-key').value.trim();
    const host = $('input-hostname').value.trim();
    if (!key) { $('enroll-feedback').textContent = '请填写预授权 Key 或邀请链接'; return; }
    const epoch = state.contextEpoch;
    state.vpnBusy = true;
    try {
      await callAndroidAsync('enrollWithOp', server, key, host);
      $('input-auth-key').value = '';
      watchVpnStartup(epoch);
    } catch (err) { showToast(err.message); }
    finally { state.vpnBusy = false; }
  });

  // Legacy Headscale API Key Sync (iOS) — preserves existing configs while honoring explicit disable/logout
  $('btn-save-hs-sync').addEventListener('click', () => {
    state.loggedOutThisSession = false;
    saveHsSyncConfig({
      enabled: true,
      serverUrl: $('ios-hs-url').value.trim(),
      apiKey: $('ios-hs-apikey').value.trim(),
      magicDnsSuffix: $('ios-hs-domain').value.trim(),
    });
    showToast('已保存同步配置');
    refresh(true);
  });
  $('btn-clear-hs-sync').addEventListener('click', () => {
    saveHsSyncConfig({});
    $('ios-hs-url').value = '';
    $('ios-hs-apikey').value = '';
    $('ios-hs-domain').value = '';
    showToast('已清除同步配置');
    refresh(true);
  });

  // Account Auth
  $('btn-assist-go-login').addEventListener('click', () => switchTab('tab-me', 'account'));
  $('mobile-auth-tab-login').addEventListener('click', () => setMobileAuthMode('login'));
  $('mobile-auth-tab-register').addEventListener('click', () => setMobileAuthMode('register'));
  $('btn-mobile-edit-server').addEventListener('click', () => {
    state.editAuthServer = true;
    updateMobileAuthServerFields();
    $('mobile-auth-server').focus();
  });

  $('btn-mobile-auth-submit').addEventListener('click', async () => {
    const serverUrl = $('mobile-auth-server').value.trim().replace(/\/+$/, '');
    const username = $('mobile-auth-username').value.trim();
    const password = $('mobile-auth-password').value;
    const displayName = $('mobile-auth-displayname').value.trim();
    const inviteCode = $('mobile-auth-invite').value.trim();
    const errEl = $('mobile-auth-error');
    const btn = $('btn-mobile-auth-submit');

    errEl.hidden = true;
    if (!serverUrl || !username || !password) {
      errEl.textContent = '请填写服务器地址、用户名和密码';
      errEl.hidden = false;
      return;
    }
    btn.disabled = true;
    try {
      const path = state.authMode === 'register' ? '/auth/register' : '/auth/login';
      const body = state.authMode === 'register' ? { username, password, displayName, inviteCode } : { username, password };
      const data = await callSyRemoteAPI('POST', path, body, serverUrl);
      const parsed = parseAuthResponse(data);
      bumpContextEpoch();
      state.loggedOutThisSession = false;
      state.account = {
        loggedIn: true,
        serverUrl,
        ...parsed,
      };
      state.accountDevices = [];
      state.assistGrants = [];
      try { localStorage.removeItem(IOS_HELPER_NODE_KEY); } catch { /* reset on account switch */ }
      saveAccount();
      $('mobile-auth-password').value = '';
      renderAccountCard();
      if (parsed.mustChangePassword) {
        openMobileForcePasswordDialog(password);
        showToast('密码已被重置，请先设置新密码');
        return;
      }
      showToast('已登录');
      switchTab('tab-devices');
      if (platform === 'android') {
        autoEnrollAndroid();
      } else {
        await refresh(true);
      }
    } catch (err) {
      errEl.textContent = err.message || '登录失败';
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });

  const mobileForcePwdDlg = $('mobile-force-password-dialog');
  if (mobileForcePwdDlg) {
    mobileForcePwdDlg.addEventListener('cancel', (e) => {
      e.preventDefault();
    });
    $('mobile-force-password-submit').addEventListener('click', async () => {
      const currentPassword = $('mobile-force-current-password').value;
      const newPassword = $('mobile-force-new-password').value;
      const confirmPassword = $('mobile-force-confirm-password').value;
      const errEl = $('mobile-force-password-error');
      const submitBtn = $('mobile-force-password-submit');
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
      try {
        const data = await callSyRemoteAPI('POST', '/auth/change-password', {
          currentPassword,
          newPassword,
        });
        const parsed = parseAuthResponse(data);
        bumpContextEpoch();
        state.account = {
          loggedIn: true,
          serverUrl: state.account.serverUrl,
          ...parsed,
        };
        saveAccount();
        $('mobile-force-current-password').value = '';
        $('mobile-force-new-password').value = '';
        $('mobile-force-confirm-password').value = '';
        mobileForcePwdDlg.close();
        renderAccountCard();
        showToast('新密码已设置成功');
        switchTab('tab-devices');
        if (platform === 'android') {
          autoEnrollAndroid();
        } else {
          await refresh(true);
        }
      } catch (err) {
        errEl.textContent = err.message || '修改密码失败';
        errEl.hidden = false;
      } finally {
        submitBtn.disabled = false;
      }
    });
    $('mobile-force-password-logout').addEventListener('click', logoutAccount);
  }

  $('btn-mobile-account-enroll').addEventListener('click', async () => {
    if (platform === 'android' && state.account.loggedIn) {
      await autoEnrollAndroid();
      return;
    }
    refresh(true);
  });
  async function logoutAccount() {
    if ($('mobile-force-password-submit').disabled) return;
    const ok = await confirmAction('退出账号？', '退出后将清除本机账号登录状态。', '退出账号', '取消', true);
    if (!ok || $('mobile-force-password-submit').disabled) return;
    if (mobileForcePwdDlg?.open) mobileForcePwdDlg.close();
    for (const id of ['mobile-force-current-password','mobile-force-new-password','mobile-force-confirm-password']) {
      $(id).value = '';
    }
    bumpContextEpoch();
    if (platform === 'android' && window.SyRemoteAndroid && typeof window.SyRemoteAndroid.cancelPendingEnroll === 'function') {
      try { window.SyRemoteAndroid.cancelPendingEnroll(); } catch { /* ignore */ }
    }
    if (assistExpiryTimer) {
      clearTimeout(assistExpiryTimer);
      assistExpiryTimer = null;
    }
    state.loggedOutThisSession = true;
    state.account = { loggedIn: false, serverUrl: state.account.serverUrl, token: '', expiresAt: '', plan: 'free', devicesCount: 0 };
    state.accountDevices = [];
    state.assistGrants = [];
    state.devices = [];
    try { localStorage.removeItem(IOS_HELPER_NODE_KEY); } catch { /* ignore */ }
    saveAccount();
    renderAccountCard();
    renderDevices();
    showMeSub(null);
    refresh(true);
    showToast('已退出账号');
  }
  $('btn-mobile-account-logout').addEventListener('click', logoutAccount);

  // Assist Controls
  const pidInput = $('mobile-assist-partner-id');
  pidInput.addEventListener('input', () => {
    const d = pidInput.value.replace(/\D/g, '').slice(0, 9);
    pidInput.value = d.length > 6 ? `${d.slice(0, 3)} ${d.slice(3, 6)} ${d.slice(6)}` : d.length > 3 ? `${d.slice(0, 3)} ${d.slice(3)}` : d;
  });
  $('btn-mobile-assist-connect').addEventListener('click', () => openAssistCodeDialog(pidInput.value));
  $('btn-mobile-clear-recent').addEventListener('click', () => {
    saveRecentPartners([]);
    renderAssistTab();
  });

  // iOS helper node confirmation dialog
  $('ios-helper-node-btn').addEventListener('click', () => openIOSHelperDialog(false));
  $('ios-helper-close').addEventListener('click', () => $('ios-helper-dialog').close());
  $('btn-confirm-helper-node').addEventListener('click', () => {
    const val = $('ios-helper-node-select').value;
    if (!val) { showToast('请先选择一个节点'); return; }
    try { localStorage.setItem(IOS_HELPER_NODE_KEY, val); } catch { /* ignore */ }
    $('ios-helper-dialog').close();
    updateIOSHelperNodeUI();
    if (state.pendingAssistAfterNodePick) {
      state.pendingAssistAfterNodePick = false;
      openAssistCodeDialog($('mobile-assist-partner-id').value);
    }
  });

  // Assist verification code sheet
  $('assist-code-close').addEventListener('click', () => $('assist-code-dialog').close());
  $('assist-code-cancel').addEventListener('click', () => $('assist-code-dialog').close());
  $('assist-code-submit').addEventListener('click', async () => {
    const code = $('mobile-assist-code-input').value.trim();
    const errEl = $('mobile-assist-code-error');
    const btn = $('assist-code-submit');
    if (!code) { errEl.textContent = '请输入验证码'; errEl.hidden = false; return; }
    errEl.hidden = true;
    btn.disabled = true;
    const epoch = state.contextEpoch;
    try {
      const payload = { partnerId: state.assistTargetPartnerId, code };
      if (platform === 'android') {
        const helperIdentity = getAndroidHelperIdentity();
        if (!helperIdentity) {
          throw new Error('请先在「我的 → 账号」同步接入本机节点后再发起协助');
        }
        Object.assign(payload, helperIdentity);
      } else {
        const picked = getValidatedIOSHelperNode();
        if (!picked) {
          throw new Error('请先确认本机对应的节点后再发起协助');
        }
        payload.helperNodeId = Number(picked.id);
      }

      const res = await callSyRemoteAPI('POST', '/assist/connect', payload);
      if (epoch !== state.contextEpoch) return;

      const target = res && res.target ? res.target : {};
      addRecentPartner(state.assistTargetPartnerId, target.givenName || target.name);
      $('assist-code-dialog').close();
      await loadAssistGrants();

      const candidateUrls = Array.isArray(target.urls) && target.urls.length > 0
        ? target.urls
        : [normalizeHostUrl(target.dnsName || target.ipv4)].filter(Boolean);
      const fallbackUrl = candidateUrls[0] || '';

      let probeResult = { reachable: false, url: fallbackUrl, activeSessions: null };
      if (platform === 'android') {
        probeResult = (await nativeBridge.waitAssistTargetAsync(target.nodeId, target.dnsName, fallbackUrl)) || probeResult;
      } else {
        for (const candidate of candidateUrls) {
          const pr = await probeHostOnIOSOrPWA({ url: candidate });
          if (pr && pr.reachable) {
            probeResult = {
              reachable: true,
              url: pr.url || candidate,
              activeSessions: pr.activeSessions,
            };
            break;
          }
        }
      }
      if (epoch !== state.contextEpoch) return;

      if (!probeResult.reachable || !probeResult.url) {
        showToast('已获临时授权，但目标暂不可达，请稍后重试或结束授权');
        return;
      }
      showToast('已获授权，正在打开控制画面');
      const sessions = Number.isFinite(Number(probeResult.activeSessions))
        ? Number(probeResult.activeSessions)
        : 0;
      await connectDevice({
        hostName: target.givenName || target.name || '远程协助',
        online: true,
        probe: { reachable: true, url: probeResult.url, activeSessions: sessions },
      });
    } catch (err) {
      if (epoch !== state.contextEpoch) return;
      errEl.textContent = err.message || '验证码错误';
      errEl.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });

  // Device Detail Sheet
  $('detail-close').addEventListener('click', () => $('detail-dialog').close());
  $('detail-connect-btn').addEventListener('click', () => {
    const d = state.selectedDevice;
    $('detail-dialog').close();
    if (d) connectDevice(d);
  });
  $('detail-rename-btn').addEventListener('click', () => {
    const d = state.selectedDevice;
    if (!d) return;
    $('detail-dialog').close();
    state.renameDevice = d;
    $('mobile-rename-input').value = d.hostName || '';
    $('mobile-rename-error').hidden = true;
    $('rename-dialog').showModal();
  });
  $('detail-delete-btn').addEventListener('click', async () => {
    const d = state.selectedDevice;
    if (!d) return;
    $('detail-dialog').close();
    if (d.manualSaved) {
      saveHosts(loadSavedHosts().filter((h) => normalizeHostUrl(h.url) !== normalizeHostUrl(d.url)));
      showToast('已移除本地快捷方式');
      refresh(true);
      return;
    }
    const owned = findVerifiedOwnedAccountDevice(d);
    if (!owned) {
      showToast('无法核验该设备的账号归属，已停止移除');
      return;
    }
    const epoch = state.contextEpoch;
    const ok = await confirmAction(`移除设备「${d.hostName}」？`, '该设备将从当前账号解绑。', '移除设备', '取消', true);
    if (!ok || epoch !== state.contextEpoch || !findVerifiedOwnedAccountDevice(d)) return;
    try {
      await callSyRemoteAPI('DELETE', `/devices/${owned.id}`, { binding: d.binding });
      if (epoch !== state.contextEpoch) return;
      showToast('已移除设备');
      refresh(true);
    } catch (err) {
      showToast(`移除失败: ${err.message}`);
    }
  });
  $('exit-entry').addEventListener('click', () => openExitPicker());
  $('connection-exit').addEventListener('click', () => openExitPicker());
  $('exit-select').addEventListener('change', () => { $('exit-lan').disabled = !$('exit-select').value; });
  $('exit-save').addEventListener('click', applyExit);
  $('exit-close').addEventListener('click', () => $('exit-dialog').close());
  $('detail-exit-btn').addEventListener('click', () => {
    const d = state.selectedDevice;
    if (!d || d.epoch !== state.contextEpoch || !isProEnabled() || platform !== 'android') return;
    const peer = state.devices.find(p => p.id === d.id && p.publicKey === d.publicKey);
    if (!peer || (!exitCandidate(peer) && !currentExit(peer))) return showToast('节点状态已变化，请刷新后重试');
    $('detail-dialog').close();
    openExitPicker(peer);
  });

  // Rename sheet
  $('rename-close').addEventListener('click', () => $('rename-dialog').close());
  $('rename-cancel').addEventListener('click', () => $('rename-dialog').close());
  $('rename-save').addEventListener('click', async () => {
    const d = state.renameDevice;
    const name = $('mobile-rename-input').value.trim();
    if (!d || !name) { $('mobile-rename-error').textContent = '请输入有效名称'; $('mobile-rename-error').hidden = false; return; }
    const owned = findVerifiedOwnedAccountDevice(d);
    if (!owned || d.removing) { $('mobile-rename-error').textContent = '无法核验该设备的账号归属'; $('mobile-rename-error').hidden = false; return; }
    try {
      await callSyRemoteAPI('PATCH', `/devices/${owned.id}`, { displayName: name, binding: d.binding });
      if (d.epoch !== state.contextEpoch) return;
      $('rename-dialog').close();
      $('device-search').value = '';
      showToast('已重命名');
      refresh(true);
    } catch (err) {
      $('mobile-rename-error').textContent = err.message;
      $('mobile-rename-error').hidden = false;
    }
  });

  const checkUpdateBtn = $('btn-mobile-check-update');
  const installUpdateBtn = $('btn-mobile-install-update');
  const updateStatusEl = $('mobile-update-status');
  if (checkUpdateBtn && installUpdateBtn && updateStatusEl) {
    let lastMobileUpdate = null;
    const compareSemver = (cur, lat) => {
      const p = (v) => String(v || '').trim().replace(/^[vV]/, '').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
      const a = p(cur);
      const b = p(lat);
      for (let i = 0; i < Math.max(a.length, b.length, 3); i += 1) {
        if ((b[i] || 0) !== (a[i] || 0)) return (b[i] || 0) > (a[i] || 0);
      }
      return false;
    };
    const isAllowedReleaseUrl = (raw) => {
      try {
        const u = new URL(String(raw || ''));
        return u.protocol === 'https:' && u.hostname === 'github.com' && u.pathname.startsWith('/xiaoguan521/syremote/releases/');
      } catch {
        return false;
      }
    };
    checkUpdateBtn.addEventListener('click', async () => {
      checkUpdateBtn.disabled = true;
      updateStatusEl.textContent = '正在检查...';
      try {
        let res;
        if (platform === 'android' && window.SyRemoteAndroid && typeof window.SyRemoteAndroid.checkUpdateAsync === 'function') {
          res = await callAndroidAsync('checkUpdateAsync');
          if (typeof res === 'string') res = JSON.parse(res || '{}');
        } else {
          const curText = ($('about-version')?.textContent || 'v0.0.0').replace(/^[vV]/, '');
          const resp = await fetch('https://api.github.com/repos/xiaoguan521/syremote/releases/latest', {
            headers: { Accept: 'application/vnd.github+json' },
          });
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          const rel = await resp.json();
          const latestVersion = String(rel.tag_name || '').replace(/^[vV]/, '');
          res = {
            currentVersion: curText,
            latestVersion,
            updateAvailable: compareSemver(curText, latestVersion),
            releaseUrl: rel.html_url || '',
            mode: 'browser',
          };
        }
        lastMobileUpdate = res;
        if (res.updateAvailable) {
          updateStatusEl.textContent = `发现 v${res.latestVersion}`;
          installUpdateBtn.textContent = res.mode === 'android-apk' ? '下载并更新' : '前往下载';
          installUpdateBtn.hidden = false;
          showToast(`发现新版本 v${res.latestVersion}`);
        } else {
          updateStatusEl.textContent = `已是最新 (v${res.currentVersion})`;
          installUpdateBtn.hidden = true;
          showToast('当前已是最新版本');
        }
      } catch (err) {
        updateStatusEl.textContent = `检查失败`;
        showToast(`检查更新失败: ${err.message || err}`);
      } finally {
        checkUpdateBtn.disabled = false;
      }
    });
    installUpdateBtn.addEventListener('click', async () => {
      if (!lastMobileUpdate) return;
      if (platform === 'android' && lastMobileUpdate.mode === 'android-apk') {
        installUpdateBtn.disabled = true;
        installUpdateBtn.textContent = '下载校验中...';
        try {
          const out = await callAndroidAsync(
            'installUpdateAsync',
            lastMobileUpdate.downloadUrl || '',
            lastMobileUpdate.checksumsUrl || '',
            lastMobileUpdate.assetName || ''
          );
          const parsed = typeof out === 'string' ? JSON.parse(out || '{}') : out;
          showToast((parsed && parsed.message) || '正在调起系统安装器', 5000);
        } catch (err) {
          showToast(`更新失败: ${err.message || err}`, 5000);
        } finally {
          installUpdateBtn.disabled = false;
          installUpdateBtn.textContent = '下载并更新';
        }
      } else if (isAllowedReleaseUrl(lastMobileUpdate.releaseUrl)) {
        window.open(lastMobileUpdate.releaseUrl, '_blank', 'noopener');
      } else {
        showToast('发布页地址无效');
      }
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refresh(false);
  });
}

function init() {
  initTheme();
  loadAccount();
  setupUIForPlatform();
  setupEvents();
  renderAccountCard();
  if (state.account.loggedIn && state.account.mustChangePassword) {
    openMobileForcePasswordDialog();
    return;
  }
  refresh(true);
}

window.__syremoteRefresh = () => refresh(false);
window.addEventListener('DOMContentLoaded', init);
