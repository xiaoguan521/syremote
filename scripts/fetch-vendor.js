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

async function main() {
  fs.mkdirSync(TS_DEST, { recursive: true });
  fs.mkdirSync(TR_DEST, { recursive: true });

  const tempDir = path.join(os.tmpdir(), 'syremote-vendor-fetch');
  fs.mkdirSync(tempDir, { recursive: true });

  // 1. Tailscale
  const tsMsiPath = path.join(tempDir, `tailscale-${TAILSCALE_VERSION}.msi`);
  if (!fs.existsSync(tsMsiPath) || fs.statSync(tsMsiPath).size === 0) {
    await downloadFile(TAILSCALE_URL, tsMsiPath);
  }
  verifySha256(tsMsiPath, TAILSCALE_SHA256);

  const tsExtractDir = path.join(tempDir, `ts-extract-${TAILSCALE_VERSION}`);
  fs.rmSync(tsExtractDir, { recursive: true, force: true });
  fs.mkdirSync(tsExtractDir, { recursive: true });

  console.log('Extracting Tailscale MSI...');
  let tsExtracted = false;

  // Try msiextract (Linux msitools)
  const msiextract = spawnSync('msiextract', ['--version'], { stdio: 'ignore' });
  if (msiextract.status === 0) {
    execFileSync('msiextract', [tsMsiPath], { cwd: tsExtractDir, stdio: 'inherit' });
    tsExtracted = true;
  } else {
    // Try 7z
    const p7z = spawnSync('7z', ['--help'], { stdio: 'ignore' });
    if (p7z.status === 0) {
      execFileSync('7z', ['x', '-y', `-o${tsExtractDir}`, tsMsiPath], { stdio: 'inherit' });
      tsExtracted = true;
    } else if (process.platform === 'win32') {
      execFileSync('msiexec.exe', ['/a', tsMsiPath, '/qn', `TARGETDIR=${tsExtractDir}`], { stdio: 'inherit' });
      tsExtracted = true;
    }
  }

  if (!tsExtracted) {
    throw new Error('No supported MSI extractor found (tried msiextract, 7z, msiexec.exe)');
  }

  const tailscaledPath = findFileRecursive(tsExtractDir, 'tailscaled.exe') || findFileRecursive(tsExtractDir, 'Service');
  const tailscaleCliPath = findFileRecursive(tsExtractDir, 'tailscale.exe') || findFileRecursive(tsExtractDir, 'ClientCmd');
  const wintunPath = findFileRecursive(tsExtractDir, 'wintun.dll') || findFileRecursive(tsExtractDir, 'WinTunApiLib');

  if (!tailscaledPath || !tailscaleCliPath || !wintunPath) {
    throw new Error('Could not find all required Tailscale binaries in extracted MSI');
  }

  fs.copyFileSync(tailscaledPath, path.join(TS_DEST, 'tailscaled.exe'));
  fs.copyFileSync(tailscaleCliPath, path.join(TS_DEST, 'tailscale.exe'));
  fs.copyFileSync(wintunPath, path.join(TS_DEST, 'wintun.dll'));
  console.log(`Tailscale binaries placed in ${TS_DEST}`);

  // 2. TailRemote
  const trZipPath = path.join(tempDir, `TailRemote-${TAILREMOTE_VERSION}.zip`);
  if (!fs.existsSync(trZipPath) || fs.statSync(trZipPath).size === 0) {
    await downloadFile(TAILREMOTE_URL, trZipPath);
  }
  verifySha256(trZipPath, TAILREMOTE_SHA256);

  const trExtractDir = path.join(tempDir, `tr-extract-${TAILREMOTE_VERSION}`);
  fs.rmSync(trExtractDir, { recursive: true, force: true });
  fs.mkdirSync(trExtractDir, { recursive: true });

  console.log('Extracting TailRemote zip...');
  const unzip = spawnSync('unzip', ['-v'], { stdio: 'ignore' });
  if (unzip.status === 0) {
    execFileSync('unzip', ['-q', '-o', trZipPath, '-d', trExtractDir], { stdio: 'inherit' });
  } else {
    execFileSync('7z', ['x', '-y', `-o${trExtractDir}`, trZipPath], { stdio: 'inherit' });
  }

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
