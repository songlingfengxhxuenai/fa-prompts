import test from 'node:test';
import assert from 'node:assert/strict';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FA_EXPORT_FORMAT,
  FA_EXPORT_VERSION,
  FaError,
  openRepo,
  render,
  variables,
} from '../packages/core/src/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP_ROOT = path.join(ROOT, 'tmp', 'core-tests');
mkdirSync(TMP_ROOT, { recursive: true });

function makeTempRepo(t, prefix = 'repo-') {
  const dir = mkdtempSync(path.join(TMP_ROOT, prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeDoc(category, slug, overrides = {}) {
  return {
    ref: { category, slug },
    frontmatter: {
      title: overrides.title ?? `${category}-${slug}`,
      slug,
      category,
      tags: overrides.tags ?? ['测试'],
      description: overrides.description ?? '测试用途',
      pinned: overrides.pinned ?? false,
      variables: overrides.variables ?? [],
    },
    body: overrides.body ?? '正文内容',
    relativePath: `${category}/${slug}.md`,
  };
}

function isFaError(code, predicate = () => true) {
  return (error) => {
    assert.ok(error instanceof FaError, `expected FaError, got ${error?.name}: ${error?.message}`);
    assert.equal(error.code, code);
    return predicate(error);
  };
}

test('中文仓读写往返、BOM/CRLF 外部编辑、列表检索与校验', async (t) => {
  const dir = makeTempRepo(t);
  const repo = openRepo(dir);

  assert.equal(repo.root, dir);
  assert.deepEqual(await repo.validate(), { ok: true, promptCount: 0, issues: [] });

  const shortenBody = '请把下文压缩到 {{字数}} 字以内，保留数字与原意。\n\n第二段。\n';
  const shorten = await repo.write(
    makeDoc('写作', '精简', {
      title: '精简段落',
      tags: ['改写', '精简'],
      description: '压缩篇幅，保留数字与原意',
      pinned: true,
      variables: [{ name: '字数', required: true }],
      body: shortenBody,
    }),
    { mode: 'create' },
  );
  assert.equal(shorten.created, true);
  assert.match(shorten.revision, /^sha256:[0-9a-f]{64}$/);

  await repo.write(
    makeDoc('写作', '扩写', {
      title: '扩写段落',
      tags: ['改写'],
      description: '补充细节',
      body: '请扩写：{{主题}}',
      variables: [{ name: '主题' }],
    }),
    { mode: 'create' },
  );
  await repo.write(
    makeDoc('编程', '代码审查', {
      title: '代码审查清单',
      tags: ['代码', '审查'],
      description: '逐项检查代码',
      body: '请审查 {{语言}} 代码，重点关注 {{语言}} 的边界条件。',
      variables: [{ name: '语言' }],
    }),
    { mode: 'create' },
  );

  const records = await repo.list();
  assert.equal(records.length, 3);
  assert.equal(records[0].frontmatter.pinned, true);
  const record = records.find((item) => item.ref.category === '写作' && item.ref.slug === '精简');
  assert.ok(record);
  assert.equal(record.relativePath, '写作/精简.md');
  assert.equal(record.frontmatter.title, '精简段落');
  assert.deepEqual(record.frontmatter.tags, ['改写', '精简']);
  assert.deepEqual(record.frontmatter.variables, [{ name: '字数', required: true }]);
  assert.equal(record.body, shortenBody);
  assert.match(record.revision, /^sha256:[0-9a-f]{64}$/);

  const readBack = await repo.read({ category: '写作', slug: '精简' });
  assert.deepEqual(readBack, record);

  const searchTitle = await repo.search({ text: '精简' });
  assert.equal(searchTitle.items[0].ref.slug, '精简');
  assert.equal(searchTitle.total, 1);
  assert.deepEqual(searchTitle.items[0].variables, ['字数']);

  const searchTag = await repo.search({ category: '写作', tags: ['改写'] });
  assert.equal(searchTag.total, 2);
  const searchBody = await repo.search({ text: '第二段' });
  assert.equal(searchBody.items[0].ref.slug, '精简');
  const searchCode = await repo.search({ text: '审查 代码' });
  assert.equal(searchCode.items[0].ref.slug, '代码审查');

  const status = await repo.status();
  assert.equal(status.promptCount, 3);
  assert.equal(status.repositoryPath, dir);
  const index = await repo.index();
  assert.equal(index.prompts.length, 3);
  assert.deepEqual(
    index.categories.map((category) => [category.name, category.promptCount]),
    [['写作', 2], ['编程', 1]],
  );

  // External Git-style edit: BOM + CRLF, block folded description, flow tags, block sequence.
  const externalDir = path.join(dir, '外部');
  mkdirSync(externalDir);
  const externalText =
    '\uFEFF---\r\n' +
    'title: 手写提示\r\n' +
    'slug: 手写\r\n' +
    'category: 外部\r\n' +
    'tags: [手写, 外部]\r\n' +
    'description: >-\r\n' +
    '  多行\r\n' +
    '  描述\r\n' +
    'pinned: false\r\n' +
    'variables:\r\n' +
    '  - name: 名字\r\n' +
    '    required: true\r\n' +
    '---\r\n' +
    '你好，{{名字}}！\r\n第二行';
  writeFileSync(path.join(externalDir, '手写.md'), Buffer.from(externalText, 'utf8'));

  const withExternal = await repo.list();
  assert.equal(withExternal.length, 4);
  const external = await repo.read({ category: '外部', slug: '手写' });
  assert.equal(external.frontmatter.description, '多行 描述');
  assert.deepEqual(external.frontmatter.tags, ['手写', '外部']);
  assert.deepEqual(external.frontmatter.variables, [{ name: '名字', required: true }]);
  assert.equal(external.body, '你好，{{名字}}！\r\n第二行');

  const report = await repo.validate();
  assert.equal(report.ok, true);
  assert.equal(report.promptCount, 4);
  assert.deepEqual(report.issues, []);
});

test('变量去重、单次替换、缺值与声明冲突', () => {
  assert.deepEqual(variables('{{字数}} {{语气}} {{字数}} {{ 空格 }} {{}}'), ['字数', '语气', '空格']);
  assert.deepEqual(variables('没有变量'), []);

  const body = '请把 {{主题}} 写成 {{字数}} 字，保留 {{主题}}。';
  const values = { 主题: '$& {{字数}} 第一行\n第二行', 字数: '100' };
  assert.equal(
    render(body, values),
    '请把 $& {{字数}} 第一行\n第二行 写成 100 字，保留 $& {{字数}} 第一行\n第二行。',
  );

  assert.throws(() => render('你好 {{名字}}', {}), isFaError('VALIDATION_FAILED'));
  assert.throws(() => render('你好 {{名字}}', { 名字: '   ' }), isFaError('VALIDATION_FAILED'));
  assert.throws(() => render('你好 {{名字}}', { 名字: 123 }), isFaError('INVALID_INPUT'));

  const optionalSpecs = [
    { name: 'a', required: true },
    { name: 'b', required: false, defaultValue: '默认值' },
  ];
  assert.equal(render('{{a}}|{{b}}', { a: 'x' }, optionalSpecs), 'x|默认值');
  assert.equal(render('{{a}}|{{b}}', { a: 'x', b: '  ' }, optionalSpecs), 'x|  ');

  assert.equal(render('{{a}}', { a: 'x' }, [{ name: 'a' }, { name: 'a' }]), 'x');
  assert.throws(
    () =>
      render('{{a}}', { a: 'x' }, [
        { name: 'a', required: true },
        { name: 'a', required: false },
      ]),
    isFaError('VALIDATION_FAILED'),
  );
});

test('独占新建、版本保护、外部编辑、删除与跨平台命名保护', async (t) => {
  const dir = makeTempRepo(t);
  const repo = openRepo(dir);
  const created = await repo.write(makeDoc('写作', 'shorten', { body: '旧内容' }), { mode: 'create' });
  assert.equal(created.created, true);

  await assert.rejects(() => repo.write(makeDoc('写作', 'shorten'), { mode: 'create' }), isFaError('CONFLICT'));
  await assert.rejects(() => repo.write(makeDoc('写作', 'Shorten'), { mode: 'create' }), isFaError('CONFLICT'));
  // First category write succeeds; a differently-cased category must collide.
  await repo.write(makeDoc('Writing', 'first'), { mode: 'create' });
  await assert.rejects(() => repo.write(makeDoc('writing', 'second'), { mode: 'create' }), isFaError('CONFLICT'));

  for (const bad of [
    { category: '../evil', slug: 'x' },
    { category: '写作', slug: 'a/b' },
    { category: '写作', slug: 'a\\b' },
    { category: '写作', slug: 'CON' },
    { category: '写作', slug: 'trail.' },
    { category: '写作', slug: 'trail ' },
    { category: '写作', slug: '..' },
  ]) {
    await assert.rejects(() => repo.write(makeDoc(bad.category, bad.slug), { mode: 'create' }), isFaError('INVALID_INPUT'));
  }
  assert.equal(existsSync(path.join(dir, 'evil')), false);

  const filePath = path.join(dir, '写作', 'shorten.md');
  const before = readFileSync(filePath, 'utf8');
  await assert.rejects(
    () => repo.write(makeDoc('写作', 'shorten', { body: '不应写入' }), { mode: 'update', expectedRevision: 'sha256:wrong' }),
    isFaError('CONFLICT'),
  );
  assert.equal(readFileSync(filePath, 'utf8'), before);

  const updated = await repo.write(
    makeDoc('写作', 'shorten', { body: '新内容 {{主题}}', variables: [{ name: '主题' }] }),
    { mode: 'update', expectedRevision: created.revision },
  );
  assert.equal(updated.created, false);
  assert.notEqual(updated.revision, created.revision);
  assert.equal((await repo.read({ category: '写作', slug: 'shorten' })).body, '新内容 {{主题}}');

  // Simulate an external Git checkout/edit; the old revision must be rejected.
  const externalText = before.replace('旧内容', '外部编辑内容');
  writeFileSync(filePath, externalText, 'utf8');
  await assert.rejects(
    () => repo.write(makeDoc('写作', 'shorten', { body: '覆盖外部编辑' }), { mode: 'update', expectedRevision: updated.revision }),
    isFaError('CONFLICT'),
  );
  const externallyEdited = await repo.read({ category: '写作', slug: 'shorten' });
  assert.equal(externallyEdited.body, '外部编辑内容');
  assert.notEqual(externallyEdited.revision, updated.revision);

  await assert.rejects(
    () => repo.remove({ category: '写作', slug: 'shorten' }, { expectedRevision: updated.revision }),
    isFaError('CONFLICT'),
  );
  await repo.remove({ category: '写作', slug: 'shorten' }, { expectedRevision: externallyEdited.revision });
  await assert.rejects(() => repo.read({ category: '写作', slug: 'shorten' }), isFaError('NOT_FOUND'));
  await assert.rejects(() => repo.remove({ category: '写作', slug: 'shorten' }, { expectedRevision: 'x' }), isFaError('NOT_FOUND'));

  const recreated = await repo.write(makeDoc('写作', 'shorten', { body: '重新创建' }), { mode: 'create' });
  assert.equal(recreated.created, true);
  await assert.rejects(() => repo.write(makeDoc('写作', 'shorten', { body: 'x' }), { mode: 'update', expectedRevision: 'sha256:missing' }), isFaError('CONFLICT'));
  await assert.rejects(() => repo.write(makeDoc('写作', '不存在', { body: 'x' }), { mode: 'update', expectedRevision: 'sha256:missing' }), isFaError('NOT_FOUND'));
});

test('坏文件隔离与校验诊断（YAML/标签/别名/重复键/路径/编码）', async (t) => {
  const dir = makeTempRepo(t);
  const repo = openRepo(dir);
  await repo.write(makeDoc('写作', '好', { title: '好提示' }), { mode: 'create' });

  const writeRaw = (category, filename, content) => {
    mkdirSync(path.join(dir, category), { recursive: true });
    writeFileSync(path.join(dir, category, filename), content);
  };
  writeRaw('坏', 'yaml.md', '---\ntitle: [unclosed\nslug: yaml\ncategory: 坏\n---\n正文');
  writeRaw('坏', 'anchor.md', '---\ntitle: &a 别名\nslug: anchor\ncategory: 坏\n---\n正文');
  writeRaw('坏', 'alias.md', '---\ntitle: *a\nslug: alias\ncategory: 坏\n---\n正文');
  writeRaw('坏', 'tag.md', '---\ntitle: !custom 值\nslug: tag\ncategory: 坏\n---\n正文');
  writeRaw('坏', 'dup.md', '---\ntitle: 一\ntitle: 二\nslug: dup\ncategory: 坏\n---\n正文');
  writeRaw('坏', 'mismatch.md', '---\ntitle: 路径不符\nslug: other\ncategory: 坏\n---\n正文');
  writeRaw('坏', 'unknown.md', '---\ntitle: 未知字段\nslug: unknown\ncategory: 坏\nauthor: me\n---\n正文');
  writeRaw('坏', 'badutf.md', Buffer.from([0x2d, 0x2d, 0x2d, 0x0a, 0xff, 0xfe, 0x0a]));
  writeRaw('坏', 'conflictvars.md', '---\ntitle: 声明冲突\nslug: conflictvars\ncategory: 坏\nvariables:\n  - name: a\n    required: true\n  - name: a\n    required: false\n---\n{{a}}');

  // NFC/NFD duplicate slugs collide after Unicode normalization.
  writeRaw('写作', 'e\u0301.md', '---\ntitle: NFD\nslug: "e\u0301"\ncategory: 写作\n---\n正文');
  writeRaw('写作', 'é.md', '---\ntitle: NFC\nslug: "é"\ncategory: 写作\n---\n正文');

  const report = await repo.validate();
  assert.equal(report.ok, false);
  // One valid prompt plus the first (NFD) copy of the duplicate pair.
  assert.equal(report.promptCount, 2);
  const byPath = new Map();
  for (const issue of report.issues) {
    if (!byPath.has(issue.path)) byPath.set(issue.path, []);
    byPath.get(issue.path).push(issue.code);
  }
  assert.ok(byPath.get('坏/yaml.md').includes('INVALID_YAML'));
  assert.ok(byPath.get('坏/anchor.md').includes('UNSUPPORTED_YAML'));
  assert.ok(byPath.get('坏/alias.md').includes('UNSUPPORTED_YAML'));
  assert.ok(byPath.get('坏/tag.md').includes('UNSUPPORTED_YAML'));
  assert.ok(byPath.get('坏/dup.md').includes('INVALID_YAML'));
  assert.ok(byPath.get('坏/mismatch.md').includes('PATH_MISMATCH'));
  assert.ok(byPath.get('坏/unknown.md').includes('UNKNOWN_FIELD'));
  assert.ok(byPath.get('坏/badutf.md').includes('INVALID_UTF8'));
  assert.ok(byPath.get('坏/conflictvars.md').includes('VARIABLE_DECLARATION_CONFLICT'));
  const writingFiles = readdirSync(path.join(dir, '写作'));
  if (writingFiles.includes('e\u0301.md') && writingFiles.includes('é.md')) {
    // Filesystems that preserve both normalization forms expose the duplicate.
    assert.ok(byPath.get('写作/é.md').includes('DUPLICATE_REF'));
  }

  const list = await repo.list();
  assert.equal(list.length, 2);
  assert.deepEqual(list.map((item) => item.ref.slug).sort(), ['好', 'é'].sort());
  assert.equal((await repo.read({ category: '写作', slug: '好' })).frontmatter.title, '好提示');
});

test('拒绝符号链接与目录联接，不跟随到仓外', async (t) => {
  const dir = makeTempRepo(t);
  const outside = makeTempRepo(t, 'outside-');
  writeFileSync(path.join(outside, 'secret.md'), '---\ntitle: 秘密\nslug: secret\ncategory: 链接分类\n---\n仓外内容');

  const repo = openRepo(dir);
  await repo.write(makeDoc('写作', '正常'), { mode: 'create' });

  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const linkCategory = path.join(dir, '链接分类');
  symlinkSync(outside, linkCategory, linkType);
  assert.equal(lstatSync(linkCategory).isSymbolicLink(), true);

  const report = await repo.validate();
  assert.equal(report.ok, false);
  assert.equal(report.promptCount, 1);
  assert.ok(report.issues.some((issue) => issue.path === '链接分类' && issue.code === 'UNSAFE_PATH'));
  assert.equal((await repo.list()).length, 1);
  await assert.rejects(() => repo.read({ category: '链接分类', slug: 'secret' }), isFaError('UNSAFE_PATH'));
  await assert.rejects(() => repo.write(makeDoc('链接分类', 'evil'), { mode: 'create' }), isFaError('UNSAFE_PATH'));
  assert.equal(existsSync(path.join(outside, 'evil.md')), false);

  const linkedRoot = path.join(TMP_ROOT, `root-link-${process.pid}-${Date.now()}`);
  t.after(() => rmSync(linkedRoot, { recursive: true, force: true }));
  symlinkSync(dir, linkedRoot, linkType);
  assert.throws(() => openRepo(linkedRoot), isFaError('UNSAFE_PATH'));
});

test('导入导出往返、冲突预览默认跳过、包内重复/错误与快照复检', async (t) => {
  const dirA = makeTempRepo(t, 'export-');
  const dirB = makeTempRepo(t, 'import-');
  const repoA = openRepo(dirA);
  const repoB = openRepo(dirB);

  await repoA.write(
    makeDoc('写作', '精简', {
      title: '精简段落',
      tags: ['改写', '精简'],
      pinned: true,
      variables: [{ name: '字数', required: true }],
      body: '压缩到 {{字数}} 字。',
    }),
    { mode: 'create' },
  );
  await repoA.write(makeDoc('编程', '审查', { title: '审查清单', body: '审查 {{语言}} 代码。', variables: [{ name: '语言' }] }), { mode: 'create' });

  const bundle = await repoA.exportAll();
  assert.equal(bundle.format, FA_EXPORT_FORMAT);
  assert.equal(bundle.version, FA_EXPORT_VERSION);
  assert.equal(typeof bundle.exportedAt, 'string');
  assert.equal(bundle.prompts.length, 2);
  for (const prompt of bundle.prompts) {
    assert.deepEqual(Object.keys(prompt).sort(), ['body', 'frontmatter', 'ref', 'relativePath']);
  }

  const preview = await repoB.previewImport(bundle);
  assert.equal(preview.additions.length, 2);
  assert.equal(preview.conflicts.length, 0);
  assert.equal(preview.duplicates.length, 0);
  assert.equal(preview.invalid.length, 0);
  const applied = await repoB.applyImport(bundle, preview);
  assert.equal(applied.imported.length, 2);
  assert.equal(applied.overwritten.length, 0);
  assert.equal(applied.conflicts.length, 0);
  assert.deepEqual((await repoB.exportAll()).prompts, bundle.prompts);

  // Existing repo now has both prompts. Build a bundle with conflict, addition, duplicate and error.
  const existing = bundle.prompts.find((prompt) => prompt.ref.slug === '精简');
  const newDoc = makeDoc('写作', '新增', { title: '新增提示', body: '新正文' });
  const invalidDoc = makeDoc('写作', '坏路径', { title: '坏路径' });
  invalidDoc.relativePath = '写作/别的路径.md';

  const mixed = {
    format: FA_EXPORT_FORMAT,
    version: FA_EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    prompts: [
      { ...existing, body: '导入包里的新正文' },
      newDoc,
      newDoc,
      invalidDoc,
    ],
  };
  const mixedPreview = await repoB.previewImport(mixed);
  assert.equal(mixedPreview.additions.length, 1);
  assert.equal(mixedPreview.conflicts.length, 1);
  assert.equal(mixedPreview.duplicates.length, 1);
  assert.equal(mixedPreview.invalid.length, 1);
  assert.equal(mixedPreview.invalid[0].code, 'INVALID_INPUT');
  assert.equal(mixedPreview.conflicts[0].ref.slug, '精简');

  const mixedApplied = await repoB.applyImport(mixed, mixedPreview);
  assert.deepEqual(mixedApplied.imported.map((ref) => ref.slug), ['新增']);
  assert.deepEqual(mixedApplied.overwritten, []);
  assert.deepEqual(mixedApplied.conflicts.map((ref) => ref.slug), ['精简']);
  assert.equal(mixedApplied.skipped.length, 2);
  assert.equal((await repoB.read({ category: '写作', slug: '精简' })).body, '压缩到 {{字数}} 字。');
  assert.equal((await repoB.read({ category: '写作', slug: '新增' })).body, '新正文');

  // Unknown version/format are rejected outright.
  await assert.rejects(() => repoB.previewImport({ ...bundle, version: 2 }), isFaError('INVALID_INPUT'));
  await assert.rejects(() => repoB.previewImport({ ...bundle, format: 'other' }), isFaError('INVALID_INPUT'));

  // Overwrite policy is opt-in; default remains skip.
  const overwritePreview = await repoB.previewImport(mixed);
  const overwritten = await repoB.applyImport(mixed, overwritePreview, { conflictPolicy: 'overwrite' });
  assert.deepEqual(overwritten.overwritten.map((ref) => ref.slug), ['精简', '新增']);
  assert.equal((await repoB.read({ category: '写作', slug: '精简' })).body, '导入包里的新正文');
  assert.equal((await repoB.read({ category: '写作', slug: '新增' })).body, '新正文');

  // Preview becomes stale after an external edit.
  const laterDoc = makeDoc('写作', '后来', { title: '后来的提示', body: '后来正文' });
  const laterBundle = {
    format: FA_EXPORT_FORMAT,
    version: FA_EXPORT_VERSION,
    exportedAt: new Date().toISOString(),
    prompts: [laterDoc],
  };
  const stalePreview = await repoB.previewImport(laterBundle);
  writeFileSync(
    path.join(dirB, '写作', '外部新增.md'),
    '---\ntitle: 外部新增\nslug: 外部新增\ncategory: 写作\n---\n外部编辑',
    'utf8',
  );
  await assert.rejects(() => repoB.applyImport(laterBundle, stalePreview), isFaError('CONFLICT'));
  assert.equal(existsSync(path.join(dirB, '写作', '后来.md')), false);
});
