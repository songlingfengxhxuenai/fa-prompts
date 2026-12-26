# FA 提示词仓 · Studio

本地 Web 工作台：在浏览器里浏览分类、实时检索、编辑 Markdown、填写变量并复制渲染结果、查看七个同步目标的状态、导入导出 JSON 交换包。

- 零第三方依赖；Node 20 / 22 / 24 可运行（`engines.node >= 20`），版本 `1.0.0`。
- 只监听 `127.0.0.1`，启动时生成一次性会话令牌；所有写操作都经过 `core` 的 revision 校验，外部修改不会被静默覆盖。
- 界面遵循雾凇冷银（Hoarfrost Silver）深浅两套令牌：只用 `#F2F6FA`、`#C9D6E3`、`#6F8AA6`、`#1E2C3D` 四个实体色及其透明度；图标为 `design/icons/fa-icon-a-frost-night-256.png`。
- Studio 只把文件写在仓库目录里；不会改写 `home` 下的任何客户端目录，也不会发送消息。

## 启动

```sh
# 直接启动（默认仓库 examples/library，随机空闲端口）
node packages/studio/bin.mjs --root examples/starter

# 指定端口与目录
node packages/studio/bin.mjs --root <仓库目录> --prefix fa --home <用户目录> --port 4310

# 通过 CLI 启动（等价于 fa ui）
node packages/cli/src/bin.mjs --root examples/starter ui --port 4310

# 嵌入式使用
import { startStudio } from './packages/studio/server.mjs';
const { url, server } = await startStudio({ root, prefix: 'fa', home, projectRoot, port: 0 });
```

启动后终端打印本地地址（`http://127.0.0.1:<端口>/`）。按 `Ctrl+C` 停止。

| 选项 | 说明 |
| --- | --- |
| `root` | 必填。提示词仓库根目录（由 `core.openRepo` 校验，必须已存在且不是链接）。 |
| `prefix` | 命令前缀，默认 `fa`。规则与 CLI 一致：字母或数字开头，1–32 位字母、数字、下划线、连字符。**大小写原样保留**，与 CLI / `core` 实际生成的同步目录和命令名一致（例如 `FaMix` → `.claude/commands/FaMix/`、`/FaMix:写作:润色`）。Agent Skill 目标按 `core` 规则把前缀与中文名转成 ASCII 小写。 |
| `home` | 读取同步状态时用来推算七个目标的默认目录，只做只读检测。省略时取当前用户主目录；测试中始终传入隔离目录。 |
| `projectRoot` | 读取图标与 MCP 包位置的项目根目录，默认由 `packages/studio` 位置推断。找不到图标时回退到 `public/icon.png`。 |
| `port` | `0–65535` 的整数，默认 `0`（自动选择空闲端口）。端口被占用时直接报错，不会悄悄换端口。 |

`startStudio` 返回 `{ url, server }`：`url` 形如 `http://127.0.0.1:<实际端口>/`，`server` 是 `node:http` 的 `Server`，调用方负责 `server.close()`。

## 界面

三栏布局：左侧目录与同步状态、中间提示词列表、右侧工作区。窗口窄于 1160px 时侧栏收进抽屉，列表与工作区二选一；手机上编辑区上下分栏。

- **分类树**：全部提示词与各分类的条目数；「置顶」分组直接打开置顶条目；底部固定「新建提示词」「导入 JSON」「导出 JSON」。
- **实时核心检索**：输入即调用 `GET /api/search`（`core` 的 `searchScore` / `initials` 排序，支持 `fa:` / `全角冒号` 前缀剥离、分类筛选、`pinned=1`、`limit`）。结果按当前分类过滤，命中词高亮；`↑` `↓` 选择、`Enter` 打开、`Esc` 清除。`Ctrl/⌘+K` 或 `/` 聚焦搜索框。
- **Markdown 编辑与预览**：编辑、预览、并排三种视图；预览由 `public/lib.js` 的零依赖渲染器完成（标题、强调、删除线、代码、引用、有序/无序/任务列表、表格、链接、`{{变量}}` 徽标）。原始 HTML 一律按文本显示，`javascript:` / `data:` 链接不生成可点击链接，图片只显示文字标签，不发起外部请求。`Tab` 缩进两格，`Ctrl/⌘+S` 保存。
- **元数据**：「编辑信息」可改用途描述、标签、置顶；分类与短名决定文件路径，保存不会移动文件。
- **变量渲染与复制**：打开「变量渲染」时按当前正文向 `core.templateSpecs` 取变量表（行内默认值、`{{DATE}}`、YAML 声明合并，同名变量只填一次）。必填未填时禁用提交并提示「还有 n 项必填未填」；填好后「渲染并复制」调用 `core.render`，在结果里高亮被替换的值（`<mark>`），并复制到剪贴板。复制失败时选中全文并提示手动复制。只复制，不发送、不改仓库。
- **保存与冲突**：保存、创建、删除都携带 `expectedRevision`。返回 `409 CONFLICT` 时，编辑器内容原样保留，顶部出现「保存被拦下 · 文件已在外部修改」提示条，提供「重新载入磁盘版本」与「复制当前全文」。
- **同步状态**：侧栏显示七个目标的一行状态（● 已同步 / ○ 尚未同步、检测到未记录文件、目录是链接、记录不可读）；「详情」弹层给出目录、受管文件、调用示例与最近一次同步记录。Studio 只读 `.fa-sync.json` 与上述目录，不执行同步。
- **JSON 导入导出**：导出走 `repo.exportAll()` 并下载 `fa-prompts-export-YYYYMMDD-HHmm.json`。导入先 `previewImport` 展示新增、重复、冲突、无效四类结果；冲突默认跳过，可显式改选覆盖；包内有无效条目时拒绝写入；应用时再次核对仓库快照，变化则整次不写入并提示重新预览。
- **空库引导**：仓库为空时显示虚线引导卡；损坏的文件在列表顶部提示并跳过。
- **深浅主题**：默认跟随系统，可手动切换并记住选择。焦点环为 `2px solid var(--ink)`；状态同时用实心/空心圆点与文字表达，不只依赖颜色。

