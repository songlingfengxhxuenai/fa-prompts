# CLI reference

Entry point: `packages/cli/src/bin.mjs` (pure Node ESM, zero runtime dependencies, Node.js 20/22/24). The package exposes the binaries `fa` and `fa-prompts`.

FA Prompts is **not published to npm yet**. Until it is, run the CLI as:

```sh
node packages/cli/src/bin.mjs <command> [options]
```

or link it once from the repository root (`npm link`), after which `fa <command>` works. `fa --help` and `fa help <command>` print the built-in help (in Chinese, like all CLI output).

## Global options

Global options may appear before or after the command name.

| Option | Meaning |
| --- | --- |
| `--root <dir>` | Library root. Precedence: `--root` → `$FA_PROMPTS_ROOT` → `root` in `~/.fa-prompts/config.json` → `~/.fa-prompts/prompts` |
| `--prefix <p>` | Command prefix, default `fa`. Precedence: `--prefix` → `$FA_PROMPTS_PREFIX` → `prefix` in the config file → `fa`. 1–32 letters, digits, `_` or `-`, starting with a letter or digit |
| `--home <dir>` | Override the home directory used for the config file, default library and sync destinations (default `$HOME`, then `%USERPROFILE%`) |
| `--json` | Machine-readable JSON output (each command also accepts `--json` itself) |
| `-h`, `--help` | Help; `fa help <command>` shows one command |
| `-v`, `--version` | Print the version (`1.0.0`) |

**Exit codes:** `0` success · `1` failure, conflict, or failed validation · `2` usage error, unknown command or option, unknown sync target, invalid `--prefix`. Errors are printed to stderr as `fa: <CODE> <message>` (for example `fa: CONFLICT …`, `fa: NOT_FOUND …`, `fa: USAGE …`).

**Paths and safety.** Every command opens the library through `packages/core`: the root must be a real directory (not a link), links inside the library are skipped, and bad prompt files are reported without blocking the others. Commands never read or write real agent configuration files except `fa sync --apply` writing its own managed files under the computed destination.

## Commands

### `fa init [dir] [--no-examples] [--json]`

Creates the library directory (the given `dir`, or the resolved root), copies the starter prompts from `examples/starter/` into it, validates it, probes for installed agents, and prints one-step setup commands.

- Starter prompts are written with exclusive create: an existing prompt with the same category/slug is kept and reported as skipped. Nothing is overwritten.
- `--no-examples` creates the directory only.
- Agent detection is read-only: it looks for known binaries on `PATH` and marker folders in the home directory (`.claude`, `.codex`, `.cursor`, `.gemini`, `.config/opencode`, `.opencode`, `.agents`, `.open-webui`). Nothing is executed.
- Prints `fa sync <target> --apply` and `fa mcp-config <client>` for each detected agent.
- Exit code `1` if validation fails or a starter file could not be written.

```sh
fa init                       # ~/.fa-prompts/prompts with 7 starter prompts
fa init ./my-prompts          # another directory
fa init --no-examples         # empty library
```

### `fa doctor [--json]`

Read-only health check. Writes nothing. Reports, one line per check: Node.js version (≥ 20), config file state, effective library and prefix with their sources, library validation (errors and warnings), sync state per target, last sync run, and whether the MCP bridge and Studio modules are present. Exit code `1` if any check is an error (missing library, invalid config, failed validation, wrong Node version).

### `fa config [--json]` · `fa config set <root|prefix> <value>`

Shows the config file path, whether it exists, and the effective `root` and `prefix` with their sources. `set` updates one key in `~/.fa-prompts/config.json` (other keys, including unknown ones, are preserved; the file is written through a temp file and rename; any link on the path is refused).

```sh
fa config set root ~/prompts      # ~ expands to the home directory; a relative path is stored as an absolute path resolved from the current directory
fa config set prefix p
```

When `root` is written by hand into the config file, `~/` expands to the home directory and a relative path resolves against `~/.fa-prompts/`. A corrupt or invalid config file makes every command except `doctor` and `config` fail with `CONFIG_INVALID` (exit `1`); `fa doctor` lists it as an error and `fa config` shows it, so `fa config set` can repair an invalid field (a file that is not valid JSON has to be fixed by hand).

### `fa list [--category <c>] [--tag <t>]... [--pinned] [--json]`

Lists prompts in core order (pinned first, then stable relative path). `--tag` may be repeated; a prompt must carry **any** of the given tags. `--json` returns full records (`ref`, `frontmatter`, `body`, `relativePath`, `revision`).

