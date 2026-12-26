import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_BIN = path.join(ROOT, 'packages', 'cli', 'src', 'bin.mjs');
const CLI_PKG = JSON.parse(readFileSync(path.join(ROOT, 'packages', 'cli', 'package.json'), 'utf8'));
const STARTER_DIR = path.join(ROOT, 'examples', 'starter');
const TMP_BASE = path.join(ROOT, 'tmp', 'cli');

let DIR;

before(() => {
  mkdirSync(TMP_BASE, { recursive: true });
  DIR = mkdtempSync(path.join(TMP_BASE, 'cli-main-'));
});

after(() => {
  if (DIR !== undefined) rmSync(DIR, { recursive: true, force: true });
});

let seq = 0;
function workspace(name) {
  seq += 1;
  const base = path.join(DIR, `${name}-${seq}`);
  const home = path.join(base, 'home');
  const tmp = path.join(base, 'tmp');
  const proj = path.join(base, 'proj');
  for (const dir of [home, tmp, proj]) mkdirSync(dir, { recursive: true });
  return { base, home, tmp, proj };
}

function isolatedEnv(home, tmp, extra = {}) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    TMP: tmp,
    TEMP: tmp,
    PATH: '',
    FA_PROMPTS_ROOT: '',
    FA_PROMPTS_PREFIX: '',
  };
  for (const [key, value] of Object.entries(extra)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

/** Run the real CLI entry with isolated HOME/USERPROFILE/TMP/TEMP. */
function cli(args, { home, tmp, cwd = ROOT, env: extraEnv = {}, pathEnv } = {}) {
  const result = spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd,
    encoding: 'utf8',
    env: isolatedEnv(home, tmp, { ...extraEnv, ...(pathEnv === undefined ? {} : { PATH: pathEnv }) }),
  });
  return { status: result.status, stdout: result.stdout ?? '', stderr: result.stderr ?? '' };
}

