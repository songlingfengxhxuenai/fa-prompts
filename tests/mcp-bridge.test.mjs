import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CINDY_CONFIG_NOTE,
  CliError,
  EXIT_CODES,
  MCP_BIN_PATH,
  MCP_CONFIG_CLIENTS,
  MCP_HTTP_URL,
  MCP_SERVER_KEY,
  TOOL_NAMES,
  mcpConfig,
  normalizeClient,
  normalizePrefix,
  resolveRepoRoot,
  runMcp,
  stdioServerArgs,
} from '../packages/mcp/src/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_BIN = path.join(ROOT, 'packages', 'mcp', 'src', 'bin.mjs');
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

/** A repository path that contains a space and Chinese characters (escaped in TOML/JSON). */
function makeRepoWithSpaces() {
  const parent = makeTempDir('cfg-');
  const repo = path.join(parent, '提示词 仓');
  mkdirSync(path.join(repo, '写作'), { recursive: true });
  writeFileSync(
    path.join(repo, '写作', 'polish.md'),
    [
      '---',
      'title: "润色文字"',
      'slug: polish',
      'category: 写作',
      'tags: ["润色"]',
      'description: "润色一条文字"',
      'pinned: true',
      'variables: []',
      '---',
      '请润色：{{原文}}，语气{{语气:自然克制}}。',
      '',
    ].join('\n'),
    'utf8',
  );
  return repo;
}

function makeJunctionIfPossible(target, link) {
  try {
    symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  }
}

function captureError(fn) {
  try {
    fn();
  } catch (error) {
    return error;
  }
  assert.fail('expected function to throw');
  return undefined;
}

// ---------------------------------------------------------------------------
// 1. Client configurations (8 clients, real formats)
// ---------------------------------------------------------------------------

test('mcpConfig returns documented stdio configs for the seven stdio clients', () => {
  const repo = makeRepoWithSpaces();
  const absRepo = path.resolve(repo);
  const args = [path.resolve(MCP_BIN_PATH), '--root', absRepo];
  assert.equal(path.resolve(MCP_BIN_PATH), MCP_BIN);
  assert.deepEqual(stdioServerArgs({ root: repo }), args);
  assert.equal(MCP_SERVER_KEY, 'fa-prompts');

  // Claude Code: project .mcp.json entry (mcpServers.<name> with type "stdio").
  const claudeText = mcpConfig('claude', { root: repo });
  assert.equal(typeof claudeText, 'string');
  assert.ok(!claudeText.endsWith('\n'));
  assert.deepEqual(JSON.parse(claudeText), {
    mcpServers: {
      'fa-prompts': { type: 'stdio', command: 'node', args, env: {} },
    },
  });

  // Codex: TOML table [mcp_servers.<name>] for config.toml.
  const codexText = mcpConfig('codex', { root: repo });
  const codexLines = codexText.split('\n');
  assert.equal(codexLines.length, 3);
  assert.equal(codexLines[0], '[mcp_servers.fa-prompts]');
  assert.equal(codexLines[1], 'command = "node"');
  assert.equal(codexLines[2], `args = [${args.map((value) => JSON.stringify(value)).join(', ')}]`);
  assert.ok(codexText.includes('提示词 仓'), 'TOML string keeps the real path readable');
  assert.ok(!codexText.includes('"mcpServers"'), 'Codex must not get JSON');

  // Cursor: ~/.cursor/mcp.json or .cursor/mcp.json.
  const cursorEntry = {
    mcpServers: { 'fa-prompts': { command: 'node', args, env: {} } },
  };
  assert.deepEqual(JSON.parse(mcpConfig('cursor', { root: repo })), cursorEntry);
  // Windsurf: mcp_config.json uses the same mcpServers shape.
  assert.deepEqual(JSON.parse(mcpConfig('windsurf', { root: repo })), cursorEntry);
  // Cline: MCP settings JSON adds disabled/autoApprove.
  assert.deepEqual(JSON.parse(mcpConfig('cline', { root: repo })), {
    mcpServers: {
      'fa-prompts': { command: 'node', args, env: {}, disabled: false, autoApprove: [] },
    },
  });
  // Zed: context_servers in settings.json.
  assert.deepEqual(JSON.parse(mcpConfig('zed', { root: repo })), {
    context_servers: { 'fa-prompts': { command: 'node', args, env: {} } },
  });
  // OpenCode: opencode.json(c) with mcp.servers.<name> type "local".
  assert.deepEqual(JSON.parse(mcpConfig('opencode', { root: repo })), {
    $schema: 'https://opencode.ai/config.json',
    mcp: {
      servers: {
        'fa-prompts': { type: 'local', command: ['node', ...args] },
      },
    },
  });

  for (const client of ['claude', 'cursor', 'windsurf', 'cline', 'zed', 'opencode']) {
    const text = mcpConfig(client, { root: repo });
    assert.ok(!text.endsWith('\n'), `${client} config must be printable without extra newline`);
    assert.ok(text.includes('--root'), `${client} config must pass --root`);
  }
});

