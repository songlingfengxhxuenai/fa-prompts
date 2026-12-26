// Assemble a reviewable source tree. Never copy the working directory wholesale.
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = path.join(root, 'dist');
mkdirSync(dist, { recursive:true });
if (lstatSync(dist).isSymbolicLink()) throw Error('Linked output');
const dir = mkdtempSync(path.join(dist, 'source-'));
const list = [];
const approved = [
  '.github', '.gitignore', 'LICENSE', 'CONTRIBUTING.md', 'README.md', 'README.zh-CN.md',
  'design', 'docs', 'examples', 'packages', 'scripts', 'tests', 'package.json', 'tsconfig.json'
];
function stage(name) {
  if (/^packages\/native-studio\/(?:app\/)?(?:\.nsh|dist)$/.test(name)) return;
  const native = /^packages\/native-studio\/app\/(?:(?:App|App\.test|Flow\.test|Reader\.test)\.tsx|(?:copyIcon|file|find|folder|info|lake|pen|sidebar|tune)(?:Day|Night)\.svg|(?:name|mark)(?:Light|Dark)\.svg)$/.test(name);
  const file = path.join(root, name);
  const stat = lstatSync(file);
  if (stat.isSymbolicLink()) throw Error('Linked path: ' + name);
  if (stat.isDirectory()) {
    for (const child of readdirSync(file).sort()) stage(name + '/' + child);
    return;
  }
  if (name.endsWith('.cindy')) return;
  if (!stat.isFile() || !native && !/(?:\.(?:ts|js|cjs|mjs|css|html|md|json|yml|yaml|png|webp|gitignore)|^LICENSE)$/.test(name)) {
    throw Error('Unexpected source file: ' + name);
  }
  const bytes = readFileSync(file);
  if (/\.(png|webp)$/.test(name)) {
    if (!/^(design\/icons\/(fa-icon-a-frost-night-(256|512)\.png|fa\.webp)|packages\/studio\/public\/icon\.png|packages\/cindy\/plugin\/assets\/icon\.webp|packages\/native-studio\/app\/fa\.png|docs\/native\/(?:studio-light|studio-dark|quick-light|quick-dark|short|narrow)\.png|docs\/studio-(dark|light)\.png)$/.test(name)) {
      throw Error('Unreviewed image: ' + name);
    }
  } else if (/(?:[a-z]:[\\/](?:users|dream)[\\/]|\/(?:home|Users)\/[\w.-]+\/|bot_\d{10,}|ghp_[\w]{30,}|sk-[\w-]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY-----)/i.test(bytes.toString())) {
    throw Error('Review private data in ' + name);
  }
  const target = path.join(dir, name);
  mkdirSync(path.dirname(target), {recursive:true});
  writeFileSync(target, bytes, {flag:'wx',mode:name.endsWith('/bin.mjs') ? 0o755 : 0o644});
  list.push(createHash('sha256').update(bytes).digest('hex') + '  ' + name);
}
for (const name of approved) stage(name);
writeFileSync(dir + '.sha256', list.join('\n') + '\n');
console.log(dir, list.length, 'files');
