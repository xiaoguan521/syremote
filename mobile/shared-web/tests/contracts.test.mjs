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
  constructor() {
    this.set = new Set();
  }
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
  dispatchEvent(event) {
    const list = this.listeners.get(event.type) || [];
    for (const fn of list) fn.call(this, event);
  }
  click() { this.dispatchEvent({ type: 'click', stopPropagation() {} }); }
  focus() {}
  showModal() { this.open = true; }
  close() {
    this.open = false;
    this.dispatchEvent({ type: 'close' });
  }
}

class FakeStorage {
  constructor(initial = {}) {
    this.map = new Map(Object.entries(initial));
  }
  getItem(k) { return this.map.has(k) ? this.map.get(k) : null; }
  setItem(k, v) { this.map.set(k, String(v)); }
  removeItem(k) { this.map.delete(k); }
}

function createHarness({ platform = 'ios', initialStorage = {}, androidBridge = null, iosHandler = null } = {}) {
  const elements = new Map();
  const getEl = (id) => {
    if (!elements.has(id)) elements.set(id, new FakeElement('div', id));
    return elements.get(id);
  };

  const docListeners = new Map();
  const winListeners = new Map();
  const storage = new FakeStorage(initialStorage);
  const windowOpens = [];

  const document = {
    hidden: false,
    documentElement: { dataset: {} },
    getElementById: getEl,
    createElement: (tag) => new FakeElement(tag),
    createElementNS: (_ns, tag) => new FakeElement(tag),
    querySelectorAll: () => [],
    addEventListener: (type, fn) => {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };

  const windowObj = {
    document,
    localStorage: storage,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener: (type, fn) => {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    open: (...args) => { windowOpens.push(args); return null; },
  };

  if (platform === 'android' && androidBridge) {
    windowObj.SyRemoteAndroid = androidBridge;
  }
  if (platform === 'ios' && iosHandler) {
    windowObj.webkit = {
      messageHandlers: {
        syremote: { postMessage: iosHandler },
      },
    };
  }

  class FakeOption {
    constructor(text = '', value = '', _defaultSelected = false, selected = false) {
      this.text = text;
      this.value = value;
      this.selected = selected;
    }
  }

  const context = {
    window: windowObj,
    document,
    localStorage: storage,
    Option: FakeOption,
    URL,
    console: { log() {}, warn() {}, error() {} },
    setTimeout: (fn, ms, ...args) => {
      const t = setTimeout(fn, ms, ...args);
      if (t && typeof t.unref === 'function') t.unref();
      return t;
    },
    clearTimeout,
    fetch: async () => { throw new Error('fetch should not be called in mock'); },
  };

  vm.createContext(context);
  vm.runInContext(appJsSource, context, { filename: 'app.js' });

  // Fire DOMContentLoaded
  (winListeners.get('DOMContentLoaded') || []).forEach((fn) => fn());

  return {
    window: windowObj,
    document,
    storage,
    getEl,
    windowOpens,
    eval: (expr) => vm.runInContext(expr, context),
  };
}

const flush = () => new Promise((r) => setTimeout(r, 20));

test('R01: iOS login accepts {token, expiresAt, account} response shape', async () => {
  const apiCalls = [];
  let h;
  h = createHarness({
    platform: 'ios',
    iosHandler: ({ id, action, payload }) => {
      if (action === 'syremoteApi') {
        apiCalls.push(payload);
        if (payload.path === '/auth/login') {
          queueMicrotask(() => {
            h.window.__syremoteNativeResolve(id, true, {
              ok: true,
              status: 200,
              data: {
                token: 'tok-123',
                expiresAt: '2027-01-01T00:00:00Z',
                account: {
                  id: 1,
                  username: 'alice',
                  displayName: 'Alice',
                  headscaleUserId: 10,
                  plan: 'pro',
                  isAdmin: false,
                  devicesCount: 1,
                },
              },
            });
          });
          return;
        }
        queueMicrotask(() => {
          h.window.__syremoteNativeResolve(id, true, { ok: true, status: 200, data: { devices: [] } });
        });
        return;
      }
      queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, { reachable: false }));
    },
  });

  await flush();
  h.getEl('mobile-auth-server').value = 'https://ctrl.example.test';
  h.getEl('mobile-auth-username').value = 'alice';
  h.getEl('mobile-auth-password').value = 'secret';
  h.getEl('btn-mobile-auth-submit').click();
  await flush();

  assert.equal(h.eval('state.account.loggedIn'), true, 'should be logged in after valid account response');
  assert.equal(h.eval('state.account.username'), 'alice');
  assert.equal(h.eval('state.account.plan'), 'pro');
  assert.equal(h.getEl('mobile-auth-error').hidden, true);
});

