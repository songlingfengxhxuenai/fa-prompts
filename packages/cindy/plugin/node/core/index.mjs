import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { TextDecoder } from 'node:util';

export const FA_EXPORT_FORMAT = 'fa-prompts-export';
export const FA_EXPORT_VERSION = 1;

export class FaError extends Error {
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? {} : { cause: options.cause });
    this.name = 'FaError';
    this.code = code;
    if (options.details !== undefined) {
      this.details = options.details;
    }
  }
}

function fail(code, message, details) {
  throw new FaError(code, message, details === undefined ? undefined : { details });
}

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function compareStrings(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function makeIssue(severity, code, message, extra = {}) {
  const issue = { severity, code, message };
  if (extra.path !== undefined) issue.path = extra.path;
  if (extra.field !== undefined) issue.field = extra.field;
  return issue;
}

function hashBuffer(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

function revisionOf(buffer) {
  return `sha256:${hashBuffer(buffer)}`;
}

// ---------------------------------------------------------------------------
// Safe YAML subset parser
// ---------------------------------------------------------------------------

class YamlError extends Error {
  constructor(message, code = 'INVALID_YAML', line) {
    super(line === undefined ? message : `line ${line}: ${message}`);
    this.name = 'YamlError';
    this.code = code;
    this.line = line;
  }
}

function stripInlineComment(text) {
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote === "'") {
      if (ch === "'") {
        if (text[i + 1] === "'") i += 1;
        else quote = null;
      }
    } else if (quote === '"') {
      if (ch === '\\') i += 1;
      else if (ch === '"') quote = null;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === '#' && (i === 0 || /\s/.test(text[i - 1]))) {
      return text.slice(0, i);
    }
  }
  return text;
}

function plainScalar(text) {
  if (/^(?:true|True|TRUE)$/.test(text)) return true;
  if (/^(?:false|False|FALSE)$/.test(text)) return false;
  if (/^(?:null|Null|NULL|~)$/.test(text)) return null;
  return text;
}

function looksLikeMappingEntry(text) {
  return /^[A-Za-z_][A-Za-z0-9_-]*\s*:(?=\s|$)/.test(text);
}

class SafeYamlParser {
  constructor(text) {
    const normalized = text.endsWith('\n') ? text.slice(0, -1) : text;
    this.lines = normalized === '' ? [] : normalized.split('\n');
    this.i = 0;
  }

  fail(message, code = 'INVALID_YAML', idx = this.i) {
    throw new YamlError(message, code, idx + 1);
  }

  indentOf(idx) {
    const line = this.lines[idx];
    let n = 0;
    while (n < line.length && line[n] === ' ') n += 1;
    if (line[n] === '\t') this.fail('tabs are not allowed in indentation', 'INVALID_YAML', idx);
    return n;
  }

  skipIgnorable() {
    while (this.i < this.lines.length) {
      const trimmed = this.lines[this.i].trim();
      if (trimmed === '' || trimmed.startsWith('#')) {
        this.i += 1;
      } else {
        break;
      }
    }
  }

  nextSignificantIndex(from) {
    let j = from;
    while (j < this.lines.length) {
      const trimmed = this.lines[j].trim();
      if (trimmed === '' || trimmed.startsWith('#')) j += 1;
      else break;
    }
    return j;
  }

  parse() {
    this.skipIgnorable();
    if (this.i >= this.lines.length) return Object.create(null);
    const indent = this.indentOf(this.i);
    if (indent !== 0) this.fail('top-level mapping must start at column 0');
    const content = this.lines[this.i].slice(indent);
    if (content === '-' || content.startsWith('- ')) this.fail('top-level document must be a mapping');
    const result = this.parseMapping(0);
    this.skipIgnorable();
    if (this.i < this.lines.length) this.fail('unexpected content');
    return result;
  }

  parseMapping(indent) {
    const obj = Object.create(null);
    const keys = new Set();
    while (true) {
      this.skipIgnorable();
      if (this.i >= this.lines.length) break;
      const ind = this.indentOf(this.i);
      if (ind < indent) break;
      if (ind > indent) this.fail('unexpected indentation');
      const content = this.lines[this.i].slice(ind);
      if (content === '---' || content === '...') {
        this.fail('multi-document markers are not supported', 'UNSUPPORTED_YAML');
      }
      if (content === '-' || content.startsWith('- ')) break;
      this.parseMappingEntryInto(obj, keys, content, indent, this.i);
    }
    return obj;
  }

  parseMappingEntryInto(obj, keys, content, indent, lineIdx) {
    const { key, rest } = this.splitKeyValue(content, lineIdx);
    if (keys.has(key)) this.fail(`duplicate key "${key}"`, 'INVALID_YAML', lineIdx);
    keys.add(key);
    const value = this.parseValueAfterColon(rest, indent, lineIdx, key);
    obj[key] = value;
  }

