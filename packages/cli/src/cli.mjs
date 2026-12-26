import { readFileSync } from 'node:fs';
import { CLI_EXIT_CODES, CliError, formatError } from './contracts.mjs';
import { COMMANDS, COMMANDS_BY_NAME } from './commands.mjs';
import { resolveSettings } from './config.mjs';
import { copyToClipboard } from './clipboard.mjs';

function readVersion() {
  const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  const parsed = JSON.parse(raw);
  if (typeof parsed?.version !== 'string' || parsed.version.length === 0) {
    throw new Error('packages/cli/package.json is missing a valid version');
  }
  return parsed.version;
}

const CLI_VERSION = readVersion();

const DEFAULT_IO = {
  writeStdout: (text) => {
    process.stdout.write(text);
  },
  writeStderr: (text) => {
    process.stderr.write(text);
  },
};

/** Command options that consume the following argument as their value. */
const VALUE_OPTIONS = new Set([
  'var',
  'vars-json',
  'body',
  'from',
  'title',
  'description',
  'tags',
  'expected-revision',
  'out',
  'conflict',
  'category',
  'tag',
  'port',
]);

const GLOBAL_OPTIONS_HELP = [
  '全局选项：',
  '  --root <目录>     提示词仓根目录（--root > $FA_PROMPTS_ROOT > ~/.fa-prompts/config.json > ~/.fa-prompts/prompts）',
  '  --prefix <前缀>   命令前缀，默认 fa（--prefix > $FA_PROMPTS_PREFIX > 配置 > fa）',
  '  --home <目录>     覆盖用户主目录（默认 $HOME / %USERPROFILE%，用于配置、同步目标与 Studio）',
  '  --json            机器可读 JSON 输出（各命令也接受 --json）',
  '  -h, --help        显示帮助',
  '  -v, --version     显示版本',
  '',
].join('\n');

function rootHelp() {
  const lines = [
    'FA 提示词仓 CLI（零依赖，Node.js 20+）',
    '统一前缀：/fa（可在 ~/.fa-prompts/config.json 中用 prefix 修改）',
    '',
    '用法：',
    '  fa <command> [options]',
    '  fa --help | --version',
    '',
    '命令：',
  ];
  for (const command of COMMANDS) {
    lines.push(`  ${command.name.padEnd(11)} ${command.summary}`);
  }
  lines.push(
    '',
    '常用：',
    '  fa init                         初始化示例提示词仓并探测已装 Agent',
    '  fa new 写作/润色                新建提示词',
    '  fa copy 写作/润色               渲染并复制到剪贴板',
    '  fa sync all --apply             同步到全部 Agent 命令目录',
    '  fa ui                           打开本地 Web Studio',
    '  fa mcp-config claude            生成客户端 MCP 配置',
    '  fa doctor                       一键体检',
    '',
    GLOBAL_OPTIONS_HELP,
  );
  return lines.join('\n');
}

function commandHelp(command) {
  const lines = [`fa ${command.name} — ${command.summary}`, `用法：${command.usage}`];
  if (command.details) lines.push('', command.details);
  lines.push('', GLOBAL_OPTIONS_HELP);
  return lines.join('\n');
}

const GLOBAL_VALUE_OPTIONS = ['root', 'prefix', 'home'];
/** Tokens after `--` that the MCP bridge would still parse as global flags. */
const MCP_LATE_GLOBAL_PATTERN = /^--(root|prefix|home)(=|$)/;

function resolveGlobalOccurrences(occurrences) {
  const resolved = {};
  for (const name of GLOBAL_VALUE_OPTIONS) {
    const values = occurrences[name];
    if (values.length === 0) {
      resolved[name] = undefined;
      continue;
    }
    const first = values[0];
    const conflict = values.find((value) => value !== first);
    if (conflict !== undefined) {
      throw new CliError(
        'USAGE',
        `选项 --${name} 重复且取值不一致: ${JSON.stringify(first)} 与 ${JSON.stringify(conflict)}（请只保留一个）`,
        CLI_EXIT_CODES.USAGE,
      );
    }
    resolved[name] = first;
  }
  return resolved;
}

