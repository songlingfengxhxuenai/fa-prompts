import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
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
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runCli, SYNC_TARGET_NAMES } from '../packages/cli/src/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_BIN = path.join(ROOT, 'packages', 'cli', 'src', 'bin.mjs');
const SYNC_MODULE = path.join(ROOT, 'packages', 'core', 'src', 'sync.mjs');
const MCP_BRIDGE = path.join(ROOT, 'packages', 'mcp', 'src', 'bridge.mjs');
const STUDIO_SERVER = path.join(ROOT, 'packages', 'studio', 'server.mjs');
const TMP_BASE = path.join(ROOT, 'tmp', 'cli');

let DIR;

before(() => {
  mkdirSync(TMP_BASE, { recursive: true });
  DIR = mkdtempSync(path.join(TMP_BASE, 'cli-v1-'));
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

function makeIo() {
  return {
    out: '',
    err: '',
    writeStdout(text) {
      this.out += text;
    },
    writeStderr(text) {
      this.err += text;
    },
  };
}

/** In-process invocation with isolated env and captured IO. */
async function run(args, { home, tmp, cwd, proj, env: extraEnv = {}, ...options } = {}) {
  const io = makeIo();
  const env = isolatedEnv(home, tmp, extraEnv);
  const code = await runCli(args, { io, cwd: cwd ?? proj ?? ROOT, env, ...options });
  return { status: code, stdout: io.out, stderr: io.err };
}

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

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function waitFor(predicate, { timeoutMs = 8000, label = 'condition' } = {}) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await sleep(40);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function listFiles(dir) {
  if (!existsSync(dir)) return [];
  let stat;
  try {
    stat = statSync(dir);
  } catch {
    return [];
  }
  if (stat.isFile()) return [dir];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function makeJunction(target, link) {
  mkdirSync(path.dirname(link), { recursive: true });
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
}

function makeFakeSync(calls, overrides = {}) {
  return {
    SYNC_TARGETS: [...SYNC_TARGET_NAMES],
    defaultDestinationRoot(target, opts) {
      calls.defaults.push({ target, ...opts });
      const base = opts.projectRoot ?? opts.home;
      return path.join(base, '.fake-sync', opts.prefix, target);
    },
    async runSync(request) {
      calls.runs.push(request);
      if (typeof overrides.runSync === 'function') return overrides.runSync(request);
      const action = request.clean ? 'remove' : (request.dryRun ? 'create' : 'update');
      return {
        target: request.target,
        destinationRoot: request.destinationRoot,
        dryRun: request.dryRun,
        applied: request.dryRun !== true,
        blocked: false,
        entries: [
          {
            ref: { category: '写作', slug: '润色' },
            action,
            sourcePath: '写作/润色.md',
            destinationPath: path.join(request.destinationRoot, '写作', '润色.md'),
          },
        ],
      };
    },
  };
}

test('sync invokes the sync module for all seven targets with prefix/clean/project/home/dry-run', async () => {
  const ws = workspace('sync-contract');
  const repo = path.join(ws.base, 'repo');
  mkdirSync(repo, { recursive: true });
  ok(cli(['--root', repo, 'init'], { home: ws.home, tmp: ws.tmp }), 'init repo');

  const calls = { defaults: [], runs: [] };
  const fake = makeFakeSync(calls);

  // no targets = all seven; default dry-run
  const all = await run(['sync', '--json', '--root', repo], { ...ws, modules: { sync: fake } });
  assert.equal(all.status, 0, all.stderr);
  const report = JSON.parse(all.stdout);
  assert.equal(report.dryRun, true);
  assert.equal(report.clean, false);
  assert.equal(report.project, false);
  assert.equal(report.prefix, 'fa');
  assert.equal(report.ok, true);
  assert.deepEqual(report.results.map((item) => item.target), [...SYNC_TARGET_NAMES]);
  assert.deepEqual(calls.defaults.map((item) => item.target), [...SYNC_TARGET_NAMES]);
  for (const call of calls.defaults) {
    assert.equal(call.home, ws.home);
    assert.equal(call.prefix, 'fa');
    assert.equal(call.projectRoot, undefined);
  }
  for (const request of calls.runs) {
    assert.equal(request.repositoryRoot, repo);
    assert.equal(request.prefix, 'fa');
    assert.equal(request.dryRun, true);
    assert.equal(request.clean, false);
    assert.equal(request.home, ws.home);
    assert.equal(request.projectRoot, undefined);
    assert.equal(request.destinationRoot, path.join(ws.home, '.fake-sync', 'fa', request.target));
  }
  assert.equal(report.results[0].counts.create, 1);
  assert.equal(report.results[0].applied, false);

  // explicit targets, --apply --clean --project --prefix --home
  const calls2 = { defaults: [], runs: [] };
  const homeOverride = path.join(ws.base, 'other-home');
  mkdirSync(homeOverride, { recursive: true });
  const applied = await run(
    ['sync', 'claude,cursor', '--apply', '--clean', '--project', '--prefix', 'p3', '--home', homeOverride, '--json', '--root', repo],
    { ...ws, modules: { sync: makeFakeSync(calls2) } },
  );
  assert.equal(applied.status, 0, applied.stderr);
  const report2 = JSON.parse(applied.stdout);
  assert.equal(report2.dryRun, false);
  assert.equal(report2.clean, true);
  assert.equal(report2.project, true);
  assert.equal(report2.prefix, 'p3');
  assert.deepEqual(report2.results.map((item) => item.target), ['claude', 'cursor']);
  assert.equal(report2.results[0].counts.remove, 1);
  assert.equal(report2.results[0].applied, true);
  for (const call of calls2.defaults) {
    assert.equal(call.home, homeOverride);
    assert.equal(call.prefix, 'p3');
    assert.equal(call.projectRoot, ws.proj);
  }
  for (const request of calls2.runs) {
    assert.equal(request.dryRun, false);
    assert.equal(request.clean, true);
    assert.equal(request.prefix, 'p3');
    assert.equal(request.home, homeOverride);
    assert.equal(request.projectRoot, ws.proj);
    assert.equal(request.project, true);
    assert.equal(request.destinationRoot, path.join(ws.proj, '.fake-sync', 'p3', request.target));
  }

  // human output
  const calls3 = { defaults: [], runs: [] };
  const human = await run(['sync', 'all', '--root', repo], { ...ws, modules: { sync: makeFakeSync(calls3) } });
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /同步预览（dry-run，未写入）: claude/);
  assert.match(human.stdout, /新建 1，更新 0，未变 0，移除 0，冲突\/保留 0/);
});

test('sync exit codes: conflict/blocked/error → 1, one failing target does not stop others, usage → 2', async () => {
  const ws = workspace('sync-exit');
  const repo = path.join(ws.base, 'repo');
  mkdirSync(repo, { recursive: true });

  const conflict = await run(['sync', 'claude', '--json', '--root', repo], {
    ...ws,
    modules: {
      sync: makeFakeSync({ defaults: [], runs: [] }, {
        runSync: (request) => ({
          target: request.target,
          destinationRoot: request.destinationRoot,
          dryRun: true,
          entries: [{ ref: { category: 'a', slug: 'b' }, action: 'conflict', destinationPath: 'x', reason: '摘要不一致' }],
        }),
      }),
    },
  });
  assert.equal(conflict.status, 1);
  const conflictReport = JSON.parse(conflict.stdout);
  assert.equal(conflictReport.ok, false);
  assert.equal(conflictReport.results[0].counts.conflict, 1);

  const blocked = await run(['sync', 'claude', '--json', '--root', repo], {
    ...ws,
    modules: {
      sync: makeFakeSync({ defaults: [], runs: [] }, {
        runSync: (request) => ({ target: request.target, destinationRoot: request.destinationRoot, dryRun: true, blocked: true, entries: [] }),
      }),
    },
  });
  assert.equal(blocked.status, 1);
  assert.equal(JSON.parse(blocked.stdout).results[0].blocked, true);

  const partialCalls = { defaults: [], runs: [] };
  const partial = await run(['sync', 'claude,gemini,codex', '--json', '--root', repo], {
    ...ws,
    modules: {
      sync: makeFakeSync(partialCalls, {
        runSync: (request) => {
          if (request.target === 'gemini') {
            const error = new Error('gemini exploded');
            error.code = 'UNSUPPORTED_TARGET';
            throw error;
          }
          return {
            target: request.target,
            destinationRoot: request.destinationRoot,
            dryRun: true,
            entries: [],
          };
        },
      }),
    },
  });
  assert.equal(partial.status, 1);
  const partialReport = JSON.parse(partial.stdout);
  assert.deepEqual(partialReport.results.map((item) => item.target), ['claude', 'gemini', 'codex']);
  assert.match(partialReport.results[1].error, /UNSUPPORTED_TARGET: gemini exploded/);
  assert.equal(partialReport.results[2].error, undefined);
  assert.equal(partialReport.results[2].counts.create, 0);
  assert.deepEqual(partialCalls.runs.map((item) => item.target), ['claude', 'gemini', 'codex']);

  const both = await run(['sync', 'claude', '--apply', '--dry-run', '--root', repo], { ...ws, modules: { sync: makeFakeSync({ defaults: [], runs: [] }) } });
  assert.equal(both.status, 2);
  const unknown = await run(['sync', 'claude,nope', '--root', repo], { ...ws, modules: { sync: makeFakeSync({ defaults: [], runs: [] }) } });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /未知同步目标/);
  const noTargets = await run(['sync', ',', '--root', repo], { ...ws, modules: { sync: makeFakeSync({ defaults: [], runs: [] }, { runSync: () => ({ entries: [] }) }) } });
  assert.equal(noTargets.status, 0, 'empty separators fall back to all targets');
});

test('sync --clean --all-managed forwards allManaged:true; standalone or --watch is rejected; default stays dry-run', async () => {
  const ws = workspace('sync-all-managed');
  const repo = path.join(ws.base, 'repo');
  mkdirSync(repo, { recursive: true });

  // --clean --all-managed (no --apply) → still dry-run preview, allManaged forwarded
  const calls = { defaults: [], runs: [] };
  const preview = await run(['sync', 'claude', '--clean', '--all-managed', '--json', '--root', repo], {
    ...ws,
    modules: { sync: makeFakeSync(calls) },
  });
  assert.equal(preview.status, 0, preview.stderr);
  const previewReport = JSON.parse(preview.stdout);
  assert.equal(previewReport.dryRun, true);
  assert.equal(previewReport.clean, true);
  assert.equal(previewReport.allManaged, true);
  assert.equal(previewReport.results[0].counts.remove, 1);
  assert.equal(calls.runs.length, 1);
  assert.equal(calls.runs[0].clean, true);
  assert.equal(calls.runs[0].allManaged, true);
  assert.equal(calls.runs[0].dryRun, true);

  // explicit --dry-run is accepted as well
  const callsDry = { defaults: [], runs: [] };
  const explicitDry = await run(['sync', 'claude', '--clean', '--all-managed', '--dry-run', '--json', '--root', repo], {
    ...ws,
    modules: { sync: makeFakeSync(callsDry) },
  });
  assert.equal(explicitDry.status, 0, explicitDry.stderr);
  assert.equal(callsDry.runs[0].allManaged, true);
  assert.equal(callsDry.runs[0].dryRun, true);

  // --clean --all-managed --apply → writes only when --apply is explicit
  const callsApply = { defaults: [], runs: [] };
  const applied = await run(['sync', 'claude,codex', '--apply', '--clean', '--all-managed', '--json', '--root', repo], {
    ...ws,
    modules: { sync: makeFakeSync(callsApply) },
  });
  assert.equal(applied.status, 0, applied.stderr);
  const appliedReport = JSON.parse(applied.stdout);
  assert.equal(appliedReport.dryRun, false);
  assert.equal(appliedReport.allManaged, true);
  assert.deepEqual(appliedReport.results.map((item) => item.target), ['claude', 'codex']);
  assert.equal(callsApply.runs.length, 2);
  for (const request of callsApply.runs) {
    assert.equal(request.allManaged, true);
    assert.equal(request.clean, true);
    assert.equal(request.dryRun, false);
  }

  // plain --clean stays orphan-only: allManaged is not forwarded
  const callsPlain = { defaults: [], runs: [] };
  const plain = await run(['sync', 'claude', '--clean', '--json', '--root', repo], {
    ...ws,
    modules: { sync: makeFakeSync(callsPlain) },
  });
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(JSON.parse(plain.stdout).allManaged, false);
  assert.equal(callsPlain.runs[0].clean, true);
  assert.equal(Object.hasOwn(callsPlain.runs[0], 'allManaged'), false, 'plain --clean must not enable allManaged');

  // rejected combinations: --all-managed alone, with --apply, or with --watch
  const rejected = [
    ['sync', 'claude', '--all-managed', '--root', repo],
    ['sync', 'claude', '--all-managed', '--apply', '--root', repo],
    ['sync', 'claude', '--clean', '--all-managed', '--watch', '--root', repo],
    ['sync', 'claude', '--clean', '--all-managed', '--watch', '--apply', '--root', repo],
  ];
  for (const args of rejected) {
    const callsBad = { defaults: [], runs: [] };
    const outcome = await run(args, { ...ws, modules: { sync: makeFakeSync(callsBad) } });
    assert.equal(outcome.status, 2, `${args.join(' ')}\n${outcome.stdout}\n${outcome.stderr}`);
    assert.match(outcome.stderr, /--all-managed/);
    assert.equal(callsBad.runs.length, 0, `${args.join(' ')} must not call runSync`);
    assert.equal(callsBad.defaults.length, 0, `${args.join(' ')} must not resolve destinations`);
  }
});

test('ui passes {root,prefix,home,projectRoot,port} to startStudio, prints url and closes server', async () => {
  const ws = workspace('ui');
  const repo = path.join(ws.base, 'repo');
  mkdirSync(repo, { recursive: true });
  const calls = [];
  let closed = 0;
  const controller = new AbortController();
  const startStudio = async (options) => {
    calls.push(options);
    setTimeout(() => controller.abort(), 30);
    return {
      url: 'http://127.0.0.1:45678/',
      server: { close(done) { closed += 1; if (done) done(); } },
    };
  };
  const result = await run(['ui', '--port', '45678', '--root', repo, '--prefix', 'px', '--json'], {
    ...ws,
    signal: controller.signal,
    modules: { startStudio },
  });
  assert.equal(result.status, 0, result.stderr);
  const out = JSON.parse(result.stdout);
  assert.equal(out.url, 'http://127.0.0.1:45678/');
  assert.equal(out.prefix, 'px');
  assert.equal(closed, 1);
  assert.deepEqual(calls, [{
    root: repo,
    prefix: 'px',
    home: ws.home,
    projectRoot: ws.proj,
    port: 45678,
  }]);

  // port omitted → not passed; human output prints the URL; --home flows into home
  const controller2 = new AbortController();
  const calls2 = [];
  const customHome = path.join(ws.base, 'custom-home');
  mkdirSync(customHome, { recursive: true });
  const human = await run(['ui', '--home', customHome], {
    ...ws,
    signal: controller2.signal,
    modules: {
      startStudio: async (options) => {
        calls2.push(options);
        setTimeout(() => controller2.abort(), 10);
        return { url: 'http://127.0.0.1:1111/', server: { close(done) { done?.(); } } };
      },
    },
  });
  assert.equal(human.status, 0, human.stderr);
  assert.match(human.stdout, /http:\/\/127\.0\.0\.1:1111\//);
  assert.equal(calls2[0].port, undefined);
  assert.equal(Object.hasOwn(calls2[0], 'port'), false);
  assert.equal(calls2[0].home, customHome);

  // invalid port and startStudio failure
  const badPort = await run(['ui', '--port', 'abc'], { ...ws, modules: { startStudio } });
  assert.equal(badPort.status, 2);
  const boom = await run(['ui'], {
    ...ws,
    modules: { startStudio: async () => { throw new Error('端口被占用'); }, },
  });
  assert.equal(boom.status, 1);
  assert.match(boom.stderr, /端口被占用/);
});

test('mcp parses global options before or after the command consistently and rejects conflicting duplicates', async () => {
  const ws = workspace('mcp');
  const repo = path.join(ws.base, 'repo');
  mkdirSync(repo, { recursive: true });
  const mcpCalls = [];
  const runMcp = async (payload) => {
    mcpCalls.push(payload);
    return 7;
  };

  // global options written AFTER mcp are parsed by the CLI, not silently ignored or forwarded
  const after = await run(['mcp', '--http', '--allow-write', '--root', repo, '--prefix', 'pz', '--json'], {
    ...ws,
    modules: { runMcp },
  });
  assert.equal(after.status, 7, after.stderr);
  assert.equal(after.stdout, '', 'MCP stdout must stay clean');
  assert.equal(after.stderr, '');
  assert.deepEqual(mcpCalls[0], { root: repo, prefix: 'pz', args: ['--http', '--allow-write'] });

  // the same options BEFORE mcp produce the identical runMcp payload
  const before = await run(['--root', repo, '--prefix', 'pz', 'mcp', '--http', '--allow-write'], {
    ...ws,
    modules: { runMcp },
  });
  assert.equal(before.status, 7, before.stderr);
  assert.deepEqual(mcpCalls[1], mcpCalls[0]);

  // inline =value forms and identical duplicates are accepted
  const duplicatesSame = await run(
    ['--root', repo, 'mcp', '--root', repo, '--prefix', 'pz', '--prefix=pz', '--json'],
    { ...ws, modules: { runMcp } },
  );
  assert.equal(duplicatesSame.status, 7, duplicatesSame.stderr);
  assert.deepEqual(mcpCalls[2], { root: repo, prefix: 'pz', args: [] });

  // relative --root after mcp resolves against cwd exactly like before the command
  const relativeBefore = await run(['--root', './repo', '--prefix', 'q', 'mcp'], {
    ...ws,
    cwd: ws.base,
    modules: { runMcp },
  });
  const relativeAfter = await run(['mcp', '--root=./repo', '--prefix=q'], {
    ...ws,
    cwd: ws.base,
    modules: { runMcp },
  });
  assert.equal(relativeBefore.status, 7, relativeBefore.stderr);
  assert.equal(relativeAfter.status, 7, relativeAfter.stderr);
  assert.deepEqual(mcpCalls[3], { root: repo, prefix: 'q', args: [] });
  assert.deepEqual(mcpCalls[4], mcpCalls[3]);

  // --home after mcp is also a CLI global and never forwarded
  const otherHome = path.join(ws.base, 'other-home');
  mkdirSync(otherHome, { recursive: true });
  const withHome = await run(['mcp', '--home', otherHome, '--root', repo], { ...ws, modules: { runMcp } });
  assert.equal(withHome.status, 7, withHome.stderr);
  assert.deepEqual(mcpCalls[5], { root: repo, prefix: 'fa', args: [] });

  // ambiguous duplicates (same option, different values) and misplaced globals are rejected without calling runMcp
  const rejected = [
    ['--root', repo, 'mcp', '--root', 'elsewhere'],
    ['mcp', '--root', repo, '--root=elsewhere'],
    ['--prefix', 'aa', 'mcp', '--prefix', 'bb'],
    ['mcp', '--prefix=aa', '--prefix', 'bb'],
    ['mcp', '--home', ws.home, '--home', ws.base],
    ['--home', ws.home, 'mcp', '--home', ws.base],
    ['--root', repo, 'mcp', '--', '--root', 'elsewhere'],
    ['mcp', '--', '--prefix=elsewhere'],
    ['mcp', '--root'],
    ['mcp', '--prefix='],
    ['--root', repo, '--root', 'elsewhere', 'list'],
  ];
  for (const args of rejected) {
    const callsBefore = mcpCalls.length;
    const bad = await run(args, { ...ws, modules: { runMcp } });
    assert.equal(bad.status, 2, `${args.join(' ')}\n${bad.stdout}\n${bad.stderr}`);
    assert.match(bad.stderr, /USAGE/);
    assert.equal(mcpCalls.length, callsBefore, `${args.join(' ')} must not call runMcp`);
  }

  const noArgs = await run(['--root', repo, 'mcp'], { ...ws, modules: { runMcp: async (payload) => { mcpCalls.push(payload); return undefined; } } });
  assert.equal(noArgs.status, 0);
  assert.deepEqual(mcpCalls[mcpCalls.length - 1], { root: repo, prefix: 'fa', args: [] });

  // mcp still shows CLI help instead of starting the server
  const help = await run(['mcp', '--help'], { ...ws, modules: { runMcp: async () => { throw new Error('must not start'); } } });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /fa mcp/);
  assert.match(help.stdout, /--allow-write/);

  const configCalls = [];
  const mcpConfig = async (client, options) => {
    configCalls.push({ client, options });
    if (client === 'claude') return '{\n  "mcpServers": { "fa": { "command": "fa" } }\n}';
    if (client === 'codex') return { text: 'model = "x"' };
    if (client === 'cursor') return { client: 'cursor', mcpServers: { fa: { command: 'fa' } } };
    const error = new Error(`unknown client ${client}`);
    error.code = 'INVALID_INPUT';
    throw error;
  };
  const claude = await run(['mcp-config', 'claude', '--root', repo], { ...ws, modules: { mcpConfig } });
  assert.equal(claude.status, 0, claude.stderr);
  assert.equal(claude.stdout, '{\n  "mcpServers": { "fa": { "command": "fa" } }\n}\n');
  assert.deepEqual(configCalls[0], { client: 'claude', options: { root: repo, prefix: 'fa' } });

  const codex = await run(['mcp-config', 'codex', '--root', repo], { ...ws, modules: { mcpConfig } });
  assert.equal(codex.stdout, 'model = "x"\n');
  const cursor = await run(['mcp-config', 'cursor', '--root', repo, '--json'], { ...ws, modules: { mcpConfig } });
  assert.deepEqual(JSON.parse(cursor.stdout), { client: 'cursor', mcpServers: { fa: { command: 'fa' } } });
  const unknown = await run(['mcp-config', 'nope'], { ...ws, modules: { mcpConfig } });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown client nope/);
  const missing = await run(['mcp-config'], { ...ws, modules: { mcpConfig } });
  assert.equal(missing.status, 2);
});

