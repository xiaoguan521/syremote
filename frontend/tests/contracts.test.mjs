import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const appJsPath = path.resolve(__dirname, '../app.js');
const appJsSource = fs.readFileSync(appJsPath, 'utf8');

class FakeClassList {
  constructor() { this.set = new Set(); }
  add(...names) { names.forEach((n) => this.set.add(n)); }
  remove(...names) { names.forEach((n) => this.set.delete(n)); }
  toggle(name, force) {
    if (force === undefined) {
      if (this.set.has(name)) { this.set.delete(name); return false; }
      this.set.add(name); return true;
    }
    if (force) this.set.add(name);
    else this.set.delete(name);
    return Boolean(force);
  }
  contains(name) { return this.set.has(name); }
}

class FakeElement {
  constructor(tagName = 'div', id = '') {
    this.tagName = tagName.toUpperCase();
    this.id = id;
    this.value = '';
    this.textContent = '';
    this.hidden = false;
    this.disabled = false;
    this.checked = false;
    this.open = false;
    this.returnValue = '';
    this.dataset = {};
    this.style = {};
    this.attributes = new Map();
    this.children = [];
    this.listeners = new Map();
    this.classList = new FakeClassList();
  }
  setAttribute(k, v) { this.attributes.set(k, String(v)); }
  getAttribute(k) { return this.attributes.has(k) ? this.attributes.get(k) : null; }
  removeAttribute(k) { this.attributes.delete(k); }
  append(...nodes) { this.children.push(...nodes); }
  appendChild(node) { this.children.push(node); return node; }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  querySelector() { return null; }
  querySelectorAll() { return []; }
  closest() { return null; }
  focus() {}
  select() {}
  showModal() { this.open = true; }
  close() { this.open = false; }
}

function createDesktopHarness(invokeImpl = async () => ({})) {
  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, new FakeElement('div', id));
    return elements.get(id);
  };
  const winListeners = new Map();
  const storageMap = new Map();
  const storage = {
    getItem: (k) => (storageMap.has(k) ? storageMap.get(k) : null),
    setItem: (k, v) => storageMap.set(k, String(v)),
    removeItem: (k) => storageMap.delete(k),
  };

  const document = {
    hidden: false,
    activeElement: null,
    documentElement: { dataset: {} },
    getElementById: getEl,
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
  };

  const windowObj = {
    document,
    localStorage: storage,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    __TAURI__: {
      core: { invoke: invokeImpl },
      event: { listen: async () => () => {} },
    },
  };

  const context = {
    window: windowObj,
    document,
    localStorage: storage,
    CSS: { escape: (s) => s },
    HTMLDialogElement: { prototype: {} },
    URL,
    console: { log() {}, warn() {}, error() {} },
    setTimeout: (fn, ms, ...args) => {
      const t = setTimeout(fn, ms, ...args);
      if (t && typeof t.unref === 'function') t.unref();
      return t;
    },
    clearTimeout,
    requestAnimationFrame: (cb) => cb(),
  };

  vm.createContext(context);
  vm.runInContext(appJsSource, context, { filename: 'frontend/app.js' });
  return {
    getEl,
    eval: (expr) => vm.runInContext(expr, context),
  };
}

test('R05: assist readiness warning shows when host is unhealthy or serveHint is present', () => {
  const h = createDesktopHarness();
  h.eval(`
    state.account = { loggedIn: true, username: 'alice', plan: 'free' };
    state.config = { hostEnabled: true };
    state.status = { backendState: 'Running' };
    state.hostHealthy = false;
    state.serveHint = '';
    state.assistSelf = { assistEnabled: true, partnerId: '123456789', code: '654321', activeGrants: [] };
    renderAssistView();
  `);
  assert.equal(h.getEl('assist-in-readiness').classList.contains('hidden'), false);
  assert.match(h.getEl('assist-in-readiness-text').textContent, /未就绪/);

  h.eval(`
    state.hostHealthy = true;
    state.serveHint = 'port 7443 conflict';
    renderAssistView();
  `);
  assert.equal(h.getEl('assist-in-readiness').classList.contains('hidden'), false);
  assert.match(h.getEl('assist-in-readiness-text').textContent, /port 7443 conflict/);

  h.eval(`
    state.serveHint = '';
    renderAssistView();
  `);
  assert.equal(h.getEl('assist-in-readiness').classList.contains('hidden'), true);
});

