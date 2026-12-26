# FA 提示词仓 · MCP 服务（stdio / 只读 HTTP）

`packages/mcp` 把本地 Markdown 提示词仓暴露为标准 MCP 服务。默认用 stdio 传输换行分隔的 JSON-RPC 2.0；启动时加 `--http` 则改用只读的 Streamable HTTP。实现为纯 Node ESM（`.mjs`），零第三方依赖，Node.js 20、22、24 均可直接运行；仓库读取、变量表解析、渲染与检索全部复用 `packages/core/src/index.mjs`（`openRepo` / `templateSpecs` / `render` / `repo.search`），MCP 层不另存正文、不自行读取环境变量决定仓库位置（经 `fa mcp` 启动时由 CLI 解析后传入）、不访问外部网络。

服务默认只读：提供 `prompts`（分页列表与参数化取值渲染）和三只只读工具（检索、读取、渲染）。只有显式加 `--allow-write` 才多出一只 `fa_create`，而且它只会新建文件，不能修改或删除任何已有提示词。`--http` 模式始终只读，不能与 `--allow-write` 同时使用。

## 启动与命令行

```sh
node packages/mcp/src/bin.mjs --root <提示词仓目录> [选项]
node packages/mcp/src/bin.mjs mcp-config <客户端> [--root <提示词仓目录>] [--prefix <前缀>]
node packages/mcp/src/bin.mjs mcp-config --list
```

| 选项 / 子命令 | 说明 |
| --- | --- |
| `--root <dir>` / `--root=<dir>` | 必填（`mcp-config cindy` 除外）。提示词仓根目录，须存在、为真实目录且本身不是符号链接或目录联接；相对路径按当前工作目录解析 |
| `--prefix <name>` | 可选，默认 `fa`。用作检索时的命令前缀（`fa:关键词` 会被当作 `关键词` 检索），并原样传给 HTTP 模式；不改变提示词的稳定名称 |
| `--allow-write` | 仅 stdio。开放 `fa_create`，只独占新建；不提供修改、删除、同步或导入 |
| `--http` | 启动只读 HTTP 服务（`http://127.0.0.1:37371/mcp`）；与 `--allow-write` 同用会被拒绝（退出码 2） |
| `mcp-config <客户端>` | 打印该客户端可直接粘贴或按表单填写的配置字符串；见下文「客户端配置」 |
| `mcp-config --list` | 列出八个客户端标识 |
| `-h`, `--help` / `-v`, `--version` | 打印用法或版本号（`1.0.0`），退出码 0 |

退出码：`0` 正常结束（stdio 客户端关闭 stdin；HTTP 进程被终止也算正常退出）；`1` 根目录不可访问、不是目录、是链接，或启动失败；`2` 参数用法错误。所有诊断信息只写 stderr，stdout 只输出协议消息（`mcp-config` 子命令的 stdout 是配置字符串本身）。

统一 CLI（`packages/cli`）也提供等价入口 `fa mcp` 与 `fa mcp-config`：

```sh
fa mcp --root <提示词仓目录> [--prefix <前缀>] [--http] [--allow-write]
fa --root <提示词仓目录> --prefix <前缀> mcp --http
fa mcp-config <客户端> [--root <提示词仓目录>] [--prefix <前缀>]
```

`fa mcp` 的 `--root`、`--prefix` 写在 `mcp` 前后都生效：`fa --root A --prefix zz mcp ...` 与 `fa mcp --root A --prefix zz ...` 等价，重复且取值不一致（如 `fa --root A mcp --root B`）按用法错误拒绝（退出码 2）；`--http`、`--allow-write` 等其余参数原样透传给 `runMcp`，stdout 留给 MCP 协议。`fa mcp-config` 调用同一个 `mcpConfig`，只打印配置（`cindy` 的填表说明只在本文件与包入口 `node packages/mcp/src/bin.mjs mcp-config cindy` 的 stderr 中给出）。实测见下文「交付前联合实测记录」。

## 数据与参数规则

Markdown 文件仍是唯一事实来源，每次请求经 core 读取当前有效条目；校验不通过的坏文件不出现在列表里，也不会被工具返回。提示词身份是 `(category, slug)` 二元组，MCP 名称是稳定、无碰撞、可逆的 ASCII 标识：

```text
fa_<hex(category)>_<hex(slug)>
```

每个分量是 UTF-8 字节的小写十六进制编码，整个名称只含 `[a-z0-9_]`，避开冒号、百分号、空格等在部分客户端里需要转义或会被校验拒绝的字符。`prompts/get` 与工具只接受规范形式；大写十六进制、奇数长度、非十六进制字符、空分量、多余分隔符、非法 UTF-8 以及旧式冒号写法一律按 `INVALID_NAME` 拒绝。

