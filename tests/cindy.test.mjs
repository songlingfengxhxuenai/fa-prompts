import test from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync, mkdtempSync, rmSync, existsSync, writeFileSync, mkdirSync} from 'node:fs'
import {spawn} from 'node:child_process'
import {createInterface} from 'node:readline'
import {once} from 'node:events'
import vm from 'node:vm'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {complete, normalizePrefix} from '../packages/cindy/plugin/node/completion.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const projectRoot = path.resolve(here, '..')
// Every temporary file stays under the project's own tmp/plugin directory.
const TMP_ROOT = path.join(projectRoot, 'tmp', 'plugin')
mkdirSync(TMP_ROOT, {recursive: true})
const src = path.join(projectRoot, 'packages', 'cindy', 'plugin')
const read = (f) => readFileSync(path.join(src, f), 'utf8')
const doc = (slug, category, body, {pinned = false, tags = ['测试'], title = slug, description = '用途'} = {}) => ({
  body, ref: {category, slug},
  frontmatter: {slug, category, title, description, tags, pinned, variables: []},
})

test('Slash lookup: configured prefix, pinyin initials, category heads, 常用 boost and literal limits', () => {
  const docs = [doc('置顶', '写作', '正文', {pinned: true}), doc('长', '写作', '甲'.repeat(32768)),
    doc('超长', '写作', '乙'.repeat(32769)), doc('模板', '写作', '{{标题}}'), doc('other', '编程', '示例')]
  for (const q of ['fa', 'fa:', 'fa：']) assert.equal(complete(docs, q)[0].insertText, '正文')
  for (const q of ['fa写作', 'fa：写作', 'fa:写作:']) assert.deepEqual(complete(docs, q).map((x) => x.insertText.length), [2, 32768])
  assert.equal(complete(docs, 'fa:写作:置顶')[0].description, '用途\n\n正文')
  assert.equal(complete(docs, 'help').length, 0)
  const many = Array.from({length: 12}, (_, i) => doc('p' + i, '写作', 'p' + i, {pinned: true}))
  const items = complete(many.concat(docs), 'fa')
  assert.equal(items.length, 8)
  assert.ok(items.some((x) => x.insertText === '示例'))
  const builtin = {label: 'fa', insertText: '/fa'}
  assert.equal([builtin, ...items][0], builtin)

  // Core pinyin initials: 润色 → rs, 周报 → zb, categories 写作 → xz, 开发 → kf.
  const rich = [
    doc('polish', '写作', '请润色这封邮件', {title: '润色', tags: ['改写']}),
    doc('report', '写作', '整理周报', {title: '周报整理', tags: ['常用']}),
    doc('review', '开发', '审查代码', {title: '代码审查', tags: ['frequent']}),
    doc('log', '开发', '记录日志', {title: '日志'}),
  ]
  for (const q of ['fa:rs', 'fa rs', 'fa润色', 'fa:写作:rs']) assert.equal(complete(rich, q)[0].insertText, '请润色这封邮件', q)
  assert.deepEqual(complete(rich, 'fa:xz').map((x) => x.insertText).sort(), ['整理周报', '请润色这封邮件'])
  assert.deepEqual(complete(rich, 'fa:kf').map((x) => x.insertText).sort(), ['审查代码', '记录日志'])
  assert.deepEqual(complete(rich, 'fa:xz:rs').map((x) => x.insertText), ['请润色这封邮件'])
  assert.deepEqual(complete(rich, 'fa:写:周报').map((x) => x.insertText), ['整理周报'])
  assert.equal(complete(rich, 'fa:rs').length, 1)
  assert.equal(complete(rich, 'fa:zzz').length, 0)

  // Templates are expanded through Core render: defaults and DATE are filled, missing required values stay out.
  const templates = [
    doc('tone', '写作', '请用{{语气:自然克制}}的语气。'),
    doc('today', '写作', '截至{{DATE}} 的说明。'),
    doc('need', '写作', '关于{{主题}}，语气{{语气:自然克制}}。'),
  ]
  assert.equal(complete(templates, 'fa:tone')[0].insertText, '请用自然克制的语气。')
  assert.match(complete(templates, 'fa:today')[0].insertText, /^截至\d{4}-\d{2}-\d{2} 的说明。$/)
  assert.equal(complete(templates, 'fa:need').length, 0)
  assert.equal(complete(templates, 'fa:主题').length, 0)
  assert.equal(complete([doc('tpl', '写作', '{{标题}}')], 'fa').length, 0)
  // Only the rendered text is inserted, so the literal limits apply after expansion.
  const nearTpl = doc('near', '写作', '{{语气:自然克制}}' + '甲'.repeat(32764))
  assert.equal(complete([nearTpl], 'fa')[0].insertText, '自然克制' + '甲'.repeat(32764))
  assert.equal(complete([doc('huge', '写作', '{{语气:自然克制}}' + '甲'.repeat(32768))], 'fa').length, 0)

  // 常用 / frequent lift otherwise equal results; pinned still outweighs it.
  const boosted = [
    doc('aaa', '写作', '普通版本', {title: '语气'}),
    doc('zz-a', '写作', '常用版本', {title: '语气', tags: ['常用']}),
    doc('zz-b', '写作', 'frequent 版本', {title: '语气', tags: ['frequent']}),
  ]
  assert.deepEqual(complete(boosted, 'fa语气').map((x) => x.insertText), ['常用版本', 'frequent 版本', '普通版本'])
  const pinned = [doc('aaa', '写作', '普通', {title: '同款'}), doc('zzz', '写作', '置顶', {title: '同款', pinned: true})]
  assert.equal(complete(pinned, 'fa同款')[0].insertText, '置顶')

  // Configurable prefix: validated, case-insensitive, invalid values fall back to fa.
  assert.equal(normalizePrefix(' /FP '), 'fp')
  assert.equal(normalizePrefix('a b'), 'fa')
  assert.equal(normalizePrefix('../x'), 'fa')
  assert.equal(complete(rich, 'fp:rs', {prefix: 'fp'})[0].insertText, '请润色这封邮件')
  assert.equal(complete(rich, 'FP:rs', {prefix: 'FP'})[0].insertText, '请润色这封邮件')
  assert.equal(complete(rich, 'fa:rs', {prefix: 'fp'}).length, 0)
  assert.equal(complete(rich, 'fa:rs', {prefix: 'bad prefix'})[0].insertText, '请润色这封邮件')
})

