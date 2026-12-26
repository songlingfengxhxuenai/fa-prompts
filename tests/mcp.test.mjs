import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXIT_CODES,
  JSON_RPC_ERROR_CODES,
  LATEST_PROTOCOL_VERSION,
  MCP_NAMESPACE,
  MCP_SERVER_NAME,
  PROMPT_PAGE_SIZE,
  SEARCH_LIMIT_MAX,
  SUPPORTED_PROTOCOL_VERSIONS,
  TOOL_NAMES,
  createMcpServer,
  decodePromptName,
  encodePromptName,
  parseCliArgs,
  serveStdio,
} from '../packages/mcp/src/index.mjs';
import { openRepo } from '../packages/core/src/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_BIN = path.join(ROOT, 'packages', 'mcp', 'src', 'bin.mjs');
const MCP_PKG = JSON.parse(readFileSync(path.join(ROOT, 'packages', 'mcp', 'package.json'), 'utf8'));
// Every test artifact lives under the project's own tmp/mcp directory.
const TMP_BASE = path.join(ROOT, 'tmp', 'mcp');
mkdirSync(TMP_BASE, { recursive: true });
const tempDirs = [];

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeTempDir(prefix) {
  const dir = mkdtempSync(path.join(TMP_BASE, prefix));
  tempDirs.push(dir);
  return dir;
}

/** Isolated HOME/USERPROFILE/TMP/TEMP for spawned processes — never the real home. */
function isolatedEnv(extra = {}) {
  const home = makeTempDir('home-');
  const tmp = makeTempDir('tmp-');
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    TMP: tmp,
    TEMP: tmp,
    ...extra,
  };
}

function runBin(args, options = {}) {
  return spawnSync(process.execPath, [MCP_BIN, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env: isolatedEnv(options.env),
    input: options.input ?? '',
    timeout: 20000,
  });
}

function todayUtc() {
  return new Date().toISOString().slice(0, 10);
}

function promptMarkdown({
  title,
  slug,
  category,
  tags = [],
  description = '',
  pinned = false,
  variables = [],
  body,
}) {
  const lines = ['---', `title: ${JSON.stringify(title)}`, `slug: ${slug}`, `category: ${category}`];
  lines.push(`tags: [${tags.map((tag) => JSON.stringify(tag)).join(', ')}]`);
  lines.push(`description: ${JSON.stringify(description)}`);
  lines.push(`pinned: ${pinned ? 'true' : 'false'}`);
  if (variables.length === 0) {
    lines.push('variables: []');
  } else {
    lines.push('variables:');
    for (const variable of variables) {
      lines.push(`  - name: ${JSON.stringify(variable.name)}`);
      if (variable.label !== undefined) lines.push(`    label: ${JSON.stringify(variable.label)}`);
      if (variable.required !== undefined) lines.push(`    required: ${variable.required}`);
      if (variable.description !== undefined) {
        lines.push(`    description: ${JSON.stringify(variable.description)}`);
      }
      if (variable.defaultValue !== undefined) {
        lines.push(`    defaultValue: ${JSON.stringify(variable.defaultValue)}`);
      }
    }
  }
  lines.push('---', body, '');
  return lines.join('\n');
}

