// The composer owns debouncing and cancellation. Never return a partial prompt.
// Matching, rendering and ranking reuse Core so pinyin initials and 常用 weights stay in one place.
import { initials, render, searchScore } from './core/index.mjs'

export const DEFAULT_PREFIX = 'fa'
const PREFIX_RE = /^[a-z0-9_-]{1,16}$/
const fold = (s) => String(s ?? '').normalize('NFC').toLowerCase()

export function normalizePrefix(value) {
  const raw = typeof value === 'string' ? value.trim().replace(/^\/+/, '').toLowerCase() : ''
  return PREFIX_RE.test(raw) ? raw : DEFAULT_PREFIX
}

const termsOf = (text) => fold(text).split(/\s+/).filter(Boolean)
// Category heads accept text prefixes (写 → 写作) or ASCII pinyin initials (xz → 写作).
const isAsciiHead = (head) => /^[a-z0-9_-]+$/.test(head)
const isCategoryHead = (category, head) =>
  category.startsWith(head) || (isAsciiHead(head) && initials(category).startsWith(head))

function parseTail(tail, categories) {
  if (!tail.startsWith(':')) return { group: '', terms: termsOf(tail) }
  const parts = tail.slice(1).split(':')
  const head = parts[0].trim()
  const rest = parts.slice(1).join(':').trim()
  if (!head) return { group: '', terms: termsOf(rest) }
  const inCategory = categories.some((category) => isCategoryHead(category, head))
  if (inCategory) return { group: head, terms: termsOf(rest) }
  // A single token after the colon may be a keyword (e.g. /fa:rs → 润色).
  if (!rest) return { group: '', terms: [head] }
  return { group: '', terms: termsOf(head + ' ' + rest) }
}

export function complete(records, query, options = {}) {
  const prefix = normalizePrefix(options && typeof options === 'object' ? options.prefix : options)
  const folded = fold(query)
  if (!folded.startsWith(prefix)) return []
  const tail = folded.slice(prefix.length).replaceAll('：', ':').trim()

  const docs = []
  for (const doc of Array.isArray(records) ? records : []) {
    const f = doc.frontmatter || {}
    let text = typeof doc.body === 'string' ? doc.body : ''
    if (!text.trim()) continue
    if (/\{\{[^{}]+\}\}/u.test(text)) {
      // Expand templates with Core: defaults, inline defaults and DATE render; missing required values throw and stay out.
      try {
        text = render(text, {}, Array.isArray(f.variables) ? f.variables : [])
      } catch {
        continue
      }
      if (/\{\{[^{}]+\}\}/u.test(text)) continue
    }
    if (!text.trim() || text.length > 32768) continue
    const category = fold(f.category ?? doc.ref?.category ?? '')
    const slug = fold(f.slug ?? doc.ref?.slug ?? '')
    docs.push({ f, text, category, slug })
  }
  const categories = [...new Set(docs.map((d) => d.category).filter(Boolean))]
  const { group, terms } = parseTail(tail, categories)

  const found = []
  for (const d of docs) {
    if (group && !isCategoryHead(d.category, group)) continue
    let score = 0
    if (terms.length) {
      score = searchScore({
        title: String(d.f.title ?? d.slug),
        slug: d.f.slug ?? d.slug,
        category: d.category,
        tags: Array.isArray(d.f.tags) ? d.f.tags : [],
        description: d.f.description ?? '',
        pinned: !!d.f.pinned,
        body: d.text,
      }, terms)
      if (score < 0) continue
    }
    found.push({ ...d, score })
  }

  const common = (d) => (Array.isArray(d.f.tags) && d.f.tags.some((tag) => ['常用', 'frequent'].includes(fold(tag))) ? 1 : 0)
  found.sort((a, b) =>
    b.score - a.score ||
    Number(!!b.f.pinned) - Number(!!a.f.pinned) ||
    common(b) - common(a) ||
    a.category.localeCompare(b.category) ||
    a.slug.localeCompare(b.slug))

  let sorted = found
  if (!group && !terms.length) {
    const reps = new Map()
    for (const item of found) if (!reps.has(item.category)) reps.set(item.category, item)
    const pins = found.filter((x) => x.f.pinned)
    // Reserve slots for diverse categories even in a heavily pinned collection.
    sorted = [...new Set([...pins.slice(0, Math.max(1, 8 - reps.size)), ...reps.values(), ...pins, ...found])]
  }
  return sorted.slice(0, 8).map(({ f, text }, i) => ({
    id: 'fa-' + i,
    label: ((f.pinned ? '★ ' : '') + (f.category ?? '') + ' · ' + (f.title ?? f.slug ?? '')).slice(0, 200),
    insertText: text,
    description: [String(f.description ?? '').slice(0, 400), text.slice(0, 640)].filter(Boolean).join('\n\n'),
  }))
}