test('R02: iOS openRemoteViewer & openTailscaleApp match Swift bridge action names', async () => {
  const actions = [];
  let h;
  h = createHarness({
    platform: 'ios',
    iosHandler: ({ id, action, payload }) => {
      actions.push({ action, payload });
      if (action === 'openRemoteViewer' || action === 'openTailscaleApp') {
        queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, { opened: true }));
      } else {
        queueMicrotask(() => h.window.__syremoteNativeResolve(id, false, `unknown action: ${action}`));
      }
    },
  });

  await flush();
  await h.eval(`connectDevice({ hostName: 'office', online: true, probe: { reachable: true, url: 'https://office.example.test:7443', activeSessions: 0 } })`);
  h.getEl('btn-open-tailscale').click();
  await flush();

  assert.ok(actions.some((a) => a.action === 'openRemoteViewer'), `expected openRemoteViewer, got: ${JSON.stringify(actions)}`);
  assert.ok(actions.some((a) => a.action === 'openTailscaleApp'), `expected openTailscaleApp, got: ${JSON.stringify(actions)}`);
});

test('R02: Android bridge aligns openRemoteViewer, requestDevicesAsync, setExitNodeAsync and __syremoteRefresh', async () => {
  const calls = [];
  let h;
  const androidBridge = {
    getDevicesJSON: () => JSON.stringify({ ok: false, devices: [], config: {}, vpnActive: false }),
    requestDevicesAsync: (reqId) => {
      calls.push({ method: 'requestDevicesAsync', args: [reqId] });
      queueMicrotask(() => {
        h.window.__syremoteNativeResolve(reqId, true, {
          ok: true,
          vpnActive: true,
          status: { selfNode: { id: '42', publicKey: 'nodekey:self42', hostName: 'pixel' } },
          devices: [],
          config: {},
        });
      });
    },
    openRemoteViewer: (url, title) => {
      calls.push({ method: 'openRemoteViewer', args: [url, title] });
    },
    setExitNodeAsync: (requestId, ...args) => {
      calls.push({ method: 'setExitNodeAsync', args });
      queueMicrotask(() => h.window.__syremoteNativeResolve(requestId, true, true));
    },
  };

  h = createHarness({ platform: 'android', androidBridge });
  await flush();

  assert.equal(typeof h.window.__syremoteRefresh, 'function', 'window.__syremoteRefresh should be registered');
  assert.ok(calls.some((c) => c.method === 'requestDevicesAsync'), 'should use requestDevicesAsync');

  await h.eval(`connectDevice({ hostName: 'office', online: true, probe: { reachable: true, url: 'https://office.example.test/', activeSessions: 0 } })`);
  assert.ok(calls.some((c) => c.method === 'openRemoteViewer'), 'should call Android openRemoteViewer');
  assert.equal(h.windowOpens.length, 0, 'Android must not fall back to window.open');

  h.eval(`
    state.account = { loggedIn:true, plan:'pro' };
    state.devices = [{ id:'8', publicKey:'exit-key', online:true, exitNodeOption:true, hostName:'relay', probe:{reachable:false} }];
    renderDevices();
    openDetailSheet(state.devices[0]);
  `);
  assert.equal(h.getEl('online-summary-text').textContent, '0 台可连接');
  assert.equal(h.getEl('detail-status').textContent, '在线 · 可作出口');
  assert.equal(h.getEl('detail-connect-btn').hidden, true);
  assert.equal(h.getEl('exit-entry').hidden, false);
  h.getEl('detail-exit-btn').click();
  assert.equal(h.getEl('exit-select').value, '8');
  h.getEl('exit-lan').checked = false;
  await h.eval('applyExit()');
  assert.deepEqual(calls.find(c => c.method === 'setExitNodeAsync').args, ['8','exit-key',false]);
});

test('Exit selection rejects a changed key and shows native errors when clearing a lost peer', async () => {
  const calls = [];
  const h = createHarness({platform:'android', androidBridge:{
    getDevicesJSON: () => JSON.stringify({ok:true,vpnActive:true,status:{backendState:'Running'},devices:[]}),
    setExitNodeAsync: (req,...args) => {
      calls.push(args);
      queueMicrotask(() => h.window.__syremoteNativeResolve(req, false, '策略限制'));
    }
  }});
  await flush();
  h.eval(`
    state.account = {loggedIn:true,plan:'free'};
    renderExitEntry();
  `);
  assert.equal(h.getEl('exit-entry').hidden,true);
  h.eval(`
    state.account.plan='pro';
    state.devices=[{id:'7',publicKey:'k',online:true,exitNodeOption:true},{id:'5',online:false,exitNodeOption:true}];
    openExitPicker(state.devices[0]);
    state.devices[0].publicKey='changed';
  `);
  assert.equal(h.getEl('exit-select').children.length,2);
  await h.eval('applyExit()');
  assert.equal(calls.length,0);
  h.eval("state.devices=[];state.config.exitNode='7';openExitPicker()");
  await h.eval('applyExit()');
  assert.deepEqual(calls,[['','',false]]);
  assert.equal(h.getEl('exit-error').textContent, '策略限制');
  assert.equal(h.eval('state.config.exitNode'),'7');
});