function writePrompt(root, spec) {
  const dir = path.join(root, spec.category);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${spec.slug}.md`);
  writeFileSync(file, promptMarkdown(spec), 'utf8');
  return file;
}

const POLISH = {
  title: '润色文字',
  slug: 'polish',
  category: '写作',
  tags: ['润色', '常用'],
  description: '在不改变原意的前提下润色文字',
  pinned: true,
  variables: [],
  body: '请润色下面的文字，语气保持{{语气:自然克制}}，日期写 {{DATE}}。补充要求：{{补充:无}}。原文：{{原文}}',
};

const SHORTEN = {
  title: '精简段落',
  slug: 'shorten',
  category: '写作',
  tags: ['改写', '精简'],
  description: '压缩篇幅，保留数字与原意',
  pinned: false,
  variables: [
    { name: '字数', required: true, description: '压缩后的最大字数' },
    { name: '语气', required: false, defaultValue: '中性' },
  ],
  body: '请把下文压缩到 {{字数}} 字以内，保留数字与原意。语气：{{语气}}。',
};

// Inline default wins over the YAML declaration; declared defaultValue is optional too.
const SUMMARY = {
  title: '摘要样式',
  slug: 'summary',
  category: '写作',
  tags: ['摘要'],
  description: '演示行内默认值优先于声明默认值',
  pinned: false,
  variables: [
    { name: '风格', defaultValue: '正式' },
    { name: '长度', defaultValue: '短', description: '目标篇幅' },
  ],
  body: '风格：{{风格:温和}}；长度：{{长度}}。',
};

const EXPAND = {
  title: '扩写段落',
  slug: 'expand',
  category: '写作',
  description: '把简短内容扩写得更具体',
  pinned: false,
  variables: [],
  body: '请把下面这段话扩写得更具体，保留原意。',
};

const REVIEW = {
  title: '代码审查',
  slug: 'review',
  category: '开发',
  description: '审查代码并指出风险',
  pinned: false,
  variables: [],
  body: '请用 {{语言}} 审查以下代码，重点关注 {{重点}}。再次确认：{{语言}}。',
};

const SPECIAL = {
  title: '特殊字符',
  slug: 'special',
  category: '写作',
  description: '验证变量值中的模板符号与美元符号按普通文本处理',
  pinned: false,
  variables: [],
  body: '原文：{{内容}}',
};

function createFixtureRepo() {
  const root = makeTempDir('repo-');
  writePrompt(root, POLISH);
  writePrompt(root, SHORTEN);
  writePrompt(root, SUMMARY);
  writePrompt(root, EXPAND);
  writePrompt(root, REVIEW);
  writePrompt(root, SPECIAL);
  return root;
}

function createPagedRepo(count) {
  const root = makeTempDir('repo-paged-');
  for (let index = 0; index < count; index += 1) {
    const id = String(index).padStart(2, '0');
    writePrompt(root, {
      title: `分页条目 ${id}`,
      slug: `p${id}`,
      category: '分页',
      description: `第 ${id} 条分页测试提示词`,
      pinned: index === 0,
      variables: [],
      body: `分页正文 ${id}`,
    });
  }
  return root;
}

const nameOf = (category, slug) => encodePromptName({ category, slug });
const polishName = () => nameOf('写作', 'polish');
const shortenName = () => nameOf('写作', 'shorten');

async function rpc(server, id, method, params) {
  const message = { jsonrpc: '2.0', id, method };
  if (params !== undefined) message.params = params;
  return server.handleMessage(message);
}

function fakeProvider() {
  const calls = { list: [], get: [] };
  return {
    calls,
    provider: {
      async listPrompts(cursor) {
        calls.list.push(cursor);
        return { prompts: [], ...(cursor === undefined ? {} : { nextCursor: 'fake-next' }) };
      },
      async getPrompt(name, args) {
        calls.get.push({ name, args });
        return {
          description: 'fake',
          messages: [{ role: 'user', content: { type: 'text', text: `${name}:${JSON.stringify(args)}` } }],
        };
      },
    },
  };
}

function snapshotFiles(root, base = root) {
  const entries = {};
  for (const name of readdirSync(base, { withFileTypes: true })) {
    const full = path.join(base, name.name);
    if (name.isDirectory()) {
      Object.assign(entries, snapshotFiles(root, full));
    } else {
      entries[path.relative(root, full).replaceAll('\\', '/')] = readFileSync(full, 'utf8');
    }
  }
  return entries;
}

function makeJunctionIfPossible(target, link) {
  try {
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  }
}

function hasSymlink(file) {
  try {
    return lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// 1. Package shape & naming
// ---------------------------------------------------------------------------

test('mcp package is zero-dependency ESM for Node >=20 at version 1.0.0', () => {
  assert.equal(MCP_PKG.type, 'module');
  assert.equal(MCP_PKG.version, '1.0.0');
  assert.equal(MCP_PKG.engines.node, '>=20');
  assert.equal(MCP_PKG.dependencies, undefined, 'no dependencies (core is imported by relative path)');
  assert.equal(MCP_PKG.devDependencies, undefined);
  assert.equal(MCP_PKG.bin['fa-mcp'], './src/bin.mjs');
  assert.equal(MCP_PKG.main, './src/index.mjs');
  const srcDir = path.join(ROOT, 'packages', 'mcp', 'src');
  const files = readdirSync(srcDir).filter((name) => name.endsWith('.mjs'));
  for (const required of ['bin.mjs', 'bridge.mjs', 'tools.mjs', 'configs.mjs', 'provider.mjs', 'server.mjs', 'stdio.mjs']) {
    assert.ok(files.includes(required), `${required} must exist`);
  }
  assert.ok(files.every((name) => !name.endsWith('.ts')), 'old .ts skeleton must be replaced');
  for (const file of files) {
    const source = readFileSync(path.join(srcDir, file), 'utf8');
    const specifiers = [...source.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
    for (const specifier of specifiers) {
      assert.ok(
        specifier.startsWith('node:') || specifier.startsWith('.'),
        `${file} must not import bare package ${specifier}`,
      );
    }
  }
});

test('prompt names are canonical, ASCII, reversible and collision-free', () => {
  assert.equal(MCP_NAMESPACE, 'fa');
  const samples = [
    { category: '写作', slug: 'shorten' },
    { category: 'writing', slug: 'shorten' },
    { category: 'a:b', slug: 'c' },
    { category: 'a', slug: 'b:c' },
    { category: '100% 完成', slug: "it's (ok)!" },
    { category: '分类 with space', slug: 'x.y-z_~' },
  ];
  const seen = new Set();
  for (const ref of samples) {
    const name = encodePromptName(ref);
    assert.match(name, /^[A-Za-z0-9_-]+$/, `${name} must only use [A-Za-z0-9_-]`);
    assert.ok(name.startsWith('fa_'));
    assert.equal(seen.has(name), false, `collision for ${name}`);
    seen.add(name);
    assert.deepEqual(decodePromptName(name), ref);
  }
  assert.equal(nameOf('写作', 'shorten'), 'fa_e58699e4bd9c_73686f7274656e');
  assert.equal(nameOf('writing', 'shorten'), 'fa_77726974696e67_73686f7274656e');

  for (const bad of [
    '',
    'shorten',
    'fa_shorten',
    'fa__73686f7274656e',
    'fa_e58699e4bd9c_',
    'fa_E58699E4BD9C_73686f7274656e',
    'fa_e58699e4bd9_73686f7274656e',
    'fa_e58699e4bd9c_73686f7274656e_',
    'fa_e58699e4bd9c_73686f7274656e_extra',
    'fa_e58699e4bd9c:73686f7274656e',
    'fa:%E5%86%99%E4%BD%9C:shorten',
    'fa_e58699e4bd9c_73686f7274656e ',
    'fa_e58699e4bd9c_zzzz',
    'fa_ff_73686f7274656e',
    null,
    42,
  ]) {
    assert.equal(decodePromptName(bad), null, `expected null for ${JSON.stringify(bad)}`);
  }
});

// ---------------------------------------------------------------------------
// 2. CLI argument parsing & process behavior
// ---------------------------------------------------------------------------

test('parseCliArgs accepts serve options and the mcp-config subcommand, rejects misuse', () => {
  assert.deepEqual(parseCliArgs(['--root', 'repo']), {
    command: 'serve',
    root: 'repo',
    prefix: 'fa',
    allowWrite: false,
    http: false,
  });
  assert.deepEqual(parseCliArgs(['--root=repo', '--allow-write']), {
    command: 'serve',
    root: 'repo',
    prefix: 'fa',
    allowWrite: true,
    http: false,
  });
  assert.deepEqual(parseCliArgs(['--root', 'repo', '--prefix', 'zz']), {
    command: 'serve',
    root: 'repo',
    prefix: 'zz',
    allowWrite: false,
    http: false,
  });
  assert.deepEqual(parseCliArgs(['--root', 'repo', '--http']), {
    command: 'serve',
    root: 'repo',
    prefix: 'fa',
    allowWrite: false,
    http: true,
  });
  assert.deepEqual(parseCliArgs(['--help']), { help: true });
  assert.deepEqual(parseCliArgs(['-v']), { version: true });

  assert.ok(parseCliArgs([]).error.includes('--root'));
  assert.ok(parseCliArgs(['--root']).error.includes('--root'));
  assert.ok(parseCliArgs(['--root', '--other']).error.includes('--root'));
  assert.ok(parseCliArgs(['--root', 'a', '--root', 'b']).error.includes('只能指定一次'));
  assert.ok(parseCliArgs(['--root', 'a', '--prefix', 'b', '--prefix', 'c']).error.includes('只能指定一次'));
  assert.ok(parseCliArgs(['--root', 'a', '--prefix', 'bad value!']).error.includes('--prefix'));
  assert.ok(parseCliArgs(['--bogus']).error.includes('未知选项'));
  assert.ok(parseCliArgs(['positional']).error.includes('位置参数'));
  const conflict = parseCliArgs(['--root', 'a', '--http', '--allow-write']);
  assert.match(conflict.error, /--http 仅支持只读/);

  assert.deepEqual(parseCliArgs(['mcp-config', 'codex', '--root', 'repo']), {
    command: 'config',
    client: 'codex',
    root: 'repo',
    prefix: 'fa',
  });
  assert.deepEqual(parseCliArgs(['mcp-config', 'cindy']), {
    command: 'config',
    client: 'cindy',
    root: undefined,
    prefix: 'fa',
  });
  assert.deepEqual(parseCliArgs(['mcp-config', 'Claude-Code', '--root=repo', '--prefix', 'zz']), {
    command: 'config',
    client: 'claude',
    root: 'repo',
    prefix: 'zz',
  });
  assert.deepEqual(parseCliArgs(['mcp-config', '--list']), { command: 'config-list' });
  assert.ok(parseCliArgs(['mcp-config']).error.includes('客户端'));
  assert.ok(parseCliArgs(['mcp-config', 'nope', '--root', 'r']).error.includes('未知客户端'));
  assert.ok(parseCliArgs(['mcp-config', 'claude']).error.includes('--root'));
  assert.ok(parseCliArgs(['mcp-config', 'codex', '--root']).error.includes('--root'));
  assert.ok(parseCliArgs(['mcp-config', 'codex', 'extra', '--root', 'r']).error.includes('一个客户端'));
  assert.ok(parseCliArgs(['mcp-config', 'codex', '--allow-write', '--root', 'r']).error.includes('不接受选项'));
  assert.ok(parseCliArgs(['mcp-config', 'codex', '--http', '--root', 'r']).error.includes('不接受选项'));
  assert.ok(parseCliArgs(['mcp-config', '--list', 'codex']).error.includes('--list'));
});

test('bin handles help/version/usage/root/symlink errors before starting the protocol loop', () => {
  const help = runBin(['--help']);
  assert.equal(help.status, EXIT_CODES.OK);
  assert.match(help.stdout, /--root/);
  assert.match(help.stdout, /--allow-write/);
  assert.match(help.stdout, /--http/);
  assert.match(help.stdout, /mcp-config/);
  assert.equal(help.stderr, '');

  const version = runBin(['--version']);
  assert.equal(version.status, EXIT_CODES.OK);
  assert.equal(version.stdout.trim(), MCP_PKG.version);
  assert.equal(version.stderr, '');

  const missing = runBin([]);
  assert.equal(missing.status, EXIT_CODES.USAGE);
  assert.equal(missing.stdout, '');
  assert.match(missing.stderr, /--root/);

  const bogus = runBin(['--bogus']);
  assert.equal(bogus.status, EXIT_CODES.USAGE);
  assert.equal(bogus.stdout, '');

  const conflict = runBin(['--root', ROOT, '--http', '--allow-write']);
  assert.equal(conflict.status, EXIT_CODES.USAGE);
  assert.equal(conflict.stdout, '');
  assert.match(conflict.stderr, /--http 仅支持只读/);

  const missingDir = runBin(['--root', path.join(TMP_BASE, 'definitely-not-a-repo-dir')]);
  assert.equal(missingDir.status, EXIT_CODES.ERROR);
  assert.equal(missingDir.stdout, '');
  assert.match(missingDir.stderr, /根目录/);

  const notDir = runBin(['--root', path.join(ROOT, 'package.json')]);
  assert.equal(notDir.status, EXIT_CODES.ERROR);
  assert.equal(notDir.stdout, '');
  assert.match(notDir.stderr, /不是目录/);

  const repo = createFixtureRepo();
  const link = path.join(makeTempDir('rootlink-'), 'repo-link');
  if (makeJunctionIfPossible(repo, link)) {
    assert.equal(hasSymlink(link), true);
    const linked = runBin(['--root', link]);
    assert.equal(linked.status, EXIT_CODES.ERROR);
    assert.equal(linked.stdout, '');
    assert.match(linked.stderr, /符号链接|目录联接/);
  }
});

// ---------------------------------------------------------------------------
// 3. Protocol layer (JSON-RPC / MCP) with an injected provider
// ---------------------------------------------------------------------------

test('initialize negotiates versions; provider-only server advertises prompts but no tools', async () => {
  const { provider } = fakeProvider();
  const server = createMcpServer({ provider });

  for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
    const response = await rpc(server, version, 'initialize', {
      protocolVersion: version,
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    assert.equal(response.id, version);
    assert.equal(response.result.protocolVersion, version);
    assert.equal(response.result.serverInfo.name, MCP_SERVER_NAME);
    assert.equal(response.result.serverInfo.version, MCP_PKG.version);
    assert.ok(response.result.capabilities.prompts, 'prompts capability must be advertised');
    assert.equal(response.result.capabilities.tools, undefined, 'injected provider without repo has no tools');
    assert.equal(typeof response.result.instructions, 'string');
    assert.ok(response.result.instructions.length > 0);
  }

  const fallback = await rpc(server, 'init-2', 'initialize', { protocolVersion: '1999-01-01' });
  assert.equal(fallback.result.protocolVersion, LATEST_PROTOCOL_VERSION);

  const missingVersion = await rpc(server, 'init-3', 'initialize', {});
  assert.equal(missingVersion.result.protocolVersion, LATEST_PROTOCOL_VERSION);

  const badVersion = await rpc(server, 'init-4', 'initialize', { protocolVersion: 20250618 });
  assert.equal(badVersion.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);

  const badParams = await rpc(server, 'init-5', 'initialize', []);
  assert.equal(badParams.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);
});

test('ping works, notifications are silent, malformed messages map to standard errors, no tools without repo', async () => {
  const { provider } = fakeProvider();
  const server = createMcpServer({ provider });

  const pong = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' });
  assert.deepEqual(pong.result, {});

  assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} }), null);
  assert.equal(await server.handleMessage({ jsonrpc: '2.0', method: 'no/such/notification' }), null);
  assert.equal(await server.handleLine('   '), null);

  const parseError = await server.handleLine('{not json');
  assert.equal(parseError.id, null);
  assert.equal(parseError.error.code, JSON_RPC_ERROR_CODES.PARSE_ERROR);

  const batch = await server.handleLine('[{"jsonrpc":"2.0","id":1,"method":"ping"}]');
  assert.equal(batch.error.code, JSON_RPC_ERROR_CODES.INVALID_REQUEST);

  const wrongVersion = await server.handleMessage({ jsonrpc: '1.0', id: 5, method: 'ping' });
  assert.equal(wrongVersion.error.code, JSON_RPC_ERROR_CODES.INVALID_REQUEST);

  const badId = await server.handleMessage({ jsonrpc: '2.0', id: { bad: true }, method: 'ping' });
  assert.equal(badId.id, null);
  assert.equal(badId.error.code, JSON_RPC_ERROR_CODES.INVALID_REQUEST);

  const unknown = await server.handleMessage({ jsonrpc: '2.0', id: 6, method: 'resources/list' });
  assert.equal(unknown.error.code, JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND);

  const toolsList = await server.handleMessage({ jsonrpc: '2.0', id: 7, method: 'tools/list' });
  assert.equal(toolsList.error.code, JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND, 'no tools without a repository');
  const toolsCall = await server.handleMessage({
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: { name: 'fa_search', arguments: {} },
  });
  assert.equal(toolsCall.error.code, JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND);
});

test('protocol validates prompts/list and prompts/get params before reaching the provider', async () => {
  const { provider, calls } = fakeProvider();
  const server = createMcpServer({ provider });

  const badCursor = await rpc(server, 1, 'prompts/list', { cursor: 42 });
  assert.equal(badCursor.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);

  const badListParams = await rpc(server, 2, 'prompts/list', 'nope');
  assert.equal(badListParams.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);

  const missingName = await rpc(server, 3, 'prompts/get', {});
  assert.equal(missingName.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);

  const emptyName = await rpc(server, 4, 'prompts/get', { name: '' });
  assert.equal(emptyName.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);

  const badArgsShape = await rpc(server, 5, 'prompts/get', { name: 'fa_64656d6f', arguments: ['x'] });
  assert.equal(badArgsShape.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);

  const nonStringArg = await rpc(server, 6, 'prompts/get', { name: 'fa_64656d6f', arguments: { arg_0: 123 } });
  assert.equal(nonStringArg.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);
  assert.equal(nonStringArg.error.data.code, 'INVALID_ARGUMENT_TYPE');

  const nullArg = await rpc(server, 7, 'prompts/get', { name: 'fa_64656d6f', arguments: { arg_0: null } });
  assert.equal(nullArg.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);

  assert.equal(calls.get.length, 0, 'invalid params must never reach the provider');

  const okList = await rpc(server, 8, 'prompts/list', { cursor: 'abc' });
  assert.deepEqual(okList.result, { prompts: [], nextCursor: 'fake-next' });
  assert.deepEqual(calls.list, ['abc']);

  const okGet = await rpc(server, 9, 'prompts/get', { name: 'fa_64656d6f', arguments: { arg_0: '测试' } });
  assert.equal(okGet.result.messages[0].content.text, 'fa_64656d6f:{"arg_0":"测试"}');
});

// ---------------------------------------------------------------------------
// 4. Repository prompts: parameterisation
// ---------------------------------------------------------------------------

test('prompts/list exposes inline defaults, DATE, declared optional and required arguments', async () => {
  const root = createFixtureRepo();
  const server = createMcpServer({ repo: openRepo(root) });

  const response = await rpc(server, 1, 'prompts/list', {});
  assert.equal(response.error, undefined, JSON.stringify(response.error));
  const { prompts, nextCursor } = response.result;
  assert.equal(nextCursor, undefined, 'six prompts fit in one page');
  assert.equal(prompts.length, 6);

  const byName = new Map(prompts.map((prompt) => [prompt.name, prompt]));
  for (const prompt of prompts) {
    assert.match(prompt.name, /^fa_[a-z0-9]+_[a-z0-9]+$/, 'prompt name must use fa_ + hex + _ + hex');
    assert.notEqual(decodePromptName(prompt.name), null);
  }

  const polish = byName.get(polishName());
  assert.ok(polish, 'Chinese category is hex-encoded in the ASCII name');
  assert.equal(polish.title, '润色文字');
  assert.equal(polish.description, '在不改变原意的前提下润色文字');
  assert.deepEqual(
    polish.arguments.map((argument) => [argument.name, argument.required]),
    [
      ['arg_0', false],
      ['arg_1', false],
      ['arg_2', false],
      ['arg_3', true],
    ],
  );
  assert.match(polish.arguments[0].description, /语气/);
  assert.match(polish.arguments[0].description, /默认值：自然克制/);
  assert.match(polish.arguments[0].description, /可选/);
  assert.match(polish.arguments[1].description, /DATE/);
  assert.match(polish.arguments[1].description, new RegExp(`默认值：${todayUtc()}`));
  assert.match(polish.arguments[2].description, /补充/);
  assert.match(polish.arguments[2].description, /默认值：无/);
  assert.match(polish.arguments[3].description, /原文/);
  assert.doesNotMatch(polish.arguments[3].description, /可选/);

  const shorten = byName.get(shortenName());
  assert.ok(shorten);
  assert.equal(shorten.arguments.length, 2);
  assert.deepEqual(
    shorten.arguments.map((argument) => [argument.name, argument.required]),
    [
      ['arg_0', true],
      ['arg_1', false],
    ],
  );
  assert.match(shorten.arguments[0].description, /字数/);
  assert.match(shorten.arguments[0].description, /压缩后的最大字数/);
  assert.match(shorten.arguments[1].description, /语气/);
  assert.match(shorten.arguments[1].description, /默认值：中性/);
  assert.match(shorten.arguments[1].description, /可选/);

  const summary = byName.get(nameOf('写作', 'summary'));
  assert.ok(summary);
  assert.deepEqual(
    summary.arguments.map((argument) => [argument.name, argument.required]),
    [
      ['arg_0', false],
      ['arg_1', false],
    ],
  );
  assert.match(summary.arguments[0].description, /默认值：温和/, 'inline default wins over YAML defaultValue');
  assert.match(summary.arguments[1].description, /默认值：短/);
  assert.match(summary.arguments[1].description, /目标篇幅/);

  const review = byName.get(nameOf('开发', 'review'));
  assert.ok(review);
  assert.deepEqual(
    review.arguments.map((argument) => argument.name),
    ['arg_0', 'arg_1'],
    'duplicate placeholders are merged in first-occurrence order',
  );
  assert.match(review.arguments[0].description, /语言/);
  assert.match(review.arguments[1].description, /重点/);
  assert.equal(review.arguments[0].required, true, 'undeclared variables default to required');

  const expand = byName.get(nameOf('写作', 'expand'));
  assert.ok(expand);
  assert.deepEqual(expand.arguments, []);

  const noParams = await rpc(server, 2, 'prompts/list');
  assert.equal(noParams.result.prompts.length, 6);
});

test('prompts/get renders inline defaults, DATE, declared defaults, provided values and literal text', async () => {
  const root = createFixtureRepo();
  const server = createMcpServer({ repo: openRepo(root) });

  const today = todayUtc();
  const polish = polishName();

  const filled = await rpc(server, 1, 'prompts/get', {
    name: polish,
    arguments: { arg_0: '正式', arg_2: '加一个例子', arg_3: '原文内容' },
  });
  assert.equal(filled.error, undefined, JSON.stringify(filled.error));
  assert.equal(filled.result.description, '在不改变原意的前提下润色文字');
  assert.equal(filled.result.messages.length, 1);
  assert.equal(filled.result.messages[0].role, 'user');
  assert.equal(filled.result.messages[0].content.type, 'text');
  assert.equal(
    filled.result.messages[0].content.text,
    `请润色下面的文字，语气保持正式，日期写 ${today}。补充要求：加一个例子。原文：原文内容\n`,
  );

  const defaults = await rpc(server, 2, 'prompts/get', { name: polish, arguments: { arg_3: '材料' } });
  assert.equal(defaults.error, undefined, JSON.stringify(defaults.error));
  assert.equal(
    defaults.result.messages[0].content.text,
    `请润色下面的文字，语气保持自然克制，日期写 ${today}。补充要求：无。原文：材料\n`,
  );

  const dateOverride = await rpc(server, 3, 'prompts/get', {
    name: polish,
    arguments: { arg_1: '1999-01-01', arg_3: '材料' },
  });
  assert.equal(dateOverride.error, undefined, JSON.stringify(dateOverride.error));
  assert.ok(dateOverride.result.messages[0].content.text.includes('日期写 1999-01-01。'));

  const optionalBlank = await rpc(server, 4, 'prompts/get', {
    name: polish,
    arguments: { arg_0: '  ', arg_3: '材料' },
  });
  assert.equal(optionalBlank.error, undefined, JSON.stringify(optionalBlank.error));
  assert.ok(optionalBlank.result.messages[0].content.text.includes('语气保持  '));

  const shortenDefault = await rpc(server, 5, 'prompts/get', {
    name: shortenName(),
    arguments: { arg_0: '120' },
  });
  assert.equal(
    shortenDefault.result.messages[0].content.text,
    '请把下文压缩到 120 字以内，保留数字与原意。语气：中性。\n',
  );

  const shortenFilled = await rpc(server, 6, 'prompts/get', {
    name: shortenName(),
    arguments: { arg_0: '200', arg_1: '正式' },
  });
  assert.equal(
    shortenFilled.result.messages[0].content.text,
    '请把下文压缩到 200 字以内，保留数字与原意。语气：正式。\n',
  );

  const summaryInline = await rpc(server, 7, 'prompts/get', {
    name: nameOf('写作', 'summary'),
    arguments: {},
  });
  assert.equal(summaryInline.error, undefined, JSON.stringify(summaryInline.error));
  assert.equal(summaryInline.result.messages[0].content.text, '风格：温和；长度：短。\n');

  const summaryProvided = await rpc(server, 8, 'prompts/get', {
    name: nameOf('写作', 'summary'),
    arguments: { arg_0: '幽默', arg_1: '长' },
  });
  assert.equal(summaryProvided.result.messages[0].content.text, '风格：幽默；长度：长。\n');

  const review = await rpc(server, 9, 'prompts/get', {
    name: nameOf('开发', 'review'),
    arguments: { arg_0: 'TypeScript', arg_1: '并发安全' },
  });
  assert.equal(
    review.result.messages[0].content.text,
    '请用 TypeScript 审查以下代码，重点关注 并发安全。再次确认：TypeScript。\n',
  );

  const noVars = await rpc(server, 10, 'prompts/get', { name: nameOf('写作', 'expand') });
  assert.equal(noVars.result.messages[0].content.text, '请把下面这段话扩写得更具体，保留原意。\n');

  const specialValue = '{{字数}} $& $1 $` $\'\n第二行';
  const special = await rpc(server, 11, 'prompts/get', {
    name: nameOf('写作', 'special'),
    arguments: { arg_0: specialValue },
  });
  assert.equal(special.error, undefined, JSON.stringify(special.error));
  assert.equal(
    special.result.messages[0].content.text,
    `原文：${specialValue}\n`,
    'template symbols, dollar patterns and newlines in values stay literal',
  );
});