test('R08: desktop excludes expired assist grants from count and badge', () => {
  const h = createDesktopHarness();
  h.eval(`
    state.account = { loggedIn: true, username: 'alice', plan: 'free' };
    state.config = { hostEnabled: true };
    state.status = { backendState: 'Running' };
    state.hostHealthy = true;
    state.assistSelf = {
      assistEnabled: false,
      activeGrants: [
        { id: 1, peerName: 'old-pc', expiresAt: '2020-01-01T00:00:00Z' },
        { id: 2, peerName: 'live-pc', expiresAt: '2099-01-01T00:00:00Z' },
      ],
    };
    renderAssistView();
  `);
  assert.equal(h.getEl('assist-grants-count').textContent, '1 项');
  assert.equal(h.getEl('sidebar-assist-badge').textContent, '1');
});

test('R10: formatRouteLabel distinguishes direct, relay, and unknown paths', () => {
  const h = createDesktopHarness();
  assert.equal(h.eval(`formatRouteLabel({ online: true, isDirect: true })`), '直连');
  assert.equal(h.eval(`formatRouteLabel({ online: true, isDirect: false, relay: 'hkg' })`), '中转 (hkg) · 估算');
  assert.equal(h.eval(`formatRouteLabel({ online: true })`), '通道未知');
});

test('R11: connectToDevice re-resolves latest probe URL from state.devices', async () => {
  const openedUrls = [];
  const h = createDesktopHarness(async (cmd, args) => {
    if (cmd === 'open_device') openedUrls.push(args.rawUrl);
    return { opened: true };
  });
  h.eval(`
    state.devices = [{ id: 'n1', hostName: 'office', online: true, probe: { reachable: true, url: 'https://office.example.test:7443', activeSessions: 0 } }];
  `);
  await h.eval(`connectToDevice({ id: 'n1', hostName: 'office', online: true, probe: { reachable: true, url: 'https://office.example.test:443', activeSessions: 0 } })`);
  assert.deepEqual(openedUrls, ['https://office.example.test:7443']);
});

test('G05: connectToDevice stops when target was removed before click', async () => {
  const openedUrls = [];
  const h = createDesktopHarness(async (cmd, args) => {
    if (cmd === 'open_device') openedUrls.push(args.rawUrl);
    return { opened: true };
  });
  h.eval(`state.devices = [];`);
  await h.eval(`connectToDevice({ id: 'n-gone', hostName: 'gone-pc', online: true, probe: { reachable: true, url: 'https://gone.example.test:443', activeSessions: 0 } })`);
  assert.equal(openedUrls.length, 0, 'must not open removed device using stale closure object');
});

test('G05: connectToDevice re-checks target after occupied confirmAction', async () => {
  const openedUrls = [];
  const h = createDesktopHarness(async (cmd, args) => {
    if (cmd === 'open_device') openedUrls.push(args.rawUrl);
    return { opened: true };
  });
  h.eval(`
    state.devices = [{ id: 'n-busy', hostName: 'busy-pc', online: true, probe: { reachable: true, url: 'https://busy.example.test:443', activeSessions: 1 } }];
    confirmAction = async () => {
      state.devices = [];
      return true;
    };
  `);
  await h.eval(`connectToDevice({ id: 'n-busy', hostName: 'busy-pc', online: true, probe: { reachable: true, url: 'https://busy.example.test:443', activeSessions: 1 } })`);
  assert.equal(openedUrls.length, 0, 'must not open target removed while confirm dialog was open');
});