test('Mobile distinguishes network, remote desktop and current exit state', async () => {
  const h = createHarness({platform:'android',androidBridge:{getDevicesJSON:()=>JSON.stringify({ok:false})}});
  await flush();
  h.eval("state.account={loggedIn:true,plan:'pro'};state.config={exitNode:'5'}");
  assert.equal(h.eval("deviceStatusText({online:true,id:'4'})"),'在线 · 未检测到远控');
  assert.equal(h.eval("deviceStatusText({online:true,id:'5'})"),'在线 · 当前出口');
  assert.equal(h.eval("deviceStatusText({online:false,id:'5'})"),'离线 · 已选出口');
  assert.equal(h.eval("deviceStatusText({online:true,id:'4',probe:{reachable:true,url:'https://host.test',activeSessions:1}})"),'使用中');
});

test('R03: Android assist connect includes helperNodeId/helperNodeKey and waits for real target probe', async () => {
  const apiBodies = [];
  let waitAssistCalled = false;
  let viewerOpened = false;
  let h;

  const androidBridge = {
    getDevicesJSON: () => JSON.stringify({
      ok: true,
      vpnActive: true,
      status: { selfNode: { id: '42', publicKey: 'nodekey:self42', hostName: 'pixel' } },
      devices: [],
      config: {},
    }),
    accountApiAsync: (reqId, method, _serverUrl, apiPath, _token, bodyJson) => {
      if (apiPath === '/assist/connect') {
        apiBodies.push(JSON.parse(bodyJson || '{}'));
        queueMicrotask(() => {
          h.window.__syremoteNativeResolve(reqId, true, {
            ok: true,
            status: 200,
            data: {
              grantId: 99,
              expiresAt: '2027-01-01T00:00:00Z',
              target: {
                nodeId: 77,
                givenName: 'friend-pc',
                dnsName: 'friend.example.test',
                online: true,
                urls: ['https://friend.example.test', 'https://friend.example.test:7443'],
              },
            },
          });
        });
        return;
      }
      queueMicrotask(() => h.window.__syremoteNativeResolve(reqId, true, { ok: true, status: 200, data: { devices: [], grants: [] } }));
    },
    waitAssistTargetAsync: (reqId) => {
      waitAssistCalled = true;
      queueMicrotask(() => {
        h.window.__syremoteNativeResolve(reqId, true, { reachable: false, url: 'https://friend.example.test/' });
      });
    },
    openRemoteViewer: () => { viewerOpened = true; },
  };

  h = createHarness({
    platform: 'android',
    androidBridge,
    initialStorage: {
      'syremote-mobile-account-v1': JSON.stringify({
        loggedIn: true,
        serverUrl: 'https://ctrl.example.test',
        token: 'tok-1',
        username: 'alice',
        plan: 'free',
      }),
    },
  });

  await flush();
  h.eval(`state.assistTargetPartnerId = '123456789'`);
  h.getEl('mobile-assist-code-input').value = '654321';
  h.getEl('assist-code-submit').click();
  await flush();

  assert.equal(apiBodies.length, 1);
  assert.ok(apiBodies[0].helperNodeId || apiBodies[0].helperNodeKey, `expected helper identity, got: ${JSON.stringify(apiBodies[0])}`);
  assert.equal(waitAssistCalled, true, 'Android assist must wait for waitAssistTargetAsync probe');
  assert.equal(viewerOpened, false, 'must not open viewer when probe reports unreachable');
});

