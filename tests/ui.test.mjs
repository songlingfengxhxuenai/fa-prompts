import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
// All temporary profiles and scripts stay under the project's own tmp/plugin directory.
const TMP_ROOT = path.join(root, 'tmp', 'plugin');
mkdirSync(TMP_ROOT, { recursive: true });
const pagePath = path.join(root, 'packages/cindy/plugin/ui/page.html');
const page = readFileSync(pagePath, 'utf8');

/* ============================================================ static checks */

test('page.html: static contract of the FA workspace view', () => {
  assert.ok(page.length > 20000, 'page should be the full FA UI, not the scaffold');
  assert.ok(!/\.sendMessage\s*\(/.test(page), 'must never send messages');
  assert.ok(!/https?:\/\/(?!www\.w3\.org)/.test(page), 'no external URLs');
  assert.ok(!page.includes('save_record'), 'no legacy form API');
  assert.ok(!page.includes('startForm('), 'no legacy form API');
  assert.ok(!/send/i.test(page.match(/callServerTool\(\{[^}]*name:\s*'([^']+)'/g)?.join(' ') || ''), 'only fa_ui / cindy.ui.draft tools');
  for (const tool of ["'fa_ui'", "'cindy.ui.draft'"]) assert.ok(page.includes(tool), 'tool ' + tool);
  for (const op of ["op: 'list'", "op: 'save'", "op: 'remove'", "op: 'category'", "op: 'export'", "op: 'preview'", "op: 'import'"]) {
    assert.ok(page.includes(op), 'missing op ' + op);
  }
  assert.ok(page.includes("reload('pick')") && page.includes("reload('refresh')"), 'pick/refresh ops');
  assert.ok(page.includes('expectedRoot: S.root'), 'writes must carry expectedRoot');
  assert.ok(page.includes("op: 'set-prefix'"), 'prefix setting op');
  assert.ok(page.includes("version: '1.0.0'"), 'client version 1.0.0');
  assert.ok(page.includes("mode: 'append'"), 'default append');
  assert.ok(page.includes("mode: 'replace'"), 'explicit replace');
  assert.ok(page.includes('sessionId'), 'scope detection via sessionId');
  assert.ok(page.includes('#F2F6FA') && page.includes('#1E2C3D'), 'Hoarfrost Silver palette');
  assert.ok(/data-theme="dark"|\[data-theme="dark"\]/.test(page), 'dark theme tokens');
  // Inline module script must parse as an ES module.
  const scripts = [...page.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 1, 'single inline module script');
  const tmp = mkdtempSync(path.join(TMP_ROOT, 'ui-check-'));
  try {
    const file = path.join(tmp, 'page-script.mjs');
    writeFileSync(file, scripts[0], 'utf8');
    const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(r.status, 0, 'module syntax: ' + (r.stderr || ''));
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

/* ============================================================ browser harness */

function findBrowser() {
  const env = process.env.CHROME_PATH || process.env.BROWSER_PATH;
  const candidates = [
    env,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].filter(Boolean);
  return candidates.find((p) => existsSync(p)) || null;
}

const BROWSER = findBrowser();

/* Mock of @modelcontextprotocol/ext-apps (App only) plus a fake FA backend.
   Exposed as an ES module served next to the harness page; configured via window.__mockInit. */
const MOCK_MODULE = `
function ok(sc) { return { content: [{ type: 'text', text: 'FA' }], structuredContent: sc }; }
function err(text) { return { isError: true, content: [{ type: 'text', text }] }; }
const clone = (o) => JSON.parse(JSON.stringify(o));
const init = window.__mockInit || {};
const M = window.__mock = {
  calls: [],
  ctx: init.ctx,
  repo: init.repo,
  draft: init.draft || { revision: 'rev-1', text: '旧稿内容' },
  conflictOnReplace: false,
  failAppend: false,
  chunkSize: 0,
  pickCancel: false,
  pickRoot: init.pickRoot || null,
  prefix: init.prefix || 'fa',
};
M.repo.documents = M.repo.documents || [];
M.repo.categories = M.repo.categories || [];
M.repo.issues = M.repo.issues || [];
const state = () => clone({ root: M.repo.root, documents: M.repo.documents, categories: M.repo.categories, issues: M.repo.issues, sync: M.repo.sync === undefined ? null : M.repo.sync, prefix: M.prefix });
const findDoc = (ref) => M.repo.documents.find((d) => d.ref.category === ref.category && d.ref.slug === ref.slug);
const draftDoc = (text) => ({ type: 'doc', content: text ? [{ type: 'paragraph', content: [{ type: 'text', text }] }] : [] });
let seq = 0;
function preview(bundle) {
  const prompts = Array.isArray(bundle && bundle.prompts) ? bundle.prompts : [];
  const additions = [], duplicates = [], conflicts = [], seen = new Set();
  for (const p of prompts) {
    const ref = (p && p.ref) || { category: p.frontmatter.category, slug: p.frontmatter.slug };
    const key = ref.category + '/' + ref.slug;
    if (seen.has(key)) { duplicates.push(ref); continue; }
    seen.add(key);
    if (findDoc(ref)) conflicts.push({ ref, existingPath: ref.category + '/' + ref.slug + '.md', incomingPath: p.relativePath || key + '.md', resolution: 'conflict' });
    else additions.push(ref);
  }
  return { bundleFormat: 'fa-prompts-export', bundleVersion: 1, snapshotRevision: 'snap-1', additions, duplicates, conflicts, invalid: [] };
}
async function call(name, args) {
  M.calls.push({ name, args: clone(args) });
  if (name === 'fa_ui') {
    const op = args.op;
    if (['save', 'remove', 'category', 'import'].includes(op) && args.expectedRoot !== M.repo.root) return err('仓库已变更，请刷新 / Repository changed. Refresh first.');
    if (op === 'list' || op === 'refresh') return ok(state());
    if (op === 'set-prefix') {
      const p = String(args.prefix || '').trim().replace(/^\\/+/, '').toLowerCase();
      if (!/^[a-z0-9_-]{1,16}$/.test(p)) return err('前缀只能包含 1–16 位字母、数字、- 或 _ / Prefix must be 1–16 letters, digits, - or _');
      M.prefix = p;
      return ok({ prefix: p });
    }
    if (op === 'pick') {
      if (M.pickCancel) return err('已取消 / Cancelled');
      if (M.pickRoot) M.repo.root = M.pickRoot;
      return ok(state());
    }
    if (op === 'export') return ok({ bundle: { format: 'fa-prompts-export', version: 1, exportedAt: '2026-12-25T00:00:00.000Z', prompts: M.repo.documents.map((d) => clone({ relativePath: d.relativePath, ref: d.ref, frontmatter: d.frontmatter, body: d.body })) } });
    if (op === 'preview') return ok({ preview: preview(args.bundle) });
    if (op === 'import') {
      const p = args.preview;
      if (!p || p.snapshotRevision !== 'snap-1') return err('仓库已变更，请重新预览 / Repository changed; preview again.');
      const prompts = (args.bundle && args.bundle.prompts) || [];
      const res = { imported: [], skipped: [], overwritten: [], conflicts: [] };
      for (const ref of p.additions) {
        const src = prompts.find((x) => x.ref.category === ref.category && x.ref.slug === ref.slug);
        if (!src) continue;
        seq += 1;
        M.repo.documents.push({ ref: { category: ref.category, slug: ref.slug }, frontmatter: clone(src.frontmatter), body: src.body, relativePath: ref.category + '/' + ref.slug + '.md', revision: 'rev-imp-' + seq });
        res.imported.push(ref);
      }
      return ok(res);
    }
    if (op === 'category') {
      if (M.repo.categories.includes(args.category)) return err('分类已存在 / Category already exists');
      M.repo.categories.push(args.category);
      return ok({ created: true });
    }
    if (op === 'save') {
      const doc = args.document;
      const ref = { category: doc.frontmatter.category, slug: doc.frontmatter.slug };
      const existing = findDoc(ref);
      seq += 1;
      if (args.revision) {
        if (!existing) return err('文档不存在 / Document not found');
        if (existing.revision !== args.revision) return err('文档已被修改，请重新载入 / Document changed; reload first.');
        existing.frontmatter = clone(doc.frontmatter);
        existing.body = doc.body;
        existing.revision = 'rev-' + seq;
        return ok(clone(existing));
      }
      if (existing) return err('同名提示词已存在 / Prompt already exists');
      const created = { ref, frontmatter: clone(doc.frontmatter), body: doc.body, relativePath: ref.category + '/' + ref.slug + '.md', revision: 'rev-' + seq };
      M.repo.documents.push(created);
      return ok(clone(created));
    }
    if (op === 'remove') {
      if (!args.revision) return err('Missing revision');
      const existing = findDoc(args.ref);
      if (!existing) return err('文档不存在 / Document not found');
      if (existing.revision !== args.revision) return err('文档已被修改 / Document changed');
      M.repo.documents = M.repo.documents.filter((d) => d !== existing);
      return ok({ removed: true });
    }
    return err('Unknown operation');
  }
  if (name === 'cindy.ui.draft') {
    const mode = args.mode;
    if (mode === 'read') {
      if (args.revision && args.revision !== M.draft.revision) return err('草稿已变更 / Draft changed');
      const full = JSON.stringify(draftDoc(M.draft.text));
      const size = M.chunkSize > 0 ? M.chunkSize : full.length;
      const offset = Number(args.offset) || 0;
      const chunk = full.slice(offset, offset + size);
      const next = offset + size < full.length ? offset + size : null;
      return ok({ revision: M.draft.revision, chunk, nextOffset: next });
    }
    if (mode === 'append') {
      if (M.failAppend) return err('草稿不可写 / Draft unavailable');
      if (typeof args.text !== 'string' || args.text.length > 128000) return err('文本过长 / Text too long');
      M.draft.text = (M.draft.text || '') + args.text;
      M.draft.revision = 'rev-' + (++seq + 100);
      return ok({ revision: M.draft.revision });
    }
    if (mode === 'replace') {
      if (M.conflictOnReplace) return err('草稿已被修改，未替换 / Draft changed; not replaced');
      if (args.revision !== M.draft.revision) return err('草稿版本冲突 / Draft revision conflict');
      M.draft.text = args.text;
      M.draft.revision = 'rev-' + (++seq + 100);
      return ok({ revision: M.draft.revision });
    }
    return err('Unknown draft mode');
  }
  return err('Unknown tool: ' + name);
}
export class App {
  constructor() { this.onhostcontextchanged = null; this.onteardown = null; }
  getHostContext() { return M.ctx; }
  getHostCapabilities() { return { serverTools: true }; }
  async connect() { return; }
  async close() {}
  async callServerTool(req) { await Promise.resolve(); return call(req.name, req.arguments || {}); }
}
`;

const MOCK_CLASSIC = `
window.__clip = { calls: [], fail: false };
window.__execOk = false;
try {
  const clip = { writeText: async (text) => { if (window.__clip.fail) throw new Error('denied'); window.__clip.calls.push(String(text)); } };
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: clip });
} catch (e) { window.__clipError = String(e); }
try { document.execCommand = (cmd) => (cmd === 'copy' ? !!window.__execOk : false); } catch (e) {}
window.addEventListener('error', (ev) => { (window.__errs = window.__errs || []).push(String(ev.message || ev.error) + ' @' + String(ev.filename||'').slice(-24) + ':' + ev.lineno + ':' + ev.colno); });
window.addEventListener('unhandledrejection', (ev) => { (window.__errs = window.__errs || []).push('rejection: ' + String((ev.reason && ev.reason.message) || ev.reason)); });
`;

const DRIVER_PRE = `
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
async function waitFor(fn, label, ms = 6000) {
  const t0 = Date.now();
  for (;;) {
    let v = null;
    try { v = fn(); } catch (e) { v = null; }
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error('waitFor timeout: ' + label);
    await sleep(15);
  }
}
const fire = (el, type) => el.dispatchEvent(new Event(type, { bubbles: true }));
const click = (el, label) => { if (!el) throw new Error('missing element: ' + (label || '')); el.click(); };
const setInput = (el, value) => { if (!el) throw new Error('missing input'); el.value = value; fire(el, 'input'); };
const ready = () => waitFor(() => $('#ui') && !$('#ui').hidden, 'ui ready');
const out = {};
const M = window.__mock;
const calls = (tool) => M.calls.filter((c) => !tool || c.name === tool);
const ui = (op) => calls('fa_ui').filter((c) => c.args.op === op);
const texts = (sel, r = document) => $$(sel, r).map((e) => e.textContent);
`;

function buildHarness(init, body) {
  const initJson = JSON.stringify(init).replace(/</g, '\\u003c');
  const map = JSON.stringify({ imports: { '@modelcontextprotocol/ext-apps': '/mock-ext-apps.mjs' } });
  const head = '<script>window.__mockInit = ' + initJson + ';</script>\n<script>' + MOCK_CLASSIC + '</script>\n<script type="importmap">' + map + '</script>\n<script type="module">';
  assert.ok(page.includes('<script type="module">'), 'page has a module script');
  const html = page.replace('<script type="module">', () => head);
  const driver = '<script type="module">\n(async () => {\n' + DRIVER_PRE + '\n  try {\n' + body + '\n    out.errs = window.__errs || [];\n    await fetch(\'/__result\', { method: \'POST\', body: JSON.stringify(out) });\n  } catch (e) {\n    try { await fetch(\'/__result\', { method: \'POST\', body: JSON.stringify({ __error: String((e && e.stack) || e), out, errs: window.__errs || [], boot: (document.querySelector("#boot") || {}).textContent || \'\' }) }); } catch (x) {}\n  }\n})();\n</script>';
  return html.replace('</body>', () => driver + '\n</body>');
}

function runScenario(tmpRoot, init, body, { timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    let result = null;
    let done = false;
    let child = null;
    let profile = null;
    let timer = null;
    let harness = '';
    const server = createServer((req, res) => {
      if (req.url === '/mock-ext-apps.mjs') {
        res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' });
        res.end(MOCK_MODULE);
        return;
      }
      if (req.method === 'POST' && req.url === '/__result') {
        let b = '';
        req.on('data', (c) => { b += c; });
        req.on('end', () => {
          res.writeHead(204);
          res.end();
          try { result = JSON.parse(b); } catch (e) { result = { __error: 'bad result json: ' + e.message, raw: b.slice(0, 400) }; }
          finish();
        });
        return;
      }
      if (req.url === '/harness.html' || req.url === '/') {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(harness);
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });
    const cleanup = () => {
      clearTimeout(timer);
      try { server.close(); } catch { /* ignore */ }
      if (profile) {
        try { rmSync(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }); } catch { /* ignore */ }
      }
    };
    const finish = () => {
      if (done) return;
      done = true;
      try { if (child) child.kill(); } catch { /* ignore */ }
      if (process.platform === 'win32' && child && child.pid) {
        try { spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* ignore */ }
      }
      setTimeout(() => { cleanup(); resolve(result); }, 250);
    };
    server.on('error', (e) => { if (!done) { done = true; cleanup(); reject(e); } });
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      profile = mkdtempSync(path.join(tmpRoot, 'profile-'));
      const isolatedHome = path.join(tmpRoot, 'home'), isolatedTmp = path.join(tmpRoot, 'tmp');
      mkdirSync(isolatedHome, { recursive: true }); mkdirSync(isolatedTmp, { recursive: true });
      const env = { ...process.env, HOME: isolatedHome, USERPROFILE: isolatedHome, TMP: isolatedTmp, TEMP: isolatedTmp };
      harness = buildHarness(init, body);
      const args = [
        '--headless=new', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check',
        '--disable-extensions', '--disable-background-networking', '--disable-sync', '--metrics-recording-only',
        '--disable-features=Translate,MediaRouter', '--user-data-dir=' + profile,
        'http://127.0.0.1:' + port + '/harness.html',
      ];
      child = spawn(BROWSER, args, { stdio: 'ignore', env });
      child.on('error', (e) => { if (!done) { done = true; cleanup(); reject(e); } });
      child.on('exit', () => { if (!done) { done = true; cleanup(); resolve(result || { __error: 'browser exited before reporting a result' }); } });
      timer = setTimeout(() => { if (!done) { result = { __error: 'timeout waiting for page result' }; finish(); } }, timeout);
    });
  });
}

function withBrowser(t, init, body) {
  const tmpRoot = mkdtempSync(path.join(TMP_ROOT, 'ui-'));
  t.after(() => {
    try { rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 120 }); } catch { /* ignore */ }
  });
  return runScenario(tmpRoot, init, body).then((r) => {
    if (r && r.__error) assert.fail('page scenario failed: ' + r.__error + (r.out ? '\npartial: ' + JSON.stringify(r.out).slice(0, 600) : '') + (r.errs && r.errs.length ? '\npage errors: ' + JSON.stringify(r.errs) : '') + (r.boot ? '\nboot: ' + r.boot : ''));
    assert.deepEqual(r.errs, [], 'no uncaught page errors');
    return r;
  });
}

const DOC1 = {
  ref: { category: '写作', slug: '周报' },
  frontmatter: {
    title: '周报整理', slug: '周报', category: '写作', tags: ['工作', '周报'], description: '把零散记录整理成周报', pinned: true,
    variables: [{ name: 'owner', label: '负责人', required: true }, { name: 'topic', required: false, defaultValue: '本周进展' }],
  },
  body: '你好 {{ owner }}，请整理 {{topic}}。\n再次确认：{{owner}}。\n截止 {{ due }}。',
  relativePath: '写作/周报.md',
  revision: 'rev-a',
};
const DOC2 = {
  ref: { category: '编程', slug: 'code-review' },
  frontmatter: { title: 'Code Review', slug: 'code-review', category: '编程', tags: ['code'], description: '逐行审查清单', pinned: false, variables: [{ name: 'lang', required: true }] },
  body: 'Review the {{lang}} diff carefully.',
  relativePath: '编程/code-review.md',
  revision: 'rev-b',
};
const DOC3 = {
  ref: { category: '写作', slug: '邮件' },
  frontmatter: { title: '邮件润色', slug: '邮件', category: '写作', tags: ['邮件'], description: '润色一封邮件', pinned: false, variables: [] },
  body: '请润色以下邮件：\n\n',
  relativePath: '写作/邮件.md',
  revision: 'rev-c',
};
const REPO = { root: 'F:\\demo\\repo', documents: [DOC1, DOC2, DOC3], categories: ['写作', '编程'], issues: [{ severity: 'warning', code: 'DEMO', message: '示例提示', path: '写作/周报.md' }], sync: 'claude · dry-run · ok · 2026-12-25T00:00:00.000Z' };

/* ============================================================ scenario 1: task popover + draft */

test('task popover: search, pills, variable fill, append, replace (read revision first), conflict keeps draft, copy fallback', { skip: !BROWSER && 'no Chrome/Edge found' }, async (t) => {
  const init = {
    ctx: { theme: 'light', locale: 'zh-CN', cindy: { source: { sessionId: 'sess-1', viewId: 'v1' }, capabilities: ['draft'], draft: { revision: 'rev-1' } } },
    repo: REPO,
  };
  const body = `
    await ready();
    out.scope = document.documentElement.dataset.scope;
    out.theme = document.documentElement.dataset.theme;
    out.lang = document.documentElement.dataset.lang;
    out.rows = texts('#list .row .tt');
    out.pills = texts('#pills .pill');
    out.footL = $('#footL').textContent;
    // search
    setInput($('#q'), 'review');
    await waitFor(() => $$('#list .row').length === 1, 'search filter');
    out.searchRows = texts('#list .row .tt');
    setInput($('#q'), '');
    await waitFor(() => $$('#list .row').length === 3, 'search cleared');
    // category pill
    click($('#pills .pill[data-cat="写作"]'));
    await waitFor(() => $$('#list .row').length === 2, 'pill filter');
    out.pillRows = texts('#list .row .tt');
    click($('#pills .pill[data-cat="all"]'));
    await waitFor(() => $$('#list .row').length === 3, 'pill all');
    // open doc 1
    click($('#list .row[data-key="写作/周报"]'));
    await waitFor(() => !$('#fill').hidden, 'fill open');
    out.fillTitle = $('#fill .fill-title').textContent;
    out.fieldCount = $$('#fill .fld').length;
    out.fieldLabels = $$('#fill .fl').map((e) => e.textContent.replace(/\\s+/g, ' ').trim());
    out.preview0 = $('#fillPreview').textContent;
    out.appendDisabled0 = $('#fill [data-act="append"]').disabled;
    out.replaceDisabled0 = $('#fill [data-act="replace"]').disabled;
    out.hint0 = $('#fillHint').textContent;
    // fill owner only: required "due" still blocks
    setInput($('#fill textarea[data-var="owner"]'), '林');
    out.preview1 = $('#fillPreview').textContent;
    out.appendDisabled1 = $('#fill [data-act="append"]').disabled;
    out.hint1 = $('#fillHint').textContent;
    setInput($('#fill textarea[data-var="due"]'), '周五');
    out.preview2 = $('#fillPreview').textContent;
    out.appendDisabled2 = $('#fill [data-act="append"]').disabled;
    out.hint2 = $('#fillHint').textContent;
    const expected = '你好 林，请整理 本周进展。\\n再次确认：林。\\n截止 周五。';
    out.expected = expected;
    // append (default)
    click($('#fill [data-act="append"]'));
    await waitFor(() => $('#fillMsg') && /已追加/.test($('#fillMsg').textContent), 'append done');
    out.msgAppend = $('#fillMsg').textContent;
    out.appendCall = calls('cindy.ui.draft').slice(-1)[0];
    out.draftTextAfterAppend = M.draft.text;
    // replace: must read the draft first (paginated), then confirm
    M.chunkSize = 16;
    out.draftRevBeforeReplace = M.draft.revision;
    const draftIdxBefore = calls('cindy.ui.draft').length;
    click($('#fill [data-act="replace"]'));
    await waitFor(() => $('#fill [data-act="confirm-replace"]'), 'replace confirm');
    out.confirmText = $('#fill .box.warn').textContent.replace(/\\s+/g, ' ').trim();
    out.afterRead = calls('cindy.ui.draft').slice(draftIdxBefore).map((c) => ({ mode: c.args.mode, offset: c.args.offset, revision: c.args.revision }));
    out.replaceCallsBeforeConfirm = calls('cindy.ui.draft').filter((c) => c.args.mode === 'replace').length;
    click($('#fill [data-act="confirm-replace"]'));
    await waitFor(() => $('#fillMsg') && /已替换/.test($('#fillMsg').textContent), 'replace done');
    out.msgReplace = $('#fillMsg').textContent;
    out.replaceCall = calls('cindy.ui.draft').filter((c) => c.args.mode === 'replace').slice(-1)[0];
    out.draftTextAfterReplace = M.draft.text;
    // conflict on replace: draft changed elsewhere -> original kept, no auto retry
    setInput($('#fill textarea[data-var="owner"]'), '周');
    await waitFor(() => $('#fillPreview').textContent.indexOf('周') >= 0, 'preview update');
    M.conflictOnReplace = true;
    const replaceCountBefore = calls('cindy.ui.draft').filter((c) => c.args.mode === 'replace').length;
    click($('#fill [data-act="replace"]'));
    await waitFor(() => $('#fill [data-act="confirm-replace"]'), 'replace confirm 2');
    click($('#fill [data-act="confirm-replace"]'));
    await waitFor(() => $('#fillMsg') && /替换未完成/.test($('#fillMsg').textContent), 'conflict message');
    await sleep(150);
    out.conflictMsg = $('#fillMsg').textContent;
    out.replaceCountDelta = calls('cindy.ui.draft').filter((c) => c.args.mode === 'replace').length - replaceCountBefore;
    out.draftTextAfterConflict = M.draft.text;
    out.manualAfterConflict = $('#manualText') ? $('#manualText').value : null;
    out.previewAfterConflict = $('#fillPreview').textContent;
    out.msgBtns = $$('#fillMsg [data-act]').map((e) => e.getAttribute('data-act'));
    out.mainButtons = $$('#fill .fill-actions [data-act]').map((e) => e.getAttribute('data-act'));
    // copy from the conflict box
    click($('#fillMsg [data-act="copy"]'));
    await waitFor(() => $('#fillMsg') && /已复制/.test($('#fillMsg').textContent), 'copied');
    out.clipCalls = window.__clip.calls.slice();
    // copy fallback when the clipboard API is unavailable
    window.__clip.fail = true;
    window.__execOk = false;
    click($('#fill .fill-actions [data-act="copy"]'));
    await waitFor(() => $('#manualText'), 'manual fallback');
    out.manualFallback = $('#manualText').value;
    out.clipCallsAfterFallback = window.__clip.calls.length;
    // Esc returns to the list
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await waitFor(() => !$('#browse').hidden, 'esc back');
    out.backToList = !$('#browse').hidden && $('#fill').hidden;
    out.toolsUsed = Array.from(new Set(M.calls.map((c) => c.name)));
    out.writeOps = calls('fa_ui').filter((c) => ['save', 'remove', 'category', 'import'].includes(c.args.op)).length;
  `;
  const r = await withBrowser(t, init, body);

  assert.equal(r.scope, 'task');
  assert.equal(r.theme, 'light');
  assert.equal(r.lang, 'zh');
  assert.deepEqual(r.rows, ['周报整理', 'Code Review', '邮件润色']);
  assert.equal(r.pills.length, 3);
  assert.ok(r.footL.includes('绝不自动发送'));
  assert.deepEqual(r.searchRows, ['Code Review']);
  assert.deepEqual(r.pillRows, ['周报整理', '邮件润色']);

  // variable fill
  assert.ok(r.fillTitle.includes('周报整理'), 'fill title: ' + r.fillTitle);
  assert.equal(r.fieldCount, 3);
  assert.ok(r.fieldLabels[0].includes('负责人') && r.fieldLabels[0].includes('必填') && r.fieldLabels[0].includes('出现 2 次'), 'owner label: ' + r.fieldLabels[0]);
  assert.ok(r.fieldLabels[1].includes('选填'), 'topic optional: ' + r.fieldLabels[1]);
  assert.ok(r.fieldLabels[2].includes('due') && r.fieldLabels[2].includes('必填'), 'due required: ' + r.fieldLabels[2]);
  assert.equal(r.preview0, '你好 {{ owner }}，请整理 本周进展。\n再次确认：{{owner}}。\n截止 {{ due }}。');
  assert.equal(r.appendDisabled0, true);
  assert.equal(r.replaceDisabled0, true);
  assert.ok(r.hint0.includes('2'));
  assert.equal(r.preview1, '你好 林，请整理 本周进展。\n再次确认：林。\n截止 {{ due }}。');
  assert.equal(r.appendDisabled1, true);
  assert.ok(r.hint1.includes('1'));
  assert.equal(r.preview2, r.expected);
  assert.equal(r.appendDisabled2, false);
  assert.ok(r.hint2.includes('已填齐'));

  // append: default, no revision, single-pass text
  assert.deepEqual(r.appendCall.args, { mode: 'append', text: r.expected });
  assert.equal('revision' in r.appendCall.args, false);
  assert.equal(r.draftTextAfterAppend, '旧稿内容' + r.expected);
  assert.ok(r.msgAppend.includes('已追加到草稿') && r.msgAppend.includes('不会自动发送'));

  // replace: read (paginated) before confirm, then replace with the fresh revision
  assert.deepEqual(r.afterRead.map((c) => c.mode), r.afterRead.map(() => 'read'));
  assert.ok(r.afterRead.length >= 3, 'chunked read loop: ' + r.afterRead.length);
  assert.equal(r.afterRead[0].offset, 0);
  assert.equal(r.afterRead[0].revision, undefined);
  assert.ok(r.afterRead.slice(1).every((c) => c.revision === r.draftRevBeforeReplace && typeof c.offset === 'number' && c.offset > 0));
  assert.equal(r.replaceCallsBeforeConfirm, 0, 'no replace before confirmation');
  assert.ok(r.confirmText.includes('替换整份草稿'));
  assert.deepEqual(r.replaceCall.args, { mode: 'replace', text: r.expected, revision: r.draftRevBeforeReplace });
  assert.equal(r.draftTextAfterReplace, r.expected);
  assert.ok(r.msgReplace.includes('已替换草稿') && r.msgReplace.includes('撤销'));

  // conflict: draft untouched, message localized to zh, form + text kept, no retry
  assert.equal(r.replaceCountDelta, 1, 'no automatic retry after conflict');
  assert.equal(r.draftTextAfterConflict, r.expected, 'draft kept on conflict');
  assert.ok(r.conflictMsg.includes('草稿已被修改') && !r.conflictMsg.includes('Draft changed'), 'localized error: ' + r.conflictMsg);
  assert.equal(r.previewAfterConflict, '你好 周，请整理 本周进展。\n再次确认：周。\n截止 周五。');
  assert.equal(r.manualAfterConflict, '你好 周，请整理 本周进展。\n再次确认：周。\n截止 周五。');
  assert.deepEqual(r.msgBtns, ['replace', 'copy']);
  assert.deepEqual(r.mainButtons, ['copy', 'replace', 'append']);

  // copy
  assert.equal(r.clipCalls.length, 1);
  assert.ok(r.clipCalls[0].includes('你好 周'));
  assert.equal(r.manualFallback, '你好 周，请整理 本周进展。\n再次确认：周。\n截止 周五。');
  assert.equal(r.clipCallsAfterFallback, 1, 'no clipboard write when it fails');

  assert.equal(r.backToList, true);
  assert.deepEqual(r.toolsUsed.sort(), ['cindy.ui.draft', 'fa_ui']);
  assert.equal(r.writeOps, 0);
});

/* ============================================================ scenario 2: global sidebar, no draft */

test('global sidebar: copy-only fill, pin/category/create/edit/delete with expectedRoot, export -> preview -> import', { skip: !BROWSER && 'no Chrome/Edge found' }, async (t) => {
  const init = {
    ctx: { theme: 'dark', locale: 'en-US', cindy: { source: { viewId: 'shelf' }, capabilities: [] } },
    repo: REPO,
  };
  const body = `
    await ready();
    out.scope = document.documentElement.dataset.scope;
    out.lang = document.documentElement.dataset.lang;
    out.theme = document.documentElement.dataset.theme;
    out.rows = texts('#list .row .tt');
    out.pinBtns = $$('#list .row .pinbtn').length;
    out.maintVisible = !$('#maint').hidden;
    out.footL = $('#footL').textContent;
    // copy-only fill: no draft buttons, no draft calls
    click($('#list .row[data-key="编程/code-review"]'));
    await waitFor(() => !$('#fill').hidden, 'fill open');
    out.fillButtons = $$('#fill .fill-actions [data-act]').map((e) => e.getAttribute('data-act'));
    out.fillNote = $('#fill .fill-note').textContent;
    setInput($('#fill textarea[data-var="lang"]'), 'TypeScript');
    await waitFor(() => $('#fillPreview').textContent.indexOf('TypeScript') >= 0, 'preview');
    click($('#fill [data-act="copy"]'));
    await waitFor(() => $('#fillMsg') && /Copied/.test($('#fillMsg').textContent), 'copied');
    out.copiedText = window.__clip.calls.slice(-1)[0];
    out.draftCallsAfterFill = calls('cindy.ui.draft').length;
    click($('#fill [data-act="back"]'));
    await waitFor(() => !$('#browse').hidden, 'back');
    // pin toggle
    click($('#list .row[data-key="编程/code-review"] .pinbtn'));
    await waitFor(() => ui('save').length === 1, 'pin save');
    out.pinSave = ui('save')[0].args;
    await waitFor(() => $$('#list .row .pinbtn.on').length === 2, 'pin reloaded');
    out.pinnedAfter = $$('#list .row .pinbtn.on').length;
    // add category
    setInput($('#newCat'), '翻译');
    click($('#maint [data-act="add-category"]'));
    await waitFor(() => ui('category').length === 1, 'category call');
    out.categoryCall = ui('category')[0].args;
    await waitFor(() => $$('#pills .pill').some((p) => p.getAttribute('data-cat') === '翻译'), 'category pill');
    // new prompt: wrong-root guard first, then create
    click($('#maint [data-act="new"]'));
    await waitFor(() => !$('#editor').hidden, 'editor open');
    out.edCategoryDefault = $('#edCategory').value;
    setInput($('#edTitle'), '翻译助手');
    setInput($('#edCategory'), '翻译');
    setInput($('#edSlug'), 'translate');
    setInput($('#edTags'), '翻译, 英文');
    setInput($('#edDesc'), 'Translate with tone');
    setInput($('#edBody'), 'Translate {{ text }} into {{ lang }}. Keep {{text}} tone.');
    out.edVars = texts('#edVars .vchip');
    const realRoot = M.repo.root;
    M.repo.root = 'F:\\\\demo\\\\other';
    $('#edForm').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => $('#editor .box.err'), 'wrong root error');
    out.wrongRootError = $('#editor .box.err').textContent;
    out.docsAfterWrongRoot = M.repo.documents.length;
    out.editorStillOpen = !$('#editor').hidden;
    out.titleKept = $('#edTitle').value;
    M.repo.root = realRoot;
    $('#edForm').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => ui('save').length === 3 && !$('#browse').hidden, 'created');
    out.createSave = ui('save')[2].args;
    out.noticeAfterCreate = $('#notice').textContent;
    out.rowsAfterCreateFiltered = texts('#list .row .tt');
    click($('#pills .pill[data-cat="all"]'));
    await waitFor(() => $$('#list .row').length === 4, 'all rows after create');
    out.rowsAfterCreate = texts('#list .row .tt');
    // edit the created prompt
    const key = '翻译/translate';
    click($('#list .row[data-key="' + key + '"]'));
    await waitFor(() => !$('#fill').hidden, 'fill open created');
    out.fillHasEdit = !!$('#fill [data-act="edit"]');
    click($('#fill [data-act="edit"]'));
    await waitFor(() => !$('#editor').hidden, 'editor edit');
    out.editSlugReadonly = $('#edSlug').readOnly && $('#edCategory').readOnly;
    out.editTitleVal = $('#edTitle').value;
    out.editVars = texts('#edVars .vchip');
    setInput($('#edTitle'), '翻译助手 v2');
    $('#edForm').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => ui('save').length === 4 && !$('#browse').hidden, 'edited');
    out.editSave = ui('save')[3].args;
    await waitFor(() => texts('#list .row .tt').indexOf('翻译助手 v2') >= 0, 'list after edit');
    // delete the edited prompt
    click($('#list .row[data-key="' + key + '"]'));
    await waitFor(() => !$('#fill').hidden, 'fill open for delete');
    click($('#fill [data-act="edit"]'));
    await waitFor(() => !$('#editor').hidden, 'editor for delete');
    click($('#editor [data-act="delete"]'));
    await waitFor(() => $('#editor [data-act="confirm-delete"]'), 'delete confirm');
    out.deleteConfirmText = $('#editor .box.warn').textContent;
    click($('#editor [data-act="confirm-delete"]'));
    await waitFor(() => ui('remove').length === 1 && !$('#browse').hidden, 'removed');
    out.removeCall = ui('remove')[0].args;
    await waitFor(() => $$('#list .row').length === 3, 'list after delete');
    out.noticeAfterDelete = $('#notice').textContent;
    // transfer: export
    click($('#maint [data-act="transfer"]'));
    await waitFor(() => !$('#transfer').hidden, 'transfer open');
    click($('#transfer [data-act="export"]'));
    await waitFor(() => $('#exportText') && $('#exportText').value.length > 10, 'export done');
    out.exportText = $('#exportText').value;
    const bundle = JSON.parse(out.exportText);
    out.bundleFormat = bundle.format;
    out.bundleCount = bundle.prompts.length;
    // import: one new, one conflict, one duplicate
    const incoming = {
      format: 'fa-prompts-export', version: 1, exportedAt: '2026-12-25T00:00:00.000Z',
      prompts: [
        { relativePath: '翻译/新条目.md', ref: { category: '翻译', slug: '新条目' }, frontmatter: { title: '新条目', slug: '新条目', category: '翻译', tags: [], description: '', pinned: false, variables: [] }, body: 'Hello.' },
        { relativePath: '写作/周报.md', ref: { category: '写作', slug: '周报' }, frontmatter: { title: '周报整理', slug: '周报', category: '写作', tags: [], description: '', pinned: true, variables: [] }, body: 'x' },
        { relativePath: '翻译/新条目.md', ref: { category: '翻译', slug: '新条目' }, frontmatter: { title: '新条目', slug: '新条目', category: '翻译', tags: [], description: '', pinned: false, variables: [] }, body: 'Hello again.' },
      ],
    };
    $('#importText').value = JSON.stringify(incoming);
    fire($('#importText'), 'input');
    click($('#transfer [data-act="preview-import"]'));
    await waitFor(() => ui('preview').length === 1, 'preview call');
    await waitFor(() => $('#transfer .pv'), 'preview shown');
    out.previewCallPrompts = ui('preview')[0].args.bundle.prompts.length;
    out.previewText = $('#transfer .pv').textContent.replace(/\\s+/g, ' ').trim();
    click($('#transfer [data-act="confirm-import"]'));
    await waitFor(() => ui('import').length === 1, 'import call');
    out.importCall = { root: ui('import')[0].args.expectedRoot, prompts: ui('import')[0].args.bundle.prompts.length, snapshot: ui('import')[0].args.preview.snapshotRevision };
    await waitFor(() => $('#transfer .pv') && /Import finished/.test($('#transfer .pv').textContent), 'import result');
    out.importResultText = $('#transfer .pv').textContent.replace(/\\s+/g, ' ').trim();
    out.docsAfterImport = M.repo.documents.length;
    click($('#transfer [data-act="close-transfer"]'));
    await waitFor(() => !$('#browse').hidden, 'browse after transfer');
    out.rowsAfterImport = texts('#list .row .tt');
    out.maintText = $('#maint').textContent.replace(/\\s+/g, ' ').trim();
    out.toolsUsed = Array.from(new Set(M.calls.map((c) => c.name)));
    out.writeCalls = calls('fa_ui').filter((c) => ['save', 'remove', 'category', 'import'].includes(c.args.op)).map((c) => ({ op: c.args.op, root: c.args.expectedRoot }));
  `;
  const r = await withBrowser(t, init, body);

  assert.equal(r.scope, 'global', 'no sessionId -> global sidebar');
  assert.equal(r.lang, 'en');
  assert.equal(r.theme, 'dark');
  assert.deepEqual(r.rows, ['周报整理', 'Code Review', '邮件润色']);
  assert.equal(r.pinBtns, 3);
  assert.equal(r.maintVisible, true);
  assert.ok(r.footL.includes('never sends'));

  // copy-only fill in the sidebar (no draft capability)
  assert.deepEqual(r.fillButtons, ['copy']);
  assert.ok(r.fillNote.includes('only copy'));
  assert.equal(r.copiedText, 'Review the TypeScript diff carefully.');
  assert.equal(r.draftCallsAfterFill, 0, 'never touches cindy.ui.draft without capability');

  // pin
  assert.equal(r.pinSave.op, 'save');
  assert.equal(r.pinSave.expectedRoot, REPO.root);
  assert.equal(r.pinSave.revision, 'rev-b');
  assert.equal(r.pinSave.document.frontmatter.pinned, true);
  assert.equal(r.pinSave.document.body, DOC2.body);
  assert.equal(r.pinnedAfter, 2);

  // category
  assert.deepEqual(r.categoryCall, { op: 'category', expectedRoot: REPO.root, category: '翻译' });

  // create with wrong-root guard
  assert.equal(r.edCategoryDefault, '翻译');
  assert.deepEqual(r.edVars, ['textRequired', 'langRequired']);
  assert.ok(r.wrongRootError.includes('Repository changed') && !r.wrongRootError.includes('仓库已变更'), 'localized error: ' + r.wrongRootError);
  assert.equal(r.docsAfterWrongRoot, 3);
  assert.equal(r.editorStillOpen, true);
  assert.equal(r.titleKept, '翻译助手');
  const cs = r.createSave;
  assert.equal(cs.op, 'save');
  assert.equal(cs.expectedRoot, REPO.root);
  assert.equal('revision' in cs, false, 'create must not send a revision');
  assert.deepEqual(cs.document.ref, { category: '翻译', slug: 'translate' });
  assert.equal(cs.document.frontmatter.title, '翻译助手');
  assert.deepEqual(cs.document.frontmatter.tags, ['翻译', '英文']);
  assert.deepEqual(cs.document.frontmatter.variables, [{ name: 'text', required: true }, { name: 'lang', required: true }]);
  assert.equal(cs.document.body, 'Translate {{ text }} into {{ lang }}. Keep {{text}} tone.');
  assert.ok(r.noticeAfterCreate.includes('翻译助手'));
  assert.deepEqual(r.rowsAfterCreateFiltered, ['翻译助手']);
  assert.equal(r.rowsAfterCreate.length, 4);

  // edit
  assert.equal(r.fillHasEdit, true);
  assert.equal(r.editSlugReadonly, true, 'slug/category locked when editing');
  assert.equal(r.editTitleVal, '翻译助手');
  assert.deepEqual(r.editVars, ['textRequired', 'langRequired']);
  const es = r.editSave;
  assert.equal(es.op, 'save');
  assert.equal(es.expectedRoot, REPO.root);
  assert.ok(typeof es.revision === 'string' && es.revision.length > 0, 'edit sends the revision');
  assert.equal(es.document.frontmatter.title, '翻译助手 v2');
  assert.deepEqual(es.document.frontmatter.variables, [{ name: 'text', required: true }, { name: 'lang', required: true }]);

  // delete
  assert.ok(r.deleteConfirmText.includes('翻译助手 v2') && r.deleteConfirmText.includes('翻译/translate.md'));
  assert.equal(r.removeCall.op, 'remove');
  assert.equal(r.removeCall.expectedRoot, REPO.root);
  assert.deepEqual(r.removeCall.ref, { category: '翻译', slug: 'translate' });
  assert.ok(typeof r.removeCall.revision === 'string' && r.removeCall.revision.length > 0, 'remove sends the revision');
  assert.equal(r.rowsAfterCreate.length, 4);

  // export -> preview -> import
  assert.equal(r.bundleFormat, 'fa-prompts-export');
  assert.equal(r.bundleCount, 3);
  assert.equal(r.previewCallPrompts, 3);
  assert.ok(r.previewText.includes('Import preview') && r.previewText.includes('New1') && r.previewText.includes('Duplicates1') && r.previewText.includes('Conflicts1'), 'preview text: ' + r.previewText);
  assert.deepEqual(r.importCall, { root: REPO.root, prompts: 3, snapshot: 'snap-1' });
  assert.ok(r.importResultText.includes('Import finished') && r.importResultText.includes('1 new'), 'import result: ' + r.importResultText);
  assert.equal(r.docsAfterImport, 4);
  assert.ok(r.rowsAfterImport.indexOf('新条目') >= 0);
  assert.ok(r.maintText.includes('Claude Code') && r.maintText.includes('dry-run') && r.maintText.includes('Read-only') && r.maintText.includes('示例提示'), 'maint: ' + r.maintText);

  assert.deepEqual(r.toolsUsed.sort(), ['fa_ui']);
  assert.equal(r.writeCalls.length, 7, 'pin save, wrong-root save attempt, create, edit, remove, category, import');
  assert.ok(r.writeCalls.every((c) => c.root === REPO.root), 'every write carries the loaded root');
});

/* ============================================================ scenario 3: empty repo, pick, language toggle */

test('empty repo: guide, pick cancel/success, refresh, zh <-> en toggle, no draft capability', { skip: !BROWSER && 'no Chrome/Edge found' }, async (t) => {
  const init = {
    ctx: { theme: 'light', locale: 'zh-CN', cindy: { source: { sessionId: 'sess-2' }, capabilities: [] } },
    repo: { root: null, documents: [], categories: [], issues: [], sync: null },
    pickRoot: 'F:\\picked\\repo',
  };
  const body = `
    await ready();
    out.scope = document.documentElement.dataset.scope;
    out.guideTitle = $('#guide h3').textContent;
    out.guideBtns = $$('#guide [data-act]').map((e) => e.getAttribute('data-act'));
    out.maintHidden = $('#maint').hidden;
    out.refreshDisabled = $('#btnRefresh').disabled;
    out.footL = $('#footL').textContent;
    // cancel pick
    M.pickCancel = true;
    click($('#guide [data-act="pick"]'));
    await waitFor(() => ui('pick').length === 1, 'pick call');
    await waitFor(() => !$('#notice').hidden, 'cancel notice');
    out.cancelNotice = $('#notice').textContent;
    out.cancelKind = $('#notice').className;
    out.stillGuide = !$('#guide').hidden && $('#browse').hidden;
    // successful pick -> empty repo guide
    M.pickCancel = false;
    click($('#guide [data-act="pick"]'));
    await waitFor(() => ui('pick').length === 2, 'pick call 2');
    await waitFor(() => !$('#guide').hidden && /还是空的/.test($('#guide').textContent), 'empty repo guide');
    out.emptyTitle = $('#guide h3').textContent;
    out.emptyBtns = $$('#guide [data-act]').map((e) => e.getAttribute('data-act'));
    out.rootShown = $('#rootPath').textContent;
    out.pickNotice = $('#notice').textContent;
    out.refreshEnabled = !$('#btnRefresh').disabled;
    // refresh
    click($('#btnRefresh'));
    await waitFor(() => ui('refresh').length === 1, 'refresh call');
    await sleep(120);
    out.refreshNoticeHidden = $('#notice').hidden;
    out.afterRefreshGuide = $('#guide h3').textContent;
    // language toggle
    click($('#btnLang'));
    out.langEn = document.documentElement.dataset.lang;
    out.htmlLangEn = document.documentElement.lang;
    out.guideTitleEn = $('#guide h3').textContent;
    out.footEn = $('#footL').textContent;
    out.emptyBtnsEn = $$('#guide [data-act]').map((e) => e.textContent);
    click($('#btnLang'));
    out.langZh = document.documentElement.dataset.lang;
    out.guideTitleZh = $('#guide h3').textContent;
    out.toolsUsed = Array.from(new Set(M.calls.map((c) => c.name)));
    out.ops = calls('fa_ui').map((c) => c.args.op);
  `;
  const r = await withBrowser(t, init, body);

  assert.equal(r.scope, 'task');
  assert.equal(r.guideTitle, '还没有选择本地仓库');
  assert.deepEqual(r.guideBtns, ['pick']);
  assert.equal(r.maintHidden, true, 'sidebar maintenance is hidden in task scope');
  assert.equal(r.refreshDisabled, true);
  assert.ok(r.footL.includes('仅复制'));
  assert.ok(r.cancelNotice.includes('已取消选择'), 'cancel notice: ' + r.cancelNotice);
  assert.ok(r.cancelKind.includes('notice'), 'notice kind: ' + r.cancelKind);
  assert.equal(r.stillGuide, true);
  assert.equal(r.emptyTitle, '仓库还是空的');
  assert.deepEqual(r.emptyBtns, ['refresh'], 'task-scope empty repo points to the sidebar, only refresh here');
  assert.equal(r.rootShown, 'F:\\picked\\repo');
  assert.ok(r.pickNotice.includes('已切换仓库'));
  assert.equal(r.refreshEnabled, true);
  assert.equal(r.refreshNoticeHidden, true);
  assert.equal(r.afterRefreshGuide, '仓库还是空的');
  assert.equal(r.langEn, 'en');
  assert.equal(r.htmlLangEn, 'en');
  assert.equal(r.guideTitleEn, 'This folder is empty');
  assert.ok(r.footEn.includes('Copy only'));
  assert.equal(r.langZh, 'zh');
  assert.equal(r.guideTitleZh, '仓库还是空的');
  assert.deepEqual(r.toolsUsed, ['fa_ui']);
  assert.deepEqual(r.ops, ['list', 'pick', 'pick', 'refresh']);
});

/* ============================================================ scenario 4: variable defaults */

const DOC_DEFAULT = {
  ref: { category: '写作', slug: '润色' },
  frontmatter: {
    title: '润色', slug: '润色', category: '写作', tags: ['常用'], description: '按语气润色文字', pinned: false,
    variables: [{ name: '对象', label: '对象', required: true }, { name: '长度', required: false, defaultValue: '原长度' }],
  },
  body: '请把{{对象}}控制在{{长度:精炼}}，语气{{语气:自然克制}}，日期{{DATE}}。',
  relativePath: '写作/润色.md',
  revision: 'rev-d',
};

test('variable defaults: inline default beats YAML, DATE fills UTC today, defaulted fields are optional and clearable', { skip: !BROWSER && 'no Chrome/Edge found' }, async (t) => {
  const init = {
    ctx: { theme: 'light', locale: 'zh-CN', cindy: { source: { sessionId: 'sess-4', viewId: 'v4' }, capabilities: ['draft'], draft: { revision: 'rev-1' } } },
    repo: { root: 'F:\\demo\\repo', documents: [DOC_DEFAULT], categories: ['写作'], issues: [], sync: null },
  };
  const body = `
    await ready();
    const today = new Date().toISOString().slice(0, 10);
    out.today = today;
    click($('#list .row[data-key="写作/润色"]'));
    await waitFor(() => !$('#fill').hidden, 'fill open');
    out.fieldCount = $$('#fill .fld').length;
    out.fieldLabels = $$('#fill .fl').map((e) => e.textContent.replace(/\\s+/g, ' ').trim());
    out.hints = $$('#fill .fld .fhint').map((e) => e.textContent);
    out.vals0 = {};
    for (const ta of $$('#fill textarea[data-var]')) out.vals0[ta.getAttribute('data-var')] = ta.value;
    out.preview0 = $('#fillPreview').textContent;
    out.disabled0 = $('#fill [data-act="append"]').disabled;
    out.hint0 = $('#fillHint').textContent;
    setInput($('#fill textarea[data-var="对象"]'), '这封邮件');
    out.preview1 = $('#fillPreview').textContent;
    out.disabled1 = $('#fill [data-act="append"]').disabled;
    setInput($('#fill textarea[data-var="语气"]'), '');
    out.preview2 = $('#fillPreview').textContent;
    out.disabled2 = $('#fill [data-act="append"]').disabled;
    setInput($('#fill textarea[data-var="语气"]'), '平和');
    setInput($('#fill textarea[data-var="DATE"]'), '2030-01-02');
    out.preview3 = $('#fillPreview').textContent;
    click($('#fill [data-act="append"]'));
    await waitFor(() => $('#fillMsg') && /已追加/.test($('#fillMsg').textContent), 'append done');
    out.appended = calls('cindy.ui.draft').slice(-1)[0];
  `;
  const r = await withBrowser(t, init, body);

  assert.equal(r.fieldCount, 4);
  assert.ok(r.fieldLabels[0].includes('对象') && r.fieldLabels[0].includes('必填'), 'required label: ' + r.fieldLabels[0]);
  assert.ok(r.fieldLabels[1].includes('长度') && r.fieldLabels[1].includes('选填'), 'yaml default label: ' + r.fieldLabels[1]);
  assert.ok(r.fieldLabels[2].includes('语气') && r.fieldLabels[2].includes('选填'), 'inline default label: ' + r.fieldLabels[2]);
  assert.ok(r.fieldLabels[3].includes('DATE') && r.fieldLabels[3].includes('选填'), 'DATE label: ' + r.fieldLabels[3]);
  assert.deepEqual(r.hints, ['默认：精炼', '默认：自然克制', '默认：' + r.today]);
  assert.deepEqual(r.vals0, { 对象: '', 长度: '精炼', 语气: '自然克制', DATE: r.today });
  assert.equal(r.preview0, `请把{{对象}}控制在精炼，语气自然克制，日期${r.today}。`);
  assert.ok(r.hint0.includes('1'), 'missing hint: ' + r.hint0);
  assert.equal(r.disabled0, true);
  assert.equal(r.preview1, `请把这封邮件控制在精炼，语气自然克制，日期${r.today}。`);
  assert.equal(r.disabled1, false);
  assert.equal(r.preview2, `请把这封邮件控制在精炼，语气，日期${r.today}。`);
  assert.equal(r.disabled2, false, 'cleared optional field does not block');
  assert.equal(r.preview3, '请把这封邮件控制在精炼，语气平和，日期2030-01-02。');
  assert.deepEqual(r.appended.args, { mode: 'append', text: r.preview3 });
});

/* ============================================================ scenario 5: pinyin filter, prefix setting, editor defaults */

test('sidebar: pinyin and multi-term filter, configurable prefix with invalid rejection, editor keeps inline defaults optional', { skip: !BROWSER && 'no Chrome/Edge found' }, async (t) => {
  const polish = {
    ref: { category: '写作', slug: '润色' },
    frontmatter: { title: '润色', slug: '润色', category: '写作', tags: ['改写'], description: '按语气润色文字', pinned: false, variables: [] },
    body: '请润色这封邮件。', relativePath: '写作/润色.md', revision: 'rev-p',
  };
  const week = {
    ref: { category: '写作', slug: '周报' },
    frontmatter: { title: '周报整理', slug: '周报', category: '写作', tags: ['工作'], description: '整理周报', pinned: false, variables: [] },
    body: '整理本周进展。', relativePath: '写作/周报.md', revision: 'rev-w',
  };
  const code = {
    ref: { category: '编程', slug: 'code-review' },
    frontmatter: { title: 'Code Review', slug: 'code-review', category: '编程', tags: ['code'], description: '逐行审查清单', pinned: false, variables: [] },
    body: 'Review the diff.', relativePath: '编程/code-review.md', revision: 'rev-c',
  };
  const init = {
    ctx: { theme: 'light', locale: 'zh-CN', cindy: { source: { viewId: 'shelf' }, capabilities: [] } },
    repo: { root: 'F:\\demo\\repo', documents: [week, polish, code], categories: ['写作', '编程'], issues: [], sync: null },
  };
  const body = `
    await ready();
    out.prefixInitial = $('#prefixInput').value;
    out.rowsAll = texts('#list .row .tt');
    setInput($('#q'), 'rs');
    await waitFor(() => $$('#list .row').length === 1, 'pinyin rs');
    out.rowsRs = texts('#list .row .tt');
    setInput($('#q'), 'zb');
    await waitFor(() => $$('#list .row').length === 1, 'pinyin zb');
    out.rowsZb = texts('#list .row .tt');
    setInput($('#q'), 'xz 周报');
    await waitFor(() => $$('#list .row').length === 1, 'multi-term');
    out.rowsTerms = texts('#list .row .tt');
    setInput($('#q'), '');
    await waitFor(() => $$('#list .row').length === 3, 'cleared');
    // save a valid prefix
    setInput($('#prefixInput'), 'FP');
    click($('#maint [data-act="save-prefix"]'));
    await waitFor(() => $('#notice') && /补全前缀已设为 \\/fp/.test($('#notice').textContent), 'prefix saved');
    out.setCall = ui('set-prefix')[0].args;
    out.prefixAfter = $('#prefixInput').value;
    out.prefixNotice = $('#notice').textContent;
    out.prefixHint = $('#maint').textContent.includes('/fp');
    // reject an invalid prefix and keep the previous value
    setInput($('#prefixInput'), 'bad prefix');
    click($('#maint [data-act="save-prefix"]'));
    await waitFor(() => $('#notice') && /前缀只能包含/.test($('#notice').textContent), 'prefix rejected');
    out.prefixAfterInvalid = $('#prefixInput').value;
    out.invalidNotice = $('#notice').textContent;
    out.invalidKind = $('#notice').className;
    // editor: inline defaults mark variables optional and are saved as required:false
    click($('#maint [data-act="new"]'));
    await waitFor(() => !$('#editor').hidden, 'editor open');
    setInput($('#edTitle'), '润色助手');
    setInput($('#edCategory'), '写作');
    setInput($('#edSlug'), 'tone');
    setInput($('#edBody'), '请用{{语气:自然克制}}的语气，日期{{DATE}}，对象{{对象}}。');
    out.edVars = texts('#edVars .vchip');
    $('#edForm').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await waitFor(() => ui('save').length === 1 && !$('#browse').hidden, 'created');
    out.createdVars = ui('save')[0].args.document.frontmatter.variables;
    out.createdBody = ui('save')[0].args.document.body;
  `;
  const r = await withBrowser(t, init, body);

  assert.equal(r.prefixInitial, 'fa');
  assert.deepEqual(r.rowsAll, ['周报整理', '润色', 'Code Review']);
  assert.deepEqual(r.rowsRs, ['润色']);
  assert.deepEqual(r.rowsZb, ['周报整理']);
  assert.deepEqual(r.rowsTerms, ['周报整理']);

  assert.deepEqual(r.setCall, { op: 'set-prefix', prefix: 'FP' });
  assert.equal(r.prefixAfter, 'fp');
  assert.ok(r.prefixNotice.includes('补全前缀已设为 /fp'));
  assert.equal(r.prefixHint, true, 'hint reflects the saved prefix');
  assert.equal(r.prefixAfterInvalid, 'fp', 'invalid input does not replace the saved prefix');
  assert.ok(r.invalidNotice.includes('前缀只能包含') && !r.invalidNotice.includes('Prefix must'), 'localized error: ' + r.invalidNotice);
  assert.ok(r.invalidKind.includes('err'));

  assert.deepEqual(r.edVars, ['语气选填', 'DATE选填', '对象必填']);
  assert.deepEqual(r.createdVars, [{ name: '语气', required: false }, { name: 'DATE', required: false }, { name: '对象', required: true }]);
  assert.equal(r.createdBody, '请用{{语气:自然克制}}的语气，日期{{DATE}}，对象{{对象}}。');
});