  splitKeyValue(content, lineIdx) {
    const colon = content.indexOf(':');
    if (colon <= 0) this.fail('expected "key: value"', 'INVALID_YAML', lineIdx);
    const key = content.slice(0, colon).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(key)) {
      this.fail(`unsupported mapping key "${key}"`, 'UNSUPPORTED_YAML', lineIdx);
    }
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      this.fail(`reserved key "${key}"`, 'UNSUPPORTED_YAML', lineIdx);
    }
    const rest = content.slice(colon + 1);
    if (rest !== '' && rest[0] !== ' ' && rest[0] !== '\t') {
      this.fail('expected a space after ":"', 'INVALID_YAML', lineIdx);
    }
    return { key, rest };
  }

  parseValueAfterColon(rest, lineIndent, lineIdx, key) {
    const cleaned = stripInlineComment(rest).trim();
    if (cleaned === '') {
      const next = this.nextSignificantIndex(lineIdx + 1);
      if (next >= this.lines.length) {
        this.i = lineIdx + 1;
        return null;
      }
      const nextIndent = this.indentOf(next);
      const nextContent = this.lines[next].slice(nextIndent);
      const isSequence = nextContent === '-' || nextContent.startsWith('- ');
      if (isSequence && nextIndent >= lineIndent) {
        this.i = next;
        return this.parseSequence(nextIndent);
      }
      if (nextIndent > lineIndent) {
        this.i = next;
        return this.parseMapping(nextIndent);
      }
      this.i = lineIdx + 1;
      return null;
    }
    if (/^[|>][+-]?$/.test(cleaned)) {
      return this.parseBlockScalar(cleaned, lineIndent, lineIdx);
    }
    this.i = lineIdx + 1;
    return this.parseInlineValue(cleaned, lineIdx, key);
  }

  parseSequence(indent) {
    const arr = [];
    while (true) {
      this.skipIgnorable();
      if (this.i >= this.lines.length) break;
      const ind = this.indentOf(this.i);
      if (ind < indent) break;
      if (ind > indent) this.fail('unexpected indentation in sequence');
      const lineIdx = this.i;
      const content = this.lines[lineIdx].slice(ind);
      if (content === '---' || content === '...') {
        this.fail('multi-document markers are not supported', 'UNSUPPORTED_YAML');
      }
      if (!(content === '-' || content.startsWith('- '))) break;

      const afterDash = content.slice(1);
      const cleanedAfter = stripInlineComment(afterDash).trim();
      if (cleanedAfter === '') {
        this.i = lineIdx + 1;
        const next = this.nextSignificantIndex(this.i);
        if (next < this.lines.length) {
          const nextIndent = this.indentOf(next);
          if (nextIndent > ind) {
            const nextContent = this.lines[next].slice(nextIndent);
            this.i = next;
            if (nextContent === '-' || nextContent.startsWith('- ')) {
              arr.push(this.parseSequence(nextIndent));
            } else {
              arr.push(this.parseMapping(nextIndent));
            }
            continue;
          }
        }
        arr.push(null);
        continue;
      }

      let spaces = 0;
      while (spaces < afterDash.length && afterDash[spaces] === ' ') spaces += 1;
      if (spaces === 0) this.fail('expected a space after "-"', 'INVALID_YAML', lineIdx);
      const itemText = afterDash.slice(spaces);
      const itemIndent = ind + 1 + spaces;
      const itemCleaned = stripInlineComment(itemText).trim();

      if (/^[|>][+-]?$/.test(itemCleaned)) {
        arr.push(this.parseBlockScalar(itemCleaned, ind, lineIdx));
        continue;
      }
      if (looksLikeMappingEntry(itemCleaned)) {
        arr.push(this.parseSequenceMappingItem(itemIndent, itemText, lineIdx));
        continue;
      }
      this.i = lineIdx + 1;
      arr.push(this.parseInlineValue(itemCleaned, lineIdx, 'sequence item'));
    }
    return arr;
  }

  parseSequenceMappingItem(itemIndent, itemText, lineIdx) {
    const obj = Object.create(null);
    const keys = new Set();
    this.i = lineIdx;
    this.parseMappingEntryInto(obj, keys, itemText, itemIndent, lineIdx);
    while (true) {
      this.skipIgnorable();
      if (this.i >= this.lines.length) break;
      const ind = this.indentOf(this.i);
      if (ind < itemIndent) break;
      if (ind > itemIndent) this.fail('unexpected indentation in sequence item');
      const content = this.lines[this.i].slice(ind);
      if (content === '-' || content.startsWith('- ')) break;
      this.parseMappingEntryInto(obj, keys, content, itemIndent, this.i);
    }
    return obj;
  }

  parseBlockScalar(header, baseIndent, headerIdx) {
    const match = /^([|>])([+-]?)$/.exec(header);
    if (!match) this.fail('unsupported block scalar header', 'UNSUPPORTED_YAML', headerIdx);
    const style = match[1];
    const chomp = match[2];
    let j = headerIdx + 1;
    const raw = [];
    let blockIndent = null;
    while (j < this.lines.length) {
      const line = this.lines[j];
      if (line.trim() === '') {
        raw.push('');
        j += 1;
        continue;
      }
      const ind = this.indentOf(j);
      if (ind <= baseIndent) break;
      if (blockIndent === null) blockIndent = ind;
      if (ind < blockIndent) this.fail('inconsistent indentation in block scalar', 'INVALID_YAML', j);
      raw.push(line.slice(blockIndent));
      j += 1;
    }
    this.i = j;

    let text;
    if (style === '|') {
      text = raw.join('\n');
    } else {
      let folded = '';
      let prevText = false;
      for (const line of raw) {
        if (line === '') {
          folded += '\n';
          prevText = false;
        } else {
          if (prevText) folded += ' ';
          folded += line;
          prevText = true;
        }
      }
      text = folded;
    }
    if (raw.length > 0) text += '\n';
    if (chomp === '-') return text.replace(/\n+$/, '');
    if (chomp === '+') return text;
    const stripped = text.replace(/\n+$/, '');
    return stripped === '' ? '' : `${stripped}\n`;
  }

  parseInlineValue(raw, lineIdx, context) {
    const text = stripInlineComment(raw).trim();
    if (text === '') return null;
    const first = text[0];
    if (first === '&' || first === '*' || first === '!') {
      this.fail('anchors, aliases and custom tags are not supported', 'UNSUPPORTED_YAML', lineIdx);
    }
    if (first === '[') return this.parseFlowSequence(text, lineIdx);
    if (first === '{') this.fail('flow mappings are not supported', 'UNSUPPORTED_YAML', lineIdx);
    if (first === "'") return this.parseQuoted(text, lineIdx, "'");
    if (first === '"') return this.parseQuoted(text, lineIdx, '"');
    if (first === '@' || first === '`') {
      this.fail(`reserved indicator "${first}" is not supported`, 'UNSUPPORTED_YAML', lineIdx);
    }
    if (first === '|' || first === '>') {
      this.fail(`block scalar is not allowed as ${context} value`, 'INVALID_YAML', lineIdx);
    }
    if (text.includes(': ')) this.fail('plain scalar cannot contain ": "', 'INVALID_YAML', lineIdx);
    return plainScalar(text);
  }

  parseScalarToken(token, lineIdx) {
    if (token === '') this.fail('empty sequence item', 'INVALID_YAML', lineIdx);
    const first = token[0];
    if (first === '&' || first === '*' || first === '!') {
      this.fail('anchors, aliases and custom tags are not supported', 'UNSUPPORTED_YAML', lineIdx);
    }
    if (first === '[' || first === '{') {
      this.fail('nested flow collections are not supported', 'UNSUPPORTED_YAML', lineIdx);
    }
    if (first === "'") return this.parseQuoted(token, lineIdx, "'");
    if (first === '"') return this.parseQuoted(token, lineIdx, '"');
    if (token.includes(': ')) this.fail('plain scalar cannot contain ": "', 'INVALID_YAML', lineIdx);
    return plainScalar(token);
  }

  parseFlowSequence(text, lineIdx) {
    let close = -1;
    let quote = null;
    for (let i = 1; i < text.length; i += 1) {
      const ch = text[i];
      if (quote === "'") {
        if (ch === "'") {
          if (text[i + 1] === "'") i += 1;
          else quote = null;
        }
      } else if (quote === '"') {
        if (ch === '\\') i += 1;
        else if (ch === '"') quote = null;
      } else if (ch === "'" || ch === '"') {
        quote = ch;
      } else if (ch === ']') {
        close = i;
        break;
      } else if (ch === '[' || ch === '{') {
        this.fail('nested flow collections are not supported', 'UNSUPPORTED_YAML', lineIdx);
      }
    }
    if (close === -1) this.fail('unterminated flow sequence', 'INVALID_YAML', lineIdx);
    if (text.slice(close + 1).trim() !== '') this.fail('unexpected text after flow sequence', 'INVALID_YAML', lineIdx);

    const inner = text.slice(1, close).trim();
    if (inner === '') return [];
    const parts = [];
    let start = 0;
    quote = null;
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (quote === "'") {
        if (ch === "'") {
          if (inner[i + 1] === "'") i += 1;
          else quote = null;
        }
      } else if (quote === '"') {
        if (ch === '\\') i += 1;
        else if (ch === '"') quote = null;
      } else if (ch === "'" || ch === '"') {
        quote = ch;
      } else if (ch === ',') {
        parts.push(inner.slice(start, i));
        start = i + 1;
      } else if (ch === '[' || ch === '{') {
        this.fail('nested flow collections are not supported', 'UNSUPPORTED_YAML', lineIdx);
      }
    }
    if (quote !== null) this.fail('unterminated quoted string in flow sequence', 'INVALID_YAML', lineIdx);
    parts.push(inner.slice(start));
    return parts.map((part) => this.parseScalarToken(part.trim(), lineIdx));
  }

  parseQuoted(text, lineIdx, quote) {
    let i = 1;
    let out = '';
    let closed = false;
    while (i < text.length) {
      const ch = text[i];
      if (quote === "'") {
        if (ch === "'") {
          if (text[i + 1] === "'") {
            out += "'";
            i += 2;
          } else {
            i += 1;
            closed = true;
            break;
          }
        } else {
          out += ch;
          i += 1;
        }
      } else if (ch === '"') {
        i += 1;
        closed = true;
        break;
      } else if (ch === '\\') {
        const esc = text[i + 1];
        if (esc === undefined) this.fail('unterminated escape sequence', 'INVALID_YAML', lineIdx);
        i += 2;
        switch (esc) {
          case '"': out += '"'; break;
          case '\\': out += '\\'; break;
          case '/': out += '/'; break;
          case '0': out += '\0'; break;
          case 'a': out += '\x07'; break;
          case 'b': out += '\b'; break;
          case 't': out += '\t'; break;
          case 'n': out += '\n'; break;
          case 'v': out += '\v'; break;
          case 'f': out += '\f'; break;
          case 'r': out += '\r'; break;
          case 'e': out += '\x1b'; break;
          case ' ': out += ' '; break;
          case 'N': out += '\u0085'; break;
          case '_': out += '\u00a0'; break;
          case 'L': out += '\u2028'; break;
          case 'P': out += '\u2029'; break;
          case 'x': {
            const hex = text.slice(i, i + 2);
            if (!/^[0-9A-Fa-f]{2}$/.test(hex)) this.fail('invalid \\x escape', 'INVALID_YAML', lineIdx);
            out += String.fromCharCode(parseInt(hex, 16));
            i += 2;
            break;
          }
          case 'u': {
            const hex = text.slice(i, i + 4);
            if (!/^[0-9A-Fa-f]{4}$/.test(hex)) this.fail('invalid \\u escape', 'INVALID_YAML', lineIdx);
            out += String.fromCharCode(parseInt(hex, 16));
            i += 4;
            break;
          }
          case 'U': {
            const hex = text.slice(i, i + 8);
            if (!/^[0-9A-Fa-f]{8}$/.test(hex)) this.fail('invalid \\U escape', 'INVALID_YAML', lineIdx);
            const codePoint = parseInt(hex, 16);
            if (codePoint > 0x10ffff) this.fail('invalid Unicode code point', 'INVALID_YAML', lineIdx);
            out += String.fromCodePoint(codePoint);
            i += 8;
            break;
          }
          default:
            this.fail(`unsupported escape "\\${esc}"`, 'UNSUPPORTED_YAML', lineIdx);
        }
      } else {
        out += ch;
        i += 1;
      }
    }
    if (!closed) this.fail('unterminated quoted string', 'INVALID_YAML', lineIdx);
    if (text.slice(i).trim() !== '') this.fail('unexpected text after quoted scalar', 'INVALID_YAML', lineIdx);
    return out;
  }
}

