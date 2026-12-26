import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CliError } from './errors.mjs';
import { DEFAULT_PREFIX } from './protocol.mjs';

/** Server key written into every client configuration. */
export const MCP_SERVER_KEY = 'fa-prompts';
/** Fixed endpoint of the optional stateless Streamable HTTP mode (src/http.mjs). */
export const MCP_HTTP_URL = 'http://127.0.0.1:37371/mcp';

/** Supported client identifiers, in documentation order. */
export const MCP_CONFIG_CLIENTS = Object.freeze([
  'claude',
  'codex',
  'cursor',
  'windsurf',
  'cline',
  'zed',
  'opencode',
  'cindy',
]);

const CLIENT_ALIASES = Object.freeze({
  claude: 'claude',
  'claude-code': 'claude',
  claude_code: 'claude',
  codex: 'codex',
  'codex-cli': 'codex',
  cursor: 'cursor',
  windsurf: 'windsurf',
  'windsurf-cascade': 'windsurf',
  cline: 'cline',
  zed: 'zed',
  opencode: 'opencode',
  'open-code': 'opencode',
  cindy: 'cindy',
});

/** Absolute path of the stdio entry script, independent of the caller's cwd. */
export const MCP_BIN_PATH = fileURLToPath(new URL('./bin.mjs', import.meta.url));

const PREFIX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

/**
 * Normalize a client name (case-insensitive, a few aliases).
 *
 * @param {string} client
 * @returns {'claude' | 'codex' | 'cursor' | 'windsurf' | 'cline' | 'zed' | 'opencode' | 'cindy'}
 */
export function normalizeClient(client) {
  const key = typeof client === 'string' ? client.trim().toLowerCase() : '';
  const canonical = CLIENT_ALIASES[key];
  if (canonical === undefined) {
    throw new CliError(
      `未知客户端 "${String(client)}"；可选：${MCP_CONFIG_CLIENTS.join(', ')}`,
      2,
    );
  }
  return canonical;
}

/**
 * Validate the command prefix (default `fa`). It is passed to the server as
 * `--prefix`, used for stripping `fa:` style prefixes from search queries.
 *
 * @param {unknown} prefix
 * @returns {string}
 */
export function normalizePrefix(prefix) {
  if (prefix === undefined || prefix === null) return DEFAULT_PREFIX;
  if (typeof prefix !== 'string') {
    throw new CliError('--prefix 必须是字符串', 2);
  }
  const value = prefix.trim();
  if (!PREFIX_PATTERN.test(value)) {
    throw new CliError('--prefix 只能包含字母、数字、连字符和下划线，以字母或数字开头，最长 32 个字符', 2);
  }
  return value;
}

/**
 * Arguments passed to `node` for the stdio server.
 *
 * @param {{ root: string, prefix?: string }} options
 * @returns {string[]}
 */
export function stdioServerArgs({ root, prefix } = {}) {
  if (typeof root !== 'string' || root.trim() === '') {
    throw new CliError('mcp-config 需要提示词仓根目录：--root <目录>（cindy 除外）', 2);
  }
  const normalizedPrefix = normalizePrefix(prefix);
  const args = [MCP_BIN_PATH, '--root', path.resolve(root)];
  if (normalizedPrefix !== DEFAULT_PREFIX) {
    args.push('--prefix', normalizedPrefix);
  }
  return args;
}

/** TOML basic-string literal (JSON string escapes are a valid subset of TOML basic strings). */
function tomlString(value) {
  return JSON.stringify(value);
}

function json(value) {
  return JSON.stringify(value, null, 2);
}

/**
 * Printable client configuration for the FA prompts MCP server.
 *
 * Returns a string ready to print or paste into the client's documented
 * configuration location. All stdio clients launch the same entry:
 * `node <packages/mcp/src/bin.mjs> --root <abs repo> [--prefix <p>]`.
 * The `cindy` entry is the JSON object to type into Cindy's MCP form
 * (name / transport / url) — it is not an importable config file, and Cindy
 * does not accept stdio here; see CINDY_CONFIG_NOTE.
 *
 * @param {string} client one of MCP_CONFIG_CLIENTS (aliases accepted)
 * @param {{ root?: string, prefix?: string }} [options]
 * @returns {string}
 */
export function mcpConfig(client, options = {}) {
  const canonical = normalizeClient(client);
  const settings = options !== null && typeof options === 'object' ? options : {};

  if (canonical === 'cindy') {
    return json({ name: MCP_SERVER_KEY, transport: 'http', url: MCP_HTTP_URL });
  }

  const args = stdioServerArgs({ root: settings.root, prefix: settings.prefix });

  switch (canonical) {
    case 'claude':
      // Project-scoped .mcp.json (also accepted by `claude mcp add-json <name> '<entry>'`).
      return json({
        mcpServers: {
          [MCP_SERVER_KEY]: {
            type: 'stdio',
            command: 'node',
            args,
            env: {},
          },
        },
      });
    case 'codex':
      // ~/.codex/config.toml or project .codex/config.toml
      return [
        `[mcp_servers.${MCP_SERVER_KEY}]`,
        `command = ${tomlString('node')}`,
        `args = [${args.map(tomlString).join(', ')}]`,
      ].join('\n');
    case 'cursor':
      // ~/.cursor/mcp.json or project .cursor/mcp.json
      return json({
        mcpServers: {
          [MCP_SERVER_KEY]: {
            command: 'node',
            args,
            env: {},
          },
        },
      });
    case 'windsurf':
      // ~/.codeium/windsurf/mcp_config.json (or the Cortex-managed mcp_config.json)
      return json({
        mcpServers: {
          [MCP_SERVER_KEY]: {
            command: 'node',
            args,
            env: {},
          },
        },
      });
    case 'cline':
      // MCP Servers → Configure MCP Servers (cline_mcp_settings.json)
      return json({
        mcpServers: {
          [MCP_SERVER_KEY]: {
            command: 'node',
            args,
            env: {},
            disabled: false,
            autoApprove: [],
          },
        },
      });
    case 'zed':
      // settings.json → context_servers
      return json({
        context_servers: {
          [MCP_SERVER_KEY]: {
            command: 'node',
            args,
            env: {},
          },
        },
      });
    case 'opencode':
      // opencode.jsonc / opencode.json (current docs: mcp.servers.<name>, type "local")
      return json({
        $schema: 'https://opencode.ai/config.json',
        mcp: {
          servers: {
            [MCP_SERVER_KEY]: {
              type: 'local',
              command: ['node', ...args],
            },
          },
        },
      });
    default:
      throw new CliError(`未支持的客户端：${canonical}`, 2);
  }
}

/** Note printed next to the cindy configuration: form entry only, not a direct import. */
export const CINDY_CONFIG_NOTE = [
  'Cindy 只能按 MCP 表单逐项填写（名称 / 传输 / URL），stdio 配置不能直接导入。',
  `先在终端启动 HTTP 只读服务（默认端口 37371）：fa mcp --http --root <提示词仓目录>`,
  `（等价：node packages/mcp/src/bin.mjs --root <提示词仓目录> --http）。`,
  `然后在 Cindy 的「连接 MCP」表单中填写：名称 ${MCP_SERVER_KEY}，传输 HTTP，URL ${MCP_HTTP_URL}。`,
].join('\n');