```text
★ 写作/润色  润色 — 保留事实和作者口吻，删去重复。  [写作, editing, 常用]
  Research/brief  Evidence brief — Compare claims against the supplied sources.  [research, writing]
```

### `fa show <category>/<slug> [--json]`

Shows front matter, the resolved variable table (required / optional with default, including `DATE`), relative path, revision and the body. `--json` returns the full record.

### `fa search <terms…> [--category <c>] [--tag <t>]... [--pinned] [--json]`

Runs `repo.search({ text, prefix })` from core: all terms must match (AND); pinyin initials, tags, descriptions and bodies count; pinned prompts and the tags `常用` / `frequent` get extra weight. A leading `<prefix>:` or `/<prefix>:` is stripped before searching, so `/fa:rs` and `fa:写作` work as typed. `--category`, repeated `--tag` (all must match) and `--pinned` filter before scoring.

```sh
fa search /fa:rs            # 写作/润色 first (initials r-s)
fa search 审查 --category 开发
fa search review --json     # { query, prefix, total, items }
```

### `fa new <category>/<slug> [options]`

Creates a prompt directly (exclusive create; an existing name is a conflict, never overwritten).

| Option | Meaning |
| --- | --- |
| `--title <text>` | Title; defaults to the slug |
| `--description <text>` | One-line description |
| `--tags a,b,c` | Tags separated by commas, Chinese commas, or spaces |
| `--pinned` | Pin the prompt |
| `--body <text>` | Body text; supports `{{变量:默认值}}` and `{{DATE}}` |
| `--from <file>` | Read the body from a file (mutually exclusive with `--body`) |

Without `--body` or `--from`, the body is the placeholder line `在这里写提示词。`.

```sh
fa new 写作/校对 --title 校对 --tags 写作,常用 --body "请校对下文，只改错别字：{{原文}}"
```

### `fa copy <category>/<slug> [--var name=value]... [--vars-json <json>] [--print] [--json]`

Renders the prompt with the core rules and copies the result to the system clipboard (PowerShell `Set-Clipboard` on Windows, `pbcopy` on macOS, `wl-copy` / `xclip` / `xsel` on Linux). If no clipboard tool is available the rendered text is written to stdout with a warning on stderr. `--print` also prints the text after a successful copy.

### `fa render <category>/<slug> [--var name=value]... [--vars-json <json>] [--json]`

Renders a template and prints the text. Values come from `--vars-json` (a JSON object of strings) and `--var name=value` (later `--var` wins over `--vars-json`). Inline defaults `{{name:default}}`, YAML `defaultValue` and `{{DATE}}` (UTC) are applied by core; missing or blank required variables fail with `fa: VALIDATION_FAILED missing required variable "…"`. Values are inserted literally and never re-expanded. `--json` prints `{ ref, text }`.

```sh
fa render 写作/润色                       # uses 语气=自然克制
fa render 写作/润色 --var 语气=克制
fa render 写作/outline --vars-json '{"主题":"周报","读者":"新同事"}'
```

### `fa add <file.md> [--json]`

Reads a Markdown file with front matter and creates the prompt. The destination path is recomputed from `category` and `slug`, never from the input path. Existing prompts are a conflict.

### `fa update <file.md> [--expected-revision <rev>] [--json]`

Updates an existing prompt from a Markdown file. Without `--expected-revision` the current revision is read first; pass the revision you read (for example from `fa show --json` or `fa list --json`) to detect concurrent edits. A stale revision fails with `CONFLICT` and writes nothing.

### `fa remove <category>/<slug> [--expected-revision <rev>] [--json]`

Deletes a prompt. Revision handling is the same as `update`. `--json` prints `{ removed: { category, slug } }`.

### `fa validate [--json]`

Validates every prompt and reports issues with relative path, field, code and message. Exit code `1` if any issue has severity `error`. `--json` returns `{ ok, promptCount, issues }`.

### `fa export [--out <file>] [--json]`

Writes a versioned bundle `{ format: "fa-prompts-export", version: 1, exportedAt, prompts }` to `--out` or to stdout. Each prompt carries `ref`, `frontmatter`, `body` and `relativePath`.

### `fa import <bundle.json> [--apply] [--conflict skip|overwrite|error] [--json]`

Validates the whole bundle and previews additions, duplicates, conflicts and errors. Without `--apply` nothing is written. With `--apply`: if the preview contains any invalid entry nothing is written (exit `1`); otherwise the bundle is applied against the previewed snapshot — if the library changed in between, it fails with `CONFLICT` and asks for a new preview. The conflict policy defaults to `skip` (keep existing files); `overwrite` replaces existing valid prompts using their revisions; `error` refuses to apply when conflicts exist, leaving the other valid additions in the result report.