test('G08: getActiveAssistGrants excludes grants with missing or unparseable expiresAt', () => {
  const h = createDesktopHarness();
  const count = h.eval(`getActiveAssistGrants([
    { id: 1 },
    { id: 2, expiresAt: 'invalid-date' },
    { id: 3, expiresAt: '2099-01-01T00:00:00Z' },
  ]).length`);
  assert.equal(count, 1);
});

test('A02: connectToDevice stops if same ID is replaced by a different node publicKey during confirmAction', async () => {
  const openedUrls = [];
  const h = createDesktopHarness(async (cmd, args) => {
    if (cmd === 'open_device') openedUrls.push(args.rawUrl);
    return { opened: true };
  });
  h.eval(`
    state.devices = [{
      id: 'n1',
      publicKey: 'nodekey:AAA',
      hostName: 'pc-a',
      online: true,
      probe: { reachable: true, url: 'https://pc-a.example.test:443', activeSessions: 1 },
    }];
    confirmAction = async () => {
      state.devices = [{
        id: 'n1',
        publicKey: 'nodekey:BBB',
        hostName: 'pc-b',
        online: true,
        probe: { reachable: true, url: 'https://pc-b.example.test:7443', activeSessions: 0 },
      }];
      return true;
    };
  `);
  await h.eval(`connectToDevice(state.devices[0])`);
  assert.equal(openedUrls.length, 0, 'must NOT open a different node substituted with the same ID during confirmation');
});

test('A06: stale assist_get_self response from account A must not overwrite account B', async () => {
  let resolveA = null;
  const h = createDesktopHarness((cmd) => {
    if (cmd === 'assist_get_self') {
      return new Promise((resolve) => { resolveA = resolve; });
    }
    return Promise.resolve({});
  });

  h.eval(`
    state.account = { loggedIn: true, serverUrl: 'https://s.example.test', username: 'alice' };
    state.assistSelf = { partnerId: '111111111', activeGrants: [] };
  `);
  const reqA = h.eval(`loadAssistSelf(true)`);
  assert.equal(typeof resolveA, 'function', 'assist_get_self should be in flight');

  // Switch context to account B.
  h.eval(`
    bumpDesktopContextEpoch();
    state.account = { loggedIn: true, serverUrl: 'https://s.example.test', username: 'bob' };
    state.assistSelf = { partnerId: '222222222', activeGrants: [] };
  `);

  resolveA({ partnerId: '111111111', assistEnabled: true, activeGrants: [] });
  await reqA;

  assert.equal(h.eval('state.account.username'), 'bob');
  assert.equal(h.eval('state.assistSelf.partnerId'), '222222222', 'stale account A assistSelf must NOT overwrite account B');
});

test('C05: desktop connectToDevice rejects target replaced before clicking connect from detail snapshot', async () => {
  const openedUrls = [];
  const h = createDesktopHarness(async (cmd, args) => {
    if (cmd === 'open_device') openedUrls.push(args.rawUrl);
    return { opened: true };
  });
  h.eval(`
    const pcA = { id: 'n1', publicKey: 'nodekey:AAA', hostName: 'pc-a', online: true, probe: { reachable: true, url: 'https://pc-a.example.test:443', activeSessions: 0 } };
    state.devices = [pcA];
    openDeviceDetail(pcA);
    // Replace directory entry BEFORE clicking connect.
    state.devices = [{ id: 'n1', publicKey: 'nodekey:BBB', hostName: 'pc-b', online: true, probe: { reachable: true, url: 'https://pc-b.example.test:7443', activeSessions: 0 } }];
  `);
  await h.eval(`connectToDevice(state.detailDevice)`);
  assert.equal(openedUrls.length, 0, 'must NOT open replaced device using stale detail snapshot');
});

