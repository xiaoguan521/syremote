'use strict';

/**
 * SyRemote Tauri v2 Frontend Application.
 * - Uses Tauri v2 IPC (`window.__TAURI__.core.invoke`) and events.
 * - Zero untrusted innerHTML interpolation (all node/peer strings via textContent).
 * - Prominent Host switch + Headscale ACL tags ("谁控制谁靠开关和 ACL 定").
 * - Native <dialog> confirmations & popover="manual" toast notifications.
 * - Built-in auto-updater UI for portable single-file & installed modes.
 */

const $ = (id) => document.getElementById(id);

const tauriCore = window.__TAURI__ && window.__TAURI__.core;
const tauriEvent = window.__TAURI__ && window.__TAURI__.event;
const tauriClipboard = window.__TAURI__ && window.__TAURI__.clipboardManager;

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
};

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
function switchTab(targetId) {
  const tabBtns = document.querySelectorAll('.nav-tab');
  tabBtns.forEach((b) => {
    const isTarget = b.getAttribute('data-tab') === targetId;
    b.classList.toggle('active', isTarget);
    b.setAttribute('aria-selected', isTarget ? 'true' : 'false');
  });
  document.querySelectorAll('.tab-panel').forEach((p) => {
    p.classList.toggle('active', p.id === targetId);
  });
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

// --- Device Card ---
function createDeviceCard(device, currentExitNode) {
  const card = document.createElement('article');
  card.className = 'device-card';

  const reachable = Boolean(device.probe && device.probe.reachable);
  const isSelf = Boolean(state.status && state.status.selfNode && state.status.selfNode.id === device.id);
  const isCurrentExit = Boolean(currentExitNode && (
    currentExitNode === device.dnsName ||
    currentExitNode === device.ipv4 ||
    (Array.isArray(device.ips) && device.ips.includes(currentExitNode))
  ));

  // Header
  const header = document.createElement('div');
  header.className = 'device-card-header';

  const nameEl = document.createElement('div');
  nameEl.className = 'device-name';
  const nameText = document.createElement('span');
  nameText.textContent = device.hostName || device.dnsName || '未知节点';
  const osPill = document.createElement('span');
  osPill.className = 'os-pill';
  osPill.textContent = device.os || '未知';
  nameEl.append(nameText, osPill);

  const dot = document.createElement('span');
  dot.className = `status-dot ${device.online ? 'dot-green' : 'dot-gray'}`;
  dot.title = device.online ? '在线' : '离线';
  header.append(nameEl, dot);
  card.appendChild(header);

  // Tags (Online, Direct/Relay, Exit, ACL Tags)
  const tags = document.createElement('div');
  tags.className = 'device-tags';

  const onlineTag = document.createElement('span');
  onlineTag.className = `tag ${device.online ? 'tag-online' : 'tag-offline'}`;
  onlineTag.textContent = device.online ? '在线' : '离线';
  tags.appendChild(onlineTag);

  if (device.online) {
    const connTag = document.createElement('span');
    connTag.className = `tag ${device.isDirect ? 'tag-direct' : 'tag-relay'}`;
    connTag.textContent = device.isDirect
      ? '直连 · 免流量'
      : (device.relay ? `DERP (${device.relay}) · 计中转` : '中继 · 计中转');
    tags.appendChild(connTag);
  }

  if (isCurrentExit) {
    const exitTag = document.createElement('span');
    exitTag.className = 'tag tag-exit';
    exitTag.textContent = '当前出口';
    tags.appendChild(exitTag);
  } else if (device.exitNodeOption) {
    const exitOptTag = document.createElement('span');
    exitOptTag.className = 'tag';
    exitOptTag.textContent = '支持出口';
    tags.appendChild(exitOptTag);
  }

  if (Array.isArray(device.tags)) {
    for (const aclTag of device.tags) {
      const pill = document.createElement('span');
      pill.className = 'tag tag-acl';
      pill.textContent = aclTag;
      tags.appendChild(pill);
    }
  }
  card.appendChild(tags);

  // Info List
  const infoList = document.createElement('div');
  infoList.className = 'device-info-list';

  if (device.ipv4) {
    const row = document.createElement('div');
    row.className = 'device-info-item';
    const label = document.createElement('span');
    label.textContent = 'IP';
    const val = document.createElement('strong');
    val.className = 'code-val';
    val.textContent = device.ipv4;
    row.append(label, val);
    infoList.appendChild(row);
  }

  if (device.dnsName) {
    const row = document.createElement('div');
    row.className = 'device-info-item';
    const label = document.createElement('span');
    label.textContent = '域名';
    const val = document.createElement('span');
    val.textContent = device.dnsName;
    row.append(label, val);
    infoList.appendChild(row);
  }

  const remoteRow = document.createElement('div');
  remoteRow.className = 'device-info-item';
  const remoteLabel = document.createElement('span');
  remoteLabel.textContent = '远程状态';
  const remoteVal = document.createElement('span');
  remoteVal.style.color = reachable ? 'var(--success)' : 'var(--text-muted)';
  remoteVal.textContent = reachable
    ? '已就绪 (可控制)'
    : (device.online ? '未开启被控或 ACL 限制' : '离线');
  remoteRow.append(remoteLabel, remoteVal);
  infoList.appendChild(remoteRow);

  card.appendChild(infoList);

  // Actions
  const actions = document.createElement('div');
  actions.className = 'device-actions';

  if (reachable && device.probe && device.probe.url) {
    const connectBtn = document.createElement('button');
    connectBtn.type = 'button';
    connectBtn.className = 'btn btn-primary';
    connectBtn.textContent = '发起远程控制';
    connectBtn.addEventListener('click', async () => {
      try {
        await invoke('open_device', {
          rawUrl: device.probe.url,
          title: device.hostName || device.dnsName,
        });
        showToast(`正在连接到 ${device.hostName || device.dnsName}...`);
      } catch (err) {
        showToast(`无法打开远程窗口: ${err}`);
      }
    });
    actions.appendChild(connectBtn);
  }

  if (device.exitNodeOption && device.online && !isSelf) {
    const exitBtn = document.createElement('button');
    exitBtn.type = 'button';
    exitBtn.className = isCurrentExit ? 'btn btn-outline btn-sm' : 'btn btn-ghost btn-sm';
    exitBtn.textContent = isCurrentExit ? '取消使用此出口节点' : '设为此设备作为出口';
    exitBtn.addEventListener('click', async () => {
      exitBtn.disabled = true;
      try {
        if (isCurrentExit) {
          await invoke('set_exit_node', { target: '', allowLan: true });
          showToast('已取消出口节点');
        } else {
          await invoke('set_exit_node', {
            target: device.dnsName || device.ipv4,
            allowLan: true,
          });
          showToast(`已将 ${device.hostName} 设为出口节点`);
        }
        await refresh();
      } catch (err) {
        showToast(`设置出口节点失败: ${err}`);
      } finally {
        exitBtn.disabled = false;
      }
    });
    actions.appendChild(exitBtn);
  }

  card.appendChild(actions);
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

  container.replaceChildren(...filtered.map((d) => createDeviceCard(d, currentExitNode)));
}

function renderHostQuickSwitch(hostEnabled, hostHealthy) {
  const btn = $('header-host-btn');
  const label = $('header-host-label');
  if (!btn || !label) return;
  btn.classList.toggle('off', !hostEnabled);
  btn.setAttribute('aria-pressed', hostEnabled ? 'true' : 'false');
  if (!hostEnabled) {
    label.textContent = '仅主控 (禁被控)';
  } else if (hostHealthy) {
    label.textContent = '允许被控 · 运行中';
  } else {
    label.textContent = '允许被控';
  }
}

function renderQuota(quota) {
  if (!quota || typeof quota !== 'object') return;
  const usedStr = formatBytes(quota.relayBytesUsed);
  const limitStr = formatBytes(quota.limitBytes);
  const remStr = formatBytes(quota.remainingBytes);
  const directStr = formatBytes(quota.directBytesUsed);
  const pct = Math.min(100, Math.max(0, Number(quota.percent) || 0));

  const pill = $('header-quota-pill');
  if (pill) {
    pill.textContent = quota.expired
      ? `中转已耗尽 (${limitStr})`
      : `中转 ${usedStr} / ${limitStr}`;
    pill.className = `quota-pill${quota.expired || pct >= 90 ? ' danger' : pct >= 75 ? ' warn' : ''}`;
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
  fill.className = `quota-bar-fill${quota.expired || pct >= 90 ? ' danger' : pct >= 75 ? ' warn' : ''}`;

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
        $('service-alert-msg').textContent = '内置网络守护进程尚未启动，可在「入网与更新」中加入网络或点击右侧启动';
      } else {
        $('service-alert').classList.add('hidden');
      }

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

    if (self) {
      $('my-hostname').textContent = self.hostName || '-';
      $('my-ipv4').textContent = self.ipv4 || (self.ips && self.ips[0]) || '-';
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

function setupEvents() {
  $('refresh-btn').addEventListener('click', () => refresh(true));
  $('device-search').addEventListener('input', renderDevices);
  $('filter-online-only').addEventListener('change', renderDevices);
  $('filter-controllable-only').addEventListener('change', renderDevices);

  $('header-host-btn').addEventListener('click', () => {
    const current = Boolean(state.config && state.config.hostEnabled);
    handleToggleHost(!current);
  });

  $('toggle-host').addEventListener('change', (e) => {
    handleToggleHost(e.target.checked);
  });

  $('btn-copy-ip').addEventListener('click', async () => {
    const ip = $('my-ipv4').textContent;
    if (ip && ip !== '-') {
      await copyText(ip);
      showToast('已复制 IPv4 地址');
    }
  });

  $('btn-copy-url').addEventListener('click', async () => {
    const url = $('my-remote-url').value;
    if (url) {
      await copyText(url);
      showToast('已复制本机远程桌面控制链接');
    } else {
      showToast('请先入网并开启远程被控');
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
