'use strict';

/**
 * Windows service definition for the bundled tailscaled.
 *
 * The daemon runs as its own service (SyRemoteNet) with its own state
 * directory and LocalAPI socket, separate from any official Tailscale
 * installation. The shell talks to it through the bundled CLI with
 * --socket=<pipe>. Command construction is pure and unit-tested; actually
 * registering the service happens in the installer (build/installer.nsh)
 * and is verified on a real Windows machine (milestone M1).
 */

const SERVICE_NAME = 'SyRemoteNet';
const SOCKET_PIPE = '\\\\.\\pipe\\SyRemote\\tailscaled';

function windowsPaths(resourceDir, dataRoot, options = {}) {
  const base = resourceDir.replace(/[\\/]+$/, '');
  const root = dataRoot.replace(/[\\/]+$/, '');
  // Installer mode keeps data under %ProgramData%\SyRemote; portable mode
  // passes the SyRemoteData directory next to the exe with dataSubdir ''.
  const subdir = options.dataSubdir === undefined ? 'SyRemote' : options.dataSubdir;
  const data = subdir ? `${root}\\${subdir}` : root;
  return {
    tailscaled: `${base}\\vendor\\tailscale\\tailscaled.exe`,
    tailscaleCli: `${base}\\vendor\\tailscale\\tailscale.exe`,
    wintun: `${base}\\vendor\\tailscale\\wintun.dll`,
    hostExe: `${base}\\vendor\\tailremote\\TailRemote.exe`,
    dataDir: data,
    stateDir: `${data}\\state`,
    configFile: `${data}\\config.json`,
    quotaFile: `${data}\\quota.json`,
    logFile: `${data}\\logs\\tailscaled.log`,
  };
}

function tailscaledArgs(paths) {
  return [
    `--state=${paths.stateDir}\\tailscaled.state`,
    `--socket=${SOCKET_PIPE}`,
    '--tun=SyRemote',
  ];
}

/** sc.exe argument list to create the service (run elevated by installer). */
function buildServiceCreateArgs(paths) {
  const binPath = `"${paths.tailscaled}" ${tailscaledArgs(paths).join(' ')}`;
  return ['create', SERVICE_NAME, 'binPath=', binPath, 'start=', 'auto', 'DisplayName=', 'SyRemote Network'];
}

function buildServiceDeleteArgs() {
  return ['delete', SERVICE_NAME];
}

function buildServiceStartArgs() {
  return ['start', SERVICE_NAME];
}

function buildServiceStopArgs() {
  return ['stop', SERVICE_NAME];
}

function buildServiceQueryArgs() {
  return ['query', SERVICE_NAME];
}

function parseServiceStatus(output) {
  if (!output || typeof output !== 'string') return 'UNKNOWN';
  if (/FAILED\s+1060|does not exist/i.test(output)) return 'NOT_INSTALLED';
  const match = output.match(/STATE\s*:\s*\d+\s+([A-Z_]+)/i);
  return match ? match[1].toUpperCase() : 'UNKNOWN';
}

/** CLI prefix that targets the bundled daemon instead of the official one. */
function cliSocketArgs() {
  return [`--socket=${SOCKET_PIPE}`];
}

module.exports = {
  SERVICE_NAME,
  SOCKET_PIPE,
  windowsPaths,
  tailscaledArgs,
  buildServiceCreateArgs,
  buildServiceDeleteArgs,
  buildServiceStartArgs,
  buildServiceStopArgs,
  buildServiceQueryArgs,
  parseServiceStatus,
  cliSocketArgs,
};