test('R04: Stale in-flight /devices response after logout must not repopulate accountDevices or devices', async () => {
  let pendingDevicesResolve = null;
  let h;
  h = createHarness({
    platform: 'ios',
    initialStorage: {
      'syremote-mobile-account-v1': JSON.stringify({
        loggedIn: true,
        serverUrl: 'https://ctrl.example.test',
        token: 'tok-1',
        username: 'alice',
        plan: 'free',
      }),
    },
    iosHandler: ({ id, action, payload }) => {
      if (action === 'syremoteApi' && payload.path === '/devices') {
        pendingDevicesResolve = () => {
          h.window.__syremoteNativeResolve(id, true, {
            ok: true,
            status: 200,
            data: {
              devices: [{ id: 1, hostname: 'office', dnsName: 'office.example.test', online: true }],
            },
          });
        };
        return;
      }
      queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, { reachable: false }));
    },
  });

  await flush();
  assert.ok(pendingDevicesResolve, 'initial /devices request should be in flight');

  // Confirm dialog immediately returns true
  h.eval(`confirmAction = async () => true`);
  h.getEl('btn-mobile-account-logout').click();
  await flush();

  // Now release the stale response from before logout
  pendingDevicesResolve();
  await flush();

  assert.equal(h.eval('state.account.loggedIn'), false);
  assert.equal(h.eval('state.accountDevices.length'), 0, 'stale /devices must not repopulate accountDevices after logout');
  assert.equal(h.eval('state.devices.length'), 0, 'stale /devices must not repopulate devices after logout');
});

test('R01: login rejects response missing account or token', async () => {
  let h;
  h = createHarness({
    platform: 'ios',
    iosHandler: ({ id, action, payload }) => {
      if (action === 'syremoteApi' && payload.path === '/auth/login') {
        queueMicrotask(() => {
          h.window.__syremoteNativeResolve(id, true, {
            ok: true,
            status: 200,
            data: { token: 'tok-only' },
          });
        });
        return;
      }
      queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, { reachable: false }));
    },
  });

  await flush();
  h.getEl('mobile-auth-server').value = 'https://ctrl.example.test';
  h.getEl('mobile-auth-username').value = 'alice';
  h.getEl('mobile-auth-password').value = 'secret';
  h.getEl('btn-mobile-auth-submit').click();
  await flush();

  assert.equal(h.eval('state.account.loggedIn'), false);
  assert.equal(h.getEl('mobile-auth-error').hidden, false);
});

test('R08: expired assist grants are excluded from active grant count', async () => {
  const h = createHarness({
    platform: 'ios',
    initialStorage: {
      'syremote-mobile-account-v1': JSON.stringify({
        loggedIn: true,
        serverUrl: 'https://ctrl.example.test',
        token: 'tok-1',
        username: 'alice',
        plan: 'free',
      }),
    },
    iosHandler: ({ id }) => {
      queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, { ok: true, status: 200, data: { devices: [] } }));
    },
  });
  await flush();
  h.eval(`state.assistGrants = [
    { id: 1, peerName: 'expired-pc', expiresAt: '2020-01-01T00:00:00Z' },
    { id: 2, peerName: 'active-pc', expiresAt: '2099-01-01T00:00:00Z' }
  ]; renderAssistTab();`);
  assert.equal(h.getEl('mobile-assist-grants-count').textContent, '1 项');
  assert.equal(h.getEl('assist-tab-badge').hidden, false);

  h.eval(`state.assistGrants = [{ id: 1, peerName: 'expired-pc', expiresAt: '2020-01-01T00:00:00Z' }]; renderAssistTab();`);
  assert.equal(h.getEl('mobile-assist-grants-count').textContent, '0 项');
  assert.equal(h.getEl('assist-tab-badge').hidden, true);
  assert.equal(h.getEl('mobile-assist-grants-card').hidden, true);
});

test('R04: legacy iOS Headscale sync remains compatible on cold start but pauses after explicit logout', async () => {
  let fetchCalls = 0;
  let h;
  h = createHarness({
    platform: 'ios',
    initialStorage: {
      'syremote-ios-hs-sync': JSON.stringify({
        serverUrl: 'https://legacy.example.test',
        apiKey: 'hs-key-legacy',
      }),
    },
    iosHandler: ({ id, action }) => {
      if (action === 'fetchHeadscaleNodes') {
        fetchCalls += 1;
        queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, []));
        return;
      }
      queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, { reachable: false }));
    },
  });

  await flush();
  assert.equal(fetchCalls, 1, 'legacy sync config without enabled flag should still work on cold start');

  h.eval(`confirmAction = async () => true`);
  h.getEl('btn-mobile-account-logout').click();
  await flush();
  assert.equal(fetchCalls, 1, 'explicit logout must not trigger legacy Headscale sync fallback');
});