function ok(result, label) {
  assert.equal(result.status, 0, `${label}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  return result;
}

function promptMarkdown({ title, category, slug, tags = [], description = '', pinned = false, variables = [], body }) {
  const lines = [
    '---',
    `title: ${JSON.stringify(title)}`,
    `slug: ${JSON.stringify(slug)}`,
    `category: ${JSON.stringify(category)}`,
    `tags: [${tags.map((tag) => JSON.stringify(tag)).join(', ')}]`,
    `description: ${JSON.stringify(description)}`,
    `pinned: ${pinned ? 'true' : 'false'}`,
  ];
  if (variables.length === 0) lines.push('variables: []');
  else {
    lines.push('variables:');
    for (const variable of variables) {
      lines.push(`  - name: ${JSON.stringify(variable.name)}`);
      if (variable.required !== undefined) lines.push(`    required: ${variable.required ? 'true' : 'false'}`);
      if (variable.defaultValue !== undefined) lines.push(`    defaultValue: ${JSON.stringify(variable.defaultValue)}`);
    }
  }
  lines.push('---', body);
  return `${lines.join('\n')}\n`;
}

function makeJunction(target, link) {
  mkdirSync(path.dirname(link), { recursive: true });
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

test('CLI package is 1.0.0, zero dependencies and supports Node >= 20', () => {
  assert.equal(CLI_PKG.version, '1.0.0');
  assert.match(CLI_PKG.engines.node, />=20/);
  assert.equal(CLI_PKG.dependencies, undefined);
  assert.equal(CLI_PKG.bin.fa, './src/bin.mjs');
  assert.equal(CLI_PKG.bin['fa-prompts'], './src/bin.mjs');
});

test('init writes starter prompts once, never overwrites, and skips existing names', () => {
  const { home, tmp } = workspace('init');
  const first = ok(cli(['init', '--json'], { home, tmp }), 'init first');
  const report = JSON.parse(first.stdout);
  assert.equal(report.root, path.join(home, '.fa-prompts', 'prompts'));
  const starterCount = readdirSync(STARTER_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
    .reduce((sum, entry) => sum + readdirSync(path.join(STARTER_DIR, entry.name)).filter((name) => name.endsWith('.md')).length, 0);
  assert.equal(report.created.length, starterCount);
  assert.equal(report.skipped.length, 0);
  assert.equal(report.validation.ok, true);
  assert.ok(report.created.some((item) => item.ref === '写作/润色'));
  assert.ok(report.created.some((item) => item.ref === '开发/review'));
  assert.deepEqual(report.agents, []);
  assert.ok(existsSync(path.join(report.root, '写作', '润色.md')));

  const target = path.join(report.root, '写作', '润色.md');
  const edited = `${readFileSync(target, 'utf8')}\n<!-- 手改标记 -->\n`;
  writeFileSync(target, edited, 'utf8');

  const second = ok(cli(['init', '--json'], { home, tmp }), 'init second');
  const report2 = JSON.parse(second.stdout);
  assert.equal(report2.created.length, 0);
  assert.equal(report2.skipped.length, starterCount);
  assert.equal(readFileSync(target, 'utf8'), edited, 'existing prompt must not be overwritten');

  const empty = workspace('init-empty');
  const res = ok(cli(['init', '--no-examples', '--json'], empty), 'init --no-examples');
  const report3 = JSON.parse(res.stdout);
  assert.equal(report3.validation.promptCount, 0);
  assert.equal(report3.created.length, 0);
});

test('init refuses a symlink/junction target and detects agents read-only', () => {
  const { base, home, tmp } = workspace('init-agents');
  const real = path.join(base, 'real');
  mkdirSync(real, { recursive: true });
  const link = path.join(base, 'link');
  makeJunction(real, link);
  const refused = cli(['init', link], { home, tmp });
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /UNSAFE_PATH/);
  assert.deepEqual(readdirSync(real), [], 'link target must stay untouched');

  const bin = path.join(base, 'bin');
  mkdirSync(bin, { recursive: true });
  if (process.platform === 'win32') {
    writeFileSync(path.join(bin, 'claude.cmd'), '@echo off\r\n', 'utf8');
    writeFileSync(path.join(bin, 'gemini.exe'), 'stub', 'utf8');
  } else {
    writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\n', 'utf8');
    writeFileSync(path.join(bin, 'gemini'), '#!/bin/sh\n', 'utf8');
  }
  mkdirSync(path.join(home, '.codex'), { recursive: true });
  mkdirSync(path.join(home, '.agents'), { recursive: true });
  const detected = ok(
    cli(['init', '--json', '--no-examples'], {
      home,
      tmp,
      env: { PATHEXT: '.CMD;.EXE;.BAT' },
      pathEnv: bin,
    }),
    'init detect',
  );
  const report = JSON.parse(detected.stdout);
  const ids = report.agents.map((agent) => agent.id);
  assert.ok(ids.includes('claude'), `expected claude in ${ids}`);
  assert.ok(ids.includes('gemini'), `expected gemini in ${ids}`);
  assert.ok(ids.includes('codex'), `expected codex in ${ids}`);
  assert.ok(ids.includes('skill'), `expected skill in ${ids}`);
  assert.ok(report.steps.some((step) => step.command === 'fa sync claude --apply'));
  assert.ok(report.steps.some((step) => step.command === 'fa mcp-config codex'));
});

test('config precedence: --root > FA_PROMPTS_ROOT > config.json > default; prefix likewise', () => {
  const { home, tmp, proj } = workspace('config');
  const cliHome = path.join(home, '.fa-prompts');
  const cfgRoot = path.join(home, 'cfg-root');
  mkdirSync(path.join(cfgRoot, '写作'), { recursive: true });
  mkdirSync(cliHome, { recursive: true });
  writeFileSync(
    path.join(cliHome, 'config.json'),
    JSON.stringify({ root: cfgRoot, prefix: 'my', extra: 'kept' }),
    'utf8',
  );

  const fromConfig = JSON.parse(ok(cli(['config', '--json'], { home, tmp, cwd: proj }), 'config').stdout);
  assert.equal(fromConfig.root, cfgRoot);
  assert.equal(fromConfig.rootSource, 'config');
  assert.equal(fromConfig.prefix, 'my');
  assert.equal(fromConfig.prefixSource, 'config');

  const envRoot = path.join(home, 'env-root');
  const fromEnv = JSON.parse(
    ok(cli(['config', '--json'], { home, tmp, cwd: proj, env: { FA_PROMPTS_ROOT: envRoot, FA_PROMPTS_PREFIX: 'p' } }), 'env').stdout,
  );
  assert.equal(fromEnv.root, path.resolve(envRoot));
  assert.equal(fromEnv.rootSource, 'env');
  assert.equal(fromEnv.prefix, 'p');
  assert.equal(fromEnv.prefixSource, 'env');

  const flagRoot = path.join(home, 'flag-root');
  const fromFlag = JSON.parse(
    ok(
      cli(['config', '--json', '--root', flagRoot, '--prefix', 'zz'], {
        home,
        tmp,
        cwd: proj,
        env: { FA_PROMPTS_ROOT: envRoot, FA_PROMPTS_PREFIX: 'p' },
      }),
      'flag',
    ).stdout,
  );
  assert.equal(fromFlag.root, path.resolve(flagRoot));
  assert.equal(fromFlag.rootSource, 'flag');
  assert.equal(fromFlag.prefix, 'zz');
  assert.equal(fromFlag.prefixSource, 'flag');

  const noCfg = workspace('config-default');
  const defaults = JSON.parse(ok(cli(['config', '--json'], noCfg), 'defaults').stdout);
  assert.equal(defaults.root, path.join(noCfg.home, '.fa-prompts', 'prompts'));
  assert.equal(defaults.rootSource, 'default');
  assert.equal(defaults.prefix, 'fa');
  assert.equal(defaults.exists, false);

  // config set merges keys and preserves unknown keys
  const setPrefix = ok(cli(['config', 'set', 'prefix', 'pp'], { home, tmp, cwd: proj }), 'set prefix');
  assert.match(setPrefix.stdout, /pp/);
  const setRoot = ok(cli(['config', 'set', 'root', './rel-root'], { home, tmp, cwd: proj }), 'set root');
  assert.match(setRoot.stdout, new RegExp(path.join(proj, 'rel-root').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const written = JSON.parse(readFileSync(path.join(cliHome, 'config.json'), 'utf8'));
  assert.equal(written.root, path.join(proj, 'rel-root'));
  assert.equal(written.prefix, 'pp');
  assert.equal(written.extra, 'kept');

  const badPrefix = cli(['config', 'set', 'prefix', 'bad prefix'], { home, tmp, cwd: proj });
  assert.equal(badPrefix.status, 2);
  const badFlag = cli(['--prefix', 'bad/prefix', 'list'], { home, tmp, cwd: proj });
  assert.equal(badFlag.status, 2);

  // invalid prefix in config is reported and can be repaired through fa config set
  writeFileSync(path.join(cliHome, 'config.json'), JSON.stringify({ root: cfgRoot, prefix: 'bad prefix', extra: 'kept' }), 'utf8');
  const badConfigList = cli(['list'], { home, tmp, cwd: proj });
  assert.equal(badConfigList.status, 1);
  assert.match(badConfigList.stderr, /CONFIG_INVALID/);
  const repaired = cli(['config', 'set', 'prefix', 'ok1'], { home, tmp, cwd: proj });
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.equal(JSON.parse(readFileSync(path.join(cliHome, 'config.json'), 'utf8')).prefix, 'ok1');
  assert.equal(cli(['list'], { home, tmp, cwd: proj }).status, 0);

  // corrupt config blocks normal commands but doctor reports it
  writeFileSync(path.join(cliHome, 'config.json'), '{not json', 'utf8');
  const blocked = cli(['list'], { home, tmp, cwd: proj });
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /CONFIG_INVALID/);
  const doc = cli(['doctor', '--json'], { home, tmp, cwd: proj });
  assert.equal(doc.status, 1);
  const docReport = JSON.parse(doc.stdout);
  assert.equal(docReport.ok, false);
  assert.ok(docReport.checks.some((check) => check.id === 'config' && check.status === 'error'));
  // corrupt JSON cannot be repaired automatically and still blocks --root runs
  assert.equal(cli(['config', 'set', 'prefix', 'ok1'], { home, tmp, cwd: proj }).status, 1);
  assert.equal(cli(['--root', cfgRoot, 'validate'], { home, tmp, cwd: proj }).status, 1);
});

test('core search with pinyin initials, prefix stripping and tag weighting', () => {
  const { home, tmp } = workspace('search');
  ok(cli(['init'], { home, tmp }), 'init');
  const byInitials = ok(cli(['search', 'rs'], { home, tmp }), 'search rs');
  const firstLine = byInitials.stdout.split('\n')[0];
  assert.match(firstLine, /写作\/润色/);

  const byCommand = ok(cli(['search', '/fa:rs', '--json'], { home, tmp }), 'search /fa:rs');
  const parsed = JSON.parse(byCommand.stdout);
  assert.equal(parsed.prefix, 'fa');
  assert.equal(parsed.items[0].ref.category, '写作');
  assert.equal(parsed.items[0].ref.slug, '润色');
  assert.ok(parsed.total >= 1);

  const custom = ok(cli(['--prefix', 'p', 'search', '/p:rs', '--json'], { home, tmp }), 'search custom prefix');
  const customParsed = JSON.parse(custom.stdout);
  assert.equal(customParsed.items[0].ref.slug, '润色');

  const filtered = JSON.parse(ok(cli(['search', 'rs', '--category', '写作', '--tag', '常用', '--json'], { home, tmp }), 'filtered').stdout);
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0].ref.slug, '润色');

  const none = JSON.parse(ok(cli(['search', 'zzzz-nope', '--json'], { home, tmp }), 'none').stdout);
  assert.equal(none.total, 0);
});

test('show, render defaults/DATE, new, copy and validate', () => {
  const { home, tmp } = workspace('prompts');
  ok(cli(['init'], { home, tmp }), 'init');

  const show = ok(cli(['show', '写作/润色'], { home, tmp }), 'show');
  assert.match(show.stdout, /语气（可选，默认: 自然克制）/);
  const showJson = JSON.parse(ok(cli(['show', '写作/润色', '--json'], { home, tmp }), 'show json').stdout);
  assert.equal(showJson.ref.slug, '润色');

  const defaultRender = ok(cli(['render', '写作/润色'], { home, tmp }), 'render default');
  assert.match(defaultRender.stdout, /请用自然克制的语气润色下文。/);
  const override = ok(cli(['render', '写作/润色', '--var', '语气=轻松'], { home, tmp }), 'render override');
  assert.match(override.stdout, /请用轻松的语气润色下文。/);

  const today = new Date().toISOString().slice(0, 10);
  const handoff = ok(cli(['render', '协作/handoff'], { home, tmp }), 'render DATE');
  assert.match(handoff.stdout, new RegExp(`截至 ${today} 的交接说明`));
  const fixedDate = ok(cli(['render', '协作/handoff', '--var', 'DATE=2020-01-02'], { home, tmp }), 'render DATE override');
  assert.match(fixedDate.stdout, /截至 2020-01-02 的交接说明/);
  const dateJson = JSON.parse(ok(cli(['render', '协作/handoff', '--var', 'DATE=2021-03-04', '--json'], { home, tmp }), 'render json').stdout);
  assert.match(dateJson.text, /2021-03-04/);

  // required variable missing / blank
  const created = ok(
    cli(['new', '开发/demo', '--title', '演示', '--tags', '写作, demo', '--body', '请处理 {{对象}}，语气{{语气:稳重}}。{{DATE}}', '--json'], { home, tmp }),
    'new',
  );
  const createdJson = JSON.parse(created.stdout);
  assert.equal(createdJson.relativePath, '开发/demo.md');
  const duplicated = cli(['new', '开发/demo'], { home, tmp });
  assert.equal(duplicated.status, 1);
  assert.match(duplicated.stderr, /CONFLICT/);
  const missing = cli(['render', '开发/demo'], { home, tmp });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /VALIDATION_FAILED/);
  const blank = cli(['render', '开发/demo', '--var', '对象=   '], { home, tmp });
  assert.equal(blank.status, 1);
  const filled = JSON.parse(ok(cli(['render', '开发/demo', '--var', '对象=这段文字', '--vars-json', '{"DATE":"2022-02-02"}', '--json'], { home, tmp }), 'render filled').stdout);
  assert.equal(filled.text, '请处理 这段文字，语气稳重。2022-02-02');

  // copy with PATH empty: clipboard tools unavailable → rendered text on stdout, exit 0
  const copiedFallback = ok(cli(['copy', '开发/demo', '--var', '对象=这段文字'], { home, tmp }), 'copy fallback');
  assert.equal(copiedFallback.stdout, '请处理 这段文字，语气稳重。' + today + '\n');
  assert.match(copiedFallback.stderr, /剪贴板不可用/);

  const validated = ok(cli(['validate', '--json'], { home, tmp }), 'validate');
  assert.equal(JSON.parse(validated.stdout).ok, true);
});

test('add / update / remove keep revision protection and export/import still round-trip', () => {
  const { base, home, tmp } = workspace('crud');
  const repo = path.join(base, 'repo');
  mkdirSync(repo, { recursive: true });

  const input = path.join(base, 'review.md');
  writeFileSync(
    input,
    promptMarkdown({
      title: '评审',
      category: '开发',
      slug: 'review2',
      tags: ['review'],
      description: '检查改动',
      variables: [{ name: '重点', required: false, defaultValue: '正确性' }],
      body: '请重点检查 {{重点}}。\n',
    }),
    'utf8',
  );
  ok(cli(['--root', repo, 'add', input, '--json'], { home, tmp }), 'add');
  const dup = cli(['--root', repo, 'add', input], { home, tmp });
  assert.equal(dup.status, 1);
  assert.match(dup.stderr, /CONFLICT/);

  const record = JSON.parse(ok(cli(['--root', repo, 'show', '开发/review2', '--json'], { home, tmp }), 'show').stdout);
  assert.match(record.revision, /^sha256:/);

  const updatedText = promptMarkdown({
    title: '评审 v2',
    category: '开发',
    slug: 'review2',
    tags: ['review'],
    description: '检查改动',
    body: '请重点检查 {{重点:正确性}} 与回归。\n',
  });
  writeFileSync(input, updatedText, 'utf8');
  const stale = cli(['--root', repo, 'update', input, '--expected-revision', 'sha256:deadbeef'], { home, tmp });
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /CONFLICT/);
  ok(cli(['--root', repo, 'update', input], { home, tmp }), 'update');
  const afterUpdate = JSON.parse(ok(cli(['--root', repo, 'show', '开发/review2', '--json'], { home, tmp }), 'show2').stdout);
  assert.notEqual(afterUpdate.revision, record.revision);

  const exported = ok(cli(['--root', repo, 'export'], { home, tmp }), 'export');
  const bundle = JSON.parse(exported.stdout);
  assert.equal(bundle.format, 'fa-prompts-export');
  assert.equal(bundle.prompts.length, 1);
  const bundlePath = path.join(base, 'bundle.json');
  writeFileSync(bundlePath, exported.stdout, 'utf8');

  const repo2 = path.join(base, 'repo2');
  mkdirSync(repo2, { recursive: true });
  const preview = JSON.parse(ok(cli(['--root', repo2, 'import', bundlePath, '--json'], { home, tmp }), 'preview').stdout);
  assert.equal(preview.applied, false);
  assert.equal(preview.preview.additions.length, 1);
  assert.equal(existsSync(path.join(repo2, '开发', 'review2.md')), false, 'preview must not write');
  const applied = JSON.parse(ok(cli(['--root', repo2, 'import', bundlePath, '--apply', '--json'], { home, tmp }), 'apply').stdout);
  assert.equal(applied.applied, true);
  assert.equal(applied.result.imported.length, 1);
  const again = JSON.parse(ok(cli(['--root', repo2, 'import', bundlePath, '--apply', '--json'], { home, tmp }), 'skip').stdout);
  assert.equal(again.result.skipped.length, 1);

  const removed = ok(cli(['--root', repo2, 'remove', '开发/review2', '--json'], { home, tmp }), 'remove');
  assert.equal(JSON.parse(removed.stdout).removed.slug, 'review2');
  assert.equal(existsSync(path.join(repo2, '开发', 'review2.md')), false);
  const missing = cli(['--root', repo2, 'show', '开发/review2'], { home, tmp });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /NOT_FOUND/);
});

test('doctor reports repository findings and stays read-only', () => {
  const { home, tmp } = workspace('doctor');
  const missing = cli(['doctor', '--json'], { home, tmp });
  assert.equal(missing.status, 1);
  const missingReport = JSON.parse(missing.stdout);
  assert.equal(missingReport.ok, false);
  assert.equal(missingReport.checks.find((check) => check.id === 'repository').status, 'error');

  ok(cli(['init'], { home, tmp }), 'init');
  // break one prompt's YAML
  const broken = path.join(home, '.fa-prompts', 'prompts', '开发', 'debug.md');
  writeFileSync(broken, '---\ntitle: bad\ncategory: 开发\nslug: nope\n---\n正文\n', 'utf8');
  const bad = cli(['doctor', '--json'], { home, tmp });
  assert.equal(bad.status, 1);
  const badReport = JSON.parse(bad.stdout);
  assert.equal(badReport.checks.find((check) => check.id === 'repository').status, 'error');
  assert.equal(badReport.repository.promptCount, 6);
  assert.ok(badReport.repository.issues.length > 0);
  // still read-only
  assert.equal(readFileSync(broken, 'utf8').startsWith('---\ntitle: bad'), true);
});

test('unknown commands and options use exit code 2', () => {
  const { home, tmp } = workspace('usage');
  assert.equal(cli(['nope'], { home, tmp }).status, 2);
  assert.equal(cli(['list', '--bogus'], { home, tmp }).status, 2);
  assert.equal(cli(['--root'], { home, tmp }).status, 2);
  const version = ok(cli(['--version'], { home, tmp }), 'version');
  assert.equal(version.stdout.trim(), '1.0.0');
  const help = ok(cli(['--help'], { home, tmp }), 'help');
  assert.match(help.stdout, /fa init/);
  assert.match(help.stdout, /--prefix/);
  const cmdHelp = ok(cli(['help', 'sync'], { home, tmp }), 'help sync');
  assert.match(cmdHelp.stdout, /openwebui/);
});
