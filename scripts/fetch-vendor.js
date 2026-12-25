#!/usr/bin/env node
'use strict';

/**
 * Cross-platform vendor binary fetcher for SyRemote.
 * Downloads and verifies:
 *  - Tailscale 1.106.6 Windows amd64 (tailscaled.exe, tailscale.exe, wintun.dll)
 *  - TailRemote v2.4.0 Windows x64 (TailRemote.exe, Web/ viewer assets)
 */

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync, spawnSync } = require('node:child_process');

const TAILSCALE_VERSION = '1.106.6';
const TAILSCALE_URL = `https://pkgs.tailscale.com/stable/tailscale-setup-${TAILSCALE_VERSION}-amd64.msi`;
const TAILSCALE_SHA256 = '9b7bef47bc3b6eb717118fc591413321eb0737c59b801c5347ec71dd25cab38b';

const TAILREMOTE_VERSION = '2.4.0';
const TAILREMOTE_URL = `https://github.com/LewisOrton/tailremote/releases/download/v${TAILREMOTE_VERSION}/TailRemote-windows-x64.zip`;
const TAILREMOTE_SHA256 = '867fedf89a83e7e9f906d4d49406c1862885c2a6c01bf905266729f38850b4b7';

const ROOT_DIR = path.resolve(__dirname, '..');
const VENDOR_DIR = path.join(ROOT_DIR, 'vendor');
const TS_DEST = path.join(VENDOR_DIR, 'tailscale');
const TR_DEST = path.join(VENDOR_DIR, 'tailremote');

