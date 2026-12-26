import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { failureError, inputError } from './contracts.mjs';
import { ensureDirChainSafe, findUnsafeChainComponent, lstatOrNull } from './paths.mjs';

export const DEFAULT_PREFIX = 'fa';
export const PREFIX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
export const CONFIG_DIR_NAME = '.fa-prompts';
export const CONFIG_FILE_NAME = 'config.json';
export const PROMPTS_DIR_NAME = 'prompts';

/**
 * Home directory used for the config file, default prompts root and sync
 * destinations: --home > $HOME > %USERPROFILE% > os.homedir().
 */
export function resolveHome(env = process.env, homeOption, cwd = process.cwd()) {
  if (typeof homeOption === 'string' && homeOption.trim() !== '') {
    return path.resolve(cwd, homeOption);
  }
  if (typeof env.HOME === 'string' && env.HOME.trim() !== '') return path.resolve(env.HOME);
  if (typeof env.USERPROFILE === 'string' && env.USERPROFILE.trim() !== '') return path.resolve(env.USERPROFILE);
  return path.resolve(os.homedir());
}

export function configPaths(home) {
  const dir = path.join(home, CONFIG_DIR_NAME);
  return { dir, file: path.join(dir, CONFIG_FILE_NAME) };
}

export function defaultRoot(home) {
  return path.join(home, CONFIG_DIR_NAME, PROMPTS_DIR_NAME);
}

export function expandHome(value, home) {
  if (value === '~') return home;
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(home, value.slice(2));
  return value;
}

export function validatePrefix(value) {
  if (typeof value !== 'string' || !PREFIX_PATTERN.test(value)) {
    throw inputError(`前缀必须为 1-32 位字母、数字、下划线或连字符，且以字母或数字开头: ${JSON.stringify(value)}`);
  }
  return value;
}

function configChainError(file) {
  const issue = findUnsafeChainComponent(file);
  if (issue === null) return null;
  const reason = issue.reason === 'link' ? '是符号链接或目录联接' : '类型不符';
  return `配置路径中存在不安全的组件（${reason}）: ${issue.component}`;
}

