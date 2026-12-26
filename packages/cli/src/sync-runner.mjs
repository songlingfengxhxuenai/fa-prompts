import { readdirSync, readFileSync, watch } from 'node:fs';
import path from 'node:path';
import { openRepo } from '../../core/src/index.mjs';
import { failureError } from './contracts.mjs';
import { findUnsafeChainComponent, lstatOrNull } from './paths.mjs';

/** Canonical targets exposed by the CLI. `all` expands to this list. */
export const SYNC_TARGET_NAMES = Object.freeze([
  'claude',
  'codex',
  'cursor',
  'gemini',
  'opencode',
  'skill',
  'openwebui',
]);

export const SYNC_STATUS_FILENAME = '.fa-sync.json';

export function parseSyncTargets(positionals, inputError) {
  if (positionals.length === 0) return [...SYNC_TARGET_NAMES];
  const wanted = [];
  for (const positional of positionals) {
    for (const raw of String(positional).split(',')) {
      const name = raw.trim();
      if (name === '') continue;
      if (name === 'all') {
        for (const target of SYNC_TARGET_NAMES) if (!wanted.includes(target)) wanted.push(target);
      } else if (SYNC_TARGET_NAMES.includes(name)) {
        if (!wanted.includes(name)) wanted.push(name);
      } else {
        throw inputError(`未知同步目标 "${name}"（可选 ${SYNC_TARGET_NAMES.join('、')} 或 all）`);
      }
    }
  }
  if (wanted.length === 0) return [...SYNC_TARGET_NAMES];
  return wanted;
}

export async function loadSyncModule(ctx) {
  if (ctx.modules && ctx.modules.sync) return ctx.modules.sync;
  try {
    return await import('../../core/src/sync.mjs');
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') {
      throw failureError('MODULE_UNAVAILABLE', `同步模块不存在: packages/core/src/sync.mjs（${error.message}）`);
    }
    throw error;
  }
}

export function resolveDestinationRoot(sync, target, { home, projectRoot, prefix }) {
  if (typeof sync?.defaultDestinationRoot !== 'function') {
    throw failureError('MODULE_UNAVAILABLE', '同步模块缺少 defaultDestinationRoot 导出');
  }
  return sync.defaultDestinationRoot(target, { home, projectRoot, prefix });
}

/**
 * Plan + optionally apply one target. Passes both the computed destinationRoot
 * and the inputs (prefix, clean, projectRoot, home) so the sync module can use
 * whichever its signature expects.
 */
export async function runSyncTarget(ctx, sync, target, options) {
  if (typeof sync?.runSync !== 'function') {
    throw failureError('MODULE_UNAVAILABLE', '同步模块缺少 runSync 导出');
  }
  let projectRoot = options.project === true ? ctx.cwd : undefined;
  let destinationRoot;
  try {
    destinationRoot = resolveDestinationRoot(sync, target, {
      home: ctx.home,
      projectRoot,
      prefix: ctx.prefix,
    });
  } catch (error) {
    // Some targets are project-scoped only; if the sync module cannot derive a
    // destination without a project root, fall back to the current directory.
    if (projectRoot !== undefined) throw error;
    projectRoot = ctx.cwd;
    destinationRoot = resolveDestinationRoot(sync, target, {
      home: ctx.home,
      projectRoot,
      prefix: ctx.prefix,
    });
  }
  const request = {
    target,
    repositoryRoot: ctx.root,
    destinationRoot,
    prefix: ctx.prefix,
    clean: options.clean === true,
    dryRun: options.dryRun === true,
    home: ctx.home,
    ...(options.allManaged === true ? { allManaged: true } : {}),
    ...(projectRoot !== undefined ? { projectRoot, project: true } : {}),
  };
  const result = await sync.runSync(request);
  return normalizeSyncResult(target, result, {
    dryRun: options.dryRun === true,
    destinationRoot,
  });
}

