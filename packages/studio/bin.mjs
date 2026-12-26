#!/usr/bin/env node
/**
 * fa-studio — 启动 FA 提示词仓本地 Web Studio。
 *
 *   node packages/studio/bin.mjs --root examples/library [--prefix fa] [--home <目录>] [--port 0]
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStudio } from './server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, '..', '..');
const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version ?? '1.0.0';
  } catch {
    return '1.0.0';
  }
})();

const USAGE = `FA 提示词仓 Studio v${VERSION}

用法:
  node packages/studio/bin.mjs [选项]

选项:
  --root <目录>          提示词仓库根目录（默认 examples/library）
  --prefix <前缀>        命令前缀，用于回填与检索（默认 fa）
  --home <目录>          读取同步状态时使用的用户目录（默认当前用户主目录，只读）
  --project-root <目录>  项目根目录，用于读取图标与 MCP 包位置（默认自动推断）
  --port <端口>          监听端口，仅绑定 127.0.0.1（默认 0，自动选择空闲端口）
  -h, --help             显示帮助
  -v, --version          显示版本

说明:
  Studio 只监听 127.0.0.1，启动后请用终端打印的地址打开页面。
  所有写操作都经过会话令牌与文件 revision 校验；不会自动发送消息，也不会改写客户端目录。
`;

function parseArgs(argv) {
  const options = { root: undefined, prefix: undefined, home: undefined, projectRoot: undefined, port: undefined };
  const takesValue = new Map([
    ['--root', 'root'],
    ['--prefix', 'prefix'],
    ['--home', 'home'],
    ['--project-root', 'projectRoot'],
    ['--port', 'port'],
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') return { help: true };
    if (arg === '-v' || arg === '--version') return { version: true };
    let name = arg;
    let value;
    const eq = arg.indexOf('=');
    if (arg.startsWith('--') && eq > 0) {
      name = arg.slice(0, eq);
      value = arg.slice(eq + 1);
    }
    const key = takesValue.get(name);
    if (key === undefined) return { error: `未知参数: ${arg}` };
    if (value === undefined) {
      value = argv[i + 1];
      i += 1;
      if (value === undefined) return { error: `${name} 需要一个值` };
    }
    if (value === '') return { error: `${name} 不能为空` };
    options[key] = value;
  }
  return { options };
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.help) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (parsed.version) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (parsed.error !== undefined) {
    process.stderr.write(`fa-studio: ${parsed.error}\n\n${USAGE}`);
    return 2;
  }
  const options = parsed.options ?? {};
  const root = options.root === undefined
    ? path.join(PROJECT_ROOT, 'examples', 'library')
    : path.resolve(process.cwd(), options.root);
  let port;
  if (options.port !== undefined) {
    port = Number(options.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      process.stderr.write('fa-studio: --port 必须是 0–65535 的整数\n');
      return 2;
    }
  }

  let started;
  try {
    started = await startStudio({
      root,
      prefix: options.prefix,
      home: options.home === undefined ? undefined : path.resolve(process.cwd(), options.home),
      projectRoot: options.projectRoot === undefined ? PROJECT_ROOT : path.resolve(process.cwd(), options.projectRoot),
      port,
    });
  } catch (error) {
    const code = error && typeof error === 'object' && typeof error.code === 'string' ? `${error.code}: ` : '';
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`fa-studio: 启动失败 ${code}${message}\n`);
    return 1;
  }

  const { url, server } = started;
  const address = server.address();
  const portText = typeof address === 'object' && address !== null ? address.port : '';
  process.stdout.write(
    `FA 提示词仓 Studio v${VERSION}\n` +
      `  本地地址  ${url}\n` +
      `  监听      http://127.0.0.1:${portText}（仅本机）\n` +
      `  仓库目录  ${root}\n` +
      `  命令前缀  /${options.prefix ?? 'fa'}\n` +
      '  按 Ctrl+C 停止\n',
  );

  const shutdown = () => {
    server.close(() => process.exit(0));
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  return undefined;
}

main().then(
  (code) => {
    if (typeof code === 'number') process.exitCode = code;
  },
  (error) => {
    process.stderr.write(`fa-studio: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  },
);
