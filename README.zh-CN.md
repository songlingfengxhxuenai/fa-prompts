# FA 提示词仓

**把常用提示词存成一个本地 Markdown 文件夹，让每个编程 Agent 都能直接用。**

写一次提示词，在 Agent 里用关键词、拼音首字母或 `/fa` 找到它，填好变量，它就会出现在可继续修改的草稿里——不会替你发送。同一个文件夹同时服务于各种 MCP 客户端、内置的本地 Web Studio、面向七类 Agent 目标的同步（原生命令、技能目录与导入文件），以及 Cindy 插件。

只有纯文本文件。不要账号，不上云，不联网。支持 Node.js 20、22、24，零运行时依赖。

## Windows 原生阅读页

![Windows 原生工作室中打开的旅行手记，底栏可填写地点和主题](docs/native/studio-light.png)

原生工作室内置 16 条中文示例。搜 `lxsj` 打开「旅行手记」，改掉地点和主题，按 Enter 就能复制全文。F2 切换深浅色，F3 切换到快捷窗，已经填好的内容会保留。

准备好 Node.js 20、22 或 24和 [Native Shell 0.11.1](https://github.com/longbridge/nsh/releases/tag/v0.11.1)，在源码仓库根目录运行以下命令。

```powershell
node packages/native-studio/run.mjs start
```

关闭窗口后，本次编辑、收藏和填空都会清空。要管理持久保存的 Markdown 提示词库，请使用 `fa ui` 或 CLI。查看[原生使用指南与实拍](docs/native-studio.md)了解构建、测试、快捷键和输入法限制，也可直接查看[原生源码](packages/native-studio)。

## 浏览器工作室

![FA Studio 深色主题](docs/studio-dark.png)

*FA Studio（`fa ui`），深色主题。*

![FA Studio 浅色主题](docs/studio-light.png)

*FA Studio（`fa ui`），浅色主题。*

## 为什么用它

- **一个文件夹就是全部。** 每条提示词都是 `<仓库>/<分类>/<slug>.md` 这样一份 UTF-8 Markdown 文件，开头带一小段 YAML 元数据。用任何编辑器改、用 Git 对比差异、跟文件一起备份。没有藏在数据库里的内容，也没有哪一端另存一份可编辑的副本。
- **同一份仓库，处处能用。** 命令行负责管理；MCP 服务把提示词和工具提供给各种 Agent；`fa ui` 在浏览器里打开本地 Studio；`fa sync` 把提示词渲染成七类 Agent 目标各自读取的形式——原生命令（Claude Code、Codex CLI、Cursor、Gemini CLI、OpenCode）、Agent Skill 目录（`skill`）或供 Open WebUI 导入的 JSON（`openwebui`）；Cindy 插件带来 `/fa` 补全、变量表单和草稿插入。
- **变量有章法。** `{{语气:自然克制}}` 自动带一个合适的默认值，`{{DATE}}` 填入当天 UTC 日期，必填项不能留空。变量值只替换一次并原样保留：值里出现 `{{…}}` 或 `$1` 也不会被二次展开。
- **默认就很稳。** `fa sync` 不加 `--apply` 只预览；只动自己生成的文件；不加 `--clean` 绝不删除；你手改过的文件绝不覆盖。Studio 和可选的 MCP HTTP 模式都只监听本机，拒绝跨来源请求。
- **中英文都搜得动。** 标题、短名、分类、标签、描述、正文和拼音首字母都参与排序，置顶和带 `常用` / `frequent` 标签的提示词排在前面。这一切不需要记录你的使用历史。

## 30 秒开箱

环境要求：**Node.js 20、22 或 24**。无需安装任何依赖。

FA 提示词仓**尚未发布到 npm**，所以 `fa` 这个短命令默认不在你的 PATH 里。可以直接用 `node packages/cli/src/bin.mjs` 运行，也可以在仓库根目录本地链接一次获得 `fa`：

```sh
# 在仓库根目录执行
node packages/cli/src/bin.mjs init     # 1. 创建提示词仓，写入 7 条示例提示词
node packages/cli/src/bin.mjs ui       # 2. 在浏览器中打开本地 Studio
```

`init` 会创建 `~/.fa-prompts/prompts`（Windows 下是 `%USERPROFILE%\.fa-prompts\prompts`），把 `examples/starter/` 里的 7 条示例提示词复制进去（只新增不覆盖），校验整个仓库，并为探测到的本机 Agent 打印一行接入命令。想从空仓库开始加 `--no-examples`，想放到别的目录就传目录：`fa init <目录>`。

第一次运行大致会看到这样一段输出（探测到的 Agent 取决于你的机器）：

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
```

在 npm 发布之前想直接用 `fa`，在仓库根目录执行一次本地链接（`npm link`，会在你的机器上建立全局链接）；可执行文件名是 `fa` 和 `fa-prompts`。下文所有命令也都可以写成 `node packages/cli/src/bin.mjs <命令>`。

马上可以试几件事：

```sh
fa search /fa:rs        # 拼音首字母：写作/润色 排第一
fa show 写作/润色        # 元数据、变量（语气，可选，默认 自然克制）和正文
fa render 写作/润色      # 按默认值渲染；加 --var 语气=克制 可替换
fa copy 写作/润色        # 渲染并复制到系统剪贴板
fa doctor               # 只读体检：配置、仓库、同步、MCP 与 Studio
```

## 一条提示词长什么样

`examples/starter/写作/润色.md`，`fa init` 会把它复制到 `<仓库>/写作/润色.md`：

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

- 所在目录名就是 `category`，去掉 `.md` 的文件名就是 `slug`，两者必须与元数据一致；引用一条提示词时写作 `分类/短名`，例如 `写作/润色`。
- 只允许一层分类。名称统一为 Unicode NFC，不区分大小写判重，不能包含路径分隔符、冒号、控制字符、设备保留名，也不能以点或空格结尾。
- 元数据字段：`title`（必填）、`slug`（必填）、`category`（必填）、`tags`（字符串数组，默认 `[]`）、`description`（字符串，默认空）、`pinned`（布尔，默认 `false`）、`variables`（数组，默认 `[]`）。出现未知字段会报错，避免更新时悄悄丢数据。
- `variables[]` 里的每项可以写 `name`、`label`、`description`、`required` 和 `defaultValue`。
- YAML 解析器是一个刻意做小的安全子集：映射、块列表、行内数组、带引号字符串和块标量。锚点、别名、自定义标签、重复键和制表符缩进都会被拒绝，并给出相对路径与原因。一个坏文件不会拖垮整个仓库。
- 置顶和带 `常用` / `frequent` 标签的提示词在检索中靠前。除此之外不记录任何使用数据。

### 模板

| 写法 | 含义 |
| --- | --- |
| `{{名称}}` | 必填。缺失或纯空白会阻止渲染。 |
| `{{名称:默认值}}` | 可选，预填 `默认值`。第一个冒号之后的全部内容就是默认值（去掉首尾空白）。 |
| `{{DATE}}` | 可选。当天 UTC 日期，格式 `YYYY-MM-DD`。 |
| YAML `defaultValue` | 正文没有行内默认值时的后备默认值。 |

取值优先级：行内默认值 → YAML `defaultValue` → `DATE`，先找到的生效。只要有默认值就是可选变量；同名变量以第一次出现的位置和默认值为准。渲染只替换一次，变量值原样插入——其中的 `{{…}}`、`$&`、`$1` 和换行都只是普通文本。模板只生成文字，不执行任何东西。

## 检索

`fa search`、Studio 的搜索框、Agent 里的 `/fa…` 补全，都使用 `packages/core` 里的同一套评分：

- 标题或短名完全一致 100 · 分类或标签完全一致 90 · 标题/短名前缀 80 · 分类/标签前缀 70 · 标题/短名包含 60 · 标签包含 55 · 分类包含 50 · 拼音首字母命中 49 · 首字母包含 45 · 描述 40 · 正文 20 · 名称字段的子序列 10。
- 每条命中另加：`pinned` **+6**，标签 `常用` 或 `frequent` 加 **+4**。
- 多个关键词必须全部命中；任何一个词哪里都没命中，这条就不返回。同分时置顶在前，再按稳定的相对路径排序。
- 拼音首字母来自 ICU 的普通话音序（`润色` → `rs`，所以 `/fa:rs` 能直接找到），不用切换输入法。多音字按默认读音处理，生僻读音可能搜不到，这时换普通关键词即可。
- 查询以配置好的前缀加冒号开头时（`fa:` 或 `/fa:`）会先去掉前缀，所以 `/fa:写作` 可以直接粘进搜索框。子序列模糊匹配（10 分）可能带出关系不大的条目；单个字的词只走前面的规则。

## 用 MCP 接入你的 Agent（8 个客户端）

直接启动 MCP 服务，或者让客户端来启动：

```sh
fa mcp                       # 为当前仓库启动 stdio 服务（只读）
fa mcp --http                # 在 http://127.0.0.1:37371/mcp 启动只读 Streamable HTTP 服务
fa mcp-config <客户端>       # 打印某个客户端的配置片段
fa mcp-config --list         # claude codex cursor windsurf cline zed opencode cindy
```

`fa mcp-config <客户端>` 只打印配置片段（或要填写的表单内容），不会写任何客户端配置文件。七个 stdio 客户端启动的都是同一条命令：`node <仓库>/packages/mcp/src/bin.mjs --root <仓库绝对路径> [--prefix <前缀>]`。

| 客户端 | `fa mcp-config` | 配置放在哪里 | 形态 |
| --- | --- | --- | --- |
| Claude Code | `claude` | 项目 `.mcp.json`，或 `claude mcp add-json fa-prompts '<entry>'` | JSON `mcpServers.fa-prompts`，`type: "stdio"` |
| Codex CLI | `codex` | `~/.codex/config.toml` 或项目 `.codex/config.toml` | TOML `[mcp_servers.fa-prompts]` |
| Cursor | `cursor` | `~/.cursor/mcp.json` 或项目 `.cursor/mcp.json` | JSON `mcpServers.fa-prompts` |
| Windsurf | `windsurf` | `~/.codeium/windsurf/mcp_config.json`（或 Cortex 托管的 `mcp_config.json`） | JSON `mcpServers.fa-prompts` |
| Cline | `cline` | MCP Servers → Configure MCP Servers（`cline_mcp_settings.json`） | JSON `mcpServers.fa-prompts`，带 `disabled` / `autoApprove` |
| Zed | `zed` | `settings.json` → `context_servers` | JSON `context_servers.fa-prompts` |
| OpenCode | `opencode` | `opencode.json` / `opencode.jsonc` | JSON `mcp.servers.fa-prompts`，`type: "local"` |
| Cindy | `cindy` | Cindy 的 MCP 连接表单（名称 / 传输 / URL），不能直接导入配置文件 | `{ "name": "fa-prompts", "transport": "http", "url": "http://127.0.0.1:37371/mcp" }` |

Cindy 的表单填的是 HTTP/SSE 地址而不是 stdio 命令，所以给 Cindy 用之前，先在终端启动本机只读服务 `fa mcp --http`（要换仓库用 `fa mcp --root <目录> --http`，或 `fa --root <目录> mcp --http`——全局选项写在 `mcp` 前后都可以），再把上面的值填进表单。HTTP 模式始终只读：不能与 `--allow-write` 同用，并会拒绝非本机的 `Host`、跨来源的 `Origin` 和非 JSON 请求体。

连上以后，服务向客户端提供：

- **MCP Prompts** —— `prompts/list`（每页 20 条，游标不透明，仓库变化后旧游标失效）和 `prompts/get`（按 `arg_0`、`arg_1`…… 传字符串，默认值规则与模板一致）。
- **MCP Tools** —— `fa_search`、`fa_get`、`fa_render`（只读）；只有 stdio 启动时显式加了 `--allow-write` 才会多出 `fa_create`，而且它只能独占新建，不能修改或删除已有提示词。
- 提示词名称是稳定的 ASCII 标识 `fa_<分类hex>_<短名hex>`，中文标题和描述写在提示词元数据里。生成的正文以 `user` 内容返回，由客户端和用户决定怎么用。

**哪些验证过，哪些没有。** 八个客户端的配置片段文本、stdio 协议（初始化、分页、渲染、报错）、工具调用和 HTTP 防护都有本仓库的自动化测试覆盖。**Codex CLI 0.180.0** 已通过其 app-server 实机核对：用生成的 TOML stdio 配置，以及另配的本机回环 HTTP 服务，都能发现三只只读工具（`fa_search`、`fa_get`、`fa_render`）；它的 `skills/list` 也识别出了 `fa sync skill` 写出的两个 Agent Skill 目录（`fa-kf-debug`、`fa-kf-review`）。其余客户端没有在本仓库里对真实安装的软件做端到端实测，**Cindy 的 MCP 表单也尚未连接**——对这些客户端，上表是各客户端文档所述配置形态，不是兼容性保证。完整协议面和边界见 [docs/architecture.md](docs/architecture.md)。

## 把提示词同步到你的 Agent（7 个目标）

`fa sync` 把提示词渲染成每个 Agent 真正会读取的形式。七个目标并不都是同一种东西：**五个是原生斜杠命令**（Claude Code、Codex CLI、Cursor、Gemini CLI、OpenCode），**一个是 Agent Skill 目录**（`skill`，只导出带 `skill` 标签的提示词），**一个是供 Open WebUI 导入的 JSON 文件**（`openwebui`）。不加 `--apply` 时只打印计划。

```sh
fa sync                    # 预览全部目标（dry-run），不写任何文件
fa sync claude cursor      # 只预览两个目标
fa sync all --apply        # 写入全部七个目标
fa sync claude --apply --clean     # 同时清理源提示词已删除的孤儿受管文件
fa sync claude --clean --all-managed --apply   # 完整回滚：移除该目标全部未改动的受管文件
fa sync cursor gemini --project --apply   # 写入当前项目而不是用户主目录
fa sync claude --apply --watch     # 编辑提示词时保持目标目录同步
```

下表取自一次真实的 `fa sync all --apply` 运行（7 条示例提示词，`<prefix>` 为 `fa`；加 `--project` 时，每个目标都以项目目录代替用户主目录作为基准）：

| 目标 | 类型 | 受管文件（默认在用户主目录下） | 使用方式 | 参数写法 |
| --- | --- | --- | --- | --- |
| Claude Code（`claude`） | 原生斜杠命令 | `~/.claude/commands/fa/<分类>/<短名>.md` → `~/.claude/commands/fa/写作/润色.md` | `/fa:写作:润色` | `$ARGUMENTS[0]`、`$ARGUMENTS[1]`……并带 `argument-hint` |
| Codex CLI（`codex`） | legacy 斜杠命令（prompts） | `~/.codex/prompts/fa-<分类>-<短名>.md` → `fa-写作-润色.md` | `/prompts:fa-写作-润色`（旧版 prompts 文件；未在 Codex 0.180.0 上验证，不保证新版本仍支持） | `$1` … `$9`，并带 `argument-hint` |
| Cursor（`cursor`） | 原生斜杠命令 | `~/.cursor/commands/fa-<分类>-<短名>.md` → `fa-写作-润色.md` | `/fa-写作-润色` | `$1` … `$9`；纯 Markdown，无 front matter，标记写在首行 HTML 注释里 |
| Gemini CLI（`gemini`） | 原生斜杠命令（TOML） | `~/.gemini/commands/fa/<分类ascii>/<短名ascii>.toml` → `fa/xz/rs.toml` | `/fa:xz:rs` | 只有一个原始占位符 `{{args}}`：所有变量位置都替换成 `{{args}}`，而每一处 `{{args}}` 拿到的都是**同一整串参数**——传多个参数也无法分别填入不同变量 |
| OpenCode（`opencode`） | 原生斜杠命令 | `~/.config/opencode/commands/fa/<分类>/<短名>.md`；加 `--project` 时为 `<项目>/.opencode/commands/fa/…` | `/fa/写作/润色` | `$1` … `$9` |
| Agent Skills（`skill`） | 技能目录——**不是**斜杠命令 | `~/.agents/skills/fa-<分类ascii>-<短名ascii>/SKILL.md` → `fa-kf-review/SKILL.md` | 由 Agent 的技能发现机制加载 | 只导出带 `skill` 标签的提示词（示例 7 条里有 2 条）；默认值写进 `SKILL.md` 正文，其余 `{{变量}}` 原样保留 |
| Open WebUI（`openwebui`） | 供导入的 JSON 导出 | `~/.fa-prompts/openwebui/fa-<分类>-<短名>.json` → `fa-写作-润色.json` | 在 Open WebUI 里导入该 JSON，命令为 `/fa-写作-润色` | Open WebUI 变量语法：`{{语气 \| text:default="自然克制"}}`、`{{name \| text:required}}`、`{{name}}`；`DATE` 变为 `{{CURRENT_DATE}}` |

转换器里还有这些细节：

- **非 ASCII 名称。** Gemini CLI 和 Agent Skills 只接受 ASCII 名称，所以分类和短名用拼音首字母转写（`写作` → `xz`，`润色` → `rs`，`开发` → `kf`），其他标点收拢为 `-`。Claude、Codex、Cursor、OpenCode 与 Open WebUI 保留原来的中文名。
- **管理标记。** 每个生成文件都在各自格式允许的位置带上 FA 标记：front matter 里的 YAML 注释（Claude、Codex、OpenCode、Agent Skills）、`#` 注释行（Gemini TOML）、首行 HTML 注释（Cursor），或 `faPromptsSync` 字段（Open WebUI JSON）。
- **一条提示词一个文件。** Open WebUI 每个文件是一个只含一条命令的 JSON 数组，与它「Import JSON」的格式一致；需要自己在 Open WebUI 里逐个导入。

## 同步安全与局限

以下规则由 `packages/core/src/sync.mjs` 强制执行，并有测试覆盖：

- **先预览。** 不带 `--apply` 的运行不建目录、不写目标文件、不碰清单。只有 `--apply` 才写盘。
- **只管自己的文件。** 生成的文件带版本、目标和来源标记，仓库根目录的 `.fa-sync.json` 记录写过什么。只有同时满足三个条件才会更新已有目标文件：清单里有这条受管路径的记录、文件仍带匹配的标记、当前 SHA-256 仍等于记录的上次输出摘要。
- **你的修改优先。** 你手改过同步文件，或目标位置早就有不带标记的文件，同步会报告冲突并原样保留。随 Git 带进来的清单，不能授权覆盖没有标记的文件。
- **不自动删除。** 从仓库删掉一条提示词（或去掉它的 `skill` 标签），目标文件只会被报告为冲突并保留。清理有两种显式模式，都必须带 `--apply` 才落盘；不带时只报告将要移除什么：
  - `--clean` 只清**孤儿**——源提示词已不存在（或不再带 `skill` 标签）、仍带 FA 标记且摘要仍等于记录值的受管文件。仓库当前存在校验错误时会拒绝清理，因为坏掉的源文件否则会被误当成已移除。
  - `--clean --all-managed` 是对该目标命名空间的**完整回滚**：移除该目标、该目标目录与该前缀下全部未改动的受管文件，包括源提示词仍然存在的条目。你手改过的文件保留为冲突，没有标记的文件绝不触碰，同一次运行里不新建也不更新任何文件，而且仓库存在校验错误时仍可回滚。
  - `--all-managed` 不能单独使用，也不能与 `--watch` 同用（均为用法错误，退出码 `2`）。其他目标的文件和清单记录不受影响。
- **不按通配符清理，也没有任意目标目录。** 每个目标的位置是固定的，不提供 `--dest`。目标链路上任何一级（直到盘符根）、仓库根、`.fa-sync.json` 只要是符号链接或 Windows 目录联接，都会被拒绝而不是跟随。
- **映射碰撞会拦下该目标的本次运行。** 每个目标内部按不区分大小写比较受管文件名；两条提示词一旦映射到同一个文件，该目标被标记为阻止，不写入也不删除任何东西（例如两个中文短名的拼音首字母相同，就会在 Gemini 的 TOML 路径上相撞）。
- **有些提示词宁可拒绝也不将就。** 位置参数类目标（Claude、Codex、Cursor、OpenCode）遇到去重后超过 9 个变量的提示词会拒绝；Claude 拒绝正文含 `` !`命令` `` 或以 `!` 开头的行，OpenCode 拒绝 `` !`命令` ``，Gemini 拒绝 `!{…}` 和 `@{…}`，Cursor 与 OpenCode 拒绝正文里本就含有 `$ARGUMENTS` 或 `$1` 这类它们无法转义的文本。被拒绝的那条记为冲突，其余提示词照常同步。
- **字面文本会被转义，不会被丢掉。** Claude 使用 `\$` 与 `\@` 转义，Codex 把 `$` 双写成 `$$`，Gemini 使用 TOML 转义的多行字符串。Cursor 与 OpenCode 没有转义语法，所以遇到字面参数文本时直接拒绝而不是猜测。
- **每个目标只有一种变量约定。** Gemini CLI 只有一个原始 `{{args}}` 字符串，文件里每一处占位符拿到的都是同一整串参数：没法给不同变量分别填值，按顺序传参也不会改变这一点。只有一个变量的提示词可以正常使用；多变量提示词（例如 `写作/outline`）每个位置都会收到同一段文字，行内默认值也不会保留。Open WebUI 保留独立变量，行内或 YAML 默认值会内联，必填变量带标记。
- **Codex 的 `prompts` 属于 legacy。** `/prompts:…` 文件遵循 Codex 较早的自定义 prompt 格式。Codex CLI 0.180.0 的实机核对走的是 Skills 机制（见下文），不是这些 prompt 文件；新版本 Codex 可能不再加载它们。实机核对过的是 `skill` 目标。
- **参数在调用命令时填写**，不由同步代填。同步不写草稿、不发送，也不执行提示词内容。

需要知道的局限：同步文件遵循各客户端公开的格式，但兼容性目前只经过本仓库的格式测试，没有逐一驱动真实客户端验证。Gemini CLI 与 OpenCode 的命令格式、Agent Skills 的发现规则、Open WebUI 的变量语法都会随版本变化，升级客户端后建议先跑一次预览。同步只支持一层分类，这也是仓库本身的限制。

## 本地 Web Studio

```sh
fa ui                 # 打印 http://127.0.0.1:<端口>/ 并保持运行，Ctrl+C 停止
fa ui --port 3737     # 指定端口（传 0 由系统分配）
```

Studio 是一个零依赖的 Node 服务加静态前端，采用本页顶部展示的雾凇冷银深浅双主题。它覆盖日常循环：按分类浏览提示词、用同一套核心评分检索（关键词、拼音首字母）、带实时预览的 Markdown 编辑、填变量并一键复制渲染结果、查看最近同步状态、导出带版本的 JSON 交换包，以及先预览再导入。新建、保存、删除和导入都受核心修订号保护，删除前会二次确认。

安全模型：只绑定 `127.0.0.1`；`Host` 不是 `127.0.0.1:<端口>` 或 `localhost:<端口>` 的请求一律拒绝；外来 `Origin` 一律拒绝；API 路由要求每次启动随机生成的会话令牌（只写进首页 HTML）；写操作还要求同源 JSON 请求；静态文件只提供白名单里的几项；并发送严格的 Content-Security-Policy。它没有登录，只适合在本机自己用，不要放到反向代理后面或暴露到网络。

## Cindy 插件

`packages/cindy/` 是给在 Cindy 里工作的人单独准备的本地插件（标识 `fa-prompts`），读写你在侧栏里选定的同一个 Markdown 仓库：

- 在输入框输入 `/fa` 查看置顶和各分类代表项，`/fa:写作` 限定分类，`/fa:rs` 或 `/fa写作` 按首字母或关键词检索。前缀可以在 FA 侧栏或 Cindy 插件设置里改（默认 `fa`）。
- 点工具栏的 **FA** 填写变量（`{{变量:默认值}}` 预填默认值，`{{DATE}}` 填当天 UTC 日期），再把结果放进草稿。默认追加；替换前会核对草稿版本。不会自动发送。
- 想收录一段文字时，在对话里明确指定原文。插件先展示预览，只有你点了确认才新建文件；不覆盖已有文件，也不扫描聊天历史。

插件自带一个随包的 Node 进程，拥有你系统账号的文件权限；代码把操作限制在你选定的文件夹内。插件不申请联网、聊天历史或发送消息权限。想换用自己的图标时，在仓库根目录运行 `node scripts/stage-plugin.mjs --local-icon path.webp`：它只会在 `.private/plugin-*` 下生成本机私有副本（图标须为不超过 180 KiB 的 WebP），公开的插件目录和包保持不变。安装方式与隐私说明见 [packages/cindy/README.md](packages/cindy/README.md)。

## 配置

各项设置的优先级从高到低：

| 设置 | 命令行参数 | 环境变量 | 配置文件 | 默认值 |
| --- | --- | --- | --- | --- |
| 仓库根目录 | `--root <目录>` | `FA_PROMPTS_ROOT` | `root` | `~/.fa-prompts/prompts` |
| 命令前缀 | `--prefix <前缀>` | `FA_PROMPTS_PREFIX` | `prefix` | `fa` |
| 用户主目录 | `--home <目录>` | `HOME` / `USERPROFILE` | — | 系统主目录 |

配置文件是 `~/.fa-prompts/config.json`，内容为 `{ "root": "...", "prefix": "..." }`（写入时会保留不认识的键）。可以用下面的命令维护：

```sh
fa config                        # 查看生效的设置及来源
fa config set root ~/prompts     # 改仓库位置
fa config set prefix p           # 1–32 位字母、数字、_ 或 -，以字母或数字开头
```

前缀用于同步的目标路径和斜杠调用、补全触发词，以及从检索词里剥离 `前缀:`。部分命令（`sync`、`ui`）还支持 `--project` 或 `--home`；命令行本身不会读写任何真实的客户端配置文件。

## 命令一览

| 命令 | 作用 |
| --- | --- |
| `fa init [目录]` | 创建仓库、写入 7 条示例提示词（只新增）、探测已装 Agent 并打印接入步骤 |
| `fa doctor` | 只读体检：Node 版本、配置、仓库校验、同步状态、MCP 与 Studio 可用性 |
| `fa list` / `fa show <引用>` | 列出或查看提示词（`--category`、`--tag`、`--pinned`、`--json`） |
| `fa search <关键词…>` | 核心检索，支持筛选与拼音首字母 |
| `fa new <分类>/<短名>` | 快捷新建（独占创建），可带标题、描述、标签、置顶和正文 |
| `fa render <引用>` / `fa copy <引用>` | 渲染模板，或渲染后复制到剪贴板 |
| `fa add` / `fa update` / `fa remove` | 文件方式新建、带修订校验的更新与删除 |
| `fa validate` | 校验仓库，存在 error 级问题时退出码非 0 |
| `fa export` / `fa import` | 带版本的 JSON 交换包（`fa-prompts-export` v1）；导入先预览，冲突默认跳过 |
| `fa sync [目标…]` | 预览或执行 7 个目标的同步；`--clean`、`--project`、`--watch`、`--json` |
| `fa status` | 查看最近一次同步与各目标受管文件数（只读） |
| `fa mcp` / `fa mcp-config <客户端>` | 启动 MCP 服务（stdio 或 `--http` 本机模式），打印各客户端配置 |
| `fa ui` | 启动本地 Web Studio |
| `fa config` | 查看或修改 `root` 与 `prefix` |

全局选项：`--root`、`--prefix`、`--home`、`--json`、`--help`、`--version`。退出码：`0` 成功；`1` 失败、冲突或校验未通过；`2` 用法错误或未知选项/目标。完整参数与示例见 [docs/cli.md](docs/cli.md)。

## 仓库结构

```text
packages/
  core/     单文件核心（Markdown + YAML 子集、校验、检索、模板、修订、导入导出）与同步引擎
  cli/      fa 命令行
  mcp/      MCP 服务：stdio、可选的本机 HTTP、prompts + tools、各客户端配置片段
  studio/   本地 Web Studio 服务与静态前端
  cindy/    Cindy 插件（plugin/ 是 Forge 源码根）
examples/
  starter/  fa init 会复制的 7 条示例提示词
  library/  测试套件沿用的旧版演示仓库
design/
  icons/    公开图标：fa.webp（霜夜枝锋）
docs/
  cli.md、architecture.md、studio-dark.png、studio-light.png
scripts/    插件暂存、静态检查、测试包装、冒烟测试、公开源码导出
tests/      core、sync、CLI、MCP、Studio、transport、Cindy、UI 与黑盒验收测试（node:test）
```

## 验证

所有检查都用 Node 自带的测试运行器在本地完成：

```sh
npm run verify     # 构建 + 静态检查 + 测试 + 冒烟，全部在隔离的 tmp/ 目录中运行
npm run check      # 只跑静态检查
npm test           # 只跑测试（HOME 隔离在 tmp/ 下）
npm run smoke      # 用一次性仓库和合成主目录跑端到端冒烟
```

CI（`.github/workflows/ci.yml`）配置为在 Node 20、22、24 上分别运行 TypeScript 检查、`npm run verify` 和 `npm pack --dry-run --ignore-scripts`。测试不会碰你真实的主目录或真实的 Agent 配置目录：每个子进程的 `HOME`、`USERPROFILE`、`TMP`、`TEMP` 都指向仓库内被忽略的 `tmp/` 下的隔离目录。

测试**没有**覆盖的部分：与其余 MCP 客户端（Claude Code、Cursor、Windsurf、Cline、Zed、OpenCode 以及 Cindy 的表单）的真实连接，在已安装的 Agent 里实际调用同步出来的命令，以及 npm 发布。Codex CLI 0.180.0 是目前唯一做过实机核对的客户端：MCP 的 stdio TOML 与回环 HTTP 均发现三只只读工具，`skills/list` 识别出两条同步出的 Agent Skill；它旧的 `/prompts:…` 命令文件没有验证。已实现、已测试、仅生成配置三者的具体边界见 [docs/architecture.md](docs/architecture.md#10-verified-generated-and-untested)。

## 文档

- [README.md](README.md) — 本页英文版
- [docs/cli.md](docs/cli.md) — 命令参考与示例（英文）
- [docs/architecture.md](docs/architecture.md) — 数据模型、协议面、同步矩阵、安全边界与局限（英文）
- [docs/mcp.md](docs/mcp.md) — MCP 服务的协议细节、八个客户端配置与轻测（中文）
- [CONTRIBUTING.md](CONTRIBUTING.md) — 构建、测试与参与方式（英文）
- [packages/cindy/README.md](packages/cindy/README.md) — Cindy 插件权限与用法（中文）

## 许可证

[MIT](LICENSE)