test('C05: desktop findOwnedAccountDevice rejects conflicting nodeKey and DNS-only fallback', () => {
  const h = createDesktopHarness();
  const res = h.eval(`
    state.account = { loggedIn: true, username: 'alice' };
    state.accountDevices = [{ id: 11, nodeKey: 'nodekey:AAA', dnsName: 'dup.example.test', givenName: 'dev-a' }];
    [
      findOwnedAccountDevice({ id: '11', publicKey: 'nodekey:BBB', dnsName: 'other.example.test' }),
      findOwnedAccountDevice({ id: '99', publicKey: 'nodekey:ZZZ', dnsName: 'dup.example.test' }),
    ]
  `);
  assert.equal(res[0], null, 'same ID with different publicKey must NOT match');
  assert.equal(res[1], null, 'DNS-only match must NOT infer ownership');
});

test('C06: stale loadAccountSession response after logout must not flip loggedIn back to true', async () => {
  let resolveSession = null;
  const h = createDesktopHarness((cmd) => {
    if (cmd === 'account_get_session') {
      return new Promise((resolve) => { resolveSession = resolve; });
    }
    return Promise.resolve([]);
  });
  h.eval(`state.account = { loggedIn: true, username: 'alice' };`);
  const req = h.eval(`loadAccountSession(true)`);
  assert.equal(typeof resolveSession, 'function');

  h.eval(`
    bumpDesktopContextEpoch();
    state.account = { loggedIn: false };
    state.accountDevices = [];
  `);

  resolveSession({ loggedIn: true, username: 'alice' });
  await req;
  assert.equal(h.eval('state.account.loggedIn'), false, 'stale session response must NOT re-login after logout');
});

test('C06: stale account_list_devices response from account A must not overwrite account B', async () => {
  let resolveDevicesA = null;
  const h = createDesktopHarness((cmd) => {
    if (cmd === 'account_get_session') {
      return Promise.resolve({ loggedIn: true, username: 'alice' });
    }
    if (cmd === 'account_list_devices') {
      return new Promise((resolve) => { resolveDevicesA = resolve; });
    }
    return Promise.resolve({});
  });
  const req = h.eval(`loadAccountSession(true)`);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(typeof resolveDevicesA, 'function');

  h.eval(`
    bumpDesktopContextEpoch();
    state.account = { loggedIn: true, username: 'bob' };
    state.accountDevices = [];
  `);

  resolveDevicesA([{ id: 1, hostname: 'alice-pc' }]);
  await new Promise((r) => setTimeout(r, 10));
  await req;
  assert.equal(h.eval('state.accountDevices.length'), 0, 'stale account A device list must NOT overwrite account B');
});

test('D01: IPC rejection on account_logout keeps logged-in UI state (only local-cleared errors log out)', async () => {
  const h = createDesktopHarness(async (cmd) => {
    if (cmd === 'account_logout') {
      throw new Error('IPC transport rejected before command ran');
    }
    if (cmd === 'account_get_session') {
      return { loggedIn: true, username: 'alice' };
    }
    return {};
  });
  h.eval(`
    state.account = { loggedIn: true, username: 'alice' };
    confirmAction = async () => true;
    setupEvents();
  `);
  const logoutBtn = h.getEl('btn-account-logout');
  const handlers = logoutBtn.listeners.get('click') || [];
  assert.ok(handlers.length > 0, 'logout handler should be bound');
  await handlers[0]();
  assert.equal(h.eval('state.account.loggedIn'), true, 'IPC failure before logout executed must NOT force loggedIn=false');
});

