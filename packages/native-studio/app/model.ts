export type Prompt = {
  title: string
  slug: string
  category: string
  description: string
  body: string
  fields: string[]
  codes: string[]
  specs: { name: string; required: boolean; defaultValue?: string }[]
  pinned: boolean
}

// Search keys include precomputed pinyin initials.
function subsequence(text: string, term: string) {
  let start = 0
  for (const ch of term) {
    const i = text.indexOf(ch, start)
    if (i < 0) return false
    start = i + 1
  }
  return true
}
function score(r: Prompt, terms: string[]) {
  if (!terms.length) return 0
  const [title, slug, category, ...tags] = r.fields
  let sum = 0
  for (const t of terms) {
    const pts =
      title === t || slug === t
        ? 100
        : category === t || tags.includes(t)
          ? 90
          : title.startsWith(t) || slug.startsWith(t)
            ? 80
            : category.startsWith(t) || tags.some((s) => s.startsWith(t))
              ? 70
              : title.includes(t) || slug.includes(t)
                ? 60
                : tags.some((s) => s.includes(t))
                  ? 55
                  : category.includes(t)
                    ? 50
                    : r.codes.includes(t)
                      ? 49
                      : r.codes.some((s: string) => s.includes(t))
                        ? 45
                        : r.description.normalize("NFC").toLowerCase().includes(t)
                          ? 40
                          : r.body.normalize("NFC").toLowerCase().includes(t)
                            ? 20
                            : t.length >= 2 && r.fields.concat(r.codes).some((s: string) => subsequence(s, t))
                              ? 10
                              : 0
    if (!pts) return -1
    sum += pts
  }
  return sum + (r.pinned ? 6 : 0) + (tags.includes("常用") || tags.includes("frequent") ? 4 : 0)
}
export function search(rows: Prompt[], q: string) {
  const terms = q.normalize("NFC").toLowerCase().split(/\s+/).filter(Boolean)
  return rows
    .map((r) => ({ r, n: score(r, terms) }))
    .filter((x) => x.n >= 0)
    .sort((a, b) => b.n - a.n)
    .map((x) => x.r)
}
export function fill(row: Prompt | undefined, values: string[]) {
  if (!row) return ""
  return row.body.replace(/\{\{([^{}]*)\}\}/g, (token: string, raw: string) => {
    const i = row.specs.findIndex((s) => s.name === raw.split(":")[0].trim())
    return i < 0 ? token : values[i] || row.specs[i].defaultValue || (row.specs[i].required ? token : "")
  })
}
