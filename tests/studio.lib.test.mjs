/**
 * Studio frontend contract: pure helpers in public/lib.js, static asset
 * rules (palette, zero external URLs, parseable scripts) and copy tokens.
 * Temp files stay inside <project>/tmp/studio.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const STUDIO = path.join(ROOT, 'packages', 'studio');
const PUBLIC = path.join(STUDIO, 'public');

// Isolate HOME / USERPROFILE / TMP / TEMP for this test process and any child.
const RUN_DIR = path.join(ROOT, 'tmp', 'studio', `lib-${process.pid}-${Date.now().toString(36)}`);
const ISO_HOME = path.join(RUN_DIR, 'home');
const ISO_TMP = path.join(RUN_DIR, 'tmp');
mkdirSync(ISO_HOME, { recursive: true });
mkdirSync(ISO_TMP, { recursive: true });
const ORIGINAL_ENV = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, TMP: process.env.TMP, TEMP: process.env.TEMP };
process.env.HOME = ISO_HOME;
process.env.USERPROFILE = ISO_HOME;
process.env.TMP = ISO_TMP;
process.env.TEMP = ISO_TMP;

test.after(() => {
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(RUN_DIR, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 });
});

const lib = await import(pathToFileURL(path.join(PUBLIC, 'lib.js')).href);
const studioPkg = JSON.parse(readFileSync(path.join(STUDIO, 'package.json'), 'utf8'));
const indexHtml = readFileSync(path.join(PUBLIC, 'index.html'), 'utf8');
const appJs = readFileSync(path.join(PUBLIC, 'app.js'), 'utf8');
const libJs = readFileSync(path.join(PUBLIC, 'lib.js'), 'utf8');
const css = readFileSync(path.join(PUBLIC, 'studio.css'), 'utf8');

/* ------------------------------------------------------------- static contract */

test('studio package: v1.0.0, Node >= 20, zero dependencies', () => {
  assert.equal(studioPkg.name, '@fa-prompts/studio');
  assert.equal(studioPkg.version, '1.0.0');
  assert.equal(studioPkg.type, 'module');
  assert.equal(studioPkg.engines?.node, '>=20');
  assert.equal(studioPkg.dependencies, undefined, 'no runtime dependencies');
  assert.equal(studioPkg.devDependencies, undefined, 'no dev dependencies');
  assert.equal(studioPkg.exports['.'], './server.mjs');
  for (const file of ['server.mjs', 'bin.mjs', 'public/index.html', 'public/app.js', 'public/lib.js', 'public/studio.css', 'public/icon.png']) {
    assert.ok(existsSync(path.join(STUDIO, file)), `missing ${file}`);
  }
});

test('bundled icon is the frost-night A icon from design/icons', () => {
  const bundled = readFileSync(path.join(PUBLIC, 'icon.png'));
  const design = readFileSync(path.join(ROOT, 'design', 'icons', 'fa-icon-a-frost-night-256.png'));
  assert.deepEqual(bundled, design);
});

