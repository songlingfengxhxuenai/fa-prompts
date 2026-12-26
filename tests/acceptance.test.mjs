// Independent black-box acceptance tests for fa-prompts v1.0.0.
//
// Every test drives the real CLI entry (packages/cli/src/bin.mjs) as a child
// process. All temporary files live inside <project>/tmp/qa, and every child
// gets an isolated HOME / USERPROFILE / TMP / TEMP so the real user profile is
// never read or written. Links (Windows junctions, symlinks) are created only
// inside the case directory and always point at another directory inside it.
//
// Run: node --test tests/acceptance.test.mjs

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const QA_ROOT = path.join(ROOT, 'tmp', 'qa');
const BIN = path.join(ROOT, 'packages', 'cli', 'src', 'bin.mjs');
const STARTER = path.join(ROOT, 'examples', 'starter');
const KEEP = process.env.FA_QA_KEEP === '1';

// ---------------------------------------------------------------------------
// Isolation helpers
// ---------------------------------------------------------------------------

function assertNoLinkOnPath(target, stopAt) {
  let cursor = path.resolve(target);
  const stop = path.resolve(stopAt);
  for (;;) {
    const stat = lstatSync(cursor);
    if (stat.isSymbolicLink()) throw new Error(`refusing linked path: ${cursor}`);
    if (cursor === stop) break;
    const parent = path.dirname(cursor);
    if (parent === cursor) throw new Error(`path escaped ${stop}: ${target}`);
    cursor = parent;
  }
}

// tmp/qa must be a real directory inside the project, never a link.
mkdirSync(path.join(ROOT, 'tmp'), { recursive: true });
assertNoLinkOnPath(path.join(ROOT, 'tmp'), ROOT);
mkdirSync(QA_ROOT, { recursive: true });
assertNoLinkOnPath(QA_ROOT, ROOT);

function makeCase(t, name) {
  const dir = mkdtempSync(path.join(QA_ROOT, `case-${name}-`));
  assertNoLinkOnPath(dir, QA_ROOT);
  const home = path.join(dir, 'home');
  const work = path.join(dir, 'work');
  mkdirSync(home, { recursive: true });
  mkdirSync(work, { recursive: true });
  t.after(() => {
    if (!KEEP) safeRemove(dir);
  });
  return { dir, home, work };
}

// Remove links first and never follow them, then drop the remaining tree.
// Uses lstat (not existsSync) so dangling junctions are still removed.
function safeRemove(target) {
  let stat;
  try {
    stat = lstatSync(target);
  } catch {
    return;
  }
  if (stat.isSymbolicLink()) {
    try {
      unlinkSync(target);
    } catch {
      rmdirSync(target);
    }
    return;
  }
  if (stat.isDirectory()) {
    for (const name of readdirSync(target)) safeRemove(path.join(target, name));
    rmdirSync(target);
    return;
  }
  unlinkSync(target);
}

function isolatedEnv(home, extra = {}) {
  const env = {};
  const drop = /^(fa_|codex_|claude_|gemini_|opencode_|cursor_|openwebui_|xdg_)/i;
  for (const [key, value] of Object.entries(process.env)) {
    if (drop.test(key)) continue;
    env[key] = value;
  }
  const tmp = path.join(home, 'tmp');
  mkdirSync(tmp, { recursive: true });
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    TMP: tmp,
    TEMP: tmp,
    TMPDIR: tmp,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    NO_COLOR: '1',
    FORCE_COLOR: '0',
  });
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function run(args, { cwd, home, env: extraEnv, timeout = 30000 } = {}) {
  const res = spawnSync(process.execPath, [BIN, ...args], {
    cwd: cwd ?? path.dirname(home ?? ROOT),
    env: isolatedEnv(home ?? path.join(QA_ROOT, 'missing-home'), extraEnv),
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  return {
    args,
    status: res.status,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    output: `${res.stdout ?? ''}\n${res.stderr ?? ''}`,
  };
}

function spawnCli(args, { cwd, home, env: extraEnv } = {}) {
  const child = spawn(process.execPath, [BIN, ...args], {
    cwd: cwd ?? path.dirname(home ?? ROOT),
    env: isolatedEnv(home ?? path.join(QA_ROOT, 'missing-home'), extraEnv),
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const chunks = { stdout: '', stderr: '' };
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    chunks.stdout += chunk;
  });
  child.stderr.on('data', (chunk) => {
    chunks.stderr += chunk;
  });
  const exited = new Promise((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
    child.once('error', () => resolve({ code: null, signal: null }));
  });
  return { child, chunks, exited };
}

async function stopChild(handle) {
  const { child, exited } = handle;
  if (child.exitCode === null && child.signalCode === null) {
    if (process.platform === 'win32') {
      try {
        spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      } catch {
        child.kill();
      }
    } else {
      child.kill('SIGTERM');
    }
  }
  const result = await Promise.race([
    exited,
    new Promise((resolve) => {
      setTimeout(() => resolve({ code: null, signal: 'timeout' }), 8000).unref();
    }),
  ]);
  // Release pipes/handles so the test runner can exit even when a watch
  // process had to be force-killed.
  for (const stream of [child.stdout, child.stderr]) {
    try {
      stream?.destroy();
    } catch {
      // ignore
    }
  }
  try {
    child.unref();
  } catch {
    // ignore
  }
  return result;
}

function ok(res, label) {
  assert.equal(
    res.status,
    0,
    `${label}: expected exit 0, got ${res.status}\n--- stdout ---\n${res.stdout}\n--- stderr ---\n${res.stderr}`,
  );
  return res;
}

function failed(res, label, expectedStatus) {
  assert.notEqual(res.status, 0, `${label}: expected non-zero exit\n--- stdout ---\n${res.stdout}\n--- stderr ---\n${res.stderr}`);
  if (expectedStatus !== undefined) {
    const allowed = Array.isArray(expectedStatus) ? expectedStatus : [expectedStatus];
    assert.ok(
      allowed.includes(res.status),
      `${label}: expected exit ${allowed.join(' or ')}, got ${res.status}\n--- stdout ---\n${res.stdout}\n--- stderr ---\n${res.stderr}`,
    );
  }
  return res;
}

function jsonOf(res, label) {
  ok(res, label);
  try {
    return JSON.parse(res.stdout);
  } catch {
    assert.fail(`${label}: stdout is not JSON\n--- stdout ---\n${res.stdout}\n--- stderr ---\n${res.stderr}`);
  }
}

function readText(file) {
  return readFileSync(file, 'utf8');
}

function writeText(file, text) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text, 'utf8');
}

function writeConfig(home, value) {
  writeText(path.join(home, '.fa-prompts', 'config.json'), `${JSON.stringify(value, null, 2)}\n`);
}

function copyStarter(destination) {
  cpSync(STARTER, destination, { recursive: true });
  return destination;
}