test('sync --watch re-runs on repository changes until the abort signal', async () => {
  const ws = workspace('watch');
  ok(cli(['init'], { home: ws.home, tmp: ws.tmp }), 'init');
  const sync = await import(pathToFileURL(SYNC_MODULE).href);
  const dest = sync.defaultDestinationRoot('claude', { home: ws.home, prefix: 'fa' });
  const controller = new AbortController();
  const io = makeIo();
  const env = isolatedEnv(ws.home, ws.tmp);
  const running = runCli(['sync', 'claude', '--apply', '--watch'], { io, cwd: ws.proj, env, signal: controller.signal });
  await waitFor(() => io.out.includes('等待仓库变化'), { label: 'initial watch run' });
  const targetFile = path.join(dest, '开发', 'debug.md');
  assert.equal(existsSync(targetFile), true, 'initial watch run should write the target');
  assert.equal(readFileSync(targetFile, 'utf8').includes('监听补充标记'), false);

  const source = path.join(ws.home, '.fa-prompts', 'prompts', '开发', 'debug.md');
  writeFileSync(source, `${readFileSync(source, 'utf8')}\n监听补充标记\n`, 'utf8');
  await waitFor(() => readFileSync(targetFile, 'utf8').includes('监听补充标记'), { label: 'watch update' });
  await waitFor(() => (io.out.match(/等待仓库变化/g) ?? []).length >= 2, { label: 'second watch run finished' });
  controller.abort();
  const code = await running;
  assert.equal(code, 0, io.err);
  assert.match(io.out, /监听已停止/);
  assert.ok((io.out.match(/── 同步 /g) ?? []).length >= 2);
});