test('prompts/get reports missing, blank, unknown arguments and unknown prompts', async () => {
  const server = createMcpServer({ repo: openRepo(createFixtureRepo()) });
  const name = shortenName();

  const missing = await rpc(server, 1, 'prompts/get', { name, arguments: { arg_1: '正式' } });
  assert.equal(missing.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);
  assert.equal(missing.error.data.code, 'MISSING_ARGUMENT');
  assert.equal(missing.error.data.argument, 'arg_0');
  assert.equal(missing.error.data.variable, '字数');
  assert.match(missing.error.message, /字数/);

  const noArgs = await rpc(server, 2, 'prompts/get', { name });
  assert.equal(noArgs.error.data.code, 'MISSING_ARGUMENT');

  const polishNoBody = await rpc(server, 3, 'prompts/get', { name: polishName(), arguments: {} });
  assert.equal(polishNoBody.error.data.code, 'MISSING_ARGUMENT');
  assert.equal(polishNoBody.error.data.variable, '原文');

  const blank = await rpc(server, 4, 'prompts/get', { name, arguments: { arg_0: '  \t\n ' } });
  assert.equal(blank.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);
  assert.equal(blank.error.data.code, 'BLANK_ARGUMENT');
  assert.equal(blank.error.data.variable, '字数');

  const unknownArg = await rpc(server, 5, 'prompts/get', { name, arguments: { arg_0: '200', arg_9: 'x' } });
  assert.equal(unknownArg.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);
  assert.equal(unknownArg.error.data.code, 'UNKNOWN_ARGUMENT');
  assert.equal(unknownArg.error.data.argument, 'arg_9');

  const chineseKey = await rpc(server, 6, 'prompts/get', { name, arguments: { 字数: '200' } });
  assert.equal(chineseKey.error.data.code, 'UNKNOWN_ARGUMENT', 'only positional arg_N keys are accepted');

  const extraOnNoVars = await rpc(server, 7, 'prompts/get', {
    name: nameOf('写作', 'expand'),
    arguments: { arg_0: 'x' },
  });
  assert.equal(extraOnNoVars.error.data.code, 'UNKNOWN_ARGUMENT');

  const unknownPrompt = await rpc(server, 8, 'prompts/get', { name: nameOf('写作', 'missing') });
  assert.equal(unknownPrompt.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);
  assert.equal(unknownPrompt.error.data.code, 'NOT_FOUND');

  for (const badName of [
    'shorten',
    'fa_shorten',
    'fa_写作_shorten',
    'fa_E58699E4BD9C_73686f7274656e',
    'fa_e58699e4bd9c_73686f7274656e ',
    'fa_e58699e4bd9c_73686f7274656e_extra',
    'fa:写作:shorten',
  ]) {
    const response = await rpc(server, `bad-${badName}`, 'prompts/get', { name: badName, arguments: {} });
    assert.equal(response.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS, badName);
    assert.equal(response.error.data.code, 'INVALID_NAME', badName);
  }
});