export function normalizeSyncResult(target, result, fallback = {}) {
  const entries = Array.isArray(result?.entries) ? result.entries : [];
  const counts = {};
  for (const entry of entries) {
    const action = typeof entry?.action === 'string' && entry.action !== '' ? entry.action : 'unknown';
    counts[action] = (counts[action] ?? 0) + 1;
  }
  if (entries.length === 0 && result && typeof result.counts === 'object' && result.counts !== null) {
    for (const [key, value] of Object.entries(result.counts)) {
      if (typeof value === 'number') counts[key] = value;
    }
  }
  for (const key of ['create', 'update', 'unchanged', 'remove', 'conflict']) {
    if (counts[key] === undefined) counts[key] = 0;
  }
  const out = {
    target: typeof result?.target === 'string' && result.target !== '' ? result.target : target,
    destinationRoot: typeof result?.destinationRoot === 'string' && result.destinationRoot !== ''
      ? result.destinationRoot
      : fallback.destinationRoot ?? '',
    dryRun: typeof result?.dryRun === 'boolean' ? result.dryRun : fallback.dryRun === true,
    applied: result?.applied === true,
    blocked: result?.blocked === true,
    entries,
    counts,
  };
  if (result?.error !== undefined) out.error = String(result.error);
  return out;
}

export function syncResultFailed(result) {
  return result.blocked === true
    || result.error !== undefined
    || (result.counts?.conflict ?? 0) > 0;
}

export function syncCountsLine(counts) {
  const order = ['create', 'update', 'unchanged', 'remove', 'conflict'];
  const labels = {
    create: '新建',
    update: '更新',
    unchanged: '未变',
    remove: '移除',
    conflict: '冲突/保留',
  };
  const keys = [...order, ...Object.keys(counts).filter((key) => !order.includes(key)).sort()];
  return keys
    .filter((key) => typeof counts[key] === 'number')
    .map((key) => `${labels[key] ?? key} ${counts[key]}`)
    .join('，');
}

export function formatSyncEntry(entry) {
  const ref = entry?.ref && typeof entry.ref === 'object'
    ? `${entry.ref.category ?? '?'}/${entry.ref.slug ?? '?'}`
    : '(未知)';
  const action = entry?.action ?? 'unknown';
  const source = entry?.sourcePath ? String(entry.sourcePath) : '(无来源)';
  const destination = entry?.destinationPath ? String(entry.destinationPath) : '(无目标)';
  return `  [${action}] ${ref}: ${source} -> ${destination}${entry?.reason ? `（${entry.reason}）` : ''}`;
}

/**
 * Read <repo>/.fa-sync.json without following links. Uses the sync module's
 * reader when present and falls back to a local, equally strict reader.
 */