参数表来自 core 的 `templateSpecs(body, rawSpecs)`，按变量在正文中首次出现的顺序去重合并：

- 行内默认值 `{{变量:默认值}}` 让该变量可选，省略时使用默认值；同名的 YAML `defaultValue` 会被行内默认值覆盖。
- `DATE` 自动解析为 **UTC 当日日期**（`YYYY-MM-DD`），可选，可被显式传入的值覆盖。
- 显式声明了 `defaultValue` 或 `required: false` 的变量可选；其余变量必填。
- 取值时必填变量缺失返回 `MISSING_ARGUMENT`，空串或纯空白返回 `BLANK_ARGUMENT`；未知的 `arg_N` 键返回 `UNKNOWN_ARGUMENT`。
- 只替换一次；变量值里的 `{{…}}`、`$&`、`$1`、换行等全部按普通文本保留。

## 协议与能力

- 传输：stdio 每行一条 JSON-RPC 2.0 消息，空行忽略，首行兼容 UTF-8 BOM；`--http` 为无状态 Streamable HTTP，见下文。
- `initialize`：协商 `protocolVersion`。支持 `2025-06-18`、`2025-03-26`、`2024-11-05`；请求受支持版本时原样回应，未知或缺失时回应最新版 `2025-06-18`；非字符串版本或非对象 `params` 返回 `-32602`。
- 能力：`capabilities.prompts = { listChanged: false }`；由仓库支撑的服务同时声明 `capabilities.tools = { listChanged: false }`。只注入 `provider` 而不带仓库时没有工具，`tools/list`、`tools/call` 返回 `-32601`。
- `ping` 返回 `{}`。无 `id` 的通知（`notifications/initialized`、`notifications/cancelled` 等）一律不回复。
- 错误：解析失败 `-32700`；非对象、批量数组、`jsonrpc` 不是 `"2.0"`、缺少 `method`、`id` 类型非法 → `-32600`；未知方法 → `-32601`；参数、名称、游标、工具参数校验失败 → `-32602`；仓库读取或渲染内部失败 → `-32603`。业务错误的 `error.data.code` 是稳定 ASCII 机器码（见下方速查表）。

### `prompts/list`（分页）

- 请求 `{ "cursor"?: string }`，`params` 可省略；每页 `20` 条，顺序沿用 core（置顶优先，其次稳定路径）。
- 响应 `{ "prompts": Prompt[], "nextCursor"?: string }`。每条 `Prompt` 含 `name`、`title`、`description` 与 `arguments`：

```json
{
  "name": "fa_e58699e4bd9c_706f6c697368",
  "title": "中文标题",
  "description": "一句话说明",
  "arguments": [
    { "name": "arg_0", "description": "语气（默认值：自然克制）（可选）", "required": false },
    { "name": "arg_1", "description": "原文", "required": true }
  ]
}
```

- 参数名按顺序为 `arg_0`、`arg_1`…；中文变量名、说明、默认值和是否可选写在 `description` 里。行内默认值、`DATE` 与声明默认值都会出现在描述中。
- `cursor` 是不透明字符串，绑定当前列表指纹（名称、revision、路径的摘要）。翻页期间仓库变化会让旧游标失效，返回 `INVALID_CURSOR`（`reason: "stale"`），客户端应从第一页重新列举；游标损坏、非规范或越界返回 `INVALID_CURSOR`（`reason: "malformed"` / `"out_of_range"`）。

### `prompts/get`（取值渲染）

- 请求 `{ "name": string, "arguments"?: Record<string, string> }`；键只能是本条提示词声明的 `arg_0`…`arg_{n-1}`，值必须是字符串。未知键返回 `UNKNOWN_ARGUMENT`，非字符串值返回 `INVALID_ARGUMENT_TYPE`。
- 成功响应 `{ "description": string, "messages": [{ "role": "user", "content": { "type": "text", "text": string } }] }`，文本为渲染结果，保留正文原有换行。
- 省略可选参数时使用其默认值（行内默认值、`DATE` 的 UTC 当日日期或声明默认值），没有默认值的可选变量替换为空串；显式传入的字符串（含空白）原样使用。

### 工具（`tools/list` / `tools/call`）

`tools/list` 返回带 `inputSchema` 与 `annotations` 的工具定义。三只只读工具的标注为 `readOnlyHint: true`、`destructiveHint: false`、`idempotentHint: true`、`openWorldHint: false`。`tools/call` 的 `params` 为 `{ "name": string, "arguments"?: object }`；成功结果含 `content`（文本）与 `structuredContent`（同内容的结构化对象）。参数类型/必填校验失败走 JSON-RPC `-32602`；工具执行阶段的仓库错误（例如新建冲突）返回 `result.isError: true` 与 `structuredContent.code`。