test('mcpConfig passes a custom --prefix through, keeps the default fa implicit, and rejects bad input', () => {
  const repo = makeRepoWithSpaces();
  const absRepo = path.resolve(repo);
  const defaultArgs = [path.resolve(MCP_BIN_PATH), '--root', absRepo];
  const prefixedArgs = [...defaultArgs, '--prefix', 'zz'];

  assert.deepEqual(JSON.parse(mcpConfig('claude', { root: repo })).mcpServers['fa-prompts'].args, defaultArgs);
  assert.deepEqual(
    JSON.parse(mcpConfig('claude', { root: repo, prefix: 'fa' })).mcpServers['fa-prompts'].args,
    defaultArgs,
    'default prefix fa is not appended',
  );
  assert.deepEqual(
    JSON.parse(mcpConfig('zed', { root: repo, prefix: 'zz' })).context_servers['fa-prompts'].args,
    prefixedArgs,
  );
  assert.deepEqual(
    JSON.parse(mcpConfig('opencode', { root: repo, prefix: 'zz' })).mcp.servers['fa-prompts'].command,
    ['node', ...prefixedArgs],
  );
  const codex = mcpConfig('codex', { root: repo, prefix: 'zz' });
  assert.ok(codex.includes(`"--prefix", "zz"`), codex);
  assert.deepEqual(stdioServerArgs({ root: repo, prefix: 'Custom_1' }), [
    ...defaultArgs,
    '--prefix',
    'Custom_1',
  ]);

  // Aliases and normalisation.
  assert.equal(normalizeClient('Claude-Code'), 'claude');
  assert.equal(normalizeClient(' claude_code '), 'claude');
  assert.equal(normalizeClient('OPENCODE'), 'opencode');
  assert.equal(mcpConfig('Claude-Code', { root: repo }), mcpConfig('claude', { root: repo }));
  assert.equal(normalizePrefix(undefined), 'fa');
  assert.equal(normalizePrefix(' zz '), 'zz');

  const badClient = captureError(() => mcpConfig('vscode', { root: repo }));
  assert.ok(badClient instanceof CliError);
  assert.equal(badClient.exitCode, 2);
  assert.match(badClient.message, /未知客户端/);
  assert.match(badClient.message, /claude, codex, cursor, windsurf, cline, zed, opencode, cindy/);

  const missingRoot = captureError(() => mcpConfig('claude', {}));
  assert.ok(missingRoot instanceof CliError);
  assert.equal(missingRoot.exitCode, 2);
  assert.match(missingRoot.message, /--root/);
  assert.ok(captureError(() => mcpConfig('codex', { root: '   ' })) instanceof CliError);
  assert.ok(captureError(() => mcpConfig('cursor', { root: 42 })) instanceof CliError);

  const badPrefix = captureError(() => mcpConfig('claude', { root: repo, prefix: 'bad value!' }));
  assert.ok(badPrefix instanceof CliError);
  assert.equal(badPrefix.exitCode, 2);
  assert.match(badPrefix.message, /--prefix/);
  assert.throws(() => normalizePrefix(''), CliError);
  assert.throws(() => normalizePrefix('-dash'), CliError);
  assert.throws(() => normalizePrefix('a'.repeat(33)), CliError);
});