test('prompts/list paginates with an opaque cursor and rejects stale or malformed cursors', async () => {
  const count = PROMPT_PAGE_SIZE + 3;
  const repo = openRepo(createPagedRepo(count));
  const server = createMcpServer({ repo });

  const first = await rpc(server, 1, 'prompts/list', {});
  assert.equal(first.error, undefined, JSON.stringify(first.error));
  assert.equal(first.result.prompts.length, PROMPT_PAGE_SIZE);
  assert.equal(typeof first.result.nextCursor, 'string');
  assert.ok(first.result.nextCursor.length > 0);

  const second = await rpc(server, 2, 'prompts/list', { cursor: first.result.nextCursor });
  assert.equal(second.error, undefined, JSON.stringify(second.error));
  assert.equal(second.result.prompts.length, count - PROMPT_PAGE_SIZE);
  assert.equal(second.result.nextCursor, undefined, 'last page has no nextCursor');

  const all = [...first.result.prompts, ...second.result.prompts];
  const names = all.map((prompt) => prompt.name);
  assert.equal(new Set(names).size, count, 'pages must not overlap or drop prompts');
  const decoded = names.map((name) => decodePromptName(name)).filter(Boolean);
  assert.equal(decoded.length, count);
  assert.equal(new Set(decoded.map((ref) => `${ref.category}/${ref.slug}`)).size, count);

  const smallServer = createMcpServer({ repo, pageSize: 7 });
  const collected = [];
  let cursor;
  let pages = 0;
  do {
    const page = await rpc(smallServer, `page-${pages}`, 'prompts/list', cursor === undefined ? {} : { cursor });
    assert.equal(page.error, undefined, JSON.stringify(page.error));
    collected.push(...page.result.prompts.map((prompt) => prompt.name));
    cursor = page.result.nextCursor;
    pages += 1;
    assert.ok(pages <= 10, 'pagination must terminate');
  } while (cursor !== undefined);
  assert.equal(pages, Math.ceil(count / 7));
  assert.deepEqual(collected, names);

  for (const badCursor of ['not-a-cursor', '', 'AAAA', Buffer.from('{"v":2,"o":1,"f":"x"}').toString('base64url')]) {
    const bad = await rpc(server, 'bad-cursor', 'prompts/list', { cursor: badCursor });
    assert.equal(bad.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS, badCursor);
    assert.equal(bad.error.data.code, 'INVALID_CURSOR', badCursor);
  }

  const added = {
    ref: { category: '分页', slug: 'extra' },
    frontmatter: {
      title: '分页期间新增',
      slug: 'extra',
      category: '分页',
      tags: [],
      description: '新增条目',
      pinned: false,
      variables: [],
    },
    body: '新增正文',
    relativePath: '分页/extra.md',
  };
  await repo.write(added, { mode: 'create' });
  const stale = await rpc(server, 3, 'prompts/list', { cursor: first.result.nextCursor });
  assert.equal(stale.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);
  assert.equal(stale.error.data.code, 'INVALID_CURSOR');
  assert.equal(stale.error.data.reason, 'stale');

  const fresh = await rpc(server, 4, 'prompts/list', {});
  assert.equal(fresh.error, undefined, JSON.stringify(fresh.error));
  assert.equal(fresh.result.prompts.length, PROMPT_PAGE_SIZE);
});

