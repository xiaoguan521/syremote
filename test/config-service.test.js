'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeConfig, loadConfig, saveConfig } = require('../src/core/config');
const {
  windowsPaths,
  buildServiceCreateArgs,
  cliSocketArgs,
  SERVICE_NAME,
} = require('../src/core/service');

test('normalizeConfig strips secrets and sanitizes serve ports', () => {
  const cfg = normalizeConfig({ authKey: 'secret', servePorts: [443, 9999], hostEnabled: false });
  assert.equal(cfg.authKey, undefined);
  assert.deepEqual(cfg.servePorts, [443]);
  assert.equal(cfg.hostEnabled, false);
  assert.deepEqual(normalizeConfig({ servePorts: [] }).servePorts, [443, 7443]);
});

test('config round-trips through disk without secrets', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'syremote-'));
  const file = path.join(dir, 'config.json');
  saveConfig(file, { loginServer: 'https://hs.example.com', authKey: 'secret' });
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(!raw.includes('secret'));
  assert.equal(loadConfig(file).loginServer, 'https://hs.example.com');
  assert.equal(loadConfig(path.join(dir, 'missing.json')).hostEnabled, true);
});

test('windows service uses its own state dir and socket', () => {
  const paths = windowsPaths('C:\\Program Files\\SyRemote', 'C:\\ProgramData');
  assert.equal(paths.tailscaled, 'C:\\Program Files\\SyRemote\\vendor\\tailscale\\tailscaled.exe');
  const args = buildServiceCreateArgs(paths);
  assert.equal(args[0], 'create');
  assert.equal(args[1], SERVICE_NAME);
  const binPath = args[args.indexOf('binPath=') + 1];
  assert.ok(binPath.includes('tailscaled.exe'));
  assert.ok(binPath.includes('--state=C:\\ProgramData\\SyRemote\\state\\tailscaled.state'));
  assert.ok(binPath.includes('--tun=SyRemote'));
  assert.deepEqual(cliSocketArgs(), ['--socket=\\\\.\\pipe\\SyRemote\\tailscaled']);
});

test('service query and status parsing work correctly', () => {
  const { buildServiceQueryArgs, parseServiceStatus, buildServiceStartArgs, buildServiceStopArgs } = require('../src/core/service');
  assert.deepEqual(buildServiceQueryArgs(), ['query', 'SyRemoteNet']);
  assert.deepEqual(buildServiceStartArgs(), ['start', 'SyRemoteNet']);
  assert.deepEqual(buildServiceStopArgs(), ['stop', 'SyRemoteNet']);

  const runningOutput = `
SERVICE_NAME: SyRemoteNet
        TYPE               : 10  WIN32_OWN_PROCESS
        STATE              : 4  RUNNING
  `;
  assert.equal(parseServiceStatus(runningOutput), 'RUNNING');

  const stoppedOutput = `
SERVICE_NAME: SyRemoteNet
        STATE              : 1  STOPPED
  `;
  assert.equal(parseServiceStatus(stoppedOutput), 'STOPPED');

  const notFoundOutput = '[SC] EnumQueryServicesStatus:OpenService FAILED 1060: The specified service does not exist';
  assert.equal(parseServiceStatus(notFoundOutput), 'NOT_INSTALLED');
  assert.equal(parseServiceStatus(''), 'UNKNOWN');
});

test('normalizeConfig handles exitNode, advertiseExitNode, and theme', () => {
  const cfg = normalizeConfig({
    exitNode: '100.64.0.5',
    advertiseExitNode: true,
    autoStart: false,
    theme: 'dark',
  });
  assert.equal(cfg.exitNode, '100.64.0.5');
  assert.equal(cfg.advertiseExitNode, true);
  assert.equal(cfg.autoStart, false);
  assert.equal(cfg.theme, 'dark');

  const invalidTheme = normalizeConfig({ theme: 'nonexistent' });
  assert.equal(invalidTheme.theme, 'system');
});

test('portable paths keep data next to the exe', () => {
  const paths = windowsPaths(
    'C:\\Users\\me\\AppData\\Local\\Temp\\syremote\\resources',
    'D:\\Tools\\SyRemoteData',
    { dataSubdir: '' },
  );
  assert.equal(paths.stateDir, 'D:\\Tools\\SyRemoteData\\state');
  assert.equal(paths.configFile, 'D:\\Tools\\SyRemoteData\\config.json');
  assert.ok(paths.tailscaled.endsWith('\\vendor\\tailscale\\tailscaled.exe'));
});