## 同步状态：七个目标

目标、路径与调用名全部来自 `packages/core/src/sync.mjs`（`SYNC_TARGETS`、`defaultDestinationRoot`、`targetInvocation`），Studio 不另维护一套映射。

| 目标 | 名称 | 默认目录（`<home>` 下） | 调用 / 产物 | 侧栏提示 |
| --- | --- | --- | --- | --- |
| `claude` | Claude Code | `.claude/commands/<prefix>` | `/<prefix>:<分类>:<短名>` | `/<prefix>:分类:短名` |
| `codex` | Codex CLI | `.codex/prompts` | `/prompts:<prefix>-<分类>-<短名>` | `<prefix>-分类-短名.md` |
| `cursor` | Cursor | `.cursor/commands` | `/<prefix>-<分类>-<短名>` | `/<prefix>-分类-短名` |
| `gemini` | Gemini CLI | `.gemini/commands/<prefix>` | `/<prefix>:<拼音分类>:<拼音短名>`（`.toml`） | `/<prefix>:分类:短名 · 拼音` |
| `opencode` | OpenCode | `.config/opencode/commands/<prefix>` | `/<prefix>/<分类>/<短名>` | `/<prefix>/分类/短名` |
| `skill` | Agent Skill | `.agents/skills` | 仅 `skill` 标签的条目；名称全小写 `<prefix小写>-<拼音分类>-<拼音短名>/SKILL.md` | `<prefix小写>-分类-短名 · 仅 skill 标签` |
| `openwebui` | Open WebUI | `.fa-prompts/openwebui` | `<prefix>-<分类>-<短名>.json`，手动导入 | `<prefix>-分类-短名.json` |

每个目标的状态取值：

| 状态 | 含义 | 圆点 |
| --- | --- | --- |
| `synced` | `.fa-sync.json` 的 `targets.<目标>` 有记录；条目数与调用名来自清单 | ● |
| `detected` | 清单没有记录，但默认目录下已有符合该目标命名规则的文件（未登记的旧文件） | ○ |
| `idle` | 都没有 | ○ |
| `blocked` | 目标目录是链接或联接，已忽略 | ○ |
| `error` | `.fa-sync.json` 不可读（例如它是链接） | ○ |

MCP Prompts 是只读 stdio 入口而非同步目标，在详情弹层末尾单独说明（只写检测到的包版本，不声称 MCP 正在运行），不占七个目标的行。同步由命令行执行：`fa sync all --apply` 或 `fa sync <目标> --apply`。

界面默认不显示本机绝对路径，方便截图分享：侧栏与概览只写仓库目录名，同步弹层里的目标目录写为 `~/…`（home 之外只保留末两段），完整路径放在 `title` 提示中；`GET /api/sync` 仍返回完整 `destinationRoot`，另附可直接显示的 `destinationLabel`。

## 安全模型