| 工具 | 何时出现 | 作用 |
| --- | --- | --- |
| `fa_search` | 始终（只读） | 在仓库内检索，返回每条提示词的稳定 `name`、标题、分类、标签、描述、变量名与相对路径 |
| `fa_get` | 始终（只读） | 读取一条提示词的元数据、正文模板（保留占位符原文）与结构化参数表 |
| `fa_render` | 始终（只读） | 按 `arg_N` 渲染一条提示词，`content[0].text` 即可直接使用的文本 |
| `fa_create` | 仅 `--allow-write` | 独占新建一条提示词，写入 `<分类>/<短名>.md`；不覆盖、不修改、不删除 |

**`fa_search`** 参数（均可省略）：`query`（检索词，支持空格分隔多词与 `fa:关键词` 前缀写法）、`category`、`tags`（字符串数组，全部命中）、`pinned_only`（布尔）、`limit`（1–50 的整数，默认 20）。返回：

```json
{
  "total": 3,
  "returned": 2,
  "items": [
    {
      "name": "fa_…",
      "title": "标题",
      "category": "写作",
      "slug": "polish",
      "tags": ["润色", "常用"],
      "description": "…",
      "pinned": true,
      "variables": ["语气", "DATE", "原文"],
      "relativePath": "写作/polish.md"
    }
  ]
}
```

`total` 是命中总数（截断前），`returned` 是本页条数；排序与加权由 core 的 `searchScore` 负责（置顶与 `常用`/`frequent` 标签有加分）。

**`fa_get`** 参数：`name`（必填）。返回 `name`、`title`、`description`、`category`、`slug`、`tags`、`pinned`、`relativePath`、`revision`（`sha256:…`）、`arguments`（每项 `{ name: "arg_N", variable, required, label?, description?, defaultValue? }`）与 `template`（正文原文）。

**`fa_render`** 参数：`name`（必填）、`arguments`（可选，`arg_N` → 字符串的对象，规则与 `prompts/get` 相同）。返回 `content: [{ type: "text", text: 渲染文本 }]`，`structuredContent` 为 `{ name, title, text }`。

**`fa_create`**（仅 `--allow-write`）参数：

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `title` | 是 | 非空、非纯空白标题 |
| `category` | 是 | 单层分类目录名；不能含 `/` `\` `:` 等字符、控制字符、点段或 Windows 设备名 |
| `slug` | 是 | 文件名去掉 `.md`；规则同上 |
| `body` | 是 | Markdown 正文，可含 `{{变量}}` 与 `{{变量:默认值}}` |
| `tags` | 否 | 字符串数组 |
| `description` | 否 | 字符串，默认空 |
| `pinned` | 否 | 布尔，默认 `false` |
| `variables` | 否 | 声明数组，每项允许 `name`（必填）、`label`、`description`、`required`、`defaultValue`，不允许其他字段 |

写入由 core 的 `repo.write(document, { mode: 'create' })` 完成：独占创建（`wx`），先校验文档与目标路径；同名文件、忽略大小写重名、分类重名、路径越界、符号链接/目录联接、非法字段或保留设备名都会整次拒绝，已有文件保持原样。成功返回 `{ created: true, name, ref, relativePath, revision }`；失败返回 `isError: true` 与 `{ created: false, code, message, issues? }`。无论是否开启 `--allow-write`，都不存在更新、删除、重命名、同步、导入导出或执行任意命令的工具。

### 错误码速查

| JSON-RPC `error.code` | `error.data.code` | 含义 |
| --- | --- | --- |
| `-32602` | `INVALID_NAME` | 名称不是规范的 `fa_<分类hex>_<短名hex>` |
| `-32602` | `NOT_FOUND` | 名称合法但仓库中没有该提示词 |
| `-32602` | `UNKNOWN_ARGUMENT` | 传入了本条提示词不存在的 `arg_N` 键 |
| `-32602` | `MISSING_ARGUMENT` | 必填变量未传且无默认值 |
| `-32602` | `BLANK_ARGUMENT` | 必填变量为空白 |
| `-32602` | `INVALID_ARGUMENT_TYPE` | 参数值不是字符串 |
| `-32602` | `INVALID_CURSOR` | 分页游标损坏、越界或已过期（`data.reason`） |
| `-32602` | `INVALID_ARGUMENTS` | 工具参数缺失、类型不符、含未知字段或越界（`limit` 等） |
| `-32602` | `UNKNOWN_TOOL` | 调用了 `tools/list` 里没有的工具 |
| `-32602` | `WRITE_DISABLED` | 只读模式下调用 `fa_create` |
| `-32603` | `RENDER_FAILED` / `INTERNAL` | 渲染或仓库读取内部失败 |

## 客户端配置（八个客户端）

用 `mcp-config` 子命令生成配置，输出里是解析好的绝对路径，可直接粘贴：

```sh
node packages/mcp/src/bin.mjs mcp-config codex --root <提示词仓目录>
node packages/mcp/src/bin.mjs mcp-config --list
```

- 客户端标识：`claude`（别名 `claude-code`）、`codex`、`cursor`、`windsurf`、`cline`、`zed`、`opencode`、`cindy`。
- 七个 stdio 客户端共用同一条启动命令：`node <项目目录>/packages/mcp/src/bin.mjs --root <提示词仓目录>`；`--prefix` 不是默认 `fa` 时会自动追加 `--prefix <值>`。
- 生成的配置不带 `--allow-write`（默认只读）。确实需要新建时，在对应 `args` / `command` 末尾自行加上 `--allow-write` 并重启客户端。
- 本命令只把字符串打印到 stdout，不写任何客户端配置文件，也不读取或修改真实用户目录。

### Claude Code

写入项目根目录的 `.mcp.json`（团队共享），或用 `claude mcp add` 写入用户级配置。等价命令：

```sh
claude mcp add --transport stdio --scope user fa-prompts -- node <项目目录>/packages/mcp/src/bin.mjs --root <提示词仓目录>
```

`.mcp.json`：

```json
{
  "mcpServers": {
    "fa-prompts": {
      "type": "stdio",
      "command": "node",
      "args": ["<项目目录>/packages/mcp/src/bin.mjs", "--root", "<提示词仓目录>"],
      "env": {}
    }
  }
}
```

### Codex

写入 `~/.codex/config.toml` 或项目级 `.codex/config.toml`，脚本追加到文件末尾即可：

```toml
[mcp_servers.fa-prompts]
command = "node"
args = ["<项目目录>/packages/mcp/src/bin.mjs", "--root", "<提示词仓目录>"]
```

Windows 路径里的反斜杠在 TOML 基本字符串中写成 `\\`，`mcp-config codex` 已按此转义并保留路径中的空格与中文。

交付前实测（Codex CLI 0.180.0 app-server `mcpServerStatus/list`）：按上面 TOML 以 stdio 启动，以及另配本地 HTTP（`http://127.0.0.1:37371/mcp`）时，均发现 `fa_search`、`fa_get`、`fa_render` 三只只读工具；同环境 `skills/list` 识别 `fa-kf-debug` 与 `fa-kf-review`；旧 `/prompts` 入口未实测。