```sh
fa export --out backup.json
fa import backup.json                 # preview
fa import backup.json --apply         # import; conflicts are skipped
```

### `fa status [--json]`

Read-only view of `<library>/.fa-sync.json` (refuses to follow a link): the last sync run (time, target, mode, status, counts) and each target's destination, managed file count and update time. Prints `尚无同步记录` when there is no manifest.

### `fa sync [targets…|all] [--apply|--dry-run] [--clean [--all-managed]] [--project] [--watch] [--json]`

Renders the library into each agent's own format. Targets: `claude`, `codex`, `cursor`, `gemini`, `opencode`, `skill`, `openwebui`; omit targets or write `all` for every one. Targets may be separated by spaces or commas. An unknown target is a usage error (exit `2`).

| Option | Effect |
| --- | --- |
| *(none)* / `--dry-run` | Preview only: no directories are created, no target file is written, `.fa-sync.json` is not touched |
| `--apply` | Write the plan. Cannot be combined with `--dry-run` (exit `2`) |
| `--clean` | Orphan-only cleanup: plan removal of managed files whose source prompt is gone (or no longer tagged `skill`). Only files that still carry the FA marker and still match the recorded digest qualify; a dry-run `--clean` only reports them. Refuses to run while the library has validation errors (the target is reported with an `error` and exit code `1`) |
| `--clean --all-managed` | Full rollback of this target's namespace: plan removal of every unchanged managed file for this target, destination root and prefix, including prompts that still exist. Hand-edited files stay conflicts, unmarked files are untouched, nothing is created or updated in the same run. Must be combined with `--clean` (alone: exit `2`) and cannot be combined with `--watch` (exit `2`) |
| `--project` | Use the current working directory as the base instead of the home directory for every target |
| `--watch` | Run once, then watch the library (fs.watch plus a revision poll, 150 ms debounce / 250 ms poll) and re-run on change. Ctrl+C stops it cleanly (exit `0`). With `--json`, each run is one NDJSON line. Not available with `--all-managed` |
| `--json` | `{ dryRun, clean, allManaged, project, prefix, ok, results: [{ target, destinationRoot, dryRun, applied, blocked, entries, counts, error? }] }`; with `--watch`, each run prints one NDJSON line `{ at, dryRun, clean, allManaged, project, prefix, ok, results }` |

Neither clean mode writes anything without `--apply`: an isolated check with `--clean --all-managed` (7 managed files, one edited by hand, plus 1 unmarked hand-written file) previewed 6 removals and 1 conflict and left all 8 files on disk; adding `--apply` removed exactly those 6 files and exited `1` because of the conflict.

Destinations (`<base>` is your home directory, or the current directory with `--project`; `<prefix>` defaults to `fa`):

| Target | Kind | Managed file below `<base>` | Invoke as | Placeholders become |
| --- | --- | --- | --- | --- |
| `claude` | slash command | `.claude/commands/<prefix>/<category>/<slug>.md` | `/<prefix>:<category>:<slug>` | `$ARGUMENTS[0]`, `$ARGUMENTS[1]`, … |
| `codex` | legacy slash command (prompts) — not verified on Codex 0.180.0, may not be supported by newer versions | `.codex/prompts/<prefix>-<category>-<slug>.md` | `/prompts:<prefix>-<category>-<slug>` | `$1` … `$9` |
| `cursor` | slash command | `.cursor/commands/<prefix>-<category>-<slug>.md` | `/<prefix>-<category>-<slug>` | `$1` … `$9` (no front matter; HTML-comment marker) |
| `gemini` | slash command (TOML) | `.gemini/commands/<prefix>/<category-ascii>/<slug-ascii>.toml` | `/<prefix>:<category-ascii>:<slug-ascii>` | every placeholder → `{{args}}`; each `{{args}}` is the same whole argument string |
| `opencode` | slash command | `.config/opencode/commands/<prefix>/<category>/<slug>.md`; with `--project`: `<project>/.opencode/commands/<prefix>/<category>/<slug>.md` | `/<prefix>/<category>/<slug>` | `$1` … `$9` |
| `skill` | skill folder (not a slash command) | `.agents/skills/<prefix>-<category-ascii>-<slug-ascii>/SKILL.md` | loaded by the agent's skill discovery | defaults inlined; other `{{variables}}` kept |
| `openwebui` | JSON export for import | `.fa-prompts/openwebui/<prefix>-<category>-<slug>.json` | import in Open WebUI; command `/<prefix>-<category>-<slug>` | `{{name \| text:default="…"}}`, `{{name \| text:required}}`, `{{name}}`; `DATE` → `{{CURRENT_DATE}}` |