test('D01: stale assist_update_config response after logout must not write state.assistSelf', async () => {
  let resolveUpdate = null;
  const h = createDesktopHarness((cmd) => {
    if (cmd === 'assist_update_config') {
      return new Promise((resolve) => { resolveUpdate = resolve; });
    }
    return Promise.resolve({});
  });
  h.eval(`
    state.account = { loggedIn: true, username: 'alice' };
    state.config = { hostEnabled: true };
    state.assistSelf = { partnerId: '111111111', assistEnabled: true };
  `);
  const req = h.eval(`updateAssistConfigWithGuard({ assistEnabled: false, refreshCode: false, customCode: null, closeHost: false })`);
  assert.equal(typeof resolveUpdate, 'function');

  h.eval(`
    bumpDesktopContextEpoch();
    state.account = { loggedIn: false };
    state.assistSelf = null;
  `);
  resolveUpdate({ partnerId: '111111111', assistEnabled: false });
  await req;
  assert.equal(h.eval('state.assistSelf'), null, 'stale assist_update_config response must NOT overwrite null after logout');
});

test('D03: desktop findOwnedAccountDevice returns null when server has nodeKey but local lacks key', () => {
  const h = createDesktopHarness();
  const res = h.eval(`
    state.account = { loggedIn: true, username: 'alice' };
    state.accountDevices = [{ id: 11, nodeKey: 'nodekey:AAA', givenName: 'dev-a' }];
    findOwnedAccountDevice({ id: '11', hostName: 'dev-a' });
  `);
  assert.equal(res, null, 'missing local publicKey must NOT match an account device that has nodeKey');
});

test('D03: desktop DELETE aborts if nodeKey changed during confirmAction', async () => {
  let deleteCalls = 0;
  const h = createDesktopHarness(async (cmd) => {
    if (cmd === 'account_delete_device') deleteCalls += 1;
    return {};
  });
  h.eval(`
    state.account = { loggedIn: true, username: 'alice' };
    state.accountDevices = [{ id: 11, nodeKey: 'nodekey:AAA', givenName: 'dev-a' }];
    state.detailDevice = { id: '11', publicKey: 'nodekey:AAA', hostName: 'dev-a' };
    confirmAction = async () => {
      state.accountDevices = [{ id: 11, nodeKey: 'nodekey:BBB', givenName: 'dev-b' }];
      return true;
    };
    setupEvents();
  `);
  const delBtn = h.getEl('detail-delete-btn');
  const handlers = delBtn.listeners.get('click') || [];
  assert.ok(handlers.length > 0);
  await handlers[0]();
  assert.equal(deleteCalls, 0, 'DELETE must NOT fire when nodeKey changed during confirmation');
});

function setupDeviceActions(h) {
  h.eval(`
    setupEvents();
    state.account = { loggedIn:true, username:'alice' };
    state.config = { hostEnabled:false };
    state.accountDevices = [{id:11, nodeKey:'A', deviceId:'d', bindingGeneration:1}];
    state.detailDevice = {id:'11', publicKey:'A', hostName:'test'};
    confirmAction = async () => true;
    refresh = async () => {};
  `);
}

for (const failRead of [false, true]) {
  test(`E03: background read (failure=${failRead}) cannot supersede a write`, async () => {
    let finish;
    const h = createDesktopHarness(async cmd => {
      if (cmd === 'assist_update_config') return new Promise(resolve => { finish = resolve; });
      if (cmd === 'assist_get_self' && !failRead) return { assistEnabled:true, activeGrants:[] };
      throw new Error('read failed');
    });
    setupDeviceActions(h);
    h.eval('state.assistSelf={assistEnabled:true,activeGrants:[]}');
    const write = h.getEl('btn-assist-disable-in').listeners.get('click')[0]();
    await h.eval('loadAssistSelf(true)');
    finish({ assistEnabled:false, activeGrants:[] });
    await write;
    assert.equal(h.eval('state.assistSelf.assistEnabled'), false);
  });
}