### Cursor

本机装有 `cursor` 命令，但未在 Cursor 客户端内做实机连接测试（见「核实依据」）。配置写入 `~/.cursor/mcp.json`（全局）或项目内 `.cursor/mcp.json`：

```json
{
  "mcpServers": {
    "fa-prompts": {
      "command": "node",
      "args": ["<项目目录>/packages/mcp/src/bin.mjs", "--root", "<提示词仓目录>"],
      "env": {}
    }
  }
}
```

### Windsurf

写入 `~/.codeium/windsurf/mcp_config.json`（稳定版；Next 版为 `~/.codeium/windsurf-next/mcp_config.json`）；新版 Cascade 的「Open MCP config file」打开的是 Cortex 管理的 `mcp_config.json`（Windows 默认 `%AppData%/devin/mcp_config.json`，macOS/Linux 默认 `~/.config/devin/mcp_config.json`），配置形状相同：

```json
{
  "mcpServers": {
    "fa-prompts": {
      "command": "node",
      "args": ["<项目目录>/packages/mcp/src/bin.mjs", "--root", "<提示词仓目录>"],
      "env": {}
    }
  }
}
```

### Cline

在 Cline 的 MCP Servers 面板点「Configure MCP Servers」打开 `cline_mcp_settings.json` 后合并以下内容；CLI 的设置文件位于 `~/.cline/data/settings/cline_mcp_settings.json`（可用 `CLINE_MCP_SETTINGS_PATH` 覆盖）：

```json
{
  "mcpServers": {
    "fa-prompts": {
      "command": "node",
      "args": ["<项目目录>/packages/mcp/src/bin.mjs", "--root", "<提示词仓目录>"],
      "env": {},
      "disabled": false,
      "autoApprove": []
    }
  }
}
```

### Zed

合并到 Zed 的 `settings.json`：

```json
{
  "context_servers": {
    "fa-prompts": {
      "command": "node",
      "args": ["<项目目录>/packages/mcp/src/bin.mjs", "--root", "<提示词仓目录>"],
      "env": {}
    }
  }
}
```

### OpenCode