/**
 * Pull global options (--root, --prefix, --home, --json) out of argv while
 * preserving everything else.
 *
 * Global options are recognised in the same way before or after the command
 * name, including after `mcp`: `fa mcp --root <dir> --prefix <p> --http` parses
 * --root/--prefix at the CLI layer and passes only the remaining flags
 * (--http/--allow-write/...) to the MCP bridge. A global option repeated with
 * different values (e.g. `--root A mcp --root B`) is rejected as ambiguous.
 * After `--` nothing is treated as a CLI global option.
 */
function extractGlobals(rawArgv) {
  const rest = [];
  const rawMcp = [];
  const globals = { root: undefined, prefix: undefined, home: undefined, json: false };
  const occurrences = { root: [], prefix: [], home: [] };
  let endOfOptions = false;
  let commandSeen = false;
  let isMcp = false;

  const takeGlobal = (arg, index) => {
    for (const name of GLOBAL_VALUE_OPTIONS) {
      if (arg === `--${name}`) {
        if (index + 1 >= rawArgv.length) {
          throw new CliError('USAGE', `选项 --${name} 缺少取值`, CLI_EXIT_CODES.USAGE);
        }
        return { name, value: rawArgv[index + 1], nextIndex: index + 1 };
      }
      if (arg.startsWith(`--${name}=`)) {
        const value = arg.slice(name.length + 3);
        if (value === '') throw new CliError('USAGE', `选项 --${name} 缺少取值`, CLI_EXIT_CODES.USAGE);
        return { name, value, nextIndex: index };
      }
    }
    return null;
  };

  for (let i = 0; i < rawArgv.length; i += 1) {
    const arg = rawArgv[i];

    if (isMcp) {
      if (endOfOptions) {
        if (MCP_LATE_GLOBAL_PATTERN.test(arg)) {
          throw new CliError(
            'USAGE',
            `选项 ${arg.split('=')[0]} 不能写在 -- 之后（请直接写在 mcp 之后或 -- 之前）`,
            CLI_EXIT_CODES.USAGE,
          );
        }
        rawMcp.push(arg);
        continue;
      }
      if (arg === '--') {
        endOfOptions = true;
        rawMcp.push(arg);
        continue;
      }
      if (arg === '--json') {
        globals.json = true;
        continue;
      }
      const global = takeGlobal(arg, i);
      if (global !== null) {
        occurrences[global.name].push(global.value);
        i = global.nextIndex;
        continue;
      }
      rawMcp.push(arg);
      continue;
    }

    if (endOfOptions) {
      rest.push(arg);
      continue;
    }
    if (arg === '--') {
      endOfOptions = true;
      rest.push(arg);
      continue;
    }
    if (arg === '--json') {
      globals.json = true;
      continue;
    }
    const global = takeGlobal(arg, i);
    if (global !== null) {
      occurrences[global.name].push(global.value);
      i = global.nextIndex;
      continue;
    }

    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const optionName = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
      if (VALUE_OPTIONS.has(optionName)) {
        rest.push(arg);
        if (eq === -1 && i + 1 < rawArgv.length) {
          rest.push(rawArgv[i + 1]);
          i += 1;
        }
        continue;
      }
    }

    if (!commandSeen && !arg.startsWith('-')) {
      commandSeen = true;
      rest.push(arg);
      if (arg === 'mcp') isMcp = true;
      continue;
    }
    rest.push(arg);
  }

  Object.assign(globals, resolveGlobalOccurrences(occurrences));
  return { rest: isMcp ? [...rest, ...rawMcp] : rest, globals };
}