// ---------------------------------------------------------------------------
// 5. Tools: default read-only
// ---------------------------------------------------------------------------

test('tools are advertised by default as read-only search/get/render and never write', async () => {
  const root = createFixtureRepo();
  const before = snapshotFiles(root);
  const server = createMcpServer({ repo: openRepo(root) });

  const init = await rpc(server, 1, 'initialize', { protocolVersion: '2025-06-18' });
  assert.deepEqual(init.result.capabilities.tools, { listChanged: false });
  assert.ok(init.result.capabilities.prompts);
  assert.match(init.result.instructions, /只读/);
  assert.doesNotMatch(init.result.instructions, /已启用 --allow-write/);

  const listed = await rpc(server, 2, 'tools/list', {});
  assert.equal(listed.error, undefined, JSON.stringify(listed.error));
  assert.deepEqual(
    listed.result.tools.map((tool) => tool.name),
    [TOOL_NAMES.SEARCH, TOOL_NAMES.GET, TOOL_NAMES.RENDER],
  );
  for (const tool of listed.result.tools) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.equal(tool.annotations.openWorldHint, false);
    assert.equal(tool.inputSchema.type, 'object');
    assert.equal(tool.inputSchema.additionalProperties, false);
  }
  const searchSchema = listed.result.tools[0].inputSchema;
  assert.equal(searchSchema.properties.limit.maximum, SEARCH_LIMIT_MAX);

  // fa_search: all prompts, pinned first.
  const all = await rpc(server, 3, 'tools/call', { name: TOOL_NAMES.SEARCH, arguments: {} });
  assert.equal(all.error, undefined, JSON.stringify(all.error));
  assert.equal(all.result.isError, undefined);
  assert.equal(all.result.structuredContent.total, 6);
  assert.equal(all.result.structuredContent.returned, 6);
  assert.equal(all.result.structuredContent.items[0].name, polishName(), 'pinned prompt ranks first');
  assert.deepEqual(JSON.parse(all.result.content[0].text), all.result.structuredContent);

  // prefix stripping: fa:润色 behaves like 润色.
  const prefixed = await rpc(server, 4, 'tools/call', {
    name: TOOL_NAMES.SEARCH,
    arguments: { query: 'fa:润色' },
  });
  assert.equal(prefixed.result.structuredContent.total, 1);
  assert.equal(prefixed.result.structuredContent.items[0].slug, 'polish');
  assert.deepEqual(prefixed.result.structuredContent.items[0].variables, ['语气', 'DATE', '补充', '原文']);

  // filters
  const byCategory = await rpc(server, 5, 'tools/call', {
    name: TOOL_NAMES.SEARCH,
    arguments: { category: '开发' },
  });
  assert.deepEqual(byCategory.result.structuredContent.items.map((item) => item.slug), ['review']);

  const byTags = await rpc(server, 6, 'tools/call', {
    name: TOOL_NAMES.SEARCH,
    arguments: { tags: ['常用'] },
  });
  assert.deepEqual(byTags.result.structuredContent.items.map((item) => item.slug), ['polish']);

  const pinnedOnly = await rpc(server, 7, 'tools/call', {
    name: TOOL_NAMES.SEARCH,
    arguments: { pinned_only: true },
  });
  assert.deepEqual(pinnedOnly.result.structuredContent.items.map((item) => item.slug), ['polish']);

  const limited = await rpc(server, 8, 'tools/call', {
    name: TOOL_NAMES.SEARCH,
    arguments: { limit: 2 },
  });
  assert.equal(limited.result.structuredContent.returned, 2);
  assert.equal(limited.result.structuredContent.total, 6);

  const noMatch = await rpc(server, 9, 'tools/call', {
    name: TOOL_NAMES.SEARCH,
    arguments: { query: '不存在的关键词组合' },
  });
  assert.equal(noMatch.result.structuredContent.total, 0);
  assert.deepEqual(noMatch.result.structuredContent.items, []);

  // fa_get
  const got = await rpc(server, 10, 'tools/call', {
    name: TOOL_NAMES.GET,
    arguments: { name: polishName() },
  });
  assert.equal(got.error, undefined, JSON.stringify(got.error));
  const detail = got.result.structuredContent;
  assert.equal(detail.name, polishName());
  assert.equal(detail.title, '润色文字');
  assert.equal(detail.relativePath, '写作/polish.md');
  assert.match(detail.revision, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(detail.tags, ['润色', '常用']);
  assert.equal(detail.pinned, true);
  assert.equal(detail.template, `${POLISH.body}\n`);
  assert.deepEqual(
    detail.arguments.map((arg) => [arg.name, arg.variable, arg.required, arg.defaultValue]),
    [
      ['arg_0', '语气', false, '自然克制'],
      ['arg_1', 'DATE', false, todayUtc()],
      ['arg_2', '补充', false, '无'],
      ['arg_3', '原文', true, undefined],
    ],
  );

  // fa_render
  const rendered = await rpc(server, 11, 'tools/call', {
    name: TOOL_NAMES.RENDER,
    arguments: { name: polishName(), arguments: { arg_3: '一段材料' } },
  });
  assert.equal(rendered.error, undefined, JSON.stringify(rendered.error));
  const expectedText = `请润色下面的文字，语气保持自然克制，日期写 ${todayUtc()}。补充要求：无。原文：一段材料\n`;
  assert.equal(rendered.result.content[0].type, 'text');
  assert.equal(rendered.result.content[0].text, expectedText);
  assert.deepEqual(rendered.result.structuredContent, {
    name: polishName(),
    title: '润色文字',
    text: expectedText,
  });

  // read-only guarantees: no write tools and any write-ish call is refused.
  const create = await rpc(server, 12, 'tools/call', {
    name: TOOL_NAMES.CREATE,
    arguments: { title: 'x', category: '写作', slug: 'x', body: 'x' },
  });
  assert.equal(create.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);
  assert.equal(create.error.data.code, 'WRITE_DISABLED');

  for (const unsupported of ['fa_update', 'fa_remove', 'fa_delete', 'fa_sync']) {
    const response = await rpc(server, `no-${unsupported}`, 'tools/call', { name: unsupported, arguments: {} });
    assert.equal(response.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);
    assert.equal(response.error.data.code, 'UNKNOWN_TOOL');
  }

  assert.deepEqual(snapshotFiles(root), before, 'read-only tools must not modify any repository file');
});

