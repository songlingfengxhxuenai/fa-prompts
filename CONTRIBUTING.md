# Contributing to FA Prompts

Thanks for helping. FA Prompts is a small, dependency-free tool, and the rules below exist mostly to keep it that way: easy to read, safe to run on someone's real machine, and honest about what has been tested.

## Ground rules

- **Node.js 20, 22 or 24.** Runtime code is plain ESM (`.mjs`) and may import only `node:` built-ins. Do not add runtime dependencies to any package. Development-only tools (the TypeScript compiler) are fetched on demand in CI with `npm exec`, never installed as project dependencies.
- **No network in the product.** The CLI, MCP server, Studio and Cindy plugin do not call remote services. Studio and the optional MCP HTTP mode listen on `127.0.0.1` only.
- **Markdown is the only source of truth.** Every surface (CLI, MCP, Studio, Cindy) reads the same folder through `packages/core`. Do not add a second editable store.
- **Never touch the real home directory in tests.** Every test that launches a child process must point `HOME`, `USERPROFILE`, `TMP`, `TEMP` (and `TMPDIR`) at a throwaway directory inside the repository's `tmp/`. Sync, `init`, config and Studio tests must stay in `tmp/` and must never write to a real `~/.claude`, `~/.codex`, `~/.cursor`, `~/.gemini`, `~/.config/opencode` or plugin data directory.
- **Fail closed on paths.** Use `lstat` on the repository root, every category, prompt file and sync destination level; refuse symbolic links and Windows junctions instead of following them. Reject path segments that escape the root. Keep case-insensitive collision checks working on case-sensitive filesystems.
- **Never auto-send or execute prompt content.** Prompt bodies are text. Templates are rendered once and treated literally; they are never evaluated. Nothing in this project submits a chat message.

## Repository layout

| Path | What it is |
| --- | --- |
| `packages/core/src/index.mjs` | Single-file core: Markdown + YAML subset parser, validation, search scoring (`initials`, `searchScore`), templates (`variables`, `templateSpecs`, `render`), revisions, import/export. **No relative imports** — it is copied verbatim into the Cindy plugin. |
| `packages/core/src/sync.mjs` | Sync engine for the seven agent targets (conversion, markers, manifest, conflicts, `--clean`). |
| `packages/cli/src/` | `fa` command line: argument parsing, config (`~/.fa-prompts/config.json`), repository commands, sync runner, `mcp`/`mcp-config`/`ui` bridges. |
| `packages/mcp/src/` | MCP server: stdio transport, optional stateless loopback HTTP, prompts + tools, name mapping, per-client config snippets (`configs.mjs`). |
| `packages/studio/` | Local Web Studio (`fa ui`): loopback HTTP server, static front end, revision-guarded API. |
| `packages/cindy/` | Cindy plugin (`plugin/` is the Forge source root; `node/core/index.mjs` and `assets/icon.webp` are staged by script). |
| `examples/starter/` | The starter library that `fa init` copies into a new repository. Every file here is validated by the test suite. |
| `design/icons/` | The public project icon (`fa.webp`, based on the original "frost night" mark). |
| `docs/` | CLI reference, architecture notes and Studio screenshots. |
| `scripts/` | Build staging, static checks, test wrapper, smoke test and public-source exporter. |
| `tests/` | `node:test` suites (core, sync, CLI, MCP, Studio, transport, Cindy, UI, black-box acceptance). |

## Getting set up

```sh
git clone <your fork>
cd fa-prompts
node --version        # must be 20.x, 22.x or 24.x
npm run verify        # build + static checks + tests + smoke
```

There is nothing to install. `npm run verify` runs, in order:

| Script | Command | What it does |
| --- | --- | --- |
| `build` | `node scripts/stage-plugin.mjs` | Copies `packages/core/src/index.mjs` and the public icon into `packages/cindy/plugin/`. With `--local-icon path.webp` it instead writes a private copy under the repository root's `.private/plugin-*` folder (the icon must be a WebP of at most 180 KiB); the public plugin source and package are left unchanged. |
| `check` | `node scripts/verify-workspace.mjs` | Syntax-checks every JS file and inline page script, confirms the plugin's Core copy is byte-identical, checks locale files, permissions and icon. |
| `test` | `node scripts/test.mjs` | Runs every `tests/*.test.mjs` under one isolated home in `tmp/suite-*` and cleans it up. |
| `smoke` | `node scripts/smoke.mjs` | End-to-end pass over the real CLI, MCP server and sync targets using a disposable repository and synthetic home in `tmp/`. |

The type check used in CI is:

```sh
npm exec --yes --package=typescript@5.9.3 -- tsc --noEmit
```

CI (`.github/workflows/ci.yml`) runs the type check, `npm run verify` and `npm pack --dry-run --ignore-scripts` on Node 20, 22 and 24 with a read-only token.

