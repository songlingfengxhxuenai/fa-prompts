# @fa-prompts/cli 1.0.0

FA 提示词仓命令行。纯 Node ESM、零第三方依赖，兼容 Node.js 20 / 22 / 24。

```sh
node packages/cli/src/bin.mjs <命令> [选项]
# 安装后（根 package.json 暴露 bin）：fa <命令> [选项] 或 fa-prompts <命令> [选项]
```

## 配置与路径优先级

| 项 | 优先级（高 → 低） | 默认 |
| --- | --- | --- |
| 用户主目录 | `--home` > `$HOME` > `%USERPROFILE%` > `os.homedir()` | — |
| 提示词仓 `root` | `--root` > `$FA_PROMPTS_ROOT` > `~/.fa-prompts/config.json` 的 `root` > `~/.fa-prompts/prompts` | `~/.fa-prompts/prompts` |
| 命令前缀 `prefix` | `--prefix` > `$FA_PROMPTS_PREFIX` > 配置 `prefix` > `fa` | `fa` |

配置文件固定为 `<home>/.fa-prompts/config.json`（UTF-8 JSON，不跟随符号链接/联接）：

```json
{
  "root": "F:/path/to/prompts",
  "prefix": "fa"
}
```

- 配置里的相对 `root` 相对 `~/.fa-prompts/` 解析；`~/` 开头按主目录展开。
- `prefix` 允许 1–32 位字母、数字、`_`、`-`，以字母或数字开头（如 `p`、`my`）。
- 配置损坏或字段无效时，除 `fa doctor` 与 `fa config` 外的命令以退出码 1 报 `CONFIG_INVALID`；`fa doctor` 会把它列为错误项。字段无效（如非法 `prefix`）可用 `fa config set` 直接修复；JSON 本身损坏时 `fa config set` 也拒绝覆盖，需手动修好文件。
- 写配置只通过 `fa config set <root|prefix> <值>`，保留 `config.json` 中的其他未知键，原子写入。

## 全局选项

| 选项 | 说明 |
| --- | --- |
| `--root <目录>` | 提示词仓根目录 |
| `--prefix <前缀>` | 命令前缀，默认 `fa` |
| `--home <目录>` | 覆盖用户主目录（配置、同步目标、Studio 均使用它） |
| `--json` | 机器可读 JSON 输出（各命令也接受命令后的 `--json`） |
| `-h`, `--help` / `help <命令>` | 帮助 |
| `-v`, `--version` | 版本号 |

选项支持 `--name value` 与 `--name=value`。全局选项在命令前、命令后（包括 `fa mcp` 之后）统一由 CLI 解析，效果一致：同一全局选项重复且取值不一致（如 `--root A mcp --root B`）按用法错误拒绝（退出码 2）；重复且取值相同可接受；`--` 之后不再解析全局选项（`fa mcp -- --root ...` 会被拒绝，避免与桥接层二次解析产生歧义）。

## 命令约定