合并到项目或全局的 `opencode.jsonc`（或 `opencode.json`）。按 OpenCode 现行文档（V2），服务器名放在 `mcp.servers` 下，而不是直接放在 `mcp` 下；较旧的版本若提示字段不识别，请对照本机版本文档调整：

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "fa-prompts": {
        "type": "local",
        "command": ["node", "<项目目录>/packages/mcp/src/bin.mjs", "--root", "<提示词仓目录>"]
      }
    }
  }
}
```

### Cindy（HTTP 表单，不能直接导入 stdio）

**诊断。** Cindy 宿主的「连接 MCP」只提供配置表单（`cindy_helper` 的 `tools.mcp` → `request_mcp_setup`：仅接受公开名称、URL 与 HTTP/SSE 传输，由用户在表单里填写），不提供可直接导入的 stdio 配置文件入口。因此不要把上面的 `mcpServers` 或 TOML 塞给 Cindy，也不要声称它能一键导入。

**替代入口。** 先用 HTTP 模式启动只读服务，再在 Cindy 的表单里逐项填写：

```sh
fa mcp --http --root <提示词仓目录>
# 等价写法（直接调用 MCP 包入口）：
node packages/mcp/src/bin.mjs --root <提示词仓目录> --http
# 或使用项目脚本：
npm run mcp -- --root <提示词仓目录> --http
```

`node packages/mcp/src/bin.mjs mcp-config cindy` 的输出是一个 JSON 对象（stdout），stderr 附带填表说明；`fa mcp-config cindy` 在同一 stdout 输出该 JSON（退出码 0）：

```json
{
  "name": "fa-prompts",
  "transport": "http",
  "url": "http://127.0.0.1:37371/mcp"
}
```

在 Cindy 的表单中填：名称 `fa-prompts`，传输选 HTTP（表单若写 Streamable HTTP / HTTP 均可），URL `http://127.0.0.1:37371/mcp`。这是一组表单字段值，不是可直接导入的配置文件；服务地址固定为本机回环 `127.0.0.1:37371`，只在服务运行期间可用。

实测状态：HTTP 端点本身已按本机回环实测（`POST /mcp` 能完成 `initialize`、`prompts/list`、`tools/list`、`tools/call`）；**Cindy 客户端内的 MCP 尚未连接**，没有在 Cindy 里完成实机连通，表单字段值按宿主工具 `request_mcp_setup` 的说明给出。

### 核实依据

以下均于 2026-12-26 通过浏览器查阅公开文档或调用本机宿主/CLI 核对；生成的配置与当时页面一致。

| 客户端 | 配置位置与形状 | 来源 | 本地核对 |
| --- | --- | --- | --- |
| Claude Code | `.mcp.json` 的 `mcpServers.<name>`（stdio：`type: "stdio"`、`command`、`args`、`env`）；或 `claude mcp add --transport stdio <name> -- <cmd> [args...]` | <https://code.claude.com/docs/en/mcp>（`/mcp.md` 原文）：`claude mcp add-json local-weather '{"type":"stdio","command":…,"args":[…],"env":{…}}'` 示例与「Option 3: Add a local stdio server」 | 输出与页面示例字段一致，`--` 之后为命令；本机无 `claude` CLI，未实机 `claude mcp list` |
| Codex | `~/.codex/config.toml` 或 `.codex/config.toml` 的 `[mcp_servers.<name>]`：`command`（必需）、`args`、`env` | <https://learn.chatgpt.com/docs/extend/mcp?surface=cli>（`developers.openai.com/codex/mcp/` 跳转至此）「Configure with config.toml」 | **交付前实测（Codex CLI 0.180.0 app-server `mcpServerStatus/list`）**：生成的 TOML 以 stdio 启动、以及另配本地 HTTP（`http://127.0.0.1:37371/mcp`）时，均发现 `fa_search`、`fa_get`、`fa_render`；`skills/list` 识别 `fa-kf-debug`、`fa-kf-review`；旧 `/prompts` 入口未实测。另在隔离 `CODEX_HOME` 下用 `codex mcp get fa-prompts --json` 确认 TOML 字段解析为 `stdio`/`node`，含空格与中文的 `--root` 路径及 `--prefix` 完整保留（自动化测试在装有 `codex` 时重复此项） |
| Cursor | `~/.cursor/mcp.json` 或 `.cursor/mcp.json` 的 `mcpServers.<name>`：`command`、`args`、`env` | `cursor.com/docs/mcp` 在本机网络被重定向到 `docs.grok.com/build/agents-window/mcp`；该页给出 `mcpServers` 的 Node stdio 示例，并注明 Terminal UI 兼容读取 `.cursor/mcp.json`、全局位置 `~/.cursor/mcp.json` | 本机装有 `cursor` 命令，但未在 Cursor 客户端内实测 MCP 连接；未能读到 Cursor 自有域名的原始页面，配置按镜像页示例的 `mcpServers` 形状生成，升级客户端后建议以界面里的 MCP 配置为准 |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` 的 `mcpServers.<name>`：`command`、`args`、`env` | <https://docs.windsurf.com/zh/windsurf/cascade/mcp>（中文原版页面给出完整示例）；<https://docs.devin.ai/windsurf/plugins/cascade/mcp>（说明稳定版/Next/Cortex 管理文件位置） | 两个页面示例形状一致，未在本机安装 Windsurf 实测 |
| Cline | MCP Servers → Configure MCP Servers 打开的 `cline_mcp_settings.json`（CLI：`~/.cline/data/settings/cline_mcp_settings.json`，可用 `CLINE_MCP_SETTINGS_PATH` 覆盖）的 `mcpServers.<name>`：`command`、`args`、`env`、`disabled`、`autoApprove` | <https://docs.cline.bot/mcp/mcp-overview>（`/mcp/configuring-mcp-servers` 跳转至此）「Local server (STDIO)」示例 | 输出逐字段与示例一致；未在 Cline 实机连接 |
| Zed | `settings.json` 的 `context_servers.<name>`：`command`、`args`、`env` | <https://zed.dev/docs/ai/mcp>「As Custom Servers」示例 | 输出逐字段与示例一致；未在 Zed 实机连接 |
| OpenCode | `opencode.jsonc` 的 `mcp.servers.<name>`：`type: "local"`、`command: [可执行文件, ...参数]` | <https://opencode.ai/docs/mcp-servers/>「Config」示例与「Local」字段表（页面注明 V2 不再把服务器名直接放在 `mcp` 下） | 输出逐字段与示例一致；本机未安装 `opencode`，未运行 `opencode mcp list` |
| Cindy | 无 stdio 文件格式；宿主表单只收名称、URL、HTTP/SSE 传输 | 本机 `cindy_helper list_tools`（键 `tools.mcp`）返回的操作 `request_mcp_setup`：打开本地 Cindy Desktop 的 MCP 设置表单，只建议公开名称、URL 与 HTTP/SSE 传输 | 以 HTTP 模式启动后用 `POST http://127.0.0.1:37371/mcp` 实测 `initialize`、`prompts/list`、`tools/list`、`tools/call` 均有响应（见自动化测试）；**Cindy 客户端内 MCP 未连接**，未完成实机连通 |