function listFiles(dir, base = dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

function makeJunction(target, linkPath) {
  mkdirSync(path.dirname(linkPath), { recursive: true });
  symlinkSync(target, linkPath, 'junction');
  const stat = lstatSync(linkPath);
  assert.ok(stat.isSymbolicLink(), `junction was not created: ${linkPath}`);
  assert.ok(readlinkSync(linkPath).length > 0);
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

// ---------------------------------------------------------------------------
// 1. Package contract and real entry
// ---------------------------------------------------------------------------

test('v1.0.0 package contract: bin entry, versions, engines and zero third-party deps', (t) => {
  const { home, work } = makeCase(t, 'meta');
  const rootPkg = JSON.parse(readText(path.join(ROOT, 'package.json')));
  assert.equal(rootPkg.version, '1.0.0', 'root package version');
  assert.equal(rootPkg.type, 'module');
  assert.equal(rootPkg.bin?.fa, 'packages/cli/src/bin.mjs');
  assert.equal(rootPkg.bin?.['fa-prompts'], 'packages/cli/src/bin.mjs');
  assert.match(String(rootPkg.engines?.node ?? ''), /^>=20(\.0\.0)?$/, 'root engines.node supports Node 20+');

  const workspaceDirs = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : [];
  assert.ok(workspaceDirs.length >= 4, 'root declares workspace packages');
  const packages = workspaceDirs.map((dir) => ({ dir, pkg: JSON.parse(readText(path.join(ROOT, dir, 'package.json'))) }));
  const workspaceNames = new Set(['fa-prompts', ...packages.map(({ pkg }) => pkg.name)]);
  const dependencyFields = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];
  for (const field of dependencyFields) {
    for (const dep of Object.keys(rootPkg[field] ?? {})) {
      assert.ok(workspaceNames.has(dep), `root must not depend on third-party package ${dep}`);
    }
  }
  for (const { dir, pkg } of packages) {
    const label = pkg.name ?? dir;
    assert.equal(pkg.version, '1.0.0', `${label} package version`);
    assert.match(String(pkg.engines?.node ?? ''), /^>=20(\.0\.0)?$/, `${label} engines.node supports Node 20+`);
    for (const field of dependencyFields) {
      for (const dep of Object.keys(pkg[field] ?? {})) {
        assert.ok(workspaceNames.has(dep), `${label} must not depend on third-party package ${dep} (${field})`);
      }
    }
  }

  const version = ok(run(['--version'], { cwd: work, home }), '--version');
  assert.equal(version.stdout.trim(), '1.0.0');

  const help = ok(run(['--help'], { cwd: work, home }), '--help');
  for (const command of ['init', 'search', 'render', 'sync']) {
    assert.match(help.stdout, new RegExp(`\\b${command}\\b`), `--help lists ${command}`);
  }
});

// ---------------------------------------------------------------------------
// 2. init
// ---------------------------------------------------------------------------

test('init scaffolds starter prompts once, keeps hand edits, and never touches real home', (t) => {
  const { dir, home, work } = makeCase(t, 'init');
  const repo = path.join(dir, 'repo');
  const fakeBin = path.join(dir, 'fake-bin');
  mkdirSync(fakeBin, { recursive: true });
  writeText(path.join(fakeBin, process.platform === 'win32' ? 'claude.cmd' : 'claude'), '@echo off\n');
  // Keep the OS directories reachable while only exposing our fake agent.
  const pathValue = [fakeBin, process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32') : '', process.env.SystemRoot ?? '']
    .filter(Boolean)
    .join(path.delimiter);

  const first = jsonOf(
    run(['--home', home, 'init', repo, '--json'], { cwd: work, home, env: { PATH: pathValue, Path: pathValue } }),
    'init fresh repo',
  );
  assert.equal(path.resolve(first.root), path.resolve(repo));
  assert.equal(first.failed.length, 0, 'init reports no failed starter files');
  assert.equal(first.skipped.length, 0);
  const mdFiles = listFiles(repo).filter((file) => file.endsWith('.md'));
  assert.ok(mdFiles.length >= 6 && mdFiles.length <= 8, `expected 6-8 starter prompts, got ${mdFiles.length}`);
  assert.ok(mdFiles.includes('写作/润色.md'), 'starter includes 写作/润色.md');
  assert.ok(mdFiles.includes('开发/review.md'), 'starter includes 开发/review.md');
  assert.equal(first.created.length, mdFiles.length);
  assert.equal(first.validation.ok, true, 'fresh starter repository validates');
  assert.equal(first.validation.promptCount, mdFiles.length);

  // Agent detection: fake `claude` on PATH and `.codex` marker in isolated home.
  mkdirSync(path.join(home, '.codex'), { recursive: true });
  const detected = jsonOf(
    run(['--home', home, 'init', repo, '--json'], { cwd: work, home, env: { PATH: pathValue, Path: pathValue } }),
    'init detects agents',
  );
  assert.ok(detected.agents.some((agent) => agent.id === 'claude'), 'detects claude from PATH');
  assert.ok(detected.agents.some((agent) => agent.id === 'codex'), 'detects codex from home marker');
  assert.ok(detected.steps.some((step) => step.kind === 'sync' && /fa sync claude --apply/.test(step.command)), 'prints a one-step sync command');
  assert.ok(detected.steps.some((step) => step.kind === 'mcp' && /fa mcp-config claude/.test(step.command)), 'prints a one-step MCP command');
  for (const agent of ['claude', 'codex']) {
    assert.ok(detected.agents.some((item) => item.id === agent));
  }

  // Plain output prints the detected agent name and a next-step command too.
  const plain = ok(
    run(['--home', home, 'init', repo], { cwd: work, home, env: { PATH: pathValue, Path: pathValue } }),
    'init plain output',
  );
  assert.match(plain.stdout, /Claude Code/);
  assert.match(plain.stdout, /fa sync claude --apply/);

  // Hand edits survive a re-run; missing prompts come back; skipped items are reported.
  const edited = `${readText(path.join(repo, '写作', '润色.md'))}\n<!-- 手改标记-请勿覆盖 -->\n`;
  writeText(path.join(repo, '写作', '润色.md'), edited);
  unlinkSync(path.join(repo, '开发', 'debug.md'));
  const again = jsonOf(
    run(['--home', home, 'init', repo, '--json'], { cwd: work, home, env: { PATH: pathValue, Path: pathValue } }),
    'init re-run on edited repo',
  );
  assert.equal(readText(path.join(repo, '写作', '润色.md')), edited, 'init must not overwrite a hand-edited prompt');
  assert.ok(again.skipped.some((item) => item.ref === '写作/润色'), 'edited prompt reported as skipped');
  assert.ok(again.created.some((item) => item.ref === '开发/debug'), 'deleted starter prompt is restored');
  assert.equal(again.validation.ok, true);

  // Nothing was created under the isolated home outside the allowed config dir.
  const homeEntries = readdirSync(home).sort();
  for (const entry of homeEntries) {
    assert.ok(['.fa-prompts', 'tmp', 'AppData', '.config', '.codex'].includes(entry), `unexpected home entry after init: ${entry}`);
  }
  assert.ok(!existsSync(path.join(home, '.claude', 'commands')), 'init must not write command directories');

  // With no directory argument, init uses the default repo ~/.fa-prompts/prompts.
  const homeDefault = path.join(dir, 'home-default');
  mkdirSync(homeDefault, { recursive: true });
  const defaultInit = jsonOf(run(['--home', homeDefault, 'init', '--json'], { cwd: work, home: homeDefault }), 'init default root');
  assert.equal(path.resolve(defaultInit.root), path.join(homeDefault, '.fa-prompts', 'prompts'));
  assert.equal(defaultInit.created.length, 7);
  assert.equal(defaultInit.validation.ok, true);
  const defaultList = jsonOf(run(['--home', homeDefault, 'list', '--json'], { cwd: work, home: homeDefault }), 'list after default init');
  assert.equal(defaultList.length, 7);
});

// ---------------------------------------------------------------------------
// 3. Config: default root + custom prefix + precedence
// ---------------------------------------------------------------------------

test('config supplies default repo and custom prefix; env and flags override', (t) => {
  const { dir, home, work } = makeCase(t, 'config');
  const repoA = copyStarter(path.join(dir, 'repo-a'));
  const repoB = path.join(dir, 'repo-b');
  writeText(
    path.join(repoB, '开发', 'only.md'),
    ['---', 'title: 唯一条目', 'slug: only', 'category: 开发', 'tags: [only]', 'description: 只有一个条目', 'pinned: false', 'variables: []', '---', '只属于 B 仓库的正文。', ''].join('\n'),
  );

  writeConfig(home, { root: repoA, prefix: 'p' });

  // No --root, no FA_PROMPTS_ROOT: the config file decides.
  const list = jsonOf(run(['--home', home, 'list', '--json'], { cwd: work, home }), 'list from config root');
  assert.equal(list.length, 7, 'config root lists 7 starter prompts');

  const info = jsonOf(run(['--home', home, 'config', '--json'], { cwd: work, home }), 'config --json');
  assert.equal(info.rootSource, 'config');
  assert.equal(info.prefixSource, 'config');
  assert.equal(info.prefix, 'p');
  assert.equal(path.resolve(info.root), path.resolve(repoA));

  // Search honours the configured prefix.
  const search = jsonOf(run(['--home', home, 'search', '/p:rs', '--json'], { cwd: work, home }), 'search /p:rs via config');
  assert.equal(search.prefix, 'p');
  assert.deepEqual(search.items[0].ref, { category: '写作', slug: '润色' });

  // Environment root overrides config root.
  const fromEnv = jsonOf(
    run(['--home', home, 'list', '--json'], { cwd: work, home, env: { FA_PROMPTS_ROOT: repoB } }),
    'FA_PROMPTS_ROOT overrides config root',
  );
  assert.equal(fromEnv.length, 1);
  assert.equal(fromEnv[0].ref.category, '开发');
  assert.equal(fromEnv[0].ref.slug, 'only');

  // --root flag overrides both env and config.
  const fromFlag = jsonOf(
    run(['--home', home, '--root', repoA, 'list', '--json'], { cwd: work, home, env: { FA_PROMPTS_ROOT: repoB } }),
    '--root overrides env and config',
  );
  assert.equal(fromFlag.length, 7);

  // Prefix overrides: config p, env q, flag my.
  const envPrefix = jsonOf(
    run(['--home', home, 'search', '/q:rs', '--json'], { cwd: work, home, env: { FA_PROMPTS_PREFIX: 'q' } }),
    'FA_PROMPTS_PREFIX overrides config prefix',
  );
  assert.equal(envPrefix.prefix, 'q');
  assert.deepEqual(envPrefix.items[0].ref, { category: '写作', slug: '润色' });

  const flagPrefix = jsonOf(
    run(['--home', home, '--prefix', 'my', 'search', '/my:rs', '--json'], { cwd: work, home, env: { FA_PROMPTS_PREFIX: 'q' } }),
    '--prefix overrides env prefix',
  );
  assert.equal(flagPrefix.prefix, 'my');
  assert.deepEqual(flagPrefix.items[0].ref, { category: '写作', slug: '润色' });

  // `fa config set` writes only the isolated home and keeps the other key.
  const home2 = path.join(dir, 'home2');
  mkdirSync(home2, { recursive: true });
  ok(run(['--home', home2, 'config', 'set', 'root', repoA], { cwd: work, home: home2 }), 'config set root');
  ok(run(['--home', home2, 'config', 'set', 'prefix', 'p'], { cwd: work, home: home2 }), 'config set prefix');
  const written = JSON.parse(readText(path.join(home2, '.fa-prompts', 'config.json')));
  assert.equal(path.resolve(written.root), path.resolve(repoA));
  assert.equal(written.prefix, 'p');

  // Invalid inputs are refused with a usage/config error, never silently used.
  const badPrefix = failed(run(['--home', home, '--prefix', '../evil', 'list'], { cwd: work, home }), 'invalid --prefix', 2);
  assert.match(badPrefix.output, /前缀|prefix/i);
  const badConfigHome = path.join(dir, 'home-bad');
  writeConfig(badConfigHome, { root: repoA, prefix: '../evil' });
  const badConfig = failed(run(['--home', badConfigHome, 'list'], { cwd: work, home: badConfigHome }), 'invalid config prefix', 1);
  assert.match(badConfig.output, /CONFIG_INVALID|prefix|前缀/i);
  const badSet = failed(run(['--home', home, 'config', 'set', 'prefix', 'a/b'], { cwd: work, home }), 'config set invalid prefix');
  assert.match(badSet.output, /前缀|prefix/i);
});

// ---------------------------------------------------------------------------
// 4. Search: /p:rs and core ranking
// ---------------------------------------------------------------------------

test('search resolves /p:rs to 写作/润色 and supports pinyin initials, tags and misses', (t) => {
  const { dir, home, work } = makeCase(t, 'search');
  const repo = copyStarter(path.join(dir, 'repo'));
  writeConfig(home, { root: repo, prefix: 'p' });

  const prefixed = jsonOf(run(['--home', home, 'search', '/p:rs', '--json'], { cwd: work, home }), 'search /p:rs');
  assert.equal(prefixed.total, prefixed.items.length > 0 ? prefixed.total : 0);
  assert.deepEqual(prefixed.items[0].ref, { category: '写作', slug: '润色' });
  assert.ok(prefixed.total >= 1);

  const plainText = ok(run(['--home', home, 'search', '/p:rs'], { cwd: work, home }), 'search /p:rs plain');
  assert.match(plainText.stdout, /写作\/润色/);

  for (const query of ['rs', '润色', 'editing']) {
    const found = jsonOf(run(['--home', home, 'search', query, '--json'], { cwd: work, home }), `search ${query}`);
    assert.ok(found.items.length >= 1, `search ${query} returns results`);
    assert.deepEqual(found.items[0].ref, { category: '写作', slug: '润色' }, `search ${query} ranks 润色 first`);
  }

  // Another prefix is not stripped: only the configured prefix is a command.
  const wrongPrefix = jsonOf(run(['--home', home, 'search', '/fa:rs', '--json'], { cwd: work, home }), 'search /fa:rs with prefix p');
  assert.equal(wrongPrefix.total, 0, '/fa:rs must not resolve when configured prefix is p');

  // Default prefix still works without any config.
  const homeDefault = path.join(dir, 'home-default');
  mkdirSync(homeDefault, { recursive: true });
  const defaultPrefix = jsonOf(
    run(['--home', homeDefault, '--root', repo, 'search', '/fa:rs', '--json'], { cwd: work, home: homeDefault }),
    'search /fa:rs default prefix',
  );
  assert.equal(defaultPrefix.prefix, 'fa');
  assert.deepEqual(defaultPrefix.items[0].ref, { category: '写作', slug: '润色' });

  const miss = jsonOf(run(['--home', home, 'search', '/p:zzzzzz', '--json'], { cwd: work, home }), 'search miss');
  assert.equal(miss.total, 0);
  assert.deepEqual(miss.items, []);
});

// ---------------------------------------------------------------------------
// 5. Render: inline defaults, DATE (UTC), literal values, required checks
// ---------------------------------------------------------------------------

test('render uses inline defaults, --var/-vars-json override, DATE is UTC and values stay literal', (t) => {
  const { dir, home, work } = makeCase(t, 'render');
  const repo = copyStarter(path.join(dir, 'repo'));
  const base = ['--home', home, '--root', repo];

  const def = jsonOf(run([...base, 'render', '写作/润色', '--json'], { cwd: work, home }), 'render default');
  assert.deepEqual(def.ref, { category: '写作', slug: '润色' });
  assert.match(def.text, /请用自然克制的语气润色下文/);
  assert.ok(!def.text.includes('{{'), 'no unresolved placeholders');
  assert.ok(!def.text.includes('语气:'), 'inline default separator is consumed');

  const plain = ok(run([...base, 'render', '写作/润色'], { cwd: work, home }), 'render plain');
  assert.match(plain.stdout, /请用自然克制的语气润色下文/);

  const overridden = jsonOf(run([...base, 'render', '写作/润色', '--var', '语气=克制直接', '--json'], { cwd: work, home }), 'render --var');
  assert.match(overridden.text, /请用克制直接的语气润色下文/);

  const literal = jsonOf(run([...base, 'render', '写作/润色', '--var', '语气={{DATE}}', '--json'], { cwd: work, home }), 'render literal value');
  assert.match(literal.text, /请用\{\{DATE\}\}的语气润色下文/, 'substituted values are not expanded again');

  const fromJson = jsonOf(
    run([...base, 'render', '写作/润色', '--vars-json', '{"语气":"正式"}', '--json'], { cwd: work, home }),
    'render --vars-json',
  );
  assert.match(fromJson.text, /请用正式的语气润色下文/);
  const precedence = jsonOf(
    run([...base, 'render', '写作/润色', '--vars-json', '{"语气":"正式"}', '--var', '语气=亲切', '--json'], { cwd: work, home }),
    'render --var overrides --vars-json',
  );
  assert.match(precedence.text, /请用亲切的语气润色下文/);

  const date = jsonOf(run([...base, 'render', '协作/handoff', '--json'], { cwd: work, home }), 'render DATE');
  assert.ok(date.text.includes(`截至 ${todayUtc()} 的交接说明`), `DATE should be UTC ${todayUtc()}`);
  assert.ok(!date.text.includes('{{DATE}}'));

  const outlineDefault = jsonOf(
    run([...base, 'render', '写作/outline', '--var', '主题=开场', '--json'], { cwd: work, home }),
    'render one required + one inline default',
  );
  assert.match(outlineDefault.text, /为第一次接触这个话题的人拟一份关于「开场」的长文提纲/);

  const outlineJson = jsonOf(
    run([...base, 'render', '写作/outline', '--vars-json', '{"主题":"开场","读者":"新手"}', '--json'], { cwd: work, home }),
    'render outline both values',
  );
  assert.match(outlineJson.text, /为新手拟一份关于「开场」的长文提纲/);

  const missing = failed(run([...base, 'render', '写作/outline'], { cwd: work, home }), 'missing required 主题', 1);
  assert.match(missing.output, /主题/);
  const blank = failed(run([...base, 'render', '写作/outline', '--var', '主题=   '], { cwd: work, home }), 'blank required 主题', 1);
  assert.match(blank.output, /主题/);
  const unknown = failed(run([...base, 'render', '不存在/条目'], { cwd: work, home }), 'unknown ref', 1);
  assert.match(unknown.output, /NOT_FOUND|未找到/);
});

// ---------------------------------------------------------------------------
// 6. Link safety (repo, config, init)
// ---------------------------------------------------------------------------

test('links are refused: repo root, prompt entry, category dir, config file and init target', (t) => {
  const { dir, home, work } = makeCase(t, 'links-repo');
  const outside = path.join(dir, 'outside');
  writeText(
    path.join(outside, '写作', 'secret.md'),
    ['---', 'title: 仓外条目', 'slug: secret', 'category: 写作', 'tags: []', 'description: 不应被看到', 'pinned: false', 'variables: []', '---', '仓外正文', ''].join('\n'),
  );

  // 6a. Repo root itself is a junction.
  makeJunction(outside, path.join(dir, 'linked-root'));
  failed(run(['--home', home, '--root', path.join(dir, 'linked-root'), 'validate'], { cwd: work, home }), 'linked repo root');
  failed(run(['--home', home, '--root', path.join(dir, 'linked-root'), 'list', '--json'], { cwd: work, home }), 'list through linked repo root');

  // 6b. A category directory inside the repo is a junction to an outside dir.
  const repo = copyStarter(path.join(dir, 'repo'));
  makeJunction(outside, path.join(repo, '外链'));
  const listed = jsonOf(run(['--home', home, '--root', repo, 'list', '--json'], { cwd: work, home }), 'list skips linked category');
  assert.ok(!listed.some((record) => record.ref?.slug === 'secret'), 'prompt behind a linked category is never listed');
  assert.equal(listed.length, 7);
  failed(run(['--home', home, '--root', repo, 'validate'], { cwd: work, home }), 'validate reports linked category', 1);

  writeText(
    path.join(outside, '写作', 'secret.md'),
    ['---', 'title: 仓外条目', 'slug: secret', 'category: 写作', 'tags: []', 'description: 不应被看到', 'pinned: false', 'variables: []', '---', '仓外正文', ''].join('\n'),
  );

  // 6c. A prompt file that is a junction must not be followed either.
  const repo2 = copyStarter(path.join(dir, 'repo2'));
  const outsideDir = path.join(dir, 'outside-dir');
  mkdirSync(outsideDir, { recursive: true });
  writeText(path.join(outsideDir, 'x.txt'), 'outside');
  unlinkSync(path.join(repo2, '写作', '润色.md'));
  makeJunction(outsideDir, path.join(repo2, '写作', '润色.md'));
  const listed2 = jsonOf(run(['--home', home, '--root', repo2, 'list', '--json'], { cwd: work, home }), 'list skips linked prompt');
  assert.ok(!listed2.some((record) => record.ref?.slug === '润色'), 'prompt behind a linked file is never listed');
  failed(run(['--home', home, '--root', repo2, 'validate'], { cwd: work, home }), 'validate reports linked prompt', 1);
  failed(run(['--home', home, '--root', repo2, 'render', '写作/润色'], { cwd: work, home }), 'render refuses linked prompt', 1);

  // 6d. A linked ~/.fa-prompts config dir is refused and never read through.
  const homeLink = path.join(dir, 'home-link');
  mkdirSync(homeLink, { recursive: true });
  const evilTarget = path.join(dir, 'evil-config');
  writeText(path.join(evilTarget, 'config.json'), JSON.stringify({ root: outside, prefix: 'p' }));
  makeJunction(evilTarget, path.join(homeLink, '.fa-prompts'));
  const linkedConfig = failed(run(['--home', homeLink, 'list', '--json'], { cwd: work, home: homeLink }), 'linked config dir');
  assert.match(linkedConfig.output, /CONFIG_INVALID|链接|symlink|link/i);
  assert.ok(!linkedConfig.stdout.includes('仓外条目'), 'must not read config through a link');
  failed(run(['--home', homeLink, 'config', 'set', 'prefix', 'q'], { cwd: work, home: homeLink }), 'config set through linked config dir');

  // 6e. init refuses a linked target and writes nothing through it.
  const initLink = path.join(dir, 'init-link');
  makeJunction(outside, initLink);
  const beforeInit = listFiles(outside);
  failed(run(['--home', home, 'init', initLink], { cwd: work, home }), 'init on linked target');
  assert.deepEqual(listFiles(outside), beforeInit, 'init never writes through a link');

  // 6f. init with a linked category directory inside the repo skips it and writes nothing through it.
  const repoLink = path.join(dir, 'init-repo-link');
  mkdirSync(repoLink, { recursive: true });
  makeJunction(outside, path.join(repoLink, '写作'));
  const initLinked = failed(run(['--home', home, 'init', repoLink, '--json'], { cwd: work, home }), 'init with linked category', 1);
  const initPayload = JSON.parse(initLinked.stdout);
  assert.ok(initPayload.failed.some((item) => item.ref.startsWith('写作/')), 'linked category prompts are reported as failed');
  assert.deepEqual(listFiles(outside), beforeInit, 'init never writes through a linked category');
  assert.ok(existsSync(path.join(repoLink, '开发', 'review.md')), 'init still writes regular categories');
});

// ---------------------------------------------------------------------------
// Shared helpers for sync acceptance tests (cases 7-12)
// ---------------------------------------------------------------------------

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(check, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(100);
  }
}

function targetResult(payload, target) {
  const result = (payload.results ?? []).find((item) => item.target === target);
  assert.ok(result, `sync result for ${target} is present`);
  return result;
}

function assertInside(child, parent, label) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  assert.ok(rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel), `${label}: ${child} must be inside ${parent}`);
}