test('G02: late /devices/enroll response after logout must not invoke Android enroll', async () => {
  let pendingEnrollResolve = null;
  let enrollCalls = 0;
  let h;

  const androidBridge = {
    getDevicesJSON: () => JSON.stringify({
      ok: true,
      vpnActive: true,
      status: { selfNode: { id: '42', publicKey: 'nodekey:self42', hostName: 'pixel' } },
      devices: [],
      config: {},
    }),
    accountApiAsync: (reqId, _method, _serverUrl, apiPath) => {
      if (apiPath === '/devices/enroll') {
        pendingEnrollResolve = () => {
          h.window.__syremoteNativeResolve(reqId, true, {
            ok: true,
            status: 200,
            data: { loginServer: 'https://hs.example.test', authKey: 'hskey-late-123' },
          });
        };
        return;
      }
      queueMicrotask(() => h.window.__syremoteNativeResolve(reqId, true, { ok: true, status: 200, data: { devices: [], grants: [] } }));
    },
    enrollWithOp: () => { enrollCalls += 1; },
  };

  h = createHarness({
    platform: 'android',
    androidBridge,
    initialStorage: {
      'syremote-mobile-account-v1': JSON.stringify({
        loggedIn: true,
        serverUrl: 'https://ctrl.example.test',
        token: 'tok-1',
        username: 'alice',
        plan: 'free',
      }),
    },
  });

  await flush();
  h.getEl('btn-mobile-account-enroll').click();
  await flush();
  assert.ok(pendingEnrollResolve, '/devices/enroll should be in flight');

  h.eval(`confirmAction = async () => true`);
  h.getEl('btn-mobile-account-logout').click();
  await flush();
  assert.equal(h.eval('state.account.loggedIn'), false);

  // Release stale enroll credentials after logout
  pendingEnrollResolve();
  await flush();

  assert.equal(enrollCalls, 0, 'late enroll response after logout must NOT call native enroll');
});

test('G06: Android refresh populates accountDevices from /devices API', async () => {
  let h;
  const androidBridge = {
    getDevicesJSON: () => JSON.stringify({
      ok: true,
      vpnActive: true,
      status: { selfNode: { id: '42', publicKey: 'nodekey:self42', hostName: 'pixel' } },
      devices: [{ id: '101', hostName: 'office-pc', dnsName: 'office.example.test', online: true, probe: { reachable: true, url: 'https://office.example.test' } }],
      config: {},
    }),
    accountApiAsync: (reqId, _method, _serverUrl, apiPath) => {
      if (apiPath === '/devices') {
        queueMicrotask(() => {
          h.window.__syremoteNativeResolve(reqId, true, {
            ok: true,
            status: 200,
            data: {
              devices: [{ id: 101, hostname: 'office-pc', dnsName: 'office.example.test', online: true }],
            },
          });
        });
        return;
      }
      queueMicrotask(() => h.window.__syremoteNativeResolve(reqId, true, { ok: true, status: 200, data: { grants: [] } }));
    },
  };

  h = createHarness({
    platform: 'android',
    androidBridge,
    initialStorage: {
      'syremote-mobile-account-v1': JSON.stringify({
        loggedIn: true,
        serverUrl: 'https://ctrl.example.test',
        token: 'tok-1',
        username: 'alice',
        plan: 'free',
      }),
    },
  });

  await flush();
  assert.equal(h.eval('state.devices.length'), 1);
  assert.equal(h.eval('state.accountDevices.length'), 1, 'Android refresh must populate accountDevices for owned device management');
});

test('A01: Android hides delete/rename when local node publicKey conflicts with account nodeKey', async () => {
  let deleteCalls = 0;
  let h;
  const androidBridge = {
    getDevicesJSON: () => JSON.stringify({
      ok: true,
      vpnActive: true,
      status: { selfNode: { id: '42', publicKey: 'nodekey:self42', hostName: 'pixel' } },
      devices: [{
        id: '101',
        publicKey: 'nodekey:AAA',
        hostName: 'old',
        dnsName: 'old.example.test',
        online: true,
        probe: { reachable: true, url: 'https://old.example.test' },
      }],
      config: { loginServer: 'https://ctrl.example.test' },
    }),
    accountApiAsync: (reqId, method, _serverUrl, apiPath) => {
      if (method === 'DELETE') deleteCalls += 1;
      if (apiPath === '/devices') {
        queueMicrotask(() => {
          h.window.__syremoteNativeResolve(reqId, true, {
            ok: true,
            status: 200,
            data: {
              devices: [{ id: 101, nodeKey: 'nodekey:BBB', hostname: 'other', dnsName: 'other.example.test', online: true }],
            },
          });
        });
        return;
      }
      queueMicrotask(() => h.window.__syremoteNativeResolve(reqId, true, { ok: true, status: 200, data: { grants: [] } }));
    },
  };

  h = createHarness({
    platform: 'android',
    androidBridge,
    initialStorage: {
      'syremote-mobile-account-v1': JSON.stringify({
        loggedIn: true,
        serverUrl: 'https://ctrl.example.test',
        token: 'tok-1',
        username: 'alice',
        plan: 'free',
      }),
    },
  });

  await flush();
  h.eval(`openDetailSheet(state.devices[0])`);
  assert.equal(h.getEl('detail-delete-btn').hidden, true, 'delete button must stay hidden on identity conflict');
  assert.equal(h.getEl('detail-rename-btn').hidden, true, 'rename button must stay hidden on identity conflict');
  h.eval(`confirmAction = async () => true`);
  h.getEl('detail-delete-btn').click();
  await flush();
  assert.equal(deleteCalls, 0, 'DELETE must not be called on conflicting device identity');
});