未做客户端内实机连接的包括：Claude Code、Windsurf、Cline、Zed、OpenCode（本机未安装，只核对配置形状），Cursor（本机有 `cursor` 命令，未实测 MCP），Cindy（MCP 未连接，只核对表单说明与 HTTP 端点）。若某个客户端版本改了字段，请以该客户端当时的配置页面为准，并从「核实依据」里的官方入口复核。

## HTTP 只读模式（`--http`）

`--http` 复用同一套服务逻辑（`createMcpServer`），由 `packages/mcp/src/http.mjs` 提供无状态 Streamable HTTP 端点，返回 JSON 响应：

- 地址固定为 `http://127.0.0.1:37371/mcp`，只监听回环地址，且只接受 `Host: 127.0.0.1:37371` 的请求（带 `Origin` 时必须是 `http://127.0.0.1:37371`）；其他路径 404，非 POST 405，非 `application/json` 415，请求体上限 1 MB。启动时会在 stderr 打印一行 `Read-only MCP (accessible to local processes): http://127.0.0.1:37371/mcp`。
- 只读：不暴露 `fa_create`，调用它返回 `WRITE_DISABLED`；`--http` 与 `--allow-write` 同时出现会以退出码 2 拒绝启动。
- 端点没有鉴权，本机其他进程也能访问；只在需要时启动，用完即关。若 37371 端口被占用，启动会失败，不会自动换端口。

```sh
curl -s -X POST http://127.0.0.1:37371/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

## 交付前联合实测记录

以下为最终交付前在隔离环境（项目内 `tmp/mcp`，派生进程注入隔离的 `HOME`、`USERPROFILE`、`TMP`、`TEMP`，Codex 另设隔离 `CODEX_HOME`）的实测结果，未触碰真实用户目录或真实客户端配置。

**Codex CLI 0.180.0（app-server）**

- `mcpServerStatus/list`：用 `mcpConfig('codex', …)` 生成的 TOML 以 stdio 启动，发现 `fa_search`、`fa_get`、`fa_render` 三只只读工具；另配本地 HTTP（`http://127.0.0.1:37371/mcp`）时同样发现这三只工具。
- `skills/list`：识别 `fa-kf-debug` 与 `fa-kf-review`。
- 旧 `/prompts` 入口未实测。

**统一 CLI `fa mcp`（`--root` / `--prefix` 写在 `mcp` 前后）**