function readRawConfig(home) {
  const { dir, file } = configPaths(home);
  // Check every existing component from the filesystem root down (including
  // the home directory and its parents) before touching the config file.
  const chainError = configChainError(file);
  if (chainError !== null) return { exists: false, dir, file, raw: {}, error: chainError, unsafe: true };
  let stat;
  try {
    stat = lstatOrNull(file);
  } catch (error) {
    return { exists: false, dir, file, raw: {}, error: `无法读取配置文件: ${error.message}` };
  }
  if (stat === null) return { exists: false, dir, file, raw: {} };
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { exists: true, dir, file, raw: {}, error: '配置文件不是普通文件或为符号链接，已拒绝读取' };
  }
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (error) {
    return { exists: true, dir, file, raw: {}, error: `无法读取配置文件: ${error.message}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return { exists: true, dir, file, raw: {}, error: `配置文件不是合法 JSON: ${error.message}` };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { exists: true, dir, file, raw: {}, error: '配置文件顶层必须是 JSON 对象' };
  }
  return { exists: true, dir, file, raw: parsed };
}

/**
 * Read and validate ~/.fa-prompts/config.json ({ root, prefix }). Unknown keys
 * are ignored for resolution but preserved by writeConfig.
 */
export function readConfig(home) {
  const result = readRawConfig(home);
  const config = {};
  let error = result.error ?? null;
  if (error === null) {
    if (result.raw.root !== undefined) {
      if (typeof result.raw.root !== 'string' || result.raw.root.trim() === '') {
        error = '配置项 root 必须是非空字符串';
      } else {
        config.root = result.raw.root.trim();
      }
    }
    if (result.raw.prefix !== undefined) {
      if (typeof result.raw.prefix !== 'string' || !PREFIX_PATTERN.test(result.raw.prefix.trim())) {
        error = error ?? `配置项 prefix 无效: ${JSON.stringify(result.raw.prefix)}`;
      } else if (error === null) {
        config.prefix = result.raw.prefix.trim();
      }
    }
  }
  return {
    exists: result.exists,
    path: result.file,
    dir: result.dir,
    config: error === null ? config : {},
    raw: result.raw,
    error,
    unsafe: result.unsafe === true,
  };
}

/**
 * Resolve effective settings. Precedence:
 *   root:   --root > $FA_PROMPTS_ROOT > config.root > <home>/.fa-prompts/prompts
 *   prefix: --prefix > $FA_PROMPTS_PREFIX > config.prefix > "fa"
 * `home`: --home > $HOME > %USERPROFILE% > os.homedir().
 */
export function resolveSettings({ env = process.env, cwd = process.cwd(), homeOption, rootOption, prefixOption } = {}) {
  const home = resolveHome(env, homeOption, cwd);
  const cfg = readConfig(home);
  let configError = cfg.error ?? null;
  const configUnsafe = cfg.unsafe === true && configError !== null;
  const config = cfg.config ?? {};

  let rootValue = null;
  let rootSource = 'default';
  if (rootOption !== undefined) {
    rootSource = 'flag';
    rootValue = String(rootOption).trim();
  } else if (typeof env.FA_PROMPTS_ROOT === 'string' && env.FA_PROMPTS_ROOT.trim() !== '') {
    rootSource = 'env';
    rootValue = env.FA_PROMPTS_ROOT.trim();
  } else if (typeof config.root === 'string' && config.root !== '') {
    rootSource = 'config';
    rootValue = config.root;
  }

  const rootError = rootSource !== 'default' && (rootValue === null || rootValue === '') ? '提示词仓路径不能为空' : null;
  let root;
  if (rootSource === 'default') {
    root = defaultRoot(home);
  } else if (rootError === null) {
    const base = rootSource === 'config' ? cfg.dir : cwd;
    root = path.resolve(base, expandHome(rootValue, home));
  } else {
    root = defaultRoot(home);
  }

  let prefixValue = DEFAULT_PREFIX;
  let prefixSource = 'default';
  if (prefixOption !== undefined) {
    prefixSource = 'flag';
    prefixValue = String(prefixOption).trim();
  } else if (typeof env.FA_PROMPTS_PREFIX === 'string' && env.FA_PROMPTS_PREFIX.trim() !== '') {
    prefixSource = 'env';
    prefixValue = env.FA_PROMPTS_PREFIX.trim();
  } else if (typeof config.prefix === 'string' && config.prefix !== '') {
    prefixSource = 'config';
    prefixValue = config.prefix;
  }

  let prefix = prefixValue;
  let prefixError = null;
  if (!PREFIX_PATTERN.test(prefix)) {
    if (prefixSource === 'config') {
      configError = configError ?? `配置项 prefix 无效: ${JSON.stringify(prefixValue)}`;
      prefix = DEFAULT_PREFIX;
    } else {
      prefixError = `前缀必须为 1-32 位字母、数字、下划线或连字符，且以字母或数字开头: ${JSON.stringify(prefixValue)}`;
      prefix = DEFAULT_PREFIX;
    }
  }

  return {
    home,
    configDir: cfg.dir,
    configPath: cfg.path,
    configExists: cfg.exists,
    config,
    configError,
    configUnsafe,
    root,
    rootSource,
    rootError,
    prefix,
    prefixSource,
    prefixError,
  };
}

/**
 * Merge a patch into ~/.fa-prompts/config.json without following links.
 */
export function writeConfig(home, patch) {
  const { dir, file } = configPaths(home);
  const dirIssue = findUnsafeChainComponent(dir, { finalKind: 'dir' });
  if (dirIssue !== null) {
    const reason = dirIssue.reason === 'link' ? '是符号链接或目录联接' : '不是目录';
    throw failureError('UNSAFE_PATH', `配置目录路径中存在不安全的组件（${reason}）: ${dirIssue.component}`);
  }
  const fileIssue = findUnsafeChainComponent(file, { finalKind: 'file' });
  if (fileIssue !== null) {
    const reason = fileIssue.reason === 'link' ? '是符号链接或目录联接' : '不是普通文件';
    throw failureError('UNSAFE_PATH', `配置文件路径中存在不安全的组件（${reason}）: ${fileIssue.component}`);
  }
  const existing = readRawConfig(home);
  if (existing.error) throw failureError('CONFIG_INVALID', existing.error);
  const next = { ...existing.raw, ...patch };
  try {
    ensureDirChainSafe(dir, { label: '配置目录' });
    const fileStat = lstatOrNull(file);
    if (fileStat !== null && (fileStat.isSymbolicLink() || !fileStat.isFile())) {
      throw failureError('UNSAFE_PATH', `配置文件不是普通文件（或是链接）: ${file}`);
    }
    const temp = path.join(dir, `.config.${randomBytes(6).toString('hex')}.tmp`);
    try {
      writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o644, flag: 'wx' });
      renameSync(temp, file);
    } catch (error) {
      try {
        unlinkSync(temp);
      } catch {
        // ignore cleanup failure
      }
      throw error;
    }
    const written = lstatOrNull(file);
    if (written === null || written.isSymbolicLink() || !written.isFile()) {
      throw failureError('UNSAFE_PATH', `配置文件写入后不是普通文件（或是链接）: ${file}`);
    }
  } catch (error) {
    if (error && typeof error.code === 'string' && (error.code.startsWith('UNSAFE_') || error.code === 'CONFIG_INVALID' || error.code === 'IO_ERROR')) {
      throw error;
    }
    throw failureError('IO_ERROR', `无法写入配置 ${file}: ${error instanceof Error ? error.message : String(error)}`);
  }
  return { path: file, config: next };
}
