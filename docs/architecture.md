# Architecture

FA Prompts keeps one Markdown library and exposes it through five surfaces that share a single core. This document describes the data model, the protocol and sync surfaces, the security boundaries, and — just as importantly — the difference between what is tested and what is only generated.

```text
              <library>/<category>/<slug>.md   (the only editable store)
              <library>/.fa-sync.json          (sync manifest, written by sync only)
              ~/.fa-prompts/config.json        (root + prefix)

                    packages/core  ·  openRepo / templates / search / revisions / sync
   ┌───────────────┬────────────────┬──────────────────┬──────────────────┬─────────────────┐
 CLI  (fa …)      MCP server       Sync engine       Studio (fa ui)     Cindy plugin
 packages/cli     packages/mcp     core/src/sync.mjs packages/studio    packages/cindy
```

## 1. Repository model

- **Layout.** `<root>/<category>/<slug>.md`. Exactly one category level. Files and folders whose names start with `.` are ignored by scans, as are non-`.md` files.
- **Identity.** A prompt is `{ category, slug }`, written `category/slug`. Both segments must match the front matter and the path. Segments are normalized to Unicode NFC and must not be empty, start or end with whitespace, start with `.`, end with a dot, equal `.` or `..`, contain `/ \ : * ? " < > |` or control characters, or match a Windows device name (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`, with or without an extension).
- **Collisions.** Duplicate categories or slugs are detected case-insensitively so a library written on Linux does not break on Windows or macOS.
- **Encoding.** Files are UTF-8. A BOM and CRLF line endings are accepted on read; the body is preserved verbatim (including line endings and the trailing newline) so external edits are never silently rewritten.
- **Links.** The root, every category directory and every prompt file are checked with `lstat` on each operation. Symbolic links and Windows junctions are reported (`UNSAFE_PATH`) and skipped, never followed outside the root.
- **Revisions.** A prompt's revision is `sha256:` + SHA-256 of its raw bytes. Any external edit changes it. Updates and deletes require the revision that was read; a mismatch returns `CONFLICT` and writes nothing. New prompts are created with exclusive open (`wx`); updates go through a hidden temp file in the same directory, `fsync`, a revision re-check and an atomic rename.
- **Scans.** Every API call rescans the library; there is no stale cache. A scan produces a read-only snapshot with a combined revision covering category directories, every `.md` path and content hash, and markers for links and bad files. Import previews are tied to that revision.
- **Bad files are isolated.** An unparsable or invalid file produces a diagnostic with its relative path, field and reason; every other prompt remains usable.

## 2. Front matter

Front matter is the YAML block between the first two `---` lines. The parser is a small hand-written subset, not a general YAML implementation.

Supported: top-level mappings, indentation-nested mappings, block sequences (including `- name: …` mapping items), inline sequences `[a, b]`, single- and double-quoted scalars with common escapes, block scalars (`|` and `>` with chomping), comments, blank lines, booleans and `null`/`~`.

Rejected with a diagnostic: anchors (`&`), aliases (`*`), custom tags (`!`), flow mappings (`{…}`), duplicate keys, tab indentation, multiple documents, bad indentation, unterminated quotes or sequences, and invalid UTF-8.

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `title` | string, non-empty | — | required |
| `slug` | string | — | required; must equal the file name without `.md` |
| `category` | string | — | required; must equal the folder name |
| `tags` | string array | `[]` | `常用` / `frequent` add search weight |
| `description` | string | `""` | one-line purpose |
| `pinned` | boolean | `false` | +6 search weight and first in sort order |
| `variables` | list of objects | `[]` | see below |

A `variables[]` item accepts `name` (required), `label`, `description`, `required` (boolean) and `defaultValue` (string). Unknown fields are errors so that an update never silently drops data. Declaring the same variable twice with identical metadata is a warning; conflicting metadata is an error. A declared variable that does not appear in the body is a warning.

## 3. Templates

Placeholders are `{{…}}`. The name is everything before the first colon, trimmed; everything after the first colon is the inline default, trimmed. `templateSpecs(body, rawSpecs)` is the single source of truth and returns specs in first-appearance order:

```js
templateSpecs('请用{{语气:自然克制}}的语气润色。{{DATE}}', [{ name: '语气', defaultValue: '正式' }])
// → [ { name: '语气', defaultValue: '自然克制', required: false, ... },
//     { name: 'DATE', defaultValue: '2026-12-26', required: false } ]   // UTC date
```

1. **Default resolution per variable:** first inline default in the body → YAML `defaultValue` → built-in `DATE` (current UTC date, `YYYY-MM-DD`). Anything else has no default.
2. **Required:** a variable with a default is optional (`required: false`); a YAML `required: false` on a variable with no default also makes it optional; all other variables are required.
3. **Duplicates:** a name appears once, at its first occurrence; its first occurrence decides the default.
4. **Rendering:** `render(body, values, rawSpecs)` validates each variable in order and fails on the first missing or blank required value (`VALIDATION_FAILED`, with `variable` and `reason: 'missing' | 'blank'`). Optional variables without a provided value use their default (or empty string). Every placeholder is replaced in a single pass with a replacer function — inserted values are never scanned again, so `{{DATE}}`, `$&`, `$1` or newlines inside a value stay literal. A provided value that is an empty string is used as-is for optional variables; for required variables it is rejected.
5. `variables(body)` still returns the list of names in first-appearance order, including `DATE` when it appears.

Templates are text only. Nothing renders through a shell, an engine or an evaluator.

## 4. Search

`repo.search(query)` and `searchScore(summary, terms)` share one scorer. `terms` are lower-cased strings. Each term scores the best matching field; if any term matches nothing the prompt is excluded (score `-1`).

| Match | Score |
| --- | --- |
| title or slug equals the term | 100 |
| category or a tag equals the term | 90 |
| title or slug starts with the term | 80 |
| category or a tag starts with the term | 70 |
| title or slug contains the term | 60 |
| a tag contains the term | 55 |
| category contains the term | 50 |
| pinyin initials equal the term | 49 |
| pinyin initials contain the term | 45 |
| description contains the term | 40 |
| body contains the term | 20 |
| term (length ≥ 2) is a subsequence of a name field or its initials | 10 |

Totals are summed over terms, then **+6** if `pinned`, **+4** if a tag is `常用` or `frequent`. Ties sort pinned first, then by code-point order of the relative path.

- `initials(text)` maps Han characters to pinyin initials using ICU's Mandarin pinyin collation against a 23-letter boundary table (`阿八擦搭…匝`); non-Han characters pass through lower-cased. Polyphonic characters follow the default reading — this is approximate by design and needs no dictionary.
- `repo.search({ text, prefix })`: a leading `<prefix>:` or `/<prefix>:` is stripped when it equals `prefix` (default `fa`), so pasted command syntax works as a query. Multiple terms are separated by whitespace and all must match (AND). `category`, `tags` (all must match) and `pinnedOnly` filter before scoring; `limit` truncates after sorting.

## 5. Core API

`packages/core/src/index.mjs` is a single file with only `node:` imports, because `scripts/stage-plugin.mjs` copies it verbatim into the Cindy plugin.

| Export | Purpose |
| --- | --- |
| `openRepo(root)` | Validates the root once and returns async methods: `list(query?)`, `read(ref)`, `search(query)`, `validate()`, `write(document, { mode: 'create' \| 'update', expectedRevision? })`, `remove(ref, { expectedRevision })`, `exportAll()`, `previewImport(bundle)`, `applyImport(bundle, preview, { conflictPolicy })`, `index()`, `scan()`, `status()`. |
| `variables(body)` | Placeholder names in first-appearance order. |
| `templateSpecs(body, rawSpecs)` | Resolved variable specs (defaults, `required`). |
| `render(body, values, rawSpecs)` | Single-pass text rendering. |
| `initials(text)` | Pinyin initials for search. |
| `searchScore(summary, terms)` | Score one summary against lower-case terms (`-1` on a miss). |
| `FaError` | Error with a stable `code` (`INVALID_INPUT`, `NOT_FOUND`, `CONFLICT`, `VALIDATION_FAILED`, `IO_ERROR`, `UNSAFE_PATH`, …) and optional `details`. |
| `FA_EXPORT_FORMAT`, `FA_EXPORT_VERSION` | `'fa-prompts-export'`, `1`. |

**Exchange bundle.** `{ format: 'fa-prompts-export', version: 1, exportedAt, prompts: PromptDocument[] }`; each document is `{ ref, frontmatter, body, relativePath }` (no revision). Import validates the whole bundle and its format/version first. `previewImport` classifies items into additions, duplicates, conflicts and invalid entries against the current snapshot. `applyImport` re-checks that snapshot revision, refuses if any item is invalid, and applies a conflict policy: `skip` (default; existing files are kept), `overwrite` (guarded by the existing file's revision) or `error`.

## 6. MCP server

`packages/mcp` is a zero-dependency MCP server over newline-delimited JSON-RPC 2.0.

- **Transports.** `fa mcp` (stdio; stdout carries protocol messages only, diagnostics go to stderr) and `fa mcp --http` / `--http` on the MCP binary, a stateless Streamable HTTP endpoint at `http://127.0.0.1:37371/mcp` that returns plain JSON (no SSE stream, no sessions).
- **Versions.** `initialize` echoes `2025-06-18`, `2025-03-26` or `2024-11-05` when asked for one, otherwise answers `2025-06-18`. `ping` returns `{}`. Notifications (no `id`) never get a response.
- **Capabilities.** `prompts: { listChanged: false }` and `tools: { listChanged: false }`. Methods outside the table below return `-32601`.

| Surface | Request | Result | Notes |
| --- | --- | --- | --- |
| `initialize` | `protocolVersion`, client info | `{ protocolVersion, capabilities, serverInfo, instructions }` | unknown version falls back to the latest |
| `ping` | — | `{}` | |
| notifications | any method without `id` | no response (`202` over HTTP) | |
| `prompts/list` | optional `cursor` | `{ prompts, nextCursor? }` | 20 per page; cursor is opaque and bound to a fingerprint of names, revisions and paths — a changed library invalidates it (`INVALID_CURSOR`, `reason: "stale"`) |
| `prompts/get` | `name`, `arguments?` | `{ description, messages: [{ role: "user", content: { type: "text", text } }] }` | arguments `arg_0…arg_{n-1}` as strings; defaults from `templateSpecs`; errors `UNKNOWN_ARGUMENT`, `MISSING_ARGUMENT`, `BLANK_ARGUMENT`, `INVALID_ARGUMENT_TYPE`, `INVALID_NAME`, `NOT_FOUND` |
| `tools/list` | — | `{ tools }` | `fa_search`, `fa_get`, `fa_render`, plus `fa_create` only with `--allow-write` on stdio |
| `tools/call` | `name`, `arguments` | `{ content: [{ type: "text", text }], structuredContent?, isError? }` | unknown tools and bad arguments return `-32602` with a stable `data.code` |
| `resources/*`, `completion/*`, any other method | — | error `-32601` | not provided |

**Names.** A prompt's MCP name is `fa_<hex(category)>_<hex(slug)>` — lower-case UTF-8 hex of each segment. Hex contains no `_`, so the two segments cannot be confused; the name contains only `[a-z0-9_]`. `prompts/get` and the tools accept only the canonical form; upper-case hex, odd lengths, empty segments, legacy colon forms and invalid UTF-8 are rejected, so one prompt has exactly one name.

**Tools.**

| Tool | Purpose | Write? |
| --- | --- | --- |
| `fa_search` | core search with `query`, `category`, `tags`, `pinned_only`, `limit` (1–50, default 20); returns stable names, titles, categories, tags and variable names | no |
| `fa_get` | metadata, template and the `arg_N` table for one prompt | no |
| `fa_render` | render one prompt with `arg_N` string arguments and return the text | no |
| `fa_create` | create a new prompt with `title`, `category`, `slug`, `body` (+ optional fields) through core's exclusive create | only when stdio is started with `--allow-write` |

HTTP mode is always read-only: `--http` and `--allow-write` are mutually exclusive. The HTTP handler accepts only `POST /mcp`, only `Content-Type: application/json`, only a `Host` header equal to `127.0.0.1:<port>`, and an absent or exactly `http://127.0.0.1:<port>` `Origin`; it rejects an unsupported `mcp-protocol-version` header (`400`), bodies over 1 MiB (`413`) and malformed JSON (`400`), answers notifications with `202` and never reflects input. It is reachable by any local process on the machine, which is the threat model the read-only restriction exists for.

### The eight-client MCP matrix

`fa mcp-config <client>` renders the snippet for each client from `packages/mcp/src/configs.mjs`. It prints; it never edits a client's files. All stdio clients launch `node <repo>/packages/mcp/src/bin.mjs --root <absolute library> [--prefix <p>]`.

| Client | Destination for the printed snippet | Shape | Verified in this repo |
| --- | --- | --- | --- |
| Claude Code (`claude`) | project `.mcp.json`, or `claude mcp add-json fa-prompts '<entry>'` | `mcpServers["fa-prompts"]` with `type: "stdio"`, `command: "node"`, `args`, `env: {}` | snippet generated and asserted in tests; live client not exercised |
| Codex CLI (`codex`) | `~/.codex/config.toml` or project `.codex/config.toml` | `[mcp_servers.fa-prompts]` with `command` and `args` (TOML) | **checked live with Codex CLI 0.180.0 (app-server)**: the generated TOML stdio config discovered the three read-only tools |
| Cursor (`cursor`) | `~/.cursor/mcp.json` or project `.cursor/mcp.json` | `mcpServers["fa-prompts"]` with `command`, `args`, `env` | snippet generated; live client not exercised |
| Windsurf (`windsurf`) | `~/.codeium/windsurf/mcp_config.json` | `mcpServers["fa-prompts"]` with `command`, `args`, `env` | snippet generated; live client not exercised |
| Cline (`cline`) | MCP Servers → Configure MCP Servers (`cline_mcp_settings.json`) | `mcpServers["fa-prompts"]` plus `disabled: false`, `autoApprove: []` | snippet generated; live client not exercised |
| Zed (`zed`) | `settings.json` → `context_servers` | `context_servers["fa-prompts"]` with `command`, `args`, `env` | snippet generated; live client not exercised |
| OpenCode (`opencode`) | `opencode.json` / `opencode.jsonc` | `mcp.servers["fa-prompts"]` with `type: "local"`, `command: ["node", …]` | snippet generated; live client not exercised |
| Cindy (`cindy`) | Cindy's MCP connection form — not an importable file | `{ "name": "fa-prompts", "transport": "http", "url": "http://127.0.0.1:37371/mcp" }` | form values generated and the loopback HTTP server tested; **Cindy form not connected** |

`cindy` is the only entry that is not stdio: the form takes a name, a transport (HTTP/SSE) and a URL, so it is paired with `fa mcp --http`, which serves the same library read-only on `127.0.0.1:37371/mcp`. In the one live client check so far, **Codex CLI 0.180.0** discovered the three read-only tools both through the generated TOML stdio configuration and through a separately configured loopback HTTP server. The other six clients have not been exercised against installed software; their rows describe the configuration shape only.

## 7. Sync engine and the seven-target matrix

`fa sync` converts each prompt into the format a target agent reads and writes it into a namespace owned by FA. The seven targets fall into three kinds, and only five of them produce slash commands:

| Target | Kind | Managed file (`<base>` = home, or the project with `--project`) | Invocation / use | Argument form | Refused instead of mangled |
| --- | --- | --- | --- | --- | --- |
| `claude` | native slash command | `.claude/commands/<prefix>/<category>/<slug>.md` (YAML front matter + Markdown) | `/<prefix>:<category>:<slug>` | `$ARGUMENTS[0]`… + `argument-hint` | > 9 variables; body contains `` !`…` `` or a line starting with `!` |
| `codex` | legacy slash command (prompts) — not verified on Codex 0.180.0, may not be supported by newer versions | `.codex/prompts/<prefix>-<category>-<slug>.md` (YAML front matter + Markdown) | `/prompts:<prefix>-<category>-<slug>` | `$1`…`$9` + `argument-hint` | > 9 variables |
| `cursor` | native slash command | `.cursor/commands/<prefix>-<category>-<slug>.md` (plain Markdown, first line is an HTML-comment marker) | `/<prefix>-<category>-<slug>` | `$1`…`$9` | > 9 variables; literal `$ARGUMENTS` or `$1`–`$99` text (no escape syntax) |
| `gemini` | native slash command (TOML) | `.gemini/commands/<prefix>/<category-ascii>/<slug-ascii>.toml` (`description` + `prompt = """…"""`) | `/<prefix>:<category-ascii>:<slug-ascii>` | every placeholder becomes `{{args}}`, and every `{{args}}` receives the same whole argument string | body contains `!{…}` or `@{…}` |
| `opencode` | native slash command | with `--project`: `<project>/.opencode/commands/<prefix>/<category>/<slug>.md`; otherwise `<home>/.config/opencode/commands/<prefix>/<category>/<slug>.md` (YAML front matter, `description` only) | `/<prefix>/<category>/<slug>` | `$1`…`$9` | > 9 variables; body contains `` !`…` `` or literal `$ARGUMENTS` / `$<digits>` text |
| `skill` | Agent Skill (not a slash command) | `.agents/skills/<prefix>-<category-ascii>-<slug-ascii>/SKILL.md`; only prompts tagged `skill` | picked up by the agent's skill discovery | inline/YAML defaults written into the body; `{{DATE}}` and other `{{variables}}` stay literal | — (prompts without the tag are simply not exported) |
| `openwebui` | JSON export for manual import | `.fa-prompts/openwebui/<prefix>-<category>-<slug>.json` (`[{ command, name, content, tags, faPromptsSync }]`) | import in Open WebUI; there the command is `/<prefix>-<category>-<slug>` | `{{name \| text:default="…"}}`, `{{name \| text:required}}`, `{{name}}`; `DATE` → `{{CURRENT_DATE}}` | command with whitespace; variable name with whitespace, `\|`, `{`, `}`; default with `"`, `\|`, `}` or newline |

Notes that matter when reading the table:

- **ASCII names.** Gemini command names and Agent Skill names are restricted, so `asciiSegment()` romanises Han characters with `initials()` (`写作` → `xz`, `润色` → `rs`, `开发` → `kf`), lower-cases ASCII, collapses other runs to `-`, and appends a short hash when the result would be empty or too long. Skill names are `<prefix>-<category>-<slug>`, capped at 64 characters with a hash suffix.
- **Invocation strings** are computed by `targetInvocation()` for display; the table shows what a user types in that client. For a custom prefix, replace `fa` with the prefix. The Open WebUI JSON only stores the command name without the leading slash.
- **Gemini's single placeholder.** Gemini CLI substitutes one raw `{{args}}` string, and every `{{args}}` in the file is that same string: separate values cannot be filled per variable, and the order of arguments does not change that. A two-variable prompt like `写作/outline` produces `为{{args}}拟一份关于「{{args}}」的长文提纲` — both slots get the identical argument text — and inline defaults are dropped. A one-variable prompt behaves as expected. `convertPrompt()` returns a warning for multi-variable prompts, but the CLI does not currently print it.
- **Codex `prompts` is legacy.** The `/prompts:…` files follow Codex's older custom-prompt format. Codex CLI 0.180.0 was checked live through `skills/list` (below), not through these prompt files; newer Codex versions may not load them. Use the `skill` target for Codex when live-verified behaviour matters.
- **Skill inlining.** `renderSkillBody()` replaces `{{name:default}}` and YAML `defaultValue` with the default text, leaves `{{DATE}}` for the host to fill, and keeps other `{{name}}` placeholders as written. Removing the `skill` tag later is treated like removing the prompt.
- **Open WebUI variables.** A prompt whose `DATE` has no explicit default maps to Open WebUI's built-in `{{CURRENT_DATE}}`. Inline defaults take precedence over YAML defaults; `required: false` without a default becomes a plain `{{name}}`.

**Ownership, markers and the manifest.** Each target stores a marker in the position its format tolerates:

| Target | Marker location |
| --- | --- |
| `claude`, `codex`, `opencode`, `skill` | YAML comments inside the front matter: `# fa-prompts-sync: v1`, `# fa-target: <target>`, `# fa-ref: <category>/<slug>` |
| `gemini` | `#` comment lines at the top of the TOML file |
| `cursor` | HTML comment on line 1: `<!-- fa-prompts-sync: v1 \| fa-target: cursor \| fa-ref: … -->` |
| `openwebui` | `faPromptsSync: { version, target, ref }` inside the JSON object |

`<library>/.fa-sync.json` records `lastRun` (target, mode, timestamps, status, counts, per-entry results) and `targets.<target>` (`destinationRoot`, `prefix`, `updatedAt`, and `files` keyed by managed relative path with `ref`, `sourcePath`, `digest`, `syncedAt`). Manifest records are trusted only when the relative path equals `targetRelativePath(target, ref, { prefix })` for that target and prefix.

A managed file is updated only when **all three** hold: the manifest has a record for its exact managed path, the file carries the matching marker, and the file's current SHA-256 equals the recorded digest. Missing files are created with exclusive create (`wx`); different content with a matching digest becomes an update through a temp file and rename; identical content is unchanged. Everything else is a conflict and leaves the file untouched — an unmarked file at the destination, a marked file with no manifest record, or a file edited after the last sync.

**Cleaning.** Without `--clean`, a managed file whose source prompt is gone (or no longer tagged `skill`) is reported as a conflict and kept. Clean-up has two explicit modes and neither writes anything without `--apply`:

- `--clean` (orphans only) plans `remove` for a managed file whose source prompt is gone (or untagged for `skill`), whose marker matches, whose digest still matches what FA last wrote, and whose path is the exact managed path inside the destination root. Non-orphan prompts are just `unchanged`/`update` as usual, and the run stays a normal sync for them. Because `repo.list()` hides invalid files, `--clean` first runs `repo.validate()` and refuses the whole target (an `error`, exit `1`, nothing removed) if the library has validation errors. Apply re-checks the source, the manifest record and the digest right before `unlink`.
- `--clean --all-managed` is a full rollback of the target's namespace: the plan walks every record in the manifest for this target, destination root and prefix — including prompts that still exist — and marks each on-disk file `remove` when it is readable, carries the matching marker, and its SHA-256 still equals the recorded digest. Edited files become `conflict` and keep both the file and their manifest record; files already absent are skipped; unmarked or hand-written files that were never in the manifest are neither listed nor touched. Nothing is created or updated in this run, and the validation gate is not applied (rollback does not need to decide which prompts were removed). `--all-managed` alone or together with `--watch` is a usage error (exit `2`).
- In both modes the `.fa-sync.json` record is dropped for files that were removed or already gone, and other targets are untouched. A preview with no conflicts exits `0`; a rollback that leaves a hand-edited file as a conflict still removes the verified files and exits `1`.

**Collisions and blocking.** Desired relative paths are compared case-insensitively per target. If two prompts share a path, every colliding entry is marked `conflict` and, on `--apply`, `blocked: true` is returned and no file is written or deleted for that target.

**Path safety.** The destination root's whole ancestor chain (up to the volume root), the library root, every category and every destination file are checked with `lstat`; a symbolic link or junction anywhere is refused. Directories are created one level at a time only after checking the existing chain. Source prompts are re-read at apply time and must still produce the planned digest. `--watch` polls the library's core revision (plus a debounced `fs.watch`) and re-runs every target.

**Limits.**

- Sync never writes drafts, never sends a message and never executes prompt text. Arguments are supplied by the user when invoking the command in the client.
- The targets follow each client's documented format, and the files, markers, arguments, refusals and clean modes above are covered by tests with temporary homes. Codex CLI 0.180.0 was checked live for two things: MCP (stdio TOML and loopback HTTP) and `skills/list` recognizing the two synced Agent Skill folders (`fa-kf-debug`, `fa-kf-review`). Its legacy `/prompts:…` command files, and the synced files of Claude Code, Cursor, Gemini CLI, OpenCode and Open WebUI, were not invoked inside those clients.
- Only one category level is supported. Gemini CLI has one `{{args}}` string shared by every placeholder (it cannot fill separate variables); Cursor and OpenCode cannot escape literal `$` parameter text; Open WebUI imports are one command per JSON file.
- `--watch` relies on the library revision; changes made directly in target folders are not watched, and the next run will report them as conflicts if the digest no longer matches.

## 8. Local Web Studio

`packages/studio` is started by `fa ui` (or `node packages/studio/bin.mjs`). It listens on `127.0.0.1` with an OS-assigned port unless `--port` is given, and prints the URL.

- **Transport security.** Every request must carry `Host: 127.0.0.1:<port>` or `localhost:<port>` (anti-DNS-rebinding). A present `Origin` must be the exact same origin. API routes require the per-launch random token `X-FA-Token`, which is embedded only into the served HTML page. Mutating methods additionally require a same-origin `Origin` (and `Sec-Fetch-Site` of `same-origin` or `none` when present) and `Content-Type: application/json`; bodies are capped at 16 MiB.
- **Static surface.** An exact-path allowlist: `/`, `/index.html`, `/app.js`, `/lib.js`, `/studio.css`, `/icon.png`. HTML receives a restrictive CSP (`default-src 'none'`, self-only scripts and connections, no framing, no forms); responses carry `X-Content-Type-Options`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer` and no-store caching.
- **API.** `GET /api/index` (categories, prompts, issues), `GET /api/search`, `GET/POST/PUT/DELETE /api/prompt` (read, exclusive create, revision-checked update, revision-checked delete), `POST /api/specs` (resolved variables), `POST /api/render` (text output), `GET /api/sync` (manifest status, read-only), `GET /api/export`, `POST /api/import/preview`, `POST /api/import/apply`. All writes go through the same core functions as the CLI, so the same revision, link and validation checks apply.
- **Front end.** A dependency-free static page with the hoarfrost-silver dark and light themes, a category list, core-scored search, a Markdown editor with preview, a variable form that copies the rendered text, sync status, and export / preview / import. It never sends prompts anywhere; copying is done by the browser.

## 9. Cindy plugin

`packages/cindy/plugin` is a Cindy plugin (identifier `fa-prompts`) that reuses the same Markdown library.

- **Host surface.** A global sidebar section (library management: pick a folder, categories, prompts, pinning, import/export, prefix), a task composer toolbar popover (`FA` button, `Mod+Alt+F`) for search, variable filling and draft insertion, a `/` completion provider, a plugin setting for the prefix, and one agent-facing capture tool (`fa_capture`).
- **Permissions.** The bundled Node process runs with the signed-in account's file permissions; the code restricts operations to the folder chosen through the system picker and stores only the folder reference and its identity. The plugin requests no network, chat-history or send-message permissions. Draft insertion defaults to append; replacement reads the Tiptap draft by revision and refuses to overwrite on conflict. There is no send operation anywhere in the plugin.
- **Completion.** `fa_complete` queries locally with the core scorer (`initials`, `searchScore`), configured prefix, category filter and keywords. Plain prompts are offered for direct insertion; templates and bodies over 32,768 UTF-16 code units are excluded from direct insertion and go through the toolbar instead.
- **Capture.** `fa_capture` accepts only text the user explicitly quoted. It shows a preview bound to the content digest, target, conversation and one-time validity; only an explicit confirm creates a new file with exclusive create. Cancellation, replay or an existing file creates nothing.
- **Core reuse.** `scripts/stage-plugin.mjs` copies `packages/core/src/index.mjs` into `plugin/node/core/index.mjs` and `scripts/verify-workspace.mjs` fails if the copies differ.

## 10. Verified, generated and untested

**Covered by automated tests in this repository** (run with `npm test`; the CI workflow is configured to run them on Node 20, 22 and 24):

- Core: parsing, validation and diagnostics, write round-trips with BOM/CRLF, exclusive create, revision conflicts, delete, link/junction refusal, template resolution and single-pass rendering, search scoring, export/import preview/apply and snapshot re-checks.
- CLI: every command, configuration precedence, exit codes, isolated `HOME`/`TMP` for all tests, `init` starter copy without overwrite, `new`, `render`, `copy` fallback, `doctor`, `sync` for all seven targets with dry-run/apply/`--clean`/`--clean --all-managed`/`--project`/`--watch`/prefix/collision/link refusal, `mcp`, `mcp-config` for all eight clients, `ui` startup.
- Sync engine (`tests/sync.test.mjs` and CLI suites): destinations, names and invocations for all seven targets, per-target conversion, escaping and refusals, markers, dry-run writes nothing, apply then idempotent re-apply, hand-edited and unmarked files kept as conflicts, orphan-only `--clean` versus `--clean --all-managed` rollback (preview, apply, hand-edits kept, manifest records), skill-tag removal, link refusal on every chain level, home versus project manifest scopes, and collision blocking.
- MCP: protocol negotiation, notifications, errors, name mapping, pagination and stale cursors, rendering and argument validation, tools, stdio end-to-end, HTTP host/origin/content-type/payload guards.
- Studio: server security checks and API behaviour against a temporary library; UI flows in a headless browser when one is available.
- Cindy plugin: completion logic and a simulated host driving the real Node stdio worker; UI page tests in a headless browser when available.
- Smoke test: a disposable library and synthetic home exercising CLI, MCP and sync together.

**Checked live against a real client:**

- **Codex CLI 0.180.0 (app-server), MCP**: with the generated `[mcp_servers.fa-prompts]` TOML stdio configuration, and separately with a loopback HTTP endpoint (`fa mcp --http`), Codex discovered the three read-only tools `fa_search`, `fa_get` and `fa_render`.
- **Codex CLI 0.180.0, Agent Skills**: its `skills/list` recognized the two skill folders written by `fa sync skill` (`fa-kf-debug`, `fa-kf-review`, from the starter prompts tagged `skill`).
- The Codex behaviour was checked in an isolated environment; the legacy Codex `prompts` target (`/prompts:fa-…` files) was **not** verified and is treated as legacy.

**Generated but not exercised against live third parties:**

- MCP configuration snippets for Claude Code, Cursor, Windsurf, Cline, Zed and OpenCode: the text is tested, the connection is not. The Cindy loopback HTTP endpoint is tested and was used from Codex CLI, but **the Cindy MCP form itself has not been connected**.
- Synced command files inside installed agents: files, markers and argument conversion are tested against temporary homes; invoking `/fa:分类:短名`, the legacy `/prompts:fa-…` files, Cursor commands, Gemini commands, OpenCode commands or Open WebUI imports in real clients is not (the Codex `skills/list` check above covers only the `skill` target).
- Windows junctions and POSIX symlinks are tested where the platform allows creating them; behaviour of a specific client's parser on a newer version may differ from the documented format.

**Not done in this repository:** publishing to npm, installing the Cindy plugin into anyone's account, pushing to a remote, writing to a real `~/.claude`, `~/.codex`, `~/.cursor`, `~/.gemini`, `~/.config/opencode` or plugin data folder.

## 11. Non-goals

- Editing prompts from MCP over HTTP, or any write tool over the network.
- Sending messages, executing prompt text, or reading chat history.
- Multi-level categories, attachments, or a database-backed store.
- Hosting, accounts or telemetry.
