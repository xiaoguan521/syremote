// Run with Node and librsvg's rsvg-convert after editing frontend/brand.svg.
// Generated assets are checked in so builds don't require librsvg.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const svg = readFileSync('frontend/brand.svg', 'utf8');
const icons = 'src-tauri/icons';
const res = 'mobile/android/app/src/main/res';
function write(path, data) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
}
function render(size, input = svg) {
  return execFileSync('rsvg-convert', ['-w', String(size), '-h', String(size)], { input });
}

// Optical correction keeps the two folds distinct at taskbar and tray sizes.
const small = svg.replace('matrix(1 0 -.1 1 6.4 0)', 'translate(64 64) scale(1.1) translate(-64 -64) matrix(1 0 -.1 1 6.4 0)');
const sizes = [256, 128, 96, 64, 48, 40, 32, 24, 20, 16];
const frames = sizes.map(size => render(size, size <= 32 ? small : svg));
const header = Buffer.alloc(6 + 16 * sizes.length);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(sizes.length, 4);
let offset = header.length;
frames.forEach((png, i) => {
  const pos = 6 + 16 * i;
  header[pos] = header[pos + 1] = sizes[i] % 256; // ICO represents 256 as zero.
  header.writeUInt16LE(1, pos + 4);
  header.writeUInt16LE(32, pos + 6);
  header.writeUInt32LE(png.length, pos + 8);
  header.writeUInt32LE(offset, pos + 12);
  offset += png.length;
});
write(icons + '/icon.ico', Buffer.concat([header, ...frames]));
write(icons + '/icon.png', render(1024));
write(icons + '/128x128@2x.png', render(256));
write(icons + '/128x128.png', render(128));
write(icons + '/32x32.png', render(32, small));
write('build/icon.png', render(512));

// macOS uses a separate ICNS file. Keep a transparent margin around the tile
// for Finder and the Dock. Store both standard and Retina PNG representations.
const macFrames = [
  ['icp4', 16], ['icp5', 32], ['ic07', 128], ['ic08', 256], ['ic09', 512],
  ['ic11', 32], ['ic12', 64], ['ic13', 256], ['ic14', 512], ['ic10', 1024],
];
function icnsChunk(type, data) {
  const header = Buffer.alloc(8);
  header.write(type, 0, 4, 'ascii');
  header.writeUInt32BE(data.length + 8, 4);
  return Buffer.concat([header, data]);
}
const macImages = macFrames.map(([type, size]) => {
  const source = size <= 32 ? small : svg;
  const view = size <= 32 ? '-9 -9 146 146' : '-15 -15 158 158';
  return icnsChunk(type, render(size, source.replace('viewBox="0 0 128 128"', 'viewBox="' + view + '"')));
});
write(icons + '/icon.icns', icnsChunk('icns', Buffer.concat(macImages)));

// Android masks the 108dp canvas itself. Keep the mark in the 66dp safe zone.
const foreground = svg.replace('<g id="tile">', '<g id="tile" display="none">')
  .replace('matrix(1 0 -.1 1 6.4 0)', 'translate(64 64) scale(.70) translate(-64 -64) matrix(1 0 -.1 1 6.4 0)');
const background = svg.replace('<g id="mark"', '<g id="mark" display="none"')
  .replaceAll('rx="30"', 'rx="0"').replace('stroke-width="1.5"', 'stroke-width="0"');
write(res + '/drawable-nodpi/ic_launcher_background.png', render(432, background));
write(res + '/drawable-nodpi/ic_launcher_foreground.png', render(432, foreground));
for (const [density, size] of Object.entries({ mdpi:48, hdpi:72, xhdpi:96, xxhdpi:144, xxxhdpi:192 })) {
  write(res + '/mipmap-' + density + '/ic_launcher.png', render(size));
}
