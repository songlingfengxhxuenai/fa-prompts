/**
 * Read-only sync status for the studio workbench — all seven core sync
 * targets (claude, codex, cursor, gemini, opencode, skill, openwebui).
 *
 * Sources of truth, in order:
 *   1. <repo>/.fa-sync.json, read through core's link-refusing readSyncStatus
 *   2. destination directories under the *given* home (never the real HOME
 *      unless the caller passed it) — only counted, never created or written
 *   3. project layout for the MCP stdio entry (existence check only)
 *
 * Studio never writes to any client directory and never runs sync.
 */
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import {
  SYNC_STATUS_FILENAME,
  SYNC_TARGETS,
  defaultDestinationRoot,
  readSyncStatus,
  targetInvocation,
} from '../../core/src/sync.mjs';

const MAX_MANIFEST_FILES = 80;

/**
 * Display copy and unrecorded-file detection rules per target.
 *   depth: how many directory levels below the destination root hold files
 *   file(name, prefix) / dir(name, prefix): what counts as a managed-looking entry
 */
const TARGET_META = {
  claude: {
    name: 'Claude Code',
    hint: (prefix) => `/${prefix}:分类:短名`,
    depth: 1,
    file: (name) => /\.md$/i.test(name),
  },
  codex: {
    name: 'Codex CLI',
    hint: (prefix) => `${prefix}-分类-短名.md`,
    depth: 0,
    file: (name, prefix) => name.startsWith(`${prefix}-`) && /\.md$/i.test(name),
  },
  cursor: {
    name: 'Cursor',
    hint: (prefix) => `/${prefix}-分类-短名`,
    depth: 0,
    file: (name, prefix) => name.startsWith(`${prefix}-`) && /\.md$/i.test(name),
  },
  gemini: {
    name: 'Gemini CLI',
    hint: (prefix) => `/${prefix}:分类:短名 · 拼音`,
    depth: 1,
    file: (name) => /\.toml$/i.test(name),
  },
  opencode: {
    name: 'OpenCode',
    hint: (prefix) => `/${prefix}/分类/短名`,
    depth: 1,
    file: (name) => /\.md$/i.test(name),
  },
  skill: {
    // Skill names are ascii-lowercased by core (asciiSegment(prefix)), so a
    // mixed-case prefix appears lowercased in the skill folder / invocation.
    name: 'Agent Skill',
    hint: (prefix) => `${prefix.toLowerCase()}-分类-短名 · 仅 skill 标签`,
    depth: 0,
    dir: (name, prefix) => name.toLowerCase().startsWith(`${prefix.toLowerCase()}-`),
  },
  openwebui: {
    name: 'Open WebUI',
    hint: (prefix) => `${prefix}-分类-短名.json`,
    depth: 0,
    file: (name, prefix) => name.startsWith(`${prefix}-`) && /\.json$/i.test(name),
  },
};

async function inspectDir(directory, depth, meta, prefix) {
  let stat;
  try {
    stat = await lstat(directory);
  } catch {
    return { exists: false, count: 0, blocked: false };
  }
  if (stat.isSymbolicLink()) return { exists: false, count: 0, blocked: true };
  if (!stat.isDirectory()) return { exists: false, count: 0, blocked: false };
  let entries = [];
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return { exists: true, count: 0, blocked: false };
  }
  let count = 0;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isFile()) {
      if (typeof meta.file === 'function' && meta.file(entry.name, prefix)) count += 1;
    } else if (entry.isDirectory()) {
      if (typeof meta.dir === 'function' && meta.dir(entry.name, prefix)) count += 1;
      else if (depth > 0) {
        const nested = await inspectDir(path.join(directory, entry.name), depth - 1, meta, prefix);
        count += nested.count;
      }
    }
  }
  return { exists: true, count, blocked: false };
}

function manifestFilesOf(targetState) {
  const files = targetState && typeof targetState.files === 'object' && targetState.files !== null
    ? targetState.files
    : null;
  if (files === null) return null;
  const list = Object.entries(files).map(([relPath, info]) => {
    const ref = info && typeof info.ref === 'object' && info.ref !== null
      ? { category: String(info.ref.category ?? ''), slug: String(info.ref.slug ?? '') }
      : null;
    return {
      path: String(relPath),
      ref: ref !== null && ref.category !== '' && ref.slug !== '' ? ref : null,
      syncedAt: info && typeof info.syncedAt === 'string' ? info.syncedAt : null,
    };
  });
  return { total: list.length, files: list.slice(0, MAX_MANIFEST_FILES) };
}

function sanitizeLastRun(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const counts = raw.counts && typeof raw.counts === 'object' ? raw.counts : {};
  const out = {
    target: typeof raw.target === 'string' ? raw.target : null,
    mode: typeof raw.mode === 'string' ? raw.mode : null,
    dryRun: raw.dryRun === true,
    status: typeof raw.status === 'string' ? raw.status : null,
    applied: raw.applied === true,
    blocked: raw.blocked === true,
    startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : null,
    finishedAt: typeof raw.finishedAt === 'string' ? raw.finishedAt : null,
    counts: {
      create: Number(counts.create) || 0,
      update: Number(counts.update) || 0,
      unchanged: Number(counts.unchanged) || 0,
      remove: Number(counts.remove) || 0,
      conflict: Number(counts.conflict) || 0,
    },
  };
  if (typeof raw.error === 'string' && raw.error !== '') out.error = raw.error;
  return out;
}