// ---------------------------------------------------------------------------
// Template variables and rendering
// ---------------------------------------------------------------------------

const PLACEHOLDER_RE = /\{\{([^{}]*)\}\}/g;

export function variables(body) {
  if (typeof body !== 'string') fail('INVALID_INPUT', 'body must be a string');
  const seen = new Set();
  const result = [];
  for (const match of body.matchAll(PLACEHOLDER_RE)) {
    const name = match[1].split(':', 1)[0].trim();
    if (name === '' || seen.has(name)) continue;
    seen.add(name);
    result.push(name);
  }
  return result;
}

function extractVariables(body) {
  return variables(body);
}

function specEqual(a, b) {
  return (
    a.name === b.name &&
    a.label === b.label &&
    a.description === b.description &&
    a.required === b.required &&
    a.defaultValue === b.defaultValue
  );
}

function normalizeVariableSpecs(rawList, pathLabel, fieldPrefix) {
  const issues = [];
  const specs = [];
  const byName = new Map();
  for (let idx = 0; idx < rawList.length; idx += 1) {
    const item = rawList[idx];
    const field = `${fieldPrefix}[${idx}]`;
    const push = (severity, code, message, f = field) => {
      issues.push(makeIssue(severity, code, message, { path: pathLabel, field: f }));
    };
    if (!isPlainObject(item)) {
      push('error', 'INVALID_FIELD', `${field} must be a mapping`);
      continue;
    }
    for (const key of Object.keys(item)) {
      if (!VARIABLE_FIELDS.has(key)) {
        push('error', 'UNKNOWN_FIELD', `unknown variable field "${key}"`, `${field}.${key}`);
      }
    }
    if (typeof item.name !== 'string' || item.name.trim() === '') {
      push('error', 'MISSING_FIELD', `${field}.name must be a non-empty string`, `${field}.name`);
      continue;
    }
    const name = item.name.trim();
    const spec = { name };
    if (item.label !== undefined && item.label !== null) {
      if (typeof item.label !== 'string') {
        push('error', 'INVALID_FIELD', `${field}.label must be a string`, `${field}.label`);
      } else {
        spec.label = item.label;
      }
    }
    if (item.description !== undefined && item.description !== null) {
      if (typeof item.description !== 'string') {
        push('error', 'INVALID_FIELD', `${field}.description must be a string`, `${field}.description`);
      } else {
        spec.description = item.description;
      }
    }
    if (item.required !== undefined && item.required !== null) {
      if (typeof item.required !== 'boolean') {
        push('error', 'INVALID_FIELD', `${field}.required must be a boolean`, `${field}.required`);
      } else {
        spec.required = item.required;
      }
    }
    if (item.defaultValue !== undefined && item.defaultValue !== null) {
      if (typeof item.defaultValue !== 'string') {
        push('error', 'INVALID_FIELD', `${field}.defaultValue must be a string`, `${field}.defaultValue`);
      } else {
        spec.defaultValue = item.defaultValue;
      }
    }
    if (byName.has(name)) {
      const existing = byName.get(name);
      if (specEqual(existing, spec)) {
        push(
          'warning',
          'DUPLICATE_VARIABLE_DECLARATION',
          `variable "${name}" is declared more than once with identical metadata`,
          `${field}.name`,
        );
      } else {
        push('error', 'VARIABLE_DECLARATION_CONFLICT', `variable "${name}" has conflicting declarations`, `${field}.name`);
      }
      continue;
    }
    byName.set(name, spec);
    specs.push(spec);
  }
  return { specs, issues };
}

function resolveRenderSpecs(rawSpecs) {
  let list;
  if (rawSpecs === undefined || rawSpecs === null) list = [];
  else if (Array.isArray(rawSpecs)) list = rawSpecs;
  else if (isPlainObject(rawSpecs) && Array.isArray(rawSpecs.variables)) list = rawSpecs.variables;
  else fail('INVALID_INPUT', 'variable specs must be an array or an object with a variables array');

  const normalized = normalizeVariableSpecs(list, undefined, 'variables');
  const errors = normalized.issues.filter((issue) => issue.severity === 'error');
  if (errors.length > 0) {
    fail('VALIDATION_FAILED', errors[0].message, { issues: normalized.issues });
  }
  return normalized.specs;
}

/** Resolve metadata once. The first inline default wins over YAML. */
export function templateSpecs(body, rawSpecs) {
  const names = variables(body);
  const specs = new Map(resolveRenderSpecs(rawSpecs).map(spec => [spec.name, spec]));
  const defaults = new Map();
  for (const [, raw] of body.matchAll(PLACEHOLDER_RE)) {
    const colon = raw.indexOf(':');
    if (colon < 0) continue;
    const name = raw.slice(0, colon).trim();
    if (!defaults.has(name)) defaults.set(name, raw.slice(colon + 1).trim());
  }
  return names.map(name => {
    const spec = specs.get(name);
    const defaultValue = defaults.get(name) ?? spec?.defaultValue ??
      (name === 'DATE' ? new Date().toISOString().slice(0, 10) : undefined);
    return defaultValue === undefined
      ? { ...spec, name, required: spec?.required !== false }
      : { ...spec, name, required: false, defaultValue };
  });
}

export function render(body, values, rawSpecs) {
  if (typeof body !== 'string') fail('INVALID_INPUT', 'body must be a string');
  if (values === undefined || values === null) values = {};
  if (!isPlainObject(values)) fail('INVALID_INPUT', 'values must be an object');

  const resolved = new Map();
  for (const spec of templateSpecs(body, rawSpecs)) {
    const { name } = spec;
    const required = spec?.required !== false;
    const hasOwn = Object.prototype.hasOwnProperty.call(values, name);
    const rawValue = hasOwn ? values[name] : undefined;
    if (rawValue !== undefined && rawValue !== null && typeof rawValue !== 'string') {
      fail('INVALID_INPUT', `value for variable "${name}" must be a string`);
    }
    const isMissing = rawValue === undefined || rawValue === null;
    const isBlank = typeof rawValue === 'string' && rawValue.trim() === '';
    if (required && (isMissing || isBlank)) {
      fail('VALIDATION_FAILED', `missing required variable "${name}"`, {
        variable: name,
        reason: isMissing ? 'missing' : 'blank',
      });
    }
    if (isMissing) {
      resolved.set(name, spec?.defaultValue ?? '');
    } else {
      resolved.set(name, rawValue);
    }
  }

  return body.replace(PLACEHOLDER_RE, (full, rawName) => {
    const name = rawName.split(':', 1)[0].trim();
    if (name === '' || !resolved.has(name)) return full;
    return resolved.get(name);
  });
}

// ---------------------------------------------------------------------------
// Validation and frontmatter handling
// ---------------------------------------------------------------------------

const FRONTMATTER_FIELDS = new Set([
  'title',
  'slug',
  'category',
  'tags',
  'description',
  'pinned',
  'variables',
]);

const VARIABLE_FIELDS = new Set(['name', 'label', 'description', 'required', 'defaultValue']);

function normalizeSegment(value, label) {
  if (typeof value !== 'string') fail('INVALID_INPUT', `${label} must be a string`);
  if (value.length === 0) fail('INVALID_INPUT', `${label} must not be empty`);
  if (value !== value.trim()) fail('INVALID_INPUT', `${label} must not have leading or trailing whitespace`);
  const normalized = value.normalize('NFC');
  if (normalized === '.' || normalized === '..') fail('INVALID_INPUT', `${label} must not be "." or ".."`);
  if (normalized.startsWith('.')) fail('INVALID_INPUT', `${label} must not start with a dot`);
  if (normalized.endsWith('.') || normalized.endsWith(' ')) {
    fail('INVALID_INPUT', `${label} must not end with a dot or space`);
  }
  if (/[\/\\:*?"<>|]/.test(normalized)) {
    fail('INVALID_INPUT', `${label} must not contain /, \\, :, *, ?, ", <, > or |`);
  }
  if (/\p{Cc}/u.test(normalized)) fail('INVALID_INPUT', `${label} must not contain control characters`);
  const base = normalized.split('.')[0].toUpperCase();
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/.test(base)) {
    fail('INVALID_INPUT', `${label} "${value}" is a reserved Windows device name`);
  }
  return normalized;
}