| 命令 | 用法与要点 |
| --- | --- |
| `init` | `fa init [目录] [--no-examples] [--json]`。创建仓库目录并把 `examples/starter/<分类>/<slug>.md` 写入仓库：用核心 `repo.write({mode:'create'})` 独占新建，同名已存在只跳过、绝不覆盖（只增不覆盖）。随后只读探测已装 Agent（PATH 可执行文件 + 主目录标记目录 `.claude` `.codex` `.cursor` `.gemini` `.config/opencode` `.opencode` `.agents` `.open-webui`），打印一步接入命令（`fa sync <target> --apply`、`fa mcp-config <client>`）。`--no-examples` 只建目录。退出码：校验通过且无写入失败为 0，否则 1。 |
| `doctor` | `fa doctor [--json]`。只读体检：Node 版本、配置文件、生效设置、仓库有效性/校验问题、7 个同步目标的受管状态（读仓库根 `.fa-sync.json`，不跟随链接）、最近一次同步、MCP 桥接模块与 Studio 模块是否就绪。存在 error 项退出码 1，警告不影响退出码。JSON：`{ok, checks:[{id,status:'ok'\|'warn'\|'error'\|'info',message,detail?}], root, prefix, config, repository, sync}`。 |
| `new` | `fa new <分类>/<slug> [--title <标题>] [--description <描述>] [--tags a,b] [--pinned] [--body <正文> \| --from <文件>] [--json]`。核心独占新建；`--title` 默认 slug；`--tags` 支持逗号/空格分隔；未给正文时写占位正文 `在这里写提示词。`。同名已存在返回 `CONFLICT`（退出码 1）。 |
| `copy` | `fa copy <分类>/<slug> [--var 名称=值]... [--vars-json <JSON>] [--print] [--json]`。用核心 `render(body, values, frontmatter.variables)` 渲染（`{{变量:默认值}}`、`{{DATE}}` 等），再经系统剪贴板工具复制（Windows `powershell Set-Clipboard` → `pwsh` → `clip`；macOS `pbcopy`；Linux `wl-copy`/`xclip`/`xsel`）。剪贴板不可用时把渲染结果写到 stdout、提示写到 stderr，退出码仍为 0；`--json` 输出 `{ref, copied, text, warning?}`。不执行任何模板内容。 |
| `render` | `fa render <分类>/<slug> [--var 名称=值]... [--vars-json <JSON>] [--json]`。只输出渲染文本；必填变量缺失/空白报 `VALIDATION_FAILED`（退出码 1）；`--var` 覆盖默认值，包括 `DATE`。JSON：`{ref, text}`。 |
| `sync` | 见下节。 |
| `ui` | `fa ui [--port <端口>] [--json]`。调用 `packages/studio/server.mjs` 的 `await startStudio({root, prefix, home, projectRoot, port})`，取返回的 `{url, server}`，打印访问地址（`--json` 输出 `{url, root, prefix}`），随后等待 Ctrl+C / SIGTERM，收到后关闭 `server`。端口为 `0–65535` 整数，省略则用 Studio 默认。 |
| `mcp` | `fa mcp [--http] [--allow-write] [--root <目录>] [--prefix <前缀>] ...`。调用 `packages/mcp/src/bridge.mjs` 的 `await runMcp({root, prefix, args})`：`--root`/`--prefix`/`--home`/`--json` 写在 `mcp` 之后也由 CLI 统一解析（与写在命令前完全等价，`--root`/`--prefix` 不再出现在 `args` 里）；其余参数（`--http`、`--allow-write` 等）原样放入 `args`；全局选项重复且取值不一致退出码 2。stdout 完全留给 MCP 协议；返回数字时作为退出码，否则 0。仅 `fa mcp --help` / `fa mcp -h` 由 CLI 显示帮助，避免误启动 stdio 服务。 |
| `mcp-config` | `fa mcp-config <client> [--json]`。调用 `mcpConfig(client, {root, prefix})`。返回字符串直接打印；返回对象时优先打印 `text`/`markdown`/`snippet`/`content` 字符串字段，否则打印格式化 JSON；`--json` 输出 `{client, ...返回值}`（非对象时为 `{client, config}`）。只生成不写客户端配置文件。客户端：`claude`、`codex`、`cursor`、`windsurf`、`cline`、`zed`、`opencode`、`cindy`。 |
| `config` | `fa config [--json]` 显示生效设置与来源；`fa config set <root\|prefix> <值>` 写入 `~/.fa-prompts/config.json`（`root` 相对当前目录解析为绝对路径）。 |
| `list` | `fa list [--category <分类>] [--tag <标签>]... [--pinned] [--json]`。 |
| `show` | `fa show <分类>/<slug> [--json]`。变量表来自核心 `templateSpecs`（显示可选默认值与 `DATE`）。 |
| `search` | `fa search <关键词...> [--category <分类>] [--tag <标签>]... [--pinned] [--json]`。直接调用核心 `repo.search({text, prefix, category?, tags?, pinnedOnly?})`；支持 `/fa:rs`、`/<prefix>:首字母`，标签 `常用`/`frequent` 与置顶加权。JSON：`{query, prefix, total, items}`。 |
| `validate` | `fa validate [--json]`。存在 error 级问题退出码 1。 |
| `add` / `update` / `remove` | 保留：`fa add <提示词.md>`；`fa update <提示词.md> [--expected-revision <修订>]`；`fa remove <分类>/<slug> [--expected-revision <修订>]`。更新/删除按修订号保护。 |
| `export` / `import` | 保留：`fa export [--out <文件>]`；`fa import <交换包.json> [--apply] [--conflict skip\|overwrite\|error]`（默认只预览）。 |
| `status` | `fa status [--json]`。只读展示仓库根 `.fa-sync.json` 的最近同步与各目标受管文件数。 |

## sync

```sh
fa sync [目标...|all] [--apply|--dry-run] [--clean [--all-managed]] [--project] [--watch] [--json]
```