function safeInvocation(target, ref, prefix) {
  try {
    return targetInvocation(target, ref, { prefix });
  } catch {
    return `${ref.category}/${ref.slug}`;
  }
}

function fallbackDestinationRoot(target, home, prefix) {
  if (home === null) return null;
  try {
    return defaultDestinationRoot(target, { home, prefix });
  } catch {
    return null;
  }
}

async function describeTarget({ id, targetState, fallbackDir, manifestError, prefix }) {
  const meta = TARGET_META[id];
  const base = {
    id,
    name: meta.name,
    hint: meta.hint(prefix),
  };
  if (manifestError !== null) {
    return { ...base, state: 'error', count: 0, destinationRoot: fallbackDir, updatedAt: null, files: [], blocked: false };
  }
  const manifestFiles = manifestFilesOf(targetState);
  if (manifestFiles !== null) {
    const manifestPrefix = typeof targetState.prefix === 'string' && targetState.prefix !== '' ? targetState.prefix : prefix;
    const files = manifestFiles.files.map((file) => ({
      ...file,
      display: file.ref === null ? file.path : safeInvocation(id, file.ref, manifestPrefix),
    }));
    return {
      ...base,
      state: 'synced',
      count: manifestFiles.total,
      destinationRoot: typeof targetState.destinationRoot === 'string' ? targetState.destinationRoot : fallbackDir,
      updatedAt: typeof targetState.updatedAt === 'string' ? targetState.updatedAt : null,
      files,
      blocked: false,
    };
  }
  if (fallbackDir === null) {
    return { ...base, state: 'idle', count: 0, destinationRoot: null, updatedAt: null, files: [], blocked: false };
  }
  const detected = await inspectDir(fallbackDir, meta.depth, meta, prefix);
  if (detected.blocked) {
    return { ...base, state: 'blocked', count: 0, destinationRoot: fallbackDir, updatedAt: null, files: [], blocked: true };
  }
  return {
    ...base,
    state: detected.count > 0 ? 'detected' : 'idle',
    count: detected.count,
    destinationRoot: fallbackDir,
    updatedAt: null,
    files: [],
    blocked: false,
  };
}

async function inspectMcp(root) {
  const entry = path.join(root, 'packages', 'mcp', 'src', 'bin.mjs');
  let available = false;
  try {
    const stat = await lstat(entry);
    available = stat.isFile() && !stat.isSymbolicLink();
  } catch {
    available = false;
  }
  let version = null;
  if (available) {
    try {
      const pkg = JSON.parse(await readFile(path.join(root, 'packages', 'mcp', 'package.json'), 'utf8'));
      if (typeof pkg?.version === 'string') version = pkg.version;
    } catch {
      version = null;
    }
  }
  return { available, version };
}

/**
 * Screenshot-safe directory label: the home prefix collapses to `~`, and a
 * directory outside home keeps only its last two segments. The full path is
 * still returned separately as `destinationRoot` for tooltips.
 */
export function displayDir(dir, home = null) {
  if (typeof dir !== 'string' || dir === '') return null;
  const norm = path.resolve(dir);
  if (typeof home === 'string' && home !== '') {
    const rel = path.relative(path.resolve(home), norm);
    if (rel === '') return '~';
    if (!rel.startsWith('..') && !path.isAbsolute(rel)) return `~/${rel.split(path.sep).join('/')}`;
  }
  const parts = norm.split(/[\\/]+/).filter(Boolean);
  if (parts.length <= 2) return parts.join('/');
  return `…/${parts.slice(-2).join('/')}`;
}

/** Check the caller's project root first, then the studio's own install root. */
async function inspectMcpRoots(...roots) {
  for (const root of roots) {
    if (typeof root !== 'string' || root === '') continue;
    const result = await inspectMcp(root);
    if (result.available) return result;
  }
  return { available: false, version: null };
}

export async function computeSyncStatus({ repoRoot, prefix = 'fa', home = null, projectRoot, fallbackProjectRoot = null }) {
  let manifest = null;
  let manifestError = null;
  try {
    manifest = await readSyncStatus(repoRoot);
  } catch (error) {
    manifestError = error instanceof Error ? error.message : String(error);
  }
  const rawTargets =
    manifest && typeof manifest.targets === 'object' && manifest.targets !== null ? manifest.targets : {};
  const baseHome = typeof home === 'string' && home.trim() !== '' ? path.resolve(home) : null;

  const targets = [];
  for (const id of SYNC_TARGETS) {
    const described = await describeTarget({
      id,
      targetState: rawTargets[id],
      fallbackDir: fallbackDestinationRoot(id, baseHome, prefix),
      manifestError,
      prefix,
    });
    targets.push({ ...described, destinationLabel: displayDir(described.destinationRoot, baseHome) });
  }

  // MCP Prompts is a read-only stdio entry, not a sync target; reported
  // separately so the target list stays exactly the seven sync targets.
  const mcpInfo = await inspectMcpRoots(projectRoot, fallbackProjectRoot);

  return {
    prefix,
    manifestFile: SYNC_STATUS_FILENAME,
    updatedAt: manifest && typeof manifest.updatedAt === 'string' ? manifest.updatedAt : null,
    lastRun: sanitizeLastRun(manifest?.lastRun),
    manifestError,
    targets,
    mcp: {
      available: mcpInfo.available,
      version: mcpInfo.version,
      hint: `命名空间 ${prefix}`,
      note: 'stdio · 只读 prompts/list、prompts/get',
    },
  };
}