// ---------------------------------------------------------------------------
// 7. sync: dry-run, apply, prefix, markers, idempotency
// ---------------------------------------------------------------------------

test('sync defaults to dry-run, then --apply writes prefixed Claude/Codex commands with FA markers', async (t) => {
  const { dir, home, work } = makeCase(t, 'sync-basic');
  const repo = copyStarter(path.join(dir, 'repo'));
  writeConfig(home, { prefix: 'p' });
  const base = ['--home', home, '--root', repo];

  // Dry-run for every target writes nothing: no command dirs, no manifest.
  const dry = jsonOf(run([...base, 'sync', '--json'], { cwd: work, home }), 'sync dry-run all');
  assert.equal(dry.dryRun, true);
  assert.equal(dry.ok, true);
  assert.equal(dry.prefix, 'p');
  const targets = (dry.results ?? []).map((r) => r.target);
  for (const name of ['claude', 'codex', 'cursor', 'gemini', 'opencode', 'skill', 'openwebui']) {
    assert.ok(targets.includes(name), `dry-run covers ${name}`);
  }
  for (const result of dry.results) {
    assert.equal(result.applied, false);
    assert.equal(result.error, undefined, `${result.target} dry-run has no error`);
    const expected = result.target === 'skill' ? 2 : 7; // only prompts tagged "skill" export as skills
    assert.equal(result.counts.create, expected, `${result.target} plans ${expected} new files`);
  }
  assert.deepEqual(readdirSync(home).sort(), ['.fa-prompts', 'tmp'], 'dry-run leaves isolated home untouched');
  assert.ok(!existsSync(path.join(repo, '.fa-sync.json')), 'dry-run does not write the manifest');

  // --apply for Claude: <home>/.claude/commands/<prefix>/<category>/<slug>.md
  const claude = jsonOf(run([...base, 'sync', 'claude', '--apply', '--json'], { cwd: work, home }), 'sync claude apply');
  assert.equal(claude.ok, true);
  assert.equal(claude.dryRun, false);
  const claudeResult = targetResult(claude, 'claude');
  assert.equal(claudeResult.applied, true);
  assert.equal(claudeResult.counts.create, 7);
  assert.equal(claudeResult.counts.conflict, 0);
  assertInside(claudeResult.destinationRoot, path.join(home, '.claude', 'commands'), 'claude destinationRoot');

  const claudeFiles = listFiles(path.join(home, '.claude', 'commands', 'p'));
  assert.deepEqual(
    claudeFiles,
    [
      'Research/brief.md',
      '写作/outline.md',
      '写作/润色.md',
      '协作/handoff.md',
      '开发/architecture.md',
      '开发/debug.md',
      '开发/review.md',
    ].sort(),
    'claude writes all 7 prompts under <prefix>/',
  );
  const polish = readText(path.join(home, '.claude', 'commands', 'p', '写作', '润色.md'));
  assert.match(polish, /^---\n/, 'generated command starts with frontmatter');
  assert.match(polish, /^# fa-prompts-sync: v1$/m, 'FA marker version');
  assert.match(polish, /^# fa-target: claude$/m, 'FA target marker');
  assert.match(polish, /^# fa-ref: 写作\/润色$/m, 'FA ref marker');
  assert.match(polish, /^argument-hint: "?\[语气\]"?$/m, 'argument-hint lists placeholder names only');
  assert.match(polish, /description: "保留事实和作者口吻，删去重复。"/);
  assert.ok(polish.includes('请用$ARGUMENTS[0]的语气润色下文'), 'placeholder becomes Claude $ARGUMENTS[0]');
  assert.ok(!polish.includes('{{'), 'no raw placeholders remain in Claude command');
  assert.ok(!polish.includes('{{语气:自然克制}}'));

  // --apply for Codex: <home>/.codex/prompts/<prefix>-<category>-<slug>.md
  // --home is accepted after the command name as well as before it.
  const codex = jsonOf(
    run(['--root', repo, 'sync', 'codex', '--home', home, '--apply', '--json'], { cwd: work, home }),
    'sync codex apply',
  );
  assert.equal(codex.ok, true);
  const codexResult = targetResult(codex, 'codex');
  assert.equal(codexResult.counts.create, 7);
  assertInside(codexResult.destinationRoot, path.join(home, '.codex'), 'codex destinationRoot');
  const codexFiles = listFiles(path.join(home, '.codex', 'prompts'));
  assert.ok(codexFiles.includes('p-写作-润色.md'), `codex target uses prefix, got ${codexFiles.join(', ')}`);
  assert.equal(codexFiles.length, 7);
  const codexPolish = readText(path.join(home, '.codex', 'prompts', 'p-写作-润色.md'));
  assert.match(codexPolish, /^# fa-prompts-sync: v1$/m);
  assert.match(codexPolish, /^# fa-target: codex$/m);
  assert.match(codexPolish, /^# fa-ref: 写作\/润色$/m);
  assert.ok(codexPolish.includes('请用$1的语气润色下文'), 'placeholder becomes Codex $1');
  assert.ok(!codexPolish.includes('{{'), 'no raw placeholders remain in Codex command');

  // Manifest lives in the repo root and records both targets.
  const manifestPath = path.join(repo, '.fa-sync.json');
  assert.ok(existsSync(manifestPath), 'apply writes .fa-sync.json');
  const manifest = JSON.parse(readText(manifestPath));
  assert.ok(manifest && typeof manifest === 'object');
  assert.ok(JSON.stringify(manifest).includes('claude') && JSON.stringify(manifest).includes('codex'), 'manifest records targets');

  // Re-running apply is idempotent.
  const before = readText(path.join(home, '.claude', 'commands', 'p', '写作', '润色.md'));
  const again = jsonOf(run([...base, 'sync', 'claude', '--apply', '--json'], { cwd: work, home }), 'sync claude re-apply');
  assert.equal(again.ok, true);
  const againResult = targetResult(again, 'claude');
  assert.equal(againResult.counts.create, 0);
  assert.equal(againResult.counts.update, 0);
  assert.equal(againResult.counts.conflict, 0);
  assert.equal(againResult.counts.unchanged, 7);
  assert.equal(readText(path.join(home, '.claude', 'commands', 'p', '写作', '润色.md')), before);

  // Changing the prefix starts a new namespace and leaves the previous one intact.
  const switched = jsonOf(
    run([...base, '--prefix', 'q', 'sync', 'claude', '--apply', '--json'], { cwd: work, home }),
    'sync claude with new prefix',
  );
  assert.equal(switched.prefix, 'q');
  assert.equal(targetResult(switched, 'claude').counts.create, 7);
  assert.ok(existsSync(path.join(home, '.claude', 'commands', 'q', '写作', '润色.md')), 'new prefix namespace is written');
  assert.equal(
    readText(path.join(home, '.claude', 'commands', 'p', '写作', '润色.md')),
    before,
    'changing the prefix never rewrites or deletes the previous namespace',
  );

  // Usage errors.
  failed(run([...base, 'sync', 'claude', '--apply', '--dry-run'], { cwd: work, home }), '--apply with --dry-run', 2);
  failed(run([...base, 'sync', 'not-a-target', '--apply'], { cwd: work, home }), 'unknown sync target', 2);
});

// ---------------------------------------------------------------------------
// 7b. sync all seven targets in home scope
// ---------------------------------------------------------------------------

test('sync all seven targets under a custom prefix writes each native format with FA markers', async (t) => {
  const { dir, home, work } = makeCase(t, 'sync-all');
  const repo = copyStarter(path.join(dir, 'repo'));
  writeConfig(home, { prefix: 'p' });
  mkdirSync(path.join(home, 'tmp'), { recursive: true });

  const payload = jsonOf(
    run(['--home', home, '--root', repo, 'sync', 'all', '--apply', '--json'], { cwd: work, home }),
    'sync all apply',
  );
  assert.equal(payload.ok, true, JSON.stringify(payload.results?.map((r) => ({ target: r.target, error: r.error, counts: r.counts }))));
  const expectedCreate = { claude: 7, codex: 7, cursor: 7, gemini: 7, opencode: 7, skill: 2, openwebui: 7 };
  for (const [target, create] of Object.entries(expectedCreate)) {
    const res = targetResult(payload, target);
    assert.equal(res.error, undefined, `${target} has no error`);
    assert.equal(res.applied, true, `${target} applied`);
    assert.equal(res.counts.create, create, `${target} creates ${create} files`);
    assert.equal(res.counts.conflict, 0, `${target} has no conflicts`);
    assertInside(res.destinationRoot, home, `${target} home destinationRoot`);
  }

  // Cursor: plain Markdown with an HTML-comment marker and $1 positional.
  const cursorRoot = path.join(home, '.cursor', 'commands');
  assert.equal(listFiles(cursorRoot).length, 7);
  const cursorFile = readText(path.join(cursorRoot, 'p-写作-润色.md'));
  assert.equal(cursorFile.split('\n')[0], '<!-- fa-prompts-sync: v1 | fa-target: cursor | fa-ref: 写作/润色 -->');
  assert.ok(cursorFile.includes('请用$1的语气润色下文'), 'cursor uses $1 positional');
  assert.ok(!cursorFile.startsWith('---'), 'cursor command carries no YAML frontmatter');

  // Gemini: TOML files under <prefix>/<ascii-category>/<ascii-slug>.toml with {{args}}.
  const geminiRoot = path.join(home, '.gemini', 'commands', 'p');
  const geminiFiles = listFiles(geminiRoot);
  assert.equal(geminiFiles.length, 7);
  for (const file of geminiFiles) {
    assert.match(file, /^[a-z0-9-]+\/[a-z0-9-]+\.toml$/, `gemini command path ${file} uses ASCII segments`);
  }
  const geminiTexts = geminiFiles.map((file) => readText(path.join(geminiRoot, file)));
  const geminiPolish = geminiTexts.find((text) => text.includes('润色下文'));
  assert.ok(geminiPolish, 'gemini output contains the 润色 prompt');
  assert.match(geminiPolish, /^# fa-prompts-sync: v1$/m);
  assert.match(geminiPolish, /^# fa-target: gemini$/m);
  assert.match(geminiPolish, /^# fa-ref: 写作\/润色$/m);
  assert.ok(geminiPolish.includes('{{args}}'), 'gemini uses {{args}}');
  assert.ok(!geminiPolish.includes('{{语气'), 'gemini has no raw typed placeholder');

  // OpenCode: user-level config dir when --project is absent.
  const opencodeRoot = path.join(home, '.config', 'opencode', 'commands', 'p');
  assert.equal(listFiles(opencodeRoot).length, 7, 'opencode uses ~/.config/opencode/commands/<prefix>/');
  const opencodePolish = readText(path.join(opencodeRoot, '写作', '润色.md'));
  assert.match(opencodePolish, /^# fa-prompts-sync: v1$/m);
  assert.match(opencodePolish, /^# fa-target: opencode$/m);
  assert.match(opencodePolish, /^# fa-ref: 写作\/润色$/m);
  assert.ok(opencodePolish.includes('请用$1的语气润色下文'), 'opencode uses $1 positional');

  // Agent Skills: only prompts tagged "skill" are exported, as <name>/SKILL.md.
  const skillRoot = path.join(home, '.agents', 'skills');
  const skillDirs = readdirSync(skillRoot).sort();
  assert.equal(skillDirs.length, 2, 'only the two skill-tagged prompts are exported');
  assert.ok(skillDirs.every((name) => /^p-[a-z0-9-]+$/.test(name)), `skill names use lowercase ascii, got ${skillDirs.join(', ')}`);
  const skillTexts = skillDirs.map((name) => readText(path.join(skillRoot, name, 'SKILL.md')));
  const skillsJoined = skillTexts.join('\n');
  assert.ok(skillsJoined.includes('审查当前差异'), 'review skill exported');
  assert.ok(skillsJoined.includes('排查问题'), 'debug skill exported');
  assert.ok(!skillsJoined.includes('润色下文'), 'untagged prompt is not exported as a skill');
  for (const text of skillTexts) {
    assert.match(text, /^# fa-prompts-sync: v1$/m);
    assert.match(text, /^# fa-target: skill$/m);
    assert.match(text, /^name: p-[a-z0-9-]+$/m);
  }

  // Open WebUI: one JSON file per prompt in the documented import shape.
  const owuiRoot = path.join(home, '.fa-prompts', 'openwebui');
  assert.equal(listFiles(owuiRoot).length, 7);
  const owui = JSON.parse(readText(path.join(owuiRoot, 'p-写作-润色.json')));
  assert.ok(Array.isArray(owui) && owui.length === 1, 'Open WebUI import file is a one-item array');
  assert.equal(owui[0].command, 'p-写作-润色');
  assert.equal(owui[0].name, '润色');
  assert.ok(owui[0].content.includes('自然克制'), 'inline default survives into Open WebUI content');
  assert.deepEqual(owui[0].faPromptsSync, { version: 'v1', target: 'openwebui', ref: '写作/润色' });

  // Every written path stays inside the isolated home.
  const topLevel = readdirSync(home).sort();
  for (const name of topLevel) {
    assert.ok(
      ['tmp', '.fa-prompts', '.claude', '.codex', '.cursor', '.gemini', '.config', '.agents'].includes(name),
      `unexpected top-level entry written in home: ${name}`,
    );
  }
});

// ---------------------------------------------------------------------------
// 8. sync: hand-edit protection
// ---------------------------------------------------------------------------

test('sync never overwrites hand-written or hand-edited command files', async (t) => {
  const { dir, home, work } = makeCase(t, 'sync-handedit');
  const repo = copyStarter(path.join(dir, 'repo'));
  writeConfig(home, { prefix: 'p' });
  const base = ['--home', home, '--root', repo];

  // (a) A pre-existing hand-written file at a managed path is preserved.
  const unmanagedPath = path.join(home, '.claude', 'commands', 'p', '写作', '润色.md');
  const handWritten = '---\ndescription: 我自己写的\n---\n这是我手写的提示词，绝不能被覆盖。\n';
  writeText(unmanagedPath, handWritten);
  const first = failed(run([...base, 'sync', 'claude', '--apply', '--json'], { cwd: work, home }), 'apply over unmanaged file', 1);
  const firstPayload = JSON.parse(first.stdout);
  assert.equal(firstPayload.ok, false);
  const firstResult = targetResult(firstPayload, 'claude');
  assert.ok(firstResult.counts.conflict >= 1, 'unmanaged file reported as conflict');
  assert.ok(firstResult.entries.some((e) => e.ref?.slug === '润色' && e.action === 'conflict'));
  assert.equal(readText(unmanagedPath), handWritten, 'hand-written file is byte-for-byte preserved');
  assert.ok(existsSync(path.join(home, '.claude', 'commands', 'p', '开发', 'review.md')), 'other prompts still sync');

  // (b) A managed file edited by hand after sync is preserved on re-sync.
  const home2 = path.join(dir, 'home2');
  mkdirSync(home2, { recursive: true });
  writeConfig(home2, { prefix: 'p' });
  const base2 = ['--home', home2, '--root', repo];
  ok(run([...base2, 'sync', 'claude', '--apply', '--json'], { cwd: work, home: home2 }), 'initial apply for edit test');
  const targetPath = path.join(home2, '.claude', 'commands', 'p', '写作', '润色.md');
  const handEdited = `${readText(targetPath)}\n我的手动修改：这段必须保留。\n`;
  writeText(targetPath, handEdited);

  // Change the source so a sync would otherwise rewrite the target.
  const sourcePath = path.join(repo, '写作', '润色.md');
  const source = readText(sourcePath);
  const editedSource = source.replace('删去重复的铺垫', '删去重复的铺垫（源已更新）');
  assert.notEqual(editedSource, source, 'source fixture changed');
  writeText(sourcePath, editedSource);

  const second = failed(run([...base2, 'sync', 'claude', '--apply', '--json'], { cwd: work, home: home2 }), 'apply over hand-edited managed file', 1);
  const secondPayload = JSON.parse(second.stdout);
  assert.equal(secondPayload.ok, false);
  const secondResult = targetResult(secondPayload, 'claude');
  assert.ok(secondResult.counts.conflict >= 1, 'hand-edited file reported as conflict');
  assert.equal(readText(targetPath), handEdited, 'hand-edited file is byte-for-byte preserved');
  assert.ok(!readText(targetPath).includes('源已更新'), 'new source text was not written over the edit');
  assert.equal(readText(sourcePath), editedSource, 'repo source file is never rewritten by sync');

  // (c) A forged manifest entry never authorises overwriting a file without the marker.
  const home3 = path.join(dir, 'home3');
  mkdirSync(home3, { recursive: true });
  writeConfig(home3, { prefix: 'p' });
  const base3 = ['--home', home3, '--root', repo];
  ok(run([...base3, 'sync', 'claude', '--apply', '--json'], { cwd: work, home: home3 }), 'apply for forged-marker test');
  const target3 = path.join(home3, '.claude', 'commands', 'p', '协作', 'handoff.md');
  const fake = '---\ndescription: 去掉标记的手写文件\n---\n没有 FA 管理标记。\n';
  writeText(target3, fake);
  failed(run([...base3, 'sync', 'claude', '--apply', '--json'], { cwd: work, home: home3 }), 'apply after marker stripped', 1);
  assert.equal(readText(target3), fake, 'file without FA marker is never overwritten even if manifest matches path');
});

// ---------------------------------------------------------------------------
// 9. sync: removed source, no auto-delete, and --clean rollback
// ---------------------------------------------------------------------------

test('sync keeps targets when a source is removed, and --clean removes only verified managed files', async (t) => {
  const { dir, home, work } = makeCase(t, 'sync-clean');
  const repo = copyStarter(path.join(dir, 'repo'));
  writeConfig(home, { prefix: 'p' });
  const base = ['--home', home, '--root', repo];

  ok(run([...base, 'sync', 'claude', '--apply', '--json'], { cwd: work, home }), 'apply before removal');
  const prefixRoot = path.join(home, '.claude', 'commands', 'p');
  assert.ok(existsSync(path.join(prefixRoot, '写作', '润色.md')));

  // Unmanaged user files inside and outside the managed namespace.
  const mine = path.join(prefixRoot, '写作', '我手写的.md');
  const other = path.join(home, '.claude', 'commands', 'other-cmd.md');
  writeText(mine, '我手写的命令，不属于 FA。\n');
  writeText(other, '另一个手写命令。\n');

  // Remove a source prompt from the repository.
  unlinkSync(path.join(repo, '写作', '润色.md'));

  // Without --clean the target is kept and reported, not deleted.
  const kept = failed(run([...base, 'sync', 'claude', '--apply', '--json'], { cwd: work, home }), 'apply after source removal without --clean', 1);
  const keptPayload = JSON.parse(kept.stdout);
  const keptResult = targetResult(keptPayload, 'claude');
  assert.ok(keptResult.counts.conflict >= 1, 'removed source is reported as conflict');
  assert.ok(existsSync(path.join(prefixRoot, '写作', '润色.md')), 'target is not deleted without --clean');
  assert.equal(keptResult.counts.remove, 0);

  // --clean preview reports the removal but writes nothing.
  const preview = jsonOf(run([...base, 'sync', 'claude', '--clean', '--json'], { cwd: work, home }), '--clean dry-run');
  assert.equal(preview.dryRun, true);
  assert.equal(preview.clean, true);
  const previewResult = targetResult(preview, 'claude');
  assert.ok(previewResult.counts.remove >= 1, '--clean preview reports remove');
  assert.ok(existsSync(path.join(prefixRoot, '写作', '润色.md')), '--clean preview does not delete');

  // --clean --apply removes only the verified managed target of the removed source.
  const cleaned = jsonOf(run([...base, 'sync', 'claude', '--clean', '--apply', '--json'], { cwd: work, home }), '--clean apply');
  assert.equal(cleaned.ok, true);
  const cleanedResult = targetResult(cleaned, 'claude');
  assert.ok(cleanedResult.counts.remove >= 1, '--clean apply removes the orphan target');
  assert.equal(cleanedResult.counts.conflict, 0);
  assert.ok(!existsSync(path.join(prefixRoot, '写作', '润色.md')), 'orphan managed target removed');
  assert.ok(existsSync(path.join(prefixRoot, '写作', 'outline.md')), 'sources still in repo remain synced');
  assert.equal(readText(mine), '我手写的命令，不属于 FA。\n', 'unmanaged file in managed namespace is untouched');
  assert.equal(readText(other), '另一个手写命令。\n', 'unmanaged file outside namespace is untouched');

  // Hand-edited target whose source was removed must survive --clean.
  const home2 = path.join(dir, 'home2');
  mkdirSync(home2, { recursive: true });
  writeConfig(home2, { prefix: 'p' });
  const base2 = ['--home', home2, '--root', repo];
  ok(run([...base2, 'sync', 'claude', '--apply', '--json'], { cwd: work, home: home2 }), 'apply for clean-edit test');
  const editedOrphan = path.join(home2, '.claude', 'commands', 'p', '写作', 'outline.md');
  const edited = `${readText(editedOrphan)}\n我改过这条，清理时不能删。\n`;
  writeText(editedOrphan, edited);
  unlinkSync(path.join(repo, '写作', 'outline.md'));
  const guarded = failed(run([...base2, 'sync', 'claude', '--clean', '--apply', '--json'], { cwd: work, home: home2 }), '--clean with hand-edited orphan', 1);
  const guardedPayload = JSON.parse(guarded.stdout);
  const guardedResult = targetResult(guardedPayload, 'claude');
  assert.ok(guardedResult.counts.conflict >= 1, 'hand-edited orphan is reported as conflict');
  assert.equal(readText(editedOrphan), edited, '--clean never deletes a hand-edited file');
});

// ---------------------------------------------------------------------------
// 9b. sync --clean --all-managed full rollback
// ---------------------------------------------------------------------------

test('sync --clean --all-managed rolls back every verified managed file of one target only', async (t) => {
  const { dir, home, work } = makeCase(t, 'sync-rollback');
  const repo = copyStarter(path.join(dir, 'repo'));
  writeConfig(home, { prefix: 'p' });
  const base = ['--home', home, '--root', repo];

  ok(run([...base, 'sync', 'claude', 'codex', '--apply', '--json'], { cwd: work, home }), 'apply claude + codex before rollback');
  const claudeRoot = path.join(home, '.claude', 'commands', 'p');
  const codexRoot = path.join(home, '.codex', 'prompts');
  assert.equal(listFiles(claudeRoot).length, 7);
  assert.equal(listFiles(codexRoot).length, 7);

  // One hand-edited managed file and one unmanaged file inside the namespace.
  const editedPath = path.join(claudeRoot, '写作', '润色.md');
  const editedContent = `${readText(editedPath)}\nROLLBACK-HAND-EDIT 必须保留\n`;
  writeText(editedPath, editedContent);
  const unmanagedPath = path.join(claudeRoot, '写作', 'mine.md');
  writeText(unmanagedPath, '我手写的命令，回滚不能删。\n');

  // Preview: 6 verified files would be removed, 1 hand-edited file is a conflict; nothing is deleted.
  const preview = run([...base, 'sync', 'claude', '--clean', '--all-managed', '--json'], { cwd: work, home });
  assert.equal(preview.status, 1, `rollback preview reports the hand-edited conflict\n${preview.stdout}\n${preview.stderr}`);
  const previewPayload = JSON.parse(preview.stdout);
  assert.equal(previewPayload.dryRun, true);
  assert.equal(previewPayload.clean, true);
  assert.equal(previewPayload.allManaged, true);
  const previewResult = targetResult(previewPayload, 'claude');
  assert.equal(previewResult.counts.remove, 6);
  assert.equal(previewResult.counts.conflict, 1);
  assert.ok(existsSync(editedPath) && existsSync(path.join(claudeRoot, '开发', 'review.md')), 'rollback preview deletes nothing');

  // Apply: rollback removes exactly the 6 verified Claude files.
  const rolled = run([...base, 'sync', 'claude', '--clean', '--all-managed', '--apply', '--json'], { cwd: work, home });
  assert.equal(rolled.status, 1, `rollback still reports the preserved file\n${rolled.stdout}\n${rolled.stderr}`);
  const rolledPayload = JSON.parse(rolled.stdout);
  assert.equal(rolledPayload.dryRun, false);
  assert.equal(rolledPayload.ok, false);
  const rolledResult = targetResult(rolledPayload, 'claude');
  assert.equal(rolledResult.counts.remove, 6);
  assert.equal(rolledResult.counts.conflict, 1);
  assert.deepEqual(listFiles(claudeRoot), ['写作/mine.md', '写作/润色.md'], 'only unmanaged and hand-edited files remain');
  assert.equal(readText(editedPath), editedContent, 'hand-edited managed file survives full rollback');
  assert.equal(readText(unmanagedPath), '我手写的命令，回滚不能删。\n', 'unmanaged file survives full rollback');
  assert.equal(listFiles(codexRoot).length, 7, 'other targets are untouched by a single-target rollback');

  // The manifest drops removed records but keeps the blocked one.
  const manifest = JSON.parse(readText(path.join(repo, '.fa-sync.json')));
  assert.deepEqual(Object.keys(manifest.targets.claude.files), ['写作/润色.md'], 'manifest keeps only the blocked record');
  assert.equal(Object.keys(manifest.targets.codex.files).length, 7, 'codex manifest records are untouched');

  // Usage errors for the rollback flag.
  failed(run([...base, 'sync', 'claude', '--all-managed', '--json'], { cwd: work, home }), '--all-managed without --clean', 2);
  failed(run([...base, 'sync', 'claude', '--clean', '--all-managed', '--watch', '--json'], { cwd: work, home }), '--all-managed with --watch', 2);
});

// ---------------------------------------------------------------------------
// 10. sync --project
// ---------------------------------------------------------------------------

test('sync --project writes project-scoped targets inside cwd and leaves home untouched', async (t) => {
  const { dir, home, work } = makeCase(t, 'sync-project');
  const repo = copyStarter(path.join(dir, 'repo'));
  writeConfig(home, { prefix: 'p' });
  const project = path.join(dir, 'my-project');
  mkdirSync(project, { recursive: true });
  mkdirSync(path.join(home, 'tmp'), { recursive: true }); // isolatedEnv's TMP dir
  const homeBefore = readdirSync(home).sort();

  const result = jsonOf(
    run(['--home', home, '--root', repo, 'sync', 'all', '--project', '--apply', '--json'], { cwd: project, home }),
    'sync --project apply',
  );
  assert.equal(result.ok, true, JSON.stringify(result.results?.map((r) => ({ target: r.target, error: r.error, counts: r.counts }))));
  assert.equal(result.project, true);
  assert.equal(result.prefix, 'p');
  assert.equal(result.results.length, 7, '--project covers all seven targets');

  const expectedCreate = { claude: 7, codex: 7, cursor: 7, gemini: 7, opencode: 7, skill: 2, openwebui: 7 };
  for (const [target, create] of Object.entries(expectedCreate)) {
    const res = targetResult(result, target);
    assert.equal(res.applied, true, `${target} applied`);
    assert.equal(res.error, undefined, `${target} has no error`);
    assert.equal(res.counts.conflict, 0, `${target} has no conflicts`);
    assert.equal(res.counts.create, create, `${target} creates ${create} files`);
    assertInside(res.destinationRoot, project, `${target} project destinationRoot`);
    assert.equal(res.entries.length, create, `${target} wrote one entry per file`);
    for (const entry of res.entries) {
      if (entry.action === 'conflict' || !entry.destinationPath) continue;
      assertInside(entry.destinationPath, project, `${target} entry path`);
      assert.ok(existsSync(entry.destinationPath), `${target} wrote ${entry.destinationPath}`);
    }
  }

  // Canonical project locations: every target stays inside the project root.
  assert.ok(existsSync(path.join(project, '.claude', 'commands', 'p', '写作', '润色.md')), 'project Claude command path');
  const projectClaude = readText(path.join(project, '.claude', 'commands', 'p', '写作', '润色.md'));
  assert.match(projectClaude, /^# fa-target: claude$/m);
  assert.match(projectClaude, /^# fa-ref: 写作\/润色$/m);
  assert.ok(existsSync(path.join(project, '.codex', 'prompts', 'p-写作-润色.md')), 'project Codex prompt path');
  assert.ok(existsSync(path.join(project, '.cursor', 'commands')), 'project .cursor/commands created');
  assert.ok(existsSync(path.join(project, '.gemini', 'commands', 'p')), 'project .gemini/commands/<prefix> created');
  assert.ok(existsSync(path.join(project, '.opencode', 'commands', 'p')), 'project .opencode/commands/<prefix> created');
  assert.ok(existsSync(path.join(project, '.agents', 'skills')), 'project .agents/skills created');
  assert.ok(existsSync(path.join(project, '.fa-prompts', 'openwebui')), 'project .fa-prompts/openwebui created');
  const geminiFiles = listFiles(path.join(project, '.gemini', 'commands', 'p'));
  assert.ok(geminiFiles.some((f) => f.endsWith('.toml')), `gemini writes .toml files, got ${geminiFiles.join(', ')}`);

  // Home received no command directories from a --project run.
  assert.deepEqual(readdirSync(home).sort(), homeBefore, '--project does not write into home');
  for (const absent of ['.claude', '.codex', '.cursor', '.gemini', '.opencode', '.agents', '.open-webui']) {
    assert.ok(!existsSync(path.join(home, absent)), `--project must not create home/${absent}`);
  }
});

// ---------------------------------------------------------------------------
// 11. sync --watch
// ---------------------------------------------------------------------------

test('sync --watch applies once, re-syncs after a source edit, and stops when terminated', async (t) => {
  const { dir, home, work } = makeCase(t, 'sync-watch');
  const repo = copyStarter(path.join(dir, 'repo'));
  writeConfig(home, { prefix: 'p' });
  const targetPath = path.join(home, '.claude', 'commands', 'p', '写作', '润色.md');

  const handle = spawnCli(['--home', home, '--root', repo, 'sync', 'claude', '--apply', '--watch', '--json'], { cwd: work, home });
  t.after(() => stopChild(handle));

  const jsonLineCount = () => handle.chunks.stdout.split('\n').filter((line) => line.trim().startsWith('{')).length;
  const waitObserved = (check, label) =>
    waitFor(() => (check() ? true : null), label, 6000).then(
      () => true,
      () => false,
    );

  await waitFor(() => existsSync(targetPath), 'initial watch sync target', 20000);
  await waitFor(() => jsonLineCount() >= 1, 'first watch JSON line', 10000);
  await sleep(600);

  const before = readText(targetPath);
  assert.ok(!before.includes('WATCH-SENTINEL'));

  // The watcher records its baseline revision right after the first run; under
  // load that can race with the first edit. Each retry writes a new value, so
  // a subsequent attempt is always a real repository change.
  const sourcePath = path.join(repo, '写作', '润色.md');
  const originalSource = readText(sourcePath);
  let resyncObserved = false;
  for (let attempt = 1; attempt <= 4 && !resyncObserved; attempt += 1) {
    writeText(sourcePath, originalSource.replace('先给可直接替换的正文', `先给可直接替换的正文。WATCH-SENTINEL-${attempt}`));
    resyncObserved = await waitObserved(
      () => readText(targetPath).includes('WATCH-SENTINEL'),
      `watch resync after source edit (attempt ${attempt})`,
    );
  }
  assert.ok(resyncObserved, 'watch resyncs after a source edit');
  await waitFor(() => jsonLineCount() >= 2, 'second watch JSON line', 10000);
  const updatedText = readText(targetPath);
  assert.match(updatedText, /WATCH-SENTINEL-\d/, 'updated target carries the edited source text');

  // Hand-edit the generated target, then change the source again: the watcher
  // must report a conflict and keep the hand edit.
  const handEdited = `${updatedText}\nWATCH-HAND-EDIT 手动修改\n`;
  writeText(targetPath, handEdited);
  const linesBeforeConflict = jsonLineCount();
  let conflictObserved = false;
  for (let attempt = 1; attempt <= 4 && !conflictObserved; attempt += 1) {
    writeText(sourcePath, originalSource.replace('先给可直接替换的正文', `先给可直接替换的正文。WATCH-SECOND-${attempt}`));
    conflictObserved = await waitObserved(
      () => jsonLineCount() > linesBeforeConflict,
      `watch conflict run (attempt ${attempt})`,
    );
  }
  assert.ok(conflictObserved, 'watch reports a run after the second source edit');
  assert.equal(readText(targetPath), handEdited, 'watch never overwrites a hand-edited target');
  assert.ok(!readText(targetPath).includes('WATCH-SECOND'));

  const { code } = await stopChild(handle);
  assert.ok(code === 0 || code === 1 || code === null, `watch process terminated (code=${code})`);

  const lines = handle.chunks.stdout.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('{'));
  assert.ok(lines.length >= 3, `watch emitted at least three NDJSON runs, got ${lines.length}\n${handle.chunks.stdout}`);
  const runs = lines.map((line) => JSON.parse(line));
  for (const item of runs) {
    assert.equal(item.dryRun, false);
    assert.equal(item.prefix, 'p');
    assert.equal(targetResult(item, 'claude').dryRun, false);
  }
  assert.equal(targetResult(runs[0], 'claude').counts.create, 7, 'first watch run creates all targets');
  assert.ok(runs.some((item) => targetResult(item, 'claude').counts.update >= 1), 'a later watch run updates the edited prompt');
  const conflictRun = runs.find((item) => targetResult(item, 'claude').counts.conflict >= 1);
  assert.ok(conflictRun, 'a watch run reports the hand-edited target as a conflict');
  assert.equal(conflictRun.ok, false);
});

// ---------------------------------------------------------------------------
// 12. sync link safety
// ---------------------------------------------------------------------------

test('sync refuses links: parent chain junction, target junction and linked manifest', async (t) => {
  const { dir, home, work } = makeCase(t, 'sync-links');
  const repo = copyStarter(path.join(dir, 'repo'));
  writeConfig(home, { prefix: 'p' });
  const base = ['--home', home, '--root', repo];

  // (a) <home>/.claude/commands is a junction to an outside directory.
  const outsideA = path.join(dir, 'outside-a');
  writeText(path.join(outsideA, 'sentinel.txt'), 'outside-a');
  const homeA = path.join(dir, 'home-a');
  mkdirSync(path.join(homeA, '.claude'), { recursive: true });
  makeJunction(outsideA, path.join(homeA, '.claude', 'commands'));
  const resA = failed(
    run(['--home', homeA, '--root', repo, 'sync', 'claude', '--apply', '--json'], { cwd: work, home: homeA }),
    'sync through linked commands dir',
    1,
  );
  assert.match(resA.output, /链接|link|symlink|UNSAFE|拒绝/i);
  assert.deepEqual(listFiles(outsideA), ['sentinel.txt'], 'nothing is written through the linked parent chain');
  assert.ok(!existsSync(path.join(repo, '.fa-sync.json')), 'blocked run does not write a manifest');

  // (b) The target file itself is replaced by a junction to an outside directory.
  const homeB = path.join(dir, 'home-b');
  mkdirSync(homeB, { recursive: true });
  writeConfig(homeB, { prefix: 'p' });
  const baseB = ['--home', homeB, '--root', repo];
  ok(run([...baseB, 'sync', 'claude', '--apply', '--json'], { cwd: work, home: homeB }), 'initial apply before target link');
  const targetB = path.join(homeB, '.claude', 'commands', 'p', '写作', '润色.md');
  const outsideB = path.join(dir, 'outside-b');
  writeText(path.join(outsideB, 'sentinel.txt'), 'outside-b');
  unlinkSync(targetB);
  makeJunction(outsideB, targetB);
  // Change the source so a naive sync would try to write through the link.
  const sourcePath = path.join(repo, '写作', '润色.md');
  const source = readText(sourcePath);
  writeText(sourcePath, source.replace('删去重复的铺垫', '删去重复的铺垫（改动）'));
  const resB = failed(run([...baseB, 'sync', 'claude', '--apply', '--json'], { cwd: work, home: homeB }), 'sync onto linked target', 1);
  assert.match(resB.output, /链接|link|symlink|UNSAFE|拒绝|冲突|conflict/i);
  assert.deepEqual(listFiles(outsideB), ['sentinel.txt'], 'linked target directory stays untouched');
  assert.ok(lstatSync(targetB).isSymbolicLink(), 'linked target is not silently deleted or replaced');

  // (c) A linked repository manifest is refused and never read or written.
  const repoC = copyStarter(path.join(dir, 'repo-c'));
  const homeC = path.join(dir, 'home-c');
  mkdirSync(homeC, { recursive: true });
  writeConfig(homeC, { prefix: 'p' });
  const outsideC = path.join(dir, 'outside-c');
  writeText(path.join(outsideC, 'keep.txt'), 'keep');
  makeJunction(outsideC, path.join(repoC, '.fa-sync.json'));
  const resC = failed(
    run(['--home', homeC, '--root', repoC, 'sync', 'claude', '--apply', '--json'], { cwd: work, home: homeC }),
    'sync with linked manifest',
    1,
  );
  assert.match(resC.output, /链接|link|symlink|UNSAFE|冲突|conflict/i);
  assert.deepEqual(listFiles(outsideC), ['keep.txt'], 'linked manifest target is untouched');
  assert.ok(!existsSync(path.join(homeC, '.claude', 'commands', 'p', '写作', '润色.md')), 'no targets written when manifest is a link');
});
