'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_CONFIG = Object.freeze({
  // Headscale control server. Empty means Tailscale's official control plane.
  loginServer: '',
  hostname: '',
  // Start the tailremote host automatically after enrollment.
  hostEnabled: true,
  // Serve the host on 443 (bare domain) plus 7443 (official-client compat).
  servePorts: [443, 7443],
  // Preferred exit node peer DNS name or IP (empty if none)
  exitNode: '',
  // Whether this node advertises itself as an exit node
  advertiseExitNode: false,
  // Automatically start with system
  autoStart: true,
  // UI Theme: 'light' | 'dark' | 'system'
  theme: 'system',
});

function normalizeConfig(raw) {
  const cfg = { ...DEFAULT_CONFIG, ...(raw && typeof raw === 'object' ? raw : {}) };
  // Secrets must never land in the config file.
  delete cfg.authKey;
  delete cfg.auth_key;
  cfg.servePorts = Array.isArray(cfg.servePorts)
    ? cfg.servePorts.filter((p) => p === 443 || p === 7443)
    : DEFAULT_CONFIG.servePorts.slice();
  if (!cfg.servePorts.length) cfg.servePorts = DEFAULT_CONFIG.servePorts.slice();
  cfg.hostEnabled = cfg.hostEnabled !== false;
  cfg.loginServer = typeof cfg.loginServer === 'string' ? cfg.loginServer.trim() : '';
  cfg.hostname = typeof cfg.hostname === 'string' ? cfg.hostname.trim() : '';
  cfg.exitNode = typeof cfg.exitNode === 'string' ? cfg.exitNode.trim() : '';
  cfg.advertiseExitNode = Boolean(cfg.advertiseExitNode);
  cfg.autoStart = cfg.autoStart !== false;
  cfg.theme = ['light', 'dark', 'system'].includes(cfg.theme) ? cfg.theme : 'system';
  return cfg;
}

function loadConfig(file) {
  try {
    return normalizeConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
  } catch {
    return normalizeConfig(null);
  }
}

function saveConfig(file, cfg) {
  const normalized = normalizeConfig(cfg);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(normalized, null, 2) + '\n', 'utf8');
  return normalized;
}

module.exports = { DEFAULT_CONFIG, normalizeConfig, loadConfig, saveConfig };