test('tools validate arguments and report stable error codes', async () => {
  const server = createMcpServer({ repo: openRepo(createFixtureRepo()) });

  const badListParams = await rpc(server, 1, 'tools/list', 'nope');
  assert.equal(badListParams.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);

  const badCallParams = await rpc(server, 2, 'tools/call', 'nope');
  assert.equal(badCallParams.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);

  const missingName = await rpc(server, 3, 'tools/call', {});
  assert.equal(missingName.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);

  const emptyName = await rpc(server, 4, 'tools/call', { name: '' });
  assert.equal(emptyName.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);

  const badArgs = await rpc(server, 5, 'tools/call', { name: TOOL_NAMES.SEARCH, arguments: ['x'] });
  assert.equal(badArgs.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);

  const unknownTool = await rpc(server, 6, 'tools/call', { name: 'fa_nope', arguments: {} });
  assert.equal(unknownTool.error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);
  assert.equal(unknownTool.error.data.code, 'UNKNOWN_TOOL');

  const unknownKey = await rpc(server, 7, 'tools/call', {
    name: TOOL_NAMES.SEARCH,
    arguments: { q: '润色' },
  });
  assert.equal(unknownKey.error.data.code, 'INVALID_ARGUMENTS');
  assert.equal(unknownKey.error.data.argument, 'q');

  for (const limit of [0, -1, SEARCH_LIMIT_MAX + 1, 1.5, '5']) {
    const response = await rpc(server, `limit-${limit}`, 'tools/call', {
      name: TOOL_NAMES.SEARCH,
      arguments: { limit },
    });
    assert.equal(response.error.data.code, 'INVALID_ARGUMENTS', `limit ${limit}`);
  }
  const badTags = await rpc(server, 8, 'tools/call', {
    name: TOOL_NAMES.SEARCH,
    arguments: { tags: '常用' },
  });
  assert.equal(badTags.error.data.code, 'INVALID_ARGUMENTS');
  const badPinned = await rpc(server, 9, 'tools/call', {
    name: TOOL_NAMES.SEARCH,
    arguments: { pinned_only: 'yes' },
  });
  assert.equal(badPinned.error.data.code, 'INVALID_ARGUMENTS');

  const getMissingName = await rpc(server, 10, 'tools/call', { name: TOOL_NAMES.GET, arguments: {} });
  assert.equal(getMissingName.error.data.code, 'INVALID_ARGUMENTS');
  const getBadName = await rpc(server, 11, 'tools/call', {
    name: TOOL_NAMES.GET,
    arguments: { name: 'polish' },
  });
  assert.equal(getBadName.error.data.code, 'INVALID_NAME');
  const getUnknown = await rpc(server, 12, 'tools/call', {
    name: TOOL_NAMES.GET,
    arguments: { name: nameOf('写作', 'missing') },
  });
  assert.equal(getUnknown.error.data.code, 'NOT_FOUND');

  const renderMissing = await rpc(server, 13, 'tools/call', {
    name: TOOL_NAMES.RENDER,
    arguments: { name: polishName(), arguments: {} },
  });
  assert.equal(renderMissing.error.data.code, 'MISSING_ARGUMENT');
  assert.equal(renderMissing.error.data.variable, '原文');
  const renderBlank = await rpc(server, 14, 'tools/call', {
    name: TOOL_NAMES.RENDER,
    arguments: { name: polishName(), arguments: { arg_3: '   ' } },
  });
  assert.equal(renderBlank.error.data.code, 'BLANK_ARGUMENT');
  const renderUnknownArg = await rpc(server, 15, 'tools/call', {
    name: TOOL_NAMES.RENDER,
    arguments: { name: polishName(), arguments: { arg_3: 'x', arg_9: 'y' } },
  });
  assert.equal(renderUnknownArg.error.data.code, 'UNKNOWN_ARGUMENT');
  const renderBadType = await rpc(server, 16, 'tools/call', {
    name: TOOL_NAMES.RENDER,
    arguments: { name: polishName(), arguments: { arg_3: 42 } },
  });
  assert.equal(renderBadType.error.data.code, 'INVALID_ARGUMENT_TYPE');
  const renderBadArgs = await rpc(server, 17, 'tools/call', {
    name: TOOL_NAMES.RENDER,
    arguments: { name: polishName(), arguments: 'x' },
  });
  assert.equal(renderBadArgs.error.data.code, 'INVALID_ARGUMENTS');
});

// ---------------------------------------------------------------------------
// 6. Tools: --allow-write enables exclusive create only
// ---------------------------------------------------------------------------