- 目标（7 个）：`claude`、`codex`、`cursor`、`gemini`、`opencode`、`skill`、`openwebui`。省略目标或写 `all` 表示全部；支持逗号分隔与多个位置参数。未知目标退出码 2。
- 默认 dry-run（不写目标文件、不写 `.fa-sync.json`）；`--apply` 才写盘；同时给 `--apply --dry-run` 报用法错误（退出码 2）。
- `--clean`：允许清理源提示词已移除的受管文件（仅孤儿）。是否安全只删由同步模块判定（带 FA 管理标记 + 摘要一致），预览时只报告。
- `--clean --all-managed`：完整回滚该目标下全部受管文件（同样只限带 FA 管理标记且摘要一致的文件，绝不碰手写文件与其他目标）；向 `runSync` 透传 `allManaged: true`，默认仍是预览，`--apply` 才删除。`--all-managed` 单独使用或与 `--watch` 同时使用报用法错误（退出码 2），不调用同步模块。不带 `--all-managed` 时 `runSync` 请求里不会出现 `allManaged`。
- `--project`：以当前工作目录为 `projectRoot` 同步到项目级目录；省略时 `projectRoot` 不传给同步模块（由 `defaultDestinationRoot` 按 `home` 推导）。`home` 为 `--home` > `$HOME` > `%USERPROFILE%` > `os.homedir()`。
- `--watch`：先立即执行一次，之后监听仓库变化（fs.watch + 轮询仓库修订号，150ms 防抖 / 250ms 轮询）自动重跑；Ctrl+C / SIGTERM 或测试注入的 `AbortSignal` 停止，停止时关闭监听并等待在途运行结束。监听模式被正常中止时退出码 0。
- 对每个目标，CLI 依次调用同步模块：
  - `defaultDestinationRoot(target, {home, projectRoot, prefix})`（`projectRoot` 仅在 `--project` 时传入）；
  - `runSync({target, repositoryRoot, destinationRoot, prefix, clean, dryRun, home, ...(allManaged ? {allManaged: true} : {}), ...(projectRoot ? {projectRoot, project: true} : {})})`。
- 单个目标抛错不会中断其余目标；该目标记为一项带 `error` 的结果。
- 退出码：存在冲突（`counts.conflict > 0`）、`blocked` 或 `error` 时为 1；全部成功或干净预览为 0；用法错误为 2。`--watch` 正常停止返回 0。
- 输出：
  - 人类可读：每个目标一段，逐条 `[action] 分类/slug: 源 -> 目标（原因）`，末尾汇总 `新建/更新/未变/移除/冲突/保留`。
  - `--json`：`{dryRun, clean, allManaged, project, prefix, ok, results:[{target, destinationRoot, dryRun, applied, blocked, entries, counts, error?}]}`。
  - `--watch --json`：stdout 仅输出 NDJSON，每次运行一行 `{at, dryRun, clean, allManaged, project, prefix, ok, results}`；启动/停止横幅与「等待仓库变化」提示在 `--json` 下改走 stderr，不进入 stdout。

## 测试与隔离

```sh
node --test tests/cli.test.mjs tests/cli-v1.test.mjs
```

- 所有测试临时目录位于项目内 `tmp/cli/<用例名>-<随机>`，用完清理。
- 子进程与进程内调用都注入隔离的 `HOME`、`USERPROFILE`、`TMP`、`TEMP`（需要时 `PATH` 置空或指向临时 bin 目录），并清除 `FA_PROMPTS_*`；不触碰真实主目录、不执行任何 Agent、不写客户端配置。
- `runCli(argv, options)` 可注入 `{io, cwd, env, signal, clipboard, modules, starterDir}`：`modules` 可替换 `startStudio` / `runMcp` / `mcpConfig` / `sync`，用于不依赖外部模块的单元测试；`signal` 用于停止 `ui` 与 `sync --watch`。

## 退出码

| 码 | 含义 |
| --- | --- |
| 0 | 成功（`copy` 剪贴板不可用时仍为 0，结果已输出到 stdout） |
| 1 | 运行失败：校验未通过、冲突、IO/配置错误、`sync` 存在冲突/阻止/错误、`init` 写入失败 |
| 2 | 用法错误：未知命令/选项/同步目标、参数缺失、非法前缀、互斥选项 |

## 边界

- 不安装、不发布、不推送；不执行提示词或 Agent 二进制；`mcp-config` 只打印不写客户端配置。
- 同步只管理 `<prefix>` 命名空间内的受管文件；具体目标路径、标记、摘要与 `--clean` 删除判定由 `packages/core/src/sync.mjs` 实现。
- 本包不写 `docs/`、`packages/core`、`packages/mcp`、`packages/studio`。

## 链接与路径安全

- `init`、`config set`、`export --out` 在创建任何目录或写文件前，用 `lstat` 从文件系统根逐级检查到目标（含 home 及其父级、`.fa-prompts` 与目标文件本身）：任一现有层级是符号链接/目录联接即报 `UNSAFE_PATH` 并停止；缺失的目录逐级创建，每建一级先复核父级、创建后复核不是链接（`ensureDirChainSafe`，不使用 `mkdir -p` 式递归）。
- 读取 `~/.fa-prompts/config.json`（含 `doctor` / `config` / 所有命令的配置解析）与读取仓库根 `.fa-sync.json`（`status` / `doctor`）前同样逐级检查，链接链一律拒绝读取。
- `sync --watch` 仅在仓库根路径链逐级无链接且为真实目录时启动；只对根目录与逐项 `lstat` 确认为真实目录的分类目录调用非递归 `fs.watch`，符号链接/目录联接分类目录不监听；每次变化检查前复核根路径链，变为不安全立即停止监听；轮询修订号使用 core `openRepo` 的链接拒绝扫描。测试通过经 junction 构造的 home、`.fa-prompts`、分类目录、仓库根与导出目录验证不创建外部目录、不读取外部配置、不触发监听。
