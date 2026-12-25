'use strict';

/**
 * SyRemote Renderer Application.
 * Manages device discovery, remote desktop connection, local host status,
 * exit node routing, and network enrollment.
 */

const $ = (id) => document.getElementById(id);

let state = {
  config: null,
  status: null,
  devices: [],
  onlineCount: 0,
  refreshing: false,
  timer: null,
  activeTab: 'tab-devices',
};

// --- Toast Notification ---
let toastTimer = null;
function showToast(message, duration = 3000) {
  const toast = $('toast');
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.classList.remove('show');
  }, duration);
}

// --- Navigation Tabs ---
function setupTabs() {
  const tabBtns = document.querySelectorAll('.nav-tab');
  tabBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const targetId = btn.getAttribute('data-tab');
      tabBtns.forEach((b) => {
        b.classList.remove('active');
        b.setAttribute('aria-selected', 'false');
      });
      document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));

      btn.classList.add('active');
      btn.setAttribute('aria-selected', 'true');
      const panel = $(targetId);
      if (panel) panel.classList.add('active');
      state.activeTab = targetId;
    });
  });
}

// --- Device Card Component ---
function createDeviceCard(device, currentExitNode) {
  const card = document.createElement('article');
  card.className = 'device-card';

  const reachable = Boolean(device.probe && device.probe.reachable);
  const isSelf = Boolean(state.status && state.status.self && state.status.self.id === device.id);
  const isCurrentExit = Boolean(currentExitNode && (
    currentExitNode === device.dnsName ||
    currentExitNode === device.ipv4 ||
    (device.ips && device.ips.includes(currentExitNode))
  ));

  // 1. Header
  const header = document.createElement('div');
  header.className = 'device-card-header';

  const titleWrap = document.createElement('div');
  titleWrap.className = 'device-title-wrap';

  const nameEl = document.createElement('div');
  nameEl.className = 'device-name';
  nameEl.textContent = device.hostName || device.dnsName || '未知节点';

  const osPill = document.createElement('span');
  osPill.className = 'os-pill';
  osPill.textContent = device.os || '未知';

  nameEl.appendChild(osPill);
  titleWrap.appendChild(nameEl);
  header.appendChild(titleWrap);

  // Status indicator dot
  const dot = document.createElement('span');
  dot.className = `status-dot ${device.online ? 'dot-green' : 'dot-gray'}`;
  dot.title = device.online ? '在线' : '离线';
  header.appendChild(dot);
  card.appendChild(header);

  // 2. Tags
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
    const exitActiveTag = document.createElement('span');
    exitActiveTag.className = 'tag tag-exit';
    exitActiveTag.textContent = '当前出口';
    tags.appendChild(exitActiveTag);
  } else if (device.exitNodeOption) {
    const exitOptionTag = document.createElement('span');
    exitOptionTag.className = 'tag';
    exitOptionTag.textContent = '支持出口';
    tags.appendChild(exitOptionTag);
  }

  card.appendChild(tags);

  // 3. Info List
  const infoList = document.createElement('div');
  infoList.className = 'device-info-list';

  if (device.ipv4) {
    const ipRow = document.createElement('div');
    ipRow.className = 'device-info-item';
    const ipLabel = document.createElement('span');
    ipLabel.textContent = 'IP';
    const ipVal = document.createElement('strong');
    ipVal.className = 'code-val';
    ipVal.textContent = device.ipv4;
    ipRow.append(ipLabel, ipVal);
    infoList.appendChild(ipRow);
  }

  if (device.dnsName) {
    const dnsRow = document.createElement('div');
    dnsRow.className = 'device-info-item';
    const dnsLabel = document.createElement('span');
    dnsLabel.textContent = '域名';
    const dnsVal = document.createElement('span');
    dnsVal.textContent = device.dnsName;
    dnsRow.append(dnsLabel, dnsVal);
    infoList.appendChild(dnsRow);
  }

  const remoteRow = document.createElement('div');
  remoteRow.className = 'device-info-item';
  const remoteLabel = document.createElement('span');
  remoteLabel.textContent = '远程服务';
  const remoteVal = document.createElement('span');
  remoteVal.style.color = reachable ? 'var(--success)' : 'var(--text-muted)';
  remoteVal.textContent = reachable ? '已就绪 (可控制)' : '未检测到';
  remoteRow.append(remoteLabel, remoteVal);
  infoList.appendChild(remoteRow);

  card.appendChild(infoList);

  // 4. Actions
  const actions = document.createElement('div');
  actions.className = 'device-actions';

  if (reachable && device.probe && device.probe.url) {
    const connectBtn = document.createElement('button');
    connectBtn.className = 'btn btn-primary';
    connectBtn.innerHTML = `
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/></svg>
      远程控制
    `;
    connectBtn.addEventListener('click', async () => {
      try {
        await window.syremote.openDevice(device.probe.url, device.hostName || device.dnsName);
        showToast(`正在连接到 ${device.hostName}...`);
      } catch (err) {
        showToast(`无法打开远程窗口: ${err && err.message ? err.message : err}`);
      }
    });
    actions.appendChild(connectBtn);
  }

  // Exit node toggle button
  if (device.exitNodeOption && device.online && !isSelf) {
    const exitBtn = document.createElement('button');
    exitBtn.className = isCurrentExit ? 'btn btn-outline btn-sm' : 'btn btn-ghost btn-sm';
    exitBtn.textContent = isCurrentExit ? '取消使用此出口节点' : '设为此设备作为出口';
    exitBtn.addEventListener('click', async () => {
      exitBtn.disabled = true;
      try {
        if (isCurrentExit) {
          await window.syremote.setExitNode('');
          showToast('已取消出口节点');
        } else {
          await window.syremote.setExitNode(device.dnsName || device.ipv4);
          showToast(`已将 ${device.hostName} 设为出口节点`);
        }
        await refresh();
      } catch (err) {
        showToast(`设置出口节点失败: ${err.message}`);
      } finally {
        exitBtn.disabled = false;
      }
    });
    actions.appendChild(exitBtn);
  }

  card.appendChild(actions);
  return card;
}