## Writing tests

- Use `node:test` and `node:assert/strict`. No test framework dependencies.
- Work inside `tmp/` (create it if missing) and remove what you created in `after`/`t.after`. Treat `tmp/` as disposable; never check it in.
- Pass `--home <isolated dir>` or isolated `HOME`/`USERPROFILE` environment variables to every CLI, MCP, Studio or sync invocation. The test wrapper does this for the whole suite, but individual suites must also work under plain `node --test`.
- Links and junctions may be created only between directories inside the same test case directory, to prove they are refused.
- When a behaviour depends on a real third-party client (Claude Code, Codex, Cursor, …), a unit test may assert the generated files, markers and config text, but it must not claim live-client compatibility. Say so in the test name or comment.

## Changing behaviour

- **Core template rules** (`templateSpecs`): a first inline default `{{name:default}}` wins, then YAML `defaultValue`, then the built-in `DATE` (UTC `YYYY-MM-DD`). Any variable with a default is optional; the rest are required and may not be blank. Substitution happens once — values containing `{{…}}`, `$&`, `$1` or newlines stay literal.
- **Search scoring** (`searchScore`): exact title/slug 100, exact category/tag 90, prefix 80/70, contains 60/55/50, pinyin initials 49/45, description 40, body 20, subsequence 10; a miss in any term returns `-1`. Every hit gets +6 for `pinned` and +4 for the tag `常用` or `frequent`. Pinyin initials use ICU's Mandarin collation; polyphonic characters follow the default reading.
- **Frontmatter** accepts only `title`, `slug`, `category`, `tags`, `description`, `pinned` and `variables[]` (`name`, `label`, `description`, `required`, `defaultValue`). Unknown fields are errors so an update never silently drops data.
- **Sync** has three kinds of targets and must not blur them: native slash commands (`claude`, `codex`, `cursor`, `gemini`, `opencode`), an Agent Skill folder (`skill`, prompts tagged `skill` only) and a JSON export for manual import (`openwebui`). Positional targets convert `{{name}}` to positional parameters and escape literal `$`/`@` where the client has an escape syntax. Prompts that cannot be converted losslessly are refused as conflicts rather than guessed: more than nine variables (positional targets), Claude shell syntax `` !`…` `` or line-leading `!`, OpenCode `` !`…` ``, Gemini `!{…}`/`@{…}`, and literal `$ARGUMENTS`/`$1` text for Cursor and OpenCode. Update only files that carry their own FA marker and still match the recorded digest; create new files exclusively; never overwrite an unmarked file and never delete anything unless the user asked for `--clean` on a verified managed file. `docs/architecture.md` section 7 is the reference for the matrix — keep it in step with the real converter output.
- **MCP** stdout carries protocol messages only; diagnostics go to stderr. HTTP mode is read-only by design and must stay that way (no `--allow-write` over HTTP). The Host and Origin checks in `packages/mcp/src/http.mjs` and `packages/studio/server.mjs` are part of the security model — do not loosen them.
- **MCP names** are `fa_<hex(category)>_<hex(slug)>` (lower-case UTF-8 hex). Keep them stable and canonical; never accept non-canonical forms on input.

## Public-release hygiene

Run the source exporter before proposing a release:

```sh
npm run public-source      # same as: node scripts/public-source.mjs
```

It copies only the allowlisted top-level paths into `dist/source-*/`, writes a `.sha256` manifest, rejects unreviewed images, and refuses files containing machine-specific paths or credential-like strings. Keep it that way:

- Do not commit private character art or personal assets. Only `design/icons/fa.webp`, `design/icons/fa-icon-a-frost-night-256.png`, `design/icons/fa-icon-a-frost-night-512.png`, `packages/studio/public/icon.png`, `packages/cindy/plugin/assets/icon.webp` and `docs/studio-dark.png` / `docs/studio-light.png` are approved images. Put private files under `.private/` or `.local-icons/` (both ignored).
- Do not write absolute paths from your machine into docs, examples, tests or comments. Use placeholder paths such as `<library>` or `~/.fa-prompts/prompts`.
- Do not commit tokens, keys, or real agent configuration directories.
- Pull requests must not publish to npm, push to plugin markets, or install plugins on anyone's machine.

## Pull requests

1. Keep one concern per pull request; explain what changes for the user and what stays the same.
2. Run `npm run verify` and the type check. Paste the result.
3. State what you verified and what you did not. "Generated the config for client X" is not the same as "connected client X". If you could not test against a live client or another OS, say so.
4. Documentation lives in two places that must agree: `README.md` (English) and `README.zh-CN.md` (Chinese). Reference material lives in `docs/cli.md` and `docs/architecture.md`. Update them in the same pull request as the behaviour change.
5. By contributing you agree that your contributions are licensed under the MIT License (see `LICENSE`).