async function bridge(t, {kv = {}, root: fixedRoot = null} = {}) {
  const workRoot = mkdtempSync(path.join(TMP_ROOT, 'fa-中文-'))
  const root = fixedRoot || workRoot
  const sandbox = mkdtempSync(path.join(TMP_ROOT, 'env-'))
  const home = path.join(sandbox, 'home'), tmp = path.join(sandbox, 'tmp')
  mkdirSync(home); mkdirSync(tmp)
  const env = {...process.env, HOME: home, USERPROFILE: home, TMP: tmp, TEMP: tmp}
  const child = spawn(process.execPath, [path.join(src, 'node/worker.cjs')], {stdio: ['pipe', 'pipe', 'inherit'], env, cwd: sandbox})
  const lines = createInterface({input: child.stdout})[Symbol.asyncIterator]()
  let handler, receipt, seq = 0, config = null
  const store = {...kv}
  const fetchImpl = async (url, init = {}) => {
    assert.equal(url, '/kv')
    if (String(init.method || 'GET').toUpperCase() === 'PUT') {
      const body = JSON.parse(String(init.body))
      assert.ok(body && typeof body === 'object' && !Array.isArray(body))
      for (const key of Object.keys(store)) delete store[key]
      Object.assign(store, body)
      return {ok: true, status: 204, async json() { return {...store} }}
    }
    return {ok: true, status: 200, async json() { return JSON.parse(JSON.stringify(store)) }}
  }
  const cindy = {
    onHostMessage(f) { handler = f },
    async fs(req) {
      if (req.op === 'write') config = req.content
      return {ok: !!config, content: config}
    },
    async pick() { return {ok: true, path: root} },
    async send(msg) { receipt = msg.result },
    node: {async request({method, params}) {
      assert.ok(Buffer.byteLength(JSON.stringify(params)) <= 256 * 1024)
      child.stdin.write(JSON.stringify({jsonrpc: '2.0', id: ++seq, method, params}) + '\n')
      const {value} = await lines.next()
      assert.ok(Buffer.byteLength(value) < 1048576)
      const res = JSON.parse(value)
      assert.equal(res.id, seq)
      return {ok: true, result: res.result}
    }},
  }
  vm.runInNewContext(read('main.js'), {cindy, fetch: fetchImpl})
  t.after(async () => {
    if (child.exitCode === null) { const closed = once(child, 'close'); child.stdin.end(); await closed }
    rmSync(workRoot, {recursive: true, force: true})
    rmSync(sandbox, {recursive: true, force: true})
  })
  const call = async (tool, args) => {
    receipt = null
    await handler({type: 'tool-call', callId: 'call-' + seq, tool, args})
    assert.ok(receipt)
    if (receipt.isError) throw Error(receipt.content[0].text)
    return receipt
  }
  const ui = async (op, args = {}) => (await call('fa_ui', {op, expectedRoot: root, ...args})).structuredContent
  assert.equal((await ui('list')).root, null)
  assert.equal((await ui('list')).prefix, normalizePrefix(kv.prefix))
  assert.equal((await ui('pick')).root, root)
  return {root, call, ui, kv: store}
}