// --- Render Devices Grid ---
function renderDevices() {
  const container = $('devices-container');
  const searchFilter = ($('device-search').value || '').trim().toLowerCase();
  const onlineOnly = $('filter-online-only').checked;

  const currentExitNode = (state.config && state.config.exitNode) || '';

  const filtered = state.devices.filter((device) => {
    if (onlineOnly && !device.online) return false;
    if (!searchFilter) return true;
    const matchName = (device.hostName || '').toLowerCase().includes(searchFilter);
    const matchDns = (device.dnsName || '').toLowerCase().includes(searchFilter);
    const matchIp = (device.ipv4 || '').includes(searchFilter);
    const matchOs = (device.os || '').toLowerCase().includes(searchFilter);
    return matchName || matchDns || matchIp || matchOs;
  });

  if (!filtered.length) {
    if (!state.devices.length) {
      container.innerHTML = `
        <div class="empty-state">
          <svg width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" style="margin-bottom:12px;opacity:0.4"><rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/></svg>
          <h3>暂无其他设备</h3>
          <p class="muted">在另一台电脑上运行 SyRemote 并加入同一个网络，即可在此处一键发起远程控制。</p>
        </div>
      `;
    } else {
      container.innerHTML = `
        <div class="empty-state">
          <p class="muted">没有匹配的设备。</p>
        </div>
      `;
    }
    return;
  }

  container.replaceChildren(...filtered.map((d) => createDeviceCard(d, currentExitNode)));
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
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
    if (quota.expired) {
      alertEl.classList.remove('hidden');
      $('quota-expired-msg').textContent = `中转流量已达 ${limitStr} 上限，本机已自动注销退出网络。请重新申请预授权 Key 入网（直连流量不计入额度）。`;
    } else {
      alertEl.classList.add('hidden');
    }
  }

  const usedEl = $('quota-used-label');
  if (usedEl) usedEl.textContent = `${usedStr} / ${limitStr}`;
  const pctEl = $('quota-percent-label');
  if (pctEl) pctEl.textContent = `${pct}%`;
  const remEl = $('quota-remaining-label');
  if (remEl) remEl.textContent = quota.expired ? '0 B（已失效）' : remStr;
  const directEl = $('quota-direct-label');
  if (directEl) directEl.textContent = `${directStr} (免费 ∞)`;

  const track = $('quota-progress-track');
  if (track) track.setAttribute('aria-valuenow', String(Math.round(pct)));
  const fill = $('quota-bar-fill');
  if (fill) {
    fill.style.width = `${pct}%`;
    fill.className = `quota-bar-fill${quota.expired || pct >= 90 ? ' danger' : pct >= 75 ? ' warn' : ''}`;
  }

  const badge = $('quota-status-badge');
  if (badge) {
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
}