test('sync --watch --json keeps stdout as pure NDJSON and sends banners and hints to stderr', async () => {
  const ws = workspace('watch-json');
  const repo = path.join(ws.base, 'repo');
  mkdirSync(path.join(repo, '写作'), { recursive: true });
  const source = path.join(repo, '写作', 'a.md');
  writeFileSync(source, '---\ntitle: A\ncategory: 写作\nslug: a\ntags: []\ndescription: ""\npinned: false\nvariables: []\n---\n正文\n', 'utf8');

  const calls = { defaults: [], runs: [] };
  const controller = new AbortController();
  const io = makeIo();
  const env = isolatedEnv(ws.home, ws.tmp);
  const running = runCli(['sync', 'claude', '--watch', '--json', '--root', repo], {
    io,
    cwd: ws.proj,
    env,
    signal: controller.signal,
    modules: { sync: makeFakeSync(calls) },
  });
  const lines = () => io.out.split('\n').filter((line) => line.trim() !== '');
  await waitFor(() => lines().length >= 1, { label: 'first NDJSON record' });
  writeFileSync(source, `${readFileSync(source, 'utf8')}追加改动\n`, 'utf8');
  await waitFor(() => calls.runs.length >= 2, { label: 'watch second run' });
  await waitFor(() => lines().length >= 2, { label: 'second NDJSON record' });
  controller.abort();
  assert.equal(await running, 0, io.err);

  // stdout holds only parseable NDJSON records
  assert.equal(io.out.includes('监听模式'), false, 'banner must not reach stdout');
  assert.equal(io.out.includes('监听已停止'), false, 'stop banner must not reach stdout');
  assert.equal(io.out.includes('等待仓库变化'), false, 'waiting hint must not reach stdout');
  const records = lines().map((line, index) => {
    let record;
    try {
      record = JSON.parse(line);
    } catch (error) {
      assert.fail(`stdout line ${index + 1} is not JSON: ${JSON.stringify(line)} (${error.message})`);
    }
    return record;
  });
  assert.ok(records.length >= 2);
  for (const record of records) {
    assert.match(record.at, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(record.dryRun, true);
    assert.equal(record.clean, false);
    assert.equal(record.allManaged, false);
    assert.equal(record.project, false);
    assert.equal(record.prefix, 'fa');
    assert.equal(record.ok, true);
    assert.equal(record.results.length, 1);
    assert.equal(record.results[0].target, 'claude');
  }
  // banners and the waiting hint move to stderr instead of stdout
  assert.match(io.err, /监听模式已启动/);
  assert.match(io.err, /监听已停止/);
  assert.match(io.err, /等待仓库变化/);
});

test('init checks every ancestor: a junction anywhere in the path creates nothing outside', async () => {
  const ws = workspace('init-link');
  const outside = path.join(ws.base, 'outside');
  mkdirSync(outside, { recursive: true });
  const linkDir = path.join(ws.base, 'linked');
  makeJunction(outside, linkDir);
  const target = path.join(linkDir, 'deep', 'repo');
  const res = await run(['init', target], ws);
  assert.equal(res.status, 1, res.stdout);
  assert.match(res.stderr, /UNSAFE_PATH/);
  assert.deepEqual(readdirSync(outside), [], 'nothing may be created through the junction');

  // default root under a --home whose chain contains a junction
  const homeLink = path.join(ws.base, 'home-link');
  makeJunction(outside, homeLink);
  const viaHome = await run(['--home', homeLink, 'init'], ws);
  assert.equal(viaHome.status, 1);
  assert.match(viaHome.stderr, /UNSAFE_PATH/);
  assert.deepEqual(readdirSync(outside), []);

  // home whose parent is a junction, target does not exist yet
  const parentOutside = path.join(ws.base, 'parent-outside');
  mkdirSync(parentOutside, { recursive: true });
  const parentLink = path.join(ws.base, 'parent-link');
  makeJunction(parentOutside, parentLink);
  const viaParent = await run(['--home', path.join(parentLink, 'home'), 'init'], ws);
  assert.equal(viaParent.status, 1);
  assert.match(viaParent.stderr, /UNSAFE_PATH/);
  assert.deepEqual(readdirSync(parentOutside), [], 'no empty directory may be created outside');
});

test('config read/write check every layer: home, home parent, .fa-prompts and config.json links are refused', async () => {
  const ws = workspace('config-link');
  const outside = path.join(ws.base, 'outside');
  const extCfgDir = path.join(outside, '.fa-prompts');
  mkdirSync(extCfgDir, { recursive: true });
  const extRoot = path.join(outside, 'ext-root');
  mkdirSync(extRoot, { recursive: true });
  const extCfgFile = path.join(extCfgDir, 'config.json');
  const externalConfig = JSON.stringify({ root: extRoot, prefix: 'evil' });
  writeFileSync(extCfgFile, externalConfig, 'utf8');

  // 1) home itself is a junction to outside → external config must not be read or used
  const homeLink = path.join(ws.base, 'home-link');
  makeJunction(outside, homeLink);
  const cfg = await run(['--home', homeLink, 'config', '--json'], ws);
  assert.equal(cfg.status, 0, cfg.stderr);
  const parsed = JSON.parse(cfg.stdout);
  assert.ok(parsed.error && /符号链接|目录联接/.test(parsed.error), `expected link error, got ${parsed.error}`);
  assert.notEqual(parsed.prefix, 'evil');
  assert.equal(parsed.rootSource, 'default');
  const list = await run(['--home', homeLink, 'list'], ws);
  assert.equal(list.status, 1);
  assert.match(list.stderr, /UNSAFE_PATH/);
  const doc = await run(['--home', homeLink, 'doctor', '--json'], ws);
  assert.equal(doc.status, 1);
  assert.ok(JSON.parse(doc.stdout).checks.some((check) => check.id === 'config' && check.status === 'error'));

  // 2) write through a home junction must refuse and leave outside untouched
  const setViaHome = await run(['--home', homeLink, 'config', 'set', 'prefix', 'zz'], ws);
  assert.equal(setViaHome.status, 1);
  assert.match(setViaHome.stderr, /UNSAFE_PATH/);
  assert.equal(readFileSync(extCfgFile, 'utf8'), externalConfig);
  assert.deepEqual(readdirSync(outside).sort(), ['.fa-prompts', 'ext-root'].sort());

  // 3) home parent is a junction → config set must refuse and create nothing
  const parentOutside = path.join(ws.base, 'parent-outside');
  mkdirSync(path.join(parentOutside, 'home'), { recursive: true });
  const parentLink = path.join(ws.base, 'parent-link');
  makeJunction(parentOutside, parentLink);
  const setViaParent = await run(['--home', path.join(parentLink, 'home'), 'config', 'set', 'prefix', 'zz'], ws);
  assert.equal(setViaParent.status, 1);
  assert.match(setViaParent.stderr, /UNSAFE_PATH/);
  assert.deepEqual(readdirSync(path.join(parentOutside, 'home')), []);

  // 4) real home but ~/.fa-prompts is a junction to outside
  const realHome = path.join(ws.base, 'real-home');
  mkdirSync(realHome, { recursive: true });
  makeJunction(extCfgDir, path.join(realHome, '.fa-prompts'));
  const readThrough = await run(['--home', realHome, 'config', '--json'], ws);
  assert.equal(readThrough.status, 0, readThrough.stderr);
  const rt = JSON.parse(readThrough.stdout);
  assert.ok(rt.error);
  assert.notEqual(rt.prefix, 'evil');
  assert.equal(rt.rootSource, 'default');
  const writeThrough = await run(['--home', realHome, 'config', 'set', 'prefix', 'ok'], ws);
  assert.equal(writeThrough.status, 1);
  assert.match(writeThrough.stderr, /UNSAFE_PATH/);
  assert.equal(readFileSync(extCfgFile, 'utf8'), externalConfig);

  // 5) config.json itself is a link (junction to an external directory)
  const home2 = path.join(ws.base, 'home2');
  mkdirSync(path.join(home2, '.fa-prompts'), { recursive: true });
  const linkTargetDir = path.join(outside, 'config-link-target');
  mkdirSync(linkTargetDir, { recursive: true });
  makeJunction(linkTargetDir, path.join(home2, '.fa-prompts', 'config.json'));
  const readFileLink = await run(['--home', home2, 'config', '--json'], ws);
  assert.equal(readFileLink.status, 0, readFileLink.stderr);
  const rfl = JSON.parse(readFileLink.stdout);
  assert.ok(rfl.error);
  assert.notEqual(rfl.prefix, 'evil');
  const writeFileLink = await run(['--home', home2, 'config', 'set', 'prefix', 'ok'], ws);
  assert.equal(writeFileLink.status, 1);
  assert.match(writeFileLink.stderr, /UNSAFE_PATH/);
  assert.equal(readFileSync(extCfgFile, 'utf8'), externalConfig);
  assert.deepEqual(readdirSync(linkTargetDir), [], 'linked config target must receive nothing');
});

test('watch and export never follow links: linked category dirs are not watched, linked roots/export dirs are refused', async () => {
  const ws = workspace('watch-link');
  const repo = path.join(ws.home, '.fa-prompts', 'prompts');
  ok(cli(['init'], { home: ws.home, tmp: ws.tmp }), 'init');
  const outside = path.join(ws.base, 'outside');
  mkdirSync(outside, { recursive: true });

  // export --out through a junction directory
  const outLink = path.join(ws.base, 'out-link');
  makeJunction(outside, outLink);
  const exp = await run(['export', '--out', path.join(outLink, 'nested', 'bundle.json')], ws);
  assert.equal(exp.status, 1);
  assert.match(exp.stderr, /UNSAFE_PATH/);
  assert.deepEqual(readdirSync(outside), [], 'export must not create directories through a junction');

  // a linked category dir pointing outside must never be watched
  makeJunction(outside, path.join(repo, '链接类'));
  const externalPrompt = path.join(outside, 'x.md');
  writeFileSync(externalPrompt, '外部文件\n', 'utf8');

  const calls = { defaults: [], runs: [] };
  const controller = new AbortController();
  const io = makeIo();
  const env = isolatedEnv(ws.home, ws.tmp);
  const running = runCli(['sync', 'claude', '--watch'], {
    io,
    cwd: ws.proj,
    env,
    signal: controller.signal,
    modules: { sync: makeFakeSync(calls) },
  });
  await waitFor(() => io.out.includes('等待仓库变化'), { label: 'watch initial run' });
  assert.equal(calls.runs.length, 1);
  writeFileSync(externalPrompt, '外部文件被修改\n', 'utf8');
  await sleep(800);
  assert.equal(calls.runs.length, 1, 'changes behind a linked category dir must not trigger a watch run');
  const realPrompt = path.join(repo, '开发', 'debug.md');
  writeFileSync(realPrompt, `${readFileSync(realPrompt, 'utf8')}\n真实修改\n`, 'utf8');
  await waitFor(() => calls.runs.length >= 2, { label: 'watch real repository change' });
  controller.abort();
  await running;

  // a linked repository root is refused before any watch is armed
  const outsideRepo = path.join(ws.base, 'outside-repo');
  mkdirSync(path.join(outsideRepo, '开发'), { recursive: true });
  writeFileSync(path.join(outsideRepo, '开发', 'x.md'), '外部仓库\n', 'utf8');
  const linkRoot = path.join(ws.base, 'root-link');
  makeJunction(outsideRepo, linkRoot);
  const calls2 = { defaults: [], runs: [] };
  const io2 = makeIo();
  const ac2 = new AbortController();
  const safety = setTimeout(() => ac2.abort(), 1500);
  safety.unref?.();
  const code2 = await runCli(['sync', 'claude', '--watch', '--root', linkRoot], {
    io: io2,
    cwd: ws.proj,
    env,
    signal: ac2.signal,
    modules: { sync: makeFakeSync(calls2) },
  });
  clearTimeout(safety);
  assert.equal(code2, 0);
  assert.equal(calls2.runs.length, 0, 'no sync run may happen for a linked root');
  assert.match(io2.err, /UNSAFE_PATH/);
  assert.match(io2.err, /已拒绝监听/);
});

test('real sync module honours all seven targets, custom prefix and --clean', async () => {
  const sync = await import(pathToFileURL(SYNC_MODULE).href);
  assert.ok(Array.isArray(sync.SYNC_TARGETS), 'packages/core/src/sync.mjs must export SYNC_TARGETS');
  for (const target of SYNC_TARGET_NAMES) {
    assert.ok(sync.SYNC_TARGETS.includes(target), `packages/core/src/sync.mjs must support target ${target}`);
  }
  const ws = workspace('real-sync');
  const repo = path.join(ws.home, '.fa-prompts', 'prompts');
  ok(cli(['init'], { home: ws.home, tmp: ws.tmp }), 'init');

  for (const target of SYNC_TARGET_NAMES) {
    const result = cli(['sync', target, '--apply', '--json'], { home: ws.home, tmp: ws.tmp, cwd: ws.proj });
    assert.equal(result.status, 0, `${target}: ${result.stderr}\n${result.stdout}`);
    const report = JSON.parse(result.stdout);
    assert.equal(report.results.length, 1);
    const [entry] = report.results;
    assert.equal(entry.error, undefined, `${target}: ${entry.error}`);
    const resolved = path.resolve(entry.destinationRoot);
    assert.ok(
      resolved.startsWith(path.resolve(ws.base) + path.sep),
      `${target}: destination ${resolved} must stay inside the isolated workspace`,
    );
    const files = listFiles(entry.destinationRoot).filter((file) => !file.endsWith('.fa-sync.json'));
    assert.ok(files.length > 0, `${target}: expected at least one managed file in ${entry.destinationRoot}`);
  }

  // custom prefix on claude lands under the prefix the sync module names
  const prefixed = sync.defaultDestinationRoot('claude', { home: ws.home, prefix: 'px' });
  const prefixedRun = cli(['--prefix', 'px', 'sync', 'claude', '--apply', '--json'], { home: ws.home, tmp: ws.tmp, cwd: ws.proj });
  assert.equal(prefixedRun.status, 0, prefixedRun.stderr);
  assert.equal(JSON.parse(prefixedRun.stdout).results[0].destinationRoot, prefixed);
  assert.ok(listFiles(prefixed).length > 0, 'prefixed destination should contain managed files');

  // --project keeps every destination inside the project root
  const projectRun = cli(['sync', 'claude', '--project', '--apply', '--json'], { home: ws.home, tmp: ws.tmp, cwd: ws.proj });
  assert.equal(projectRun.status, 0, projectRun.stderr);
  const projectDest = path.resolve(JSON.parse(projectRun.stdout).results[0].destinationRoot);
  assert.ok(projectDest.startsWith(path.resolve(ws.proj) + path.sep), `--project destination should be under ${ws.proj}, got ${projectDest}`);
  assert.ok(listFiles(projectDest).length > 0, 'project destination should contain managed files');

  // --clean removes managed files whose source prompt is gone, and nothing else
  // (re-sync the prefixed destination once so the manifest points at it again)
  const resync = cli(['--prefix', 'px', 'sync', 'claude', '--apply', '--json'], { home: ws.home, tmp: ws.tmp, cwd: ws.proj });
  assert.equal(resync.status, 0, `${resync.stderr}\n${resync.stdout}`);
  const doomed = path.join(repo, '开发', 'debug.md');
  const removedSource = readFileSync(doomed, 'utf8');
  rmSync(doomed);
  const cleanedPreview = cli(['--prefix', 'px', 'sync', 'claude', '--clean', '--json'], { home: ws.home, tmp: ws.tmp, cwd: ws.proj });
  assert.equal(cleanedPreview.status, 0, cleanedPreview.stderr);
  const previewReport = JSON.parse(cleanedPreview.stdout);
  assert.equal(previewReport.dryRun, true);
  assert.ok((previewReport.results[0].counts.remove ?? 0) >= 1, 'dry-run --clean should report removals');
  assert.equal(existsSync(path.join(prefixed, '开发', 'debug.md')), true, 'dry-run must not delete');
  const cleaned = cli(['--prefix', 'px', 'sync', 'claude', '--apply', '--clean', '--json'], { home: ws.home, tmp: ws.tmp, cwd: ws.proj });
  assert.equal(cleaned.status, 0, `${cleaned.stderr}\n${cleaned.stdout}`);
  const cleanReport = JSON.parse(cleaned.stdout);
  assert.ok((cleanReport.results[0].counts.remove ?? 0) >= 1);
  assert.equal(existsSync(path.join(prefixed, '开发', 'debug.md')), false, '--clean should delete the managed file');
  writeFileSync(doomed, removedSource, 'utf8');
});

test('real sync --clean --all-managed previews by default, rolls back every managed file on --apply, keeps hand-written files, and plain --clean stays orphan-only', async () => {
  const sync = await import(pathToFileURL(SYNC_MODULE).href);
  const ws = workspace('real-all-managed');
  const repo = path.join(ws.home, '.fa-prompts', 'prompts');
  ok(cli(['init'], { home: ws.home, tmp: ws.tmp }), 'init');

  const claudeDest = sync.defaultDestinationRoot('claude', { home: ws.home });
  const codexDest = sync.defaultDestinationRoot('codex', { home: ws.home });
  const applyClaude = cli(['sync', 'claude', '--apply', '--json'], { home: ws.home, tmp: ws.tmp, cwd: ws.proj });
  assert.equal(applyClaude.status, 0, `${applyClaude.stderr}\n${applyClaude.stdout}`);
  const applyCodex = cli(['sync', 'codex', '--apply', '--json'], { home: ws.home, tmp: ws.tmp, cwd: ws.proj });
  assert.equal(applyCodex.status, 0, `${applyCodex.stderr}\n${applyCodex.stdout}`);

  const managedClaude = listFiles(claudeDest);
  const managedCodex = listFiles(codexDest);
  assert.ok(managedClaude.length >= 2, `expected managed claude files, got ${managedClaude.length}`);
  assert.ok(managedCodex.length >= 2, `expected managed codex files, got ${managedCodex.length}`);

  // hand-written files inside and outside the managed namespace must never be touched
  const handWritten = path.join(claudeDest, '手写', '自定义.md');
  mkdirSync(path.dirname(handWritten), { recursive: true });
  writeFileSync(handWritten, '---\n# 手写命令\n---\n请保留这段手写内容。\n', 'utf8');
  const outsideCmd = path.join(ws.home, '.claude', 'commands', 'other.md');
  mkdirSync(path.dirname(outsideCmd), { recursive: true });
  writeFileSync(outsideCmd, '其他手写命令\n', 'utf8');

  // default is preview: reports every managed file as remove, deletes nothing
  const preview = cli(['sync', 'claude', '--clean', '--all-managed', '--json'], { home: ws.home, tmp: ws.tmp, cwd: ws.proj });
  assert.equal(preview.status, 0, `${preview.stderr}\n${preview.stdout}`);
  const previewReport = JSON.parse(preview.stdout);
  assert.equal(previewReport.dryRun, true);
  assert.equal(previewReport.allManaged, true);
  assert.equal(previewReport.results[0].counts.remove, managedClaude.length);
  for (const file of managedClaude) assert.equal(existsSync(file), true, `dry-run must keep ${file}`);

  // --apply removes all managed claude files for this target only
  const rolledBack = cli(['sync', 'claude', '--apply', '--clean', '--all-managed', '--json'], { home: ws.home, tmp: ws.tmp, cwd: ws.proj });
  assert.equal(rolledBack.status, 0, `${rolledBack.stderr}\n${rolledBack.stdout}`);
  const rollbackReport = JSON.parse(rolledBack.stdout);
  assert.equal(rollbackReport.dryRun, false);
  assert.equal(rollbackReport.results[0].counts.remove, managedClaude.length);
  for (const file of managedClaude) assert.equal(existsSync(file), false, `--all-managed --apply must remove ${file}`);
  for (const file of managedCodex) assert.equal(existsSync(file), true, `other target must stay: ${file}`);
  assert.equal(existsSync(handWritten), true, 'hand-written file inside the destination must stay');
  assert.equal(readFileSync(handWritten, 'utf8'), '---\n# 手写命令\n---\n请保留这段手写内容。\n');
  assert.equal(existsSync(outsideCmd), true, 'unmanaged command outside the prefix namespace must stay');
  const status = JSON.parse(ok(cli(['status', '--json'], { home: ws.home, tmp: ws.tmp, cwd: ws.proj }), 'status after rollback').stdout);
  const leftFiles = status?.targets?.claude?.files;
  assert.ok(leftFiles === undefined || Object.keys(leftFiles).length === 0, 'manifest should no longer track claude files');

  // plain --clean keeps orphan-only behaviour: only the prompt removed from the repo is cleaned
  const reapply = cli(['sync', 'claude', '--apply', '--json'], { home: ws.home, tmp: ws.tmp, cwd: ws.proj });
  assert.equal(reapply.status, 0, `${reapply.stderr}\n${reapply.stdout}`);
  const orphanSource = path.join(repo, '开发', 'review.md');
  const orphanText = readFileSync(orphanSource, 'utf8');
  rmSync(orphanSource);
  const orphanTarget = path.join(claudeDest, sync.targetRelativePath('claude', { category: '开发', slug: 'review' }));
  assert.equal(existsSync(orphanTarget), true);
  const orphanClean = cli(['sync', 'claude', '--apply', '--clean', '--json'], { home: ws.home, tmp: ws.tmp, cwd: ws.proj });
  assert.equal(orphanClean.status, 0, `${orphanClean.stderr}\n${orphanClean.stdout}`);
  const orphanReport = JSON.parse(orphanClean.stdout);
  assert.equal(orphanReport.allManaged, false);
  assert.equal(orphanReport.results[0].counts.remove, 1, 'plain --clean should only remove the orphaned prompt');
  assert.equal(existsSync(orphanTarget), false);
  const remaining = managedClaude.filter((file) => file !== orphanTarget);
  assert.equal(remaining.length, managedClaude.length - 1);
  for (const file of remaining) assert.equal(existsSync(file), true, `plain --clean must keep ${file}`);
  assert.equal(existsSync(handWritten), true);
  writeFileSync(orphanSource, orphanText, 'utf8');
});

test('real MCP bridge and Studio modules integrate with fa mcp-config and fa ui', async () => {
  assert.equal(existsSync(MCP_BRIDGE), true, `missing ${MCP_BRIDGE}`);
  assert.equal(existsSync(STUDIO_SERVER), true, `missing ${STUDIO_SERVER}`);
  const ws = workspace('real-modules');
  const cfg = cli(['mcp-config', 'claude', '--root', ws.base, '--prefix', 'pz'], { home: ws.home, tmp: ws.tmp, cwd: ws.proj });
  assert.equal(cfg.status, 0, `${cfg.stderr}\n${cfg.stdout}`);
  assert.ok(cfg.stdout.trim().length > 0);

  const child = spawn(process.execPath, [CLI_BIN, 'ui', '--port', '0', '--json', '--root', ws.base, '--prefix', 'pz'], {
    cwd: ws.proj,
    env: isolatedEnv(ws.home, ws.tmp),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr.on('data', (chunk) => { stderr += String(chunk); });
  try {
    await waitFor(() => stdout.includes('"url"'), { timeoutMs: 10000, label: 'ui url output' });
    const url = JSON.parse(stdout).url;
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\//);
    const response = await fetch(url);
    assert.ok(response.status < 500, `studio responded ${response.status}`);
  } finally {
    child.kill();
    await new Promise((resolve) => {
      if (child.exitCode !== null) resolve();
      else child.once('exit', resolve);
    });
  }
  assert.equal(stderr.includes('fatal'), false, stderr);
});

test('real stdio fa mcp uses --root/--prefix written after mcp for reads and --allow-write writes (two repos)', () => {
  const ws = workspace('mcp-dual-repo');
  const repoA = path.join(ws.base, 'repo-a');
  const repoB = path.join(ws.base, 'repo-b');
  ok(cli(['--root', repoA, 'init'], { home: ws.home, tmp: ws.tmp }), 'init A');
  ok(cli(['--root', repoB, 'init'], { home: ws.home, tmp: ws.tmp }), 'init B');
  ok(cli(['--root', repoA, 'new', '测试/onlya', '--title', '仅A专有提示词', '--body', '只存在于A仓。'], { home: ws.home, tmp: ws.tmp }), 'new A');
  ok(cli(['--root', repoB, 'new', '测试/onlyb', '--title', '仅B专有提示词', '--body', '只存在于B仓。'], { home: ws.home, tmp: ws.tmp }), 'new B');

  const request = (id, method, params = {}) => (id === undefined
    ? { jsonrpc: '2.0', method, params }
    : { jsonrpc: '2.0', id, method, params });
  const messages = [
    request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'cli-test', version: '1' } }),
    request(undefined, 'notifications/initialized'),
    request(2, 'tools/list'),
    request(3, 'tools/call', { name: 'fa_search', arguments: { query: 'qq:onlyb' } }),
    request(4, 'tools/call', {
      name: 'fa_create',
      arguments: { title: 'MCP 写入B', category: '写入', slug: 'frommcp', body: '来自 MCP 的独占新建。' },
    }),
  ];
  const input = `${messages.map((message) => JSON.stringify(message)).join('\n')}\n`;

  // env points at repo A, config also defaults to A, but --root/--prefix/--allow-write come AFTER `mcp`
  const envA = isolatedEnv(ws.home, ws.tmp, { FA_PROMPTS_ROOT: repoA });
  const runStdio = (args) => {
    const result = spawnSync(process.execPath, [CLI_BIN, ...args], {
      cwd: ws.proj,
      encoding: 'utf8',
      input,
      timeout: 20000,
      env: envA,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, `${args.join(' ')}\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
    return result.stdout.trim().split('\n').map((line) => JSON.parse(line));
  };

  const responses = runStdio(['mcp', '--root', repoB, '--prefix', 'qq', '--allow-write']);
  const byId = new Map(responses.filter((message) => message.id !== undefined).map((message) => [message.id, message]));
  assert.ok(byId.get(1)?.result?.serverInfo, 'initialize must succeed');
  const toolNames = byId.get(2).result.tools.map((tool) => tool.name);
  assert.ok(toolNames.includes('fa_create'), '--allow-write after mcp must enable fa_create');
  const search = byId.get(3).result.structuredContent;
  assert.equal(search.total, 1, 'search must read repo B (the after-mcp --root), not repo A');
  assert.equal(search.items[0].title, '仅B专有提示词');
  assert.equal(search.items[0].slug, 'onlyb');
  const created = byId.get(4).result.structuredContent;
  assert.equal(created.created, true, JSON.stringify(created));
  assert.equal(created.relativePath, '写入/frommcp.md');

  // the write landed in repo B and never touched repo A
  const writtenInB = path.join(repoB, '写入', 'frommcp.md');
  assert.equal(existsSync(writtenInB), true, 'fa_create must write into repo B');
  assert.match(readFileSync(writtenInB, 'utf8'), /来自 MCP 的独占新建。/);
  assert.equal(existsSync(path.join(repoA, '写入', 'frommcp.md')), false, 'repo A must stay untouched');
  assert.equal(existsSync(path.join(repoA, '测试', 'onlyb.md')), false, 'repo A must not receive repo B prompts');

  // the global options written BEFORE mcp drive the exact same repository and prefix
  const beforeResponses = runStdio(['--root', repoB, '--prefix', 'qq', 'mcp']);
  const beforeById = new Map(beforeResponses.filter((message) => message.id !== undefined).map((message) => [message.id, message]));
  const beforeSearch = beforeById.get(3).result.structuredContent;
  assert.equal(beforeSearch.total, 1);
  assert.equal(beforeSearch.items[0].title, '仅B专有提示词');
  assert.equal(beforeById.get(4).result, undefined, 'fa_create must stay disabled without --allow-write');
  assert.ok(beforeById.get(4).error, 'calling fa_create without --allow-write must return an error');
  assert.equal(beforeById.get(2).result.tools.map((tool) => tool.name).includes('fa_create'), false);

  // conflicting --root before/after mcp is rejected outright instead of picking one silently
  const conflict = spawnSync(process.execPath, [CLI_BIN, '--root', repoA, 'mcp', '--root', repoB], {
    cwd: ws.proj,
    encoding: 'utf8',
    input,
    timeout: 20000,
    env: envA,
  });
  assert.equal(conflict.status, 2, conflict.stderr);
  assert.match(conflict.stderr, /--root/);
  assert.equal(conflict.stdout, '');
});
