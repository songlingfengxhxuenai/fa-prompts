/**
 * Sync adapters for the FA prompt repository.
 *
 * Pure Node ESM, zero third-party dependencies. Each target writes only into
 * its own dedicated namespace, using the client's documented on-disk format:
 *
 *   - claude:    <home>/.claude/commands/<prefix>/<category>/<slug>.md
 *                (or <projectRoot>/.claude/commands/<prefix>/... with --project)
 *                YAML frontmatter + positional $ARGUMENTS[N]; /<prefix>:<cat>:<slug>
 *   - codex:     <home>/.codex/prompts/<prefix>-<category>-<slug>.md
 *                YAML frontmatter + positional $1..$9, literal $ as $$;
 *                /prompts:<prefix>-<cat>-<slug>
 *   - cursor:    <base>/.cursor/commands/<prefix>-<category>-<slug>.md
 *                (base = projectRoot when given, otherwise home)
 *                plain Markdown (Cursor sends command files raw, so no YAML
 *                frontmatter), positional $1.., literal $ cannot be escaped
 *   - gemini:    <base>/.gemini/commands/<prefix>/<cat-ascii>/<slug-ascii>.toml
 *                TOML prompt/description, {{args}};
 *                /<prefix>:<cat-ascii>:<slug-ascii>
 *   - opencode:  <projectRoot>/.opencode/commands/<prefix>/<category>/<slug>.md
 *                or <home>/.config/opencode/commands/<prefix>/... when no
 *                projectRoot is given; YAML frontmatter, positional $1..,
 *                shell blocks !`...` are refused
 *   - skill:     <base>/.agents/skills/<name>/SKILL.md
 *                Agent Skills format (name/description frontmatter); only
 *                prompts whose tags include "skill" are exported
 *   - openwebui: <base>/.fa-prompts/openwebui/<prefix>-<category>-<slug>.json
 *                Open WebUI "Import JSON" export shape ([{command,name,content,tags}])
 *
 * Safety model (unchanged from the original two-target adapter):
 *   - dry-run by default; a dry-run NEVER writes anything (not even status)
 *   - a local manifest (.fa-sync.json at the repository root) records every
 *     managed target together with the digest of the content we last wrote
 *   - every generated target file carries an FA management marker (YAML
 *     comment, leading comments, HTML comment or JSON field depending on what
 *     the target format tolerates); an existing file is only ever updated when
 *     BOTH the manifest record (with a valid managed relative path for the
 *     target and the current prefix) AND the FA marker AND the recorded digest
 *     match. A manifest carried in via Git alone never authorises overwriting a
 *     file without the FA marker.
 *   - conflicts preserve the user's file; nothing is ever deleted unless the
 *     caller opts in with clean: true, and even then only verified managed
 *     files whose source prompt is gone are removed
 *   - path components are checked with lstat so symlinks/junctions are never
 *     followed or written through
 */

import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, open, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { initials, openRepo } from './index.mjs';

export const SYNC_TARGETS = Object.freeze([
  'claude',
  'codex',
  'cursor',
  'gemini',
  'opencode',
  'skill',
  'openwebui',
]);
/** Targets with a complete converter and write path (all listed targets). */
export const MANAGED_SYNC_TARGETS = SYNC_TARGETS;
export const SYNC_STATUS_FILENAME = '.fa-sync.json';
export const SYNC_STATUS_VERSION = 1;
export const FA_MARKER_VERSION = 'v1';
export const DEFAULT_SYNC_PREFIX = 'fa';
export const SKILL_TAG = 'skill';

/** Same rule the CLI applies to `--prefix` / config `prefix`. */
const PREFIX_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const SUPPORTED_LIST = 'claude、codex、cursor、gemini、opencode、skill、openwebui';

/** Template placeholder syntax shared with core: {{变量}} or {{变量:默认值}}. */
const PLACEHOLDER_PATTERN = /\{\{([^{}]*)\}\}/g;
const MAX_POSITIONAL_VARIABLES = 9;
const WINDOWS_DEVICE_NAME = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
/** Cursor: $ARGUMENTS and $1..$99 (1-based) are substituted in command files. */
const CURSOR_PARAM_PATTERN = /(?<!\w)\$\d{1,2}\b/;
/** OpenCode: $ARGUMENTS and positional $1, $2, ... are substituted. */
const OPENCODE_PARAM_PATTERN = /(?<!\w)\$\d+\b/;

export class SyncError extends Error {
  constructor(code, message, details) {
    super(message);
    this.name = 'SyncError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export function sha256Digest(text) {
  return `sha256:${createHash('sha256').update(text, 'utf8').digest('hex')}`;
}

function isSupportedTarget(target) {
  return typeof target === 'string' && SYNC_TARGETS.includes(target);
}

function unsupportedTarget(target) {
  return new SyncError('UNSUPPORTED_TARGET', `同步目标 "${target}" 暂不支持（仅支持 ${SUPPORTED_LIST}）`);
}

/** Validate the namespace prefix; missing/empty falls back to "fa". */
export function normalizePrefix(prefix) {
  if (prefix === undefined || prefix === null) return DEFAULT_SYNC_PREFIX;
  if (typeof prefix !== 'string' || !PREFIX_PATTERN.test(prefix)) {
    throw new SyncError(
      'INVALID_INPUT',
      `前缀必须为 1-32 位字母、数字、下划线或连字符，且以字母或数字开头: ${JSON.stringify(prefix)}`,
    );
  }
  return prefix;
}

function parsePlaceholderRaw(raw) {
  const colon = raw.indexOf(':');
  const name = (colon < 0 ? raw : raw.slice(0, colon)).trim();
  if (name === '') return { name: '', hasDefault: false, defaultText: undefined };
  return {
    name,
    hasDefault: colon >= 0,
    defaultText: colon >= 0 ? raw.slice(colon + 1).trim() : undefined,
  };
}

/**
 * Scan a body into literal text and placeholder tokens. An empty placeholder
 * name ({{}} or {{ :x}}) is kept as literal text, matching core's variables().
 */
function scanTemplate(body) {
  const text = String(body ?? '');
  const tokens = [];
  const names = [];
  const seen = new Set();
  const inlineDefaults = new Map();
  let cursor = 0;
  for (const match of text.matchAll(PLACEHOLDER_PATTERN)) {
    const start = match.index ?? 0;
    const parsed = parsePlaceholderRaw(match[1]);
    if (parsed.name === '') continue; // stays inside the surrounding literal text
    if (start > cursor) tokens.push({ type: 'text', text: text.slice(cursor, start) });
    tokens.push({ type: 'var', name: parsed.name, hasDefault: parsed.hasDefault, defaultText: parsed.defaultText });
    if (!seen.has(parsed.name)) {
      seen.add(parsed.name);
      names.push(parsed.name);
    }
    if (parsed.hasDefault && !inlineDefaults.has(parsed.name)) {
      inlineDefaults.set(parsed.name, parsed.defaultText);
    }
    cursor = start + match[0].length;
  }
  if (cursor < text.length) tokens.push({ type: 'text', text: text.slice(cursor) });
  return { text, tokens, names, inlineDefaults };
}

/** Deduplicated placeholder names in first-appearance order. */
export function extractPlaceholders(body) {
  return scanTemplate(body).names;
}

function declaredVariables(record) {
  const map = new Map();
  const list = Array.isArray(record?.frontmatter?.variables) ? record.frontmatter.variables : [];
  for (const spec of list) {
    if (spec && typeof spec.name === 'string' && !map.has(spec.name)) map.set(spec.name, spec);
  }
  return map;
}

// ---------------------------------------------------------------------------
// Destinations and relative paths
// ---------------------------------------------------------------------------

/**
 * Default destination root for a target.
 *   - projectRoot (when given) is used for every target (project-level scope)
 *   - otherwise home is required: user-level directories are derived from it
 * Cursor, OpenCode and skill are project-scoped by design: pass projectRoot to
 * write into the current project, or let them fall back to the user-level
 * command/skill directory under home.
 */
export function defaultDestinationRoot(target, { home, projectRoot, prefix } = {}) {
  if (!isSupportedTarget(target)) throw unsupportedTarget(target);
  const ns = normalizePrefix(prefix);
  const useProject = typeof projectRoot === 'string' && projectRoot.trim() !== '';
  let base;
  if (useProject) {
    base = path.resolve(projectRoot);
  } else {
    if (typeof home !== 'string' || home.trim() === '') {
      throw new SyncError('INVALID_INPUT', '无法确定用户主目录或项目目录，请传入 home 或 projectRoot（--home / --project）');
    }
    base = path.resolve(home);
  }
  switch (target) {
    case 'claude':
      return path.join(base, '.claude', 'commands', ns);
    case 'codex':
      return path.join(base, '.codex', 'prompts');
    case 'cursor':
      return path.join(base, '.cursor', 'commands');
    case 'gemini':
      return path.join(base, '.gemini', 'commands', ns);
    case 'opencode':
      return useProject
        ? path.join(base, '.opencode', 'commands', ns)
        : path.join(base, '.config', 'opencode', 'commands', ns);
    case 'skill':
      return path.join(base, '.agents', 'skills');
    case 'openwebui':
      return path.join(base, '.fa-prompts', 'openwebui');
    default:
      throw unsupportedTarget(target);
  }
}

/**
 * ASCII-safe path segment for clients that sanitize or restrict names
 * (Gemini command names only allow [A-Za-z0-9_-.], Agent Skills names only
 * [a-z0-9-]). Han characters become their pinyin initials via core initials();
 * anything else non-alphanumeric collapses to a hyphen. An empty result falls
 * back to a short content hash so the name stays stable and valid.
 */
function asciiSegment(raw) {
  const text = String(raw ?? '');
  let ascii = initials(text).toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
  ascii = ascii.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (ascii === '') ascii = `x${createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 6)}`;
  if (ascii.length > 40) {
    const hash = createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 4);
    ascii = `${ascii.slice(0, 35).replace(/-+$/g, '')}-${hash}`;
  }
  return ascii;
}