export async function readStatusCompat(ctx, sync) {
  const root = ctx.root;
  const statusFile = path.join(root, SYNC_STATUS_FILENAME);
  // Reject links anywhere in the chain (repo root, its ancestors, or the
  // manifest file itself) before reading anything.
  const issue = findUnsafeChainComponent(statusFile);
  if (issue !== null) {
    const reason = issue.reason === 'link' ? '路径中存在符号链接或目录联接' : '路径类型不符';
    throw failureError('UNSAFE_PATH', `${SYNC_STATUS_FILENAME} ${reason}: ${issue.component}`);
  }
  const stat = lstatOrNull(statusFile);
  if (stat === null) return null;
  if (stat.isSymbolicLink()) throw failureError('CONFLICT', `${SYNC_STATUS_FILENAME} 是链接，拒绝读取/跟随`);
  if (!stat.isFile()) throw failureError('CONFLICT', `${SYNC_STATUS_FILENAME} 不是普通文件`);
  if (sync && typeof sync.readSyncStatus === 'function') {
    return sync.readSyncStatus(root);
  }
  const raw = readFileSync(statusFile, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw failureError('INVALID_INPUT', `${SYNC_STATUS_FILENAME} 不是合法 JSON: ${error.message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw failureError('INVALID_INPUT', `${SYNC_STATUS_FILENAME} 结构无效`);
  }
  return parsed;
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/**
 * Run `runOnce` now, then again whenever the repository changes, until the
 * abort signal fires or SIGINT/SIGTERM arrives. Detection combines a cheap
 * fs.watch trigger (fast) with polling the repository revision (reliable for
 * new/removed category directories and editors that swap files).
 */
export async function runWatchLoop(ctx, runOnce, options = {}) {
  const debounceMs = options.debounceMs ?? 150;
  const pollMs = options.pollMs ?? 250;
  const signal = ctx.signal;
  let stopped = false;
  let running = false;
  let pending = false;
  let debounceTimer = null;
  let pollTimer = null;
  let requestStop = () => {};
  const watchers = [];

  // Never arm watchers (or read through) a path chain containing links.
  const initialIssue = findUnsafeChainComponent(ctx.root, { finalKind: 'dir' });
  if (initialIssue !== null) {
    const reason = initialIssue.reason === 'link' ? '是符号链接或目录联接' : '不是目录';
    ctx.io.writeStderr(`fa: UNSAFE_PATH 提示词仓路径中存在不安全的组件（${reason}）: ${initialIssue.component}；已拒绝监听\n`);
    return;
  }
  if (lstatOrNull(ctx.root) === null) {
    ctx.io.writeStderr(`fa: NOT_FOUND 提示词仓不存在: ${ctx.root}；无法监听\n`);
    return;
  }

  await runOnce();

  let lastRevision = null;
  const readRevision = async () => {
    try {
      const status = await openRepo(ctx.root).status();
      return status.revision;
    } catch (error) {
      return `error:${error?.code ?? ''}:${error?.message ?? ''}`;
    }
  };
  lastRevision = await readRevision();

  const check = async () => {
    if (stopped) return;
    if (running) {
      pending = true;
      return;
    }
    running = true;
    try {
      const liveIssue = findUnsafeChainComponent(ctx.root, { finalKind: 'dir' });
      if (liveIssue !== null) {
        const reason = liveIssue.reason === 'link' ? '是符号链接或目录联接' : '不是目录';
        ctx.io.writeStderr(`fa: UNSAFE_PATH 提示词仓路径变为不安全（${reason}）: ${liveIssue.component}；已停止监听\n`);
        requestStop();
        return;
      }
      const revision = await readRevision();
      if (revision !== lastRevision) {
        lastRevision = revision;
        await runOnce();
        // A run may have written .fa-sync.json inside the repo; refresh the
        // baseline so a manifest write alone never triggers a second run.
        lastRevision = await readRevision();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      ctx.io.writeStderr(`fa: 监听同步失败: ${message}\n`);
    } finally {
      running = false;
      if (pending && !stopped) {
        pending = false;
        void check();
      }
    }
  };

  const trigger = () => {
    if (stopped) return;
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void check();
    }, debounceMs);
  };

  const safeWatch = (dir) => {
    try {
      const watcher = watch(dir, { persistent: false }, () => trigger());
      watcher.on('error', () => {});
      watchers.push(watcher);
    } catch {
      // polling still covers this directory
    }
  };
  safeWatch(ctx.root);
  try {
    for (const entry of readdirSync(ctx.root, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      try {
        const categoryPath = path.join(ctx.root, entry.name);
        // Junctions/symlinks report as links under lstat and are never watched.
        const stat = lstatOrNull(categoryPath);
        if (stat !== null && stat.isDirectory() && !stat.isSymbolicLink()) safeWatch(categoryPath);
      } catch {
        // ignore transient entries
      }
    }
  } catch {
    // polling still covers the repository
  }
  pollTimer = setInterval(() => {
    void check();
  }, pollMs);

  await new Promise((resolve) => {
    let finished = false;
    const onSignal = () => finish();
    const finish = () => {
      if (finished) return;
      finished = true;
      stopped = true;
      if (signal) signal.removeEventListener('abort', onSignal);
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
      resolve();
    };
    requestStop = finish;
    if (signal?.aborted) {
      finish();
      return;
    }
    if (signal) signal.addEventListener('abort', onSignal, { once: true });
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
  });

  stopped = true;
  if (debounceTimer !== null) clearTimeout(debounceTimer);
  if (pollTimer !== null) clearInterval(pollTimer);
  for (const watcher of watchers) {
    try {
      watcher.close();
    } catch {
      // ignore close failure
    }
  }
  while (running) await sleep(20);
}
