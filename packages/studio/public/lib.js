/**
 * Pure helpers for the FA Studio page. No DOM access, no network access —
 * imported by /app.js in the browser and by tests in Node.
 */

const PLACEHOLDER_RE = /\{\{([^{}]*)\}\}/g;
const PREFIX_RE = /^\/?([a-z0-9_-]+)[:：]/i;
const SEGMENT_FORBIDDEN_RE = /[\/\\:*?"<>|]/;
const CONTROL_RE = /\p{Cc}/u;
const RESERVED_DEVICE_RE = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/;

/* ------------------------------------------------------------------ text */

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      default: return '&#39;';
    }
  });
}

/** Mirrors core's search prefix stripping: "fa:写作 润色" → "写作 润色". */
export function stripPrefixQuery(text, prefix = 'fa') {
  const trimmed = String(text ?? '').trim();
  const match = PREFIX_RE.exec(trimmed);
  if (match && match[1].toLowerCase() === String(prefix).toLowerCase()) {
    return trimmed.slice(match[0].length);
  }
  return trimmed;
}

export function searchTerms(text, prefix = 'fa') {
  return stripPrefixQuery(text, prefix)
    .normalize('NFC')
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term.length > 0);
}

export function countPlaceholders(body) {
  const counts = {};
  let total = 0;
  for (const match of String(body ?? '').matchAll(PLACEHOLDER_RE)) {
    const name = match[1].split(':', 1)[0].trim();
    if (name === '') continue;
    counts[name] = (counts[name] ?? 0) + 1;
    total += 1;
  }
  return { counts, total, names: Object.keys(counts) };
}

/** Non-whitespace code points, matching the server's 字数. */
export function charCount(text) {
  return Array.from(String(text ?? '').replace(/\s+/g, '')).length;
}

export function excerptOf(text, max = 96) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : flat;
}

export function parseTags(input) {
  const list = [];
  const seen = new Set();
  for (const part of String(input ?? '').split(/[,，、;；\n]+/)) {
    const tag = part.trim();
    if (tag === '' || seen.has(tag)) continue;
    seen.add(tag);
    list.push(tag);
  }
  return list;
}