/** Skill directory / `name` field: lowercase [a-z0-9-], 1-64 chars, no "--". */
function skillNameFor(ref, prefix) {
  const name = [asciiSegment(prefix), asciiSegment(ref.category), asciiSegment(ref.slug)].join('-');
  if (name.length <= 64) return name;
  const hash = createHash('sha256').update(`${ref.category}/${ref.slug}`, 'utf8').digest('hex').slice(0, 6);
  return `${name.slice(0, 64 - 7).replace(/-+$/g, '')}-${hash}`;
}

function geminiSegments(ref) {
  return { category: asciiSegment(ref.category), slug: asciiSegment(ref.slug) };
}

function openWebUiCommand(ref, prefix) {
  return `${prefix}-${ref.category}-${ref.slug}`;
}

/** Relative managed path for one prompt. Category and slug are validated first. */
export function targetRelativePath(target, ref, options = {}) {
  if (!isSupportedTarget(target)) throw unsupportedTarget(target);
  const ns = normalizePrefix(options?.prefix);
  const category = assertSafeSegment(ref?.category, 'category');
  const slug = assertSafeSegment(ref?.slug, 'slug');
  const safeRef = { category, slug };
  switch (target) {
    case 'claude':
      return `${category}/${slug}.md`;
    case 'codex':
      return `${ns}-${category}-${slug}.md`;
    case 'cursor':
      return `${ns}-${category}-${slug}.md`;
    case 'gemini': {
      const segments = geminiSegments(safeRef);
      return `${segments.category}/${segments.slug}.toml`;
    }
    case 'opencode':
      return `${category}/${slug}.md`;
    case 'skill':
      return `${skillNameFor(safeRef, ns)}/SKILL.md`;
    case 'openwebui':
      return `${ns}-${category}-${slug}.json`;
    default:
      throw unsupportedTarget(target);
  }
}

export function targetInvocation(target, ref, options = {}) {
  if (!isSupportedTarget(target)) throw unsupportedTarget(target);
  const ns = normalizePrefix(options?.prefix);
  const category = String(ref?.category ?? '');
  const slug = String(ref?.slug ?? '');
  switch (target) {
    case 'claude':
      return `/${ns}:${category}:${slug}`;
    case 'codex':
      return `/prompts:${ns}-${category}-${slug}`;
    case 'cursor':
      return `/${ns}-${category}-${slug}`;
    case 'gemini': {
      const segments = geminiSegments({ category, slug });
      return `/${ns}:${segments.category}:${segments.slug}`;
    }
    case 'opencode':
      return `/${ns}/${category}/${slug}`;
    case 'skill':
      return `/${skillNameFor({ category, slug }, ns)}`;
    case 'openwebui':
      return `/${openWebUiCommand({ category, slug }, ns)}`;
    default:
      throw unsupportedTarget(target);
  }
}

/** True when a prompt opts in to the skill target (tags include "skill"). */
export function isSkillPrompt(record) {
  const tags = record?.frontmatter?.tags;
  return Array.isArray(tags) && tags.includes(SKILL_TAG);
}

// ---------------------------------------------------------------------------
// Markers
// ---------------------------------------------------------------------------

function markerValues(target, ref) {
  return {
    version: `fa-prompts-sync: ${FA_MARKER_VERSION}`,
    target: `fa-target: ${target}`,
    ref: `fa-ref: ${ref.category}/${ref.slug}`,
  };
}

function cursorMarkerLine(ref) {
  const m = markerValues('cursor', ref);
  return `<!-- ${m.version} | ${m.target} | ${m.ref} -->`;
}

