/**
 * Studio server contract: startStudio lifecycle, Host/Origin/token guards,
 * revision-protected writes, core search/render, sync status, JSON import /
 * export and the isolated CLI launcher.
 *
 * Every temporary file lives under <project>/tmp/studio; HOME, USERPROFILE,
 * TMP and TEMP are redirected there before any studio code runs.
 */
import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(here, '..');
const STUDIO = path.join(ROOT, 'packages', 'studio');
const STARTER = path.join(ROOT, 'examples', 'starter');

const RUN_DIR = path.join(ROOT, 'tmp', 'studio', `run-${process.pid}-${Date.now().toString(36)}`);
const ISO_HOME = path.join(RUN_DIR, 'homes', 'empty-home');
const ISO_TMP = path.join(RUN_DIR, 'tmp');
mkdirSync(ISO_HOME, { recursive: true });
mkdirSync(ISO_TMP, { recursive: true });
const ORIGINAL_ENV = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, TMP: process.env.TMP, TEMP: process.env.TEMP };
process.env.HOME = ISO_HOME;
process.env.USERPROFILE = ISO_HOME;
process.env.TMP = ISO_TMP;
process.env.TEMP = ISO_TMP;

const core = await import(pathToFileURL(path.join(ROOT, 'packages', 'core', 'src', 'index.mjs')).href);
const { startStudio } = await import(pathToFileURL(path.join(STUDIO, 'server.mjs')).href);
const syncCore = await import(pathToFileURL(path.join(ROOT, 'packages', 'core', 'src', 'sync.mjs')).href);

const servers = [];
function track(server) {
  servers.push(server);
  return server;
}

async function stopServer(server) {
  if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  await new Promise((resolve) => server.close(() => resolve()));
}