- **绑定**：只监听 `127.0.0.1`；返回的地址使用字面回环 IP。
- **Host**：每个请求的 `Host` 必须是 `127.0.0.1:<端口>` 或 `localhost:<端口>`（精确匹配当前端口），否则 `403 FORBIDDEN_HOST`。用于防止 DNS 重绑定。
- **Origin**：只要请求带了 `Origin`，就必须是 `http://127.0.0.1:<端口>` 或 `http://localhost:<端口>`，否则 `403 FORBIDDEN_ORIGIN`；`null` 与其他端口一律拒绝。响应不发送任何 CORS 头。
- **令牌**：每次 `startStudio` 生成 24 字节随机令牌，注入根页面 `<meta name="fa-studio-token">`；所有 `/api/*` 请求必须带 `X-FA-Token`，常量时间比较，缺失或不符返回 `401 UNAUTHORIZED`。跨站页面读不到根页面内容，也拿不到令牌。
- **写请求**：`POST` / `PUT` / `PATCH` / `DELETE` 还要求：`Origin` 必须存在且合法；`Content-Type` 为 `application/json`；若带 `Sec-Fetch-Site` 只能是 `same-origin` 或 `none`。请求体上限 16 MiB，超限 `413`。
- **静态资源**：精确路径白名单（`/`、`/app.js`、`/lib.js`、`/studio.css`、`/icon.png`、`/favicon.ico`），不读取任何由 URL 拼接的文件路径；其他路径 `404`。
- **响应头**：`Content-Security-Policy`（`default-src 'none'`、`script-src 'self'`、`frame-ancestors 'none'` 等）、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`、`Cache-Control: no-store`。
- **revision 防覆盖**：更新与删除必须给出读取时的 `expectedRevision`，不符返回 `409 CONFLICT` 并附 `actualRevision`，文件保持不变；创建同名返回 `409`；导入应用时核对 `snapshotRevision`，不符整次不写入。所有路径与符号链接检查由 `core` 完成，越界或链接返回 `403 UNSAFE_PATH` 或 `400`。
- **不触主目录**：Studio 不写 `home`、不写临时目录、不安装、不联网、不执行提示词。

## HTTP API

所有接口返回 JSON；错误统一为 `{ "error": { "code", "message", "details?" } }`。除 `GET /`、静态资源与 `/icon.png` 外都需要 `X-FA-Token`。

| 方法与路径 | 作用 | 成功 / 关键状态 |
| --- | --- | --- |
| `GET /api/index` | 仓库快照：应用信息、分类与计数、提示词摘要、校验问题 | `200` |
| `GET /api/search?q=&category=&pinned=1&limit=` | 核心检索；结果附带 `revision`、`charCount`、`excerpt`、`requiredCount` 与 `coreMs` | `200`；`limit` 非 1–500 整数为 `400` |
| `GET /api/prompt?category=&slug=` | 单条详情：frontmatter、正文、`revision`、`specs`、`occurrences`、`merged` | `200`；不存在 `404` |
| `POST /api/specs` | `{ body, variables }` → `core.templateSpecs` 结果与出现次数 | `200`；声明冲突 `422` |
| `POST /api/render` | `{ body, variables, values }` → `{ text, specs, resolved, replaced, charCount }` | `200`；缺必填 `422`（`details.variable`） |
| `POST /api/prompt` | `{ document }` 新建（`mode: 'create'`） | `201`；同名 `409`；校验失败 `422` |
| `PUT /api/prompt` | `{ ref, expectedRevision, document }` 更新 | `200`；revision 不符 `409`（`details.actualRevision`）；文件不存在 `404` |
| `DELETE /api/prompt` | `{ ref, expectedRevision }` 删除 | `200`；`409` / `404` |
| `GET /api/export` | 导出交换包（`Content-Disposition: attachment`） | `200` |
| `POST /api/import/preview` | `{ bundle }` → `{ preview: { additions, duplicates, conflicts, invalid, snapshotRevision } }` | `200`；包结构不符 `400` |
| `POST /api/import/apply` | `{ bundle, preview, conflictPolicy: 'skip' \| 'overwrite' }` | `200`；包内有无效条目 `422`；快照变化 `409` |
| `GET /api/sync` | 七个同步目标的只读状态、`lastRun` 与 MCP 说明 | `200` |

## 目录

```text
packages/studio/
├── server.mjs          startStudio：监听、Host/Origin/令牌/静态白名单、路由
├── bin.mjs             fa-studio 命令行入口
├── src/
│   ├── handlers.mjs    JSON API 与 core 调用、错误码映射
│   └── sync-status.mjs 七目标只读同步状态
└── public/
    ├── index.html      页面骨架与对话框
    ├── studio.css      雾凇冷银深浅令牌、组件、响应式
    ├── lib.js          纯函数：Markdown 渲染、变量分段、高亮、校验、文案
    ├── app.js          状态、渲染与事件
    └── icon.png        图标副本（与 design/icons/fa-icon-a-frost-night-256.png 一致）
```

## 测试

```sh
node --test tests/studio.test.mjs tests/studio.lib.test.mjs
```

- `tests/studio.test.mjs`：`startStudio` 生命周期、静态白名单与响应头、Host / Origin / 令牌 / CSRF、revision 冲突、核心检索与渲染、七个同步目标（含真实 `core.runSync` 与大小写混合前缀）、导入导出、空库与损坏文件、`bin.mjs` 启停，以及“不写隔离主目录”的断言。
- `tests/studio.lib.test.mjs`：`public/lib.js` 的纯函数（含 Markdown 与链接的 XSS 防护）、调色板只含四个实体色、无外部 URL、脚本可按 ES 模块解析、文案与对话框钩子。
- 测试与临时文件全部位于 `<项目>/tmp/studio/`，并在加载 Studio 之前把 `HOME`、`USERPROFILE`、`TMP`、`TEMP` 重定向到该目录下的隔离路径。