function normalizeRef(ref) {
  if (!isPlainObject(ref)) fail('INVALID_INPUT', 'ref must be an object with category and slug');
  const category = normalizeSegment(ref.category, 'category');
  const slug = normalizeSegment(ref.slug, 'slug');
  return { category, slug };
}

function makeKey(category, slug) {
  return `${category.toLowerCase()}\u0000${slug.toLowerCase()}`;
}

function refKey(ref) {
  return makeKey(ref.category, ref.slug);
}

function normalizeFrontmatter(raw, ctx) {
  const issues = [];
  const push = (severity, code, message, field) => {
    issues.push(makeIssue(severity, code, message, { path: ctx.pathLabel, field }));
  };
  if (!isPlainObject(raw)) {
    push('error', 'INVALID_FRONTMATTER', 'frontmatter must be a mapping');
    return { frontmatter: null, issues };
  }
  for (const key of Object.keys(raw)) {
    if (!FRONTMATTER_FIELDS.has(key)) {
      push('error', 'UNKNOWN_FIELD', `unknown frontmatter field "${key}"`, key);
    }
  }

  let title = raw.title;
  if (title === undefined || title === null) {
    push('error', 'MISSING_FIELD', 'title is required', 'title');
  } else if (typeof title !== 'string' || title.trim() === '') {
    push('error', 'INVALID_FIELD', 'title must be a non-empty string', 'title');
  }

  if (raw.slug === undefined || raw.slug === null) {
    push('error', 'MISSING_FIELD', 'slug is required', 'slug');
  } else if (typeof raw.slug !== 'string') {
    push('error', 'INVALID_FIELD', 'slug must be a string', 'slug');
  } else {
    try {
      const normalized = normalizeSegment(raw.slug, 'slug');
      if (normalized !== ctx.slug) {
        push('error', 'PATH_MISMATCH', `slug "${raw.slug}" does not match path slug "${ctx.slug}"`, 'slug');
      }
    } catch (error) {
      push('error', 'INVALID_FIELD', `slug: ${error.message}`, 'slug');
    }
  }

  if (raw.category === undefined || raw.category === null) {
    push('error', 'MISSING_FIELD', 'category is required', 'category');
  } else if (typeof raw.category !== 'string') {
    push('error', 'INVALID_FIELD', 'category must be a string', 'category');
  } else {
    try {
      const normalized = normalizeSegment(raw.category, 'category');
      if (normalized !== ctx.category) {
        push(
          'error',
          'PATH_MISMATCH',
          `category "${raw.category}" does not match directory "${ctx.category}"`,
          'category',
        );
      }
    } catch (error) {
      push('error', 'INVALID_FIELD', `category: ${error.message}`, 'category');
    }
  }

  const tags = [];
  if (raw.tags !== undefined && raw.tags !== null) {
    if (!Array.isArray(raw.tags)) {
      push('error', 'INVALID_FIELD', 'tags must be an array of strings', 'tags');
    } else {
      for (let i = 0; i < raw.tags.length; i += 1) {
        const tag = raw.tags[i];
        if (typeof tag !== 'string' || tag.trim() === '') {
          push('error', 'INVALID_FIELD', `tags[${i}] must be a non-empty string`, 'tags');
        } else {
          tags.push(tag.trim());
        }
      }
    }
  }

  let description = '';
  if (raw.description !== undefined && raw.description !== null) {
    if (typeof raw.description !== 'string') {
      push('error', 'INVALID_FIELD', 'description must be a string', 'description');
    } else {
      description = raw.description;
    }
  }

  let pinned = false;
  if (raw.pinned !== undefined && raw.pinned !== null) {
    if (typeof raw.pinned !== 'boolean') {
      push('error', 'INVALID_FIELD', 'pinned must be a boolean', 'pinned');
    } else {
      pinned = raw.pinned;
    }
  }

  let variablesList = [];
  if (raw.variables !== undefined && raw.variables !== null) {
    if (!Array.isArray(raw.variables)) {
      push('error', 'INVALID_FIELD', 'variables must be an array', 'variables');
    } else {
      const normalized = normalizeVariableSpecs(raw.variables, ctx.pathLabel, 'variables');
      variablesList = normalized.specs;
      issues.push(...normalized.issues);
    }
  }

  if (issues.some((issue) => issue.severity === 'error')) {
    return { frontmatter: null, issues };
  }

  if (ctx.bodyVars !== undefined) {
    const bodySet = new Set(ctx.bodyVars);
    for (const spec of variablesList) {
      if (!bodySet.has(spec.name)) {
        issues.push(
          makeIssue(
            'warning',
            'VARIABLE_UNUSED',
            `variable "${spec.name}" is declared but not used in body`,
            { path: ctx.pathLabel, field: 'variables' },
          ),
        );
      }
    }
  }

  return {
    frontmatter: {
      title,
      slug: ctx.slug,
      category: ctx.category,
      tags,
      description,
      pinned,
      variables: variablesList,
    },
    issues,
  };
}

function splitFrontmatter(text) {
  const raw = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const open = /^---[ \t]*(\r\n|\n|\r)/.exec(raw);
  if (!open) {
    const error = new Error('file must start with a "---" frontmatter block');
    error.code = 'MISSING_FRONTMATTER';
    throw error;
  }
  const start = open[0].length;
  const rest = raw.slice(start);
  const closeRe = /^---[ \t]*(?=\r\n|\n|\r|$)/m;
  const close = closeRe.exec(rest);
  if (!close) {
    const error = new Error('frontmatter is missing the closing "---" line');
    error.code = 'MISSING_FRONTMATTER';
    throw error;
  }
  const yamlText = rest.slice(0, close.index).replace(/\r\n?/g, '\n');
  let bodyStart = start + close.index + close[0].length;
  const eol = /^(?:\r\n|\n|\r)/.exec(raw.slice(bodyStart));
  if (eol) bodyStart += eol[0].length;
  return { yamlText, body: raw.slice(bodyStart) };
}

function parsePromptFile(text, ctx) {
  let yamlText;
  let body;
  try {
    ({ yamlText, body } = splitFrontmatter(text));
  } catch (error) {
    return {
      frontmatter: null,
      body: '',
      issues: [makeIssue('error', error.code || 'MISSING_FRONTMATTER', error.message, { path: ctx.relativePath })],
    };
  }
  let raw;
  try {
    raw = new SafeYamlParser(yamlText).parse();
  } catch (error) {
    if (error instanceof YamlError) {
      return {
        frontmatter: null,
        body,
        issues: [makeIssue('error', error.code, error.message, { path: ctx.relativePath })],
      };
    }
    throw error;
  }
  let bodyVars = [];
  try {
    bodyVars = extractVariables(body);
  } catch {
    bodyVars = [];
  }
  const normalized = normalizeFrontmatter(raw, {
    category: ctx.category,
    slug: ctx.slug,
    pathLabel: ctx.relativePath,
    bodyVars,
  });
  return { frontmatter: normalized.frontmatter, body, issues: normalized.issues };
}

function quoteYamlString(value) {
  return JSON.stringify(value);
}