- `fa --root <临时仓> --prefix zz mcp`（写在命令前）与 `fa mcp --root <临时仓> --prefix zz`（写在命令后）经 stdio 实测结果一致：`initialize` 的提示含 `zz:关键词`、能力含 `prompts` 与 `tools`，`tools/list` 返回 `fa_search`、`fa_get`、`fa_render`，`fa_search({"query":"zz:润色"})` 命中 `polish`（`total: 1`）；stderr 为空，退出码 0。不传 `--prefix` 时默认前缀 `fa` 同样生效（`fa mcp --root=<临时仓>` + `fa:润色` → `total: 1`）。
- `fa mcp --root <临时仓> --prefix zz --http`：stderr 打印 `Read-only MCP (accessible to local processes): http://127.0.0.1:37371/mcp`，`POST /mcp` 的 `fa_search({"query":"zz:润色"})` 返回 `total: 1`（`polish`），stdout 为空（0 字节）。
- `fa mcp --root <临时仓> --http --allow-write`：退出码 2，stderr 为 `fa: ERROR --http 仅支持只读模式：不能与 --allow-write 同时使用`，stdout 为空。
- `fa --root A mcp --root B`：退出码 2，stderr 提示 `--root` 重复且取值不一致（`fa: USAGE …`）。
- `fa --root <临时仓> --prefix zz mcp-config codex` 与 `fa mcp-config codex --root <临时仓>`（写在命令后）均输出含绝对路径的 TOML，前置写法按 `--prefix zz` 追加了 `"--prefix", "zz"`；`fa mcp-config cindy` 输出表单 JSON（`name` / `transport` / `url`），退出码 0。

**未完成实机连通的客户端**

- Cindy：MCP 未连接；只核对了宿主表单说明与 HTTP 端点的 `POST /mcp` 响应。
- Cursor：本机有 `cursor` 命令，未在 Cursor 客户端内实测 MCP 连接。
- Claude Code、Windsurf、Cline、Zed、OpenCode：本机未安装，只按官方文档核对配置形状。

## 边界与测试隔离

- 只读优先：默认没有任何写工具；`--allow-write` 只新增 `fa_create` 且走 core 的独占新建。修改、删除、重命名、同步、导入导出仍由 CLI 或 Cindy 负责。
- 路径安全：根目录本身必须是真实目录；仓库内部逐级拒绝符号链接与目录联接；分类与短名由 core 校验，越界尝试不会在仓库外产生文件（自动化测试覆盖）。
- 无文件监听：`listChanged: false`，每次请求重新读取当前有效条目；不另存可编辑正文。MCP 包本身不读取环境变量决定仓库位置；经 `fa mcp` 启动时，根目录与前缀由 CLI 按 `--root`/`--prefix` > 环境变量 > 配置文件 > 默认值解析后传入。不访问外网。
- 测试与临时文件全部落在项目内 `tmp/mcp` 独立目录；派生进程一律注入隔离的 `HOME`、`USERPROFILE`、`TMP`、`TEMP`（Codex 核对另设隔离的 `CODEX_HOME`），不会触碰真实用户目录或真实客户端配置。
- `mcp-config` 只打印字符串，不安装、不写入任何客户端配置，也不联网。

## 轻测

以下命令都在项目根目录执行，示例仓库建在项目内被忽略的 `tmp/mcp/demo`，不触碰真实用户目录。先准备一条带行内默认值与 `DATE` 的提示词：

```sh
mkdir -p tmp/mcp/demo/写作
cat > tmp/mcp/demo/写作/polish.md <<'EOF'
---
title: 润色文字
slug: polish
category: 写作
tags: [润色, 常用]
description: 在不改变原意的前提下润色文字
pinned: true
variables: []
---
请润色下面的文字，语气保持{{语气:自然克制}}，日期写 {{DATE}}。原文：{{原文}}
EOF
```

**轻测 1 · 启动参数与配置输出**

```sh
node packages/mcp/src/bin.mjs --help
node packages/mcp/src/bin.mjs mcp-config codex --root tmp/mcp/demo
node packages/mcp/src/bin.mjs mcp-config cindy
node packages/mcp/src/bin.mjs --root tmp/mcp/demo --http --allow-write   # 退出码 2，提示仅支持只读
```

预期：帮助含 `--allow-write`、`--http`、`mcp-config`；codex 输出三行 TOML（`[mcp_servers.fa-prompts]`、`command`、`args`）；cindy 的 stdout 是 `{"name":"fa-prompts","transport":"http","url":"http://127.0.0.1:37371/mcp"}`（格式化后多行），stderr 说明按表单填写且不能直接导入。

**轻测 2 · 只读会话（prompts 与 tools）**

