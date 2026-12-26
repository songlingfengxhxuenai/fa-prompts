// Unit + integration tests for packages/core/src/sync.mjs (seven sync targets).
//
// Every temporary file lives inside <project>/tmp/sync in a per-run directory
// that is removed afterwards. HOME / USERPROFILE / TMP / TEMP are pointed at
// isolated directories for the whole file, and every call also receives
// explicit home/projectRoot/destinationRoot paths. Links are only ever created
// inside the per-run directory and always point at a directory inside it.
//
// Run: node --test tests/sync.test.mjs

import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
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
import {
  DEFAULT_SYNC_PREFIX,
  FA_MARKER_VERSION,
  MANAGED_SYNC_TARGETS,
  SKILL_TAG,
  SYNC_STATUS_FILENAME,
  SYNC_TARGETS,
  SyncError,
  convertPrompt,
  createSyncAdapter,
  defaultDestinationRoot,
  extractPlaceholders,
  hasFaMarker,
  isSkillPrompt,
  readSyncStatus,
  runSync,
  sha256Digest,
  targetInvocation,
  targetRelativePath,
} from '../packages/core/src/sync.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_BASE = path.join(ROOT, 'tmp', 'sync');

let DIR;
let seq = 0;
const savedEnv = {};

function safeRemove(target) {
  // lstat first: existsSync() follows links, so a dangling junction would look absent.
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
      try {
        rmdirSync(target);
      } catch {
        // ignore: best-effort cleanup of a link
      }
    }
    return;
  }
  if (stat.isDirectory()) {
    for (const name of readdirSync(target)) safeRemove(path.join(target, name));
    rmdirSync(target);
    return;
  }
  try {
    unlinkSync(target);
  } catch {
    // ignore: best-effort cleanup
  }
}

before(() => {
  mkdirSync(TMP_BASE, { recursive: true });
  DIR = mkdtempSync(path.join(TMP_BASE, 'sync-test-'));
  for (const key of ['HOME', 'USERPROFILE', 'TMP', 'TEMP', 'TMPDIR', 'XDG_CONFIG_HOME']) savedEnv[key] = process.env[key];
  const envHome = path.join(DIR, 'env-home');
  const envTmp = path.join(DIR, 'env-tmp');
  mkdirSync(envHome, { recursive: true });
  mkdirSync(envTmp, { recursive: true });
  process.env.HOME = envHome;
  process.env.USERPROFILE = envHome;
  process.env.TMP = envTmp;
  process.env.TEMP = envTmp;
  process.env.TMPDIR = envTmp;
  process.env.XDG_CONFIG_HOME = path.join(envHome, '.config');
});

after(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (DIR !== undefined) safeRemove(DIR);
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function workspace(name) {
  seq += 1;
  const base = path.join(DIR, `${name}-${seq}`);
  const home = path.join(base, 'home');
  const project = path.join(base, 'project');
  const repo = path.join(base, 'repo');
  for (const dir of [home, project, repo]) mkdirSync(dir, { recursive: true });
  return { base, home, project, repo };
}

function writeText(file, content) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content, 'utf8');
}

function readText(file) {
  return readFileSync(file, 'utf8');
}

function listFiles(dir, base = dir) {
  if (!existsSync(dir)) return [];
  if (lstatSync(dir).isFile()) return [dir];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full, base));
    else out.push(path.relative(base, full).split(path.sep).join('/'));
  }
  return out.sort();
}

function makeDirLink(target, linkPath) {
  mkdirSync(path.dirname(linkPath), { recursive: true });
  symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
  const stat = lstatSync(linkPath);
  assert.ok(stat.isSymbolicLink(), `expected a link at ${linkPath}`);
  assert.ok(readlinkSync(linkPath).length > 0);
}

function promptFile(prompt) {
  const lines = [
    '---',
    `title: ${JSON.stringify(prompt.title)}`,
    `slug: ${JSON.stringify(prompt.slug)}`,
    `category: ${JSON.stringify(prompt.category)}`,
    `tags: [${(prompt.tags ?? []).map((tag) => JSON.stringify(tag)).join(', ')}]`,
    `description: ${JSON.stringify(prompt.description ?? '')}`,
    `pinned: ${prompt.pinned === true ? 'true' : 'false'}`,
    'variables: []',
    '---',
  ];
  return `${lines.join('\n')}\n${prompt.body}`;
}

function addPrompt(repo, prompt) {
  const file = path.join(repo, prompt.category, `${prompt.slug}.md`);
  writeText(file, promptFile(prompt));
  return file;
}

function makeRecord(overrides = {}) {
  const category = overrides.category ?? '写作';
  const slug = overrides.slug ?? 'shorten';
  return {
    ref: { category, slug },
    frontmatter: {
      title: overrides.title ?? slug,
      slug,
      category,
      tags: overrides.tags ?? [],
      description: overrides.description ?? '',
      pinned: false,
      variables: overrides.variables ?? [],
    },
    body: overrides.body ?? '',
    relativePath: `${category}/${slug}.md`,
    revision: 'sha256:test',
  };
}

const FIXTURE_PROMPTS = [
  {
    category: '写作',
    slug: '润色',
    title: '润色',
    tags: ['写作', 'editing', '常用'],
    description: '保留事实和作者口吻，删去重复。',
    body: '请用{{语气:自然克制}}的语气润色下文。保留人称与数字。\n\n原文：',
  },
  {
    category: '协作',
    slug: 'handoff',
    title: '工作交接',
    tags: ['handoff', '总结'],
    description: '从工作记录提取下一步和验证依据。',
    body: '根据以下记录写一份截至 {{DATE}} 的交接说明。\n',
  },
  {
    category: '开发',
    slug: 'debug',
    title: '根因排错',
    tags: ['debug', 'skill', '排障'],
    description: '用可证伪的假设缩小故障范围。',
    body: '围绕 {{现象}} 排查问题。重点看{{重点:复现步骤}}。\n',
  },
  {
    category: '开发',
    slug: 'plain',
    title: '代码评审',
    tags: ['review', '代码'],
    description: '按可复现的失败场景检查改动。',
    body: '审查当前差异，重点看{{重点:边界条件}}。\n',
  },
];

const EXPECTED_CREATES = { claude: 4, codex: 4, cursor: 4, gemini: 4, opencode: 4, skill: 1, openwebui: 4 };

function makeFixture(name) {
  const ws = workspace(name);
  for (const prompt of FIXTURE_PROMPTS) addPrompt(ws.repo, prompt);
  return ws;
}

// ---------------------------------------------------------------------------
// 1. Targets, destinations, relative paths, invocations
// ---------------------------------------------------------------------------

test('seven targets: defaultDestinationRoot / targetRelativePath / targetInvocation', () => {
  assert.deepEqual([...SYNC_TARGETS], ['claude', 'codex', 'cursor', 'gemini', 'opencode', 'skill', 'openwebui']);
  assert.deepEqual([...MANAGED_SYNC_TARGETS], [...SYNC_TARGETS]);
  assert.equal(DEFAULT_SYNC_PREFIX, 'fa');
  assert.equal(SKILL_TAG, 'skill');
  assert.equal(FA_MARKER_VERSION, 'v1');

  const home = path.join(DIR, 'dest-home');
  const project = path.join(DIR, 'dest-project');
  const expectHome = {
    claude: path.join(home, '.claude', 'commands', 'fa'),
    codex: path.join(home, '.codex', 'prompts'),
    cursor: path.join(home, '.cursor', 'commands'),
    gemini: path.join(home, '.gemini', 'commands', 'fa'),
    opencode: path.join(home, '.config', 'opencode', 'commands', 'fa'),
    skill: path.join(home, '.agents', 'skills'),
    openwebui: path.join(home, '.fa-prompts', 'openwebui'),
  };
  const expectProject = {
    claude: path.join(project, '.claude', 'commands', 'fa'),
    codex: path.join(project, '.codex', 'prompts'),
    cursor: path.join(project, '.cursor', 'commands'),
    gemini: path.join(project, '.gemini', 'commands', 'fa'),
    opencode: path.join(project, '.opencode', 'commands', 'fa'),
    skill: path.join(project, '.agents', 'skills'),
    openwebui: path.join(project, '.fa-prompts', 'openwebui'),
  };
  for (const target of SYNC_TARGETS) {
    assert.equal(defaultDestinationRoot(target, { home }), expectHome[target], `${target} home`);
    assert.equal(defaultDestinationRoot(target, { home, projectRoot: project }), expectProject[target], `${target} project wins`);
    assert.equal(defaultDestinationRoot(target, { projectRoot: project }), expectProject[target], `${target} project only`);
    const prefixed = defaultDestinationRoot(target, { home, prefix: 'p' });
    assert.ok(prefixed.length > 0, `${target} prefixed root`);
  }
  assert.equal(defaultDestinationRoot('claude', { home, prefix: 'p' }), path.join(home, '.claude', 'commands', 'p'));
  assert.equal(defaultDestinationRoot('gemini', { home, prefix: 'p' }), path.join(home, '.gemini', 'commands', 'p'));
  assert.equal(defaultDestinationRoot('opencode', { projectRoot: project, prefix: 'p' }), path.join(project, '.opencode', 'commands', 'p'));
  assert.equal(defaultDestinationRoot('opencode', { home, prefix: 'p' }), path.join(home, '.config', 'opencode', 'commands', 'p'));
  assert.equal(defaultDestinationRoot('codex', { home, prefix: 'p' }), path.join(home, '.codex', 'prompts'));

  assert.throws(() => defaultDestinationRoot('nope', { home }), (error) => error instanceof SyncError && error.code === 'UNSUPPORTED_TARGET');
  assert.throws(() => defaultDestinationRoot('claude', {}), (error) => error instanceof SyncError && error.code === 'INVALID_INPUT');
  assert.throws(() => defaultDestinationRoot('claude', { home: '  ' }), (error) => error instanceof SyncError && error.code === 'INVALID_INPUT');
  for (const bad of ['', 'a b', '-fa', '.fa', 'a/b', 'a:b', 'x'.repeat(33), 5]) {
    assert.throws(() => defaultDestinationRoot('claude', { home, prefix: bad }), (error) => error instanceof SyncError && error.code === 'INVALID_INPUT', `prefix ${JSON.stringify(bad)}`);
  }

  const ref = { category: '写作', slug: '润色' };
  assert.equal(targetRelativePath('claude', ref), '写作/润色.md');
  assert.equal(targetRelativePath('codex', ref), 'fa-写作-润色.md');
  assert.equal(targetRelativePath('cursor', ref), 'fa-写作-润色.md');
  assert.equal(targetRelativePath('gemini', ref), 'xz/rs.toml');
  assert.equal(targetRelativePath('opencode', ref), '写作/润色.md');
  assert.equal(targetRelativePath('openwebui', ref), 'fa-写作-润色.json');
  assert.equal(targetRelativePath('skill', { category: '开发', slug: 'debug' }), 'fa-kf-debug/SKILL.md');
  // Every target accepts a custom prefix; relative paths that carry the
  // namespace (or an ASCII command name) change with it.
  assert.equal(targetRelativePath('claude', ref, { prefix: 'p' }), '写作/润色.md');
  assert.equal(targetRelativePath('codex', ref, { prefix: 'p' }), 'p-写作-润色.md');
  assert.equal(targetRelativePath('cursor', ref, { prefix: 'p' }), 'p-写作-润色.md');
  assert.equal(targetRelativePath('gemini', ref, { prefix: 'p' }), 'xz/rs.toml');
  assert.equal(targetRelativePath('opencode', ref, { prefix: 'p' }), '写作/润色.md');
  assert.equal(targetRelativePath('openwebui', ref, { prefix: 'p' }), 'p-写作-润色.json');
  assert.equal(targetRelativePath('skill', { category: '开发', slug: 'debug' }, { prefix: 'p' }), 'p-kf-debug/SKILL.md');
  assert.throws(() => targetRelativePath('nope', ref), (error) => error instanceof SyncError && error.code === 'UNSUPPORTED_TARGET');
  assert.throws(() => targetRelativePath('claude', { category: '../x', slug: 'a' }), (error) => error instanceof SyncError && error.code === 'INVALID_INPUT');

  assert.equal(targetInvocation('claude', ref), '/fa:写作:润色');
  assert.equal(targetInvocation('codex', ref), '/prompts:fa-写作-润色');
  assert.equal(targetInvocation('cursor', ref), '/fa-写作-润色');
  assert.equal(targetInvocation('gemini', ref), '/fa:xz:rs');
  assert.equal(targetInvocation('opencode', ref), '/fa/写作/润色');
  assert.equal(targetInvocation('openwebui', ref), '/fa-写作-润色');
  assert.equal(targetInvocation('skill', { category: '开发', slug: 'debug' }), '/fa-kf-debug');
  assert.equal(targetInvocation('gemini', ref, { prefix: 'p' }), '/p:xz:rs');
  assert.equal(targetInvocation('claude', ref, { prefix: 'p' }), '/p:写作:润色');
  assert.equal(targetInvocation('opencode', ref, { prefix: 'p' }), '/p/写作/润色');
  assert.equal(targetInvocation('codex', ref, { prefix: 'p' }), '/prompts:p-写作-润色');
  assert.equal(targetInvocation('openwebui', ref, { prefix: 'p' }), '/p-写作-润色');
  assert.equal(targetInvocation('skill', { category: '开发', slug: 'debug' }, { prefix: 'p' }), '/p-kf-debug');
});