async function downloadFile(url, destPath) {
  console.log(`Downloading ${url} -> ${destPath} ...`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText} for ${url}`);
  const fileStream = fs.createWriteStream(destPath);
  const reader = res.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    fileStream.write(value);
  }
  await new Promise((resolve, reject) => {
    fileStream.end();
    fileStream.on('finish', resolve);
    fileStream.on('error', reject);
  });
}

function verifySha256(filePath, expectedHash) {
  process.stdout.write(`Verifying SHA-256 for ${path.basename(filePath)}... `);
  const hash = crypto.createHash('sha256');
  const buf = fs.readFileSync(filePath);
  hash.update(buf);
  const actual = hash.digest('hex').toLowerCase();
  if (actual !== expectedHash.toLowerCase()) {
    throw new Error(`SHA-256 mismatch!\n  Expected: ${expectedHash}\n  Actual:   ${actual}`);
  }
  console.log(`OK (${actual.slice(0, 8)}...)`);
}

function findFileRecursive(dir, filename) {
  if (!fs.existsSync(dir)) return null;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = findFileRecursive(fullPath, filename);
      if (found) return found;
    } else if (entry.name.toLowerCase() === filename.toLowerCase()) {
      return fullPath;
    }
  }
  return null;
}

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

async function downloadVerified(url, destPath, sha256) {
  if (fs.existsSync(destPath) && fs.statSync(destPath).size > 0) {
    try {
      verifySha256(destPath, sha256);
      return;
    } catch {
      console.log(`Cached ${path.basename(destPath)} failed verification, re-downloading...`);
      fs.rmSync(destPath, { force: true });
    }
  }
  await downloadFile(url, destPath);
  verifySha256(destPath, sha256);
}

function tryRun(cmd, args, options = {}) {
  try {
    const res = spawnSync(cmd, args, { stdio: 'inherit', ...options });
    return res.status === 0;
  } catch {
    return false;
  }
}

async function main() {
  fs.mkdirSync(TS_DEST, { recursive: true });
  fs.mkdirSync(TR_DEST, { recursive: true });

  const tempDir = path.join(os.tmpdir(), 'syremote-vendor-fetch');
  fs.mkdirSync(tempDir, { recursive: true });

  // 1. Tailscale
  const tsMsiPath = path.join(tempDir, `tailscale-${TAILSCALE_VERSION}.msi`);
  await downloadVerified(TAILSCALE_URL, tsMsiPath, TAILSCALE_SHA256);

  const tsExtractDir = path.join(tempDir, `ts-extract-${TAILSCALE_VERSION}`);
  fs.rmSync(tsExtractDir, { recursive: true, force: true });
  fs.mkdirSync(tsExtractDir, { recursive: true });

  console.log('Extracting Tailscale MSI...');
  const findTsBinaries = () => ({
    tailscaled: findFileRecursive(tsExtractDir, 'tailscaled.exe'),
    cli: findFileRecursive(tsExtractDir, 'tailscale.exe'),
    wintun: findFileRecursive(tsExtractDir, 'wintun.dll'),
  });
  const tsComplete = () => {
    const found = findTsBinaries();
    return Boolean(found.tailscaled && found.cli && found.wintun);
  };
  const resetExtractDir = () => {
    fs.rmSync(tsExtractDir, { recursive: true, force: true });
    fs.mkdirSync(tsExtractDir, { recursive: true });
  };

  // Windows first: administrative install extracts real file names.
  // 7z alone mangles MSI internal names and cannot find the binaries.
  const extractAttempts = [];
  if (process.platform === 'win32') {
    extractAttempts.push(['msiexec.exe', ['/a', tsMsiPath, '/qn', `TARGETDIR=${tsExtractDir}`]]);
    extractAttempts.push(['7z', ['x', '-y', `-o${tsExtractDir}`, tsMsiPath]]);
  } else {
    extractAttempts.push(['msiextract', [tsMsiPath]]);
    extractAttempts.push(['7z', ['x', '-y', `-o${tsExtractDir}`, tsMsiPath]]);
  }
  for (const [cmd, args] of extractAttempts) {
    resetExtractDir();
    const ok = cmd === 'msiextract'
      ? tryRun(cmd, args, { cwd: tsExtractDir })
      : tryRun(cmd, args);
    if (ok && tsComplete()) break;
    console.log(`MSI extraction via ${cmd} did not yield binaries, trying next method...`);
  }
  if (!tsComplete()) {
    throw new Error('Could not extract Tailscale binaries from MSI with any method');
  }

  const { tailscaled: tailscaledPath, cli: tailscaleCliPath, wintun: wintunPath } = findTsBinaries();

  fs.copyFileSync(tailscaledPath, path.join(TS_DEST, 'tailscaled.exe'));
  fs.copyFileSync(tailscaleCliPath, path.join(TS_DEST, 'tailscale.exe'));
  fs.copyFileSync(wintunPath, path.join(TS_DEST, 'wintun.dll'));
  console.log(`Tailscale binaries placed in ${TS_DEST}`);

  // 2. TailRemote
  const trZipPath = path.join(tempDir, `TailRemote-${TAILREMOTE_VERSION}.zip`);
  await downloadVerified(TAILREMOTE_URL, trZipPath, TAILREMOTE_SHA256);

  const trExtractDir = path.join(tempDir, `tr-extract-${TAILREMOTE_VERSION}`);
  fs.rmSync(trExtractDir, { recursive: true, force: true });
  fs.mkdirSync(trExtractDir, { recursive: true });

  console.log('Extracting TailRemote zip...');
  const zipAttempts = process.platform === 'win32'
    ? [
        ['powershell.exe', ['-NoProfile', '-Command',
          `Expand-Archive -LiteralPath '${trZipPath}' -DestinationPath '${trExtractDir}' -Force`]],
        ['7z', ['x', '-y', `-o${trExtractDir}`, trZipPath]],
      ]
    : [
        ['unzip', ['-q', '-o', trZipPath, '-d', trExtractDir]],
        ['7z', ['x', '-y', `-o${trExtractDir}`, trZipPath]],
      ];
  let zipOk = false;
  for (const [cmd, args] of zipAttempts) {
    if (tryRun(cmd, args) && findFileRecursive(trExtractDir, 'TailRemote.exe')) {
      zipOk = true;
      break;
    }
    console.log(`Zip extraction via ${cmd} failed, trying next method...`);
  }
  if (!zipOk) throw new Error('Could not extract TailRemote zip with any method');

  const trSubDir = path.join(trExtractDir, 'TailRemote');
  const trSrcDir = fs.existsSync(trSubDir) ? trSubDir : trExtractDir;
  copyDirRecursive(trSrcDir, TR_DEST);
  console.log(`TailRemote binaries placed in ${TR_DEST}`);

  // 3. Verification
  const required = [
    path.join(TS_DEST, 'tailscaled.exe'),
    path.join(TS_DEST, 'tailscale.exe'),
    path.join(TS_DEST, 'wintun.dll'),
    path.join(TR_DEST, 'TailRemote.exe'),
  ];

  console.log('\n--- Vendor Binaries Verification ---');
  for (const file of required) {
    if (!fs.existsSync(file)) {
      throw new Error(`Missing expected file: ${file}`);
    }
    const stat = fs.statSync(file);
    console.log(`  ✓ ${path.relative(ROOT_DIR, file)} (${(stat.size / 1024 / 1024).toFixed(2)} MB)`);
  }
  console.log('Vendor binaries successfully prepared!\n');
}

main().catch((err) => {
  console.error('\nFetch vendor failed:', err.message);
  process.exit(1);
});