for (const action of ['rename','delete','connect']) {
  for (const changed of [true,false]) {
    test(`E02: ${action} from detail, changed=${changed}`, async () => {
      const calls = [];
      const h = createDesktopHarness(async (cmd,args) => {
        if (['account_rename_device','account_delete_device','open_device'].includes(cmd)) calls.push(args);
        throw new Error('stop at bridge');
      });
      setupDeviceActions(h);
      h.eval('openDeviceDetail(state.detailDevice)');
      const click = id => h.getEl(id).listeners.get('click')[0]();
      if (action === 'rename') await click('detail-rename-btn');
      if (changed) h.eval("state.accountDevices=[{id:11,nodeKey:'A',deviceId:'z',bindingGeneration:2}]");
      if (action === 'connect') {
        h.eval(`state.devices=[{id:'11',hostName:'test',publicKey:'${changed ? '' : 'A'}',online:true,probe:{reachable:true,url:'https://pc.example.test',activeSessions:0}}]`);
      }
      h.getEl('input-rename-device').value = 'newname';
      await click(action === 'rename' ? 'rename-device-save-btn' : 'detail-' + action + '-btn');
      assert.equal(calls.length, changed ? 0 : 1);
      if (!changed && action !== 'connect') assert.equal(calls[0].binding.bindingGeneration, 1);
    });
  }
}

for (const [sessions, confirm, valid, opens] of [
  [0, true, true, 1], [2, false, true, 0], [null, false, true, 0],
  [1, true, false, 0], [1, true, true, 1],
]) {
  test(`E06: sessions=${sessions} consent=${confirm} grant=${valid}`, async () => {
    let count = 0;
    const h = createDesktopHarness(async cmd => {
      if (cmd === 'assist_connect') return {activeSessions:sessions, grantId:2, target:{nodeId:3}, url:'https://pc.example.test'};
      if (cmd === 'open_device') count++;
      return {nodeId:1, activeGrants:valid ? [
        {id:2, helperNodeId:1, targetNodeId:3, expiresAt:new Date(Date.now()+60000).toISOString()},
      ] : []};
    });
    setupDeviceActions(h);
    h.eval(`globalThis.prompts=0; confirmAction=async()=>{prompts++;return ${confirm}}`);
    h.getEl('input-assist-verify-code').value = '123456';
    await h.getEl('assist-code-submit-btn').listeners.get('click')[0]();
    assert.equal(h.eval('prompts'), sessions === 0 ? 0 : 1);
    assert.equal(count, opens);
    h.eval('bumpDesktopContextEpoch()');
  });
}

test('E02: a removed binding only permits retrying deletion', async () => {
  const calls = [];
  const h = createDesktopHarness(async (cmd,args) => {
    if (cmd === 'account_delete_device') calls.push(args.binding);
    throw new Error('stop at bridge');
  });
  setupDeviceActions(h);
  h.eval("state.accountDevices=[{id:11,nodeKey:'A',pendingRemoval:{deviceId:'d',nodeKey:'A',bindingGeneration:1}}];openDeviceDetail(state.detailDevice)");
  assert.ok(h.getEl('detail-rename-btn').classList.contains('hidden'));
  await h.getEl('detail-delete-btn').listeners.get('click')[0]();
  assert.equal(calls[0].deviceId, 'd');
});

test('E04: cleanup failures do not restore an ended local session', async () => {
  const h = createDesktopHarness(async cmd => {
    if (cmd === 'account_logout') return {localCleared:true, diskError:'disk',cleanupErrors:['network']};
    throw new Error(cmd);
  });
  setupDeviceActions(h);
  await h.getEl('btn-account-logout').listeners.get('click')[0]();
  assert.equal(h.eval('state.account.loggedIn'), false);
  assert.equal(h.eval('state.accountDevices.length'), 0);
});