test('A07: iOS assist probe preserves activeSessions and respects cancel confirmation', async () => {
  let viewerCalls = 0;
  let h;
  h = createHarness({
    platform: 'ios',
    initialStorage: {
      'syremote-mobile-account-v1': JSON.stringify({
        loggedIn: true,
        serverUrl: 'https://ctrl.example.test',
        token: 'tok-1',
        username: 'alice',
        plan: 'free',
      }),
      'syremote-ios-helper-node-id': '42',
    },
    iosHandler: ({ id, action, payload }) => {
      if (action === 'openRemoteViewer') {
        viewerCalls += 1;
        queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, { opened: true }));
        return;
      }
      if (action === 'probeHost') {
        queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, {
          reachable: true,
          url: 'https://friend.example.test:7443',
          activeSessions: 1,
        }));
        return;
      }
      if (action === 'syremoteApi' && payload.path === '/devices') {
        queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, {
          ok: true,
          status: 200,
          data: { devices: [{ id: 42, hostname: 'iphone', nodeKey: 'nodekey:42', online: true }] },
        }));
        return;
      }
      if (action === 'syremoteApi' && payload.path === '/assist/connect') {
        queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, {
          ok: true,
          status: 200,
          data: {
            grantId: 77,
            expiresAt: '2099-01-01T00:00:00Z',
            target: { nodeId: 88, givenName: 'friend-pc', dnsName: 'friend.example.test', urls: ['https://friend.example.test:7443'] },
          },
        }));
        return;
      }
      queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, { ok: true, status: 200, data: { grants: [] } }));
    },
  });

  await flush();
  h.eval(`
    confirmAction = async () => false;
    state.assistTargetPartnerId = '123456789';
  `);
  h.getEl('mobile-assist-code-input').value = '654321';
  h.getEl('assist-code-submit').click();
  await flush();

  assert.equal(viewerCalls, 0, 'canceling occupied confirmation must NOT open remote viewer on iOS assist');
});

test('C05: iOS DELETE stops if account binding changed from d1/gen1 to d2/gen2 during confirmation', async () => {
  let deleteCalls = 0;
  let h;
  h = createHarness({
    platform: 'ios',
    initialStorage: {
      'syremote-mobile-account-v1': JSON.stringify({
        loggedIn: true,
        serverUrl: 'https://ctrl.example.test',
        token: 'tok-1',
        username: 'alice',
        plan: 'free',
      }),
    },
    iosHandler: ({ id, action, payload }) => {
      if (action === 'syremoteApi' && payload.method === 'DELETE') {
        deleteCalls += 1;
        queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, { ok: true, status: 200, data: {} }));
        return;
      }
      if (action === 'syremoteApi' && payload.path === '/devices') {
        queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, {
          ok: true,
          status: 200,
          data: {
            devices: [{
              id: 42,
              deviceId: 'dev_1_42',
              bindingGeneration: 1,
              nodeKey: 'nodekey:42',
              hostname: 'mac-mini',
              dnsName: 'mac-mini.example.test',
              online: true,
            }],
          },
        }));
        return;
      }
      queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, { reachable: true, url: 'https://mac-mini.example.test' }));
    },
  });

  await flush();
  h.eval(`
    openDetailSheet(state.devices[0]);
    confirmAction = async () => {
      state.accountDevices = [{
        id: 42,
        deviceId: 'dev_2_42',
        bindingGeneration: 2,
        nodeKey: 'nodekey:42',
        hostname: 'mac-mini-replaced',
        dnsName: 'mac-mini.example.test',
        online: true,
      }];
      return true;
    };
  `);
  h.getEl('detail-delete-btn').click();
  await flush();

  assert.equal(deleteCalls, 0, 'DELETE must NOT fire when deviceId/bindingGeneration changed during confirm');
});