test('Cindy app → sandbox → real Node stdio: create, update, conflicts, pin, sync status, import/export, delete', async (t) => {
  const {ui, call, root} = await bridge(t)
  await ui('category', {category: '编程'})
  await assert.rejects(ui('category', {category: '../escape'}))
  const document = doc('简明', '写作', '一段话')
  await assert.rejects(ui('save', {document, expectedRoot: 'stale'}))
  await ui('save', {document})
  const first = (await ui('list')).documents[0]
  document.frontmatter.pinned = true
  await ui('save', {document, revision: first.revision})
  await assert.rejects(ui('save', {document, revision: first.revision}))
  const found = await call('fa_complete', {query: 'fa：写作', trigger: '/'})
  assert.ok(found.structuredContent.items[0].label.startsWith('★'))
  const {bundle} = await ui('export')
  const {preview} = await ui('preview', {bundle})
  await ui('import', {preview, bundle})
  writeFileSync(path.join(root, '.fa-sync.json'), JSON.stringify({lastRun: {target: 'codex', mode: 'apply', status: 'ok'}}))
  const state = await ui('refresh')
  assert.match(state.sync, /codex/)
  assert.equal(state.documents.length, 1)
  await ui('remove', {ref: first.ref, revision: state.documents[0].revision})
  assert.equal((await ui('list')).documents.length, 0)
})

test('Capture is preview only, opaque to model, one-use, create only and long text stays intact', async (t) => {
  const {ui, call, root} = await bridge(t)
  const input = {title: '长文', slug: 'full', category: '写作', body: '变量 {{主题}}\n' + '雪'.repeat(95000)}
  const file = path.join(root, '写作', 'full.md')
  const preview = async () => {
    const res = await call('fa_capture', input)
    assert.equal(res.structuredContent, undefined)
    assert.equal(res._meta.preview.body, input.body)
    return res._meta.preview.token
  }
  const confirm = (token, action = 'save') => call('fa_confirm', {token, action})
  const cancelled = await preview()
  await confirm(cancelled, 'cancel')
  await assert.rejects(confirm(cancelled))
  const token = await preview()
  assert.equal(existsSync(file), false)
  await confirm(token)
  await assert.rejects(confirm(token))
  await assert.rejects(confirm(await preview()))
  const {documents} = await ui('list')
  assert.equal(documents[0].body, input.body)
  assert.equal((await call('fa_complete', {trigger: '/', query: 'fa'})).structuredContent.items.length, 0)
})