test('public assets: no external URLs, no external network', () => {
  const allowed = new Set(['http://www.w3.org/2000/svg']);
  for (const [name, text] of [['index.html', indexHtml], ['app.js', appJs], ['lib.js', libJs], ['studio.css', css]]) {
    const matches = text.match(/https?:\/\/[^\s"'<>)]+/g) ?? [];
    for (const match of matches) {
      assert.ok(allowed.has(match), `${name} references external URL ${match}`);
    }
    assert.ok(!/wss?:\/\//.test(text), `${name} must not open sockets`);
  }
  assert.ok(!/\.sendMessage\s*\(/.test(appJs), 'studio never sends messages');
  assert.ok(!/\beval\s*\(|new Function\s*\(/.test(appJs + libJs), 'no dynamic code evaluation');
  for (const match of appJs.matchAll(/api\(['"`]([^'"`$]+)/g)) {
    assert.ok(match[1].startsWith('/api/'), `api() must use local paths, got ${match[1]}`);
  }
});

test('scripts parse as ES modules (Node 20+ syntax)', () => {
  for (const file of ['public/app.js', 'public/lib.js', 'server.mjs', 'bin.mjs', 'src/handlers.mjs', 'src/sync-status.mjs']) {
    const result = spawnSync(process.execPath, ['--check', path.join(STUDIO, file)], { encoding: 'utf8', env: process.env });
    assert.equal(result.status, 0, `${file}: ${result.stderr || ''}`);
  }
});

test('CSS: hoarfrost palette only (four entity colours), dark + light tokens, responsive breakpoints', () => {
  const hexes = [...new Set((css.match(/#[0-9a-fA-F]{3,8}\b/g) ?? []).map((value) => value.toUpperCase()))].sort();
  assert.deepEqual(hexes, ['#1E2C3D', '#6F8AA6', '#C9D6E3', '#F2F6FA']);
  for (const token of ['--p0: #F2F6FA', '--p1: #C9D6E3', '--p2: #6F8AA6', '--p3: #1E2C3D']) {
    assert.ok(css.includes(token), `missing entity colour ${token}`);
  }
  assert.ok(css.includes('html[data-theme="dark"]') && css.includes('html[data-theme="light"]'), 'both themes');
  assert.ok(css.includes('@media (max-width: 1159px)') && css.includes('@media (max-width: 719px)'), 'responsive breakpoints');
  assert.ok(css.includes('prefers-reduced-motion'), 'reduced motion');
  assert.ok(css.includes(':focus-visible'), 'focus ring');
  assert.ok(css.includes('outline: 2px solid var(--ink)'), 'SPEC focus ring');
  // no fifth hue: every rgb triple must be one of the four entity colours
  const entity = new Set(['242, 246, 250', '201, 214, 227', '111, 138, 166', '30, 44, 61']);
  for (const match of css.matchAll(/rgba?\((\d+),\s*(\d+),\s*(\d+)/g)) {
    const triple = `${match[1]}, ${match[2]}, ${match[3]}`;
    assert.ok(entity.has(triple), `unexpected colour rgb(${triple}) in studio.css`);
  }
});

test('HTML: shell, dialogs, copy tokens and accessibility hooks', () => {
  assert.ok(indexHtml.includes('name="fa-studio-token" content="__FA_TOKEN__"'), 'token placeholder is injected by the server');
  assert.ok(!indexHtml.includes('__FA_TOKEN__', indexHtml.indexOf('</head>')), 'token placeholder only in head meta');
  for (const dialogId of ['dlg-vars', 'dlg-props', 'dlg-delete', 'dlg-discard', 'dlg-import', 'dlg-sync', 'dlg-structure']) {
    assert.ok(indexHtml.includes(`id="${dialogId}"`), `missing dialog ${dialogId}`);
  }
  for (const copy of [
    'FA 提示词仓',
    '搜索标题、标签或正文…',
    '仓库还是空的',
    '新建提示词',
    '导入 JSON',
    '导出 JSON',
    '变量渲染',
    '填写变量',
    '渲染并复制',
    '重新填写',
    '同名变量',
    'Claude Code',
    '查看 Markdown 目录结构',
    '{{变量:默认值}}',
    '{{DATE}}',
  ]) {
    assert.ok(indexHtml.includes(copy), `missing copy: ${copy}`);
  }
  // Copy that the controller writes at runtime.
  for (const copy of ['复制全文', '已填入模板', '没有找到匹配的提示词', '保存被拦下 · 文件已在外部修改', '导入完成', '已复制全文', '只复制到剪贴板，不会自动发送，也不会改动仓库里的文件。']) {
    assert.ok(appJs.includes(copy), `missing runtime copy: ${copy}`);
  }
  assert.ok(indexHtml.includes('class="skip-link"'), 'skip link');
  assert.ok(indexHtml.includes('lang="zh-CN"'), 'zh-CN document language');
  for (const fn of ['renderMarkdown', 'buildSegments', 'highlightHtml', 'validateSegment', 'syncRowText']) {
    assert.ok(libJs.includes(`export function ${fn}`), `lib.js exports ${fn}`);
  }
});

/* ------------------------------------------------------------------ markdown */

test('renderMarkdown: headings, emphasis, code, placeholders, lists, quotes, tables', () => {
  assert.equal(lib.renderMarkdown(''), '');
  assert.equal(lib.renderMarkdown('   \n\n'), '');
  assert.equal(lib.renderMarkdown('# 标题'), '<h1>标题</h1>');
  assert.equal(lib.renderMarkdown('### 三级 **加粗**'), '<h3>三级 <strong>加粗</strong></h3>');
  assert.equal(lib.renderMarkdown('第一行\n第二行'), '<p>第一行<br>第二行</p>');
  assert.equal(lib.renderMarkdown('用 `{{变量}}` 原样保留'), '<p>用 <code>{{变量}}</code> 原样保留</p>');
  assert.equal(lib.renderMarkdown('语气保持{{语气:自然克制}}。'), '<p>语气保持<span class="ph">{{语气:自然克制}}</span>。</p>');
  assert.equal(lib.renderMarkdown('*斜体* 和 ~~删除~~ 和 __粗__'), '<p><em>斜体</em> 和 <del>删除</del> 和 <strong>粗</strong></p>');
  assert.equal(lib.renderMarkdown('---'), '<hr>');
  assert.equal(lib.renderMarkdown('> 引用一行'), '<blockquote><p>引用一行</p></blockquote>');

  const code = lib.renderMarkdown('```js\nconst a = 1 < 2;\n{{变量}}\n```');
  assert.equal(code, '<pre><code class="lang-js">const a = 1 &lt; 2;\n{{变量}}</code></pre>');

  const list = lib.renderMarkdown('- 一\n- 二\n  - 子项\n- 三');
  assert.ok(list.startsWith('<ul><li>'), list);
  assert.ok(list.includes('<span class="li-text">一</span>'), list);
  assert.ok(list.includes('<ul><li><span class="li-text">子项</span></li></ul>'), list);

  const ordered = lib.renderMarkdown('3. 丙\n4. 丁');
  assert.equal(ordered, '<ol start="3"><li><span class="li-text">丙</span></li><li><span class="li-text">丁</span></li></ol>');

  const tasks = lib.renderMarkdown('- [x] 已完成\n- [ ] 待办');
  assert.ok(tasks.includes('class="task"') && tasks.includes('task-box on') && tasks.includes('task-box"'), tasks);
  assert.ok(tasks.includes('<span class="li-text">已完成</span>'), tasks);

  const table = lib.renderMarkdown('| 名称 | 数量 |\n| --- | ---: |\n| 甲 | 2 |');
  assert.ok(table.includes('<table><thead><tr><th>名称</th><th style="text-align:right">数量</th></tr></thead>'), table);
  assert.ok(table.includes('<td>甲</td><td style="text-align:right">2</td>'), table);
});

test('renderMarkdown: raw HTML is shown as text and unsafe links are not clickable', () => {
  const xss = lib.renderMarkdown('<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>');
  assert.ok(!xss.includes('<script'), xss);
  assert.ok(!xss.includes('<img'), xss);
  assert.ok(xss.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), xss);

  const js = lib.renderMarkdown('[点我](javascript:alert(1))');
  assert.ok(!js.includes('href='), js);
  assert.ok(js.includes('点我'), js);

  const data = lib.renderMarkdown('[x](data:text/html,<script>alert(1)</script>)');
  assert.ok(!data.includes('href='), data);

  const safe = lib.renderMarkdown('[文档](https://example.com/a?x=1&y=2)');
  assert.ok(safe.includes('href="https://example.com/a?x=1&amp;y=2"'), safe);
  assert.ok(safe.includes('target="_blank"') && safe.includes('rel="noopener noreferrer"'), safe);

  const quoteBreak = lib.renderMarkdown('[x](https://example.com/"onmouseover="alert(1))');
  assert.ok(!/href="[^"]*"\s*onmouseover/.test(quoteBreak), quoteBreak);
  assert.ok(quoteBreak.includes('&quot;onmouseover=&quot;'), quoteBreak);

  const boldXss = lib.renderMarkdown('**<b onclick=x>粗</b>**');
  assert.ok(!boldXss.includes('<b '), boldXss);
  assert.ok(boldXss.includes('&lt;b onclick=x&gt;粗&lt;/b&gt;'), boldXss);

  const image = lib.renderMarkdown('![示意图](https://example.com/a.png)');
  assert.ok(!image.includes('<img'), image);
  assert.ok(image.includes('md-img') && image.includes('图片：示意图'), image);
});

/* ------------------------------------------------------------------- helpers */

test('highlightHtml escapes text and marks every term (longest first, case-insensitive)', () => {
  assert.equal(lib.highlightHtml('a<b>c', []), 'a&lt;b&gt;c');
  const out = lib.highlightHtml('Writing 写作，writing again', ['writing', '写作']);
  assert.equal(out, '<mark class="hl">Writing</mark> <mark class="hl">写作</mark>，<mark class="hl">writing</mark> again');
  assert.equal(lib.highlightHtml('abc', ['ab', 'a']), '<mark class="hl">ab</mark>c');
  assert.equal(lib.highlightHtml('<x>', ['x']), '&lt;<mark class="hl">x</mark>&gt;');
});

test('buildSegments mirrors core render: segments concatenate to rendered text', () => {
  const body = '面向{{受众}}，{{DATE}} 前完成；再提醒{{受众}}：语气{{语气:温和}}。{{未知}}';
  const resolved = [
    { name: '受众', value: '新同学', source: 'input', count: 2 },
    { name: 'DATE', value: '2026-01-02', source: 'input', count: 1 },
    { name: '语气', value: '温和', source: 'default', count: 1 },
  ];
  const segments = lib.buildSegments(body, resolved);
  assert.equal(
    lib.segmentsToText(segments),
    '面向新同学，2026-01-02 前完成；再提醒新同学：语气温和。{{未知}}',
  );
  assert.deepEqual(segments.filter((segment) => segment.type === 'value').map((segment) => segment.text), ['新同学', '2026-01-02', '新同学', '温和']);
  const empty = lib.buildSegments('A{{可选}}B', [{ name: '可选', value: '', source: 'input', count: 1 }]);
  assert.equal(lib.segmentsToText(empty), 'AB');
  assert.equal(empty[1].filled, false);
  assert.deepEqual(lib.buildSegments('{{}}纯文本', resolved), [{ type: 'text', text: '{{}}纯文本' }]);
});

test('countPlaceholders / charCount / excerptOf / formatCount / shortRev / formatTime', () => {
  const info = lib.countPlaceholders('{{a}} {{b:1}} {{a}} {{}} {{c}}');
  assert.deepEqual(info.counts, { a: 2, b: 1, c: 1 });
  assert.equal(info.total, 4);
  assert.deepEqual(info.names, ['a', 'b', 'c']);
  assert.equal(lib.charCount('你好 世界\n！'), 5);
  assert.equal(lib.charCount(''), 0);
  assert.equal(lib.excerptOf('a\n\n b   c', 96), 'a b c');
  assert.equal(lib.excerptOf('一二三四五六', 4), '一二三四…');
  assert.equal(lib.formatCount(1280), '1,280');
  assert.equal(lib.formatCount(0), '0');
  assert.equal(lib.shortRev('sha256:abcdef0123456789'), 'abcdef01');
  assert.equal(lib.shortRev('rev-x'), 'rev-x');
  assert.equal(lib.formatTime(''), '—');
  assert.equal(lib.formatTime('not-a-date'), '—');
  assert.match(lib.formatTime('2026-12-26T11:42:03.000Z'), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
});

test('searchTerms / stripPrefixQuery understand the command prefix', () => {
  assert.equal(lib.stripPrefixQuery('fa:写作 润色', 'fa'), '写作 润色');
  assert.equal(lib.stripPrefixQuery('/fa：写作 润色', 'fa'), '写作 润色');
  assert.equal(lib.stripPrefixQuery('FA:写作', 'fa'), '写作');
  assert.equal(lib.stripPrefixQuery('写作 fa:x', 'fa'), '写作 fa:x');
  assert.equal(lib.stripPrefixQuery('pp:写作', 'fa'), 'pp:写作');
  assert.deepEqual(lib.searchTerms('fa:润色  段落', 'fa'), ['润色', '段落']);
  assert.deepEqual(lib.searchTerms('  ', 'fa'), []);
});

test('parseTags splits on commas and dedupes', () => {
  assert.deepEqual(lib.parseTags('润色, 常用，润色、 editing;  '), ['润色', '常用', 'editing']);
  assert.deepEqual(lib.parseTags(''), []);
});

test('validateSegment mirrors core rules for category / slug', () => {
  assert.equal(lib.validateSegment('润色').ok, true);
  assert.equal(lib.validateSegment('brief').ok, true);
  assert.equal(lib.validateSegment('v1.2-beta_x').ok, true);
  for (const bad of ['', ' 前后 ', 'a/b', 'a\\b', 'a:b', 'a*b', 'a?b', 'a"b', 'a<b', 'a>b', 'a|b', '.', '..', '.hidden', 'a.', 'CON', 'nul', 'com1', 'LPT9.txt', 'tab\there']) {
    const result = lib.validateSegment(bad, '短名');
    assert.equal(result.ok, false, `expected "${bad}" to be rejected`);
    assert.ok(typeof result.message === 'string' && result.message.length > 0);
  }
});

test('sync copy: row text and dot state for the seven targets', () => {
  const synced = { id: 'claude', state: 'synced', count: 12, hint: '/fa:分类:短名' };
  assert.equal(lib.syncRowText(synced), '已同步 12 条 · /fa:分类:短名');
  assert.equal(lib.syncDotOn(synced), true);
  assert.equal(lib.syncRowText({ id: 'claude', state: 'idle', count: 0, hint: '/pp:分类:短名' }), '尚未同步 · /pp:分类:短名');
  assert.equal(lib.syncDotOn({ id: 'claude', state: 'idle' }), false);
  assert.equal(lib.syncRowText({ id: 'codex', state: 'synced', count: 12, hint: 'fa-分类-短名.md' }), '已同步 12 条 · fa-分类-短名.md');
  assert.equal(lib.syncRowText({ id: 'cursor', state: 'detected', count: 3, hint: '/fa-分类-短名' }), '检测到 3 个文件 · 尚无同步记录');
  assert.equal(lib.syncRowText({ id: 'gemini', state: 'idle', count: 0, hint: '/fa:分类:短名 · 拼音' }), '尚未同步 · /fa:分类:短名 · 拼音');
  assert.equal(lib.syncRowText({ id: 'opencode', state: 'idle', count: 0, hint: '/fa/分类/短名' }), '尚未同步 · /fa/分类/短名');
  assert.equal(lib.syncRowText({ id: 'skill', state: 'idle', count: 0, hint: 'fa-分类-短名 · 仅 skill 标签' }), '尚未同步 · fa-分类-短名 · 仅 skill 标签');
  assert.equal(lib.syncRowText({ id: 'openwebui', state: 'synced', count: 2, hint: 'fa-分类-短名.json' }), '已同步 2 条 · fa-分类-短名.json');
  assert.equal(lib.syncRowText({ id: 'codex', state: 'blocked', count: 0, hint: 'fa-分类-短名.md' }), '目标目录是链接 · 已忽略');
  assert.equal(lib.syncRowText({ id: 'codex', state: 'error', count: 0, hint: 'fa-分类-短名.md' }), '同步记录不可读 · 检查 .fa-sync.json');
  // Nothing from the old placeholder layout may survive.
  assert.ok(!appJs.includes('预留扩展位'), 'cursor placeholder copy is gone');
  assert.ok(!appJs.includes('已就绪'), 'MCP copy never claims a running/ready server');
  assert.ok(appJs.includes('本次未检测其运行状态'), 'MCP copy states runtime status is not checked');
  // Screenshot-safe local paths: the full repo root only goes into title attributes.
  assert.ok(!appJs.includes("addFact('仓库目录', state.repo.root"), 'repo root is not rendered as visible text');
  assert.ok(appJs.includes('repoDirFact.title = repoRootText'), 'repo root is kept in the title tooltip');
  assert.ok(appJs.includes('dirEl.title = target.destinationRoot'), 'sync destination full path is kept in the title tooltip');
  assert.ok(!css.includes('reserved'));
});
