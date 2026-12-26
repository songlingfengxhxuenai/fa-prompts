import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
const source = path.join(root, 'packages/cindy/plugin');
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--local-icon')) {
  throw Error('Usage: node scripts/stage-plugin.mjs [--local-icon path.webp]');
}
const custom = args.length > 0;
const icon = custom ? path.resolve(args[1]) : path.join(root, 'design/icons/fa.webp');
if (!custom) checkPath(icon);
const stat = lstatSync(icon);
if (!stat.isFile() || stat.size > 180 * 1024) {
  throw Error('Expected a WebP icon up to 180 KiB');
}
const image = readFileSync(icon);
if (image.toString('ascii', 0, 4) !== 'RIFF' || image.toString('ascii', 8, 12) !== 'WEBP' ||
    image.readUInt32LE(4) + 8 !== image.length || !['VP8 ', 'VP8L', 'VP8X'].includes(image.toString('ascii', 12, 16))) {
  throw Error('Invalid WebP container');
}
function checkPath(file) {
  for (let p = file; p !== root; p = path.dirname(p)) {
    if (p === path.dirname(p)) throw Error('Outside workspace');
    try {
      if (lstatSync(p).isSymbolicLink()) throw Error('Linked staging path');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
}
function copyPlugin(dir, dest) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.endsWith('.cindy')) continue;
    const from = path.join(dir, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      mkdirSync(to);
      copyPlugin(from, to);
    } else if (entry.isFile()) {
      copyFileSync(from, to);
    } else {
      throw Error('Unsupported or linked source: ' + entry.name);
    }
  }
}
let output = source;
checkPath(source);
checkPath(path.join(root, 'packages/core/src/index.mjs'));
if (custom) {
  const dir = path.join(root, '.private');
  checkPath(dir);
  mkdirSync(dir, { recursive: true });
  output = mkdtempSync(path.join(dir, 'plugin-'));
  copyPlugin(source, output);
}
for (const [from, to] of [[path.join(root, 'packages/core/src/index.mjs'), 'node/core/index.mjs'], [icon, 'assets/icon.webp']]) {
  const target = path.join(output, to);
  checkPath(target);
  if (lstatSync(target, {throwIfNoEntry: false})?.nlink > 1) throw Error('Hard-linked staging file');
  mkdirSync(path.dirname(target), { recursive: true });
  copyFileSync(from, target);
}
console.log('Forge source:', output);