test('extractPlaceholders understands inline defaults and keeps first-appearance order', () => {
  assert.deepEqual(extractPlaceholders('请用{{语气:自然克制}}的语气，再检查 {{ 语气 }} 与 {{主题}}，重复 {{主题}}。'), ['语气', '主题']);
  assert.deepEqual(extractPlaceholders('a {{}} b {{ :x}} c'), []);
  assert.deepEqual(extractPlaceholders('截至 {{DATE}}，{{用户}}'), ['DATE', '用户']);
  assert.deepEqual(extractPlaceholders('a:b {{x:y:z}}'), ['x']);
});

// ---------------------------------------------------------------------------
// 2. Claude / Codex keep their original format
// ---------------------------------------------------------------------------

test('claude conversion: markers, $ARGUMENTS[N], inline defaults, escaping, refusals', () => {
  const record = makeRecord({
    category: '写作',
    slug: 'shorten',
    tags: ['改写'],
    description: '压缩篇幅',
    variables: [{ name: '主题' }, { name: '风格' }],
    body: '请把 {{主题}} 改成 {{风格}}，再检查 {{主题}}。\n价格 $5，字面 $ARGUMENTS，邮箱 a@b.com，引用 @secret.txt。',
  });
  const result = convertPrompt(record, 'claude');
  assert.match(result.content, /^---\n# fa-prompts-sync: v1\n# fa-target: claude\n# fa-ref: 写作\/shorten\n/);
  assert.match(result.content, /^description: "压缩篇幅"$/m);
  assert.match(result.content, /^argument-hint: "\[主题\] \[风格\]"$/m);
  assert.match(result.content, /请把 \$ARGUMENTS\[0\] 改成 \$ARGUMENTS\[1\]，再检查 \$ARGUMENTS\[0\]。/);
  assert.match(result.content, /价格 \\\$5，字面 \\\$ARGUMENTS，邮箱 a@b\.com，引用 \\@secret\.txt。/);
  assert.equal(result.variables.join(','), '主题,风格');
  assert.equal(result.invocation, '/fa:写作:shorten');
  assert.equal(result.digest, sha256Digest(result.content));
  assert.equal(hasFaMarker(result.content, 'claude', record.ref), true);
  assert.equal(hasFaMarker(result.content, 'claude', { category: '写作', slug: 'other' }), false);
  assert.equal(hasFaMarker(result.content, 'codex', record.ref), false);
  assert.equal(hasFaMarker(`前缀文字\n${result.content}`, 'claude', record.ref), false, 'marker must be the leading frontmatter block');
  assert.equal(hasFaMarker('---\ndescription: x\n---\n# fa-prompts-sync: v1\n', 'claude', record.ref), false);

  // Inline default: name only in hint, positional argument in body.
  const inline = convertPrompt(makeRecord({ body: '请用{{语气:自然克制}}的语气润色下文。' }), 'claude');
  assert.match(inline.content, /^argument-hint: "\[语气\]"$/m);
  assert.ok(inline.content.includes('请用$ARGUMENTS[0]的语气润色下文。'));
  assert.ok(!inline.content.includes('{{'));

  // Claude shell syntax is refused.
  for (const body of ['请执行：\n!`echo pwned`\n', '!echo hi\n正文', '  ! legacy\n']) {
    assert.throws(() => convertPrompt(makeRecord({ body }), 'claude'), (error) => error instanceof SyncError && error.code === 'INVALID_INPUT' && /shell/.test(error.message));
  }
  // More than nine distinct variables cannot map to positional arguments.
  const many = Array.from({ length: 10 }, (_, i) => `{{v${i}}}`).join(' ');
  assert.throws(() => convertPrompt(makeRecord({ body: many }), 'claude'), (error) => error instanceof SyncError && /超过/.test(error.message));
  assert.throws(() => convertPrompt(makeRecord({ body: many }), 'codex'), (error) => error instanceof SyncError && /超过/.test(error.message));
});

test('codex conversion: markers, $1..$9, $$ literal escaping, prefix in file name', () => {
  const record = makeRecord({
    category: '写作',
    slug: 'shorten',
    description: '压缩篇幅',
    body: '新版 {{主题}}：价格 $5，字面 $ARGUMENTS，邮箱 a@b.com，引用 @secret.txt。',
  });
  const result = convertPrompt(record, 'codex', { prefix: 'p' });
  assert.match(result.content, /^---\n# fa-prompts-sync: v1\n# fa-target: codex\n# fa-ref: 写作\/shorten\n/);
  assert.match(result.content, /^argument-hint: "\[主题\]"$/m);
  assert.ok(result.content.includes('新版 $1：价格 $$5，字面 $$ARGUMENTS，邮箱 a@b.com，引用 @secret.txt。'));
  assert.equal(result.invocation, '/prompts:p-写作-shorten');
  assert.equal(hasFaMarker(result.content, 'codex', record.ref), true);
  assert.equal(hasFaMarker(result.content, 'claude', record.ref), false);
  // Codex does not execute shell syntax; those bytes are kept (with $ escaped).
  const bang = convertPrompt(makeRecord({ body: '请执行：\n!`echo pwned`\n!echo hi\n' }), 'codex');
  assert.ok(bang.content.includes('!`echo pwned`'));
});

// ---------------------------------------------------------------------------
// 3. Cursor
// ---------------------------------------------------------------------------

test('cursor conversion: plain Markdown with HTML marker, $1.., literal $ params refused', () => {
  const record = makeRecord({ category: '写作', slug: '润色', description: '保留事实与口吻', body: '请用{{语气:自然克制}}的语气润色 {{对象}}。' });
  const result = convertPrompt(record, 'cursor');
  assert.equal(result.content.split('\n')[0], '<!-- fa-prompts-sync: v1 | fa-target: cursor | fa-ref: 写作/润色 -->');
  assert.ok(!result.content.startsWith('---'), 'Cursor sends command files raw: no YAML frontmatter');
  assert.ok(result.content.includes('请用$1的语气润色 $2。'));
  assert.ok(!result.content.includes('{{'));
  assert.equal(result.invocation, '/fa-写作-润色');
  assert.equal(hasFaMarker(result.content, 'cursor', record.ref), true);
  assert.equal(hasFaMarker(result.content, 'cursor', { category: '写作', slug: 'other' }), false);
  assert.equal(hasFaMarker(`\n${result.content}`, 'cursor', record.ref), false, 'marker must be the first line');
  assert.equal(hasFaMarker(result.content, 'claude', record.ref), false);

  // Cursor has no escape for $ARGUMENTS / $1..$99, so such literal text is refused.
  for (const body of ['价格 $5', '参数 $ARGUMENTS 原样', '第 $12 项']) {
    assert.throws(() => convertPrompt(makeRecord({ body }), 'cursor'), (error) => error instanceof SyncError && error.code === 'INVALID_INPUT' && /Cursor/.test(error.message), body);
  }
  // $ not followed by digits / ARGUMENTS (or preceded by a word char) is untouched.
  const safe = convertPrompt(makeRecord({ body: '价格 $foo 与 a$5 保留，{{x}}。' }), 'cursor');
  assert.ok(safe.content.includes('价格 $foo 与 a$5 保留，$1。'));
});

// ---------------------------------------------------------------------------
// 4. Gemini CLI
// ---------------------------------------------------------------------------

test('gemini conversion: TOML with comment markers, {{args}}, escaping and injection refusal', () => {
  const record = makeRecord({ category: '写作', slug: '润色', description: '保留事实和作者口吻', body: '请用{{语气:自然克制}}的语气润色下文。\n' });
  const result = convertPrompt(record, 'gemini');
  const lines = result.content.split('\n');
  assert.equal(lines[0], '# fa-prompts-sync: v1');
  assert.equal(lines[1], '# fa-target: gemini');
  assert.equal(lines[2], '# fa-ref: 写作/润色');
  assert.match(result.content, /^description = "保留事实和作者口吻"$/m);
  assert.match(result.content, /^prompt = """$/m);
  assert.ok(result.content.includes('prompt = """\n请用{{args}}的语气润色下文。\n"""\n'));
  assert.ok(result.content.includes('请用{{args}}的语气润色下文。'));
  assert.ok(!result.content.includes('{{语气'));
  assert.ok(!result.content.includes('{{主题'));
  assert.equal(result.invocation, '/fa:xz:rs');
  assert.equal(hasFaMarker(result.content, 'gemini', record.ref), true);
  assert.equal(hasFaMarker(result.content, 'gemini', { category: '写作', slug: 'other' }), false);
  assert.equal(hasFaMarker(`# note\n${result.content}`, 'gemini', record.ref), false, 'marker must start the file');

  // Multiple variables collapse onto Gemini's single raw {{args}} placeholder.
  const multi = convertPrompt(makeRecord({ body: '为{{读者:新读者}}拟一份关于「{{主题}}」的提纲，给{{读者}}。\n' }), 'gemini');
  assert.ok(multi.content.includes('为{{args}}拟一份关于「{{args}}」的提纲，给{{args}}。'));
  assert.equal(multi.warnings.length, 1);

  // TOML escaping: quotes and backslashes inside the multiline basic string.
  const tricky = convertPrompt(makeRecord({ body: 'A """ B \\ C\t结束' }), 'gemini');
  assert.ok(tricky.content.includes('A \\"\\"\\" B \\\\ C\t结束'));

  // Shell and file injection have no escape syntax in Gemini CLI.
  for (const body of ['运行 !{git status} 看输出', '总结 @{secret.txt} 内容']) {
    assert.throws(() => convertPrompt(makeRecord({ body }), 'gemini'), (error) => error instanceof SyncError && error.code === 'INVALID_INPUT' && /Gemini/.test(error.message));
  }
  // ASCII-safe path segments keep Gemini's command-name sanitizer from collapsing names.
  assert.equal(targetRelativePath('gemini', { category: '开发', slug: 'debug' }), 'kf/debug.toml');
  assert.equal(targetRelativePath('gemini', { category: '写作', slug: 'outline' }), 'xz/outline.toml');
  assert.equal(targetRelativePath('gemini', { category: 'Research', slug: 'brief' }), 'research/brief.toml');
  assert.equal(targetRelativePath('gemini', { category: '写作', slug: 'A' }), targetRelativePath('gemini', { category: '写作', slug: 'a' }), 'case-insensitive collision is visible in the managed path');
});

// ---------------------------------------------------------------------------
// 5. OpenCode
// ---------------------------------------------------------------------------

test('opencode conversion: YAML frontmatter command, $1.., refuses shell blocks and literal params', () => {
  const record = makeRecord({ category: '开发', slug: 'review', description: '按可复现的失败场景检查改动', body: '审查 {{范围}}，关注 {{重点:边界条件}}，参考 @README.md。' });
  const result = convertPrompt(record, 'opencode');
  assert.match(result.content, /^---\n# fa-prompts-sync: v1\n# fa-target: opencode\n# fa-ref: 开发\/review\ndescription: "按可复现的失败场景检查改动"\n---\n/);
  assert.ok(!/argument-hint/.test(result.content), 'OpenCode frontmatter has no argument-hint field');
  assert.ok(result.content.includes('审查 $1，关注 $2，参考 @README.md。'));
  assert.ok(!result.content.includes('{{'));
  assert.equal(result.invocation, '/fa/开发/review');
  assert.equal(hasFaMarker(result.content, 'opencode', record.ref), true);
  assert.equal(hasFaMarker(result.content, 'opencode', { category: '开发', slug: 'plain' }), false);

  // OpenCode executes !`command` blocks before submitting the prompt.
  assert.throws(() => convertPrompt(makeRecord({ body: 'Review this diff:\n\n!`git diff --stat`\n' }), 'opencode'), (error) => error instanceof SyncError && error.code === 'INVALID_INPUT' && /shell/.test(error.message));
  // Literal $ARGUMENTS / $N would be substituted; OpenCode has no escape.
  for (const body of ['价格 $5', '字面 $ARGUMENTS']) {
    assert.throws(() => convertPrompt(makeRecord({ body }), 'opencode'), (error) => error instanceof SyncError && error.code === 'INVALID_INPUT' && /OpenCode/.test(error.message));
  }
  const safe = convertPrompt(makeRecord({ body: '价格 $foo 与 a$5 保留，{{x}}。' }), 'opencode');
  assert.ok(safe.content.includes('价格 $foo 与 a$5 保留，$1。'));
});

// ---------------------------------------------------------------------------
// 6. Agent Skills
// ---------------------------------------------------------------------------

test('skill export: only prompts tagged skill, valid SKILL.md name/description and body defaults', () => {
  const tagged = makeRecord({
    category: '开发',
    slug: 'debug',
    title: '根因排错',
    tags: ['debug', 'skill', '排障'],
    description: '用可证伪的假设缩小故障范围。',
    body: '围绕 {{现象}} 排查问题。重点看{{重点:复现步骤}}，截至 {{DATE}}。\n',
    variables: [{ name: '备注', required: false }],
  });
  assert.equal(isSkillPrompt(tagged), true);
  assert.equal(isSkillPrompt(makeRecord({ tags: ['debug'] })), false);

  const result = convertPrompt(tagged, 'skill');
  assert.match(result.content, /^---\n# fa-prompts-sync: v1\n# fa-target: skill\n# fa-ref: 开发\/debug\nname: fa-kf-debug\ndescription: "用可证伪的假设缩小故障范围。"\n---\n/);
  assert.ok(result.content.includes('围绕 {{现象}} 排查问题。重点看复现步骤，截至 {{DATE}}。'));
  assert.ok(result.content.includes('围绕 {{现象}}'), 'required variable without a default stays visible as a placeholder');
  assert.ok(result.content.includes('重点看复现步骤'), 'inline default is rendered into the skill body');
  assert.equal(result.invocation, '/fa-kf-debug');
  assert.equal(targetRelativePath('skill', tagged.ref), 'fa-kf-debug/SKILL.md');
  assert.equal(hasFaMarker(result.content, 'skill', tagged.ref), true);
  assert.equal(hasFaMarker(result.content, 'skill', { category: '开发', slug: 'plain' }), false);

  const name = result.content.match(/^name: (.+)$/m)[1];
  assert.match(name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  assert.ok(name.length >= 1 && name.length <= 64);
  assert.equal(path.dirname(targetRelativePath('skill', tagged.ref)), name, 'name must match the parent directory');

  // Not tagged: refused by the converter and skipped by the adapter.
  assert.throws(() => convertPrompt(makeRecord({ category: '开发', slug: 'plain', tags: ['review'], body: 'x' }), 'skill'), (error) => error instanceof SyncError && /skill/.test(error.message));

  // ASCII segments are lowercased and hyphenated; very long names stay <= 64 chars.
  const ascii = convertPrompt(makeRecord({ category: 'Dev Tools', slug: 'Code-Review', tags: ['skill'], body: 'body' }), 'skill');
  assert.match(ascii.content, /^name: fa-dev-tools-code-review$/m);
  const long = convertPrompt(makeRecord({ category: 'a'.repeat(60), slug: 'b'.repeat(60), tags: ['skill'], body: 'body' }), 'skill');
  const longName = long.content.match(/^name: (.+)$/m)[1];
  assert.ok(longName.length <= 64, `long skill name: ${longName.length}`);
  assert.match(longName, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
});

// ---------------------------------------------------------------------------
// 7. Open WebUI
// ---------------------------------------------------------------------------

test('openwebui export: importable JSON array with native variable syntax and marker field', () => {
  const record = makeRecord({
    category: '写作',
    slug: '润色',
    title: '润色',
    tags: ['写作', 'editing', '常用'],
    description: '保留事实和作者口吻，删去重复。',
    body: '请用{{语气:自然克制}}的语气润色下文。主题：{{主题}}；备注：{{备注}}；日期：{{DATE}}。',
    variables: [{ name: '备注', required: false }],
  });
  const result = convertPrompt(record, 'openwebui', { prefix: 'p' });
  const parsed = JSON.parse(result.content);
  assert.ok(Array.isArray(parsed) && parsed.length === 1);
  const item = parsed[0];
  assert.equal(item.command, 'p-写作-润色');
  assert.equal(item.name, '润色');
  assert.deepEqual(item.tags, ['写作', 'editing', '常用']);
  assert.ok(item.content.includes('请用{{语气 | text:default="自然克制"}}的语气润色下文。'));
  assert.ok(item.content.includes('主题：{{主题 | text:required}}；'));
  assert.ok(item.content.includes('备注：{{备注}}；'), 'required:false declaration stays optional');
  assert.ok(item.content.includes('日期：{{CURRENT_DATE}}。'));
  assert.deepEqual(item.faPromptsSync, { version: 'v1', target: 'openwebui', ref: '写作/润色' });
  assert.equal(result.invocation, '/p-写作-润色');
  assert.equal(hasFaMarker(result.content, 'openwebui', record.ref), true);
  assert.equal(hasFaMarker(result.content, 'openwebui', { category: '写作', slug: 'other' }), false);
  assert.equal(hasFaMarker(result.content.replace('"faPromptsSync"', '"custom"'), 'openwebui', record.ref), false);

  // Defaults with characters Open WebUI's parser cannot carry are refused.
  for (const body of ['{{语气:说"你好"}}', '{{语气:a\nb}}', '{{语气:a|b}}']) {
    assert.throws(() => convertPrompt(makeRecord({ body }), 'openwebui'), (error) => error instanceof SyncError && error.code === 'INVALID_INPUT', body);
  }
  // Text that is not a placeholder for core (unbalanced braces) stays literal text.
  assert.ok(convertPrompt(makeRecord({ body: '字面 {{语气:a}b}} 保留' }), 'openwebui').content.includes('字面 {{语气:a}b}} 保留'));
  // The slash command cannot contain whitespace.
  assert.throws(() => convertPrompt(makeRecord({ category: '写 作', slug: '润色', title: 't', body: 'x' }), 'openwebui'), (error) => error instanceof SyncError && error.code === 'INVALID_INPUT' && /空白/.test(error.message));
});

// ---------------------------------------------------------------------------
// 8. Full flow: dry-run, apply, markers, manifest, idempotent second apply
// ---------------------------------------------------------------------------

test('dry-run writes nothing; apply writes all seven targets; second apply is unchanged', async () => {
  const ws = makeFixture('flow');
  const prefix = 'p';
  const homeBefore = readdirSync(ws.home).sort();

  // --- dry-run every target: no files, no home dirs, no manifest ---
  for (const target of SYNC_TARGETS) {
    const destinationRoot = defaultDestinationRoot(target, { home: ws.home, projectRoot: ws.project, prefix });
    const result = await runSync({ target, repositoryRoot: ws.repo, destinationRoot, prefix, dryRun: true });
    assert.equal(result.target, target);
    assert.equal(result.dryRun, true);
    assert.equal(result.applied, false);
    assert.equal(result.destinationRoot, destinationRoot);
    const counts = result.entries.reduce((acc, entry) => ({ ...acc, [entry.action]: (acc[entry.action] ?? 0) + 1 }), {});
    assert.equal(counts.create, EXPECTED_CREATES[target], `${target} dry-run create count`);
    assert.equal(counts.conflict ?? 0, 0, `${target} dry-run has no conflicts`);
    assert.ok(result.entries.every((entry) => entry.destinationPath.startsWith(destinationRoot + path.sep)));
  }
  assert.equal(existsSync(path.join(ws.repo, SYNC_STATUS_FILENAME)), false, 'dry-run does not write the manifest');
  assert.deepEqual(readdirSync(ws.project), [], 'dry-run creates nothing in projectRoot');
  assert.deepEqual(readdirSync(ws.home).sort(), homeBefore, 'dry-run creates nothing in home');

  // --- apply every target into projectRoot ---
  const firstFiles = {};
  for (const target of SYNC_TARGETS) {
    const destinationRoot = defaultDestinationRoot(target, { home: ws.home, projectRoot: ws.project, prefix });
    const result = await runSync({ target, repositoryRoot: ws.repo, destinationRoot, prefix, dryRun: false });
    assert.equal(result.applied, true, `${target} applied`);
    assert.equal(result.blocked, false);
    assert.equal(result.dryRun, false);
    assert.equal(result.entries.length, EXPECTED_CREATES[target], `${target} entry count`);
    for (const entry of result.entries) {
      assert.equal(entry.action, 'create', `${target} ${entry.ref.category}/${entry.ref.slug}`);
      assert.ok(existsSync(entry.destinationPath), `${target} wrote ${entry.destinationPath}`);
      assert.ok(entry.destinationPath.startsWith(path.resolve(ws.project) + path.sep), `${target} stays in projectRoot`);
      const content = readText(entry.destinationPath);
      assert.equal(hasFaMarker(content, target, entry.ref), true, `${target} marker for ${entry.ref.category}/${entry.ref.slug}`);
      assert.equal(sha256Digest(content), entry.sourceDigest);
    }
    firstFiles[target] = Object.fromEntries(result.entries.map((entry) => [entry.destinationPath, readText(entry.destinationPath)]));
  }

  // Canonical paths / formats per target.
  const p = (...parts) => path.join(ws.project, ...parts);
  const claudeFile = p('.claude', 'commands', 'p', '写作', '润色.md');
  assert.match(readText(claudeFile), /^---\n# fa-prompts-sync: v1\n# fa-target: claude\n# fa-ref: 写作\/润色\n/);
  assert.ok(readText(claudeFile).includes('请用$ARGUMENTS[0]的语气润色下文'));
  assert.match(readText(claudeFile), /^argument-hint: "\[语气\]"$/m);

  const codexFile = p('.codex', 'prompts', 'p-写作-润色.md');
  assert.ok(readText(codexFile).includes('请用$1的语气润色下文'));
  assert.match(readText(codexFile), /^# fa-target: codex$/m);

  const cursorFile = p('.cursor', 'commands', 'p-写作-润色.md');
  assert.equal(readText(cursorFile).split('\n')[0], '<!-- fa-prompts-sync: v1 | fa-target: cursor | fa-ref: 写作/润色 -->');
  assert.ok(readText(cursorFile).includes('请用$1的语气润色下文'));
  assert.ok(!readText(cursorFile).includes('$ARGUMENTS[0]'));

  const geminiFile = p('.gemini', 'commands', 'p', 'xz', 'rs.toml');
  assert.ok(existsSync(geminiFile));
  const geminiText = readText(geminiFile);
  assert.match(geminiText, /^# fa-prompts-sync: v1\n# fa-target: gemini\n# fa-ref: 写作\/润色\ndescription = "保留事实和作者口吻，删去重复。"\nprompt = """\n/);
  assert.ok(geminiText.includes('请用{{args}}的语气润色下文'));
  assert.ok(!geminiText.includes('{{语气'));
  assert.ok(existsSync(p('.gemini', 'commands', 'p', 'kf', 'debug.toml')));
  assert.ok(readText(p('.gemini', 'commands', 'p', 'kf', 'debug.toml')).includes('围绕 {{args}} 排查问题。重点看{{args}}。'));

  const opencodeFile = p('.opencode', 'commands', 'p', '写作', '润色.md');
  assert.match(readText(opencodeFile), /^---\n# fa-prompts-sync: v1\n# fa-target: opencode\n# fa-ref: 写作\/润色\ndescription: "保留事实和作者口吻，删去重复。"\n---\n/);
  assert.ok(readText(opencodeFile).includes('请用$1的语气润色下文'));

  const skillFile = p('.agents', 'skills', 'p-kf-debug', 'SKILL.md');
  assert.ok(existsSync(skillFile));
  assert.deepEqual(listFiles(p('.agents', 'skills')), ['p-kf-debug/SKILL.md'], 'only prompts tagged skill are exported');
  assert.match(readText(skillFile), /^---\n# fa-prompts-sync: v1\n# fa-target: skill\n# fa-ref: 开发\/debug\nname: p-kf-debug\ndescription: "用可证伪的假设缩小故障范围。"\n---\n/);

  const openwebuiFile = p('.fa-prompts', 'openwebui', 'p-写作-润色.json');
  const owui = JSON.parse(readText(openwebuiFile));
  assert.equal(owui.length, 1);
  assert.equal(owui[0].command, 'p-写作-润色');
  assert.equal(owui[0].name, '润色');
  assert.ok(owui[0].content.includes('{{语气 | text:default="自然克制"}}'));
  for (const file of [claudeFile, codexFile, cursorFile, geminiFile, opencodeFile, skillFile, openwebuiFile]) {
    assert.ok(file.startsWith(path.resolve(ws.project) + path.sep), `${file} inside projectRoot`);
  }

  // Home stays untouched by a project-scoped run.
  assert.deepEqual(readdirSync(ws.home).sort(), homeBefore, 'project scope writes nothing into home');

  // Manifest records each target's destination and files.
  const manifest = JSON.parse(readText(path.join(ws.repo, SYNC_STATUS_FILENAME)));
  for (const target of SYNC_TARGETS) {
    const state = manifest.targets[target];
    assert.equal(state.destinationRoot, defaultDestinationRoot(target, { home: ws.home, projectRoot: ws.project, prefix }));
    assert.equal(state.prefix, 'p');
    assert.equal(Object.keys(state.files).length, EXPECTED_CREATES[target], `${target} manifest file count`);
  }
  assert.equal(manifest.lastRun.status, 'ok');
  assert.equal(manifest.lastRun.target, SYNC_TARGETS[SYNC_TARGETS.length - 1]);
  assert.equal(manifest.lastRun.prefix, 'p');

  // --- second apply for every target: unchanged, byte-identical (regression for manifest lookup) ---
  for (const target of SYNC_TARGETS) {
    const destinationRoot = defaultDestinationRoot(target, { home: ws.home, projectRoot: ws.project, prefix });
    const again = await runSync({ target, repositoryRoot: ws.repo, destinationRoot, prefix, dryRun: false });
    assert.equal(again.applied, true, `${target} second apply`);
    assert.equal(again.entries.length, EXPECTED_CREATES[target]);
    for (const entry of again.entries) {
      assert.equal(entry.action, 'unchanged', `${target} second apply ${entry.ref.category}/${entry.ref.slug}`);
    }
    for (const [file, content] of Object.entries(firstFiles[target])) {
      assert.equal(readText(file), content, `${target} file unchanged after second apply: ${file}`);
    }
  }
  const manifestAgain = JSON.parse(readText(path.join(ws.repo, SYNC_STATUS_FILENAME)));
  assert.equal(manifestAgain.lastRun.status, 'ok');
  assert.equal(Object.values(manifestAgain.targets).every((state) => state.files !== undefined), true);
});

test('home-scoped defaults for all seven targets and custom prefix', async () => {
  const ws = makeFixture('home-scope');
  const prefix = 'qz';
  for (const target of SYNC_TARGETS) {
    const destinationRoot = defaultDestinationRoot(target, { home: ws.home, prefix });
    const result = await runSync({ target, repositoryRoot: ws.repo, destinationRoot, prefix, dryRun: false });
    assert.equal(result.applied, true, `${target} applied`);
    assert.equal(result.entries.filter((entry) => entry.action === 'create').length, EXPECTED_CREATES[target], `${target} creates`);
    assert.ok(result.entries.every((entry) => entry.destinationPath.startsWith(path.resolve(ws.home) + path.sep)));
  }
  assert.ok(existsSync(path.join(ws.home, '.claude', 'commands', 'qz', '写作', '润色.md')));
  assert.ok(existsSync(path.join(ws.home, '.codex', 'prompts', 'qz-写作-润色.md')));
  assert.ok(existsSync(path.join(ws.home, '.cursor', 'commands', 'qz-写作-润色.md')));
  assert.ok(existsSync(path.join(ws.home, '.gemini', 'commands', 'qz', 'xz', 'rs.toml')));
  assert.ok(existsSync(path.join(ws.home, '.config', 'opencode', 'commands', 'qz', '写作', '润色.md')));
  assert.ok(existsSync(path.join(ws.home, '.agents', 'skills', 'qz-kf-debug', 'SKILL.md')));
  assert.ok(existsSync(path.join(ws.home, '.fa-prompts', 'openwebui', 'qz-写作-润色.json')));
  assert.deepEqual(readdirSync(ws.project), [], 'home scope writes nothing into project');

  // runSync without destinationRoot derives it from home / projectRoot / prefix.
  const dry = await runSync({ target: 'cursor', repositoryRoot: ws.repo, projectRoot: ws.project, prefix: 'q2', dryRun: true });
  assert.equal(dry.destinationRoot, defaultDestinationRoot('cursor', { projectRoot: ws.project, prefix: 'q2' }));
  const dryHome = await runSync({ target: 'gemini', repositoryRoot: ws.repo, home: ws.home, prefix: 'q2', dryRun: true });
  assert.equal(dryHome.destinationRoot, defaultDestinationRoot('gemini', { home: ws.home, prefix: 'q2' }));
  await assert.rejects(
    () => runSync({ target: 'claude', repositoryRoot: ws.repo, dryRun: true }),
    (error) => error instanceof SyncError && error.code === 'INVALID_INPUT',
  );
  await assert.rejects(
    () => runSync({ target: 'nope', repositoryRoot: ws.repo, home: ws.home, dryRun: true }),
    (error) => error instanceof SyncError && error.code === 'UNSUPPORTED_TARGET',
  );
});

// ---------------------------------------------------------------------------
// 9. Hand edits, unmarked files, forged manifest
// ---------------------------------------------------------------------------

test('hand edits and unmarked files are preserved as conflicts across targets', async () => {
  const ws = makeFixture('protected');
  const prefix = 'p';
  const claudeDest = defaultDestinationRoot('claude', { projectRoot: ws.project, prefix });
  const cursorDest = defaultDestinationRoot('cursor', { projectRoot: ws.project, prefix });
  const owuiDest = defaultDestinationRoot('openwebui', { projectRoot: ws.project, prefix });

  // Pre-existing unmarked file at a managed Cursor path.
  const unmanagedCursor = path.join(cursorDest, 'p-开发-plain.md');
  writeText(unmanagedCursor, '# 我自己写的 Cursor 命令，没有 FA 标记\n');

  for (const [target, dest] of [['claude', claudeDest], ['cursor', cursorDest], ['openwebui', owuiDest]]) {
    const result = await runSync({ target, repositoryRoot: ws.repo, destinationRoot: dest, prefix, dryRun: false });
    assert.equal(result.applied, true);
    if (target === 'cursor') {
      const conflict = result.entries.find((entry) => entry.ref.slug === 'plain');
      assert.equal(conflict.action, 'conflict');
      assert.match(conflict.reason, /缺少对应 FA 管理标记/);
      assert.equal(readText(unmanagedCursor), '# 我自己写的 Cursor 命令，没有 FA 标记\n');
      assert.equal(result.entries.filter((entry) => entry.action === 'create').length, 3, 'other prompts still sync');
    } else {
      assert.equal(result.entries.every((entry) => entry.action === 'create'), true, `${target} initial create`);
    }

    // Hand-edit one managed file and change its source -> conflict, bytes kept.
    const edited = { claude: '写作/润色.md', cursor: 'p-写作-润色.md', openwebui: 'p-写作-润色.json' }[target];
    const editedPath = path.join(dest, edited);
    let handEdited;
    if (target === 'openwebui') {
      // Keep the JSON valid (including its FA marker field) so the digest check is what catches the edit.
      const parsed = JSON.parse(readText(editedPath));
      parsed[0].name = '润色（手改）';
      handEdited = `${JSON.stringify(parsed, null, 2)}\n`;
    } else {
      handEdited = `${readText(editedPath)}\n手改内容：必须保留。\n`;
    }
    writeText(editedPath, handEdited);
    const sourceFile = path.join(ws.repo, '写作', '润色.md');
    const source = readText(sourceFile);
    const changed = source.replace('保留人称与数字', '保留人称、数字与专名（源已更新）');
    assert.notEqual(changed, source);
    writeText(sourceFile, changed);

    const second = await runSync({ target, repositoryRoot: ws.repo, destinationRoot: dest, prefix, dryRun: false });
    const conflict = second.entries.find((entry) => entry.ref.category === '写作' && entry.ref.slug === '润色');
    assert.equal(conflict.action, 'conflict', `${target} hand edit reported as conflict`);
    assert.match(conflict.reason, /修改/);
    assert.equal(readText(editedPath), handEdited, `${target} hand-edited file preserved byte-for-byte`);
    assert.ok(!readText(editedPath).includes('源已更新'), `${target} new source not written over the edit`);
    // Restore the source for the next target's initial state.
    writeText(sourceFile, source);
  }

  // A forged manifest digest cannot authorise overwriting a file without the marker.
  const claudeDest2 = defaultDestinationRoot('claude', { projectRoot: ws.project, prefix: 'q' });
  const repo2 = path.join(ws.base, 'repo2');
  mkdirSync(repo2, { recursive: true });
  for (const prompt of FIXTURE_PROMPTS) addPrompt(repo2, prompt);
  const first = await runSync({ target: 'claude', repositoryRoot: repo2, destinationRoot: claudeDest2, prefix: 'q', dryRun: false });
  assert.equal(first.entries.every((entry) => entry.action === 'create'), true);
  const targetFile = path.join(claudeDest2, '协作', 'handoff.md');
  const fake = '---\ndescription: 去掉标记的手写文件\n---\n没有 FA 管理标记。\n';
  writeText(targetFile, fake);
  const manifestPath = path.join(repo2, SYNC_STATUS_FILENAME);
  const manifest = JSON.parse(readText(manifestPath));
  manifest.targets.claude.files['协作/handoff.md'].digest = sha256Digest(fake);
  writeText(manifestPath, JSON.stringify(manifest, null, 2));
  const forged = await runSync({ target: 'claude', repositoryRoot: repo2, destinationRoot: claudeDest2, prefix: 'q', dryRun: false });
  const forgedEntry = forged.entries.find((entry) => entry.ref.slug === 'handoff');
  assert.equal(forgedEntry.action, 'conflict');
  assert.match(forgedEntry.reason, /缺少对应 FA 管理标记/);
  assert.equal(readText(targetFile), fake, 'file without FA marker is never overwritten even when the manifest digest matches');
});

// ---------------------------------------------------------------------------
// 10. Removed source + --clean rollback
// ---------------------------------------------------------------------------

test('removed source is kept by default and removed only by verified --clean', async () => {
  const ws = makeFixture('clean');
  const prefix = 'p';
  const claudeDest = defaultDestinationRoot('claude', { projectRoot: ws.project, prefix });
  const prefixRoot = claudeDest; // claude's destination root already ends with <prefix>
  const applied = await runSync({ target: 'claude', repositoryRoot: ws.repo, destinationRoot: claudeDest, prefix, dryRun: false });
  assert.equal(applied.entries.filter((entry) => entry.action === 'create').length, 4);
  const doomed = path.join(prefixRoot, '写作', '润色.md');
  assert.ok(existsSync(doomed));

  // User-written files inside and outside the managed namespace.
  const mine = path.join(prefixRoot, '写作', '我手写的.md');
  const other = path.join(ws.project, '.claude', 'commands', 'other-cmd.md');
  writeText(mine, '我手写的命令，不属于 FA。\n');
  writeText(other, '另一个手写命令。\n');

  // Remove the source prompt from the repository.
  unlinkSync(path.join(ws.repo, '写作', '润色.md'));

  // Without clean: conflict, target kept, no remove.
  const kept = await runSync({ target: 'claude', repositoryRoot: ws.repo, destinationRoot: claudeDest, prefix, dryRun: false });
  const keptEntry = kept.entries.find((entry) => entry.ref.slug === '润色');
  assert.equal(keptEntry.action, 'conflict');
  assert.match(keptEntry.reason, /源提示词已不在仓库中，保留现有目标文件（不自动删除）/);
  assert.equal(kept.entries.filter((entry) => entry.action === 'remove').length, 0);
  assert.equal(readText(doomed), readText(doomed));
  assert.ok(existsSync(doomed));
  let manifest = JSON.parse(readText(path.join(ws.repo, SYNC_STATUS_FILENAME)));
  assert.ok(manifest.targets.claude.files['写作/润色.md'], 'manifest record kept without clean');

  // Clean preview reports the removal and deletes nothing.
  const preview = await runSync({ target: 'claude', repositoryRoot: ws.repo, destinationRoot: claudeDest, prefix, clean: true, dryRun: true });
  const previewEntry = preview.entries.find((entry) => entry.ref.slug === '润色');
  assert.equal(previewEntry.action, 'remove');
  assert.equal(preview.entries.filter((entry) => entry.action === 'remove').length, 1);
  assert.equal(preview.entries.filter((entry) => entry.action === 'conflict').length, 0);
  assert.equal(preview.applied, false);
  assert.ok(existsSync(doomed), 'dry-run --clean never deletes');
  manifest = JSON.parse(readText(path.join(ws.repo, SYNC_STATUS_FILENAME)));
  assert.ok(manifest.targets.claude.files['写作/润色.md'], 'dry-run --clean does not touch the manifest');

  // Clean apply removes only the verified orphan.
  const cleaned = await runSync({ target: 'claude', repositoryRoot: ws.repo, destinationRoot: claudeDest, prefix, clean: true, dryRun: false });
  assert.equal(cleaned.applied, true);
  assert.equal(cleaned.entries.find((entry) => entry.ref.slug === '润色').action, 'remove');
  assert.equal(cleaned.entries.filter((entry) => entry.action === 'conflict').length, 0);
  assert.equal(existsSync(doomed), false, 'orphan managed target removed');
  assert.ok(existsSync(path.join(prefixRoot, '协作', 'handoff.md')), 'sources still in the repo remain synced');
  assert.equal(readText(mine), '我手写的命令，不属于 FA。\n', 'unmanaged file inside the managed namespace is untouched');
  assert.equal(readText(other), '另一个手写命令。\n', 'unmanaged file outside the namespace is untouched');
  manifest = JSON.parse(readText(path.join(ws.repo, SYNC_STATUS_FILENAME)));
  assert.equal(manifest.targets.claude.files['写作/润色.md'], undefined, 'manifest record dropped after clean');
  assert.ok(manifest.targets.claude.files['协作/handoff.md']);
  assert.equal(manifest.lastRun.status, 'ok');
  assert.equal(manifest.lastRun.clean, true);

  // Hand-edited orphan survives --clean as a conflict.
  const ws2 = makeFixture('clean-edited');
  const dest2 = defaultDestinationRoot('claude', { projectRoot: ws2.project, prefix });
  await runSync({ target: 'claude', repositoryRoot: ws2.repo, destinationRoot: dest2, prefix, dryRun: false });
  const orphan = path.join(dest2, '协作', 'handoff.md');
  const edited = `${readText(orphan)}\n我改过这条，清理时不能删。\n`;
  writeText(orphan, edited);
  unlinkSync(path.join(ws2.repo, '协作', 'handoff.md'));
  const guarded = await runSync({ target: 'claude', repositoryRoot: ws2.repo, destinationRoot: dest2, prefix, clean: true, dryRun: false });
  const guardedEntry = guarded.entries.find((entry) => entry.ref.slug === 'handoff');
  assert.equal(guardedEntry.action, 'conflict');
  assert.match(guardedEntry.reason, /保留原文件/);
  assert.equal(readText(orphan), edited, '--clean never deletes a hand-edited file');
  const manifest2 = JSON.parse(readText(path.join(ws2.repo, SYNC_STATUS_FILENAME)));
  assert.ok(manifest2.targets.claude.files['协作/handoff.md'], 'conflicted orphan keeps its manifest record');
});

test('skill target: removing the skill tag preserves by default and cleans with --clean', async () => {
  const ws = makeFixture('skill-clean');
  const dest = defaultDestinationRoot('skill', { projectRoot: ws.project });
  const first = await runSync({ target: 'skill', repositoryRoot: ws.repo, destinationRoot: dest, dryRun: false });
  assert.deepEqual(first.entries.map((entry) => `${entry.ref.category}/${entry.ref.slug}`), ['开发/debug']);
  const skillFile = path.join(dest, 'fa-kf-debug', 'SKILL.md');
  assert.ok(existsSync(skillFile));

  // Drop the "skill" tag from the only tagged prompt.
  const debugFile = path.join(ws.repo, '开发', 'debug.md');
  writeText(debugFile, readText(debugFile).replace('tags: ["debug", "skill", "排障"]', 'tags: ["debug", "排障"]'));
  const kept = await runSync({ target: 'skill', repositoryRoot: ws.repo, destinationRoot: dest, dryRun: false });
  assert.equal(kept.entries.length, 1);
  assert.equal(kept.entries[0].action, 'conflict');
  assert.match(kept.entries[0].reason, /不再带 skill 标签/);
  assert.ok(existsSync(skillFile), 'untagged prompt target is preserved without --clean');

  const preview = await runSync({ target: 'skill', repositoryRoot: ws.repo, destinationRoot: dest, clean: true, dryRun: true });
  assert.equal(preview.entries[0].action, 'remove');
  assert.ok(existsSync(skillFile));
  const cleaned = await runSync({ target: 'skill', repositoryRoot: ws.repo, destinationRoot: dest, clean: true, dryRun: false });
  assert.equal(cleaned.entries[0].action, 'remove');
  assert.equal(existsSync(skillFile), false, 'untagged prompt target cleaned with --clean');
});

// ---------------------------------------------------------------------------
// 11. Links: ancestor, parent chain, target, manifest
// ---------------------------------------------------------------------------

test('links are refused everywhere on the destination chain and never written through', async () => {
  const ws = makeFixture('links');
  const outside = path.join(ws.base, 'outside');
  writeText(path.join(outside, 'sentinel.txt'), 'outside');
  const prefix = 'p';

  // (a) HOME itself is a link -> refused before anything is written.
  const linkedHome = path.join(ws.base, 'home-link');
  makeDirLink(outside, linkedHome);
  await assert.rejects(
    () => runSync({ target: 'claude', repositoryRoot: ws.repo, destinationRoot: defaultDestinationRoot('claude', { home: linkedHome, prefix }), prefix, dryRun: false }),
    (error) => error instanceof SyncError && /链接/.test(error.message),
  );
  assert.deepEqual(listFiles(outside), ['sentinel.txt']);
  assert.equal(existsSync(path.join(ws.repo, SYNC_STATUS_FILENAME)), false, 'no manifest written when the chain is linked');

  // (b) An ancestor above projectRoot is a link -> refused.
  const realAncestor = path.join(ws.base, 'real-ancestor');
  const projectInside = path.join(realAncestor, 'proj');
  mkdirSync(projectInside, { recursive: true });
  const linkedAncestor = path.join(ws.base, 'linked-ancestor');
  makeDirLink(realAncestor, linkedAncestor);
  const linkedProject = path.join(linkedAncestor, 'proj');
  await assert.rejects(
    () => runSync({ target: 'cursor', repositoryRoot: ws.repo, destinationRoot: defaultDestinationRoot('cursor', { projectRoot: linkedProject, prefix }), prefix, dryRun: false }),
    (error) => error instanceof SyncError && /链接/.test(error.message),
  );
  assert.deepEqual(readdirSync(projectInside), [], 'nothing written through a linked ancestor');
  assert.equal(existsSync(path.join(ws.repo, SYNC_STATUS_FILENAME)), false);

  // (c) A junction inside the managed parent chain (<home>/.claude/commands -> outside).
  const homeC = path.join(ws.base, 'home-c');
  mkdirSync(path.join(homeC, '.claude'), { recursive: true });
  makeDirLink(outside, path.join(homeC, '.claude', 'commands'));
  await assert.rejects(
    () => runSync({ target: 'claude', repositoryRoot: ws.repo, destinationRoot: defaultDestinationRoot('claude', { home: homeC, prefix }), prefix, dryRun: false }),
    (error) => error instanceof SyncError && /链接/.test(error.message),
  );
  assert.deepEqual(listFiles(outside), ['sentinel.txt'], 'nothing written through a linked commands dir');
  assert.equal(existsSync(path.join(ws.repo, SYNC_STATUS_FILENAME)), false);

  // (d) The target file itself is replaced by a link to an outside directory.
  const wsD = makeFixture('links-target');
  const destD = defaultDestinationRoot('claude', { projectRoot: wsD.project, prefix });
  const okRun = await runSync({ target: 'claude', repositoryRoot: wsD.repo, destinationRoot: destD, prefix, dryRun: false });
  assert.equal(okRun.entries.filter((entry) => entry.action === 'create').length, 4);
  const linkedTarget = path.join(destD, '写作', '润色.md');
  const outsideD = path.join(wsD.base, 'outside-d');
  writeText(path.join(outsideD, 'keep.txt'), 'keep');
  unlinkSync(linkedTarget);
  makeDirLink(outsideD, linkedTarget);
  const sourceFile = path.join(wsD.repo, '写作', '润色.md');
  writeText(sourceFile, readText(sourceFile).replace('保留人称与数字', '保留人称与数字（改动）'));
  const linkedRun = await runSync({ target: 'claude', repositoryRoot: wsD.repo, destinationRoot: destD, prefix, dryRun: false });
  const linkedEntry = linkedRun.entries.find((entry) => entry.ref.slug === '润色');
  assert.equal(linkedEntry.action, 'conflict');
  assert.match(linkedEntry.reason, /链接/);
  assert.deepEqual(listFiles(outsideD), ['keep.txt'], 'outside directory stays untouched');
  assert.equal(lstatSync(linkedTarget).isSymbolicLink(), true, 'linked target is not deleted or replaced');
  // The linked target still blocks a clean removal too.
  unlinkSync(sourceFile);
  const cleanLinked = await runSync({ target: 'claude', repositoryRoot: wsD.repo, destinationRoot: destD, prefix, clean: true, dryRun: false });
  assert.equal(cleanLinked.entries.find((entry) => entry.ref.slug === '润色').action, 'conflict');
  assert.deepEqual(listFiles(outsideD), ['keep.txt']);

  // (e) A linked category directory inside the destination is never followed.
  const wsE = makeFixture('links-category');
  const destE = defaultDestinationRoot('claude', { projectRoot: wsE.project, prefix });
  const outsideE = path.join(wsE.base, 'outside-e');
  writeText(path.join(outsideE, 'keep.txt'), 'keep');
  makeDirLink(outsideE, path.join(destE, '写作'));
  const runE = await runSync({ target: 'claude', repositoryRoot: wsE.repo, destinationRoot: destE, prefix, dryRun: false });
  for (const slug of ['润色']) {
    const entry = runE.entries.find((item) => item.ref.category === '写作' && item.ref.slug === slug);
    assert.equal(entry.action, 'conflict');
    assert.match(entry.reason, /链接/);
  }
  assert.ok(runE.entries.some((entry) => entry.ref.category === '协作' && entry.action === 'create'), 'other prompts still sync');
  assert.deepEqual(listFiles(outsideE), ['keep.txt']);

  // (f) A linked manifest is refused and never read or written.
  const wsF = makeFixture('links-manifest');
  const destF = defaultDestinationRoot('claude', { projectRoot: wsF.project, prefix });
  const outsideF = path.join(wsF.base, 'outside-f');
  writeText(path.join(outsideF, 'keep.txt'), 'keep');
  makeDirLink(outsideF, path.join(wsF.repo, SYNC_STATUS_FILENAME));
  await assert.rejects(
    () => runSync({ target: 'claude', repositoryRoot: wsF.repo, destinationRoot: destF, prefix, dryRun: false }),
    (error) => error instanceof SyncError && /链接/.test(error.message),
  );
  assert.deepEqual(listFiles(outsideF), ['keep.txt']);
  assert.equal(existsSync(path.join(destF, '写作', '润色.md')), false, 'no targets written when the manifest is a link');
  await assert.rejects(() => readSyncStatus(wsF.repo), (error) => error instanceof SyncError && error.code === 'CONFLICT');
});

// ---------------------------------------------------------------------------
// 12. Custom prefix, project/home scopes and manifest memory per destination
// ---------------------------------------------------------------------------

test('manifest remembers home and project scopes independently, so clean works per destination', async () => {
  const ws = makeFixture('scopes');
  const prefix = 'p';
  const homeDest = defaultDestinationRoot('claude', { home: ws.home, prefix });
  const projectDest = defaultDestinationRoot('claude', { projectRoot: ws.project, prefix });

  const homeRun = await runSync({ target: 'claude', repositoryRoot: ws.repo, destinationRoot: homeDest, prefix, dryRun: false });
  assert.equal(homeRun.entries.filter((entry) => entry.action === 'create').length, 4);
  const projectRun = await runSync({ target: 'claude', repositoryRoot: ws.repo, destinationRoot: projectDest, prefix, dryRun: false });
  // Project files are new even though the manifest's latest scope was home.
  assert.equal(projectRun.entries.filter((entry) => entry.action === 'create').length, 4, 'project scope creates its own files');
  assert.equal(projectRun.entries.filter((entry) => entry.action === 'conflict').length, 0);

  // Switching back to home recognizes the previously managed home files.
  const homeAgain = await runSync({ target: 'claude', repositoryRoot: ws.repo, destinationRoot: homeDest, prefix, dryRun: false });
  assert.equal(homeAgain.entries.filter((entry) => entry.action === 'conflict').length, 0, 'home scope still recognized');
  assert.equal(homeAgain.entries.filter((entry) => entry.action === 'unchanged').length, 4);
  const projectAgain = await runSync({ target: 'claude', repositoryRoot: ws.repo, destinationRoot: projectDest, prefix, dryRun: false });
  assert.equal(projectAgain.entries.filter((entry) => entry.action === 'unchanged').length, 4);

  // Remove a source: clean at home removes only the home copy; project copy stays until its own clean.
  unlinkSync(path.join(ws.repo, '写作', '润色.md'));
  const homeClean = await runSync({ target: 'claude', repositoryRoot: ws.repo, destinationRoot: homeDest, prefix, clean: true, dryRun: false });
  assert.equal(homeClean.entries.find((entry) => entry.ref.slug === '润色').action, 'remove');
  assert.equal(existsSync(path.join(homeDest, '写作', '润色.md')), false);
  assert.ok(existsSync(path.join(projectDest, '写作', '润色.md')), 'project copy is a different scope and stays');

  const projectClean = await runSync({ target: 'claude', repositoryRoot: ws.repo, destinationRoot: projectDest, prefix, clean: true, dryRun: false });
  assert.equal(projectClean.entries.find((entry) => entry.ref.slug === '润色').action, 'remove');
  assert.equal(projectClean.entries.filter((entry) => entry.action === 'conflict').length, 0);
  assert.equal(existsSync(path.join(projectDest, '写作', '润色.md')), false);

  // Changing only the prefix at the same destination is also a separate scope.
  const otherPrefixDest = defaultDestinationRoot('claude', { projectRoot: ws.project, prefix: 'q' });
  const qRun = await runSync({ target: 'claude', repositoryRoot: ws.repo, destinationRoot: otherPrefixDest, prefix: 'q', dryRun: false });
  assert.equal(qRun.entries.filter((entry) => entry.action === 'create').length, 3);
  const back = await runSync({ target: 'claude', repositoryRoot: ws.repo, destinationRoot: projectDest, prefix, dryRun: false });
  assert.equal(back.entries.filter((entry) => entry.action === 'unchanged').length, 3);
});

test('same destination root with two prefixes keeps both scopes: A -> B -> B -> A, rollback clears only A', async () => {
  for (const target of ['codex', 'cursor', 'openwebui', 'skill']) {
    const ws = makeFixture(`prefix-scope-${target}`);
    const destinationRoot = defaultDestinationRoot(target, { projectRoot: ws.project }); // one root for every prefix
    const count = EXPECTED_CREATES[target];
    const created = (result) => result.entries.filter((entry) => entry.action === 'create').map((entry) => entry.destinationPath).sort();
    const byAction = (result, action) => result.entries.filter((entry) => entry.action === action).length;

    const a1 = await runSync({ target, repositoryRoot: ws.repo, destinationRoot, prefix: 'a', dryRun: false });
    assert.equal(byAction(a1, 'create'), count, `${target} A creates`);
    const aFiles = created(a1);

    const b1 = await runSync({ target, repositoryRoot: ws.repo, destinationRoot, prefix: 'b', dryRun: false });
    assert.equal(byAction(b1, 'create'), count, `${target} B creates its own files`);
    assert.equal(byAction(b1, 'conflict'), 0, `${target} B does not conflict with A`);
    const bFiles = created(b1);
    assert.equal(aFiles.some((file) => bFiles.includes(file)), false, `${target} A and B file paths differ`);
    for (const file of aFiles) assert.ok(existsSync(file), `${target} A file stays after B: ${file}`);
    for (const file of bFiles) assert.ok(existsSync(file), `${target} B file exists: ${file}`);

    // Second B run must stay unchanged and must NOT drop A's saved scope.
    const b2 = await runSync({ target, repositoryRoot: ws.repo, destinationRoot, prefix: 'b', dryRun: false });
    assert.equal(byAction(b2, 'unchanged'), count, `${target} B second run unchanged`);
    assert.equal(byAction(b2, 'conflict'), 0);

    // Back to A: A's records must still be remembered (unchanged, no conflicts).
    const a2 = await runSync({ target, repositoryRoot: ws.repo, destinationRoot, prefix: 'a', dryRun: false });
    assert.equal(byAction(a2, 'unchanged'), count, `${target} A remembered after A -> B -> B -> A`);
    assert.equal(byAction(a2, 'conflict'), 0, `${target} A has no conflicts after returning`);

    // allManaged rollback for A removes only A's verified files; B stays intact.
    const preview = await runSync({ target, repositoryRoot: ws.repo, destinationRoot, prefix: 'a', clean: true, allManaged: true, dryRun: true });
    assert.equal(byAction(preview, 'remove'), count, `${target} rollback preview for A`);
    assert.equal(byAction(preview, 'conflict'), 0);
    const rollback = await runSync({ target, repositoryRoot: ws.repo, destinationRoot, prefix: 'a', clean: true, allManaged: true, dryRun: false });
    assert.equal(byAction(rollback, 'remove'), count, `${target} rollback removes A`);
    assert.equal(byAction(rollback, 'conflict'), 0);
    for (const file of aFiles) assert.equal(existsSync(file), false, `${target} A file removed: ${file}`);
    for (const file of bFiles) assert.ok(existsSync(file), `${target} B file kept: ${file}`);

    // B is still tracked as managed afterwards.
    const b3 = await runSync({ target, repositoryRoot: ws.repo, destinationRoot, prefix: 'b', dryRun: false });
    assert.equal(byAction(b3, 'unchanged'), count, `${target} B unchanged after A rollback`);
    assert.equal(byAction(b3, 'conflict'), 0);
    const manifest = JSON.parse(readText(path.join(ws.repo, SYNC_STATUS_FILENAME)));
    assert.equal(manifest.targets[target].prefix, 'b');
    assert.equal(Object.keys(manifest.targets[target].files).length, count);
  }
});

test('legacy manifests without prefix/scopes (or with old path-only scope keys) keep working', async () => {
  // Manifest in the original shape: { destinationRoot, updatedAt, files } only.
  const ws = makeFixture('legacy-manifest');
  const dest = defaultDestinationRoot('codex', { home: ws.home });
  const first = await runSync({ target: 'codex', repositoryRoot: ws.repo, destinationRoot: dest, dryRun: false });
  assert.equal(first.entries.filter((entry) => entry.action === 'create').length, 4);
  const manifestPath = path.join(ws.repo, SYNC_STATUS_FILENAME);
  const legacy = JSON.parse(readText(manifestPath));
  delete legacy.targets.codex.prefix;
  delete legacy.targets.codex.scopes;
  delete legacy.lastRun;
  writeText(manifestPath, JSON.stringify(legacy, null, 2));
  const again = await runSync({ target: 'codex', repositoryRoot: ws.repo, destinationRoot: dest, dryRun: false });
  assert.equal(again.entries.filter((entry) => entry.action === 'unchanged').length, 4);
  assert.equal(again.entries.filter((entry) => entry.action === 'conflict').length, 0);

  // Scope entries are matched by value (destinationRoot + prefix), not by key spelling.
  const ws2 = makeFixture('legacy-scope-key');
  const dest2 = defaultDestinationRoot('cursor', { projectRoot: ws2.project });
  await runSync({ target: 'cursor', repositoryRoot: ws2.repo, destinationRoot: dest2, prefix: 'a', dryRun: false });
  await runSync({ target: 'cursor', repositoryRoot: ws2.repo, destinationRoot: dest2, prefix: 'b', dryRun: false });
  const manifestPath2 = path.join(ws2.repo, SYNC_STATUS_FILENAME);
  const manifest2 = JSON.parse(readText(manifestPath2));
  const scopes = manifest2.targets.cursor.scopes;
  const aKey = Object.keys(scopes).find((key) => scopes[key].prefix === 'a');
  assert.ok(aKey, 'scope for prefix a is stored');
  scopes[dest2] = scopes[aKey]; // old path-only key
  delete scopes[aKey];
  writeText(manifestPath2, JSON.stringify(manifest2, null, 2));
  const back = await runSync({ target: 'cursor', repositoryRoot: ws2.repo, destinationRoot: dest2, prefix: 'a', dryRun: false });
  assert.equal(back.entries.filter((entry) => entry.action === 'unchanged').length, 4);
  assert.equal(back.entries.filter((entry) => entry.action === 'conflict').length, 0);
});

// ---------------------------------------------------------------------------
// 13. Mapping collisions block the whole run
// ---------------------------------------------------------------------------

test('mapping collisions block the whole run: nothing is written or removed', async () => {
  // Codex / Cursor flat names: a-b/c and a/b-c both map to <prefix>-a-b-c.md.
  const ws = workspace('collision');
  addPrompt(ws.repo, { category: 'a-b', slug: 'c', title: '一', tags: [], description: '', body: '一' });
  addPrompt(ws.repo, { category: 'a', slug: 'b-c', title: '二', tags: [], description: '', body: '二' });
  addPrompt(ws.repo, { category: '写作', slug: 'ok', title: '正常', tags: [], description: '', body: '正常' });

  for (const target of ['codex', 'cursor']) {
    const dest = defaultDestinationRoot(target, { projectRoot: ws.project, prefix: 'fa' });
    const isColliding = (entry) => (entry.ref.category === 'a-b' && entry.ref.slug === 'c') || (entry.ref.category === 'a' && entry.ref.slug === 'b-c');
    const preview = await runSync({ target, repositoryRoot: ws.repo, destinationRoot: dest, dryRun: true });
    assert.equal(preview.blocked, undefined);
    assert.equal(preview.entries.filter(isColliding).length, 2);
    assert.ok(preview.entries.filter(isColliding).every((entry) => entry.action === 'conflict'), `${target} preview marks collisions as conflict`);
    assert.ok(preview.entries.some((entry) => entry.action === 'conflict' && /碰撞/.test(entry.reason)));
    const result = await runSync({ target, repositoryRoot: ws.repo, destinationRoot: dest, dryRun: false });
    assert.equal(result.blocked, true, `${target} blocked`);
    assert.equal(result.applied, false);
    assert.ok(result.entries.filter(isColliding).every((entry) => entry.action === 'conflict'));
    assert.ok(result.entries.some((entry) => entry.ref.slug === 'ok'), 'non-colliding prompt is still listed in the blocked plan');
    assert.equal(existsSync(dest), false, `${target} wrote nothing`);
    const manifest = JSON.parse(readText(path.join(ws.repo, SYNC_STATUS_FILENAME)));
    assert.equal(manifest.lastRun.blocked, true);
    assert.equal(manifest.lastRun.target, target);
    assert.equal(manifest.targets[target], undefined, 'blocked run records no managed files');
  }

  // Gemini ASCII names: "a_b" and "a-b" both sanitize to "a-b", so they collide
  // even though the repository itself accepts both slugs.
  const wsG = workspace('collision-gemini');
  addPrompt(wsG.repo, { category: '写作', slug: 'a_b', title: '一', tags: [], description: '', body: '一' });
  addPrompt(wsG.repo, { category: '写作', slug: 'a-b', title: '二', tags: [], description: '', body: '二' });
  const geminiDest = defaultDestinationRoot('gemini', { projectRoot: wsG.project });
  const geminiPreview = await runSync({ target: 'gemini', repositoryRoot: wsG.repo, destinationRoot: geminiDest, dryRun: true });
  assert.equal(geminiPreview.entries.length, 2);
  assert.ok(geminiPreview.entries.every((entry) => entry.action === 'conflict' && /碰撞/.test(entry.reason)));
  assert.equal(geminiPreview.entries[0].destinationPath, geminiPreview.entries[1].destinationPath);
  const geminiResult = await runSync({ target: 'gemini', repositoryRoot: wsG.repo, destinationRoot: geminiDest, dryRun: false });
  assert.equal(geminiResult.blocked, true);
  assert.equal(existsSync(geminiDest), false);
});

// ---------------------------------------------------------------------------
// 14. --clean safety: repository errors, allManaged rollback, manifest re-checks
// ---------------------------------------------------------------------------

test('--clean refuses a repository with validation errors instead of treating broken sources as removed', async () => {
  const ws = makeFixture('clean-invalid');
  const prefix = 'p';
  const dest = defaultDestinationRoot('claude', { projectRoot: ws.project, prefix });
  await runSync({ target: 'claude', repositoryRoot: ws.repo, destinationRoot: dest, prefix, dryRun: false });
  const target = path.join(dest, '写作', '润色.md');
  assert.ok(existsSync(target));

  // Break the source prompt's YAML: repo.list() hides it, but it was not removed.
  writeText(path.join(ws.repo, '写作', '润色.md'), '---\ntitle: [broken\n---\nbody\n');
  await assert.rejects(
    () => runSync({ target: 'claude', repositoryRoot: ws.repo, destinationRoot: dest, prefix, clean: true, dryRun: true }),
    (error) => error instanceof SyncError && error.code === 'CONFLICT' && /校验/.test(error.message),
  );
  await assert.rejects(
    () => runSync({ target: 'claude', repositoryRoot: ws.repo, destinationRoot: dest, prefix, clean: true, dryRun: false }),
    (error) => error instanceof SyncError && error.code === 'CONFLICT' && /校验/.test(error.message),
  );
  assert.ok(existsSync(target), 'a broken source never triggers target deletion');

  // Without clean, the hidden source is reported and its target preserved.
  const kept = await runSync({ target: 'claude', repositoryRoot: ws.repo, destinationRoot: dest, prefix, dryRun: false });
  const entry = kept.entries.find((item) => item.ref.category === '写作' && item.ref.slug === '润色');
  assert.equal(entry.action, 'conflict');
  assert.ok(existsSync(target));
});

test('clean + allManaged rolls back every verified managed file, never creates or updates', async () => {
  const ws = makeFixture('all-managed');
  const prefix = 'p';
  const targets = ['claude', 'codex', 'cursor', 'openwebui'];
  const dests = {};
  for (const target of targets) {
    dests[target] = defaultDestinationRoot(target, { projectRoot: ws.project, prefix });
    const result = await runSync({ target, repositoryRoot: ws.repo, destinationRoot: dests[target], prefix, dryRun: false });
    assert.equal(result.entries.filter((entry) => entry.action === 'create').length, EXPECTED_CREATES[target], `${target} initial create`);
  }

  // One hand-edited managed file (claude), one unmarked file replacing a
  // managed file (codex), one user-written file inside the namespace (claude).
  const editedFile = path.join(dests.claude, '协作', 'handoff.md');
  writeText(editedFile, `${readText(editedFile)}\n手改：回滚时必须保留。\n`);
  const editedBytes = readText(editedFile);
  const unmarkedFile = path.join(dests.codex, 'p-协作-handoff.md');
  writeText(unmarkedFile, '# 用户手写，无 FA 标记\n');
  const mine = path.join(dests.claude, '写作', '我手写的.md');
  writeText(mine, '手写文件\n');

  // Dry-run rollback: verified files are planned as remove, the edited one as
  // conflict, nothing is created/updated/unchanged and nothing is deleted.
  const preview = await runSync({ target: 'claude', repositoryRoot: ws.repo, destinationRoot: dests.claude, prefix, clean: true, allManaged: true, dryRun: true });
  assert.equal(preview.dryRun, true);
  assert.equal(preview.applied, false);
  assert.equal(preview.entries.filter((entry) => entry.action === 'remove').length, 3);
  assert.equal(preview.entries.filter((entry) => entry.action === 'conflict').length, 1);
  assert.equal(preview.entries.length, 4, 'rollback plan has no create/update/unchanged entries');
  assert.ok(preview.entries.every((entry) => entry.action === 'remove' || entry.action === 'conflict'));
  assert.equal(preview.entries.find((entry) => entry.action === 'conflict').ref.slug, 'handoff');
  assert.ok(existsSync(path.join(dests.claude, '写作', '润色.md')), 'dry-run rollback deletes nothing');

  // Apply rollback for claude: verified files removed even though their sources
  // still exist; hand-edited and user-written files survive; nothing recreated.
  const rolled = await runSync({ target: 'claude', repositoryRoot: ws.repo, destinationRoot: dests.claude, prefix, clean: true, allManaged: true, dryRun: false });
  assert.equal(rolled.applied, true);
  assert.equal(rolled.entries.filter((entry) => entry.action === 'remove').length, 3);
  assert.equal(rolled.entries.filter((entry) => entry.action === 'conflict').length, 1);
  assert.deepEqual(listFiles(dests.claude), ['写作/我手写的.md', '协作/handoff.md'].sort());
  assert.equal(readText(editedFile), editedBytes, 'hand-edited file is preserved byte-for-byte');
  assert.equal(readText(mine), '手写文件\n');
  let manifest = JSON.parse(readText(path.join(ws.repo, SYNC_STATUS_FILENAME)));
  assert.deepEqual(Object.keys(manifest.targets.claude.files), ['协作/handoff.md'], 'only the conflicted record is kept');
  assert.equal(manifest.lastRun.clean, true);
  assert.equal(manifest.lastRun.allManaged, true);
  assert.equal(manifest.lastRun.status, 'conflict');

  // Codex rollback: unmarked replacement is a conflict and survives; the other
  // three verified files are removed.
  const codexRolled = await runSync({ target: 'codex', repositoryRoot: ws.repo, destinationRoot: dests.codex, prefix, clean: true, allManaged: true, dryRun: false });
  assert.equal(codexRolled.entries.filter((entry) => entry.action === 'remove').length, 3);
  assert.equal(codexRolled.entries.filter((entry) => entry.action === 'conflict').length, 1);
  assert.deepEqual(listFiles(dests.codex), ['p-协作-handoff.md']);
  assert.equal(readText(unmarkedFile), '# 用户手写，无 FA 标记\n');

  // Cursor and Open WebUI roll back completely; their manifest file maps are empty.
  for (const target of ['cursor', 'openwebui']) {
    const full = await runSync({ target, repositoryRoot: ws.repo, destinationRoot: dests[target], prefix, clean: true, allManaged: true, dryRun: false });
    assert.equal(full.applied, true);
    assert.equal(full.entries.filter((entry) => entry.action === 'remove').length, 4, `${target} removes all managed files`);
    assert.equal(full.entries.filter((entry) => entry.action === 'conflict').length, 0);
    assert.deepEqual(listFiles(dests[target]), [], `${target} namespace is empty after rollback`);
    manifest = JSON.parse(readText(path.join(ws.repo, SYNC_STATUS_FILENAME)));
    assert.deepEqual(manifest.targets[target].files, {}, `${target} manifest cleared`);
  }

  // Rolling back again is a no-op (nothing left to remove, no conflicts).
  const again = await runSync({ target: 'cursor', repositoryRoot: ws.repo, destinationRoot: dests.cursor, prefix, clean: true, allManaged: true, dryRun: false });
  assert.equal(again.entries.length, 0);
  assert.equal(again.applied, true);

  // allManaged without clean is ignored: a normal dry-run still plans creates.
  const geminiDest = defaultDestinationRoot('gemini', { projectRoot: ws.project, prefix });
  const notRollback = await runSync({ target: 'gemini', repositoryRoot: ws.repo, destinationRoot: geminiDest, prefix, clean: false, allManaged: true, dryRun: true });
  assert.equal(notRollback.entries.filter((entry) => entry.action === 'create').length, 4);

  // A normal apply after rollback creates fresh files again.
  const reapplied = await runSync({ target: 'cursor', repositoryRoot: ws.repo, destinationRoot: dests.cursor, prefix, dryRun: false });
  assert.equal(reapplied.entries.filter((entry) => entry.action === 'create').length, 4);
  assert.equal((await runSync({ target: 'cursor', repositoryRoot: ws.repo, destinationRoot: dests.cursor, prefix, dryRun: false })).entries.every((entry) => entry.action === 'unchanged'), true);
});

test('apply re-checks the fresh manifest digest before update or remove', async () => {
  // --- update: manifest record changed after planning -> no overwrite ---
  const ws = makeFixture('recheck-update');
  const prefix = 'p';
  const dest = defaultDestinationRoot('claude', { projectRoot: ws.project, prefix });
  const adapter = createSyncAdapter('claude');
  await runSync({ target: 'claude', repositoryRoot: ws.repo, destinationRoot: dest, prefix, dryRun: false });
  const manifestPath = path.join(ws.repo, SYNC_STATUS_FILENAME);

  const srcFile = path.join(ws.repo, '写作', '润色.md');
  writeText(srcFile, readText(srcFile).replace('保留人称与数字', '保留人称与数字（改动）'));
  const updatePlan = await adapter.plan({ repositoryRoot: ws.repo, destinationRoot: dest, prefix, dryRun: false });
  const updateEntry = updatePlan.entries.find((entry) => entry.ref.slug === '润色');
  assert.equal(updateEntry.action, 'update');
  const targetFile = updateEntry.destinationPath;
  const before = readText(targetFile);
  const manifest = JSON.parse(readText(manifestPath));
  manifest.targets.claude.files['写作/润色.md'].digest = `sha256:${'0'.repeat(64)}`;
  writeText(manifestPath, JSON.stringify(manifest, null, 2));
  const updateResult = await adapter.apply(updatePlan);
  const updated = updateResult.entries.find((entry) => entry.ref.slug === '润色');
  assert.equal(updated.action, 'conflict');
  assert.match(updated.reason, /同步清单/);
  assert.equal(readText(targetFile), before, 'stale manifest never authorises an overwrite');

  // --- remove: manifest record deleted after planning -> no deletion ---
  const ws2 = makeFixture('recheck-remove');
  const dest2 = defaultDestinationRoot('claude', { projectRoot: ws2.project, prefix });
  const adapter2 = createSyncAdapter('claude');
  await runSync({ target: 'claude', repositoryRoot: ws2.repo, destinationRoot: dest2, prefix, dryRun: false });
  unlinkSync(path.join(ws2.repo, '写作', '润色.md'));
  const removePlan = await adapter2.plan({ repositoryRoot: ws2.repo, destinationRoot: dest2, prefix, clean: true, dryRun: false });
  const removeEntry = removePlan.entries.find((entry) => entry.ref.slug === '润色');
  assert.equal(removeEntry.action, 'remove');
  const manifestPath2 = path.join(ws2.repo, SYNC_STATUS_FILENAME);
  const manifest2 = JSON.parse(readText(manifestPath2));
  delete manifest2.targets.claude.files['写作/润色.md'];
  writeText(manifestPath2, JSON.stringify(manifest2, null, 2));
  const removeResult = await adapter2.apply(removePlan);
  const blocked = removeResult.entries.find((entry) => entry.ref.slug === '润色');
  assert.equal(blocked.action, 'conflict');
  assert.match(blocked.reason, /同步清单/);
  assert.ok(existsSync(removeEntry.destinationPath), 'file is not deleted once its manifest record is gone');

  // --- remove: manifest digest changed after planning -> no deletion ---
  const ws3 = makeFixture('recheck-remove-digest');
  const dest3 = defaultDestinationRoot('claude', { projectRoot: ws3.project, prefix });
  const adapter3 = createSyncAdapter('claude');
  await runSync({ target: 'claude', repositoryRoot: ws3.repo, destinationRoot: dest3, prefix, dryRun: false });
  unlinkSync(path.join(ws3.repo, '写作', '润色.md'));
  const removePlan3 = await adapter3.plan({ repositoryRoot: ws3.repo, destinationRoot: dest3, prefix, clean: true, dryRun: false });
  const removeEntry3 = removePlan3.entries.find((entry) => entry.ref.slug === '润色');
  assert.equal(removeEntry3.action, 'remove');
  const manifestPath3 = path.join(ws3.repo, SYNC_STATUS_FILENAME);
  const manifest3 = JSON.parse(readText(manifestPath3));
  manifest3.targets.claude.files['写作/润色.md'].digest = `sha256:${'f'.repeat(64)}`;
  writeText(manifestPath3, JSON.stringify(manifest3, null, 2));
  const removeResult3 = await adapter3.apply(removePlan3);
  const blocked3 = removeResult3.entries.find((entry) => entry.ref.slug === '润色');
  assert.equal(blocked3.action, 'conflict');
  assert.match(blocked3.reason, /同步清单/);
  assert.ok(existsSync(removeEntry3.destinationPath), 'changed manifest digest cancels deletion');
});

// ---------------------------------------------------------------------------
// 15. Adapter API compatibility (plan / apply, dry-run apply, public entries)
// ---------------------------------------------------------------------------

test('createSyncAdapter keeps the original plan/apply API and result shape', async () => {
  const ws = makeFixture('adapter');
  const destinationRoot = path.join(ws.project, 'custom-dest');
  const adapter = createSyncAdapter('openwebui');
  const plan = await adapter.plan({ repositoryRoot: ws.repo, destinationRoot, prefix: 'p', dryRun: true });
  assert.equal(plan.target, 'openwebui');
  assert.equal(plan.dryRun, true);
  assert.equal(plan.destinationRoot, destinationRoot);
  assert.equal(plan.entries.length, 4);
  const preview = await adapter.apply(plan);
  assert.deepEqual(Object.keys(preview).sort(), ['applied', 'destinationRoot', 'dryRun', 'entries', 'target']);
  assert.equal(preview.applied, false);
  assert.equal(existsSync(destinationRoot), false);

  const plan2 = await adapter.plan({ repositoryRoot: ws.repo, destinationRoot, prefix: 'p', dryRun: false });
  const result = await adapter.apply(plan2);
  assert.deepEqual(Object.keys(result).sort(), ['applied', 'blocked', 'destinationRoot', 'dryRun', 'entries', 'target']);
  assert.equal(result.applied, true);
  assert.equal(result.blocked, false);
  const entryKeys = Object.keys(result.entries[0]).sort();
  assert.deepEqual(entryKeys, ['action', 'destinationPath', 'ref', 'sourceDigest', 'sourcePath']);

  await assert.rejects(() => adapter.apply({ ...plan2, target: 'codex' }), (error) => error instanceof SyncError && error.code === 'INVALID_INPUT');
  assert.throws(() => createSyncAdapter('nope'), (error) => error instanceof SyncError && error.code === 'UNSUPPORTED_TARGET');
  // A dry-run apply never creates directories even for a nested, missing root.
  const dryPlan = await adapter.plan({ repositoryRoot: ws.repo, destinationRoot: path.join(ws.project, 'missing', 'deep'), prefix: 'p', dryRun: true });
  const dryResult = await adapter.apply(dryPlan);
  assert.equal(dryResult.applied, false);
  assert.equal(existsSync(path.join(ws.project, 'missing')), false);
});