test('allowWrite adds only fa_create, which creates new files and never overwrites or escapes', async () => {
  const root = createFixtureRepo();
  const existingShorten = readFileSync(path.join(root, '写作', 'shorten.md'));
  const server = createMcpServer({ repo: openRepo(root), allowWrite: true });

  const init = await rpc(server, 1, 'initialize', {});
  assert.deepEqual(init.result.capabilities.tools, { listChanged: false });
  assert.match(init.result.instructions, /已启用 --allow-write/);
  assert.match(init.result.instructions, /仅新建/);

  const listed = await rpc(server, 2, 'tools/list', {});
  assert.deepEqual(
    listed.result.tools.map((tool) => tool.name),
    [TOOL_NAMES.SEARCH, TOOL_NAMES.GET, TOOL_NAMES.RENDER, TOOL_NAMES.CREATE],
  );
  const createTool = listed.result.tools[3];
  assert.equal(createTool.annotations.readOnlyHint, false);
  assert.equal(createTool.annotations.destructiveHint, false);
  assert.deepEqual(createTool.inputSchema.required, ['title', 'category', 'slug', 'body']);
  for (const readTool of listed.result.tools.slice(0, 3)) {
    assert.equal(readTool.annotations.readOnlyHint, true);
  }
  for (const name of listed.result.tools.map((tool) => tool.name)) {
    assert.doesNotMatch(name, /update|edit|remove|delete|sync|import/i);
  }

  // 1) Valid create.
  const created = await rpc(server, 3, 'tools/call', {
    name: TOOL_NAMES.CREATE,
    arguments: {
      title: '新条目',
      category: '写作',
      slug: 'new-entry',
      body: '请为 {{对象}} 写一段话，语气{{语气:友好}}，日期 {{DATE}}。',
      tags: ['测试', '常用'],
      description: '新建测试条目',
      pinned: true,
      variables: [{ name: '对象', required: true, description: '写给谁' }],
    },
  });
  assert.equal(created.error, undefined, JSON.stringify(created.error));
  assert.equal(created.result.isError, undefined);
  assert.equal(created.result.structuredContent.created, true);
  assert.equal(created.result.structuredContent.name, nameOf('写作', 'new-entry'));
  assert.equal(created.result.structuredContent.relativePath, '写作/new-entry.md');
  assert.match(created.result.structuredContent.revision, /^sha256:[0-9a-f]{64}$/);
  assert.deepEqual(JSON.parse(created.result.content[0].text), created.result.structuredContent);

  const newFile = path.join(root, '写作', 'new-entry.md');
  const createdBytes = readFileSync(newFile);
  assert.ok(createdBytes.length > 0);

  // The new prompt is immediately visible to prompts and tools, with inline default rendered.
  const listAfter = await rpc(server, 4, 'prompts/list', {});
  const added = listAfter.result.prompts.find((prompt) => prompt.name === nameOf('写作', 'new-entry'));
  assert.ok(added);
  assert.equal(added.title, '新条目');
  assert.deepEqual(
    added.arguments.map((argument) => [argument.name, argument.required]),
    [
      ['arg_0', true],
      ['arg_1', false],
      ['arg_2', false],
    ],
  );
  assert.match(added.arguments[0].description, /对象/);
  assert.match(added.arguments[0].description, /写给谁/);
  const getNew = await rpc(server, 5, 'prompts/get', {
    name: nameOf('写作', 'new-entry'),
    arguments: { arg_0: '读者' },
  });
  assert.equal(
    getNew.result.messages[0].content.text,
    `请为 读者 写一段话，语气友好，日期 ${todayUtc()}。`,
  );

  // 2) Same slug again: rejected, original bytes untouched.
  const again = await rpc(server, 6, 'tools/call', {
    name: TOOL_NAMES.CREATE,
    arguments: { title: '覆盖尝试', category: '写作', slug: 'new-entry', body: '不同的正文' },
  });
  assert.equal(again.error, undefined);
  assert.equal(again.result.isError, true);
  assert.equal(again.result.structuredContent.created, false);
  assert.equal(again.result.structuredContent.code, 'CONFLICT');
  assert.deepEqual(readFileSync(newFile), createdBytes, 'existing file must not change');

  // 3) Case-insensitive slug collision: rejected.
  const caseCollision = await rpc(server, 7, 'tools/call', {
    name: TOOL_NAMES.CREATE,
    arguments: { title: '大小写冲突', category: '写作', slug: 'NEW-ENTRY', body: '另一份正文' },
  });
  assert.equal(caseCollision.result.isError, true);
  assert.equal(caseCollision.result.structuredContent.code, 'CONFLICT');
  assert.deepEqual(readFileSync(newFile), createdBytes);
  assert.deepEqual(
    readdirSync(path.join(root, '写作')).filter((name) => name.toLowerCase() === 'new-entry.md'),
    ['new-entry.md'],
    'no second file may appear for a case-only variant',
  );

  // 4) Existing declared prompt cannot be overwritten through create.
  const overwrite = await rpc(server, 8, 'tools/call', {
    name: TOOL_NAMES.CREATE,
    arguments: { title: '精简段落', category: '写作', slug: 'shorten', body: '覆盖已有内容' },
  });
  assert.equal(overwrite.result.isError, true);
  assert.equal(overwrite.result.structuredContent.code, 'CONFLICT');
  assert.deepEqual(readFileSync(path.join(root, '写作', 'shorten.md')), existingShorten);

  // 5) Argument validation (protocol-level errors, nothing written).
  const topBefore = readdirSync(root).sort();
  const invalidCalls = [
    [{ category: '写作', slug: 'x1', body: 'x' }, 'INVALID_ARGUMENTS'],
    [{ title: 'x', slug: 'x1', body: 'x' }, 'INVALID_ARGUMENTS'],
    [{ title: 'x', category: '写作', body: 'x' }, 'INVALID_ARGUMENTS'],
    [{ title: 'x', category: '写作', slug: 'x1' }, 'INVALID_ARGUMENTS'],
    [{ title: '  ', category: '写作', slug: 'x1', body: 'x' }, 'INVALID_ARGUMENTS'],
    [{ title: 'x', category: '写作', slug: 'x1', body: '   ' }, 'INVALID_ARGUMENTS'],
    [{ title: 'x', category: '写作', slug: 'x1', body: 'x', pinned: 'yes' }, 'INVALID_ARGUMENTS'],
    [{ title: 'x', category: '写作', slug: 'x1', body: 'x', tags: 'a' }, 'INVALID_ARGUMENTS'],
    [{ title: 'x', category: '写作', slug: 'x1', body: 'x', variables: 'a' }, 'INVALID_ARGUMENTS'],
    [{ title: 'x', category: '写作', slug: 'x1', body: 'x', variables: [{ required: true }] }, 'INVALID_ARGUMENTS'],
    [{ title: 'x', category: '写作', slug: 'x1', body: 'x', extra: true }, 'INVALID_ARGUMENTS'],
    [{ title: 'x', category: '写作', slug: 'x1', body: 42 }, 'INVALID_ARGUMENTS'],
  ];
  for (let index = 0; index < invalidCalls.length; index += 1) {
    const [args, code] = invalidCalls[index];
    const response = await rpc(server, `invalid-${index}`, 'tools/call', { name: TOOL_NAMES.CREATE, arguments: args });
    assert.equal(response.error?.data?.code, code, JSON.stringify(args));
  }
  assert.deepEqual(readdirSync(root).sort(), topBefore);
  assert.equal(existsSync(path.join(root, '写作', 'x1.md')), false);

  // 6) Path escape / reserved / separator attempts are refused by core and write nothing outside.
  const escapeAttempts = [
    { category: '../escape', slug: 'x' },
    { category: '..', slug: 'x' },
    { category: 'a/b', slug: 'x' },
    { category: 'a\\b', slug: 'x' },
    { category: 'CON', slug: 'x' },
    { category: '写作', slug: '../escape' },
    { category: '写作', slug: 'x/y' },
    { category: '写作', slug: 'bad:name' },
    { category: '写作', slug: '.' },
  ];
  for (let index = 0; index < escapeAttempts.length; index += 1) {
    const target = escapeAttempts[index];
    const response = await rpc(server, `escape-${index}`, 'tools/call', {
      name: TOOL_NAMES.CREATE,
      arguments: { title: '越界尝试', category: target.category, slug: target.slug, body: 'x' },
    });
    assert.equal(response.error, undefined, 'core rejection surfaces as an isError tool result');
    assert.equal(response.result.isError, true, JSON.stringify(target));
    assert.equal(response.result.structuredContent.created, false);
    assert.equal(typeof response.result.structuredContent.code, 'string');
  }
  assert.equal(existsSync(path.join(root, 'escape.md')), false);
  assert.equal(existsSync(path.join(path.dirname(root), 'escape.md')), false);
  assert.deepEqual(readdirSync(root).sort(), topBefore);

  // 7) Symlink/junction target inside the repository must not be followed outside.
  const outside = makeTempDir('outside-');
  const linkedCategory = path.join(root, '链接');
  if (makeJunctionIfPossible(outside, linkedCategory)) {
    const response = await rpc(server, 'escape-link', 'tools/call', {
      name: TOOL_NAMES.CREATE,
      arguments: { title: '链接', category: '链接', slug: 'pwn', body: 'x' },
    });
    assert.equal(response.error, undefined);
    assert.equal(response.result.isError, true);
    assert.equal(response.result.structuredContent.created, false);
    assert.ok(['UNSAFE_PATH', 'CONFLICT', 'VALIDATION_FAILED'].includes(response.result.structuredContent.code));
    assert.equal(existsSync(path.join(outside, 'pwn.md')), false, 'nothing may be written through a junction');
    rmSync(linkedCategory, { recursive: true, force: true });
  }

  // 8) No update/delete tools exist even with allowWrite.
  for (const unsupported of ['fa_update', 'fa_remove', 'fa_delete']) {
    const response = await rpc(server, `no-${unsupported}`, 'tools/call', { name: unsupported, arguments: {} });
    assert.equal(response.error.data.code, 'UNKNOWN_TOOL');
  }
  assert.deepEqual(readFileSync(path.join(root, '写作', 'shorten.md')), existingShorten);
});

// ---------------------------------------------------------------------------
// 7. End-to-end stdio process
// ---------------------------------------------------------------------------

function stdioSession(root, args, requests) {
  const input = `${requests.map((request) => JSON.stringify(request)).join('\n')}\n`;
  return runBin(['--root', root, ...args], { input });
}