test('mcpConfig cindy returns the HTTP form object — form entry only, never a stdio import', () => {
  const text = mcpConfig('cindy');
  assert.deepEqual(JSON.parse(text), {
    name: 'fa-prompts',
    transport: 'http',
    url: 'http://127.0.0.1:37371/mcp',
  });
  assert.deepEqual(Object.keys(JSON.parse(text)), ['name', 'transport', 'url']);
  assert.equal(MCP_HTTP_URL, 'http://127.0.0.1:37371/mcp');
  assert.equal(mcpConfig('cindy', { root: 'ignored', prefix: 'zz' }), text, 'cindy ignores root/prefix');
  assert.ok(!text.includes('command'), 'no stdio command in the Cindy form object');
  assert.ok(!text.includes('mcpServers'));
  assert.ok(!text.includes('bin.mjs'));

  assert.match(CINDY_CONFIG_NOTE, /fa mcp --http/);
  assert.match(CINDY_CONFIG_NOTE, /不能直接导入|不是可直接导入/);
  assert.match(CINDY_CONFIG_NOTE, /表单/);
  assert.ok(CINDY_CONFIG_NOTE.includes(MCP_HTTP_URL));
});

test('bin mcp-config prints configurations to stdout, notes the Cindy form on stderr, and fails cleanly', () => {
  const repo = makeRepoWithSpaces();

  for (const client of ['claude', 'codex', 'cursor', 'windsurf', 'cline', 'zed', 'opencode']) {
    const result = runBin(['mcp-config', client, '--root', repo]);
    assert.equal(result.status, EXIT_CODES.OK, `${client}: ${result.stderr}`);
    assert.equal(result.stderr, '', `${client} must not write diagnostics on success`);
    assert.equal(result.stdout, `${mcpConfig(client, { root: repo })}\n`);
  }
  const codexOut = runBin(['mcp-config', 'codex', '--root', repo]).stdout;
  assert.ok(codexOut.startsWith('[mcp_servers.fa-prompts]\ncommand = "node"\nargs = ['));

  const claudeAlias = runBin(['mcp-config', 'claude-code', '--root', repo]);
  assert.equal(claudeAlias.status, EXIT_CODES.OK);
  assert.equal(claudeAlias.stdout, `${mcpConfig('claude', { root: repo })}\n`);

  const withPrefix = runBin(['mcp-config', 'codex', '--root', repo, '--prefix', 'zz']);
  assert.equal(withPrefix.status, EXIT_CODES.OK);
  assert.ok(withPrefix.stdout.includes('"--prefix", "zz"'));

  const cindy = runBin(['mcp-config', 'cindy']);
  assert.equal(cindy.status, EXIT_CODES.OK);
  assert.deepEqual(JSON.parse(cindy.stdout), {
    name: 'fa-prompts',
    transport: 'http',
    url: 'http://127.0.0.1:37371/mcp',
  });
  assert.match(cindy.stderr, /fa mcp --http/);
  assert.match(cindy.stderr, /不能直接导入/);
  assert.match(cindy.stderr, /表单/);

  const listed = runBin(['mcp-config', '--list']);
  assert.equal(listed.status, EXIT_CODES.OK);
  assert.equal(listed.stderr, '');
  assert.deepEqual(listed.stdout.trim().split(/\r?\n/), [...MCP_CONFIG_CLIENTS]);
  assert.deepEqual([...MCP_CONFIG_CLIENTS], [
    'claude', 'codex', 'cursor', 'windsurf', 'cline', 'zed', 'opencode', 'cindy',
  ]);

  const noRoot = runBin(['mcp-config', 'codex']);
  assert.equal(noRoot.status, EXIT_CODES.USAGE);
  assert.equal(noRoot.stdout, '');
  assert.match(noRoot.stderr, /--root/);

  const unknown = runBin(['mcp-config', 'vscode', '--root', repo]);
  assert.equal(unknown.status, EXIT_CODES.USAGE);
  assert.equal(unknown.stdout, '');
  assert.match(unknown.stderr, /未知客户端/);

  const writeFlag = runBin(['mcp-config', 'codex', '--root', repo, '--allow-write']);
  assert.equal(writeFlag.status, EXIT_CODES.USAGE);
  assert.equal(writeFlag.stdout, '');
});