test('D03: iOS DELETE stops if deviceId and bindingGeneration disappear during confirmation', async () => {
  let deleteCalls = 0;
  let h;
  h = createHarness({
    platform: 'ios',
    initialStorage: {
      'syremote-mobile-account-v1': JSON.stringify({
        loggedIn: true,
        serverUrl: 'https://ctrl.example.test',
        token: 'tok-1',
        username: 'alice',
        plan: 'free',
      }),
    },
    iosHandler: ({ id, action, payload }) => {
      if (action === 'syremoteApi' && payload.method === 'DELETE') {
        deleteCalls += 1;
        queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, { ok: true, status: 200, data: {} }));
        return;
      }
      if (action === 'syremoteApi' && payload.path === '/devices') {
        queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, {
          ok: true,
          status: 200,
          data: {
            devices: [{
              id: 42,
              deviceId: 'dev_1_42',
              bindingGeneration: 1,
              nodeKey: 'nodekey:42',
              hostname: 'mac-mini',
              dnsName: 'mac-mini.example.test',
              online: true,
            }],
          },
        }));
        return;
      }
      queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, { reachable: true, url: 'https://mac-mini.example.test' }));
    },
  });

  await flush();
  h.eval(`
    openDetailSheet(state.devices[0]);
    confirmAction = async () => {
      state.accountDevices = [{
        id: 42,
        nodeKey: 'nodekey:42',
        hostname: 'mac-mini',
        dnsName: 'mac-mini.example.test',
        online: true,
      }];
      return true;
    };
  `);
  h.getEl('detail-delete-btn').click();
  await flush();

  assert.equal(deleteCalls, 0, 'DELETE must NOT fire when deviceId/bindingGeneration disappeared during confirm');
});


test('E02: iOS DELETE stops if the key disappears during confirmation', async () => {
  let deleteCalls = 0;
  let h;
  h = createHarness({
    platform: 'ios',
    initialStorage: {
      'syremote-mobile-account-v1': JSON.stringify({
        loggedIn: true,
        serverUrl: 'https://ctrl.example.test',
        token: 'tok-1',
        username: 'alice',
        plan: 'free',
      }),
    },
    iosHandler: ({ id, action, payload }) => {
      if (action === 'syremoteApi' && payload.method === 'DELETE') {
        deleteCalls += 1;
        queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, { ok: true, status: 200, data: {} }));
        return;
      }
      if (action === 'syremoteApi' && payload.path === '/devices') {
        queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, {
          ok: true,
          status: 200,
          data: {
            devices: [{
              id: 42,
              deviceId: 'dev_1_42',
              bindingGeneration: 1,
              nodeKey: 'nodekey:42',
              hostname: 'mac-mini',
              dnsName: 'mac-mini.example.test',
              online: true,
            }],
          },
        }));
        return;
      }
      queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, { reachable: true, url: 'https://mac-mini.example.test' }));
    },
  });

  await flush();
  h.eval(`
    openDetailSheet(state.devices[0]);
    confirmAction = async () => {
      state.accountDevices = [{id:42,deviceId:'dev_1_42',bindingGeneration:1}];
      return true;
    };
  `);
  h.getEl('detail-delete-btn').click();
  await flush();

  assert.equal(deleteCalls, 0, 'DELETE must NOT fire when key disappeared during confirm');
});


test('E06: Android enrollment stays busy until the matching native reply', async () => {
  let h, pending;
  const bridge = {
    getDevicesJSON: () => JSON.stringify({ok:false, devices:[], config:{}}),
    accountApiAsync(id, method, server, path) {
      const data = path === '/devices/enroll'
        ? {loginServer:server, authKey:'example-key'} : {devices:[], grants:[]};
      queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, {ok:true, data}));
    },
    enrollWithOp(id) { pending = id; },
  };
  h = createHarness({platform:'android', androidBridge:bridge, initialStorage:{
    'syremote-mobile-account-v1':JSON.stringify({loggedIn:true,serverUrl:'https://ctrl.example.test',token:'mock'}),
  }});
  await flush();
  const button = h.getEl('btn-mobile-account-enroll');
  button.click();
  await flush();
  assert.ok(pending);
  assert.equal(button.disabled, true);
  h.window.__syremoteNativeResolve('unrelated', true, true);
  assert.equal(button.disabled, true);
  h.window.__syremoteNativeResolve(pending, false, '已取消接入');
  await flush();
  assert.equal(button.disabled, false);
});