function serializeFrontmatter(frontmatter) {
  const lines = [
    `title: ${quoteYamlString(frontmatter.title)}`,
    `slug: ${quoteYamlString(frontmatter.slug)}`,
    `category: ${quoteYamlString(frontmatter.category)}`,
    `tags: [${frontmatter.tags.map(quoteYamlString).join(', ')}]`,
    `description: ${quoteYamlString(frontmatter.description)}`,
    `pinned: ${frontmatter.pinned ? 'true' : 'false'}`,
  ];
  if (frontmatter.variables.length === 0) {
    lines.push('variables: []');
  } else {
    lines.push('variables:');
    for (const variable of frontmatter.variables) {
      lines.push(`  - name: ${quoteYamlString(variable.name)}`);
      if (variable.label !== undefined) lines.push(`    label: ${quoteYamlString(variable.label)}`);
      if (variable.description !== undefined) {
        lines.push(`    description: ${quoteYamlString(variable.description)}`);
      }
      if (variable.required !== undefined) lines.push(`    required: ${variable.required ? 'true' : 'false'}`);
      if (variable.defaultValue !== undefined) {
        lines.push(`    defaultValue: ${quoteYamlString(variable.defaultValue)}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

function serializePrompt(frontmatter, body) {
  return `---\n${serializeFrontmatter(frontmatter)}---\n${body}`;
}

function validateDocumentShape(document, expected = {}) {
  if (!isPlainObject(document)) fail('INVALID_INPUT', 'document must be an object');
  const ref = normalizeRef(document.ref);
  if (expected.category !== undefined && ref.category !== expected.category) {
    fail('INVALID_INPUT', `ref.category "${ref.category}" does not match expected "${expected.category}"`);
  }
  if (expected.slug !== undefined && ref.slug !== expected.slug) {
    fail('INVALID_INPUT', `ref.slug "${ref.slug}" does not match expected "${expected.slug}"`);
  }
  if (typeof document.body !== 'string') fail('INVALID_INPUT', 'document.body must be a string');
  if (document.relativePath !== undefined && typeof document.relativePath !== 'string') {
    fail('INVALID_INPUT', 'document.relativePath must be a string');
  }
  const derivedPath = `${ref.category}/${ref.slug}.md`;
  if (document.relativePath !== undefined && document.relativePath !== '' && document.relativePath !== derivedPath) {
    fail('INVALID_INPUT', `document.relativePath "${document.relativePath}" does not match "${derivedPath}"`);
  }
  const bodyVars = extractVariables(document.body);
  const normalized = normalizeFrontmatter(document.frontmatter, {
    category: ref.category,
    slug: ref.slug,
    pathLabel: derivedPath,
    bodyVars,
  });
  const errors = normalized.issues.filter((issue) => issue.severity === 'error');
  if (errors.length > 0) {
    fail('VALIDATION_FAILED', `invalid prompt document: ${errors[0].message}`, { issues: normalized.issues });
  }
  return {
    document: {
      ref,
      frontmatter: normalized.frontmatter,
      body: document.body,
      relativePath: derivedPath,
    },
    issues: normalized.issues,
  };
}

function cloneFrontmatter(frontmatter) {
  return {
    title: frontmatter.title,
    slug: frontmatter.slug,
    category: frontmatter.category,
    tags: [...frontmatter.tags],
    description: frontmatter.description,
    pinned: frontmatter.pinned,
    variables: frontmatter.variables.map((variable) => ({ ...variable })),
  };
}

function toDocument(record) {
  return {
    ref: { category: record.ref.category, slug: record.ref.slug },
    frontmatter: cloneFrontmatter(record.frontmatter),
    body: record.body,
    relativePath: record.relativePath,
  };
}

// ---------------------------------------------------------------------------
// Filesystem scanning and safety
// ---------------------------------------------------------------------------

function lstatOrNull(target) {
  try {
    return lstatSync(target);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
}

function assertSafeComponent(target, label) {
  const stat = lstatOrNull(target);
  if (stat === null) return null;
  if (stat.isSymbolicLink()) fail('UNSAFE_PATH', `${label} must not be a symlink or junction: ${target}`);
  return stat;
}

function assertRootSafe(root) {
  for (let dir = path.dirname(root); dir !== path.dirname(dir); dir = path.dirname(dir)) {
    assertSafeComponent(dir, 'repository ancestor');
  }
  const stat = lstatOrNull(root);
  if (stat === null) fail('NOT_FOUND', `Repository root does not exist: ${root}`);
  if (stat.isSymbolicLink()) fail('UNSAFE_PATH', `Repository root must not be a symlink or junction: ${root}`);
  if (!stat.isDirectory()) fail('INVALID_INPUT', `Repository root is not a directory: ${root}`);
}

function resolveInside(root, ...segments) {
  const full = path.resolve(root, ...segments);
  const rel = path.relative(root, full);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
    fail('UNSAFE_PATH', 'resolved path escapes repository root');
  }
  return full;
}

function decodeUtf8(buffer) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
  return text.startsWith('\uFEFF') ? text.slice(1) : text;
}

function hashSnapshot(parts) {
  const sorted = [...parts].sort((a, b) => compareStrings(a.path, b.path));
  const digest = createHash('sha256');
  for (const part of sorted) {
    digest.update(part.path);
    digest.update('\u0000');
    digest.update(part.digest);
    digest.update('\n');
  }
  return `sha256:${digest.digest('hex')}`;
}

function scanRepo(root) {
  assertRootSafe(root);
  const issues = [];
  const records = [];
  const snapshotParts = [];

  let topEntries;
  try {
    topEntries = readdirSync(root).sort(compareStrings);
  } catch (error) {
    fail('IO_ERROR', `Cannot read repository root: ${error.message}`);
  }

  const seenCategoryLower = new Map();
  for (const name of topEntries) {
    if (name.startsWith('.')) continue;
    const full = path.join(root, name);
    let stat;
    try {
      stat = lstatSync(full);
    } catch (error) {
      issues.push(makeIssue('error', 'IO_ERROR', `Cannot stat "${name}": ${error.message}`, { path: name }));
      continue;
    }
    if (stat.isSymbolicLink()) {
      snapshotParts.push({ path: name, digest: 'symlink' });
      issues.push(makeIssue('error', 'UNSAFE_PATH', `symlink or junction is not allowed: "${name}"`, { path: name }));
      continue;
    }
    if (!stat.isDirectory()) continue;

    let category;
    try {
      category = normalizeSegment(name, 'category');
    } catch (error) {
      snapshotParts.push({ path: name, digest: 'invalid-category' });
      issues.push(makeIssue('error', 'INVALID_CATEGORY', error.message, { path: name }));
      continue;
    }
    const categoryLower = category.toLowerCase();
    if (seenCategoryLower.has(categoryLower)) {
      snapshotParts.push({ path: name, digest: 'case-collision' });
      issues.push(
        makeIssue(
          'error',
          'CASE_COLLISION',
          `category "${name}" collides with "${seenCategoryLower.get(categoryLower)}" ignoring case`,
          { path: name },
        ),
      );
      continue;
    }
    seenCategoryLower.set(categoryLower, name);
    snapshotParts.push({ path: `${name}/`, digest: 'dir' });

    let entries;
    try {
      entries = readdirSync(full).sort(compareStrings);
    } catch (error) {
      issues.push(makeIssue('error', 'IO_ERROR', `Cannot read category "${name}": ${error.message}`, { path: name }));
      continue;
    }

    const seenRefs = new Map();
    for (const entryName of entries) {
      if (entryName.startsWith('.')) continue;
      if (!/\.md$/i.test(entryName)) continue;
      const relativePath = `${name}/${entryName}`;
      const fileFull = path.join(full, entryName);
      let fileStat;
      try {
        fileStat = lstatSync(fileFull);
      } catch (error) {
        snapshotParts.push({ path: relativePath, digest: 'stat-error' });
        issues.push(
          makeIssue('error', 'IO_ERROR', `Cannot stat "${relativePath}": ${error.message}`, { path: relativePath }),
        );
        continue;
      }
      if (fileStat.isSymbolicLink()) {
        snapshotParts.push({ path: relativePath, digest: 'symlink' });
        issues.push(
          makeIssue('error', 'UNSAFE_PATH', `symlink or junction is not allowed: "${relativePath}"`, {
            path: relativePath,
          }),
        );
        continue;
      }
      if (!fileStat.isFile()) continue;

      let buffer;
      try {
        buffer = readFileSync(fileFull);
      } catch (error) {
        snapshotParts.push({ path: relativePath, digest: 'read-error' });
        issues.push(
          makeIssue('error', 'IO_ERROR', `Cannot read "${relativePath}": ${error.message}`, { path: relativePath }),
        );
        continue;
      }
      const fileHash = hashBuffer(buffer);
      snapshotParts.push({ path: relativePath, digest: fileHash });

      let slug;
      try {
        slug = normalizeSegment(entryName.slice(0, -3), 'slug');
      } catch (error) {
        issues.push(makeIssue('error', 'INVALID_SLUG', error.message, { path: relativePath }));
        continue;
      }
      const key = makeKey(category, slug);
      if (seenRefs.has(key)) {
        issues.push(
          makeIssue(
            'error',
            'DUPLICATE_REF',
            `duplicate prompt "${category}/${slug}" (case-insensitive) also at "${seenRefs.get(key)}"`,
            { path: relativePath },
          ),
        );
        continue;
      }
      seenRefs.set(key, relativePath);

      let text;
      try {
        text = decodeUtf8(buffer);
      } catch {
        issues.push(makeIssue('error', 'INVALID_UTF8', 'file is not valid UTF-8', { path: relativePath }));
        continue;
      }

      const parsed = parsePromptFile(text, { category, slug, relativePath });
      const errors = parsed.issues.filter((issue) => issue.severity === 'error');
      if (errors.length > 0) {
        issues.push(...parsed.issues);
        continue;
      }
      issues.push(...parsed.issues.filter((issue) => issue.severity === 'warning'));
      records.push({
        ref: { category, slug },
        frontmatter: parsed.frontmatter,
        body: parsed.body,
        relativePath,
        revision: `sha256:${fileHash}`,
      });
    }
  }

  records.sort(compareRecordsForList);
  issues.sort(compareIssues);
  return { records, issues, revision: hashSnapshot(snapshotParts) };
}

function compareRecordsForList(a, b) {
  return (
    Number(b.frontmatter.pinned) - Number(a.frontmatter.pinned) ||
    compareStrings(a.relativePath, b.relativePath)
  );
}

function compareIssues(a, b) {
  return (
    compareStrings(a.path ?? '', b.path ?? '') ||
    compareStrings(a.severity, b.severity) ||
    compareStrings(a.code, b.code) ||
    compareStrings(a.message, b.message)
  );
}

function toSummary(record) {
  return {
    ref: { category: record.ref.category, slug: record.ref.slug },
    title: record.frontmatter.title,
    category: record.frontmatter.category,
    tags: [...record.frontmatter.tags],
    description: record.frontmatter.description,
    pinned: record.frontmatter.pinned,
    relativePath: record.relativePath,
    variables: extractVariables(record.body),
  };
}

// ICU's Mandarin collation gives approximate initials without shipping a dictionary.
// Polyphonic characters follow the default reading, not sentence context.
const pinyin = new Intl.Collator('zh-Hans-u-co-pinyin');
const initialsTable = Array.from('阿八擦搭蛾发噶哈击喀垃妈拿哦趴七然撒塌挖昔压匝');
const letters = 'abcdefghjklmnopqrstwxyz';
export function initials(text) {
  return Array.from(text.toLowerCase(), char => {
    if (!/\p{Script=Han}/u.test(char)) return char;
    let i = initialsTable.length - 1;
    while (i > 0 && pinyin.compare(char, initialsTable[i]) < 0) i--;
    return letters[i];
  }).join('');
}

function subsequence(text, term) {
  let offset = 0;
  for (const letter of term) {
    offset = text.indexOf(letter, offset);
    if (offset < 0) return false;
    offset++;
  }
  return true;
}

export function searchScore(summary, terms) {
  return scorePrompt({ frontmatter: { tags: [], description: '', ...summary,
    slug: summary.slug ?? summary.ref?.slug ?? '' }, body: summary.body ?? '' }, terms);
}

function scorePrompt(record, terms) {
  if (terms.length === 0) return 0;
  const title = record.frontmatter.title.normalize('NFC').toLowerCase();
  const slug = record.frontmatter.slug.normalize('NFC').toLowerCase();
  const category = record.frontmatter.category.normalize('NFC').toLowerCase();
  const tags = record.frontmatter.tags.map((tag) => tag.normalize('NFC').toLowerCase());
  const description = record.frontmatter.description.normalize('NFC').toLowerCase();
  const body = record.body.normalize('NFC').toLowerCase();

  const fields = [title, slug, category, ...tags];
  const codes = fields.map(initials);
  let total = 0;
  for (const term of terms) {
    let best = 0;
    if (title === term || slug === term) best = 100;
    else if (category === term || tags.includes(term)) best = 90;
    else if (title.startsWith(term) || slug.startsWith(term)) best = 80;
    else if (category.startsWith(term) || tags.some((tag) => tag.startsWith(term))) best = 70;
    else if (title.includes(term) || slug.includes(term)) best = 60;
    else if (tags.some((tag) => tag.includes(term))) best = 55;
    else if (category.includes(term)) best = 50;
    else if (codes.includes(term)) best = 49;
    else if (codes.some(code => code.includes(term))) best = 45;
    else if (description.includes(term)) best = 40;
    else if (body.includes(term)) best = 20;
    else if (term.length >= 2 && [...fields, ...codes].some(field => subsequence(field, term))) best = 10;
    if (best === 0) return -1;
    total += best;
  }
  return total + (record.frontmatter.pinned ? 6 : 0)
    + (tags.includes('常用') || tags.includes('frequent') ? 4 : 0);
}

function normalizeSearchQuery(query) {
  if (query === undefined || query === null) return {};
  if (!isPlainObject(query)) fail('INVALID_INPUT', 'query must be an object');
  const normalized = {};
  if (query.text !== undefined) {
    if (typeof query.text !== 'string') fail('INVALID_INPUT', 'query.text must be a string');
    if (query.prefix !== undefined && typeof query.prefix !== 'string') fail('INVALID_INPUT', 'query.prefix must be a string');
    const text = query.text.trim();
    const command = /^\/?([a-z0-9_-]+)[:：]/i.exec(text);
    normalized.text = command && command[1].toLowerCase() === (query.prefix ?? 'fa').toLowerCase()
      ? text.slice(command[0].length) : text;
  }
  if (query.category !== undefined) {
    if (typeof query.category !== 'string') fail('INVALID_INPUT', 'query.category must be a string');
    normalized.category = query.category;
  }
  if (query.tags !== undefined) {
    if (!Array.isArray(query.tags) || query.tags.some((tag) => typeof tag !== 'string')) {
      fail('INVALID_INPUT', 'query.tags must be an array of strings');
    }
    normalized.tags = query.tags;
  }
  if (query.pinnedOnly !== undefined) {
    if (typeof query.pinnedOnly !== 'boolean') fail('INVALID_INPUT', 'query.pinnedOnly must be a boolean');
    normalized.pinnedOnly = query.pinnedOnly;
  }
  if (query.limit !== undefined) {
    if (!Number.isInteger(query.limit) || query.limit < 0) {
      fail('INVALID_INPUT', 'query.limit must be a non-negative integer');
    }
    normalized.limit = query.limit;
  }
  return normalized;
}

function searchRecords(records, rawQuery) {
  const query = normalizeSearchQuery(rawQuery);
  const terms = (query.text ?? '')
    .trim()
    .normalize('NFC')
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term.length > 0);
  const categoryFilter = query.category === undefined ? null : query.category.normalize('NFC').toLowerCase();
  const tagFilters = (query.tags ?? []).map((tag) => tag.trim().normalize('NFC').toLowerCase()).filter(Boolean);

  const scored = [];
  for (const record of records) {
    if (query.pinnedOnly === true && !record.frontmatter.pinned) continue;
    if (categoryFilter !== null && record.frontmatter.category.normalize('NFC').toLowerCase() !== categoryFilter) {
      continue;
    }
    if (tagFilters.length > 0) {
      const tags = new Set(record.frontmatter.tags.map((tag) => tag.normalize('NFC').toLowerCase()));
      if (!tagFilters.every((tag) => tags.has(tag))) continue;
    }
    const score = scorePrompt(record, terms);
    if (score < 0) continue;
    scored.push({ record, score });
  }

  scored.sort(
    (a, b) =>
      b.score - a.score ||
      Number(b.record.frontmatter.pinned) - Number(a.record.frontmatter.pinned) ||
      compareStrings(a.record.relativePath, b.record.relativePath),
  );
  const total = scored.length;
  const limited = query.limit === undefined ? scored : scored.slice(0, query.limit);
  return { items: limited.map((entry) => toSummary(entry.record)), total };
}

// ---------------------------------------------------------------------------
// Import / export helpers
// ---------------------------------------------------------------------------

function assertBundleShape(bundle) {
  if (!isPlainObject(bundle)) fail('INVALID_INPUT', 'import bundle must be an object');
  if (bundle.format !== FA_EXPORT_FORMAT) {
    fail('INVALID_INPUT', `unsupported export format: ${String(bundle.format)}`);
  }
  if (bundle.version !== FA_EXPORT_VERSION) {
    fail('INVALID_INPUT', `unsupported export version: ${String(bundle.version)}`);
  }
  if (!Array.isArray(bundle.prompts)) fail('INVALID_INPUT', 'import bundle prompts must be an array');
  if (bundle.exportedAt !== undefined && typeof bundle.exportedAt !== 'string') {
    fail('INVALID_INPUT', 'import bundle exportedAt must be a string');
  }
}

// ---------------------------------------------------------------------------
// Public repository API
// ---------------------------------------------------------------------------

export function openRepo(root) {
  if (typeof root !== 'string' || root.trim() === '') {
    fail('INVALID_INPUT', 'repository root must be a non-empty string');
  }
  const resolvedRoot = path.resolve(root);
  assertRootSafe(resolvedRoot);

  function scan() {
    assertRootSafe(resolvedRoot);
    return scanRepo(resolvedRoot);
  }

  async function status() {
    const current = scan();
    return {
      repositoryPath: resolvedRoot,
      promptCount: current.records.length,
      revision: current.revision,
    };
  }

  async function index() {
    const current = scan();
    const categories = new Map();
    for (const record of current.records) {
      const entry = categories.get(record.ref.category) ?? {
        name: record.ref.category,
        promptCount: 0,
        pinnedCount: 0,
      };
      entry.promptCount += 1;
      if (record.frontmatter.pinned) entry.pinnedCount += 1;
      categories.set(record.ref.category, entry);
    }
    return {
      revision: current.revision,
      categories: [...categories.values()].sort((a, b) => compareStrings(a.name, b.name)),
      prompts: current.records.map(toSummary),
    };
  }

  async function list(query) {
    const current = scan();
    if (query === undefined) return current.records;
    const result = searchRecords(current.records, query);
    const byKey = new Map(current.records.map((record) => [refKey(record.ref), record]));
    return result.items.map((summary) => byKey.get(refKey(summary.ref)));
  }

  async function read(ref) {
    const normalizedRef = normalizeRef(ref);
    const current = scan();
    const key = refKey(normalizedRef);
    const record = current.records.find((item) => refKey(item.ref) === key);
    if (record !== undefined) return record;
    const categoryDir = resolveInside(resolvedRoot, normalizedRef.category);
    const catStat = assertSafeComponent(categoryDir, 'category directory');
    if (catStat === null || !catStat.isDirectory()) {
      fail('NOT_FOUND', `prompt not found: ${normalizedRef.category}/${normalizedRef.slug}`);
    }
    const filePath = resolveInside(resolvedRoot, normalizedRef.category, `${normalizedRef.slug}.md`);
    const fileStat = assertSafeComponent(filePath, 'prompt file');
    if (fileStat === null) fail('NOT_FOUND', `prompt not found: ${normalizedRef.category}/${normalizedRef.slug}`);
    const relativePath = `${normalizedRef.category}/${normalizedRef.slug}.md`;
    const related = current.issues.filter((issue) => issue.path === relativePath && issue.severity === 'error');
    fail('VALIDATION_FAILED', `prompt is invalid: ${relativePath}`, { issues: related });
  }

  async function search(query) {
    const current = scan();
    return searchRecords(current.records, query);
  }

  async function validate() {
    const current = scan();
    return {
      ok: !current.issues.some((issue) => issue.severity === 'error'),
      promptCount: current.records.length,
      issues: current.issues,
    };
  }

  async function write(document, options) {
    const { document: normalized } = validateDocumentShape(document);
    if (!isPlainObject(options)) fail('INVALID_INPUT', 'write options must be an object');
    const mode = options.mode;
    if (mode !== 'create' && mode !== 'update') {
      fail('INVALID_INPUT', 'write options.mode must be "create" or "update"');
    }
    if (mode === 'update') {
      if (typeof options.expectedRevision !== 'string' || options.expectedRevision === '') {
        fail('INVALID_INPUT', 'update requires a non-empty expectedRevision');
      }
    }

    assertRootSafe(resolvedRoot);
    const { category, slug } = normalized.ref;
    const relativePath = normalized.relativePath;
    const categoryDir = resolveInside(resolvedRoot, category);
    const filePath = resolveInside(resolvedRoot, category, `${slug}.md`);
    const serialized = serializePrompt(normalized.frontmatter, normalized.body);
    const buffer = Buffer.from(serialized, 'utf8');
    const revision = revisionOf(buffer);

    for (const name of readdirSync(resolvedRoot).sort(compareStrings)) {
      if (name.startsWith('.') || name === category) continue;
      if (name.toLowerCase() === category.toLowerCase()) {
        fail('CONFLICT', `category "${category}" collides with existing "${name}" ignoring case`);
      }
    }

    let categoryStat = assertSafeComponent(categoryDir, 'category directory');
    if (categoryStat !== null && !categoryStat.isDirectory()) {
      fail('CONFLICT', `category path is not a directory: ${category}`);
    }

    if (mode === 'create') {
      if (categoryStat === null) {
        try {
          mkdirSync(categoryDir, { mode: 0o755 });
        } catch (error) {
          if (error.code !== 'EEXIST') fail('IO_ERROR', `Cannot create category directory: ${error.message}`);
        }
        categoryStat = assertSafeComponent(categoryDir, 'category directory');
        if (categoryStat === null || !categoryStat.isDirectory()) {
          fail('IO_ERROR', `Cannot create category directory: ${category}`);
        }
      }
      const targetName = `${slug}.md`;
      for (const name of readdirSync(categoryDir).sort(compareStrings)) {
        if (name.startsWith('.') || !/\.md$/i.test(name)) continue;
        if (name !== targetName && name.toLowerCase() === targetName.toLowerCase()) {
          fail('CONFLICT', `slug "${slug}" collides with existing "${name}" ignoring case`);
        }
      }
      const existing = assertSafeComponent(filePath, 'prompt file');
      if (existing !== null) fail('CONFLICT', `prompt already exists: ${relativePath}`);

      let fd;
      try {
        fd = openSync(filePath, 'wx', 0o644);
      } catch (error) {
        if (error.code === 'EEXIST') fail('CONFLICT', `prompt already exists: ${relativePath}`);
        fail('IO_ERROR', `Cannot create prompt file: ${error.message}`);
      }
      try {
        writeFileSync(fd, buffer);
        fsyncSync(fd);
        closeSync(fd);
        fd = undefined;
      } catch (error) {
        try {
          if (fd !== undefined) closeSync(fd);
        } catch {
          // ignore close failure
        }
        try {
          unlinkSync(filePath);
        } catch {
          // ignore cleanup failure
        }
        fail('IO_ERROR', `Cannot write prompt file: ${error.message}`);
      }
      return { ref: { category, slug }, relativePath, revision, created: true };
    }

    // update
    if (categoryStat === null) fail('NOT_FOUND', `prompt not found: ${relativePath}`);
    const targetName = `${slug}.md`;
    for (const name of readdirSync(categoryDir).sort(compareStrings)) {
      if (name.startsWith('.') || !/\.md$/i.test(name)) continue;
      if (name !== targetName && name.toLowerCase() === targetName.toLowerCase()) {
        fail('CONFLICT', `slug "${slug}" collides with existing "${name}" ignoring case`);
      }
    }
    const fileStat = assertSafeComponent(filePath, 'prompt file');
    if (fileStat === null) fail('NOT_FOUND', `prompt not found: ${relativePath}`);
    if (!fileStat.isFile()) fail('NOT_FOUND', `prompt not found: ${relativePath}`);

    let currentBuffer;
    try {
      currentBuffer = readFileSync(filePath);
    } catch (error) {
      fail('IO_ERROR', `Cannot read prompt file: ${error.message}`);
    }
    const actualRevision = revisionOf(currentBuffer);
    if (actualRevision !== options.expectedRevision) {
      fail('CONFLICT', `revision mismatch for ${relativePath}`, {
        expectedRevision: options.expectedRevision,
        actualRevision,
      });
    }
    if (buffer.equals(currentBuffer)) {
      return { ref: { category, slug }, relativePath, revision: actualRevision, created: false };
    }

    const tempName = `.${slug}.${randomBytes(8).toString('hex')}.tmp`;
    const tempPath = path.join(categoryDir, tempName);
    let fd;
    try {
      fd = openSync(tempPath, 'wx', 0o644);
    } catch (error) {
      fail('IO_ERROR', `Cannot create temporary file: ${error.message}`);
    }
    try {
      writeFileSync(fd, buffer);
      fsyncSync(fd);
      closeSync(fd);
      fd = undefined;
    } catch (error) {
      try {
        if (fd !== undefined) closeSync(fd);
      } catch {
        // ignore close failure
      }
      try {
        unlinkSync(tempPath);
      } catch {
        // ignore cleanup failure
      }
      fail('IO_ERROR', `Cannot write temporary file: ${error.message}`);
    }

    try {
      const recheckStat = assertSafeComponent(filePath, 'prompt file');
      if (recheckStat === null) fail('NOT_FOUND', `prompt not found: ${relativePath}`);
      if (!recheckStat.isFile()) fail('NOT_FOUND', `prompt not found: ${relativePath}`);
      const recheckRevision = revisionOf(readFileSync(filePath));
      if (recheckRevision !== options.expectedRevision) {
        fail('CONFLICT', `revision changed while updating ${relativePath}`, {
          expectedRevision: options.expectedRevision,
          actualRevision: recheckRevision,
        });
      }
      renameSync(tempPath, filePath);
    } catch (error) {
      try {
        unlinkSync(tempPath);
      } catch {
        // ignore cleanup failure
      }
      throw error;
    }
    return { ref: { category, slug }, relativePath, revision, created: false };
  }

  async function remove(ref, options) {
    const normalizedRef = normalizeRef(ref);
    if (!isPlainObject(options) || typeof options.expectedRevision !== 'string' || options.expectedRevision === '') {
      fail('INVALID_INPUT', 'remove requires a non-empty expectedRevision');
    }
    assertRootSafe(resolvedRoot);
    const { category, slug } = normalizedRef;
    const relativePath = `${category}/${slug}.md`;
    const categoryDir = resolveInside(resolvedRoot, category);
    const categoryStat = assertSafeComponent(categoryDir, 'category directory');
    if (categoryStat === null || !categoryStat.isDirectory()) {
      fail('NOT_FOUND', `prompt not found: ${relativePath}`);
    }
    const filePath = resolveInside(resolvedRoot, category, `${slug}.md`);
    const fileStat = assertSafeComponent(filePath, 'prompt file');
    if (fileStat === null || !fileStat.isFile()) fail('NOT_FOUND', `prompt not found: ${relativePath}`);
    let currentBuffer;
    try {
      currentBuffer = readFileSync(filePath);
    } catch (error) {
      fail('IO_ERROR', `Cannot read prompt file: ${error.message}`);
    }
    const actualRevision = revisionOf(currentBuffer);
    if (actualRevision !== options.expectedRevision) {
      fail('CONFLICT', `revision mismatch for ${relativePath}`, {
        expectedRevision: options.expectedRevision,
        actualRevision,
      });
    }
    try {
      unlinkSync(filePath);
    } catch (error) {
      fail('IO_ERROR', `Cannot remove prompt file: ${error.message}`);
    }
  }

  async function exportAll() {
    const current = scan();
    const prompts = [...current.records]
      .sort((a, b) => compareStrings(a.relativePath, b.relativePath))
      .map(toDocument);
    return {
      format: FA_EXPORT_FORMAT,
      version: FA_EXPORT_VERSION,
      exportedAt: new Date().toISOString(),
      prompts,
    };
  }

  function buildPreview(bundle) {
    assertBundleShape(bundle);
    const current = scan();
    const invalid = [];
    const entries = [];
    const seenKeys = new Map();
    const seenCategoryLower = new Map();
    const existingByKey = new Map(current.records.map((record) => [refKey(record.ref), record]));
    const existingCategoryLower = new Map();
    for (const name of readdirSync(resolvedRoot).sort(compareStrings)) {
      if (name.startsWith('.')) continue;
      const stat = lstatOrNull(path.join(resolvedRoot, name));
      if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) continue;
      existingCategoryLower.set(name.normalize('NFC').toLowerCase(), name);
    }

    for (let index = 0; index < bundle.prompts.length; index += 1) {
      const raw = bundle.prompts[index];
      const label = isPlainObject(raw) && typeof raw.relativePath === 'string' && raw.relativePath !== ''
        ? raw.relativePath
        : `prompts[${index}]`;
      if (!isPlainObject(raw) || typeof raw.relativePath !== 'string' || raw.relativePath === '') {
        invalid.push(makeIssue('error', 'MISSING_FIELD', 'prompt entry requires relativePath', { path: label, field: 'relativePath' }));
        continue;
      }
      let normalized;
      try {
        normalized = validateDocumentShape(raw);
      } catch (error) {
        if (error instanceof FaError && error.details?.issues) {
          invalid.push(...error.details.issues.filter((issue) => issue.severity === 'error'));
        } else {
          invalid.push(makeIssue('error', error.code ?? 'INVALID_INPUT', error.message, { path: label }));
        }
        continue;
      }
      const document = normalized.document;
      const key = refKey(document.ref);
      if (seenCategoryLower.has(document.ref.category.toLowerCase()) &&
          seenCategoryLower.get(document.ref.category.toLowerCase()) !== document.ref.category) {
        invalid.push(
          makeIssue(
            'error',
            'CASE_COLLISION',
            `category "${document.ref.category}" collides with "${seenCategoryLower.get(document.ref.category.toLowerCase())}" ignoring case`,
            { path: label },
          ),
        );
        continue;
      }
      seenCategoryLower.set(document.ref.category.toLowerCase(), document.ref.category);
      if (seenKeys.has(key)) {
        entries.push({ document, status: 'duplicate' });
        continue;
      }
      seenKeys.set(key, document.relativePath);

      const existingRecord = existingByKey.get(key);
      if (existingRecord !== undefined) {
        entries.push({ document, status: 'conflict', existing: existingRecord });
        continue;
      }
      const existingCategoryName = existingCategoryLower.get(document.ref.category.toLowerCase());
      if (existingCategoryName !== undefined && existingCategoryName !== document.ref.category) {
        entries.push({
          document,
          status: 'conflict',
          existingPath: `${existingCategoryName}/${document.ref.slug}.md`,
          existing: null,
        });
        continue;
      }
      const targetPath = path.join(resolvedRoot, document.ref.category, `${document.ref.slug}.md`);
      const targetStat = lstatOrNull(targetPath);
      if (targetStat !== null) {
        entries.push({
          document,
          status: 'conflict',
          existingPath: document.relativePath,
          existing: null,
        });
        continue;
      }
      entries.push({ document, status: 'addition' });
    }

    const additions = [];
    const duplicates = [];
    const conflicts = [];
    for (const entry of entries) {
      if (entry.status === 'addition') additions.push(entry.document.ref);
      else if (entry.status === 'duplicate') duplicates.push(entry.document.ref);
      else if (entry.status === 'conflict') {
        conflicts.push({
          ref: entry.document.ref,
          existingPath: entry.existing?.relativePath ?? entry.existingPath ?? entry.document.relativePath,
          incomingPath: entry.document.relativePath,
          resolution: 'conflict',
        });
      }
    }
    return {
      preview: {
        bundleFormat: FA_EXPORT_FORMAT,
        bundleVersion: FA_EXPORT_VERSION,
        snapshotRevision: current.revision,
        additions,
        duplicates,
        conflicts,
        invalid,
      },
      entries,
    };
  }

  async function previewImport(bundle) {
    return buildPreview(bundle).preview;
  }

  async function applyImport(bundle, preview, options = {}) {
    if (!isPlainObject(preview) || typeof preview.snapshotRevision !== 'string') {
      fail('INVALID_INPUT', 'applyImport requires a preview returned by previewImport');
    }
    if (!isPlainObject(options)) fail('INVALID_INPUT', 'import options must be an object');
    const policy = options.conflictPolicy ?? 'skip';
    if (!['skip', 'overwrite', 'error'].includes(policy)) {
      fail('INVALID_INPUT', 'conflictPolicy must be "skip", "overwrite" or "error"');
    }
    const current = scan();
    if (current.revision !== preview.snapshotRevision) {
      fail('CONFLICT', 'repository changed since import preview; run previewImport again', {
        expectedRevision: preview.snapshotRevision,
        actualRevision: current.revision,
      });
    }
    const fresh = buildPreview(bundle);
    if (fresh.preview.snapshotRevision !== preview.snapshotRevision) {
      fail('CONFLICT', 'repository changed since import preview; run previewImport again', {
        expectedRevision: preview.snapshotRevision,
        actualRevision: fresh.preview.snapshotRevision,
      });
    }
    if (policy === 'error' && fresh.preview.conflicts.length > 0) {
      fail('CONFLICT', `import has ${fresh.preview.conflicts.length} conflict(s)`, {
        conflicts: fresh.preview.conflicts,
      });
    }

    const result = { imported: [], skipped: [], overwritten: [], conflicts: [] };
    for (const entry of fresh.entries) {
      const ref = { category: entry.document.ref.category, slug: entry.document.ref.slug };
      if (entry.status === 'addition') {
        try {
          await write(entry.document, { mode: 'create' });
          result.imported.push(ref);
        } catch (error) {
          if (error instanceof FaError && error.code === 'CONFLICT') {
            result.skipped.push(ref);
            result.conflicts.push(ref);
          } else {
            throw error;
          }
        }
      } else if (entry.status === 'conflict') {
        if (policy === 'overwrite' && entry.existing !== null) {
          try {
            await write(entry.document, { mode: 'update', expectedRevision: entry.existing.revision });
            result.overwritten.push(ref);
          } catch (error) {
            if (error instanceof FaError && error.code === 'CONFLICT') {
              result.skipped.push(ref);
              result.conflicts.push(ref);
            } else {
              throw error;
            }
          }
        } else {
          result.skipped.push(ref);
          result.conflicts.push(ref);
        }
      } else if (entry.status === 'duplicate') {
        result.skipped.push(ref);
      }
    }
    return result;
  }

  return {
    root: resolvedRoot,
    status,
    index,
    scan: index,
    list,
    read,
    search,
    validate,
    write,
    remove,
    exportAll,
    previewImport,
    applyImport,
  };
}