// ---------------------------------------------------------------------------
// 2. runMcp entry point
// ---------------------------------------------------------------------------

test('runMcp validates root, prefix and the read-only HTTP flag before serving', async () => {
  const repo = makeRepoWithSpaces();
  assert.equal(resolveRepoRoot(repo), path.resolve(repo));

  await assert.rejects(runMcp({}), (error) => {
    assert.ok(error instanceof CliError);
    assert.equal(error.exitCode, EXIT_CODES.USAGE);
    assert.match(error.message, /--root/);
    return true;
  });

  await assert.rejects(runMcp({ root: path.join(TMP_BASE, 'missing-dir-for-runmcp') }), (error) => {
    assert.equal(error.exitCode, EXIT_CODES.ERROR);
    assert.match(error.message, /根目录/);
    return true;
  });

  await assert.rejects(runMcp({ root: path.join(ROOT, 'package.json') }), (error) => {
    assert.equal(error.exitCode, EXIT_CODES.ERROR);
    assert.match(error.message, /不是目录/);
    return true;
  });

  await assert.rejects(runMcp({ root: repo, prefix: 'bad value!', args: [] }), (error) => {
    assert.equal(error.exitCode, EXIT_CODES.USAGE);
    assert.match(error.message, /--prefix/);
    return true;
  });

  for (const args of [['--http', '--allow-write'], { http: true, allowWrite: true }]) {
    await assert.rejects(runMcp({ root: repo, args }), (error) => {
      assert.equal(error.exitCode, EXIT_CODES.USAGE);
      assert.match(error.message, /--http 仅支持只读/);
      return true;
    });
  }

  const linkParent = makeTempDir('rootlink-');
  const link = path.join(linkParent, 'repo-link');
  if (makeJunctionIfPossible(repo, link)) {
    assert.equal(lstatSync(link).isSymbolicLink(), true);
    await assert.rejects(runMcp({ root: link, args: [] }), (error) => {
      assert.equal(error.exitCode, EXIT_CODES.ERROR);
      assert.match(error.message, /符号链接|目录联接/);
      return true;
    });
  }
});

function portInUse(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (value) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(value);
    };
    socket.setTimeout(400, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

async function httpRpc(url, id, method, params) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }),
  });
  return { status: response.status, body: await response.json() };
}