test('Forced change: restart restores pending change and cancel keeps the dialog open', async () => {
  const h = createHarness({
    platform:'ios',
    initialStorage:{'syremote-mobile-account-v1':JSON.stringify({
      loggedIn:true,serverUrl:'https://ctrl.example.test',token:'mock',username:'alice',mustChangePassword:true,
    })},
  });
  await flush();
  const dialog = h.getEl('mobile-force-password-dialog');
  assert.equal(dialog.open,true);
  h.eval('confirmAction=async()=>false');
  h.getEl('mobile-force-password-logout').click();
  await flush();
  assert.equal(dialog.open,true);
  h.eval('confirmAction=async()=>true');
  h.getEl('mobile-force-password-logout').click();
  await flush();
  assert.equal(dialog.open,false);
  assert.equal(h.eval('state.account.loggedIn'),false);
});

test('Android cold start asks for consent before enrollment, denial waits for manual retry', async () => {
  let h, consent;
  const calls = [];
  const bridge = {
    getDevicesJSON: () => JSON.stringify({ok:false, vpnActive:false, status:{backendState:'NeedsLogin'}}),
    prepareVpnWithOp(id) { consent = id; calls.push('prepare'); },
    accountApiAsync(id, method, server, path) {
      calls.push(path);
      queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, {ok:true, data:
        path === '/devices/enroll' ? {loginServer:server,authKey:'test'} : {devices:[]}}));
    },
    enrollWithOp(id) {
      calls.push('start');
      queueMicrotask(() => h.window.__syremoteNativeResolve(id, true, true));
    },
  };
  h = createHarness({platform:'android',androidBridge:bridge,initialStorage:{
    'syremote-mobile-account-v1':JSON.stringify({serverUrl:'https://ctrl.example.test',token:'mock'}),
  }});
  await flush();
  assert.deepEqual(calls, ['prepare']);
  h.window.__syremoteNativeResolve(consent, false, 'VPN 授权未完成');
  await flush();
  await h.eval('refresh(true)');
  assert.equal(calls.filter(c => c === 'prepare').length, 1);
  assert.ok(!calls.includes('/devices/enroll'));
  const empty = h.getEl('devices-container').children[0];
  assert.match(empty.children[1].textContent, /VPN 授权未完成/);
  empty.children[2].click();
  await flush();
  h.window.__syremoteNativeResolve(consent, true, true);
  await flush();
  assert.deepEqual(calls.slice(2,5), ['prepare','/devices/enroll','start']);
  await h.eval('autoEnrollAndroid()');
  assert.equal(calls.filter(c => c === '/devices/enroll').length, 1);
  assert.match(h.getEl('vpn-diagnostics').textContent, /等待节点上线/);
  assert.doesNotMatch(h.getEl('vpn-diagnostics').textContent, /ctrl.example|test|mock/);
  bridge.getDevicesJSON = () => JSON.stringify({ok:true,vpnActive:true,status:{backendState:'Running'}});
  await h.eval('refresh(true)');
  assert.equal(h.eval('state.vpnPending'), false);
  assert.match(h.getEl('vpn-diagnostics').textContent, /虚拟网卡已建立/);
  assert.equal(h.getEl('btn-vpn-toggle').disabled, false);
});

test('Android Running without a VPN interface cannot display connected peers', async () => {
  const h = createHarness({platform:'android',androidBridge:{
    getDevicesJSON: () => JSON.stringify({ok:true,vpnActive:false,devices:[{id:'stale'}]}),
  }});
  await flush();
  assert.equal(h.eval('state.vpnRunning'), false);
  assert.equal(h.eval('state.devices.length'), 0);
  assert.equal(h.eval('state.resumeVpn'), true);
});

test('iOS exposes the external VPN and app settings from Devices', async () => {
  const actions = [];
  const h = createHarness({platform:'ios',iosHandler:({id,action}) => {
    actions.push(action);
    queueMicrotask(() => h.window.__syremoteNativeResolve(id,true,{}));
  }});
  h.getEl('ios-connect').click();
  h.getEl('ios-settings').click();
  await flush();
  assert.deepEqual(actions, ['openTailscaleApp','openSettings']);
});

test('iOS Pro directs exit selection to the external VPN app', async () => {
  const actions = [];
  const h = createHarness({platform:'ios',iosHandler:({id,action}) => {
    actions.push(action);
    queueMicrotask(() => h.window.__syremoteNativeResolve(id,true,{}));
  }});
  await flush();
  h.eval("state.account={loggedIn:true,plan:'pro'};renderExitEntry()");
  assert.equal(h.getEl('connection-exit').hidden,false);
  h.getEl('connection-exit').click();
  await flush();
  assert.equal(actions.at(-1),'openTailscaleApp');
  assert.equal(h.getEl('exit-dialog').open,false);
});
