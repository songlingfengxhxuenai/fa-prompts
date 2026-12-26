import { lstatSync } from 'node:fs';
import path from 'node:path';
import { EXIT_CODES } from './cli.mjs';
import {
  CINDY_CONFIG_NOTE,
  MCP_CONFIG_CLIENTS,
  MCP_HTTP_URL,
  MCP_SERVER_KEY,
  mcpConfig,
  normalizePrefix,
} from './configs.mjs';
import { CliError } from './errors.mjs';
import { serveStdio } from './stdio.mjs';

export { CINDY_CONFIG_NOTE, MCP_CONFIG_CLIENTS, MCP_HTTP_URL, MCP_SERVER_KEY, mcpConfig };

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Read run flags from raw argv (`['--root', dir, '--http', '--allow-write']`)
 * or a plain object (`{ http: true, allowWrite: true }`).
 *
 * @param {unknown} args
 */
function readRunFlags(args) {
  const flags = { http: false, allowWrite: false, prefix: undefined, root: undefined };
  if (Array.isArray(args)) {
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index];
      if (typeof arg !== 'string') continue;
      if (arg === '--http') {
        flags.http = true;
      } else if (arg === '--allow-write') {
        flags.allowWrite = true;
      } else if (arg === '--prefix') {
        flags.prefix = args[index + 1];
        index += 1;
      } else if (arg.startsWith('--prefix=')) {
        flags.prefix = arg.slice('--prefix='.length);
      } else if (arg === '--root') {
        flags.root = args[index + 1];
        index += 1;
      } else if (arg.startsWith('--root=')) {
        flags.root = arg.slice('--root='.length);
      }
    }
    return flags;
  }
  if (isRecord(args)) {
    flags.http = args.http === true || args['--http'] === true;
    flags.allowWrite = args.allowWrite === true || args['--allow-write'] === true;
    if (typeof args.prefix === 'string') flags.prefix = args.prefix;
    if (typeof args.root === 'string') flags.root = args.root;
  }
  return flags;
}

/**
 * Validate the repository root directory without touching or normalising away
 * symlinks: the root itself must exist and be a real directory.
 *
 * @param {unknown} root
 * @returns {string} absolute path
 */
export function resolveRepoRoot(root) {
  if (typeof root !== 'string' || root.trim() === '') {
    throw new CliError('缺少提示词仓根目录 --root <目录>', EXIT_CODES.USAGE);
  }
  const resolved = path.resolve(root);
  let stats;
  try {
    stats = lstatSync(resolved);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new CliError(`无法访问提示词仓根目录 ${resolved}：${message}`, EXIT_CODES.ERROR);
  }
  if (stats.isSymbolicLink()) {
    throw new CliError(`提示词仓根目录不能是符号链接或目录联接：${resolved}`, EXIT_CODES.ERROR);
  }
  if (!stats.isDirectory()) {
    throw new CliError(`提示词仓根路径不是目录：${resolved}`, EXIT_CODES.ERROR);
  }
  return resolved;
}

/**
 * Run the FA prompts MCP server.
 *
 * Default is the newline-delimited JSON-RPC stdio server, read-only tools
 * unless `args` contains `--allow-write` (which only enables exclusive create).
 * When `args` contains `--http`, the stateless read-only Streamable HTTP
 * server from `./http.mjs` is started via `await serveHttp({ root, prefix })`;
 * `--http` never allows writes.
 *
 * Resolves when the transport finishes (stdio: stdin closed; http: listening
 * server keeps the process alive) with a process exit code.
 *
 * @param {{ root?: string, prefix?: string, args?: string[] | Record<string, unknown> }} [options]
 * @returns {Promise<number>}
 */
export async function runMcp(options = {}) {
  const settings = isRecord(options) ? options : {};
  const flags = readRunFlags(settings.args);
  const resolvedRoot = resolveRepoRoot(
    typeof settings.root === 'string' && settings.root.trim() !== '' ? settings.root : flags.root,
  );
  const prefix = normalizePrefix(settings.prefix !== undefined ? settings.prefix : flags.prefix);

  if (flags.http) {
    if (flags.allowWrite) {
      throw new CliError('--http 仅支持只读模式：不能与 --allow-write 同时使用', EXIT_CODES.USAGE);
    }
    const { serveHttp } = await import('./http.mjs');
    if (typeof serveHttp !== 'function') {
      throw new CliError('packages/mcp/src/http.mjs 未导出 serveHttp', EXIT_CODES.ERROR);
    }
    await serveHttp({ root: resolvedRoot, prefix });
    return EXIT_CODES.OK;
  }

  await serveStdio({ root: resolvedRoot, prefix, allowWrite: flags.allowWrite });
  return EXIT_CODES.OK;
}