// --- Refresh Main Data ---
async function refresh(isManual = false) {
  if (state.refreshing) return;
  state.refreshing = true;

  const refreshIcon = $('refresh-icon');
  if (isManual && refreshIcon) refreshIcon.classList.add('spinning');

  try {
    const [cfg, devRes] = await Promise.all([
      window.syremote.getConfig(),
      window.syremote.listDevices(),
    ]);

    state.config = cfg;
    if (devRes.quota) {
      renderQuota(devRes.quota);
    }

    if (!devRes.ok) {
      // Handle disconnected or error state
      $('header-dot').className = 'status-dot dot-yellow';
      $('header-status-text').textContent = devRes.quota && devRes.quota.expired
        ? '中转额度已耗尽 · 已注销'
        : '未加入网络或服务未连接';

      if (devRes.daemonHint) {
        $('service-alert').classList.remove('hidden');
        $('service-alert-msg').textContent = devRes.daemonHint;
      } else if (devRes.serviceStatus === 'STOPPED' || devRes.serviceStatus === 'NOT_INSTALLED') {
        $('service-alert').classList.remove('hidden');
        $('service-alert-msg').textContent = '内置网络守护进程尚未启动，可在「入网与设置」中加入网络或点击右侧启动';
      } else {
        $('service-alert').classList.add('hidden');
      }

      state.devices = [];
      $('online-count').textContent = '0';
      renderDevices();
      return;
    }

    $('service-alert').classList.add('hidden');
    state.status = devRes.status;
    state.devices = devRes.devices || [];

    const self = devRes.status.self;
    const backendState = devRes.status.backendState || 'Running';

    // Update Header
    if (backendState === 'Running') {
      $('header-dot').className = 'status-dot dot-green';
      $('header-status-text').textContent = self ? `${self.hostName} · 已入网` : '已连接网络';
    } else {
      $('header-dot').className = 'status-dot dot-yellow';
      $('header-status-text').textContent = `网络状态: ${backendState}`;
    }

    const onlineDevices = state.devices.filter((d) => d.online);
    state.onlineCount = onlineDevices.length;
    $('online-count').textContent = String(state.onlineCount);

    // Update Local Tab
    if (self) {
      $('my-hostname').textContent = self.hostName || '-';
      $('my-ipv4').textContent = self.ipv4 || (self.ips && self.ips[0]) || '-';
      $('my-dns').textContent = self.dnsName || '-';
      $('my-login-server').textContent = cfg.loginServer || 'Tailscale 官方控制面';

      const myUrl = devRes.selfUrls && devRes.selfUrls[0] ? devRes.selfUrls[0] : '';
      $('my-remote-url').value = myUrl;

      $('my-backend-badge').textContent = backendState;
      $('my-backend-badge').className = `badge ${backendState === 'Running' ? 'tag-online' : ''}`;
    }

    const hostHealthy = devRes.hostHealthy;
    const hostPill = $('my-host-pill');
    if (cfg.hostEnabled && hostHealthy) {
      hostPill.textContent = '运行中 (127.0.0.1:17581)';
      hostPill.className = 'status-pill pill-green';
      $('toggle-host').checked = true;
    } else if (cfg.hostEnabled && !hostHealthy) {
      hostPill.textContent = '启动中 / 端口探测中';
      hostPill.className = 'status-pill pill-yellow';
      $('toggle-host').checked = true;
    } else {
      hostPill.textContent = '已停用';
      hostPill.className = 'status-pill pill-gray';
      $('toggle-host').checked = false;
    }

    $('toggle-advertise-exit').checked = Boolean(cfg.advertiseExitNode);

    // Exit Node status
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

    // Update Network inputs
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

// --- Initialize Event Listeners ---
function setupEvents() {
  $('refresh-btn').addEventListener('click', () => refresh(true));
  $('device-search').addEventListener('input', renderDevices);
  $('filter-online-only').addEventListener('change', renderDevices);

  // Copy IP
  $('btn-copy-ip').addEventListener('click', () => {
    const ip = $('my-ipv4').textContent;
    if (ip && ip !== '-') {
      window.syremote.copyToClipboard(ip);
      showToast('已复制 IPv4 地址');
    }
  });

  // Copy My Remote URL
  $('btn-copy-url').addEventListener('click', () => {
    const url = $('my-remote-url').value;
    if (url) {
      window.syremote.copyToClipboard(url);
      showToast('已复制本机远程桌面控制链接');
    } else {
      showToast('远程地址尚未就绪');
    }
  });

  // Toggle Remote Host
  $('toggle-host').addEventListener('change', async (e) => {
    const enabled = e.target.checked;
    showToast(enabled ? '正在开启远程服务...' : '正在关闭远程服务...');
    try {
      await window.syremote.toggleHost(enabled);
      await refresh();
      showToast(enabled ? '本机远程桌面被控已开启' : '本机远程桌面被控已停止');
    } catch (err) {
      showToast(`切换远程服务失败: ${err.message}`);
      e.target.checked = !enabled;
    }
  });

  // Toggle Advertise Exit Node
  $('toggle-advertise-exit').addEventListener('change', async (e) => {
    const enabled = e.target.checked;
    try {
      await window.syremote.toggleAdvertiseExitNode(enabled);
      await refresh();
      showToast(enabled ? '已开启出口节点广播' : '已关闭出口节点广播');
    } catch (err) {
      showToast(`切换出口广播失败: ${err.message}`);
      e.target.checked = !enabled;
    }
  });

  // Clear Exit Node
  $('btn-clear-exit').addEventListener('click', async () => {
    try {
      await window.syremote.setExitNode('');
      showToast('已取消出口节点');
      await refresh();
    } catch (err) {
      showToast(`取消出口节点失败: ${err.message}`);
    }
  });

  // Start Service button
  $('btn-start-service').addEventListener('click', async () => {
    const btn = $('btn-start-service');
    btn.disabled = true;
    btn.textContent = '启动中...';
    try {
      const res = await window.syremote.startService();
      if (res.success) {
        showToast('网络守护进程已启动');
      } else {
        showToast(res.hint || `启动服务失败: ${res.status || res.reason}`, 5000);
      }
      setTimeout(refresh, 2000);
    } catch (err) {
      showToast(`启动服务错误: ${err.message}`);
    } finally {
      btn.disabled = false;
      btn.textContent = '启动网络服务';
    }
  });

  // Toggle Eye Password
  $('btn-toggle-eye').addEventListener('click', () => {
    const input = $('input-auth-key');
    input.type = input.type === 'password' ? 'text' : 'password';
  });

  // Smart Paste Helper
  $('btn-smart-paste').addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      const parsed = await window.syremote.parseEnrollString(text);
      if (parsed) {
        if (parsed.loginServer) $('input-login-server').value = parsed.loginServer;
        if (parsed.authKey) $('input-auth-key').value = parsed.authKey;
        if (parsed.hostname) $('input-hostname').value = parsed.hostname;
        showToast('已自动从剪贴板提取入网配置信息');
      } else {
        showToast('剪贴板中未识别到有效 Key 或邀请链接');
      }
    } catch (err) {
      showToast('读取剪贴板需要权限或失败');
    }
  });

  // Enroll
  $('btn-enroll').addEventListener('click', async () => {
    const loginServer = $('input-login-server').value.trim();
    const authKey = $('input-auth-key').value.trim();
    const hostname = $('input-hostname').value.trim();

    const feedback = $('enroll-feedback');
    const enrollBtn = $('btn-enroll');

    feedback.textContent = '正在连接控制服务器并加入网络...';
    enrollBtn.disabled = true;

    try {
      await window.syremote.enroll({ loginServer, authKey, hostname });
      $('input-auth-key').value = '';
      feedback.textContent = '';
      showToast('加入网络成功，远程桌面服务已就绪！');

      // Switch to devices tab
      document.querySelector('[data-tab="tab-devices"]').click();
      await refresh();
    } catch (err) {
      feedback.textContent = `入网失败: ${err.message}`;
      showToast(`入网失败: ${err.message}`, 5000);
    } finally {
      enrollBtn.disabled = false;
    }
  });

  // Disconnect
  $('btn-disconnect').addEventListener('click', async () => {
    if (!confirm('确定要暂停断开当前的组网连接吗？（认证状态将保留）')) return;
    try {
      await window.syremote.disconnect();
      showToast('已断开网络连接');
      await refresh();
    } catch (err) {
      showToast(`断开连接失败: ${err.message}`);
    }
  });

  // Logout
  $('btn-logout').addEventListener('click', async () => {
    if (!confirm('确定要退出当前网络吗？退出后需要重新输入预授权 Key 才能再次入网。')) return;
    try {
      await window.syremote.logout();
      showToast('已退出网络');
      await refresh();
    } catch (err) {
      showToast(`退出网络失败: ${err.message}`);
    }
  });

  // Re-enroll jump button from quota expired banner
  const reenrollBtn = $('btn-go-reenroll');
  if (reenrollBtn) {
    reenrollBtn.addEventListener('click', () => {
      const networkTab = document.querySelector('[data-tab="tab-network"]');
      if (networkTab) networkTab.click();
    });
  }

  // Listen for Tray refresh
  if (window.syremote && window.syremote.onTriggerRefresh) {
    window.syremote.onTriggerRefresh(() => refresh(true));
  }

  // Listen for relay quota expiry push event from main process
  if (window.syremote && window.syremote.onQuotaExpired) {
    window.syremote.onQuotaExpired((snapshot) => {
      renderQuota(snapshot);
      showToast('中转流量已达 200 MB 上限，本机已自动注销，请重新申请 Key 入网', 6000);
      refresh(true);
    });
  }
}

// Auto polling (every 5 seconds)
function startPolling() {
  if (state.timer) clearInterval(state.timer);
  state.timer = setInterval(() => {
    // Only auto-poll if document is visible
    if (!document.hidden) {
      refresh(false);
    }
  }, 5000);
}

// Bootstrap
async function init() {
  setupTabs();
  setupEvents();
  await refresh(true);
  startPolling();
}

window.addEventListener('DOMContentLoaded', init);
