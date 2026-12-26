import { readdirSync, mkdirSync, mkdtempSync, rmSync, lstatSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const base = path.join(root, 'tmp');
mkdirSync(base, { recursive: true });
if (lstatSync(base).isSymbolicLink()) throw Error('Linked tmp');
const home = mkdtempSync(path.join(base, 'suite-'));
const env = { ...process.env, HOME: home, USERPROFILE: home, TMP: home, TEMP: home, TMPDIR: home,
  CODEX_HOME: path.join(home, '.codex'), CLAUDE_CONFIG_DIR: path.join(home, '.claude') };
delete env.FA_PROMPTS_ROOT;
try {
  const files = readdirSync(path.join(root, 'tests')).filter(f => f.endsWith('.test.mjs'));
  const result = spawnSync(process.execPath, ['--test', ...files.map(f => 'tests/' + f)],
    { cwd: root, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(home, { recursive: true, force: true });
}