after(async () => {
  for (const server of servers) {
    try {
      await stopServer(server);
    } catch {
      // already closed
    }
  }
  for (const [key, value] of Object.entries(ORIGINAL_ENV)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(RUN_DIR, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
});

/* ------------------------------------------------------------------ helpers */

function rawRequest(baseUrl, { method = 'GET', path: requestPath = '/', headers = {}, body } = {}) {
  const target = new URL(baseUrl);
  const outgoingHeaders = { ...headers };
  if (body !== undefined && !Object.keys(outgoingHeaders).some((name) => name.toLowerCase() === 'content-length')) {
    const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    outgoingHeaders['Content-Length'] = Buffer.byteLength(payload);
    body = payload;
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = httpRequest({ host: target.hostname, port: target.port, method, path: requestPath, headers: outgoingHeaders }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        const buffer = Buffer.concat(chunks);
        const text = buffer.toString('utf8');
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        resolve({ status: res.statusCode, headers: res.headers, text, json, buffer });
      });
    });
    req.on('error', (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    if (body !== undefined) req.write(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    req.end();
  });
}

async function clientFor(url) {
  const origin = new URL(url).origin;
  const page = await rawRequest(url, { path: '/' });
  const token = /<meta name="fa-studio-token" content="([0-9a-f]+)">/.exec(page.text)?.[1];
  assert.ok(token, 'page embeds the session token');
  return {
    url,
    origin,
    token,
    page,
    get: (requestPath, headers = {}) => rawRequest(url, { path: requestPath, headers: { 'X-FA-Token': token, ...headers } }),
    send: (method, requestPath, body, headers = {}) => rawRequest(url, {
      method,
      path: requestPath,
      headers: { 'X-FA-Token': token, Origin: origin, 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  };
}

function promptFile({ title, category, slug, tags = [], description = '', pinned = false, variables = [] }, body) {
  const lines = ['---', `title: ${title}`, `category: ${category}`, `slug: ${slug}`, `tags: [${tags.join(', ')}]`, `description: ${description}`, `pinned: ${pinned ? 'true' : 'false'}`];
  if (variables.length === 0) lines.push('variables: []');
  else {
    lines.push('variables:');
    for (const variable of variables) {
      lines.push(`  - name: ${variable.name}`);
      if (variable.required !== undefined) lines.push(`    required: ${variable.required ? 'true' : 'false'}`);
      if (variable.defaultValue !== undefined) lines.push(`    defaultValue: ${variable.defaultValue}`);
    }
  }
  lines.push('---');
  return `${lines.join('\n')}\n${body}`;
}

function writeFixture(root, relativePath, content) {
  const full = path.join(root, ...relativePath.split('/'));
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content, 'utf8');
  return full;
}

function repoDir(name) {
  return path.join(RUN_DIR, 'repos', name);
}

function copyStarter(name) {
  const dir = repoDir(name);
  mkdirSync(dir, { recursive: true });
  cpSync(STARTER, dir, { recursive: true });
  return dir;
}

const BRIEF_BODY = '请为{{读者}}写一份不超过{{字数}}字的摘要。先说结论，再列出对{{读者}}最有用的依据。材料如下。\n';
const SUMMARY_BODY = '面向{{受众}}，在{{DATE}}之前完成。再次提醒{{受众}}：语气{{语气:温和}}。\n';

const fixtures = {};

before(async () => {
  // repoA: starter (7) + brief (required vars) + summary (duplicate var, DATE, inline default) = 9
  fixtures.repoA = copyStarter('a');
  writeFixture(fixtures.repoA, '写作/brief.md', promptFile({ title: '指定读者的摘要', category: '写作', slug: 'brief', tags: ['摘要'], description: '按读者和字数限制改写材料。', variables: [{ name: '读者', required: true }, { name: '字数', required: true }] }, BRIEF_BODY));
  writeFixture(fixtures.repoA, '写作/summary.md', promptFile({ title: '受众摘要', category: '写作', slug: 'summary', tags: ['摘要', '常用'], description: '面向不同受众的摘要模板。', variables: [] }, SUMMARY_BODY));

  fixtures.repoEdit = copyStarter('edit');
  fixtures.repoB = copyStarter('b');
  fixtures.repoC = copyStarter('c');
  fixtures.repoP = copyStarter('p');
  fixtures.repoSync = copyStarter('sync');
  fixtures.repoBin = copyStarter('bin');

  fixtures.repoEmpty = repoDir('empty');
  mkdirSync(fixtures.repoEmpty, { recursive: true });

  fixtures.repoBad = repoDir('bad');
  writeFixture(fixtures.repoBad, '测试/ok.md', promptFile({ title: '可用条目', category: '测试', slug: 'ok', tags: [], description: '正常文件。' }, '正文。\n'));
  writeFixture(fixtures.repoBad, '测试/broken.md', 'not a frontmatter file\n');

  // One unrecorded file per sync target, plus files that must NOT be counted.
  fixtures.homeDetect = path.join(RUN_DIR, 'homes', 'detect');
  const detectPaths = [
    ['.claude', 'commands', 'fa', '写作', '润色.md'],
    ['.codex', 'prompts', 'fa-写作-润色.md'],
    ['.cursor', 'commands', 'fa-写作-润色.md'],
    ['.gemini', 'commands', 'fa', 'xz', 'rs.toml'],
    ['.config', 'opencode', 'commands', 'fa', '写作', '润色.md'],
    ['.agents', 'skills', 'fa-xz-rs', 'SKILL.md'],
    ['.fa-prompts', 'openwebui', 'fa-写作-润色.json'],
  ];
  for (const parts of detectPaths) writeFixture(fixtures.homeDetect, parts.join('/'), '# stray file\n');
  writeFileSync(path.join(fixtures.homeDetect, '.codex', 'prompts', 'notes.txt'), 'not markdown\n', 'utf8');
  writeFileSync(path.join(fixtures.homeDetect, '.codex', 'prompts', 'other-prompt.md'), 'wrong prefix\n', 'utf8');

  const start = async (root, extra = {}) => {
    const started = await startStudio({ root, prefix: 'fa', home: ISO_HOME, projectRoot: ROOT, port: 0, ...extra });
    track(started.server);
    return started;
  };

  fixtures.sA = await start(fixtures.repoA);
  fixtures.cA = await clientFor(fixtures.sA.url);
  fixtures.sEdit = await start(fixtures.repoEdit);
  fixtures.cEdit = await clientFor(fixtures.sEdit.url);
  fixtures.sB = await start(fixtures.repoB);
  fixtures.cB = await clientFor(fixtures.sB.url);
  fixtures.sC = await start(fixtures.repoC);
  fixtures.cC = await clientFor(fixtures.sC.url);
  fixtures.sEmpty = await start(fixtures.repoEmpty);
  fixtures.cEmpty = await clientFor(fixtures.sEmpty.url);
  fixtures.sBad = await start(fixtures.repoBad);
  fixtures.cBad = await clientFor(fixtures.sBad.url);
  fixtures.sPrefix = await start(fixtures.repoP, { prefix: 'PP' });
  fixtures.cPrefix = await clientFor(fixtures.sPrefix.url);
  fixtures.sSync = await start(fixtures.repoSync);
  fixtures.cSync = await clientFor(fixtures.sSync.url);
  fixtures.sDetect = await start(fixtures.repoSync, { home: fixtures.homeDetect });
  fixtures.cDetect = await clientFor(fixtures.sDetect.url);
});

/* ------------------------------------------------------------- core contract */

test('core exports consumed by studio match the shared contract', () => {
  assert.equal(typeof core.templateSpecs, 'function');
  assert.equal(typeof core.initials, 'function');
  assert.equal(typeof core.searchScore, 'function');
  assert.equal(typeof core.variables, 'function');
  assert.equal(typeof core.render, 'function');

  const today = new Date().toISOString().slice(0, 10);
  const specs = core.templateSpecs('{{语气:自然克制}} {{DATE}} {{必填}}', [{ name: '必填', required: true }]);
  assert.deepEqual(specs.map((spec) => spec.name), ['语气', 'DATE', '必填']);
  assert.equal(specs[0].required, false);
  assert.equal(specs[0].defaultValue, '自然克制');
  assert.equal(specs[1].required, false);
  assert.equal(specs[1].defaultValue, today);
  assert.equal(specs[2].required, true);
  assert.equal(specs[2].defaultValue, undefined);
  assert.ok(core.variables('{{a}} {{DATE}} {{a}}').includes('DATE'));
  assert.match(core.initials('润色'), /^[a-z]+$/);
  const summary = { title: '润色', slug: '润色', category: '写作', tags: ['常用'], description: '保留事实和作者口吻，删去重复。', pinned: true };
  assert.ok(core.searchScore(summary, ['润色']) > 0);
  assert.equal(core.searchScore(summary, ['zzzz']), -1);
});

/* ------------------------------------------------------------- startStudio */

test('startStudio validates options, binds 127.0.0.1 and returns { url, server }', async () => {
  await assert.rejects(() => startStudio({}), (error) => error.code === 'INVALID_INPUT');
  await assert.rejects(() => startStudio({ root: path.join(RUN_DIR, 'does-not-exist') }), (error) => error.code === 'NOT_FOUND');
  await assert.rejects(() => startStudio({ root: fixtures.repoA, port: 70000 }), (error) => error.code === 'INVALID_INPUT');
  await assert.rejects(() => startStudio({ root: fixtures.repoA, port: 1.5 }), (error) => error.code === 'INVALID_INPUT');
  await assert.rejects(() => startStudio({ root: fixtures.repoA, port: '80' }), (error) => error.code === 'INVALID_INPUT');
  await assert.rejects(() => startStudio({ root: fixtures.repoA, prefix: '../evil' }), (error) => error.code === 'INVALID_INPUT');
  await assert.rejects(() => startStudio({ root: fixtures.repoA, prefix: 'a b' }), (error) => error.code === 'INVALID_INPUT');

  const { url, server } = fixtures.sA;
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  const address = server.address();
  assert.equal(address.address, '127.0.0.1', 'loopback only');
  assert.ok(address.port > 0);
  assert.equal(url, `http://127.0.0.1:${address.port}/`);

  // Port already in use is reported instead of silently picking another one.
  await assert.rejects(() => startStudio({ root: fixtures.repoA, home: ISO_HOME, projectRoot: ROOT, port: address.port }));

  // Prefix keeps the caller's exact casing (it is part of sync paths and command names).
  const meta = await fixtures.cPrefix.get('/api/index');
  assert.equal(meta.status, 200);
  assert.equal(meta.json.app.prefix, 'PP');
  assert.equal(meta.json.app.version, '1.0.0');
});

/* ------------------------------------------------------------ static assets */

test('static routes: exact allowlist, token injection, icon, headers', async () => {
  const { cA, sA } = fixtures;
  const page = cA.page;
  assert.equal(page.status, 200);
  assert.match(page.headers['content-type'], /^text\/html; charset=utf-8/);
  assert.ok(page.text.includes(`<meta name="fa-studio-token" content="${cA.token}">`));
  assert.ok(!page.text.includes('__FA_TOKEN__'));
  assert.ok(page.text.includes('FA 提示词仓'));
  assert.match(page.headers['content-security-policy'], /default-src 'none'/);
  assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.match(page.headers['content-security-policy'], /script-src 'self'/);
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.headers['x-frame-options'], 'DENY');
  assert.equal(page.headers['referrer-policy'], 'no-referrer');
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.headers['access-control-allow-origin'], undefined);

  const js = await cA.get('/app.js');
  assert.equal(js.status, 200);
  assert.match(js.headers['content-type'], /^text\/javascript/);
  const lib = await cA.get('/lib.js');
  assert.equal(lib.status, 200);
  const css = await cA.get('/studio.css');
  assert.equal(css.status, 200);
  assert.match(css.headers['content-type'], /^text\/css/);

  const icon = await cA.get('/icon.png');
  assert.equal(icon.status, 200);
  assert.equal(icon.headers['content-type'], 'image/png');
  const designIcon = readFileSync(path.join(ROOT, 'design', 'icons', 'fa-icon-a-frost-night-256.png'));
  assert.deepEqual(icon.buffer, designIcon, 'serves design/icons/fa-icon-a-frost-night-256.png');

  const favicon = await cA.get('/favicon.ico');
  assert.equal(favicon.status, 204);

  // Nothing outside the allowlist is reachable.
  for (const probe of ['/server.mjs', '/bin.mjs', '/src/handlers.mjs', '/../server.mjs', '/%2e%2e/server.mjs', '/public/app.js', '/index.html/../server.mjs', '/package.json']) {
    const res = await cA.get(probe);
    assert.equal(res.status, 404, `${probe} must not be served`);
  }
  const postStatic = await rawRequest(sA.url, { method: 'POST', path: '/', headers: { 'X-FA-Token': cA.token, Origin: cA.origin, 'Content-Type': 'application/json' }, body: '{}' });
  assert.equal(postStatic.status, 405);
  assert.equal(postStatic.json.error.code, 'METHOD_NOT_ALLOWED');
});

/* ---------------------------------------------------- Host / Origin / token */

test('strict Host allowlist rejects rebinding hosts', async () => {
  const { url } = fixtures.sA;
  const cA = fixtures.cA;
  const port = new URL(url).port;
  for (const host of ['evil.example', 'evil.example:' + port, `127.0.0.1:${Number(port) + 1}`, `127.0.0.1`, `[::1]:${port}`, `localhost.:${port}`, `127.0.0.1.evil.example:${port}`]) {
    const res = await rawRequest(url, { path: '/', headers: { Host: host } });
    assert.equal(res.status, 403, `Host ${host} must be rejected`);
    assert.equal(res.json.error.code, 'FORBIDDEN_HOST');
    const api = await rawRequest(url, { path: '/api/index', headers: { Host: host, 'X-FA-Token': cA.token } });
    assert.equal(api.status, 403, `Host ${host} must be rejected on API too`);
  }
  const local = await rawRequest(url, { path: '/', headers: { Host: `localhost:${port}` } });
  assert.equal(local.status, 200, 'localhost with the exact port is accepted');
  const localApi = await rawRequest(url, { path: '/api/index', headers: { Host: `localhost:${port}`, Origin: `http://localhost:${port}`, 'X-FA-Token': cA.token } });
  assert.equal(localApi.status, 200);
});

test('strict Origin: foreign origins are rejected everywhere, even on GET', async () => {
  const { url } = fixtures.sA;
  const cA = fixtures.cA;
  const port = new URL(url).port;
  for (const origin of ['http://evil.example', `http://127.0.0.1:${Number(port) + 1}`, `https://127.0.0.1:${port}`, 'null', `http://127.0.0.1.evil.example:${port}`, 'http://127.0.0.1']) {
    const api = await rawRequest(url, { path: '/api/index', headers: { 'X-FA-Token': cA.token, Origin: origin } });
    assert.equal(api.status, 403, `Origin ${origin} must be rejected`);
    assert.equal(api.json.error.code, 'FORBIDDEN_ORIGIN');
    assert.equal(api.headers['access-control-allow-origin'], undefined);
  }
  const good = await rawRequest(url, { path: '/api/index', headers: { 'X-FA-Token': cA.token, Origin: cA.origin } });
  assert.equal(good.status, 200);
  const localOrigin = await rawRequest(url, { path: '/api/index', headers: { 'X-FA-Token': cA.token, Origin: `http://localhost:${port}` } });
  assert.equal(localOrigin.status, 200);
});

test('session token is required for every API route', async () => {
  const { url } = fixtures.sA;
  const cA = fixtures.cA;
  for (const requestPath of ['/api/index', '/api/search?q=x', '/api/prompt?category=%E5%86%99%E4%BD%9C&slug=brief', '/api/sync', '/api/export']) {
    const missing = await rawRequest(url, { path: requestPath });
    assert.equal(missing.status, 401, `${requestPath} without token`);
    assert.equal(missing.json.error.code, 'UNAUTHORIZED');
    const wrong = await rawRequest(url, { path: requestPath, headers: { 'X-FA-Token': 'f'.repeat(48) } });
    assert.equal(wrong.status, 401, `${requestPath} with wrong token`);
    const short = await rawRequest(url, { path: requestPath, headers: { 'X-FA-Token': cA.token.slice(0, 10) } });
    assert.equal(short.status, 401, `${requestPath} with truncated token`);
  }
  const rendered = await rawRequest(url, { method: 'POST', path: '/api/render', headers: { Origin: cA.origin, 'Content-Type': 'application/json' }, body: { body: 'hi', values: {} } });
  assert.equal(rendered.status, 401, 'mutations need the token as well');
});

test('mutating requests need Origin, JSON content type and same-site fetch metadata', async () => {
  const { url } = fixtures.sA;
  const cA = fixtures.cA;
  const token = cA.token;
  const noOrigin = await rawRequest(url, { method: 'POST', path: '/api/render', headers: { 'X-FA-Token': token, 'Content-Type': 'application/json' }, body: { body: 'hi', values: {} } });
  assert.equal(noOrigin.status, 403);
  assert.equal(noOrigin.json.error.code, 'ORIGIN_REQUIRED');

  const plain = await rawRequest(url, { method: 'POST', path: '/api/render', headers: { 'X-FA-Token': token, Origin: cA.origin, 'Content-Type': 'text/plain' }, body: JSON.stringify({ body: 'hi', values: {} }) });
  assert.equal(plain.status, 415);
  assert.equal(plain.json.error.code, 'UNSUPPORTED_MEDIA_TYPE');

  const form = await rawRequest(url, { method: 'POST', path: '/api/render', headers: { 'X-FA-Token': token, Origin: cA.origin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'body=hi' });
  assert.equal(form.status, 415);

  const crossSite = await rawRequest(url, { method: 'POST', path: '/api/render', headers: { 'X-FA-Token': token, Origin: cA.origin, 'Content-Type': 'application/json', 'Sec-Fetch-Site': 'cross-site' }, body: { body: 'hi', values: {} } });
  assert.equal(crossSite.status, 403);
  assert.equal(crossSite.json.error.code, 'FORBIDDEN_ORIGIN');

  const sameOriginFetch = await rawRequest(url, { method: 'POST', path: '/api/render', headers: { 'X-FA-Token': token, Origin: cA.origin, 'Content-Type': 'application/json; charset=utf-8', 'Sec-Fetch-Site': 'same-origin' }, body: { body: 'hi', values: {} } });
  assert.equal(sameOriginFetch.status, 200);
  assert.equal(sameOriginFetch.json.text, 'hi');

  const badJson = await rawRequest(url, { method: 'POST', path: '/api/render', headers: { 'X-FA-Token': token, Origin: cA.origin, 'Content-Type': 'application/json' }, body: '{not json' });
  assert.equal(badJson.status, 400);
  assert.equal(badJson.json.error.code, 'INVALID_JSON');

  const arrayBody = await rawRequest(url, { method: 'POST', path: '/api/render', headers: { 'X-FA-Token': token, Origin: cA.origin, 'Content-Type': 'application/json' }, body: '[]' });
  assert.equal(arrayBody.status, 400);
  assert.equal(arrayBody.json.error.code, 'INVALID_JSON');

  const emptyBody = await rawRequest(url, { method: 'POST', path: '/api/render', headers: { 'X-FA-Token': token, Origin: cA.origin, 'Content-Type': 'application/json' }, body: '' });
  assert.equal(emptyBody.status, 400);
  assert.equal(emptyBody.json.error.code, 'INVALID_JSON');

  // Unknown API path and wrong method.
  const unknown = await cA.get('/api/nope');
  assert.equal(unknown.status, 404);
  const wrongMethod = await cA.send('PATCH', '/api/index', {});
  assert.equal(wrongMethod.status, 405);
  assert.ok(String(wrongMethod.headers.allow).includes('GET'));
});

test('oversized declared bodies are rejected with 413', async () => {
  const { url } = fixtures.sA;
  const cA = fixtures.cA;
  const target = new URL(url);
  const status = await new Promise((resolve, reject) => {
    const req = httpRequest({
      host: target.hostname,
      port: target.port,
      method: 'POST',
      path: '/api/render',
      headers: { 'X-FA-Token': cA.token, Origin: cA.origin, 'Content-Type': 'application/json', 'Content-Length': String(64 * 1024 * 1024) },
    }, (res) => {
      res.resume();
      res.on('end', () => {
        req.destroy();
        resolve(res.statusCode);
      });
    });
    req.on('error', () => {});
    req.flushHeaders();
    setTimeout(() => reject(new Error('no 413 response')), 4000).unref();
  });
  assert.equal(status, 413);
});

/* --------------------------------------------------- index / prompt / search */

test('GET /api/index lists categories, pinned-first prompts and validation state', async () => {
  const res = await fixtures.cA.get('/api/index');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-type'], /^application\/json/);
  const body = res.json;
  assert.equal(body.app.name, 'FA 提示词仓 Studio');
  assert.equal(body.app.version, '1.0.0');
  assert.equal(body.app.prefix, 'fa');
  assert.equal(body.repo.root, fixtures.repoA);
  assert.equal(body.repo.promptCount, 9);
  assert.match(body.repo.revision, /^sha256:[0-9a-f]{64}$/);
  assert.equal(body.ok, true);
  assert.deepEqual(body.issues, []);
  assert.deepEqual(body.categories.map((category) => [category.name, category.promptCount]), [['Research', 1], ['写作', 4], ['协作', 1], ['开发', 3]]);

  assert.equal(body.prompts.length, 9);
  assert.deepEqual(body.prompts.map((prompt) => `${prompt.ref.category}/${prompt.ref.slug}`), [
    '写作/润色',
    'Research/brief',
    '写作/brief',
    '写作/outline',
    '写作/summary',
    '协作/handoff',
    '开发/architecture',
    '开发/debug',
    '开发/review',
  ], 'pinned prompts first, then sorted by path');
  const polish = body.prompts[0];
  assert.equal(polish.title, '润色');
  assert.equal(polish.pinned, true);
  assert.deepEqual(polish.tags, ['写作', 'editing', '常用']);
  assert.deepEqual(polish.variables, ['语气']);
  assert.equal(polish.requiredCount, 0);
  assert.match(polish.revision, /^sha256:[0-9a-f]{64}$/);
  assert.ok(polish.charCount > 0);
  assert.ok(polish.excerpt.length > 0);
  const brief = body.prompts.find((prompt) => prompt.ref.category === '写作' && prompt.ref.slug === 'brief');
  assert.deepEqual(brief.variables, ['读者', '字数']);
  assert.equal(brief.requiredCount, 2);
});

test('GET /api/prompt returns specs merged from inline defaults, DATE and declarations', async () => {
  const today = new Date().toISOString().slice(0, 10);
  const polish = await fixtures.cA.get('/api/prompt?category=' + encodeURIComponent('写作') + '&slug=' + encodeURIComponent('润色'));
  assert.equal(polish.status, 200);
  const p = polish.json.prompt;
  assert.equal(p.ref.category, '写作');
  assert.equal(p.ref.slug, '润色');
  assert.match(p.revision, /^sha256:/);
  assert.deepEqual(p.specs, [{ name: '语气', required: false, defaultValue: '自然克制' }]);
  assert.deepEqual(p.occurrences, { 语气: 1 });
  assert.deepEqual(p.merged, []);
  assert.ok(p.body.includes('{{语气:自然克制}}'));
  assert.equal(p.frontmatter.pinned, true);

  const summary = (await fixtures.cA.get('/api/prompt?category=' + encodeURIComponent('写作') + '&slug=summary')).json.prompt;
  assert.deepEqual(summary.specs.map((spec) => spec.name), ['受众', 'DATE', '语气']);
  assert.deepEqual(summary.specs[0], { name: '受众', required: true });
  assert.equal(summary.specs[1].required, false);
  assert.equal(summary.specs[1].defaultValue, today);
  assert.equal(summary.specs[2].required, false);
  assert.equal(summary.specs[2].defaultValue, '温和');
  assert.deepEqual(summary.occurrences, { 受众: 2, DATE: 1, 语气: 1 });
  assert.deepEqual(summary.merged, ['受众']);

  const brief = (await fixtures.cA.get('/api/prompt?category=' + encodeURIComponent('写作') + '&slug=brief')).json.prompt;
  assert.deepEqual(brief.specs, [{ name: '读者', required: true }, { name: '字数', required: true }]);

  const missing = await fixtures.cA.get('/api/prompt?category=' + encodeURIComponent('写作') + '&slug=nope');
  assert.equal(missing.status, 404);
  assert.equal(missing.json.error.code, 'NOT_FOUND');

  for (const bad of ['category=..&slug=x', 'category=' + encodeURIComponent('a/b') + '&slug=x', 'category=&slug=']) {
    const res = await fixtures.cA.get('/api/prompt?' + bad);
    assert.ok([400, 403].includes(res.status), `${bad} → ${res.status}`);
    assert.ok(res.json.error);
  }
});

test('GET /api/search runs core ranking with prefix stripping, filters and enrichment', async () => {
  const { cA } = fixtures;

  const hit = await cA.get('/api/search?q=' + encodeURIComponent('润色'));
  assert.equal(hit.status, 200);
  assert.equal(hit.json.q, '润色');
  assert.deepEqual(hit.json.terms, ['润色']);
  assert.ok(hit.json.total >= 1);
  assert.equal(hit.json.items[0].ref.category, '写作');
  assert.equal(hit.json.items[0].ref.slug, '润色');
  assert.ok(typeof hit.json.coreMs === 'number' && hit.json.coreMs >= 0);
  for (const item of hit.json.items) {
    assert.ok(item.title && item.ref && typeof item.charCount === 'number' && typeof item.excerpt === 'string' && item.revision);
  }

  const prefixed = await cA.get('/api/search?q=' + encodeURIComponent('fa:写作'));
  assert.equal(prefixed.status, 200);
  assert.deepEqual(prefixed.json.terms, ['写作']);
  assert.ok(prefixed.json.items.some((item) => item.ref.category === '写作'));
  assert.ok(prefixed.json.items.every((item) => item.ref.category === '写作' || (item.tags ?? []).some((tag) => tag.includes('写作')) || item.description.includes('写作')));

  // Command prefix stripping stays case-insensitive, while the configured prefix keeps its casing.
  const prefixedP = await fixtures.cPrefix.get('/api/search?q=' + encodeURIComponent('pp:润色'));
  assert.equal(prefixedP.json.items[0].ref.slug, '润色');
  assert.deepEqual(prefixedP.json.terms, ['润色']);
  const prefixedUpper = await fixtures.cPrefix.get('/api/search?q=' + encodeURIComponent('PP:润色'));
  assert.equal(prefixedUpper.json.items[0].ref.slug, '润色');
  assert.deepEqual(prefixedUpper.json.terms, ['润色']);

  const none = await cA.get('/api/search?q=' + encodeURIComponent('绝对不存在的词xyz'));
  assert.equal(none.status, 200);
  assert.equal(none.json.total, 0);
  assert.deepEqual(none.json.items, []);

  const all = await cA.get('/api/search?q=');
  assert.equal(all.json.total, 9);
  assert.equal(all.json.items[0].ref.slug, '润色', 'empty query keeps pinned-first order');

  const dev = await cA.get('/api/search?q=&category=' + encodeURIComponent('开发'));
  assert.equal(dev.json.total, 3);
  assert.ok(dev.json.items.every((item) => item.ref.category === '开发'));

  const pinned = await cA.get('/api/search?q=&pinned=1');
  assert.ok(pinned.json.total >= 1);
  assert.ok(pinned.json.items.every((item) => item.pinned === true));

  const limited = await cA.get('/api/search?q=&limit=2');
  assert.equal(limited.json.items.length, 2);
  assert.equal(limited.json.total, 9);

  const badLimit = await cA.get('/api/search?q=&limit=abc');
  assert.equal(badLimit.status, 400);
  assert.equal(badLimit.json.error.code, 'INVALID_INPUT');

  const twoTerms = await cA.get('/api/search?q=' + encodeURIComponent('摘要 读者'));
  assert.ok(twoTerms.json.total >= 1);
  assert.ok(twoTerms.json.items.some((item) => item.ref.slug === 'brief'));
  assert.deepEqual(twoTerms.json.terms, ['摘要', '读者']);
});

/* -------------------------------------------------------------- variables */

test('POST /api/specs derives ordered specs and occurrences from core', async () => {
  const res = await fixtures.cA.send('POST', '/api/specs', { body: '{{b}} {{a:1}} {{b}} {{DATE}}', variables: [{ name: 'b', required: true }] });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.specs.map((spec) => spec.name), ['b', 'a', 'DATE']);
  assert.equal(res.json.specs[0].required, true);
  assert.equal(res.json.specs[1].required, false);
  assert.equal(res.json.specs[1].defaultValue, '1');
  assert.equal(res.json.specs[2].defaultValue, new Date().toISOString().slice(0, 10));
  assert.deepEqual(res.json.occurrences, { b: 2, a: 1, DATE: 1 });
  assert.deepEqual(res.json.variables, ['b', 'a', 'DATE']);

  const declaredOptional = await fixtures.cA.send('POST', '/api/specs', { body: '{{x}}', variables: [{ name: 'x', required: false, defaultValue: '默认' }] });
  assert.equal(declaredOptional.status, 200);
  assert.deepEqual(declaredOptional.json.specs, [{ name: 'x', required: false, defaultValue: '默认' }]);

  const conflict = await fixtures.cA.send('POST', '/api/specs', { body: '{{x}}', variables: [{ name: 'x', required: true }, { name: 'x', required: false }] });
  assert.equal(conflict.status, 422);
  assert.equal(conflict.json.error.code, 'VALIDATION_FAILED');
});

test('POST /api/render applies core rules: required, defaults, DATE, duplicate merge, literal values', async () => {
  const briefBody = BRIEF_BODY;
  const missing = await fixtures.cA.send('POST', '/api/render', { body: briefBody, variables: [], values: {} });
  assert.equal(missing.status, 422);
  assert.equal(missing.json.error.code, 'VALIDATION_FAILED');
  assert.equal(missing.json.error.details.variable, '读者');

  const blank = await fixtures.cA.send('POST', '/api/render', { body: briefBody, variables: [], values: { 读者: '   ', 字数: '80' } });
  assert.equal(blank.status, 422);
  assert.equal(blank.json.error.details.variable, '读者');
  assert.equal(blank.json.error.details.reason, 'blank');

  const ok = await fixtures.cA.send('POST', '/api/render', { body: briefBody, variables: [], values: { 读者: '小周', 字数: '80' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.text, '请为小周写一份不超过80字的摘要。先说结论，再列出对小周最有用的依据。材料如下。\n');
  assert.equal(ok.json.replaced, 2);
  assert.deepEqual(ok.json.resolved.map((item) => [item.name, item.value, item.source, item.count]), [['读者', '小周', 'input', 2], ['字数', '80', 'input', 1]]);

  // Duplicate variable filled once; DATE override; inline default when the key is omitted.
  const summary = await fixtures.cA.send('POST', '/api/render', { body: SUMMARY_BODY, variables: [], values: { 受众: '新同学', DATE: '2026-01-02' } });
  assert.equal(summary.status, 200);
  assert.equal(summary.json.text, '面向新同学，在2026-01-02之前完成。再次提醒新同学：语气温和。\n');
  assert.deepEqual(summary.json.resolved.map((item) => [item.name, item.source, item.value]), [['受众', 'input', '新同学'], ['DATE', 'input', '2026-01-02'], ['语气', 'default', '温和']]);

  // DATE falls back to today's UTC date.
  const dated = await fixtures.cA.send('POST', '/api/render', { body: SUMMARY_BODY, variables: [], values: { 受众: '读者' } });
  assert.equal(dated.status, 200);
  assert.ok(dated.json.text.includes(`在${new Date().toISOString().slice(0, 10)}之前完成`));
  assert.equal(dated.json.resolved.find((item) => item.name === 'DATE').source, 'default');

  // Replacement text is literal: no $ patterns, no second-pass template expansion.
  const literal = await fixtures.cA.send('POST', '/api/render', { body: briefBody, variables: [], values: { 读者: '$& {{字数}}', 字数: "10" } });
  assert.equal(literal.status, 200);
  assert.ok(literal.json.text.includes('请为$& {{字数}}写一份不超过10字的摘要'));
  assert.ok(literal.json.text.includes('列出对$& {{字数}}最有用的依据'));

  const badValue = await fixtures.cA.send('POST', '/api/render', { body: 'x', values: { a: 5 } });
  assert.equal(badValue.status, 400);
  assert.equal(badValue.json.error.code, 'INVALID_INPUT');
  const badBody = await fixtures.cA.send('POST', '/api/render', { body: 5, values: {} });
  assert.equal(badBody.status, 400);
  const badValues = await fixtures.cA.send('POST', '/api/render', { body: 'x', values: [] });
  assert.equal(badValues.status, 400);
});

/* ------------------------------------------------- create / update / delete */

test('create → update → delete with revision protection never overwrites silently', async () => {
  const { cEdit } = fixtures;
  const editRoot = fixtures.repoEdit;

  const document = {
    ref: { category: '新分类', slug: 'hello' },
    frontmatter: { title: '问候模板', slug: 'hello', category: '新分类', tags: ['测试', '常用'], description: '给新同学的问候。', pinned: true, variables: [] },
    body: '你好，{{名字}}。\n',
  };
  const created = await cEdit.send('POST', '/api/prompt', { document });
  assert.equal(created.status, 201);
  assert.equal(created.json.created, true);
  assert.deepEqual(created.json.ref, { category: '新分类', slug: 'hello' });
  assert.equal(created.json.relativePath, '新分类/hello.md');
  assert.match(created.json.revision, /^sha256:[0-9a-f]{64}$/);
  const filePath = path.join(editRoot, '新分类', 'hello.md');
  assert.ok(existsSync(filePath), 'file written by core');
  const onDisk = readFileSync(filePath, 'utf8');
  assert.ok(onDisk.startsWith('---\n'));
  assert.ok(onDisk.includes('问候模板'));
  assert.ok(onDisk.includes('pinned: true'));
  assert.ok(onDisk.includes('你好，{{名字}}。'));

  const duplicate = await cEdit.send('POST', '/api/prompt', { document });
  assert.equal(duplicate.status, 409);
  assert.equal(duplicate.json.error.code, 'CONFLICT');

  const badSlug = await cEdit.send('POST', '/api/prompt', { document: { ...document, ref: { category: '新分类', slug: '../逃逸' }, frontmatter: { ...document.frontmatter, slug: '../逃逸' } } });
  assert.ok([400, 422].includes(badSlug.status));
  const noTitle = await cEdit.send('POST', '/api/prompt', { document: { ...document, ref: { category: '新分类', slug: 'untitled' }, frontmatter: { ...document.frontmatter, title: '', slug: 'untitled' } } });
  assert.equal(noTitle.status, 422);
  assert.equal(existsSync(path.join(editRoot, '新分类', 'untitled.md')), false);
  const traversal = await cEdit.send('POST', '/api/prompt', { document: { ...document, ref: { category: '..', slug: 'evil' }, frontmatter: { ...document.frontmatter, category: '..', slug: 'evil' } } });
  assert.ok([400, 422, 403].includes(traversal.status));
  assert.equal(existsSync(path.join(RUN_DIR, 'evil.md')), false);

  // Update with a stale revision is refused and leaves the file untouched.
  const staleRevision = 'sha256:' + '0'.repeat(64);
  const stale = await cEdit.send('PUT', '/api/prompt', {
    ref: { category: '新分类', slug: 'hello' },
    expectedRevision: staleRevision,
    document: { ...document, frontmatter: { ...document.frontmatter, title: '被覆盖' }, body: '覆盖内容\n' },
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error.code, 'CONFLICT');
  assert.equal(stale.json.error.details.expectedRevision, staleRevision);
  assert.equal(stale.json.error.details.actualRevision, created.json.revision);
  assert.equal(readFileSync(filePath, 'utf8'), onDisk, 'stale write must not touch the file');

  const noRevision = await cEdit.send('PUT', '/api/prompt', { ref: { category: '新分类', slug: 'hello' }, document });
  assert.equal(noRevision.status, 400);
  const mismatchedRef = await cEdit.send('PUT', '/api/prompt', { ref: { category: '别的', slug: 'hello' }, expectedRevision: created.json.revision, document });
  assert.equal(mismatchedRef.status, 400);

  const updatedDocument = { ...document, frontmatter: { ...document.frontmatter, title: '问候模板 v2', pinned: false }, body: '你好，{{名字}}！欢迎加入。\n' };
  const updated = await cEdit.send('PUT', '/api/prompt', { ref: { category: '新分类', slug: 'hello' }, expectedRevision: created.json.revision, document: updatedDocument });
  assert.equal(updated.status, 200);
  assert.notEqual(updated.json.revision, created.json.revision);
  assert.equal(updated.json.created, false);
  const afterUpdate = readFileSync(filePath, 'utf8');
  assert.ok(afterUpdate.includes('问候模板 v2'));
  assert.ok(afterUpdate.includes('欢迎加入'));

  // Replaying the old revision fails again.
  const replay = await cEdit.send('PUT', '/api/prompt', { ref: { category: '新分类', slug: 'hello' }, expectedRevision: created.json.revision, document });
  assert.equal(replay.status, 409);
  assert.equal(replay.json.error.details.actualRevision, updated.json.revision);

  // Saving identical content keeps the revision stable.
  const noop = await cEdit.send('PUT', '/api/prompt', { ref: { category: '新分类', slug: 'hello' }, expectedRevision: updated.json.revision, document: updatedDocument });
  assert.equal(noop.status, 200);
  assert.equal(noop.json.revision, updated.json.revision);

  // Delete requires the current revision.
  const wrongDelete = await cEdit.send('DELETE', '/api/prompt', { ref: { category: '新分类', slug: 'hello' }, expectedRevision: created.json.revision });
  assert.equal(wrongDelete.status, 409);
  assert.ok(existsSync(filePath), 'file still exists after a refused delete');
  const removed = await cEdit.send('DELETE', '/api/prompt', { ref: { category: '新分类', slug: 'hello' }, expectedRevision: updated.json.revision });
  assert.equal(removed.status, 200);
  assert.equal(removed.json.removed, true);
  assert.equal(existsSync(filePath), false);
  const gone = await cEdit.get('/api/prompt?category=' + encodeURIComponent('新分类') + '&slug=hello');
  assert.equal(gone.status, 404);
  const removeMissing = await cEdit.send('DELETE', '/api/prompt', { ref: { category: '新分类', slug: 'hello' }, expectedRevision: updated.json.revision });
  assert.equal(removeMissing.status, 404);

  // Index reflects the final state again.
  const finalIndex = await cEdit.get('/api/index');
  assert.equal(finalIndex.json.ok, true);
  assert.equal(finalIndex.json.prompts.some((prompt) => prompt.ref.slug === 'hello'), false);
});

/* ------------------------------------------------------------------ export */

test('GET /api/export returns a fa-prompts-export v1 bundle as an attachment', async () => {
  const res = await fixtures.cA.get('/api/export');
  assert.equal(res.status, 200);
  assert.match(res.headers['content-disposition'], /^attachment; filename="fa-prompts-export-\d{8}-\d{4}\.json"$/);
  const bundle = res.json;
  assert.equal(bundle.format, 'fa-prompts-export');
  assert.equal(bundle.version, 1);
  assert.ok(typeof bundle.exportedAt === 'string' && !Number.isNaN(Date.parse(bundle.exportedAt)));
  assert.equal(bundle.prompts.length, 9);
  const brief = bundle.prompts.find((prompt) => prompt.relativePath === '写作/brief.md');
  assert.deepEqual(brief.ref, { category: '写作', slug: 'brief' });
  assert.equal(brief.frontmatter.title, '指定读者的摘要');
  assert.equal(brief.body, BRIEF_BODY);
});

/* ------------------------------------------------------------------ import */

test('import: preview, default skip, conflict overwrite, stale snapshot and invalid entries', async () => {
  const bundle = (await fixtures.cA.get('/api/export')).json;

  // 1) preview into repoB (starter only): 2 additions, 7 conflicts, 0 duplicates/invalid
  const preview = await fixtures.cB.send('POST', '/api/import/preview', { bundle });
  assert.equal(preview.status, 200);
  const p1 = preview.json.preview;
  assert.equal(p1.additions.length, 2);
  assert.deepEqual(p1.additions.map((ref) => `${ref.category}/${ref.slug}`).sort(), ['写作/brief', '写作/summary']);
  assert.equal(p1.conflicts.length, 7);
  assert.ok(p1.conflicts.some((conflict) => conflict.ref.category === '写作' && conflict.ref.slug === '润色'));
  assert.equal(p1.duplicates.length, 0);
  assert.equal(p1.invalid.length, 0);
  assert.match(p1.snapshotRevision, /^sha256:/);
  assert.equal(existsSync(path.join(fixtures.repoB, '写作', 'brief.md')), false, 'preview writes nothing');

  // invalid bundle shapes are rejected
  for (const bad of [{ format: 'other', version: 1, prompts: [] }, { format: 'fa-prompts-export', version: 2, prompts: [] }, { format: 'fa-prompts-export', version: 1, prompts: 'x' }]) {
    const res = await fixtures.cB.send('POST', '/api/import/preview', { bundle: bad });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, 'INVALID_INPUT');
  }
  const missingBundle = await fixtures.cB.send('POST', '/api/import/preview', {});
  assert.equal(missingBundle.status, 400);

  const polishBefore = readFileSync(path.join(fixtures.repoB, '写作', '润色.md'), 'utf8');

  // 2) apply with default policy: additions written, conflicts skipped and preserved
  const applied = await fixtures.cB.send('POST', '/api/import/apply', { bundle, preview: p1 });
  assert.equal(applied.status, 200);
  assert.equal(applied.json.result.imported.length, 2);
  assert.equal(applied.json.result.overwritten.length, 0);
  assert.equal(applied.json.result.skipped.length, 7);
  const importedBrief = (await fixtures.cB.get('/api/prompt?category=' + encodeURIComponent('写作') + '&slug=brief')).json.prompt;
  assert.equal(importedBrief.body, BRIEF_BODY);
  assert.equal(importedBrief.frontmatter.title, '指定读者的摘要');
  assert.deepEqual(importedBrief.variables, ['读者', '字数']);
  assert.equal(readFileSync(path.join(fixtures.repoB, '写作', '润色.md'), 'utf8'), polishBefore, 'conflicting file untouched by default');

  // 3) stale snapshot: change the repository after preview, then apply the old preview
  const previewC = (await fixtures.cC.send('POST', '/api/import/preview', { bundle })).json.preview;
  assert.equal(previewC.additions.length, 2);
  assert.equal(previewC.conflicts.length, 7);
  const externalCreate = await fixtures.cC.send('POST', '/api/prompt', {
    document: { ref: { category: '临时', slug: 'extra' }, frontmatter: { title: '外部新增', slug: 'extra', category: '临时', tags: [], description: '', pinned: false, variables: [] }, body: '新增内容\n' },
  });
  assert.equal(externalCreate.status, 201);
  const staleApply = await fixtures.cC.send('POST', '/api/import/apply', { bundle, preview: previewC });
  assert.equal(staleApply.status, 409);
  assert.equal(staleApply.json.error.code, 'CONFLICT');
  assert.equal(existsSync(path.join(fixtures.repoC, '写作', 'brief.md')), false, 'stale import writes nothing');

  // 4) fresh preview with overwrite policy: conflicting files are replaced by the bundle version
  const previewFresh = (await fixtures.cC.send('POST', '/api/import/preview', { bundle })).json.preview;
  const overwrite = await fixtures.cC.send('POST', '/api/import/apply', { bundle, preview: previewFresh, conflictPolicy: 'overwrite' });
  assert.equal(overwrite.status, 200);
  assert.equal(overwrite.json.result.imported.length, 2);
  assert.equal(overwrite.json.result.overwritten.length, 7);
  const overwrittenPolish = (await fixtures.cC.get('/api/prompt?category=' + encodeURIComponent('写作') + '&slug=' + encodeURIComponent('润色'))).json.prompt;
  const sourcePolish = (await fixtures.cA.get('/api/prompt?category=' + encodeURIComponent('写作') + '&slug=' + encodeURIComponent('润色'))).json.prompt;
  assert.equal(overwrittenPolish.body, sourcePolish.body, 'overwrite writes the bundle version');
  assert.equal(overwrittenPolish.frontmatter.title, sourcePolish.frontmatter.title);
  assert.equal(overwrittenPolish.revision, overwrittenPolish.revision);
  const badPolicy = await fixtures.cC.send('POST', '/api/import/apply', { bundle, preview: previewFresh, conflictPolicy: 'error' });
  assert.equal(badPolicy.status, 400);

  // 5) bundles with invalid entries: preview reports them and apply is refused
  const mixed = {
    format: 'fa-prompts-export',
    version: 1,
    exportedAt: new Date().toISOString(),
    prompts: [
      { ref: { category: '导入', slug: 'ok' }, frontmatter: { title: '好条目', slug: 'ok', category: '导入', tags: [], description: '', pinned: false, variables: [] }, body: '正文\n', relativePath: '导入/ok.md' },
      { ref: { category: '导入', slug: '坏条目' }, frontmatter: { title: '', slug: '坏条目', category: '导入', tags: [], description: '', pinned: false, variables: [] }, body: '缺少标题\n', relativePath: '导入/bad.md' },
    ],
  };
  const mixedPreview = await fixtures.cC.send('POST', '/api/import/preview', { bundle: mixed });
  assert.equal(mixedPreview.status, 200);
  assert.equal(mixedPreview.json.preview.additions.length, 1);
  assert.equal(mixedPreview.json.preview.invalid.length, 1);
  const refused = await fixtures.cC.send('POST', '/api/import/apply', { bundle: mixed, preview: mixedPreview.json.preview });
  assert.equal(refused.status, 422);
  assert.equal(refused.json.error.code, 'VALIDATION_FAILED');
  assert.equal(existsSync(path.join(fixtures.repoC, '导入', 'ok.md')), false, 'nothing written when the bundle has invalid entries');
});

/* -------------------------------------------------------------- sync status */

test('GET /api/sync reports the seven targets: idle, detected, manifest-driven, read-only', async () => {
  const home = (parts) => path.join(fixtures.homeDetect, ...parts);
  const idle = (await fixtures.cSync.get('/api/sync')).json.sync;
  assert.equal(idle.prefix, 'fa');
  assert.equal(idle.manifestFile, '.fa-sync.json');
  assert.equal(idle.manifestError, null);
  assert.equal(idle.lastRun, null);
  assert.deepEqual(idle.targets.map((target) => target.id), ['claude', 'codex', 'cursor', 'gemini', 'opencode', 'skill', 'openwebui']);
  const byId = Object.fromEntries(idle.targets.map((target) => [target.id, target]));
  assert.deepEqual(idle.targets.map((target) => target.name), ['Claude Code', 'Codex CLI', 'Cursor', 'Gemini CLI', 'OpenCode', 'Agent Skill', 'Open WebUI']);
  for (const target of idle.targets) {
    assert.equal(target.state, 'idle', target.id);
    assert.equal(target.count, 0, target.id);
    assert.deepEqual(target.files, [], target.id);
  }
  assert.equal(byId.claude.hint, '/fa:分类:短名');
  assert.equal(byId.codex.hint, 'fa-分类-短名.md');
  assert.equal(byId.cursor.hint, '/fa-分类-短名');
  assert.equal(byId.gemini.hint, '/fa:分类:短名 · 拼音');
  assert.equal(byId.opencode.hint, '/fa/分类/短名');
  assert.equal(byId.skill.hint, 'fa-分类-短名 · 仅 skill 标签');
  assert.equal(byId.openwebui.hint, 'fa-分类-短名.json');
  assert.equal(byId.claude.destinationRoot, path.join(ISO_HOME, '.claude', 'commands', 'fa'));
  assert.equal(byId.codex.destinationRoot, path.join(ISO_HOME, '.codex', 'prompts'));
  assert.equal(byId.cursor.destinationRoot, path.join(ISO_HOME, '.cursor', 'commands'));
  assert.equal(byId.gemini.destinationRoot, path.join(ISO_HOME, '.gemini', 'commands', 'fa'));
  assert.equal(byId.opencode.destinationRoot, path.join(ISO_HOME, '.config', 'opencode', 'commands', 'fa'));
  assert.equal(byId.skill.destinationRoot, path.join(ISO_HOME, '.agents', 'skills'));
  assert.equal(byId.openwebui.destinationRoot, path.join(ISO_HOME, '.fa-prompts', 'openwebui'));
  // Screenshot-safe labels: home collapses to `~`, and no local path leaks into the label.
  assert.equal(byId.claude.destinationLabel, '~/.claude/commands/fa');
  assert.equal(byId.codex.destinationLabel, '~/.codex/prompts');
  assert.equal(byId.cursor.destinationLabel, '~/.cursor/commands');
  assert.equal(byId.gemini.destinationLabel, '~/.gemini/commands/fa');
  assert.equal(byId.opencode.destinationLabel, '~/.config/opencode/commands/fa');
  assert.equal(byId.skill.destinationLabel, '~/.agents/skills');
  assert.equal(byId.openwebui.destinationLabel, '~/.fa-prompts/openwebui');
  for (const target of idle.targets) {
    assert.ok(!target.destinationLabel.includes(ISO_HOME), `${target.id} label hides the home path`);
    assert.ok(target.destinationLabel.startsWith('~/'), `${target.id} label is home-relative`);
  }
  // MCP Prompts is reported separately (not a sync target), and the bundled package is found.
  assert.equal(idle.mcp.available, true);
  assert.equal(idle.mcp.hint, '命名空间 fa');
  assert.ok(!('mcp' in byId));

  // Unrecorded files under an isolated home are detected per target but never counted as synced.
  const detected = (await fixtures.cDetect.get('/api/sync')).json.sync;
  const dBy = Object.fromEntries(detected.targets.map((target) => [target.id, target]));
  const expectedDetected = {
    claude: home(['.claude', 'commands', 'fa']),
    codex: home(['.codex', 'prompts']),
    cursor: home(['.cursor', 'commands']),
    gemini: home(['.gemini', 'commands', 'fa']),
    opencode: home(['.config', 'opencode', 'commands', 'fa']),
    skill: home(['.agents', 'skills']),
    openwebui: home(['.fa-prompts', 'openwebui']),
  };
  for (const [id, directory] of Object.entries(expectedDetected)) {
    assert.equal(dBy[id].state, 'detected', id);
    assert.equal(dBy[id].count, 1, `${id} counts exactly one managed-looking file`);
    assert.equal(dBy[id].destinationRoot, directory, id);
  }
  assert.equal(detected.lastRun, null);

  // A manifest written by an applying sync run drives the synced state for every target.
  const syncedAt = '2026-12-26T03:04:05.000Z';
  const entry = (category, slug, filePath) => [filePath, { ref: { category, slug }, sourcePath: `${category}/${slug}.md`, digest: 'sha256:abc', syncedAt }];
  const manifest = {
    version: 1,
    updatedAt: syncedAt,
    lastRun: {
      target: 'claude',
      destinationRoot: expectedDetected.claude,
      prefix: 'fa',
      mode: 'apply',
      dryRun: false,
      startedAt: syncedAt,
      finishedAt: syncedAt,
      status: 'ok',
      applied: true,
      counts: { create: 2, update: 1, unchanged: 4, remove: 0, conflict: 0 },
      entries: [],
    },
    targets: {
      claude: { destinationRoot: expectedDetected.claude, prefix: 'fa', updatedAt: syncedAt, files: Object.fromEntries([entry('写作', '润色', '写作/润色.md'), entry('开发', 'review', '开发/review.md')]) },
      codex: { destinationRoot: expectedDetected.codex, prefix: 'fa', updatedAt: syncedAt, files: Object.fromEntries([entry('写作', '润色', 'fa-写作-润色.md')]) },
      cursor: { destinationRoot: expectedDetected.cursor, prefix: 'fa', updatedAt: syncedAt, files: Object.fromEntries([entry('写作', '润色', 'fa-写作-润色.md')]) },
      gemini: { destinationRoot: expectedDetected.gemini, prefix: 'fa', updatedAt: syncedAt, files: Object.fromEntries([entry('写作', '润色', 'xz/rs.toml')]) },
      opencode: { destinationRoot: expectedDetected.opencode, prefix: 'fa', updatedAt: syncedAt, files: Object.fromEntries([entry('写作', '润色', '写作/润色.md')]) },
      skill: { destinationRoot: expectedDetected.skill, prefix: 'fa', updatedAt: syncedAt, files: Object.fromEntries([entry('写作', '润色', 'fa-xz-rs/SKILL.md')]) },
      openwebui: { destinationRoot: expectedDetected.openwebui, prefix: 'fa', updatedAt: syncedAt, files: Object.fromEntries([entry('写作', '润色', 'fa-写作-润色.json')]) },
    },
  };
  const manifestText = JSON.stringify(manifest, null, 2);
  writeFileSync(path.join(fixtures.repoSync, '.fa-sync.json'), manifestText, 'utf8');
  const synced = (await fixtures.cSync.get('/api/sync')).json.sync;
  const sBy = Object.fromEntries(synced.targets.map((target) => [target.id, target]));
  assert.equal(synced.updatedAt, syncedAt);
  assert.equal(synced.lastRun.target, 'claude');
  assert.equal(synced.lastRun.mode, 'apply');
  assert.equal(synced.lastRun.dryRun, false);
  assert.equal(synced.lastRun.status, 'ok');
  assert.equal(synced.lastRun.counts.create, 2);
  assert.equal(sBy.claude.state, 'synced');
  assert.equal(sBy.claude.count, 2);
  assert.equal(sBy.claude.updatedAt, syncedAt);
  assert.deepEqual(sBy.claude.files.map((file) => file.display), ['/fa:写作:润色', '/fa:开发:review']);
  assert.equal(sBy.codex.count, 1);
  assert.equal(sBy.codex.files[0].display, '/prompts:fa-写作-润色');
  assert.equal(sBy.cursor.files[0].display, '/fa-写作-润色');
  assert.equal(sBy.gemini.files[0].display, '/fa:xz:rs');
  assert.equal(sBy.opencode.files[0].display, '/fa/写作/润色');
  assert.equal(sBy.skill.files[0].display, '/fa-xz-rs');
  assert.equal(sBy.openwebui.files[0].display, '/fa-写作-润色');
  for (const target of synced.targets) {
    assert.equal(target.state, 'synced', target.id);
    assert.equal(target.updatedAt, syncedAt, target.id);
  }

  // Studio never mutates the manifest or any destination directory.
  assert.equal(readFileSync(path.join(fixtures.repoSync, '.fa-sync.json'), 'utf8'), manifestText);
  assert.ok(existsSync(home(['.claude', 'commands', 'fa', '写作', '润色.md'])));
  assert.deepEqual(readdirSync(home(['.codex', 'prompts'])).sort(), ['fa-写作-润色.md', 'notes.txt', 'other-prompt.md']);
  assert.deepEqual(readdirSync(home(['.agents', 'skills'])), ['fa-xz-rs']);
});

/* ------------------------------------------------------- empty / invalid repo */

test('empty repository and repositories with invalid files stay usable', async () => {
  const empty = await fixtures.cEmpty.get('/api/index');
  assert.equal(empty.status, 200);
  assert.equal(empty.json.ok, true);
  assert.equal(empty.json.repo.promptCount, 0);
  assert.deepEqual(empty.json.categories, []);
  assert.deepEqual(empty.json.prompts, []);
  assert.deepEqual(empty.json.issues, []);
  const emptySearch = await fixtures.cEmpty.get('/api/search?q=' + encodeURIComponent('润色'));
  assert.equal(emptySearch.status, 200);
  assert.equal(emptySearch.json.total, 0);
  const emptyExport = await fixtures.cEmpty.get('/api/export');
  assert.equal(emptyExport.status, 200);
  assert.deepEqual(emptyExport.json.prompts, []);

  // Creating the first prompt in an empty repository works.
  const first = await fixtures.cEmpty.send('POST', '/api/prompt', {
    document: { ref: { category: '写作', slug: '润色' }, frontmatter: { title: '润色', slug: '润色', category: '写作', tags: ['常用'], description: '第一条。', pinned: false, variables: [] }, body: '请用{{语气:自然克制}}的语气润色下文。\n' },
  });
  assert.equal(first.status, 201);
  const afterFirst = await fixtures.cEmpty.get('/api/index');
  assert.equal(afterFirst.json.repo.promptCount, 1);
  assert.equal(afterFirst.json.prompts.length, 1);
  assert.equal(afterFirst.json.prompts[0].requiredCount, 0);

  const bad = await fixtures.cBad.get('/api/index');
  assert.equal(bad.status, 200);
  assert.equal(bad.json.ok, false);
  assert.equal(bad.json.repo.promptCount, 1);
  assert.equal(bad.json.prompts.length, 1);
  assert.equal(bad.json.prompts[0].ref.slug, 'ok');
  assert.ok(bad.json.issues.some((issue) => issue.severity === 'error' && issue.path === '测试/broken.md'));
});

/* ----------------------------------------------------------- prefix in sync */

test('prefix parameter drives search stripping and sync hints', async () => {
  const sync = (await fixtures.cPrefix.get('/api/sync')).json.sync;
  const byId = Object.fromEntries(sync.targets.map((target) => [target.id, target]));
  assert.equal(sync.prefix, 'PP', 'prefix casing is preserved exactly as configured');
  assert.equal(byId.claude.hint, '/PP:分类:短名');
  assert.equal(byId.codex.hint, 'PP-分类-短名.md');
  assert.equal(byId.cursor.hint, '/PP-分类-短名');
  assert.equal(byId.gemini.hint, '/PP:分类:短名 · 拼音');
  assert.equal(byId.opencode.hint, '/PP/分类/短名');
  assert.equal(byId.skill.hint, 'pp-分类-短名 · 仅 skill 标签');
  assert.equal(byId.openwebui.hint, 'PP-分类-短名.json');
  assert.equal(byId.claude.destinationRoot, path.join(ISO_HOME, '.claude', 'commands', 'PP'));
  assert.equal(byId.gemini.destinationRoot, path.join(ISO_HOME, '.gemini', 'commands', 'PP'));
  assert.equal(byId.opencode.destinationRoot, path.join(ISO_HOME, '.config', 'opencode', 'commands', 'PP'));
  assert.equal(sync.mcp.hint, '命名空间 PP');
});

test('mixed-case prefix stays verbatim and matches real core sync paths', async () => {
  const PREFIX = 'FaMix';
  const LOWER = PREFIX.toLowerCase();

  // Home A: detection only — unrecorded files counted strictly by prefix casing.
  const homeDetectMix = path.join(RUN_DIR, 'homes', 'mix-detect');
  writeFixture(homeDetectMix, '.claude/commands/FaMix/写作/润色.md', '# exact case\n');
  writeFixture(homeDetectMix, '.claude/commands/fa/写作/润色.md', '# default prefix, another folder\n');
  writeFixture(homeDetectMix, '.codex/prompts/FaMix-写作-润色.md', '# exact case\n');
  writeFixture(homeDetectMix, '.codex/prompts/famix-写作-outline.md', '# wrong case, different prompt\n');
  writeFixture(homeDetectMix, '.codex/prompts/other-写作-summary.md', '# not prefixed\n');
  // Skill names are ascii-lowercased by core, so the real folder starts with the lowercased prefix.
  writeFixture(homeDetectMix, `.agents/skills/${LOWER}-xz-rs/SKILL.md`, '# lowercase skill name\n');
  writeFixture(homeDetectMix, '.agents/skills/other-xz-summary/SKILL.md', '# not prefixed\n');
  writeFixture(homeDetectMix, '.fa-prompts/openwebui/FaMix-写作-润色.json', '{}\n');
  writeFixture(homeDetectMix, '.fa-prompts/openwebui/fa-写作-outline.json', '{}\n');

  const detectRepo = copyStarter('mix-detect');
  const detectServer = await startStudio({ root: detectRepo, prefix: PREFIX, home: homeDetectMix, projectRoot: ROOT, port: 0 });
  track(detectServer.server);
  const dClient = await clientFor(detectServer.url);
  const detected = (await dClient.get('/api/sync')).json.sync;
  assert.equal(detected.prefix, PREFIX, 'prefix keeps mixed case');
  const dBy = Object.fromEntries(detected.targets.map((target) => [target.id, target]));
  for (const target of detected.targets) {
    assert.equal(
      target.destinationRoot,
      syncCore.defaultDestinationRoot(target.id, { home: homeDetectMix, prefix: PREFIX }),
      `${target.id} destination matches core defaultDestinationRoot with the verbatim prefix`,
    );
  }
  assert.equal(dBy.claude.destinationRoot, path.join(homeDetectMix, '.claude', 'commands', PREFIX));
  assert.equal(dBy.gemini.destinationRoot, path.join(homeDetectMix, '.gemini', 'commands', PREFIX));
  assert.equal(dBy.opencode.destinationRoot, path.join(homeDetectMix, '.config', 'opencode', 'commands', PREFIX));
  assert.equal(dBy.claude.state, 'detected');
  assert.equal(dBy.claude.count, 1, 'only the exact-case prefix folder counts');
  assert.equal(dBy.codex.state, 'detected');
  assert.equal(dBy.codex.count, 1, 'only files starting with the exact-case prefix count');
  assert.equal(dBy.skill.state, 'detected');
  assert.equal(dBy.skill.count, 1, 'only skill folders starting with the lowercased prefix count');
  assert.equal(dBy.openwebui.state, 'detected');
  assert.equal(dBy.openwebui.count, 1, 'only files starting with the exact-case prefix count');
  assert.equal(dBy.claude.hint, '/FaMix:分类:短名');
  assert.equal(dBy.codex.hint, 'FaMix-分类-短名.md');
  assert.equal(dBy.skill.hint, 'famix-分类-短名 · 仅 skill 标签');
  assert.equal((await dClient.get('/api/index')).json.app.prefix, PREFIX, 'app prefix keeps mixed case');

  // Home B: a clean home where a real core sync run writes files with the mixed-case prefix.
  const repoMix = copyStarter('mix');
  const homeMix = path.join(RUN_DIR, 'homes', 'mix-home');
  mkdirSync(homeMix, { recursive: true });
  const started = await startStudio({ root: repoMix, prefix: PREFIX, home: homeMix, projectRoot: ROOT, port: 0 });
  track(started.server);
  const client = await clientFor(started.url);
  const runs = {};
  for (const target of syncCore.SYNC_TARGETS) {
    const result = await syncCore.runSync({ target, repositoryRoot: repoMix, home: homeMix, prefix: PREFIX, dryRun: false });
    assert.equal(result.applied, true, `${target} applied`);
    assert.equal(result.blocked, false, `${target} not blocked`);
    runs[target] = result.entries.filter((entry) => ['create', 'update', 'unchanged'].includes(entry.action)).length;
  }
  assert.equal(runs.claude, 7);
  assert.equal(runs.codex, 7);
  assert.equal(runs.skill, 2, 'only prompts tagged skill are exported');

  // Files on disk keep the prefix casing where core keeps it (and lowercase it for skill names).
  assert.ok(existsSync(path.join(homeMix, '.claude', 'commands', PREFIX, '写作', '润色.md')), 'Claude folder keeps prefix casing');
  assert.ok(existsSync(path.join(homeMix, '.gemini', 'commands', PREFIX, 'xz', 'rs.toml')), 'Gemini folder keeps prefix casing');
  assert.ok(existsSync(path.join(homeMix, '.config', 'opencode', 'commands', PREFIX, '写作', '润色.md')), 'OpenCode folder keeps prefix casing');
  assert.ok(existsSync(path.join(homeMix, '.codex', 'prompts', `${PREFIX}-写作-润色.md`)), 'Codex file keeps prefix casing');
  assert.ok(existsSync(path.join(homeMix, '.cursor', 'commands', `${PREFIX}-写作-润色.md`)), 'Cursor file keeps prefix casing');
  assert.ok(existsSync(path.join(homeMix, '.fa-prompts', 'openwebui', `${PREFIX}-写作-润色.json`)), 'Open WebUI file keeps prefix casing');

  const after = (await client.get('/api/sync')).json.sync;
  assert.equal(after.prefix, PREFIX);
  const aBy = Object.fromEntries(after.targets.map((target) => [target.id, target]));
  assert.equal(aBy.claude.state, 'synced');
  assert.equal(aBy.claude.count, runs.claude);
  assert.equal(aBy.claude.destinationRoot, path.join(homeMix, '.claude', 'commands', PREFIX));
  assert.ok(aBy.claude.files.some((file) => file.display === `/${PREFIX}:写作:润色`), 'Claude invocation keeps prefix casing');
  assert.equal(aBy.codex.state, 'synced');
  assert.equal(aBy.codex.count, runs.codex);
  assert.equal(aBy.codex.destinationRoot, path.join(homeMix, '.codex', 'prompts'));
  assert.ok(aBy.codex.files.some((file) => file.display === `/prompts:${PREFIX}-写作-润色`));
  assert.equal(aBy.cursor.state, 'synced');
  assert.equal(aBy.cursor.count, runs.cursor);
  assert.ok(aBy.cursor.files.some((file) => file.display === `/${PREFIX}-写作-润色`));
  assert.equal(aBy.gemini.state, 'synced');
  assert.equal(aBy.gemini.count, runs.gemini);
  assert.ok(aBy.gemini.files.some((file) => file.display === `/${PREFIX}:xz:rs`));
  assert.equal(aBy.opencode.state, 'synced');
  assert.equal(aBy.opencode.count, runs.opencode);
  assert.ok(aBy.opencode.files.some((file) => file.display === `/${PREFIX}/写作/润色`));
  assert.equal(aBy.skill.state, 'synced');
  assert.equal(aBy.skill.count, runs.skill);
  assert.ok(aBy.skill.files.some((file) => file.path === `${LOWER}-kf-debug/SKILL.md`), 'skill path is ascii-lowercased');
  assert.ok(aBy.skill.files.some((file) => file.display === `/${LOWER}-kf-debug`), 'skill invocation is ascii-lowercased');
  assert.ok(aBy.skill.files.some((file) => file.display === `/${LOWER}-kf-review`));
  assert.equal(aBy.openwebui.state, 'synced');
  assert.equal(aBy.openwebui.count, runs.openwebui);
  assert.ok(aBy.openwebui.files.some((file) => file.display === `/${PREFIX}-写作-润色`));

  // Search still strips the command prefix regardless of how the user types its case.
  for (const typed of [`${PREFIX}:润色`, `${LOWER}:润色`, `${PREFIX.toUpperCase()}：润色`]) {
    const res = await client.get('/api/search?q=' + encodeURIComponent(typed));
    assert.equal(res.status, 200, typed);
    assert.deepEqual(res.json.terms, ['润色'], typed);
    assert.equal(res.json.items[0].ref.slug, '润色', typed);
  }
});

/* ------------------------------------------------------------------- CLI bin */

test('bin.mjs: help, version, usage errors and a real isolated start', async () => {
  const env = {
    ...process.env,
    HOME: path.join(RUN_DIR, 'bin-home'),
    USERPROFILE: path.join(RUN_DIR, 'bin-home'),
    TMP: path.join(RUN_DIR, 'bin-tmp'),
    TEMP: path.join(RUN_DIR, 'bin-tmp'),
  };
  mkdirSync(env.HOME, { recursive: true });
  mkdirSync(env.TMP, { recursive: true });
  const bin = path.join(STUDIO, 'bin.mjs');

  const help = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8', env });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /--root <目录>/);
  assert.match(help.stdout, /--port <端口>/);
  assert.match(help.stdout, /127\.0\.0\.1/);

  const version = spawnSync(process.execPath, [bin, '--version'], { encoding: 'utf8', env });
  assert.equal(version.status, 0);
  assert.equal(version.stdout.trim(), '1.0.0');

  const unknown = spawnSync(process.execPath, [bin, '--nope'], { encoding: 'utf8', env });
  assert.equal(unknown.status, 2);
  const badPort = spawnSync(process.execPath, [bin, '--port', '99999'], { encoding: 'utf8', env });
  assert.equal(badPort.status, 2);
  const missingRoot = spawnSync(process.execPath, [bin, '--root', path.join(RUN_DIR, 'missing-root'), '--home', env.HOME], { encoding: 'utf8', env });
  assert.equal(missingRoot.status, 1);
  assert.match(missingRoot.stderr, /fa-studio: 启动失败/);

  const child = spawn(process.execPath, [bin, '--root', fixtures.repoBin, '--home', env.HOME, '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    const url = await new Promise((resolve, reject) => {
      let out = '';
      let err = '';
      const timer = setTimeout(() => reject(new Error(`timeout waiting for studio URL; stdout=${out} stderr=${err}`)), 10000);
      child.stdout.on('data', (chunk) => {
        out += chunk.toString('utf8');
        const match = /http:\/\/127\.0\.0\.1:\d+\//.exec(out);
        if (match) {
          clearTimeout(timer);
          resolve(match[0]);
        }
      });
      child.stderr.on('data', (chunk) => {
        err += chunk.toString('utf8');
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`bin exited early with ${code}; stderr=${err}`));
      });
    });
    const page = await rawRequest(url, { path: '/' });
    assert.equal(page.status, 200);
    assert.ok(page.text.includes('FA 提示词仓'));
    const token = /fa-studio-token" content="([0-9a-f]+)"/.exec(page.text)[1];
    const index = await rawRequest(url, { path: '/api/index', headers: { 'X-FA-Token': token } });
    assert.equal(index.status, 200);
    assert.equal(index.json.prompts.length, 7);
    assert.equal(index.json.repo.promptCount, 7);
    assert.deepEqual(readdirSync(env.HOME), [], 'studio must not write into HOME');
    assert.deepEqual(readdirSync(env.TMP), [], 'studio must not write into TMP');
  } finally {
    child.kill();
    await new Promise((resolve) => {
      if (child.exitCode !== null) {
        resolve();
        return;
      }
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve();
      }, 4000);
      timer.unref();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
});

/* ------------------------------------------------------------ home isolation */

test('studio never writes into the configured home or temp directories', () => {
  assert.deepEqual(readdirSync(ISO_HOME), [], 'configured home stays untouched by API tests');
  // The shared isolated TMP dir receives no studio files either (Node itself may create none here).
  assert.ok(!readdirSync(ISO_TMP).some((name) => /fa-|studio/i.test(name)));
});