test('stdio bin serves a full read-only MCP session with clean stdout and empty stderr', () => {
  const root = createFixtureRepo();
  const requests = [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fa-test', version: '1' } },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'prompts/list', params: {} },
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'prompts/get',
      params: { name: shortenName(), arguments: { arg_0: '200', arg_1: '正式' } },
    },
    { jsonrpc: '2.0', id: 4, method: 'prompts/get', params: { name: shortenName(), arguments: {} } },
    { jsonrpc: '2.0', id: 5, method: 'prompts/get', params: { name: polishName(), arguments: { arg_3: '材料' } } },
    { jsonrpc: '2.0', id: 6, method: 'prompts/get', params: { name: nameOf('写作', 'missing') } },
    { jsonrpc: '2.0', id: 7, method: 'tools/list', params: {} },
    { jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: TOOL_NAMES.SEARCH, arguments: { query: 'fa:润色' } } },
    {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: { name: TOOL_NAMES.RENDER, arguments: { name: polishName(), arguments: { arg_3: '材料' } } },
    },
    {
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: TOOL_NAMES.CREATE, arguments: { title: 'x', category: '写作', slug: 'x', body: 'x' } },
    },
    { jsonrpc: '2.0', id: 11, method: 'ping' },
    { jsonrpc: '2.0', id: 12, method: 'resources/list' },
    { jsonrpc: '2.0', id: 13, method: 'prompts/list', params: { cursor: 'broken' } },
  ];

  const result = stdioSession(root, [], requests);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const lines = result.stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
  assert.equal(lines.length, 13, 'one response per id-bearing request; notifications are silent');
  const responses = lines.map((line) => JSON.parse(line));
  const byId = new Map(responses.map((response) => [response.id, response]));

  assert.equal(byId.get(1).result.protocolVersion, '2025-06-18');
  assert.equal(byId.get(1).result.serverInfo.name, MCP_SERVER_NAME);
  assert.equal(byId.get(1).result.serverInfo.version, '1.0.0');
  assert.ok(byId.get(1).result.capabilities.prompts);
  assert.deepEqual(byId.get(1).result.capabilities.tools, { listChanged: false });

  assert.equal(byId.get(2).result.prompts.length, 6);
  assert.equal(
    byId.get(3).result.messages[0].content.text,
    '请把下文压缩到 200 字以内，保留数字与原意。语气：正式。\n',
  );
  assert.equal(byId.get(4).error.code, JSON_RPC_ERROR_CODES.INVALID_PARAMS);
  assert.equal(byId.get(4).error.data.code, 'MISSING_ARGUMENT');
  assert.equal(byId.get(4).error.data.variable, '字数');
  assert.equal(
    byId.get(5).result.messages[0].content.text,
    `请润色下面的文字，语气保持自然克制，日期写 ${todayUtc()}。补充要求：无。原文：材料\n`,
  );
  assert.equal(byId.get(6).error.data.code, 'NOT_FOUND');

  assert.deepEqual(
    byId.get(7).result.tools.map((tool) => tool.name),
    [TOOL_NAMES.SEARCH, TOOL_NAMES.GET, TOOL_NAMES.RENDER],
  );
  assert.equal(byId.get(8).result.structuredContent.items[0].slug, 'polish');
  assert.ok(byId.get(9).result.content[0].text.startsWith('请润色下面的文字'));
  assert.equal(byId.get(10).error.data.code, 'WRITE_DISABLED');
  assert.deepEqual(byId.get(11).result, {});
  assert.equal(byId.get(12).error.code, JSON_RPC_ERROR_CODES.METHOD_NOT_FOUND);
  assert.equal(byId.get(13).error.data.code, 'INVALID_CURSOR');
});

test('stdio bin with --allow-write creates a new prompt and refuses to overwrite; bad JSON stays isolated', () => {
  const root = createFixtureRepo();
  const before = snapshotFiles(root);
  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: TOOL_NAMES.CREATE,
        arguments: { title: '终端新建', category: '开发', slug: 'cli-made', body: '检查 {{范围:改动}}' },
      },
    },
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: TOOL_NAMES.CREATE,
        arguments: { title: '覆盖', category: '开发', slug: 'cli-made', body: '覆盖' },
      },
    },
  ];
  const input = `${requests.map((request) => JSON.stringify(request)).join('\n')}\n{not json\n`;
  const result = runBin(['--root', root, '--allow-write'], { input });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, '');
  const responses = result.stdout
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
  const byId = new Map(responses.map((response) => [response.id, response]));

  assert.deepEqual(
    byId.get(1).result.tools.map((tool) => tool.name),
    [TOOL_NAMES.SEARCH, TOOL_NAMES.GET, TOOL_NAMES.RENDER, TOOL_NAMES.CREATE],
  );
  assert.equal(byId.get(2).result.structuredContent.created, true);
  assert.equal(byId.get(2).result.structuredContent.relativePath, '开发/cli-made.md');
  assert.equal(byId.get(3).result.isError, true);
  assert.equal(byId.get(3).result.structuredContent.code, 'CONFLICT');

  const created = readFileSync(path.join(root, '开发', 'cli-made.md'), 'utf8');
  assert.match(created, /title: "终端新建"/);
  assert.match(created, /检查 \{\{范围:改动\}\}/);
  const after = snapshotFiles(root);
  for (const [relative, content] of Object.entries(before)) {
    assert.equal(after[relative], content, `existing file changed: ${relative}`);
  }
  assert.deepEqual(Object.keys(after).filter((file) => !(file in before)), ['开发/cli-made.md']);

  const parseError = responses.find((response) => response.id === null);
  assert.equal(parseError.error.code, JSON_RPC_ERROR_CODES.PARSE_ERROR);
});

test('stdio bin supports --root=<dir>, --prefix, and exits cleanly on empty stdin', () => {
  const root = createFixtureRepo();
  const input = [
    JSON.stringify({
      jsonrpc: '2.0',
      id: 'init',
      method: 'initialize',
      params: { protocolVersion: '2024-11-05' },
    }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 'search',
      method: 'tools/call',
      params: { name: TOOL_NAMES.SEARCH, arguments: { query: 'zz:润色' } },
    }),
    JSON.stringify({
      jsonrpc: '2.0',
      id: 'plain',
      method: 'tools/call',
      params: { name: TOOL_NAMES.SEARCH, arguments: { query: 'zz:润色' } },
    }),
  ].join('\n');

  const prefixed = runBin([`--root=${root}`, '--prefix', 'zz'], { input: `${input}\n` });
  assert.equal(prefixed.status, 0, prefixed.stderr);
  assert.equal(prefixed.stderr, '');
  const responses = prefixed.stdout
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const byId = new Map(responses.map((response) => [response.id, response]));
  assert.equal(byId.get('init').result.protocolVersion, '2024-11-05');
  assert.ok(byId.get('init').result.instructions.includes('zz:关键词'));
  assert.equal(byId.get('search').result.structuredContent.total, 1);
  assert.equal(byId.get('search').result.structuredContent.items[0].slug, 'polish');

  // Without --prefix zz, the default fa prefix is used and "zz:润色" is searched literally.
  const plain = runBin(['--root', root], {
    input: `${JSON.stringify({
      jsonrpc: '2.0',
      id: 'plain',
      method: 'tools/call',
      params: { name: TOOL_NAMES.SEARCH, arguments: { query: 'zz:润色' } },
    })}\n`,
  });
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(JSON.parse(plain.stdout.trim()).result.structuredContent.total, 0);

  const empty = runBin(['--root', root], { input: '' });
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.stdout, '');
  assert.equal(empty.stderr, '');
});

test('serveStdio works with injected streams and sequential request ordering', async () => {
  const { provider } = fakeProvider();
  const { PassThrough } = await import('node:stream');
  const input = new PassThrough();
  const output = new PassThrough();
  let text = '';
  output.on('data', (chunk) => {
    text += chunk.toString('utf8');
  });

  const done = serveStdio({ provider, input, output });
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'prompts/list' })}\n`);
  input.end();
  await done;

  const responses = text
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
  assert.deepEqual(responses.map((response) => response.id), [1, 2]);
  assert.deepEqual(responses[0].result, {});
  assert.deepEqual(responses[1].result, { prompts: [] });
});