function normalizeText(content) {
  return String(content ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

/**
 * Check that a target file carries the exact FA management marker for this
 * target and prompt ref. Only files with this marker may ever be updated or
 * removed. The location checked depends on what the target format tolerates.
 */
export function hasFaMarker(content, target, ref) {
  if (!isSupportedTarget(target) || !ref || typeof ref.category !== 'string' || typeof ref.slug !== 'string') return false;
  const text = normalizeText(content);
  const m = markerValues(target, ref);

  if (target === 'cursor') {
    return text.split('\n')[0] === cursorMarkerLine(ref);
  }
  if (target === 'gemini') {
    const lines = text.split('\n');
    return lines[0] === `# ${m.version}` && lines[1] === `# ${m.target}` && lines[2] === `# ${m.ref}`;
  }
  if (target === 'openwebui') {
    try {
      const parsed = JSON.parse(text);
      if (!Array.isArray(parsed) || parsed.length !== 1) return false;
      const item = parsed[0];
      if (item === null || typeof item !== 'object' || Array.isArray(item)) return false;
      const marker = item.faPromptsSync;
      return (
        marker !== null &&
        typeof marker === 'object' &&
        marker.version === FA_MARKER_VERSION &&
        marker.target === 'openwebui' &&
        marker.ref === `${ref.category}/${ref.slug}`
      );
    } catch {
      return false;
    }
  }
  // YAML frontmatter targets: claude, codex, opencode, skill.
  const lines = text.split('\n');
  if (lines[0] !== '---') return false;
  const end = lines.indexOf('---', 1);
  if (end === -1) return false;
  const header = new Set(lines.slice(1, end).map((line) => line.trim()));
  return header.has(`# ${m.version}`) && header.has(`# ${m.target}`) && header.has(`# ${m.ref}`);
}

/**
 * Only trust manifest records whose relative path is a strictly valid managed
 * path for this target and whose ref maps back to that exact path.
 */
function sanitizeManifestFiles(target, rawFiles, prefix) {
  const out = {};
  if (!rawFiles || typeof rawFiles !== 'object' || Array.isArray(rawFiles)) return out;
  for (const [relPath, record] of Object.entries(rawFiles)) {
    if (typeof relPath !== 'string' || relPath === '' || relPath.includes('\\') || relPath.includes('\0')) continue;
    if (relPath.startsWith('/') || /^[A-Za-z]:/.test(relPath)) continue;
    const segments = relPath.split('/');
    if (segments.some((segment) => segment === '' || segment === '.' || segment === '..')) continue;
    if (record === null || typeof record !== 'object') continue;
    const ref = record.ref;
    if (ref === null || typeof ref !== 'object') continue;
    let expected;
    try {
      expected = targetRelativePath(target, { category: ref.category, slug: ref.slug }, { prefix });
    } catch {
      continue;
    }
    if (expected !== relPath) continue;
    if (typeof record.digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(record.digest)) continue;
    out[relPath] = record;
  }
  return out;
}

function assertSafeSegment(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new SyncError('INVALID_INPUT', `${label} 不能为空`);
  }
  const normalized = value.normalize('NFC');
  if (normalized !== value) {
    throw new SyncError('INVALID_INPUT', `${label} 必须是 NFC 规范化文本`);
  }
  if (/[\/\\:*?"<>|]/.test(value) || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new SyncError('INVALID_INPUT', `${label} 含有非法路径字符: ${JSON.stringify(value)}`);
  }
  if (value === '.' || value === '..' || value.startsWith('.') || value.endsWith('.') || value.endsWith(' ')) {
    throw new SyncError('INVALID_INPUT', `${label} 不能是点段、以点开头、以点或空格结尾: ${JSON.stringify(value)}`);
  }
  if (WINDOWS_DEVICE_NAME.test(value)) {
    throw new SyncError('INVALID_INPUT', `${label} 不能使用设备保留名: ${JSON.stringify(value)}`);
  }
  return value;
}

function yamlDoubleQuoted(value) {
  // JSON string escapes are valid YAML double-quoted scalars.
  return JSON.stringify(String(value));
}

// ---------------------------------------------------------------------------
// Conversion
// ---------------------------------------------------------------------------

function escapeClaudeLiteral(text) {
  return (
    text
      // Literal dollars that Claude would treat as argument placeholders.
      .replace(/\$(?=[0-9A-Za-z_{])/g, '\\$')
      // Prevent file-reference expansion for @path tokens.
      .replace(/(^|[ \t])@(?=[^\s@])/gm, '$1\\@')
  );
}

function escapeCodexLiteral(text) {
  // Codex turns $$ into a literal dollar sign and expands $1..$9 / $ARGUMENTS / $NAME.
  return text.replace(/\$/g, () => '$$');
}

function escapeTomlMultilineBasic(text) {
  let out = '';
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n' || ch === '\t') out += ch;
    else if (ch === '\r') continue;
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return out;
}

function claudeShellRisk(body) {
  // Claude Code executes !`command` blocks (and legacy line-leading !)
  // before sending a command. Escaping is not a reliable blocker.
  return /!`/.test(body) || /^[ \t]*!/m.test(body);
}

function opencodeShellRisk(body) {
  // OpenCode runs !`command` blocks before submitting the prompt, outside the
  // agent's tool permission flow.
  return /!`/.test(body);
}

function geminiInjectionRisk(body) {
  // Gemini CLI executes !{command} (shell) and injects @{path} (file contents)
  // with no escape syntax.
  return /!\{/.test(body) || /@\{/.test(body);
}

function assertNoLiteralParams(target, text) {
  if (target === 'cursor') {
    if (text.includes('$ARGUMENTS') || CURSOR_PARAM_PATTERN.test(text)) {
      throw new SyncError(
        'INVALID_INPUT',
        '正文包含会被 Cursor 当作命令参数的 $ 序列（$ARGUMENTS 或 $数字），Cursor 不支持转义，无法无损转换，已拒绝同步该条',
      );
    }
  } else if (target === 'opencode') {
    if (text.includes('$ARGUMENTS') || OPENCODE_PARAM_PATTERN.test(text)) {
      throw new SyncError(
        'INVALID_INPUT',
        '正文包含会被 OpenCode 当作命令参数的 $ 序列（$ARGUMENTS 或 $数字），OpenCode 不支持转义，无法无损转换，已拒绝同步该条',
      );
    }
  }
}

function descriptionFor(record) {
  const frontmatter = record?.frontmatter ?? {};
  const fallback = `${record?.ref?.category ?? ''}/${record?.ref?.slug ?? ''}`;
  return String(frontmatter.description || frontmatter.title || fallback);
}

function convertPositional(record, target, options) {
  const prefix = normalizePrefix(options?.prefix);
  const body = String(record?.body ?? '');
  if (target === 'claude' && claudeShellRisk(body)) {
    throw new SyncError(
      'INVALID_INPUT',
      '正文包含 Claude 自动执行 shell 的语法（!`…` 或行首 !），无法安全转换，已拒绝同步该条',
    );
  }
  if (target === 'opencode' && opencodeShellRisk(body)) {
    throw new SyncError(
      'INVALID_INPUT',
      '正文包含 OpenCode 会先执行的 shell 块（!`…`），无法安全转义，已拒绝同步该条',
    );
  }
  const scanned = scanTemplate(body);
  const names = scanned.names;
  if (names.length > MAX_POSITIONAL_VARIABLES) {
    throw new SyncError(
      'INVALID_INPUT',
      `包含 ${names.length} 个变量，超过 ${target} 支持的 ${MAX_POSITIONAL_VARIABLES} 个位置参数，无法无损转换`,
    );
  }
  const indexByName = new Map(names.map((name, index) => [name, index]));
  let out = '';
  for (const token of scanned.tokens) {
    if (token.type === 'text') {
      if (target === 'cursor') {
        assertNoLiteralParams(target, token.text);
        out += token.text;
      } else if (target === 'opencode') {
        assertNoLiteralParams(target, token.text);
        out += token.text;
      } else if (target === 'claude') {
        out += escapeClaudeLiteral(token.text);
      } else {
        out += escapeCodexLiteral(token.text);
      }
      continue;
    }
    const index = indexByName.get(token.name) ?? 0;
    if (target === 'claude') out += `$ARGUMENTS[${index}]`;
    else out += `$${index + 1}`;
  }
  if (out.length > 0 && !out.endsWith('\n')) out += '\n';

  const ref = record.ref;
  const description = descriptionFor(record);
  const invocation = targetInvocation(target, ref, { prefix });

  if (target === 'cursor') {
    const content = `${cursorMarkerLine(ref)}\n${out}`;
    return { content, digest: sha256Digest(content), variables: names, invocation, warnings: [] };
  }

  const lines = [
    '---',
    `# fa-prompts-sync: ${FA_MARKER_VERSION}`,
    `# fa-target: ${target}`,
    `# fa-ref: ${ref.category}/${ref.slug}`,
    `description: ${yamlDoubleQuoted(description)}`,
  ];
  if (target === 'claude' || target === 'codex') {
    if (names.length > 0) {
      const hint = names.map((name) => `[${name}]`).join(' ');
      lines.push(`argument-hint: ${yamlDoubleQuoted(hint)}`);
    }
  }
  lines.push('---');
  const content = `${lines.join('\n')}\n${out}`;
  return { content, digest: sha256Digest(content), variables: names, invocation, warnings: [] };
}

function convertGemini(record, options) {
  const prefix = normalizePrefix(options?.prefix);
  const body = String(record?.body ?? '');
  if (geminiInjectionRisk(body)) {
    throw new SyncError(
      'INVALID_INPUT',
      '正文包含 Gemini 会执行的注入语法（!{…} 或 @{…}），无法安全转义，已拒绝同步该条',
    );
  }
  const scanned = scanTemplate(body);
  let converted = '';
  for (const token of scanned.tokens) {
    if (token.type === 'text') converted += token.text;
    else converted += '{{args}}'; // Gemini CLI has a single raw {{args}} placeholder.
  }
  converted = converted.replace(/\r\n?/g, '\n');
  if (!converted.endsWith('\n')) converted += '\n';
  const ref = record.ref;
  const description = descriptionFor(record);
  const lines = [
    `# fa-prompts-sync: ${FA_MARKER_VERSION}`,
    `# fa-target: gemini`,
    `# fa-ref: ${ref.category}/${ref.slug}`,
    `description = ${JSON.stringify(description)}`,
    `prompt = """`,
    `${escapeTomlMultilineBasic(converted)}"""`,
  ];
  const content = `${lines.join('\n')}\n`;
  return {
    content,
    digest: sha256Digest(content),
    variables: scanned.names,
    invocation: targetInvocation('gemini', ref, { prefix }),
    warnings: scanned.names.length > 0
      ? ['Gemini CLI 只有单个 {{args}} 占位符：所有变量位置都替换为 {{args}}，多变量提示词需自行在参数中说明各变量。']
      : [],
  };
}

function renderSkillBody(record) {
  const scanned = scanTemplate(String(record?.body ?? ''));
  const declared = declaredVariables(record);
  let out = '';
  for (const token of scanned.tokens) {
    if (token.type === 'text') {
      out += token.text;
      continue;
    }
    const spec = declared.get(token.name);
    const defaultValue = token.hasDefault
      ? token.defaultText
      : (typeof spec?.defaultValue === 'string' ? spec.defaultValue : undefined);
    if (defaultValue !== undefined) {
      out += defaultValue;
    } else if (token.name === 'DATE') {
      out += '{{DATE}}';
    } else {
      out += `{{${token.name}}}`;
    }
  }
  return out.replace(/\r\n?/g, '\n');
}

function convertSkill(record, options) {
  const prefix = normalizePrefix(options?.prefix);
  if (!isSkillPrompt(record)) {
    throw new SyncError('INVALID_INPUT', `提示词未带 "${SKILL_TAG}" 标签，不会同步到 skill 目标`);
  }
  const ref = record.ref;
  const name = skillNameFor(ref, prefix);
  const description = Array.from(descriptionFor(record)).slice(0, 1024).join('');
  let body = renderSkillBody(record);
  if (!body.endsWith('\n')) body += '\n';
  const lines = [
    '---',
    `# fa-prompts-sync: ${FA_MARKER_VERSION}`,
    `# fa-target: skill`,
    `# fa-ref: ${ref.category}/${ref.slug}`,
    `name: ${name}`,
    `description: ${yamlDoubleQuoted(description)}`,
    '---',
  ];
  const content = `${lines.join('\n')}\n${body}`;
  return {
    content,
    digest: sha256Digest(content),
    variables: scanTemplate(String(record?.body ?? '')).names,
    invocation: targetInvocation('skill', ref, { prefix }),
    warnings: [],
  };
}

function convertOpenWebUi(record, options) {
  const prefix = normalizePrefix(options?.prefix);
  const ref = record.ref;
  const command = openWebUiCommand(ref, prefix);
  if (/\s/.test(command)) {
    throw new SyncError('INVALID_INPUT', 'Open WebUI 命令名不能包含空白字符，无法无损转换，已拒绝同步该条');
  }
  const body = String(record?.body ?? '');
  const scanned = scanTemplate(body);
  const declared = declaredVariables(record);
  let content = '';
  for (const token of scanned.tokens) {
    if (token.type === 'text') {
      content += token.text;
      continue;
    }
    const spec = declared.get(token.name);
    const hasInline = token.hasDefault;
    const declaredDefault = typeof spec?.defaultValue === 'string' ? spec.defaultValue : undefined;
    const defaultValue = hasInline ? token.defaultText : declaredDefault;
    if (token.name === 'DATE' && defaultValue === undefined) {
      // Open WebUI's built-in current-date variable.
      content += '{{CURRENT_DATE}}';
      continue;
    }
    if (!/^[^\s|{}]+$/.test(token.name)) {
      throw new SyncError('INVALID_INPUT', `变量名 "${token.name}" 含有 Open WebUI 变量语法不支持的字符，无法无损转换，已拒绝同步该条`);
    }
    if (defaultValue !== undefined) {
      if (/[\r\n}"|]/.test(defaultValue)) {
        throw new SyncError('INVALID_INPUT', `变量 "${token.name}" 的默认值含有 Open WebUI 变量语法不支持的字符（双引号、竖线、花括号或换行），已拒绝同步该条`);
      }
      content += `{{${token.name} | text:default="${defaultValue}"}}`;
    } else if (spec?.required === false) {
      content += `{{${token.name}}}`;
    } else {
      content += `{{${token.name} | text:required}}`;
    }
  }
  const frontmatter = record?.frontmatter ?? {};
  const title = String(frontmatter.title || ref.slug || `${ref.category}/${ref.slug}`);
  const tags = Array.isArray(frontmatter.tags) ? frontmatter.tags.map((tag) => String(tag)) : [];
  const item = {
    command,
    name: title,
    content,
    tags,
    faPromptsSync: {
      version: FA_MARKER_VERSION,
      target: 'openwebui',
      ref: `${ref.category}/${ref.slug}`,
    },
  };
  const text = `${JSON.stringify([item], null, 2)}\n`;
  return {
    content: text,
    digest: sha256Digest(text),
    variables: scanned.names,
    invocation: targetInvocation('openwebui', ref, { prefix }),
    warnings: [],
  };
}

/**
 * Convert a repository prompt into the client-native file for one target.
 * Returns { content, digest, variables, invocation, warnings }.
 */
export function convertPrompt(record, target, options = {}) {
  if (!isSupportedTarget(target)) throw unsupportedTarget(target);
  const ref = record?.ref;
  if (!ref || typeof ref.category !== 'string' || typeof ref.slug !== 'string') {
    throw new SyncError('INVALID_INPUT', '提示词缺少合法的 ref（category/slug）');
  }
  // Validate the identity the same way managed paths do.
  assertSafeSegment(ref.category, 'category');
  assertSafeSegment(ref.slug, 'slug');
  const opts = { prefix: normalizePrefix(options?.prefix) };
  switch (target) {
    case 'claude':
    case 'codex':
    case 'cursor':
    case 'opencode':
      return convertPositional(record, target, opts);
    case 'gemini':
      return convertGemini(record, opts);
    case 'skill':
      return convertSkill(record, opts);
    case 'openwebui':
      return convertOpenWebUi(record, opts);
    default:
      throw unsupportedTarget(target);
  }
}

// ---------------------------------------------------------------------------
// Filesystem helpers (symlink / junction aware)
// ---------------------------------------------------------------------------

async function lstatOrNull(target) {
  try {
    return await lstat(target);
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return null;
    throw error;
  }
}

function isInside(parent, child) {
  const rel = path.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function toPosix(relativePath) {
  return relativePath.split(path.sep).join('/');
}

/**
 * Check the whole destination ancestor chain, from the drive/volume root down
 * to destinationRoot itself, without following links. Any symlink/junction
 * anywhere in the chain — including HOME, projectRoot or an ancestor above
 * them — is refused rather than followed.
 */
async function assertSafeDestinationChain(_target, destinationRoot) {
  let current = path.resolve(destinationRoot);
  for (;;) {
    const stat = await lstatOrNull(current);
    if (stat !== null) {
      if (stat.isSymbolicLink()) {
        throw new SyncError('CONFLICT', `目标目录父链包含链接，拒绝跟随: ${current}`);
      }
      if (!stat.isDirectory()) {
        throw new SyncError('INVALID_INPUT', `目标路径不是目录: ${current}`);
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

/**
 * Create destinationRoot and any missing ancestors without ever following a
 * link: walk up to the first existing entry (refusing a link there), then
 * create the missing directories top-down one level at a time.
 */
async function mkdirDestinationRoot(destinationRoot) {
  const chain = [];
  let current = destinationRoot;
  for (;;) {
    const stat = await lstatOrNull(current);
    if (stat !== null) {
      if (stat.isSymbolicLink()) {
        throw new SyncError('CONFLICT', `目标目录父链包含链接，拒绝跟随: ${current}`);
      }
      if (!stat.isDirectory()) {
        throw new SyncError('INVALID_INPUT', `目标路径不是目录: ${current}`);
      }
      break;
    }
    chain.push(current);
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const dir of chain.reverse()) {
    await mkdir(dir);
  }
}

/**
 * The managed relative path for an entry, or null when the entry's ref does
 * not map exactly to its destination path inside destinationRoot.
 */
function managedRelPath(target, destinationRoot, entry, prefix) {
  let expected;
  try {
    expected = targetRelativePath(target, entry.ref, { prefix });
  } catch {
    return null;
  }
  const destinationPath = path.resolve(String(entry.destinationPath ?? ''));
  if (!isInside(destinationRoot, destinationPath)) return null;
  const actual = toPosix(path.relative(destinationRoot, destinationPath));
  return actual === expected ? expected : null;
}

/**
 * Inspect a destination file below destinationRoot without following links.
 * Returns { ok: true, exists, stat } or { ok: false, reason }.
 */
async function inspectDestination(destinationRoot, relPath) {
  const segments = relPath.split('/');
  let current = destinationRoot;
  for (let i = 0; i < segments.length; i += 1) {
    current = path.join(current, segments[i]);
    if (!isInside(destinationRoot, current)) {
      return { ok: false, reason: '目标路径越界' };
    }
    const stat = await lstatOrNull(current);
    if (stat === null) {
      return { ok: true, exists: false, stat: null };
    }
    if (stat.isSymbolicLink()) {
      return { ok: false, reason: `目标路径包含链接: ${toPosix(path.relative(destinationRoot, current))}` };
    }
    const last = i === segments.length - 1;
    if (last) {
      if (!stat.isFile()) return { ok: false, reason: '目标路径已存在且不是普通文件' };
      return { ok: true, exists: true, stat };
    }
    if (!stat.isDirectory()) {
      return { ok: false, reason: `目标路径的上级不是目录: ${toPosix(path.relative(destinationRoot, current))}` };
    }
  }
  return { ok: true, exists: false, stat: null };
}

async function ensureDirChain(baseDir, relativeDir) {
  // baseDir must already exist and be a real directory; create each child safely.
  let current = baseDir;
  for (const segment of relativeDir.split('/').filter(Boolean)) {
    current = path.join(current, segment);
    const existing = await lstatOrNull(current);
    if (existing !== null) {
      if (existing.isSymbolicLink()) {
        throw new SyncError('CONFLICT', `目标目录包含链接，拒绝写入: ${segment}`);
      }
      if (!existing.isDirectory()) {
        throw new SyncError('CONFLICT', `目标路径的上级不是目录: ${segment}`);
      }
      continue;
    }
    await mkdir(current);
  }
}

async function writeAtomicNoFollow(filePath, content) {
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `.${path.basename(filePath)}.fa-tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
  await writeFile(tmp, content, { encoding: 'utf8', flag: 'wx' });
  try {
    const existing = await lstatOrNull(filePath);
    if (existing !== null && existing.isSymbolicLink()) {
      throw new SyncError('CONFLICT', '目标路径是链接，拒绝写入');
    }
    await rename(tmp, filePath);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Status / manifest file: <repoRoot>/.fa-sync.json (never follows links)
// ---------------------------------------------------------------------------

export async function readSyncStatus(repositoryRoot) {
  const file = path.join(path.resolve(repositoryRoot), SYNC_STATUS_FILENAME);
  const stat = await lstatOrNull(file);
  if (stat === null) return null;
  if (stat.isSymbolicLink()) {
    throw new SyncError('CONFLICT', `${SYNC_STATUS_FILENAME} 是链接，拒绝读取/跟随`);
  }
  if (!stat.isFile()) {
    throw new SyncError('CONFLICT', `${SYNC_STATUS_FILENAME} 不是普通文件`);
  }
  const raw = await readFile(file, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new SyncError('INVALID_INPUT', `${SYNC_STATUS_FILENAME} 不是合法 JSON: ${error.message}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new SyncError('INVALID_INPUT', `${SYNC_STATUS_FILENAME} 结构无效`);
  }
  return parsed;
}

async function readSyncStatusTolerant(repositoryRoot) {
  try {
    return await readSyncStatus(repositoryRoot);
  } catch (error) {
    // A linked status file is a hard conflict; a merely corrupted one never
    // authorises overwrites/deletions, so it is treated as "no manifest".
    if (error instanceof SyncError && error.code === 'CONFLICT') throw error;
    return null;
  }
}

export async function writeSyncStatus(repositoryRoot, status) {
  const root = path.resolve(repositoryRoot);
  const rootStat = await lstatOrNull(root);
  if (rootStat === null || !rootStat.isDirectory()) {
    throw new SyncError('INVALID_INPUT', `仓库根目录不存在: ${root}`);
  }
  const file = path.join(root, SYNC_STATUS_FILENAME);
  const existing = await lstatOrNull(file);
  if (existing !== null && existing.isSymbolicLink()) {
    throw new SyncError('CONFLICT', `${SYNC_STATUS_FILENAME} 是链接，拒绝写入`);
  }
  if (existing !== null && existing.isDirectory()) {
    throw new SyncError('CONFLICT', `${SYNC_STATUS_FILENAME} 是目录，拒绝写入`);
  }
  await writeAtomicNoFollow(file, `${JSON.stringify(status, null, 2)}\n`);
}

function samePath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function summarizeCounts(entries) {
  const counts = { create: 0, update: 0, unchanged: 0, remove: 0, conflict: 0 };
  for (const entry of entries) {
    if (entry.action in counts) counts[entry.action] += 1;
  }
  return counts;
}

function publicEntry(entry) {
  const out = {
    ref: { category: entry.ref.category, slug: entry.ref.slug },
    sourcePath: entry.sourcePath,
    destinationPath: entry.destinationPath,
    action: entry.action,
  };
  if (entry.sourceDigest !== undefined) out.sourceDigest = entry.sourceDigest;
  if (entry.previousDigest !== undefined) out.previousDigest = entry.previousDigest;
  if (entry.reason !== undefined) out.reason = entry.reason;
  return out;
}

/**
 * Scope key: normalized destination path AND prefix. Targets such as codex,
 * cursor, skill and openwebui share one destination root across every prefix,
 * so the prefix must be part of the key or switching A -> B -> B -> A would
 * lose A's records.
 */
function scopeKeyFor(destinationRoot, prefix) {
  const resolved = path.resolve(destinationRoot);
  const normalized = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  return `${normalized}\u0000${prefix}`;
}

function scopePrefix(scope) {
  return scope.prefix === undefined || scope.prefix === null ? DEFAULT_SYNC_PREFIX : scope.prefix;
}

function scopeMatches(scope, destinationRoot, prefix) {
  return (
    scope !== null &&
    typeof scope === 'object' &&
    typeof scope.destinationRoot === 'string' &&
    samePath(scope.destinationRoot, destinationRoot) &&
    scopePrefix(scope) === prefix
  );
}

/**
 * Manifest records for one target at destinationRoot/prefix. The latest scope
 * lives at targets[target]; earlier scopes (another destination root such as
 * HOME vs a project, or the same root with another prefix) are kept in
 * targets[target].scopes so each (destinationRoot, prefix) pair remembers its
 * own managed files independently. Matching is by value, so manifests written
 * without scopes/prefix (or with old path-only scope keys) keep working.
 */
function manifestFilesFor(target, targetState, destinationRoot, prefix) {
  if (!targetState || typeof targetState !== 'object') return {};
  const candidates = [];
  if (scopeMatches(targetState, destinationRoot, prefix)) candidates.push(targetState);
  const scopes =
    targetState.scopes && typeof targetState.scopes === 'object' && !Array.isArray(targetState.scopes)
      ? targetState.scopes
      : null;
  if (scopes !== null) {
    for (const scope of Object.values(scopes)) {
      if (scopeMatches(scope, destinationRoot, prefix)) candidates.push(scope);
    }
  }
  if (candidates.length === 0) return {};
  // If an old-format manifest holds duplicates, the most recently updated scope wins.
  candidates.sort((a, b) => String(b?.updatedAt ?? '').localeCompare(String(a?.updatedAt ?? '')));
  return sanitizeManifestFiles(target, candidates[0].files, prefix);
}

function nextTargetState(target, freshTargetState, destinationRoot, prefix, files, updatedAt) {
  const scopes = {};
  const existing = freshTargetState && typeof freshTargetState === 'object' ? freshTargetState : null;
  const previousScopes =
    existing?.scopes && typeof existing.scopes === 'object' && !Array.isArray(existing.scopes) ? existing.scopes : {};
  const existingPrefix = existing ? scopePrefix(existing) : DEFAULT_SYNC_PREFIX;
  const existingHasState =
    existing !== null && typeof existing.destinationRoot === 'string' && existing.files && typeof existing.files === 'object';
  // Keep every other (destinationRoot, prefix) scope as-is; drop entries that
  // this run supersedes (current scope, or the previous top-level scope which
  // is re-stashed below under its own path+prefix key).
  for (const [key, scope] of Object.entries(previousScopes)) {
    if (scope === null || typeof scope !== 'object' || typeof scope.destinationRoot !== 'string') continue;
    if (scopeMatches(scope, destinationRoot, prefix)) continue;
    if (existingHasState && scopeMatches(scope, existing.destinationRoot, existingPrefix)) continue;
    scopes[key] = scope;
  }
  if (existingHasState) {
    const sameScope = samePath(existing.destinationRoot, destinationRoot) && existingPrefix === prefix;
    if (!sameScope) {
      scopes[scopeKeyFor(existing.destinationRoot, existingPrefix)] = {
        destinationRoot: existing.destinationRoot,
        prefix: existingPrefix,
        updatedAt: existing.updatedAt,
        files: sanitizeManifestFiles(target, existing.files, existingPrefix),
      };
    }
  }
  const keys = Object.keys(scopes);
  if (keys.length > 16) {
    keys.sort((a, b) => String(scopes[a]?.updatedAt ?? '').localeCompare(String(scopes[b]?.updatedAt ?? '')));
    for (const key of keys.slice(0, keys.length - 16)) delete scopes[key];
  }
  return {
    destinationRoot,
    prefix,
    updatedAt,
    files,
    ...(Object.keys(scopes).length > 0 ? { scopes } : {}),
  };
}

// ---------------------------------------------------------------------------
// Adapter
// ---------------------------------------------------------------------------

export function createSyncAdapter(target) {
  if (!isSupportedTarget(target)) {
    throw unsupportedTarget(target);
  }

  async function plan(request = {}) {
    const prefix = normalizePrefix(request.prefix);
    const clean = request.clean === true;
    const allManaged = clean && request.allManaged === true;
    if (typeof request.repositoryRoot !== 'string' || request.repositoryRoot.trim() === '') {
      throw new SyncError('INVALID_INPUT', '缺少仓库根目录 repositoryRoot');
    }
    if (typeof request.destinationRoot !== 'string' || request.destinationRoot.trim() === '') {
      throw new SyncError('INVALID_INPUT', '缺少同步目标目录 destinationRoot');
    }
    const repositoryRoot = path.resolve(request.repositoryRoot);
    const destinationRoot = path.resolve(request.destinationRoot);
    const dryRun = request.dryRun !== false;

    const repoStat = await lstatOrNull(repositoryRoot);
    if (repoStat === null || !repoStat.isDirectory()) {
      throw new SyncError('INVALID_INPUT', `仓库根目录不存在: ${repositoryRoot}`);
    }
    if (repoStat.isSymbolicLink()) {
      throw new SyncError('CONFLICT', `仓库根目录是链接，拒绝使用: ${repositoryRoot}`);
    }
    const destStat = await lstatOrNull(destinationRoot);
    if (destStat !== null && destStat.isSymbolicLink()) {
      throw new SyncError('CONFLICT', `同步目标目录是链接，拒绝使用: ${destinationRoot}`);
    }
    await assertSafeDestinationChain(target, destinationRoot);

    const repo = openRepo(repositoryRoot);
    if (clean && !allManaged) {
      // --clean (orphans only) deletes managed target files whose source prompt
      // looks removed. repo.list() hides invalid files (broken YAML, linked
      // prompt files), so a damaged or linked source would otherwise be
      // mistaken for a removed one. Refuse to clean while the repo has errors.
      const report = await repo.validate();
      if (report && report.ok === false) {
        const first = Array.isArray(report.issues)
          ? report.issues.find((issue) => issue && issue.severity === 'error')
          : undefined;
        throw new SyncError(
          'CONFLICT',
          `仓库存在校验错误，无法确认提示词是否已真正移除，已拒绝 --clean 清理${first?.path ? `（${first.path}: ${first.message ?? first.code ?? 'error'}）` : ''}`,
        );
      }
    }
    const status = await readSyncStatusTolerant(repositoryRoot);
    const manifestFiles = manifestFilesFor(target, status?.targets?.[target], destinationRoot, prefix);

    // --clean --all-managed: full rollback of every verified managed file for
    // this destination and prefix, including prompts that still exist in the
    // repository. Never creates or updates anything; hand-edited, unmarked or
    // linked targets stay as conflicts and keep their manifest records.
    if (allManaged) {
      const entries = [];
      const orphanRelPaths = [];
      for (const relPath of Object.keys(manifestFiles).sort()) {
        orphanRelPaths.push(relPath);
        const manifest = manifestFiles[relPath];
        const destinationPath = path.join(destinationRoot, ...relPath.split('/'));
        if (!isInside(destinationRoot, destinationPath)) continue;
        const ref = { category: manifest.ref.category, slug: manifest.ref.slug };
        const base = {
          ref,
          sourcePath: toPosix(String(manifest.sourcePath ?? '')),
          destinationPath,
        };
        const inspected = await inspectDestination(destinationRoot, relPath);
        if (!inspected.ok) {
          entries.push({ ...base, action: 'conflict', previousDigest: manifest.digest, reason: inspected.reason });
          continue;
        }
        if (!inspected.exists) continue; // already gone; manifest record is dropped on apply
        let currentContent;
        try {
          currentContent = await readFile(destinationPath, 'utf8');
        } catch (error) {
          entries.push({
            ...base,
            action: 'conflict',
            previousDigest: manifest.digest,
            reason: `无法读取目标文件，保留原文件（不自动删除）: ${error instanceof Error ? error.message : String(error)}`,
          });
          continue;
        }
        const currentDigest = sha256Digest(currentContent);
        if (!hasFaMarker(currentContent, target, ref)) {
          entries.push({
            ...base,
            action: 'conflict',
            previousDigest: manifest.digest,
            reason: '目标文件缺少对应 FA 管理标记，保留原文件（不自动删除）',
          });
          continue;
        }
        if (typeof manifest.digest !== 'string' || currentDigest !== manifest.digest) {
          entries.push({
            ...base,
            action: 'conflict',
            previousDigest: manifest.digest,
            reason: '目标文件在上次同步后被修改，保留原文件（不自动删除）',
          });
          continue;
        }
        entries.push({
          ...base,
          action: 'remove',
          previousDigest: manifest.digest,
          reason: '回滚受管文件（allManaged：按清单、标记与摘要校验后清理）',
        });
      }
      entries.sort((a, b) => (a.destinationPath < b.destinationPath ? -1 : a.destinationPath > b.destinationPath ? 1 : 0));
      return {
        target,
        repositoryRoot,
        destinationRoot,
        dryRun,
        clean,
        allManaged,
        prefix,
        entries,
        collisions: [],
        orphanRelPaths,
      };
    }

    const records = await repo.list();

    const entries = [];
    const desired = []; // { record, relPath } — every eligible prompt, including colliding ones
    const desiredPaths = new Set();
    const byLower = new Map(); // lower(relPath) -> relPath[]
    const invalidRefs = [];
    const recordsByKey = new Map(records.map((record) => [`${record.ref.category}/${record.ref.slug}`, record]));

    for (const record of records) {
      // Skill target only exports prompts that opted in with the "skill" tag.
      if (target === 'skill' && !isSkillPrompt(record)) continue;
      let relPath;
      try {
        relPath = targetRelativePath(target, record.ref, { prefix });
      } catch (error) {
        invalidRefs.push({ record, reason: error instanceof Error ? error.message : String(error) });
        continue;
      }
      const list = byLower.get(relPath.toLowerCase()) ?? [];
      list.push(relPath);
      byLower.set(relPath.toLowerCase(), list);
      desired.push({ record, relPath });
      desiredPaths.add(relPath);
    }

    const collidingPaths = new Set();
    for (const [lower, paths] of byLower) {
      if (paths.length > 1) collidingPaths.add(lower);
    }

    for (const { record, reason } of invalidRefs) {
      entries.push({
        ref: record.ref ?? { category: '', slug: '' },
        sourcePath: record.relativePath ?? '',
        destinationPath: '',
        action: 'conflict',
        reason: `提示词身份不合法，已跳过: ${reason}`,
      });
    }

    for (const item of [...desired].sort((a, b) => {
      if (a.relPath !== b.relPath) return a.relPath < b.relPath ? -1 : 1;
      const ak = `${a.record.ref.category}/${a.record.ref.slug}`;
      const bk = `${b.record.ref.category}/${b.record.ref.slug}`;
      return ak < bk ? -1 : ak > bk ? 1 : 0;
    })) {
      const { record, relPath } = item;
      const destinationPath = path.join(destinationRoot, ...relPath.split('/'));
      const base = {
        ref: { category: record.ref.category, slug: record.ref.slug },
        sourcePath: toPosix(String(record.relativePath ?? '')),
        destinationPath,
      };
      const manifest = manifestFiles[relPath];

      if (collidingPaths.has(relPath.toLowerCase())) {
        entries.push({
          ...base,
          action: 'conflict',
          reason: '目标映射碰撞：多条提示词映射到同一个目标文件，已阻止写入',
        });
        continue;
      }

      let conversion;
      try {
        conversion = convertPrompt(record, target, { prefix });
      } catch (error) {
        entries.push({
          ...base,
          action: 'conflict',
          reason: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      item.conversion = conversion;

      const inspected = await inspectDestination(destinationRoot, relPath);
      if (!inspected.ok) {
        entries.push({ ...base, action: 'conflict', sourceDigest: conversion.digest, reason: inspected.reason });
        continue;
      }

      if (!inspected.exists) {
        const entry = {
          ...base,
          action: 'create',
          sourceDigest: conversion.digest,
        };
        if (manifest?.digest) entry.previousDigest = manifest.digest;
        if (manifest) entry.reason = '目标文件缺失，重新创建';
        entries.push(entry);
        continue;
      }

      const currentContent = await readFile(destinationPath, 'utf8');
      const currentDigest = sha256Digest(currentContent);
      if (!hasFaMarker(currentContent, target, record.ref)) {
        entries.push({
          ...base,
          action: 'conflict',
          sourceDigest: conversion.digest,
          reason: '目标文件缺少对应 FA 管理标记，保留原文件（不覆盖非 FA 管理的文件）',
        });
        continue;
      }
      if (!manifest || typeof manifest.digest !== 'string') {
        entries.push({
          ...base,
          action: 'conflict',
          sourceDigest: conversion.digest,
          reason: '目标已存在且无同步清单记录，保留原文件',
        });
        continue;
      }
      if (currentDigest !== manifest.digest) {
        entries.push({
          ...base,
          action: 'conflict',
          sourceDigest: conversion.digest,
          previousDigest: manifest.digest,
          reason: '目标文件在上次同步后被修改，保留原文件',
        });
        continue;
      }
      if (currentDigest === conversion.digest) {
        entries.push({
          ...base,
          action: 'unchanged',
          sourceDigest: conversion.digest,
          previousDigest: manifest.digest,
        });
      } else {
        entries.push({
          ...base,
          action: 'update',
          sourceDigest: conversion.digest,
          previousDigest: manifest.digest,
        });
      }
    }

    // Managed files whose source prompt is gone (or no longer tagged "skill").
    // Without clean they are only reported and preserved. With clean, an entry
    // becomes action "remove" only when the FA marker and the recorded digest
    // still match the file on disk; anything hand-edited stays a conflict.
    const orphanRelPaths = [];
    for (const relPath of Object.keys(manifestFiles).sort()) {
      if (desiredPaths.has(relPath)) continue;
      orphanRelPaths.push(relPath);
      const manifest = manifestFiles[relPath];
      const destinationPath = path.join(destinationRoot, ...relPath.split('/'));
      const ref = { category: manifest.ref.category, slug: manifest.ref.slug };
      const base = {
        ref,
        sourcePath: toPosix(String(manifest.sourcePath ?? '')),
        destinationPath,
      };
      if (!isInside(destinationRoot, destinationPath)) continue;
      const inspected = await inspectDestination(destinationRoot, relPath);
      if (!inspected.ok) {
        entries.push({ ...base, action: 'conflict', previousDigest: manifest.digest, reason: inspected.reason });
        continue;
      }
      if (!inspected.exists) continue; // target already gone; nothing to report
      const stillExistsUntagged =
        target === 'skill' && recordsByKey.has(`${ref.category}/${ref.slug}`) && !isSkillPrompt(recordsByKey.get(`${ref.category}/${ref.slug}`));
      const goneReason = stillExistsUntagged
        ? '提示词不再带 skill 标签，保留现有目标文件（不自动删除）'
        : '源提示词已不在仓库中，保留现有目标文件（不自动删除）';
      if (!clean) {
        entries.push({
          ...base,
          action: 'conflict',
          previousDigest: manifest.digest,
          reason: goneReason,
        });
        continue;
      }
      const currentContent = await readFile(destinationPath, 'utf8');
      const currentDigest = sha256Digest(currentContent);
      if (!hasFaMarker(currentContent, target, ref)) {
        entries.push({
          ...base,
          action: 'conflict',
          previousDigest: manifest.digest,
          reason: '目标文件缺少对应 FA 管理标记，保留原文件（不自动删除）',
        });
        continue;
      }
      if (typeof manifest.digest !== 'string' || currentDigest !== manifest.digest) {
        entries.push({
          ...base,
          action: 'conflict',
          previousDigest: manifest.digest,
          reason: '目标文件在上次同步后被修改，保留原文件（不自动删除）',
        });
        continue;
      }
      entries.push({
        ...base,
        action: 'remove',
        previousDigest: manifest.digest,
        reason: stillExistsUntagged ? '提示词已不再带 skill 标签，清理受管文件' : '源提示词已移除，清理受管文件',
      });
    }

    entries.sort((a, b) => (a.destinationPath < b.destinationPath ? -1 : a.destinationPath > b.destinationPath ? 1 : 0));

    return {
      target,
      repositoryRoot,
      destinationRoot,
      dryRun,
      clean,
      allManaged,
      prefix,
      entries,
      collisions: [...collidingPaths],
      orphanRelPaths,
    };
  }

  async function apply(plan) {
    if (!plan || plan.target !== target) {
      throw new SyncError('INVALID_INPUT', '同步计划与目标不匹配');
    }
    const destinationRoot = path.resolve(plan.destinationRoot);
    const repositoryRoot = path.resolve(plan.repositoryRoot);
    const dryRun = plan.dryRun !== false;
    const clean = plan.clean === true;
    const allManaged = clean && plan.allManaged === true;
    const prefix = normalizePrefix(plan.prefix);
    const entries = plan.entries.map((entry) => ({ ...entry }));

    if (dryRun) {
      return { target, destinationRoot, dryRun: true, applied: false, entries };
    }
    if (Array.isArray(plan.collisions) && plan.collisions.length > 0) {
      // Mapping collision blocks the whole run: nothing is written or deleted.
      return { target, destinationRoot, dryRun: false, applied: false, entries, blocked: true };
    }

    const status = await readSyncStatusTolerant(repositoryRoot);
    const manifestFiles = manifestFilesFor(target, status?.targets?.[target], destinationRoot, prefix);

    const destStat = await lstatOrNull(destinationRoot);
    if (destStat !== null && destStat.isSymbolicLink()) {
      throw new SyncError('CONFLICT', `同步目标目录是链接，拒绝使用: ${destinationRoot}`);
    }
    await assertSafeDestinationChain(target, destinationRoot);

    for (const entry of entries) {
      if (entry.action !== 'create' && entry.action !== 'update' && entry.action !== 'remove') continue;
      const relPath = managedRelPath(target, destinationRoot, entry, prefix);
      if (relPath === null) {
        const wasRemove = entry.action === 'remove';
        entry.action = 'conflict';
        entry.reason = wasRemove
          ? '目标相对路径与提示词身份不匹配或越界，已阻止清理'
          : '目标相对路径与提示词身份不匹配或越界，已阻止写入';
        continue;
      }
      try {
        const inspected = await inspectDestination(destinationRoot, relPath);
        if (!inspected.ok) throw new SyncError('CONFLICT', inspected.reason);

        if (entry.action === 'create') {
          // Create the destination root lazily so a run with only conflicts
          // never touches the filesystem.
          if ((await lstatOrNull(destinationRoot)) === null) {
            await mkdirDestinationRoot(destinationRoot);
            await assertSafeDestinationChain(target, destinationRoot);
          }
          const parentRel = toPosix(path.dirname(relPath));
          if (parentRel !== '.') await ensureDirChain(destinationRoot, parentRel);
          if (inspected.exists) throw new SyncError('CONFLICT', '目标在写入前出现，保留原文件');
          const record = await findRecord(repositoryRoot, entry.ref);
          if (record === null) throw new SyncError('CONFLICT', '源提示词已不存在');
          const conversion = convertPrompt(record, target, { prefix });
          if (conversion.digest !== entry.sourceDigest) {
            throw new SyncError('CONFLICT', '源提示词在计划后发生变化，请重新运行同步');
          }
          const handle = await open(entry.destinationPath, 'wx');
          try {
            await handle.writeFile(conversion.content, 'utf8');
          } finally {
            await handle.close();
          }
        } else if (entry.action === 'update') {
          if (!inspected.exists) throw new SyncError('CONFLICT', '目标在写入前被移除');
          const currentContent = await readFile(entry.destinationPath, 'utf8');
          const currentDigest = sha256Digest(currentContent);
          if (!hasFaMarker(currentContent, target, entry.ref)) {
            throw new SyncError('CONFLICT', '目标文件缺少对应 FA 管理标记，保留原文件');
          }
          if (typeof entry.previousDigest !== 'string' || currentDigest !== entry.previousDigest) {
            throw new SyncError('CONFLICT', '目标文件在计划后被修改，保留原文件');
          }
          // The fresh manifest must still record exactly the digest the plan
          // was built against; a manifest removed or edited after planning
          // never authorises an overwrite.
          const manifestRecord = manifestFiles[relPath];
          if (!manifestRecord || typeof manifestRecord.digest !== 'string') {
            throw new SyncError('CONFLICT', '同步清单已无对应记录，保留原文件');
          }
          if (manifestRecord.digest !== entry.previousDigest) {
            throw new SyncError('CONFLICT', '同步清单在计划后发生变化，请重新运行同步');
          }
          const record = await findRecord(repositoryRoot, entry.ref);
          if (record === null) throw new SyncError('CONFLICT', '源提示词已不存在');
          const conversion = convertPrompt(record, target, { prefix });
          if (conversion.digest !== entry.sourceDigest) {
            throw new SyncError('CONFLICT', '源提示词在计划后发生变化，请重新运行同步');
          }
          await writeAtomicNoFollow(entry.destinationPath, conversion.content);
        } else if (entry.action === 'remove') {
          // Re-verify everything right before deleting: for orphan cleaning the
          // source must still be gone; in both modes the manifest record must be
          // unchanged and the file must still be an unlinked regular file with
          // our marker and the recorded digest. allManaged rollback deletes
          // verified managed files even while their source prompt still exists.
          if (!allManaged) {
            const record = await findRecord(repositoryRoot, entry.ref);
            if (record !== null && !(target === 'skill' && !isSkillPrompt(record))) {
              throw new SyncError('CONFLICT', '源提示词重新出现，取消清理');
            }
          }
          const manifestRecord = manifestFiles[relPath];
          if (!manifestRecord || typeof manifestRecord.digest !== 'string') {
            throw new SyncError('CONFLICT', '同步清单已无对应记录，保留原文件');
          }
          if (typeof entry.previousDigest !== 'string' || manifestRecord.digest !== entry.previousDigest) {
            throw new SyncError('CONFLICT', '同步清单在计划后发生变化，请重新运行同步');
          }
          if (!inspected.exists) continue; // already gone; record is dropped below without touching other entries
          const currentContent = await readFile(entry.destinationPath, 'utf8');
          const currentDigest = sha256Digest(currentContent);
          if (!hasFaMarker(currentContent, target, entry.ref)) {
            throw new SyncError('CONFLICT', '目标文件缺少对应 FA 管理标记，保留原文件');
          }
          if (currentDigest !== entry.previousDigest) {
            throw new SyncError('CONFLICT', '目标文件在计划后被修改，保留原文件');
          }
          await unlink(entry.destinationPath);
        }
      } catch (error) {
        entry.action = 'conflict';
        entry.reason = error instanceof Error ? error.message : String(error);
      }
    }

    const now = new Date().toISOString();
    for (const entry of entries) {
      const relPath = managedRelPath(target, destinationRoot, entry, prefix);
      if (relPath === null) continue;
      if (entry.action === 'create' || entry.action === 'update' || entry.action === 'unchanged') {
        manifestFiles[relPath] = {
          ref: { category: entry.ref.category, slug: entry.ref.slug },
          sourcePath: entry.sourcePath,
          digest: entry.sourceDigest,
          syncedAt: now,
        };
      }
    }
    if (clean && Array.isArray(plan.orphanRelPaths)) {
      for (const relPath of plan.orphanRelPaths) {
        const blocked = entries.some((entry) => {
          if (entry.action !== 'conflict') return false;
          try {
            return targetRelativePath(target, entry.ref, { prefix }) === relPath;
          } catch {
            return false;
          }
        });
        if (!blocked) delete manifestFiles[relPath];
      }
    }

    const fresh = await readSyncStatusTolerant(repositoryRoot);
    const nextStatus = fresh && typeof fresh === 'object' ? fresh : { version: SYNC_STATUS_VERSION };
    nextStatus.version = SYNC_STATUS_VERSION;
    nextStatus.targets = nextStatus.targets && typeof nextStatus.targets === 'object' ? nextStatus.targets : {};
    nextStatus.targets[target] = nextTargetState(
      target,
      fresh?.targets?.[target],
      destinationRoot,
      prefix,
      manifestFiles,
      now,
    );
    await writeSyncStatus(repositoryRoot, nextStatus);

    return {
      target,
      destinationRoot,
      dryRun: false,
      applied: true,
      entries,
      blocked: false,
    };
  }

  return { target, plan, apply };
}

async function findRecord(repositoryRoot, ref) {
  const repo = openRepo(repositoryRoot);
  const records = await repo.list();
  return (
    records.find(
      (record) => record.ref?.category === ref.category && record.ref?.slug === ref.slug,
    ) ?? null
  );
}

/**
 * Plan + (optionally) apply one sync run and record its outcome in
 * <repositoryRoot>/.fa-sync.json for read-only workbench summaries.
 *
 * Options (all optional except target / repositoryRoot):
 *   - dryRun (default true): plan only; writes nothing, not even the manifest
 *   - destinationRoot: explicit destination; when omitted, derived through
 *     defaultDestinationRoot(target, { home, projectRoot, prefix })
 *   - prefix: namespace prefix (default "fa")
 *   - clean: allow removing verified managed files whose source prompt is gone
 *   - projectRoot / home: used for the default destination
 */
export async function runSync({
  target,
  repositoryRoot,
  destinationRoot,
  dryRun = true,
  prefix,
  clean = false,
  allManaged = false,
  projectRoot,
  home,
} = {}) {
  if (!isSupportedTarget(target)) throw unsupportedTarget(target);
  const ns = normalizePrefix(prefix);
  if (typeof repositoryRoot !== 'string' || repositoryRoot.trim() === '') {
    throw new SyncError('INVALID_INPUT', '缺少仓库根目录 repositoryRoot');
  }
  const root = path.resolve(repositoryRoot);
  const dest =
    typeof destinationRoot === 'string' && destinationRoot.trim() !== ''
      ? path.resolve(destinationRoot)
      : defaultDestinationRoot(target, { home, projectRoot, prefix: ns });
  const cleanOn = clean === true;
  const allManagedOn = cleanOn && allManaged === true;
  const startedAt = new Date().toISOString();
  const adapter = createSyncAdapter(target);

  // Any thrown error (linked destination chain, linked manifest, unreadable
  // repository) leaves both the targets and the manifest untouched.
  const plan = await adapter.plan({
    target,
    repositoryRoot: root,
    destinationRoot: dest,
    dryRun,
    prefix: ns,
    clean: cleanOn,
    allManaged: allManagedOn,
  });
  const result = await adapter.apply(plan);

  if (!dryRun) {
    await recordRun(root, {
      target,
      destinationRoot: dest,
      prefix: ns,
      clean: cleanOn,
      allManaged: allManagedOn,
      dryRun,
      startedAt,
      finishedAt: new Date().toISOString(),
      applied: result.applied === true,
      blocked: result.blocked === true,
      entries: result.entries,
    });
  }
  return result;
}

async function recordRun(root, run) {
  const finishedAt = run.finishedAt;
  const entries = run.entries.map(publicEntry);
  const counts = summarizeCounts(entries);
  const status = run.error
    ? 'error'
    : counts.conflict > 0 || run.blocked
      ? 'conflict'
      : 'ok';
  const existing = await readSyncStatusTolerant(root);
  const next = existing && typeof existing === 'object' ? existing : {};
  next.version = SYNC_STATUS_VERSION;
  next.updatedAt = finishedAt;
  next.lastRun = {
    target: run.target,
    destinationRoot: run.destinationRoot,
    prefix: run.prefix,
    clean: run.clean === true,
    ...(run.allManaged === true ? { allManaged: true } : {}),
    mode: run.dryRun ? 'dry-run' : 'apply',
    dryRun: run.dryRun === true,
    startedAt: run.startedAt,
    finishedAt,
    status,
    applied: run.applied === true,
    ...(run.blocked ? { blocked: true } : {}),
    ...(run.error ? { error: run.error } : {}),
    counts,
    entries,
  };
  if (!next.targets || typeof next.targets !== 'object') next.targets = {};
  await writeSyncStatus(root, next);
}