test('bin --http starts the read-only HTTP endpoint that responds to MCP requests and refuses writes', async (t) => {
  if (await portInUse(37371)) {
    t.skip('127.0.0.1:37371 已被本机其他进程占用，跳过 HTTP 端到端测试');
    return;
  }
  const repo = makeRepoWithSpaces();
  const child = spawn(process.execPath, [MCP_BIN, '--root', repo, '--http'], {
    cwd: ROOT,
    env: isolatedEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => {
    stdout += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));

  const url = MCP_HTTP_URL;
  let ready = false;
  let lastError;
  for (let attempt = 0; attempt < 60 && !ready; attempt += 1) {
    if (child.exitCode !== null) break;
    try {
      const reply = await httpRpc(url, 1, 'initialize', {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'fa-http-test', version: '1' },
      });
      if (reply.status === 200 && reply.body?.result) {
        ready = true;
        assert.equal(reply.body.result.protocolVersion, '2025-06-18');
        assert.ok(reply.body.result.capabilities.prompts);
        assert.deepEqual(reply.body.result.capabilities.tools, { listChanged: false });
        assert.match(reply.body.result.instructions, /只读/);
      }
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  try {
    assert.ok(ready, `HTTP server did not become ready (exit=${child.exitCode}, stderr=${stderr}, last=${lastError})`);
    assert.match(stderr, /127\.0\.0\.1:37371\/mcp/);

    const prompts = await httpRpc(url, 2, 'prompts/list', {});
    assert.equal(prompts.status, 200);
    assert.equal(prompts.body.result.prompts.length, 1);
    assert.equal(prompts.body.result.prompts[0].title, '润色文字');
    assert.equal(prompts.body.result.prompts[0].arguments[1].required, false);

    const tools = await httpRpc(url, 3, 'tools/list', {});
    assert.deepEqual(
      tools.body.result.tools.map((tool) => tool.name),
      [TOOL_NAMES.SEARCH, TOOL_NAMES.GET, TOOL_NAMES.RENDER],
      'HTTP mode never exposes fa_create',
    );

    const rendered = await httpRpc(url, 4, 'tools/call', {
      name: TOOL_NAMES.RENDER,
      arguments: { name: prompts.body.result.prompts[0].name, arguments: { arg_0: '材料' } },
    });
    assert.equal(rendered.body.result.content[0].text, '请润色：材料，语气自然克制。\n');

    const create = await httpRpc(url, 5, 'tools/call', {
      name: TOOL_NAMES.CREATE,
      arguments: { title: 'x', category: '写作', slug: 'x', body: 'x' },
    });
    assert.equal(create.body.error.code, -32602);
    assert.equal(create.body.error.data.code, 'WRITE_DISABLED');

    const search = await httpRpc(url, 6, 'tools/call', {
      name: TOOL_NAMES.SEARCH,
      arguments: { query: '润色' },
    });
    assert.equal(search.body.result.structuredContent.total, 1);
  } finally {
    child.kill();
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3000))]);
  }
  assert.equal(stdout, '', 'stdout must stay free of protocol noise in HTTP mode');
});

// ---------------------------------------------------------------------------
// 3. Local Codex CLI verification (isolated CODEX_HOME under tmp/mcp)
// ---------------------------------------------------------------------------

test('generated Codex TOML is parsed by the local codex CLI in an isolated CODEX_HOME', (t) => {
  const probe = spawnSync('codex --version', { shell: true, encoding: 'utf8', timeout: 15000 });
  if (probe.status !== 0 || !/codex/i.test(`${probe.stdout ?? ''}${probe.stderr ?? ''}`)) {
    t.skip('本机未安装 codex CLI，跳过 TOML 实机解析核对');
    return;
  }

  const repo = makeRepoWithSpaces();
  const codexHome = makeTempDir('codex-home-');
  const tmp = makeTempDir('tmp-');
  const configPath = path.join(codexHome, 'config.toml');
  writeFileSync(configPath, `${mcpConfig('codex', { root: repo, prefix: 'zz' })}\n`, 'utf8');
  assert.match(readFileSync(configPath, 'utf8'), /^\[mcp_servers\.fa-prompts\]\n/);

  const result = spawnSync('codex mcp get fa-prompts --json', {
    shell: true,
    encoding: 'utf8',
    cwd: ROOT,
    timeout: 30000,
    env: {
      ...process.env,
      HOME: codexHome,
      USERPROFILE: codexHome,
      CODEX_HOME: codexHome,
      TMP: tmp,
      TEMP: tmp,
    },
  });
  assert.equal(result.status, 0, `${result.stdout ?? ''}\n${result.stderr ?? ''}`);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.name, 'fa-prompts');
  assert.equal(parsed.transport.type, 'stdio');
  assert.equal(parsed.transport.command, 'node');
  assert.deepEqual(parsed.transport.args, [
    path.resolve(MCP_BIN_PATH),
    '--root',
    path.resolve(repo),
    '--prefix',
    'zz',
  ]);
});