`-ascii` segments replace Han characters with their pinyin initials and other punctuation with `-` (for example `写作/润色` becomes `fa/xz/rs.toml` for Gemini and `fa-xz-rs/SKILL.md` for skill); Claude, Codex, Cursor, OpenCode and Open WebUI keep the original names. The `skill` target exports only prompts whose `tags` include `skill`. See the [seven-target table in the README](../README.md#sync-prompts-into-your-agents-7-targets) for samples from a real run.

**What is converted, escaped or refused.** Positional targets replace `{{name}}` and `{{name:default}}` with positional arguments in first-appearance order, up to nine distinct variables.

- `claude`: literal `$` before a letter, digit, `_` or `{` becomes `\$`; `@path` after a line start or whitespace becomes `\@path`. A body containing `` !`command` `` or a line starting with `!` is refused as a conflict.
- `codex`: every literal `$` becomes `$$`. The generated files use Codex's older `prompts` folder format; Codex CLI 0.180.0 was verified through `skills/list`, not through these prompt files, so newer Codex versions may not load them — the `skill` target is the path that was checked live.
- `cursor`: plain Markdown body; a literal `$ARGUMENTS` or `$1`–`$99` sequence in the text is refused (no escape syntax).
- `opencode`: YAML front matter with `description`; a body containing `` !`command` `` or a literal `$ARGUMENTS` / `$<digits>` sequence is refused.
- `gemini`: TOML with `description` and a `prompt = """…"""` block; `!{…}` and `@{…}` are refused; every placeholder becomes `{{args}}`. Gemini substitutes the same whole argument string into every `{{args}}`: separate values cannot be filled per variable, the order of arguments does not help, and inline defaults are dropped. A one-variable prompt works as expected; a multi-variable prompt (such as `写作/outline`) sends the same text to every slot.
- `skill`: requires the tag `skill`; inlines inline/YAML defaults, keeps `{{DATE}}` and other variables; front matter has `name` and `description`.
- `openwebui`: one JSON array with one object `{ command, name, content, tags, faPromptsSync }`; refuses command names containing whitespace, variable names containing whitespace, `|`, `{` or `}`, and defaults containing `"`, `|`, `}` or newlines.

**Conflicts, markers and cleaning.**

- Generated files carry a marker: YAML comments in front matter (`# fa-prompts-sync: v1`, `# fa-target: …`, `# fa-ref: <category>/<slug>`) for `claude`, `codex`, `opencode` and `skill`; `#` comment lines at the top of the TOML for `gemini`; an HTML comment on line 1 for `cursor`; a `faPromptsSync` field for `openwebui`.
- `<library>/.fa-sync.json` records the last run and, per target, destination root, prefix and each managed file's `ref`, source path, digest and time. A target file is updated only when the manifest has a record for that exact managed relative path, the file carries the matching marker, and its current SHA-256 equals the recorded digest. Otherwise it is a `conflict`: the file is kept.
- Without a clean flag, missing source prompts (and prompts that lost the `skill` tag) are reported as conflicts and kept.
- `--clean` (orphans only): a file is planned as `remove` only if its source prompt is gone (or untagged for `skill`), the marker matches, and the digest still matches what FA last wrote. With `--apply` the same conditions are re-checked right before `unlink`. If the library has validation errors the run records an `error` and removes nothing, because a broken source file would otherwise look removed. A clean preview with no conflicts exits `0` and leaves the files in place.
- `--clean --all-managed`: the plan lists every record in the manifest for this target, destination and prefix. Each file still on disk becomes `remove` unless it is unreadable, unmarked or edited after the last sync (then `conflict`, kept). Applying deletes only verified files even though their source prompts still exist; the deleted files' manifest records are dropped, records for conflicts stay. Unmarked or hand-written files that were never in the manifest are neither listed nor touched. A `remove` for a file that is already gone is skipped silently.
- If two prompts map to the same managed path ignoring case, the whole run for that target is `blocked`: nothing is written or deleted.
- Links (symbolic links or Windows junctions) on the destination chain, on the library root or on `.fa-sync.json` are refused. New files use exclusive create; updates write a temp file and rename after re-verifying the marker and digest; writes re-check that the source prompt did not change between plan and apply.
- One failing target does not stop the others: its result carries `error`. Exit code is `1` when any target has `blocked`, `error`, or `conflict > 0`; `0` for a clean run or preview. A rollback that leaves a hand-edited file as a conflict therefore exits `1` even when all verified files were removed.

```sh
fa sync all --apply --json
fa --prefix p sync claude --apply                 # ~/.claude/commands/p/<category>/<slug>.md
fa sync cursor gemini --project --apply           # <cwd>/.cursor/commands/… and <cwd>/.gemini/commands/fa/…
fa sync claude --apply --clean                    # orphans only: managed files whose source prompt is gone
fa sync claude --clean --all-managed              # preview a full rollback of this target's managed files
fa sync claude --clean --all-managed --apply      # perform the rollback (hand-edited files stay)
fa sync claude --apply --watch --json             # NDJSON per run until Ctrl+C
```

### `fa ui [--port <n>] [--json]`

Starts the local Web Studio (`packages/studio/server.mjs`) bound to `127.0.0.1`. Without `--port` the OS assigns a free port; `--port 0` does the same explicitly. Prints `FA 提示词仓 Studio 已启动: http://127.0.0.1:<port>/` (with `--json`: `{ url, root, prefix }`) and keeps running until Ctrl+C. See [architecture.md](architecture.md#8-local-web-studio) for the security model.

### `fa mcp [-- arguments…]`

Starts the MCP server through `packages/mcp/src/bridge.mjs`. The global options `--root`, `--prefix` and `--home` are recognised the same way **before or after** `mcp`: `fa mcp --root <dir> --prefix p --http` parses the library and prefix at the CLI layer and passes only the remaining flags (`--http`, `--allow-write`) to the bridge. Repeating a global option with a different value (`fa --root A mcp --root B`, or two different `--prefix` values) is rejected as ambiguous (exit `2`); repeating the same value is accepted. After `--`, tokens are no longer treated as CLI global options: `--root`, `--prefix` or `--home` there are rejected (exit `2`), while flags the bridge itself reads (`--http`, `--allow-write`) still work.

```sh
fa mcp                                 # stdio, read-only (prompts + fa_search / fa_get / fa_render)
fa mcp --allow-write                   # stdio, adds fa_create (exclusive create only)
fa mcp --http                          # read-only Streamable HTTP on http://127.0.0.1:37371/mcp
fa --root ~/my-prompts --prefix p mcp  # globals before mcp
fa mcp --root ~/my-prompts --http      # globals after mcp work too (verified against a second, independent library)
fa --root ~/a mcp --root ~/b           # rejected: conflicting --root (exit 2)
fa mcp -- --root ~/my-prompts          # rejected: --root is not allowed after -- (exit 2)
```

`--http` and `--allow-write` cannot be combined (exit `2`). The stdio server exits when the client closes stdin. The MCP binary can also be run directly: `node packages/mcp/src/bin.mjs --root <dir> [--prefix p] [--http | --allow-write]`.

### `fa mcp-config <client> [--json]`

Prints the MCP configuration snippet for one client: `claude`, `codex`, `cursor`, `windsurf`, `cline`, `zed`, `opencode`, `cindy` (aliases such as `claude-code` and `windsurf-cascade` are accepted). It prints only; no client configuration file is written. `--root` is required for every client except `cindy`, whose output is the form entry `{ name: "fa-prompts", transport: "http", url: "http://127.0.0.1:37371/mcp" }`. See the eight-client matrix in [README.md](../README.md#connect-your-agent-over-mcp-8-clients) and [architecture.md](architecture.md#the-eight-client-mcp-matrix).

```sh
fa mcp-config claude --root ~/.fa-prompts/prompts > .mcp.json
fa mcp-config codex --root ~/.fa-prompts/prompts
```

### Repository commands summary

| Command | Writes? | Notes |
| --- | --- | --- |
| `init`, `doctor`, `config`, `list`, `show`, `search`, `validate`, `render`, `export`, `import` (preview), `status`, `mcp-config` | no (except `init` and `config set`) | safe to run anywhere |
| `new`, `add`, `update`, `remove` | yes, in the library | revision-checked; refuse links and collisions |
| `copy` | clipboard only | falls back to stdout |
| `import --apply` | yes, in the library | snapshot re-check; conflicts default to skip |
| `sync --apply` | yes, in managed target folders and `.fa-sync.json` | see the sync section above |
| `mcp`, `ui` | no writes to the library unless a client calls `fa_create` (stdio `--allow-write` only) or you save in Studio | loopback only for HTTP / Studio |

## Environment variables

| Variable | Effect |
| --- | --- |
| `FA_PROMPTS_ROOT` | Default library root when `--root` is absent |
| `FA_PROMPTS_PREFIX` | Default prefix when `--prefix` is absent |
| `HOME` / `USERPROFILE` | Home directory for `~/.fa-prompts`, default library and `~/.` sync destinations (overridden by `--home`) |

The environment does not change how MCP names or prompt identities are computed.