test('Forced change: cancel keeps dialog open and confirm uses real logout command', async () => {
  let exits = 0;
  const h = createDesktopHarness(async cmd => {
    assert.equal(cmd, 'account_logout');
    exits++;
    return {localCleared:true,cleanupErrors:[]};
  });
  setupDeviceActions(h);
  h.eval("state.account.mustChangePassword=true;openForcePasswordDialog('temporary');confirmAction=async()=>false");
  const click = h.getEl('force-password-logout-btn').listeners.get('click')[0];
  await click();
  assert.equal(h.getEl('force-password-dialog').open, true);
  assert.equal(exits, 0);
  h.eval('confirmAction=async()=>true');
  await click();
  assert.equal(exits, 1);
  assert.equal(h.getEl('force-password-dialog').open, false);
  assert.equal(h.getEl('force-current-password').value, '');
  assert.equal(h.eval('state.account.loggedIn'), false);
});

for (const backendState of ['Running','Starting','Stopped','NeedsMachineAuth','NeedsLogin','NoState']) {
  test(`Startup enrollment respects ${backendState} and does not repeat on directory refresh`, async () => {
    let attempts = 0;
    const h = createDesktopHarness(async cmd => {
      if (cmd === 'account_get_session') return {loggedIn:true,username:'alice'};
      if (cmd === 'account_auto_enroll') attempts++;
      return cmd === 'account_list_devices' ? [] : {activeGrants:[]};
    });
    setupDeviceActions(h);
    h.eval(`state.status={backendState:'${backendState}'}`);
    await h.eval('loadAccountSession(true, true)');
    await h.eval('loadAccountSession(true)');
    assert.equal(attempts, ['NeedsLogin','NoState'].includes(backendState) ? 1 : 0);
  });
}

test('macOS daemon failure replaces the cached zero-peer state and clears on recovery', () => {
  const h = createDesktopHarness();
  h.eval(`state.meta={platform:'macos'}; state.account={loggedIn:true};
    state.status={backendState:'Running'}; state.devices=[]; renderDevicesList()`);
  const title = () => h.getEl('devices-list-wrap').children[0].children[0].textContent;
  assert.match(title(), /没有可连接/);
  h.eval(`state.status=null; state.networkIssue='授权已取消'; renderDevicesList()`);
  assert.match(title(), /本机网络服务/);
  h.eval(`state.networkIssue=''; state.status={backendState:'Running'}; renderDevicesList()`);
  assert.match(title(), /没有可连接/);
});

test('本机访问可改显示名，保存时携带已核验的本机绑定', async () => {
  let saved;
  const h = createDesktopHarness(async (cmd, args) => {
    if (cmd === 'account_rename_device') saved = args;
    if (cmd === 'account_list_devices') return [
      { id:11, nodeKey:'A', deviceId:'d', bindingGeneration:1, displayName:'办公电脑' }
    ];
  });
  setupDeviceActions(h);
  h.eval("state.status={selfNode:state.detailDevice};renderAccessView()");
  const btn = h.getEl('btn-rename-self');
  assert.equal(btn.hidden, false);
  btn.listeners.get('click')[0]();
  h.getEl('input-rename-device').value = '办公电脑';
  await h.getEl('rename-device-save-btn').listeners.get('click')[0]();
  assert.deepEqual(JSON.parse(JSON.stringify(saved)), {
    nodeId:11, binding:{ nodeKey:'A', deviceId:'d', bindingGeneration:1 }, name:'办公电脑'
  });
  assert.equal(h.getEl('access-self-name').textContent, '办公电脑');
  h.eval("state.status.selfNode.publicKey='B';renderAccessView()");
  assert.equal(btn.hidden, true);
  assert.equal(h.getEl('access-self-name').textContent, 'test');
});

