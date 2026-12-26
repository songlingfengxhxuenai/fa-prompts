import { MCP_CONFIG_CLIENTS, normalizeClient, normalizePrefix } from './configs.mjs';
import { DEFAULT_PREFIX } from './protocol.mjs';

export const EXIT_CODES = Object.freeze({
  OK: 0,
  ERROR: 1,
  USAGE: 2,
});

export function usageText() {
  return [
    'fa-prompts MCP server（stdio；可选只读 HTTP）',
    '',
    '用法:',
    '  node packages/mcp/src/bin.mjs --root <提示词仓目录> [选项]',
    '  node packages/mcp/src/bin.mjs mcp-config <客户端> [--root <提示词仓目录>] [--prefix <前缀>]',
    '  node packages/mcp/src/bin.mjs mcp-config --list',
    '',
    '服务选项:',
    '  --root <dir>      提示词仓根目录（必填；相对路径按当前工作目录解析）',
    `  --prefix <name>   命令前缀，默认 ${DEFAULT_PREFIX}；用于检索时剥离 ${DEFAULT_PREFIX}:关键词 前缀，并传给 HTTP 模式`,
    '  --allow-write     仅 stdio：额外开放 fa_create，只能独占新建，不能修改或删除已有文件（默认只读）',
    '  --http            启动只读 Streamable HTTP 服务（http://127.0.0.1:37371/mcp），不可与 --allow-write 同用',
    '  -h, --help        显示本帮助',
    '  -v, --version     显示版本号',
    '',
    '客户端配置:',
    '  mcp-config <client>  打印可直接粘贴/填写的配置字符串（stdio 七端用同一条 node 启动命令）',
    `  mcp-config --list    列出客户端标识：${MCP_CONFIG_CLIENTS.join(', ')}`,
    '  说明: cindy 的 MCP 表单只支持名称、URL 与 HTTP/SSE 传输，不能导入 stdio 配置；',
    '        请先启动 HTTP 只读服务（fa mcp --http --root <提示词仓目录>），再按表单逐项填写。',
    '',
    '协议: MCP stdio（换行分隔的 JSON-RPC 2.0）；stdout 只输出协议消息，日志与错误写 stderr。',
    '能力: prompts（prompts/list 分页、prompts/get 取值渲染）+ tools（默认只读 fa_search / fa_get / fa_render；',
    '      --allow-write 时额外提供只新建的 fa_create）。',
  ].join('\n');
}

function readOptionValue(args, index, flag) {
  const value = args[index + 1];
  if (value === undefined || (typeof value === 'string' && value.startsWith('--'))) {
    return { error: `${flag} 需要一个参数值` };
  }
  return { value, next: index + 1 };
}

function parseConfigArgs(args) {
  let list = false;
  let client;
  let root;
  let rootSeen = false;
  let prefixRaw;
  let prefixSeen = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--list') {
      list = true;
      continue;
    }
    if (arg === '--root') {
      const read = readOptionValue(args, index, '--root');
      if (read.error !== undefined) return { error: read.error };
      if (rootSeen) return { error: '--root 只能指定一次' };
      root = read.value;
      rootSeen = true;
      index = read.next;
      continue;
    }
    if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      if (value.length === 0) return { error: '--root 需要一个目录参数' };
      if (rootSeen) return { error: '--root 只能指定一次' };
      root = value;
      rootSeen = true;
      continue;
    }
    if (arg === '--prefix') {
      const read = readOptionValue(args, index, '--prefix');
      if (read.error !== undefined) return { error: read.error };
      if (prefixSeen) return { error: '--prefix 只能指定一次' };
      prefixRaw = read.value;
      prefixSeen = true;
      index = read.next;
      continue;
    }
    if (arg.startsWith('--prefix=')) {
      const value = arg.slice('--prefix='.length);
      if (prefixSeen) return { error: '--prefix 只能指定一次' };
      prefixRaw = value;
      prefixSeen = true;
      continue;
    }
    if (arg.startsWith('-')) {
      return { error: `mcp-config 不接受选项：${arg}` };
    }
    if (client !== undefined) {
      return { error: `mcp-config 一次只接受一个客户端，多余的参数：${arg}` };
    }
    client = arg;
  }

  if (list) {
    if (client !== undefined) return { error: 'mcp-config --list 不接受客户端名称' };
    return { command: 'config-list' };
  }
  if (client === undefined) {
    return { error: `缺少客户端名称；可选：${MCP_CONFIG_CLIENTS.join(', ')}` };
  }
  let canonical;
  let prefix;
  try {
    canonical = normalizeClient(client);
    prefix = normalizePrefix(prefixRaw);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  if (canonical !== 'cindy' && (typeof root !== 'string' || root.length === 0)) {
    return { error: `mcp-config ${canonical} 需要 --root <提示词仓目录>` };
  }
  return { command: 'config', client: canonical, root, prefix };
}

/**
 * Parse CLI arguments for the stdio/HTTP MCP server and `mcp-config` helper.
 *
 * @param {string[]} argv
 * @returns {{
 *   help?: boolean,
 *   version?: boolean,
 *   error?: string,
 *   command?: 'serve' | 'config' | 'config-list',
 *   root?: string,
 *   prefix?: string,
 *   allowWrite?: boolean,
 *   http?: boolean,
 *   client?: string,
 * }}
 */
export function parseCliArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  if (args.includes('--help') || args.includes('-h')) {
    return { help: true };
  }
  if (args.includes('--version') || args.includes('-v')) {
    return { version: true };
  }
  if (args[0] === 'mcp-config' || args[0] === 'config') {
    return parseConfigArgs(args.slice(1));
  }

  let root;
  let rootSeen = false;
  let prefixRaw;
  let prefixSeen = false;
  let allowWrite = false;
  let http = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--root') {
      const read = readOptionValue(args, index, '--root');
      if (read.error !== undefined) return { error: '--root 需要一个目录参数' };
      if (rootSeen) return { error: '--root 只能指定一次' };
      root = read.value;
      rootSeen = true;
      index = read.next;
      continue;
    }
    if (arg.startsWith('--root=')) {
      const value = arg.slice('--root='.length);
      if (value.length === 0) return { error: '--root 需要一个目录参数' };
      if (rootSeen) return { error: '--root 只能指定一次' };
      root = value;
      rootSeen = true;
      continue;
    }
    if (arg === '--prefix') {
      const read = readOptionValue(args, index, '--prefix');
      if (read.error !== undefined) return { error: read.error };
      if (prefixSeen) return { error: '--prefix 只能指定一次' };
      prefixRaw = read.value;
      prefixSeen = true;
      index = read.next;
      continue;
    }
    if (arg.startsWith('--prefix=')) {
      if (prefixSeen) return { error: '--prefix 只能指定一次' };
      prefixRaw = arg.slice('--prefix='.length);
      prefixSeen = true;
      continue;
    }
    if (arg === '--allow-write') {
      allowWrite = true;
      continue;
    }
    if (arg === '--http') {
      http = true;
      continue;
    }
    if (arg.startsWith('-')) {
      return { error: `未知选项：${arg}` };
    }
    return { error: `不接受位置参数：${arg}` };
  }
  if (root === undefined) {
    return { error: '缺少 --root <提示词仓目录>' };
  }
  let prefix;
  try {
    prefix = normalizePrefix(prefixRaw);
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  if (http && allowWrite) {
    return { error: '--http 仅支持只读模式：不能与 --allow-write 同时使用' };
  }
  return { command: 'serve', root, prefix, allowWrite, http };
}