```sh
node packages/mcp/src/bin.mjs --root tmp/mcp/demo <<'EOF'
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"manual","version":"1"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"prompts/list","params":{}}
{"jsonrpc":"2.0","id":3,"method":"prompts/get","params":{"name":"fa_e58699e4bd9c_706f6c697368","arguments":{"arg_2":"一段材料"}}}
{"jsonrpc":"2.0","id":4,"method":"tools/list","params":{}}
{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"fa_search","arguments":{"query":"fa:润色"}}}
{"jsonrpc":"2.0","id":6,"method":"tools/call","params":{"name":"fa_render","arguments":{"name":"fa_e58699e4bd9c_706f6c697368","arguments":{"arg_2":"一段材料"}}}}
{"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":"fa_create","arguments":{"title":"x","category":"写作","slug":"x","body":"x"}}}
EOF
```

预期 stdout 恰好七行 JSON、stderr 为空：`id:1` 同时声明 `prompts` 与 `tools`；`id:2` 中 `polish` 的参数 `arg_0`（语气，默认 `自然克制`，可选）、`arg_1`（`DATE`，默认今天 UTC 日期，可选）、`arg_2`（原文，必填）；`id:3` 文本里的语气与日期已填入默认值、原文为「一段材料」；`id:4` 列出 `fa_search`、`fa_get`、`fa_render`；`id:5` 命中 `polish`；`id:6` 的 `content[0].text` 与 `id:3` 文本一致；`id:7` 返回 `-32602` 且 `error.data.code` 为 `WRITE_DISABLED`。

**轻测 3 · 开启新建与 HTTP 模式**

```sh
node packages/mcp/src/bin.mjs --root tmp/mcp/demo --allow-write <<'EOF'
{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"fa_create","arguments":{"title":"新提示词","category":"写作","slug":"new","body":"请用{{语气:温和}}的语气回答。"}}}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"fa_create","arguments":{"title":"再次新建","category":"写作","slug":"new","body":"覆盖尝试"}}}
EOF
cat tmp/mcp/demo/写作/new.md
```

预期：`id:1` 多出 `fa_create`；`id:2` 返回 `created: true` 并生成 `写作/new.md`；`id:3` 返回 `isError: true`、`code: "CONFLICT"`，文件内容保持第一次新建的结果。

```sh
node packages/mcp/src/bin.mjs --root tmp/mcp/demo --http   # 另开终端，看到只读地址后 Ctrl+C 结束
curl -s -X POST http://127.0.0.1:37371/mcp -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"prompts/list","params":{}}'
```

预期：HTTP 返回最新一条提示词列表，且没有 `fa_create`。

清理示例仓库：`rm -rf tmp/mcp/demo`。

## 自动化测试

```sh
node --test tests/mcp.test.mjs tests/mcp-bridge.test.mjs
```

测试在 Node.js 20.20.2、22.24.0、24.18.0 上全部通过（25 项；`tests/mcp-bridge.test.mjs` 里用 `codex mcp get --json` 解析 TOML 的字段核对项在装有 `codex` CLI 的机器上执行，否则自动跳过；HTTP 端到端测试在 37371 端口被占用时自动跳过）。这一节是包内自动化测试的覆盖范围；跨客户端与统一 CLI 的最终实测见上一节「交付前联合实测记录」。覆盖范围：

- `tests/mcp.test.mjs`：包结构与零依赖、`engines >= 20`、版本 1.0.0；名称映射与反规范化拒绝；CLI 参数、退出码、链接根目录拒绝；协议协商、通知、解析与无效请求；行内默认值、`DATE`、声明默认值的参数表与渲染；缺参/空白/未知参数/未知名称；20 条分页与游标失效；只读工具 `fa_search`/`fa_get`/`fa_render` 的筛选、前缀、校验与只读快照；`--allow-write` 下 `fa_create` 的独占新建、同名与大小写冲突、路径越界、目录联接拒绝、无更新/删除工具；stdio 端到端（只读与 `--allow-write`）。
- `tests/mcp-bridge.test.mjs`：七个 stdio 客户端配置（JSON 与 TOML）与 `--prefix` 传递；Cindy 表单对象与填表说明；`mcp-config` 子命令输出、退出码与别名；`runMcp` 的根目录、前缀、`--http` 只读校验；`--http` 端到端只读会话；本机 `codex mcp get --json` 在隔离 `CODEX_HOME` 中解析生成的 TOML。

## 边界

- MCP 不暴露新建之外的任何写入，不覆盖已有文件；HTTP 模式始终只读。
- 不自动安装或修改任何客户端配置；`mcp-config` 只生成字符串，Cindy 的 stdio 不支持由表单替代并已明确说明。
- 不联网，不读取真实用户目录；`--root` 必须由调用方显式给出。
- 未做实机连接的客户端（见「交付前联合实测记录」）只核对公开文档或宿主表单中的配置形状，实机连接请以对应客户端版本为准。
