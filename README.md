# FA Prompts

**Your coding-agent prompts, kept in one plain Markdown folder and usable from any agent.**

Write a prompt once. Find it by keyword, pinyin initials or `/fa` in your agent, fill in its variables, and drop the result into an editable draft — never sent for you. The same folder is served to every MCP client, a built-in local web Studio, sync into the native commands, skill folder and import file of seven agent targets, and a Cindy plugin.

Plain files. No account, no cloud, no network. Node.js 20, 22 or 24. Zero runtime dependencies.

## Windows native reader

![FA Prompt Studio on Windows with the travel writing example and two fields](docs/native/studio-light.png)

Try the 16 bundled Chinese prompts in the Windows desktop app. Search for `lxsj`, change the city and theme, then press Enter to copy the full text. F2 switches themes. F3 opens a compact search window and keeps your answers.

Use a source checkout with Node.js 20, 22 or 24 and [Native Shell 0.11.1](https://github.com/longbridge/nsh/releases/tag/v0.11.1). Run from the repository root.

```powershell
node packages/native-studio/run.mjs start
```

Edits, stars and answers last until you close the app. For persistent Markdown files, use `fa ui` or the CLI. See the [native guide and screenshots](docs/native-studio.md) for build and test commands, keyboard controls and Windows IME limitations. [Browse the native source](packages/native-studio).

## Web Studio

![FA Prompts Studio, dark theme](docs/studio-dark.png)

*FA Studio (`fa ui`), dark theme.*

![FA Prompts Studio, light theme](docs/studio-light.png)

*FA Studio (`fa ui`), light theme.*

## Why FA Prompts

- **One folder is the whole library.** Every prompt is a UTF-8 Markdown file at `<library>/<category>/<slug>.md` with a small YAML front matter block. Edit it in any editor, diff it in Git, back it up with your files. Nothing is hidden in a database, and no surface keeps a second copy.
- **The same library works everywhere.** The CLI manages it; an MCP server offers it to agents as prompts and tools; `fa ui` opens it in a local browser Studio; `fa sync` renders it into native slash commands (Claude Code, Codex CLI, Cursor, Gemini CLI, OpenCode), an Agent Skill folder (`skill`) or a JSON export for Open WebUI (`openwebui`); the Cindy plugin brings `/fa`, a variable form and draft insertion into Cindy.
- **Variables that behave.** `{{语气:自然克制}}` pre-fills a sensible default, `{{DATE}}` fills today's UTC date, and required fields cannot be blank. Values are substituted once and stay literal, so a value containing `{{…}}` or `$1` is never re-expanded.
- **Safe by default.** `fa sync` only previews until you pass `--apply`. It only touches files it created itself. It never deletes unless you ask for `--clean`. It never overwrites a file you edited. Studio and the optional MCP HTTP mode listen on loopback only and refuse cross-origin requests.
- **Search that fits Chinese and English.** Rankings cover titles, slugs, categories, tags, descriptions, bodies and pinyin initials, with pinned prompts and prompts tagged `常用` / `frequent` ranked higher. No usage history is collected to do it.

## 30-second quick start

Requirements: **Node.js 20, 22 or 24**. Nothing to install.

FA Prompts is **not published to npm yet**, so the short `fa` command is not on your PATH by default. Run the CLI through `node packages/cli/src/bin.mjs`, or link the repository once to get `fa`:

```sh
# from the repository root
node packages/cli/src/bin.mjs init     # 1. create your library with 7 starter prompts
node packages/cli/src/bin.mjs ui       # 2. open the local Studio in your browser
```

`init` creates `~/.fa-prompts/prompts` (`%USERPROFILE%\.fa-prompts\prompts` on Windows), copies the seven starter prompts from `examples/starter/` without overwriting existing files, validates the library, and prints one-line setup commands for the agents it detects. Add `--no-examples` for an empty library, or pass a directory: `fa init <dir>`.

A typical first run looks like this (the detected agents depend on your machine):

```text
已初始化提示词仓: ~/.fa-prompts/prompts
示例提示词: 新增 7 条，已存在跳过 0 条（只增不覆盖）
  + Research/brief
  + 写作/outline
  + 写作/润色
  + 协作/handoff
  + 开发/architecture
  + 开发/debug
  + 开发/review
校验: 通过（7 条提示词，0 个问题）

已探测到 1 个 Agent：
  · Claude Code

一步接入：
  fa sync claude --apply        # Claude Code
  fa mcp-config claude          # Claude Code MCP

接下来：
  fa list                查看提示词
  fa doctor              体检仓库、同步与 MCP/Studio 就绪度
  fa ui                  打开本地 Web Studio
```

The CLI's own messages are in Chinese. To get the short `fa` command before an npm release exists, link the package locally from the repository root (`npm link`, which creates a global link on your machine); the binary names are `fa` and `fa-prompts`. Every command below also works as `node packages/cli/src/bin.mjs <command>`.

Try a few things right away:

```sh
fa search /fa:rs        # pinyin initials: 写作/润色 comes first
fa show 写作/润色        # front matter, variables (语气, optional, default 自然克制), body
fa render 写作/润色      # renders with the default; add --var 语气=克制 to override
fa copy 写作/润色        # renders and copies to the system clipboard
fa doctor               # read-only health check: config, library, sync, MCP, Studio
```

## What a prompt looks like

`examples/starter/写作/润色.md`, which `fa init` copies to `<library>/写作/润色.md`:

```markdown
---
title: 润色
category: 写作
slug: 润色
tags: [写作, editing, 常用]
description: 保留事实和作者口吻，删去重复。
pinned: true
variables: []
---
请用{{语气:自然克制}}的语气润色下文。保留人称、数字、专名和不确定性。把抽象判断改成原文已有的具体动作，删去重复的铺垫。遇到歧义时保留原意，在文末单列需要作者确认的一处问题。

先给可直接替换的正文，再用一句话解释改动最大的一处。

原文：
```

- The folder name is the `category`; the file name without `.md` is the `slug`. Both must match the front matter, and a prompt is referenced as `category/slug` (for example `写作/润色`).
- Only one level of category is allowed. Names are Unicode NFC, case-insensitively unique, and may not contain path separators, colons, control characters, device names, or trailing dots/spaces.
- Front matter fields: `title` (required), `slug` (required), `category` (required), `tags` (string array, default `[]`), `description` (string, default empty), `pinned` (boolean, default `false`), `variables` (array, default `[]`). Unknown fields are reported as errors, so an update never silently drops data.
- `variables[]` entries accept `name`, `label`, `description`, `required` and `defaultValue`.
- The YAML parser is a deliberately small, safe subset: mappings, block lists, inline arrays, quoted strings and block scalars. Anchors, aliases, custom tags, duplicate keys and tab indentation are rejected with a file-relative path and a reason. One bad file does not take down the rest of the library.
- Pinned prompts and prompts tagged `常用` or `frequent` rank higher in search. Nothing else is tracked about your usage.

### Templates

| Syntax | Meaning |
| --- | --- |
| `{{name}}` | Required. Missing or blank values block rendering. |
| `{{name:default}}` | Optional, pre-filled with `default`. Anything after the first colon is the default, trimmed. |
| `{{DATE}}` | Optional. Today's date in UTC as `YYYY-MM-DD`. |
| YAML `defaultValue` | Optional fallback when the body has no inline default. |

The first source found wins: inline default, then YAML `defaultValue`, then `DATE`. A variable with any default is optional; the first occurrence of each name decides its position and its default. Rendering replaces each placeholder once and inserts values literally — `{{…}}`, `$&`, `$1` and newlines in a value are plain text. Templates only produce text; they never execute anything.

## Search

`fa search`, Studio's search box and the `/fa…` completion candidate source all use the same scorer from `packages/core`:

- Exact title or slug 100 · exact category or tag 90 · title/slug prefix 80 · category/tag prefix 70 · title/slug contains 60 · tag contains 55 · category contains 50 · pinyin initials match 49 · initials contains 45 · description 40 · body 20 · subsequence of a name field 10.
- Every hit gets **+6** for `pinned` and **+4** for the tag `常用` or `frequent`.
- Every term must match somewhere; if one term misses everything the prompt is not returned. Ties keep pinned prompts first, then stable relative path.
- Pinyin initials come from the ICU Mandarin collation (`润色` → `rs`, so `/fa:rs` finds it). Polyphonic characters use their default reading, so an unusual reading can be missed; use a regular keyword in that case.
- A leading `<prefix>:` or `/<prefix>:` is stripped when it matches your configured prefix, so `/fa:写作` can be pasted straight into search. Fuzzy subsequence matching (score 10) can return loosely related prompts; terms of one character only match by the higher rules.

## Connect your agent over MCP (8 clients)

Start the MCP server directly or let a client launch it:

```sh
fa mcp                       # stdio server for your current library (read-only)
fa mcp --http                # read-only Streamable HTTP on http://127.0.0.1:37371/mcp
fa mcp-config <client>       # print the configuration snippet for one client
fa mcp-config --list         # claude codex cursor windsurf cline zed opencode cindy
```

`fa mcp-config <client>` only prints a snippet (or prints a form to copy); it never writes a client configuration file. The seven stdio clients all launch `node <repo>/packages/mcp/src/bin.mjs --root <absolute library> [--prefix <p>]`.

| Client | `fa mcp-config` | Where the snippet goes | Shape |
| --- | --- | --- | --- |
| Claude Code | `claude` | project `.mcp.json`, or `claude mcp add-json fa-prompts '<entry>'` | JSON `mcpServers.fa-prompts`, `type: "stdio"` |
| Codex CLI | `codex` | `~/.codex/config.toml` or project `.codex/config.toml` | TOML `[mcp_servers.fa-prompts]` |
| Cursor | `cursor` | `~/.cursor/mcp.json` or project `.cursor/mcp.json` | JSON `mcpServers.fa-prompts` |
| Windsurf | `windsurf` | `~/.codeium/windsurf/mcp_config.json` (or the Cortex-managed `mcp_config.json`) | JSON `mcpServers.fa-prompts` |
| Cline | `cline` | MCP Servers → Configure MCP Servers (`cline_mcp_settings.json`) | JSON `mcpServers.fa-prompts` with `disabled` / `autoApprove` |
| Zed | `zed` | `settings.json` → `context_servers` | JSON `context_servers.fa-prompts` |
| OpenCode | `opencode` | `opencode.json` / `opencode.jsonc` | JSON `mcp.servers.fa-prompts`, `type: "local"` |
| Cindy | `cindy` | Cindy's MCP connection form (name / transport / URL) — not an importable file | `{ "name": "fa-prompts", "transport": "http", "url": "http://127.0.0.1:37371/mcp" }` |

Cindy's form accepts an HTTP/SSE URL rather than a stdio command, so for Cindy start the loopback server first with `fa mcp --http` (point it at another library with `fa mcp --root <dir> --http`, or `fa --root <dir> mcp --http` — global options work on either side of `mcp`) and enter the values above. The HTTP mode is always read-only; it refuses `--allow-write`, non-loopback `Host` headers, cross-origin `Origin` headers and non-JSON bodies.

What the server exposes to a connected client:

- **MCP Prompts** — `prompts/list` (pages of 20, opaque cursor that goes stale when the library changes) and `prompts/get` (arguments `arg_0`, `arg_1`, … as strings, defaults applied from the same template rules).
- **MCP Tools** — `fa_search`, `fa_get`, `fa_render` (read-only), plus `fa_create` only when stdio is started with `--allow-write`. `fa_create` can only create a new prompt with exclusive create; it never modifies or deletes an existing one.
- Prompt names are stable ASCII identifiers `fa_<hex(category)>_<hex(slug)>`; the Chinese title and description travel in the prompt metadata. Prompt text is returned as `user` content for the client and user to decide what to do with.

**What is and is not verified.** The snippet text for all eight clients, the stdio protocol (initialize, pagination, rendering, errors), the tool calls and the HTTP guards are covered by automated tests in this repository. **Codex CLI 0.180.0** was checked live through its app-server: both the generated TOML stdio configuration and a separately configured loopback HTTP server let it discover the three read-only tools (`fa_search`, `fa_get`, `fa_render`), and its `skills/list` recognized the two Agent Skill folders written by `fa sync skill` (`fa-kf-debug`, `fa-kf-review`). The other clients were not driven end to end against installed software in this repository, and the **Cindy MCP form has not been connected** — for those, treat the table as the documented configuration shape, not a compatibility guarantee. Details and the full protocol surface are in [docs/architecture.md](docs/architecture.md).

## Sync prompts into your agents (7 targets)

`fa sync` renders your prompts into whatever each agent reads. The seven targets are not all the same kind of thing: **five are native slash commands** (Claude Code, Codex CLI, Cursor, Gemini CLI, OpenCode), **one is an Agent Skill folder** (`skill`, only for prompts tagged `skill`), and **one is a JSON file you import into Open WebUI** (`openwebui`). Without `--apply` it only prints the plan.

```sh
fa sync                    # preview every target (dry-run); nothing is written
fa sync claude cursor      # preview two targets
fa sync all --apply        # write all seven targets
fa sync claude --apply --clean     # also remove orphaned managed files whose source prompt is gone
fa sync claude --clean --all-managed --apply   # full rollback: remove every unchanged managed file of this target
fa sync cursor gemini --project --apply   # write into the current project instead of your home directory
fa sync claude --apply --watch     # keep the targets in sync while you edit prompts
```

The table below is copied from a real `fa sync all --apply` run on the seven starter prompts (`<prefix>` is `fa`; with `--project` the project folder replaces your home folder as the base for every target):

| Target | Kind | Managed files (default under your home folder) | How you use it | Arguments |
| --- | --- | --- | --- | --- |
| Claude Code (`claude`) | native slash command | `~/.claude/commands/fa/<category>/<slug>.md` → `~/.claude/commands/fa/写作/润色.md` | `/fa:写作:润色` | `$ARGUMENTS[0]`, `$ARGUMENTS[1]`, … plus `argument-hint` |
| Codex CLI (`codex`) | legacy slash command (prompts) | `~/.codex/prompts/fa-<category>-<slug>.md` → `fa-写作-润色.md` | `/prompts:fa-写作-润色` (legacy prompt files; not verified on Codex 0.180.0 and not guaranteed on newer versions) | `$1` … `$9` plus `argument-hint` |
| Cursor (`cursor`) | native slash command | `~/.cursor/commands/fa-<category>-<slug>.md` → `fa-写作-润色.md` | `/fa-写作-润色` | `$1` … `$9`; plain Markdown with no front matter, marker in an HTML comment |
| Gemini CLI (`gemini`) | native slash command (TOML) | `~/.gemini/commands/fa/<category-ascii>/<slug-ascii>.toml` → `fa/xz/rs.toml` | `/fa:xz:rs` | one raw `{{args}}` placeholder: every variable position becomes `{{args}}`, and each `{{args}}` receives the **same whole argument string** — passing several arguments cannot fill different variables separately |
| OpenCode (`opencode`) | native slash command | `~/.config/opencode/commands/fa/<category>/<slug>.md`; with `--project`: `<project>/.opencode/commands/fa/…` | `/fa/写作/润色` | `$1` … `$9` |
| Agent Skills (`skill`) | skill — **not** a slash command | `~/.agents/skills/fa-<category-ascii>-<slug-ascii>/SKILL.md` → `fa-kf-review/SKILL.md` | discovered by the agent's skill mechanism | only prompts tagged `skill` (the starter has 2 of 7); defaults are written into `SKILL.md`, other `{{variables}}` stay literal |
| Open WebUI (`openwebui`) | JSON export for import | `~/.fa-prompts/openwebui/fa-<category>-<slug>.json` → `fa-写作-润色.json` | import the JSON in Open WebUI; there the command is `/fa-写作-润色` | Open WebUI variables: `{{语气 \| text:default="自然克制"}}`, `{{name \| text:required}}`, `{{name}}`; `DATE` becomes `{{CURRENT_DATE}}` |

Details that come straight from the converter:

- **Non-ASCII names.** Gemini CLI and Agent Skills only accept ASCII names, so categories and slugs are romanised by their pinyin initials (`写作` → `xz`, `润色` → `rs`, `开发` → `kf`); other punctuation collapses to `-`. Claude, Codex, Cursor, OpenCode and Open WebUI keep the original Chinese names.
- **Markers.** Every generated file carries its FA marker where the format tolerates it: YAML comments inside the front matter (Claude, Codex, OpenCode, Agent Skills), `#` comment lines (Gemini TOML), a first-line HTML comment (Cursor), or a `faPromptsSync` field (Open WebUI JSON).
- **One file per prompt.** Open WebUI gets one JSON array with one command per file, matching the shape its "Import JSON" consumes; import each file yourself.

## Sync safety and limits

These rules are enforced by `packages/core/src/sync.mjs` and covered by tests:

- **Preview first.** A run without `--apply` creates no directories, writes no target file and does not touch the manifest. Only `--apply` writes.
- **It only manages its own files.** Generated files carry a marker with the version, target and source ref, and the library records what it wrote in `.fa-sync.json` at the library root. An existing target file is updated only when the manifest record exists for that exact managed path, the file still carries the matching marker, and its current SHA-256 still equals the recorded digest.
- **Your edits win.** If you changed a synced file by hand, or a file without the marker already sits at the destination, sync reports a conflict and leaves the file alone. A manifest committed through Git never authorises overwriting a file without the marker.
- **Nothing is deleted automatically.** Removing a prompt from the library (or removing its `skill` tag) reports the target as a conflict and keeps the file. There are two explicit clean-up modes, and both only act with `--apply`; without it they just report what they would remove:
  - `--clean` removes **orphans only** — managed files whose source prompt is gone (or no longer tagged `skill`), still carry the FA marker and still match the recorded digest. It refuses to clean at all if the library currently has validation errors, because a damaged source file would otherwise look like a removed one.
  - `--clean --all-managed` is a **full rollback** of this target's namespace: it removes every unchanged managed file for that target, destination and prefix, including prompts that still exist in the library. Files you edited by hand stay as conflicts, files without the marker are never touched, nothing is created or updated in the same run, and the rollback works even while the library has validation errors.
  - `--all-managed` cannot be used alone and cannot be combined with `--watch` (both are usage errors, exit `2`). Other targets' files and manifest records are left alone.
- **No wildcard cleanup, no arbitrary destinations.** Destinations are fixed per target; there is no `--dest`. Symlinks and Windows junctions anywhere on the destination chain (down to the drive root), on the library root, or on `.fa-sync.json` are refused rather than followed.
- **Collisions block that target's run.** Managed names are compared case-insensitively per target; if two prompts would map to the same file, that target is blocked and nothing is written or deleted for it. (For example, two Chinese slugs with the same pinyin initials can collide in the Gemini TOML path.)
- **Some prompts are refused instead of mangled.** For positional targets (Claude, Codex, Cursor, OpenCode), more than nine distinct variables cannot be converted. Claude refuses a body containing `` !`command` `` or a line that starts with `!`; OpenCode refuses `` !`command` ``; Gemini refuses `!{…}` and `@{…}`; Cursor and OpenCode refuse bodies that already contain `$ARGUMENTS` or `$1`-style text they cannot escape. The offending prompt is reported as a conflict; the other prompts still sync.
- **Literal text is escaped, not dropped.** Claude gets `\$` and `\@` escapes; Codex doubles `$` to `$$`; Gemini gets TOML-escaped multiline strings. Cursor and OpenCode have no escape syntax, which is why they refuse literal parameter text rather than guess.
- **One variable convention per target.** Gemini CLI substitutes one raw `{{args}}` string, and every placeholder in the file is that same string: separate values cannot be filled per variable, and passing arguments in order does not change that. A prompt with one variable works as expected; in a multi-variable prompt (for example `写作/outline`) every slot receives the same text, and inline defaults are not preserved. Open WebUI keeps separate variables, with inline or YAML defaults inlined and required variables marked.
- **Codex `prompts` is legacy.** The `/prompts:…` files follow Codex's older custom-prompt format. Codex CLI 0.180.0 was verified with the Skills mechanism (see below), not with these prompt files; newer Codex versions may not load them. The `skill` target is the path that was checked live with Codex.
- **Arguments are filled where you invoke the command**, not by sync. Sync never writes drafts, never sends anything, and never executes prompt content.

Limits worth knowing: the synced files follow each client's documented format, but compatibility with specific client versions is verified only by format tests in this repository, not by driving every client. Gemini CLI and OpenCode command formats, Agent Skills discovery and Open WebUI's variable syntax change between releases — re-run a preview after upgrading a client. Sync covers categories one level deep, which is all the library supports.

## Local Web Studio

```sh
fa ui                 # prints http://127.0.0.1:<port>/ and waits; Ctrl+C stops
fa ui --port 3737     # choose a port (0 lets the OS pick)
```

Studio is a zero-dependency Node server with a static front end and the hoarfrost-silver dark/light theme shown at the top of this page. It covers the daily loop: browse categories and prompts, search with the same core scorer (keywords, pinyin initials), edit Markdown with live preview, fill variables and copy the rendered text, check the latest sync status, export a versioned JSON bundle, and preview-then-import one. Creating, saving, deleting and importing are guarded by the core's revision checks; deletes ask for confirmation.

Security model: it binds `127.0.0.1` only, rejects any `Host` header that is not `127.0.0.1:<port>` or `localhost:<port>`, rejects foreign `Origin` headers, requires a per-launch session token (embedded only in the served page) on API routes, requires same-origin JSON requests for writes, serves only an allowlisted set of static files, and sends a restrictive Content-Security-Policy. It has no login and is meant for your own machine; do not put it behind a reverse proxy or expose it to a network.

## Cindy plugin

`packages/cindy/` is a separate, personal-use Cindy plugin (identifier `fa-prompts`) for people who work inside Cindy. It reads the same Markdown library you choose in its sidebar:

- Type `/fa` in the composer for pinned prompts and category picks, `/fa:写作` to restrict to a category, `/fa:rs` or `/fa写作` to search by initials or keyword. The prefix is configurable in the FA sidebar or in the plugin settings (default `fa`).
- Open **FA** in the composer toolbar to fill variables (`{{变量:默认值}}` pre-filled, `{{DATE}}` filled with the UTC date) and insert the result into the draft. Append is the default; replacing checks the draft revision first. Nothing is ever sent automatically.
- To save an excerpt, name it explicitly in chat. The plugin shows a preview and creates a new file only after you confirm; it never overwrites an existing file and does not scan chat history.

The plugin ships its own Node process, which has your system account's file permissions; the code limits its operations to the folder you select. It does not request network, chat-history or send-message permissions. To build the plugin with your own icon, run `node scripts/stage-plugin.mjs --local-icon path.webp` from the repository root: it only writes a private copy under `.private/plugin-*` (the icon must be a WebP of at most 180 KiB), leaving the public plugin folder and package unchanged. See [packages/cindy/README.md](packages/cindy/README.md) for installation and privacy details.

## Configuration

Settings resolve in this order:

| Setting | Flag | Environment | Config file | Default |
| --- | --- | --- | --- | --- |
| Library root | `--root <dir>` | `FA_PROMPTS_ROOT` | `root` | `~/.fa-prompts/prompts` |
| Command prefix | `--prefix <p>` | `FA_PROMPTS_PREFIX` | `prefix` | `fa` |
| Home directory | `--home <dir>` | `HOME` / `USERPROFILE` | — | OS home |

The config file is `~/.fa-prompts/config.json` and holds `{ "root": "...", "prefix": "..." }` (unknown keys are preserved). Manage it with:

```sh
fa config                        # show effective settings and where they came from
fa config set root ~/prompts     # change the library location
fa config set prefix p           # 1–32 letters, digits, "_" or "-", starting with a letter/digit
```

The prefix is used in sync destinations and slash invocations, in completion triggers, and to strip `<prefix>:` from search queries. Sync and Studio also accept `--project` or `--home` where noted; the CLI never reads or writes a real client configuration file on its own.

## CLI at a glance

| Command | What it does |
| --- | --- |
| `fa init [dir]` | Create a library, add the 7 starter prompts (create-only), probe installed agents and print setup steps |
| `fa doctor` | Read-only health check: Node version, config, library validation, sync status, MCP and Studio availability |
| `fa list` / `fa show <ref>` | List or inspect prompts (`--category`, `--tag`, `--pinned`, `--json`) |
| `fa search <terms…>` | Core search with filters and pinyin initials |
| `fa new <category>/<slug>` | Create a prompt (exclusive create) with optional title, description, tags, pin and body |
| `fa render <ref>` / `fa copy <ref>` | Render a template, or render and copy it to the clipboard |
| `fa add` / `fa update` / `fa remove` | File-based create, revision-checked update and delete |
| `fa validate` | Validate the library; non-zero exit on any error-level issue |
| `fa export` / `fa import` | Versioned JSON bundle (`fa-prompts-export` v1); import previews first and skips conflicts by default |
| `fa sync [targets…]` | Preview or apply sync to 7 targets; `--clean`, `--project`, `--watch`, `--json` |
| `fa status` | Show the last sync run and managed file counts (read-only) |
| `fa mcp` / `fa mcp-config <client>` | Run the MCP server (stdio, or `--http` loopback) and print per-client configuration |
| `fa ui` | Start the local Web Studio |
| `fa config` | Show or change `root` and `prefix` |

Global options: `--root`, `--prefix`, `--home`, `--json`, `--help`, `--version`. Exit codes: `0` success; `1` failure, conflict or failed validation; `2` usage error or unknown option/target. The full reference, with every option and example, is in [docs/cli.md](docs/cli.md).

## Repository layout

```text
packages/
  core/     single-file core (Markdown + YAML subset, validation, search, templates, revisions, import/export) and sync engine
  cli/      the fa command
  mcp/      MCP server: stdio, optional loopback HTTP, prompts + tools, per-client config snippets
  studio/   local Web Studio server and static front end
  cindy/    Cindy plugin (plugin/ is the Forge source root)
examples/
  starter/  the 7 starter prompts copied by fa init
  library/  a small legacy demo library kept for the test suite
design/
  icons/    public icon: fa.webp (frost night)
docs/
  cli.md, architecture.md, studio-dark.png, studio-light.png
scripts/    staging, static checks, test wrapper, smoke test, public-source exporter
tests/      node:test suites for core, sync, CLI, MCP, Studio, transport, Cindy, UI and black-box acceptance
```

## Verification

Everything runs locally with Node's built-in test runner:

```sh
npm run verify     # build + static checks + tests + smoke test, all in isolated tmp/ directories
npm run check      # static checks only
npm test           # test suites only (isolated HOME under tmp/)
npm run smoke      # end-to-end pass with a disposable library and synthetic home
```

The CI workflow (`.github/workflows/ci.yml`) is configured to run the TypeScript check, `npm run verify` and `npm pack --dry-run --ignore-scripts` on Node 20, 22 and 24. Tests never touch your real home directory or real agent configuration folders: every child process gets an isolated `HOME` / `USERPROFILE` / `TMP` / `TEMP` inside the repository's ignored `tmp/`.

What the tests do **not** cover: live connections to the other MCP clients (Claude Code, Cursor, Windsurf, Cline, Zed, OpenCode, and Cindy's form), live invocations of synced commands inside installed agents, and publishing to npm. Codex CLI 0.180.0 is the one client checked live: MCP over stdio TOML and loopback HTTP (three read-only tools discovered) and `skills/list` recognizing the two synced Agent Skills; its legacy `/prompts:…` files were not verified. See [docs/architecture.md](docs/architecture.md#10-verified-generated-and-untested) for the precise split between what is implemented, what is tested, and what is only generated.

## Documentation

- [README.zh-CN.md](README.zh-CN.md) — the Chinese edition of this page
- [docs/cli.md](docs/cli.md) — command reference and examples
- [docs/architecture.md](docs/architecture.md) — data model, protocol surface, sync matrix, security boundaries and limitations
- [docs/mcp.md](docs/mcp.md) — MCP protocol details, the eight client configurations and quick checks (Chinese)
- [CONTRIBUTING.md](CONTRIBUTING.md) — how to build, test and contribute
- [packages/cindy/README.md](packages/cindy/README.md) — Cindy plugin permissions and usage

## License

[MIT](LICENSE)
