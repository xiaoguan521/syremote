'use strict';

const $ = (id) => document.getElementById(id);

function deviceCard(device) {
  const el = document.createElement('div');
  el.className = 'device';
  const reachable = device.probe && device.probe.reachable;
  const title = document.createElement('div');
  title.className = 'device-title';
  title.textContent = device.hostName || device.dnsName;
  const meta = document.createElement('div');
  meta.className = 'muted';
  meta.textContent = [
    device.os,
    device.online ? '在线' : '离线',
    reachable ? '可远程' : '未检测到远程服务',
    device.dnsName,
  ].filter(Boolean).join(' · ');
  el.append(title, meta);
  if (reachable) {
    const btn = document.createElement('button');
    btn.textContent = '远程控制';
    btn.addEventListener('click', () => window.syremote.openDevice(device.probe.url));
    el.append(btn);
  }
  return el;
}

async function refresh() {
  const box = $('devices');
  box.textContent = '正在发现设备…';
  try {
    const { status, devices } = await window.syremote.listDevices();
    const self = status.self;
    $('self-status').textContent = self
      ? `${self.hostName} · ${self.dnsName} · ${status.backendState}`
      : `网络状态：${status.backendState}`;
    box.replaceChildren(...devices.map(deviceCard));
    if (!devices.length) box.textContent = '还没有其他设备，先在另一台机器上装 SyRemote 并加入同一网络。';
  } catch (err) {
    $('self-status').textContent = '网络未就绪，先在下方加入网络。';
    box.textContent = String(err && err.message ? err.message : err);
  }
}

async function init() {
  const cfg = await window.syremote.getConfig();
  $('login-server').value = cfg.loginServer || '';
  $('hostname').value = cfg.hostname || '';
  $('refresh-btn').addEventListener('click', refresh);
  $('enroll-btn').addEventListener('click', async () => {
    $('enroll-msg').textContent = '正在加入…';
    try {
      await window.syremote.enroll({
        loginServer: $('login-server').value.trim(),
        authKey: $('auth-key').value.trim(),
        hostname: $('hostname').value.trim(),
      });
      $('auth-key').value = '';
      $('enroll-msg').textContent = '已加入，远程服务已开启。';
      await refresh();
    } catch (err) {
      $('enroll-msg').textContent = `加入失败：${err && err.message ? err.message : err}`;
    }
  });
  await refresh();
}

init();