test('Configurable prefix lives in /kv, gates completion and reaches the real Node worker', async (t) => {
  const {ui, call, kv} = await bridge(t, {kv: {prefix: 'zz', other: 'keep'}})
  const polish = {title: '邮件润色', slug: 'polish', category: '写作', tags: ['常用'], description: '按语气润色文字', pinned: false, variables: []}
  await ui('save', {document: {ref: {category: '写作', slug: 'polish'}, frontmatter: polish, body: '请润色这封邮件。'}})
  // Pre-existing prefix from /kv is honored; other keys survive writes.
  assert.equal((await call('fa_complete', {trigger: '/', query: 'zz:rs'})).structuredContent.items[0].insertText, '请润色这封邮件。')
  assert.equal((await call('fa_complete', {trigger: '/', query: 'fa:rs'})).structuredContent.items.length, 0)
  const changed = await call('fa_ui', {op: 'set-prefix', prefix: '/FP'})
  assert.equal(changed.structuredContent.prefix, 'fp')
  assert.equal(kv.prefix, 'fp')
  assert.equal(kv.other, 'keep')
  assert.equal((await ui('list')).prefix, 'fp')
  assert.equal((await call('fa_complete', {trigger: '/', query: 'zz:rs'})).structuredContent.items.length, 0)
  assert.equal((await call('fa_complete', {trigger: '/', query: 'fp:rs'})).structuredContent.items[0].label, '写作 · 邮件润色')
  assert.equal((await call('fa_complete', {trigger: '/', query: 'FP写作'})).structuredContent.items[0].insertText, '请润色这封邮件。')
  assert.equal((await call('fa_complete', {trigger: '/', query: 'fp:rs'})).structuredContent.items[0].id, 'fa-0')
  assert.equal((await call('fa_complete', {trigger: '@', query: 'fp写作'})).structuredContent.items.length, 0)
  // Invalid values are rejected and leave the stored prefix unchanged.
  await assert.rejects(call('fa_ui', {op: 'set-prefix', prefix: 'a b'}), /前缀只能包含/)
  await assert.rejects(call('fa_ui', {op: 'set-prefix', prefix: 'toolong-prefix-1234'}), /前缀只能包含/)
  assert.equal(kv.prefix, 'fp')
  assert.equal((await ui('refresh')).prefix, 'fp')
})

test('Starter library via real worker: defaults and DATE expand, missing required values and oversized bodies stay out', async (t) => {
  const starter = path.join(projectRoot, 'examples', 'starter')
  const {call, ui} = await bridge(t, {root: starter})
  // Worker hands Core list to completion unfiltered: all 7 starter prompts are present.
  assert.equal((await ui('list')).documents.length, 7)
  const items = (await call('fa_complete', {trigger: '/', query: 'fa'})).structuredContent.items
  assert.equal(items.length, 4)
  const texts = items.map((x) => x.insertText)
  assert.ok(texts.every((x) => !x.includes('{{')), 'every inserted prompt is fully rendered')
  assert.ok(texts.some((x) => x.startsWith('请用自然克制的语气润色下文')), '写作/润色 default rendered')
  const today = new Date().toISOString().slice(0, 10)
  assert.ok(texts.some((x) => x.startsWith('根据以下记录写一份截至 ' + today + ' 的交接说明')), '协作/handoff DATE rendered')
  assert.ok(texts.some((x) => x.includes('沿着 最常用的用户操作 追踪一次完整请求')), '开发/architecture default rendered')
  assert.ok(texts.some((x) => x.includes('重点看数据完整性和向后兼容')), '开发/review default rendered')

  // /fa:rs finds 润色 by pinyin initials with the expanded text ready to insert.
  const rs = (await call('fa_complete', {trigger: '/', query: 'fa:rs'})).structuredContent.items
  assert.equal(rs.length, 1)
  assert.ok(rs[0].label.includes('润色'))
  assert.ok(rs[0].insertText.startsWith('请用自然克制的语气润色下文'))
  assert.equal(rs[0].insertText.includes('{{'), false)
  // Defaulted prompts stay searchable by their rendered content.
  const review = (await call('fa_complete', {trigger: '/', query: 'fa:review'})).structuredContent.items
  assert.ok(review[0].insertText.includes('数据完整性和向后兼容'))
  // Required placeholders without defaults keep those prompts out of direct insertion.
  for (const q of ['fa:question', 'fa:outline', 'fa:主题', 'fa:debug', 'fa:现象']) {
    assert.equal((await call('fa_complete', {trigger: '/', query: q})).structuredContent.items.length, 0, q)
  }
})