export function formatCount(value) {
  const n = Math.max(0, Math.trunc(Number(value) || 0));
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export function shortRev(revision) {
  const text = String(revision ?? '');
  const match = /^sha256:([0-9a-f]+)$/i.exec(text);
  return match ? match[1].slice(0, 8) : text.slice(0, 8);
}

export function shortRepoRev(revision) {
  return shortRev(revision);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatTime(iso) {
  if (typeof iso !== 'string' || iso === '') return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/* ------------------------------------------------------------- validation */

/** Client-side preview of core's segment rules (server remains authoritative). */
export function validateSegment(value, label = '短名') {
  if (typeof value !== 'string' || value.length === 0) return { ok: false, message: `${label}不能为空` };
  if (value !== value.trim()) return { ok: false, message: `${label}首尾不能有空格` };
  const normalized = value.normalize('NFC');
  if (normalized === '.' || normalized === '..') return { ok: false, message: `${label}不能是 . 或 ..` };
  if (normalized.startsWith('.')) return { ok: false, message: `${label}不能以点开头` };
  if (normalized.endsWith('.') || normalized.endsWith(' ')) return { ok: false, message: `${label}不能以点或空格结尾` };
  if (SEGMENT_FORBIDDEN_RE.test(normalized)) return { ok: false, message: `${label}不能包含 / \\ : * ? " < > |` };
  if (CONTROL_RE.test(normalized)) return { ok: false, message: `${label}不能包含控制字符` };
  const base = normalized.split('.')[0].toUpperCase();
  if (RESERVED_DEVICE_RE.test(base)) return { ok: false, message: `${label}不能使用系统保留名（如 CON、NUL）` };
  return { ok: true };
}

/* ------------------------------------------------------------- highlight */

/** Escape text and wrap term matches in <mark class="hl">. */
export function highlightHtml(text, terms) {
  const source = String(text ?? '');
  const list = [...new Set((terms ?? []).map((t) => String(t).trim().toLowerCase()).filter(Boolean))]
    .sort((a, b) => b.length - a.length);
  if (list.length === 0) return escapeHtml(source);
  const lower = source.toLowerCase();
  let out = '';
  let i = 0;
  while (i < source.length) {
    let matched = 0;
    for (const term of list) {
      if (lower.startsWith(term, i)) {
        matched = term.length;
        break;
      }
    }
    if (matched > 0) {
      out += `<mark class="hl">${escapeHtml(source.slice(i, i + matched))}</mark>`;
      i += matched;
    } else {
      out += escapeHtml(source[i]);
      i += 1;
    }
  }
  return out;
}

/* ------------------------------------------------------------- variables */

/**
 * Split a template body into text / value segments for highlighting, using
 * the `resolved` list returned by the core-backed /api/render endpoint.
 * Segments concatenate to exactly the rendered text.
 */
export function buildSegments(body, resolved) {
  const source = String(body ?? '');
  const map = new Map();
  for (const item of resolved ?? []) {
    if (item && typeof item.name === 'string') map.set(item.name, item);
  }
  const segments = [];
  let last = 0;
  for (const match of source.matchAll(PLACEHOLDER_RE)) {
    const name = match[1].split(':', 1)[0].trim();
    const hit = name === '' ? undefined : map.get(name);
    if (hit === undefined) continue;
    if (match.index > last) segments.push({ type: 'text', text: source.slice(last, match.index) });
    segments.push({
      type: 'value',
      text: hit.value,
      name,
      source: hit.source ?? 'input',
      count: hit.count ?? 1,
      filled: String(hit.value ?? '').trim() !== '',
    });
    last = match.index + match[0].length;
  }
  if (last < source.length) segments.push({ type: 'text', text: source.slice(last) });
  return segments;
}

export function segmentsToText(segments) {
  return (segments ?? []).map((segment) => segment.text ?? '').join('');
}

/* ------------------------------------------------------------- sync copy */

export function syncDotOn(target) {
  return target.state === 'synced';
}

/**
 * One-line status for a sync target (the seven core targets all share the
 * same states: synced / detected / idle / blocked / error).
 */
export function syncRowText(target) {
  const hint = target.hint || '';
  switch (target.state) {
    case 'synced':
      return `已同步 ${target.count} 条${hint ? ` · ${hint}` : ''}`;
    case 'detected':
      return `检测到 ${target.count} 个文件 · 尚无同步记录`;
    case 'error':
      return '同步记录不可读 · 检查 .fa-sync.json';
    case 'blocked':
      return '目标目录是链接 · 已忽略';
    default:
      return hint ? `尚未同步 · ${hint}` : '尚未同步';
  }
}

/* -------------------------------------------------------------- markdown */

function safeUrl(url) {
  const text = String(url ?? '').trim();
  return /^(https?:\/\/|mailto:)/i.test(text) ? text : null;
}

function renderLink(label, url) {
  const href = safeUrl(url);
  const inner = renderInline(label);
  if (href === null) return `${inner}<span class="md-url">（${escapeHtml(url)}）</span>`;
  return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${inner}</a>`;
}

export function renderInline(text) {
  const source = String(text ?? '');
  let out = '';
  let i = 0;
  while (i < source.length) {
    const rest = source.slice(i);
    let match;

    match = /^(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/.exec(rest);
    if (match) {
      out += `<code>${escapeHtml(match[2].replace(/^ | $/g, ''))}</code>`;
      i += match[0].length;
      continue;
    }

    match = /^\{\{([^{}]*)\}\}/.exec(rest);
    if (match) {
      out += `<span class="ph">${escapeHtml(match[0])}</span>`;
      i += match[0].length;
      continue;
    }

    match = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(rest);
    if (match) {
      const alt = match[1].trim();
      out += `<span class="md-img">图片${alt === '' ? '' : `：${escapeHtml(alt)}`}</span>`;
      i += match[0].length;
      continue;
    }

    match = /^\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(rest);
    if (match) {
      out += renderLink(match[1], match[2]);
      i += match[0].length;
      continue;
    }

    match = /^<((?:https?:\/\/|mailto:)[^\s<>]+)>/.exec(rest);
    if (match) {
      out += renderLink(match[1], match[1]);
      i += match[0].length;
      continue;
    }

    match = /^(\*\*|__)(?=\S)([\s\S]*?\S)\1/.exec(rest);
    if (match) {
      out += `<strong>${renderInline(match[2])}</strong>`;
      i += match[0].length;
      continue;
    }

    match = /^~~(?=\S)([\s\S]*?\S)~~/.exec(rest);
    if (match) {
      out += `<del>${renderInline(match[1])}</del>`;
      i += match[0].length;
      continue;
    }

    match = /^(\*|_)(?=\S)([^*_]*?\S)\1/.exec(rest);
    if (match) {
      out += `<em>${renderInline(match[2])}</em>`;
      i += match[0].length;
      continue;
    }

    out += escapeHtml(rest[0]);
    i += 1;
  }
  return out;
}

function splitTableRow(line) {
  let text = line.trim();
  if (text.startsWith('|')) text = text.slice(1);
  if (text.endsWith('|')) text = text.slice(0, -1);
  return text.split('|').map((cell) => cell.trim());
}

const TABLE_SEPARATOR_RE = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/;

function parseList(lines, start) {
  const first = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(lines[start]);
  const baseIndent = first[1].length;
  const ordered = /\d/.test(first[2]);
  const items = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    const match = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (match === null) {
      if (/^\s*$/.test(line)) {
        let j = i + 1;
        while (j < lines.length && /^\s*$/.test(lines[j])) j += 1;
        const next = j < lines.length ? /^(\s*)([-*+]|\d+[.)])\s+/.exec(lines[j]) : null;
        if (next !== null && next[1].length === baseIndent && /\d/.test(next[2]) === ordered) {
          i = j;
          continue;
        }
        break;
      }
      const indent = /^\s*/.exec(line)[0].length;
      if (indent >= baseIndent + 2 && items.length > 0) {
        items[items.length - 1].cont.push(line.slice(baseIndent + 2));
        i += 1;
        continue;
      }
      break;
    }
    const indent = match[1].length;
    const isOrdered = /\d/.test(match[2]);
    if (indent < baseIndent) break;
    if (indent >= baseIndent + 2 && items.length > 0) {
      items[items.length - 1].cont.push(line.slice(baseIndent + 2));
      i += 1;
      continue;
    }
    if (isOrdered !== ordered) break;
    const task = /^\[([ xX])\]\s+(.*)$/.exec(match[3]);
    items.push({
      text: task ? task[2] : match[3],
      task: task ? task[1] !== ' ' : null,
      cont: [],
    });
    i += 1;
  }
  const tag = ordered ? 'ol' : 'ul';
  let startAttr = '';
  if (ordered) {
    const n = parseInt(first[2], 10);
    if (Number.isFinite(n) && n !== 1) startAttr = ` start="${n}"`;
  }
  const body = items.map((item) => {
    const extra = item.cont.length > 0 ? renderMarkdown(item.cont.join('\n')) : '';
    const box = item.task === null ? '' : `<span class="task-box${item.task ? ' on' : ''}" aria-hidden="true"></span>`;
    const cls = item.task === null ? '' : ' class="task"';
    return `<li${cls}>${box}<span class="li-text">${renderInline(item.text)}</span>${extra}</li>`;
  }).join('');
  return { html: `<${tag}${startAttr}>${body}</${tag}>`, next: i };
}

/**
 * Small, safe Markdown subset renderer. Every piece of user text is escaped;
 * raw HTML is shown as text, links are limited to http(s)/mailto, images are
 * shown as a muted label and never fetched.
 */
export function renderMarkdown(source) {
  const lines = String(source ?? '').replace(/\r\n?/g, '\n').split('\n');
  const html = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (/^\s*$/.test(line)) {
      i += 1;
      continue;
    }

    let match = /^\s*(`{3,}|~{3,})\s*([\w+#.-]*)\s*$/.exec(line);
    if (match) {
      const marker = match[1][0];
      const length = match[1].length;
      const lang = match[2];
      const closeRe = new RegExp(`^\\s*${marker === '`' ? '`' : '~'}{${length},}\\s*$`);
      const buffer = [];
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i])) {
        buffer.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      html.push(`<pre><code${lang ? ` class="lang-${escapeHtml(lang)}"` : ''}>${escapeHtml(buffer.join('\n'))}</code></pre>`);
      continue;
    }

    match = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (match) {
      const level = match[1].length;
      html.push(`<h${level}>${renderInline(match[2])}</h${level}>`);
      i += 1;
      continue;
    }

    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      html.push('<hr>');
      i += 1;
      continue;
    }

    if (/^\s{0,3}>\s?/.test(line)) {
      const buffer = [];
      while (i < lines.length && /^\s{0,3}>\s?/.test(lines[i])) {
        buffer.push(lines[i].replace(/^\s{0,3}>\s?/, ''));
        i += 1;
      }
      html.push(`<blockquote>${renderMarkdown(buffer.join('\n'))}</blockquote>`);
      continue;
    }

    if (line.includes('|') && i + 1 < lines.length && TABLE_SEPARATOR_RE.test(lines[i + 1])) {
      const head = splitTableRow(line);
      const aligns = splitTableRow(lines[i + 1]).map((cell) => {
        const c = cell.trim();
        if (/^:-+:$/.test(c)) return 'center';
        if (/^-+:$/.test(c)) return 'right';
        if (/^:-+/.test(c)) return 'left';
        return '';
      });
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && !/^\s*$/.test(lines[i])) {
        rows.push(splitTableRow(lines[i]));
        i += 1;
      }
      const attr = (k) => (aligns[k] ? ` style="text-align:${aligns[k]}"` : '');
      const thead = `<thead><tr>${head.map((cell, k) => `<th${attr(k)}>${renderInline(cell)}</th>`).join('')}</tr></thead>`;
      const tbody = `<tbody>${rows.map((row) => `<tr>${head.map((_, k) => `<td${attr(k)}>${renderInline(row[k] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody>`;
      html.push(`<div class="table-wrap"><table>${thead}${tbody}</table></div>`);
      continue;
    }

    if (/^\s{0,3}([-*+]|\d+[.)])\s+/.test(line)) {
      const parsed = parseList(lines, i);
      html.push(parsed.html);
      i = parsed.next;
      continue;
    }

    const paragraph = [];
    while (i < lines.length) {
      const current = lines[i];
      if (
        /^\s*$/.test(current) ||
        /^\s*(`{3,}|~{3,})/.test(current) ||
        /^\s{0,3}#{1,6}\s/.test(current) ||
        /^\s{0,3}>\s?/.test(current) ||
        /^\s{0,3}([-*+]|\d+[.)])\s+/.test(current) ||
        /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(current) ||
        (current.includes('|') && i + 1 < lines.length && TABLE_SEPARATOR_RE.test(lines[i + 1]))
      ) {
        break;
      }
      paragraph.push(current);
      i += 1;
    }
    html.push(`<p>${paragraph.map((entry) => renderInline(entry)).join('<br>')}</p>`);
  }
  return html.join('\n');
}