test('我的电脑仅显示可远控设备，全部组网保留探测失败或尚未同步的同账号电脑', () => {
  const h = createDesktopHarness(async () => {});
  setupDeviceActions(h);
  h.eval(`
    state.status={backendState:'Running',selfNode:{id:'5'}};
    Object.assign(state.accountDevices[0],{displayName:'工作站',online:true,os:'windows'});
    state.devices=[{id:'11',publicKey:'A',hostName:'office-pc',online:true,os:'windows',
      probe:{reachable:false,failure:'超时'}}];
    openDeviceDetail(visibleComputers(true)[0]);
  `);
  assert.equal(h.eval('visibleComputers(false).length'), 0);
  assert.equal(h.getEl('detail-remote').textContent, '超时');
  assert.equal(h.eval('visibleComputers(true)[0].hostName'), '工作站');
  assert.equal(h.eval('isDeviceControllable(visibleComputers(true)[0])'), false);
  h.eval("state.devices[0].probe={reachable:true,url:'https://office-pc-2.test'}");
  assert.equal(h.eval('visibleComputers(false).length'), 1);
  assert.equal(h.eval('visibleComputers(false)[0].probe.url'), 'https://office-pc-2.test');
  assert.equal(h.eval('state.devices[0].hostName'), 'office-pc');
  h.eval('state.devices=[]');
  assert.equal(h.eval('visibleComputers(false).length'), 0);
  assert.equal(h.eval('visibleComputers(true)[0].directoryOnly'), true);
  assert.equal(h.eval('managementTarget(detailSnapshot(visibleComputers(true)[0]))'), null);
  assert.equal(h.eval('isDeviceControllable(visibleComputers(true)[0])'), false);
  h.eval("state.status.selfNode.id='11'");
  assert.equal(h.eval('visibleComputers(true).length'), 0);
});

test('桌面端允许取消离线出口，同时关闭局域网选项', async () => {
  const calls = [];
  const h = createDesktopHarness(async (cmd,args) => {
    if (cmd === 'set_exit_node') calls.push(args);
  });
  setupDeviceActions(h);
  h.eval(`
    state.account.plan='pro';
    state.config.exitNode='100.64.0.5';
    openDeviceDetail({id:'5', ipv4:'100.64.0.5', online:false});
  `);
  const exit = h.getEl('detail-exit-btn');
  assert.equal(exit.classList.contains('hidden'),false);
  assert.equal(exit.textContent,'取消出口节点');
  await exit.listeners.get('click')[0]();
  assert.equal(calls.length,1);
  assert.equal(calls[0].target,'');
  assert.equal(calls[0].allowLan,false);
});

test('Windows lock control requires installed, ready local access on either plan', () => {
  const h = createDesktopHarness();
  h.eval("state.meta = {platform:'macos'}; syncHostState(true,true,true)");
  assert.equal(h.getEl('win-unlock-row').hidden, true);
  h.eval("state.meta = {platform:'windows',isPortable:true}; syncHostState(true,true,true)");
  const toggle = h.getEl('toggle-win-unlock');
  assert.equal(h.getEl('win-unlock-row').hidden, false);
  assert.equal(toggle.disabled, true);
  h.eval('state.meta.isPortable=false; syncHostState(false,true,true)');
  assert.equal(toggle.disabled, true);
  h.eval('syncHostState(true,true,true)');
  assert.equal(toggle.disabled, false);
  assert.equal(toggle.checked, false);
  h.eval('state.unlockActive=true; syncHostState(false,false,false)');
  assert.equal(toggle.checked, true);
  assert.equal(toggle.disabled, false, 'allow stopping even if network or host is down');
});

test('Windows lock control only reflects confirmed changes and never persists consent', async () => {
  const calls = [];
  const h = createDesktopHarness(async (cmd, args) => {
    calls.push([cmd,args.enabled]);
    if (calls.length === 1) throw new Error('cancelled');
  });
  setupDeviceActions(h);
  h.eval("state.meta={platform:'windows'}; syncHostState(true,true,true)");
  const toggle = h.getEl('toggle-win-unlock');
  const change = toggle.listeners.get('change')[0];
  for (const [enabled, expected] of [[true,false],[true,true],[false,false]]) {
    await change({target:{checked:enabled}});
    assert.equal(toggle.checked,expected);
    assert.equal(toggle.disabled,false);
  }
  assert.deepEqual(calls, [true,true,false].map(v => ['toggle_remote_unlock',v]));
});