function reportError(io, error) {
  const { code, message } = formatError(error);
  io.writeStderr(`fa: ${code} ${message}\n`);
  if (error instanceof CliError) return error.exitCode;
  if (typeof error?.exitCode === 'number' && Number.isInteger(error.exitCode) && error.exitCode > 0) {
    return error.exitCode;
  }
  if (code === 'UNSUPPORTED_TARGET' || code === 'USAGE') return CLI_EXIT_CODES.USAGE;
  return CLI_EXIT_CODES.ERROR;
}

export async function runCli(argv, options = {}) {
  const io = options.io ?? DEFAULT_IO;
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const rawArgv = Array.isArray(argv) ? argv : [];

  const first = rawArgv[0];
  if (first === undefined || first === '--help' || first === '-h') {
    io.writeStdout(rootHelp());
    return CLI_EXIT_CODES.OK;
  }
  if (first === '--version' || first === '-v') {
    io.writeStdout(`${CLI_VERSION}\n`);
    return CLI_EXIT_CODES.OK;
  }

  let extracted;
  try {
    extracted = extractGlobals(rawArgv);
  } catch (error) {
    return reportError(io, error);
  }
  const { rest, globals } = extracted;
  const [commandName, ...commandArgs] = rest;

  if (commandName === 'help') {
    const target = commandArgs[0];
    if (target === undefined) {
      io.writeStdout(rootHelp());
      return CLI_EXIT_CODES.OK;
    }
    const command = COMMANDS_BY_NAME.get(target);
    if (command === undefined) {
      io.writeStderr(`fa: unknown command "${target}"\n`);
      return CLI_EXIT_CODES.USAGE;
    }
    io.writeStdout(commandHelp(command));
    return CLI_EXIT_CODES.OK;
  }

  const command = COMMANDS_BY_NAME.get(commandName);
  if (command === undefined) {
    io.writeStderr(`fa: unknown command "${String(commandName)}"\nRun "fa --help" to see available commands.\n`);
    return CLI_EXIT_CODES.USAGE;
  }

  if (command.passthrough !== true && (commandArgs.includes('--help') || commandArgs.includes('-h'))) {
    io.writeStdout(commandHelp(command));
    return CLI_EXIT_CODES.OK;
  }
  // `fa mcp --help` would otherwise reach the bridge and start serving stdin.
  if (command.passthrough === true && commandArgs.length === 1 && (commandArgs[0] === '--help' || commandArgs[0] === '-h')) {
    io.writeStdout(commandHelp(command));
    return CLI_EXIT_CODES.OK;
  }

  const settings = resolveSettings({
    env,
    cwd,
    homeOption: globals.home,
    rootOption: globals.root,
    prefixOption: globals.prefix,
  });
  if (settings.prefixError) {
    io.writeStderr(`fa: USAGE ${settings.prefixError}\n`);
    return CLI_EXIT_CODES.USAGE;
  }
  if (settings.rootError) {
    io.writeStderr(`fa: USAGE ${settings.rootError}\n`);
    return CLI_EXIT_CODES.USAGE;
  }
  if (settings.configError && commandName !== 'doctor' && commandName !== 'config') {
    const code = settings.configUnsafe ? 'UNSAFE_PATH' : 'CONFIG_INVALID';
    io.writeStderr(`fa: ${code} 配置文件路径不可用（${settings.configPath}）: ${settings.configError}\n`);
    return CLI_EXIT_CODES.ERROR;
  }

  const ctx = {
    args: commandArgs,
    rawArgs: command.passthrough === true ? commandArgs : undefined,
    cwd,
    io,
    env,
    json: globals.json,
    signal: options.signal,
    clipboard: options.clipboard ?? ((text) => copyToClipboard(text, { env })),
    modules: options.modules ?? {},
    starterDir: options.starterDir,
    ...settings,
  };

  try {
    return await command.run(ctx);
  } catch (error) {
    return reportError(io, error);
  }
}
