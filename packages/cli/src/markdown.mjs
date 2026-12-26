import { inputError } from './contracts.mjs';

/**
 * Safe YAML subset parser for prompt frontmatter written by hand in CLI input
 * files: top-level scalars, inline [a, b] lists, block lists and lists of
 * variable objects. No custom tags, anchors, aliases or duplicate keys.
 */

function parseScalar(raw, lineNo) {
  const text = raw.trim();
  if (text === '') return '';
  if (text.startsWith('"')) {
    if (text.length < 2 || !text.endsWith('"')) {
      throw inputError(`frontmatter 第 ${lineNo} 行：双引号字符串未闭合`);
    }
    try {
      return JSON.parse(text);
    } catch {
      throw inputError(`frontmatter 第 ${lineNo} 行：双引号字符串无效`);
    }
  }
  if (text.startsWith("'")) {
    if (text.length < 2 || !text.endsWith("'")) {
      throw inputError(`frontmatter 第 ${lineNo} 行：单引号字符串未闭合`);
    }
    return text.slice(1, -1).replace(/''/g, "'");
  }
  if (text === 'true') return true;
  if (text === 'false') return false;
  if (text === 'null' || text === '~') return null;
  if (text.startsWith('[')) {
    if (!text.endsWith(']')) {
      throw inputError(`frontmatter 第 ${lineNo} 行：行内数组未闭合`);
    }
    return parseFlowList(text.slice(1, -1), lineNo);
  }
  if (/^[&*!|>%@`]/.test(text)) {
    throw inputError(`frontmatter 第 ${lineNo} 行：不支持的 YAML 语法 ${JSON.stringify(text)}`);
  }
  return text;
}

function splitFlowItems(inner, lineNo) {
  const items = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote !== null) {
      current += ch;
      if (ch === '\\' && quote === '"' && i + 1 < inner.length) {
        current += inner[i + 1];
        i += 1;
      } else if (ch === quote) {
        if (quote === "'" && inner[i + 1] === "'") {
          current += "'";
          i += 1;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ',') {
      items.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (quote !== null) throw inputError(`frontmatter 第 ${lineNo} 行：数组中的引号未闭合`);
  if (current.trim() !== '' || items.length > 0) items.push(current);
  return items;
}

function parseFlowList(inner, lineNo) {
  if (inner.trim() === '') return [];
  return splitFlowItems(inner, lineNo).map((item) => {
    const value = parseScalar(item, lineNo);
    if (typeof value === 'object' && value !== null) {
      throw inputError(`frontmatter 第 ${lineNo} 行：行内数组不支持嵌套`);
    }
    return value;
  });
}

function parseKeyLine(line, lineNo) {
  const match = /^([A-Za-z_][A-Za-z0-9_]*):(?:\s+(.*))?$/.exec(line);
  if (match === null) {
    throw inputError(`frontmatter 第 ${lineNo} 行无法解析: ${JSON.stringify(line)}`);
  }
  return { key: match[1], rest: (match[2] ?? '').trim() };
}

function parseMapping(lines, lineNos) {
  const result = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*$/.test(line)) {
      i += 1;
      continue;
    }
    const indent = /^(\s*)/.exec(line)[1];
    if (indent.includes('\t')) throw inputError(`frontmatter 第 ${lineNos[i]} 行：不能使用制表符缩进`);
    if (indent.length !== 0) {
      throw inputError(`frontmatter 第 ${lineNos[i]} 行：缩进不一致`);
    }
    const { key, rest } = parseKeyLine(line, lineNos[i]);
    if (Object.hasOwn(result, key)) {
      throw inputError(`frontmatter 第 ${lineNos[i]} 行：重复键 ${key}`);
    }
    if (rest !== '') {
      result[key] = parseScalar(rest, lineNos[i]);
      i += 1;
      continue;
    }
    i += 1;
    const nested = [];
    const nestedNos = [];
    while (i < lines.length) {
      if (/^\s*$/.test(lines[i])) {
        i += 1;
        continue;
      }
      if (!/^\s/.test(lines[i])) break;
      nested.push(lines[i]);
      nestedNos.push(lineNos[i]);
      i += 1;
    }
    if (nested.length === 0) {
      result[key] = null;
    } else if (/^\s*-\s/.test(nested[0]) || /^\s*-$/.test(nested[0])) {
      result[key] = parseBlockList(nested, nestedNos);
    } else {
      throw inputError(`frontmatter 第 ${nestedNos[0]} 行：不支持的嵌套结构`);
    }
  }
  return result;
}

function parseBlockList(lines, lineNos) {
  const items = [];
  let current = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const dash = /^(\s*)-\s*(.*)$/.exec(line);
    if (dash !== null) {
      if (current !== null) items.push(current);
      current = { first: dash[2], firstLine: lineNos[i], indent: dash[1].length, lines: [], lineNos: [] };
      if (current.first === '') current.first = null;
    } else {
      if (current === null) {
        throw inputError(`frontmatter 第 ${lineNos[i]} 行：列表项缩进无效`);
      }
      current.lines.push(line);
      current.lineNos.push(lineNos[i]);
    }
  }
  if (current !== null) items.push(current);

  const first = items[0];
  const isMappingList =
    first !== undefined &&
    ((first.first !== null && /^[A-Za-z_][A-Za-z0-9_]*:(\s|$)/.test(first.first)) || first.lines.length > 0);

  if (!isMappingList) {
    return items.map((item) => {
      if (item.lines.length > 0) {
        throw inputError(`frontmatter 第 ${item.lineNos[0]} 行：标量列表项不能跨行`);
      }
      return parseScalar(item.first ?? '', item.firstLine);
    });
  }

  return items.map((item) => {
    if (item.first === null) {
      throw inputError(`frontmatter 第 ${item.firstLine} 行：列表项不能为空`);
    }
    const blockLines = [item.first];
    const blockNos = [item.firstLine];
    for (let i = 0; i < item.lines.length; i += 1) {
      const rawLine = item.lines[i];
      // Normalise continuation indentation relative to the item's dash column.
      const leading = /^(\s*)/.exec(rawLine)[1].length;
      const strip = Math.min(leading, item.indent + 2);
      blockLines.push(rawLine.slice(strip));
      blockNos.push(item.lineNos[i]);
    }
    const mapping = parseMapping(blockLines, blockNos);
    return mapping;
  });
}

function parseFrontmatterLines(lines, startLineNo) {
  const result = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*$/.test(line) || /^\s*#/.test(line)) {
      i += 1;
      continue;
    }
    if (/^\t/.test(line)) throw inputError(`frontmatter 第 ${startLineNo + i} 行：不能使用制表符缩进`);
    if (/^\s/.test(line)) throw inputError(`frontmatter 第 ${startLineNo + i} 行：意外的缩进`);
    const { key, rest } = parseKeyLine(line, startLineNo + i);
    if (Object.hasOwn(result, key)) {
      throw inputError(`frontmatter 第 ${startLineNo + i} 行：重复键 ${key}`);
    }
    if (rest !== '') {
      result[key] = parseScalar(rest, startLineNo + i);
      i += 1;
      continue;
    }
    i += 1;
    const nested = [];
    const nestedNos = [];
    while (i < lines.length) {
      if (/^\s*$/.test(lines[i])) {
        i += 1;
        continue;
      }
      if (!/^\s/.test(lines[i])) break;
      nested.push(lines[i]);
      nestedNos.push(startLineNo + i);
      i += 1;
    }
    if (nested.length === 0) {
      result[key] = null;
    } else if (/^\s*-\s/.test(nested[0]) || /^\s*-$/.test(nested[0])) {
      result[key] = parseBlockList(nested, nestedNos);
    } else {
      throw inputError(`frontmatter 第 ${nestedNos[0]} 行：不支持的嵌套结构`);
    }
  }
  return result;
}

function requireString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw inputError(`frontmatter 缺少必填字段 ${field}`);
  }
  return value.trim();
}

function stringList(value, field) {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw inputError(`frontmatter 字段 ${field} 必须是列表`);
  return value.map((item) => {
    if (typeof item !== 'string') throw inputError(`frontmatter 字段 ${field} 的列表项必须是字符串`);
    return item;
  });
}

const VARIABLE_KEYS = new Set(['name', 'label', 'description', 'required', 'defaultValue']);

function normalizeVariables(value) {
  if (value === null || value === undefined) return [];
  if (!Array.isArray(value)) throw inputError('frontmatter 字段 variables 必须是列表');
  return value.map((item, index) => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) {
      throw inputError(`frontmatter variables[${index}] 必须是对象`);
    }
    for (const key of Object.keys(item)) {
      if (!VARIABLE_KEYS.has(key)) {
        throw inputError(`frontmatter variables[${index}] 含有未知字段 ${key}`);
      }
    }
    const name = requireString(item.name, `variables[${index}].name`);
    const spec = { name };
    if (item.label !== undefined && item.label !== null) spec.label = String(item.label);
    if (item.description !== undefined && item.description !== null) spec.description = String(item.description);
    if (item.required !== undefined && item.required !== null) {
      if (typeof item.required !== 'boolean') {
        throw inputError(`frontmatter variables[${index}].required 必须是布尔值`);
      }
      spec.required = item.required;
    }
    if (item.defaultValue !== undefined && item.defaultValue !== null) spec.defaultValue = String(item.defaultValue);
    return spec;
  });
}

export function checkRefSegment(value, label) {
  if (typeof value !== 'string' || value.length === 0) throw inputError(`${label} 不能为空`);
  if (/[\/\\:*?"<>|]/.test(value) || /[\u0000-\u001f\u007f]/.test(value)) {
    throw inputError(`${label} 含有非法路径字符: ${JSON.stringify(value)}`);
  }
  if (value === '.' || value === '..' || value.startsWith('.') || value.endsWith('.') || value.endsWith(' ')) {
    throw inputError(`${label} 不能是点段、以点开头、以点或空格结尾: ${JSON.stringify(value)}`);
  }
}

/**
 * Parse a Markdown prompt file (frontmatter + body) into a PromptDocument.
 */
export function parsePromptMarkdown(raw) {
  let text = String(raw);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  text = text.replace(/\r\n?/g, '\n');
  const lines = text.split('\n');
  if (lines[0] !== '---') {
    throw inputError('缺少 frontmatter：文件必须以单独一行 --- 开头');
  }
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i] === '---') {
      end = i;
      break;
    }
  }
  if (end === -1) throw inputError('frontmatter 未闭合：缺少结束的 --- 行');

  const parsed = parseFrontmatterLines(lines.slice(1, end), 2);
  const body = lines.slice(end + 1).join('\n');
  const title = requireString(parsed.title, 'title');
  const slug = requireString(parsed.slug, 'slug');
  const category = requireString(parsed.category, 'category');
  checkRefSegment(category, 'category');
  checkRefSegment(slug, 'slug');
  const description = parsed.description === undefined || parsed.description === null ? '' : String(parsed.description);
  const pinned = parsed.pinned === true;
  if (parsed.pinned !== undefined && parsed.pinned !== null && typeof parsed.pinned !== 'boolean') {
    throw inputError('frontmatter 字段 pinned 必须是布尔值');
  }
  const frontmatter = {
    title,
    slug,
    category,
    tags: stringList(parsed.tags, 'tags'),
    description,
    pinned,
    variables: normalizeVariables(parsed.variables),
  };
  return {
    ref: { category, slug },
    frontmatter,
    body,
    relativePath: `${category}/${slug}.md`,
  };
}

export function parseRef(input) {
  if (typeof input !== 'string') throw inputError('提示词引用必须形如 <分类>/<slug>');
  const normalized = input.normalize('NFC');
  const slash = normalized.indexOf('/');
  if (slash <= 0 || slash === normalized.length - 1 || normalized.indexOf('/', slash + 1) !== -1) {
    throw inputError(`提示词引用必须形如 <分类>/<slug>，收到: ${input}`);
  }
  const category = normalized.slice(0, slash);
  const slug = normalized.slice(slash + 1);
  checkRefSegment(category, 'category');
  checkRefSegment(slug, 'slug');
  return { category, slug };
}
