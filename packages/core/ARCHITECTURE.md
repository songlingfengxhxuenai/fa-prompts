# FA 提示词仓 — Core 实现说明

Core 入口：`packages/core/src/index.mjs`（纯 Node ESM、零第三方依赖、单文件可复制到 Cindy 插件）。`src/sync.mjs` 为独立同步模块，不在本次 Core 实现范围内。

## 1. 运行与导出

```js
import { openRepo, variables, render, FaError } from './packages/core/src/index.mjs';

const repo = openRepo(root); // 同步返回仓库句柄；所有方法返回 Promise，可 await
```

导出：

- `openRepo(root)`：同步校验根目录（必须存在、是目录、不是符号链接/目录联接）并返回 `repo`。
- `variables(body)`：返回 `{{变量}}` 名称数组，按首次出现顺序去重、去除首尾空白，忽略空占位符。
- `render(body, values, specs?)`：单次替换 `{{变量}}`，返回字符串；缺值或纯空白的必填项抛 `FaError('VALIDATION_FAILED')`；值中的 `$`、`{{...}}`、换行按字面文本处理。
- `FaError`：`code` 取 `INVALID_INPUT / NOT_FOUND / CONFLICT / VALIDATION_FAILED / IO_ERROR / UNSAFE_PATH / UNSUPPORTED_TARGET / NOT_IMPLEMENTED`，可选 `details`。
- `FA_EXPORT_FORMAT = 'fa-prompts-export'`、`FA_EXPORT_VERSION = 1`。

`repo` 方法与 `src/types.ts` 对齐：

| 方法 | 返回 / 语义 |
| --- | --- |
| `repo.root` | 解析后的绝对根路径 |
| `repo.list(query?)` | `PromptRecord[]`（`ref / frontmatter / body / relativePath / revision`）；无参按置顶优先、再按稳定路径排序；传查询时按检索排序过滤 |
| `repo.read(ref)` | 单条 `PromptRecord`；不存在抛 `NOT_FOUND`，存在但校验失败抛 `VALIDATION_FAILED` |
| `repo.search(query)` | `{ items: PromptSummary[], total }`；按分类/标题/slug/标签/描述/正文匹配，精确 > 前缀 > 包含，同分置顶优先再按路径 |
| `repo.validate()` | `ValidationReport { ok, promptCount, issues }`；`ok` 仅取决于是否存在 `severity: 'error'` |
| `repo.write(document, options)` | `options` 为 `{ mode: 'create' }` 或 `{ mode: 'update', expectedRevision }`；返回 `{ ref, relativePath, revision, created }` |
| `repo.remove(ref, { expectedRevision })` | 版本匹配才删除；返回 `undefined` |
| `repo.exportAll()` | `{ format, version, exportedAt, prompts: PromptDocument[] }`（按 `relativePath` 稳定排序） |
| `repo.previewImport(bundle)` | `ImportPreview { bundleFormat, bundleVersion, snapshotRevision, additions, duplicates, conflicts, invalid }` |
| `repo.applyImport(bundle, preview, options?)` | 先复检 `snapshotRevision`，默认冲突 `skip`；返回 `{ imported, skipped, overwritten, conflicts }` |
| `repo.index()` / `repo.scan()` | `RepositoryIndex { revision, categories, prompts }` |
| `repo.status()` | `{ repositoryPath, promptCount, revision }` |

## 2. 仓库结构与安全

- 布局：`<root>/<分类>/<slug>.md`，首版只允许一层分类；Markdown 是唯一事实来源。扫描时忽略以 `.` 开头的目录/文件及非 `.md` 文件。
- 身份：`{ category, slug }` 必须与路径吻合；统一 Unicode NFC；写入/新建按 NFC 落盘；跨平台重名检测忽略大小写（分类与 slug 均检测），冲突返回 `CONFLICT`。
- 路径段拒绝：空值、首尾空白、`.`/`..`、以 `.` 开头、以点或空格结尾、`/` `\` `:`、控制字符（`\p{Cc}`）、Windows 保留设备名（`CON/PRN/AUX/NUL/COM1-9/LPT1-9`，含扩展名前缀）。
- 链接拒绝：根目录、分类目录、提示词文件逐级 `lstat`，符号链接与目录联接（Windows junction）一律拒绝；扫描报告 `UNSAFE_PATH` 并跳过，不跟随到仓外。
- 所有方法每次调用重新扫描磁盘（无过期缓存），因此 Git/外部编辑器修改立即可见；`validate()` 对坏文件给出相对路径、错误码与原因，其余合法条目继续可用。

## 3. Markdown / YAML 子集

- 文件必须从 `---` 行开始并有闭合 `---` 行；兼容 UTF-8 BOM 与 CRLF；正文原样保留（含 CRLF 与末尾换行），不自动改写外部编辑文件。
- 安全 YAML 子集解析器（手写、零依赖）支持：
  - 顶层映射、缩进嵌套映射、块序列、`- name: ...` 形式的映射列表项；
  - 行内序列 `[a, b]`（支持引号内逗号）；
  - 单/双引号字符串与常用转义、块标量 `|`/`>`（含 `-`/`+` chomping）；
  - 注释、空行、`true/false`、`null/~`。
- 明确拒绝并报告：锚点 `&`、别名 `*`、自定义标签 `!`、流式映射 `{...}`、重复键、制表符缩进、多文档标记 `---`/`...`、非法缩进、未闭合引号/流序列。
- Frontmatter 字段：`title`（必填非空）、`slug`（必填且匹配文件名）、`category`（必填且匹配目录）、`tags`（字符串数组，默认 `[]`）、`description`（字符串，默认 `''`）、`pinned`（布尔，默认 `false`）、`variables`（默认 `[]`）。未知字段报错，避免更新时静默丢数据。
- `variables[]` 字段：`name`（必填）、`label`、`description`、`required`、`defaultValue`。同名声明元数据相同给 warning，不同给 `VARIABLE_DECLARATION_CONFLICT` 错误并判该文件无效；声明但正文未使用给 `VARIABLE_UNUSED` warning；无默认值且未声明的变量必填。
- `templateSpecs(body, specs?)` 依次采用首次行内默认值、YAML 默认值和内置 `DATE`（UTC）。传入的值优先，替换只执行一次。
- `search({ text: "/fa:rs", prefix: "fa" })` 可用 ICU 拼音首字母、标签和子序列匹配。多音字读音可能有偏差。置顶和标签 `常用`、`frequent` 提升相近结果的排名。
- 写回统一输出双引号 JSON 风格字符串与块状 `variables`，保证中文、换行、引号、`#`、`:` 等安全往返。

## 4. 独占新建与版本保护

- `revision = "sha256:" + sha256(文件原始字节)`；外部任何改动都会改变 revision。
- `mode: 'create'`：检查精确路径与大小写不敏感碰撞后，用 `openSync(..., 'wx')` 独占创建；已存在返回 `CONFLICT`，绝不覆盖。
- `mode: 'update'`：必须提供读取时的 `expectedRevision`；先读取当前字节比对 revision，不一致返回 `CONFLICT` 且不写盘；写入采用同目录隐藏临时文件 + `fsync` + 复检目标 revision + 原子 `rename`，失败清理临时文件；内容未变时直接返回原 revision。
- `remove`：同样要求 `expectedRevision`；不匹配返回 `CONFLICT`，缺失返回 `NOT_FOUND`。
- 扫描生成只读快照 revision（覆盖分类目录、全部 `.md` 路径与内容哈希、链接/坏文件标记），用于导入预览与 `applyImport` 的二次复检。

## 5. 导入导出

- 导出包：`{ format: 'fa-prompts-export', version: 1, exportedAt, prompts }`；每条仅含 `ref / frontmatter / body / relativePath`，不含 revision。
- 预览：校验格式与版本（未知版本/格式直接 `INVALID_INPUT` 拒绝）；逐条校验文档、路径一致性与包内重复；与当前仓库比较得到 `additions / duplicates / conflicts / invalid`；`conflicts[].resolution` 为 `'conflict'`。
- 应用：先复检 `preview.snapshotRevision`（变化则 `CONFLICT`，要求重新预览）；默认 `conflictPolicy: 'skip'`，`overwrite` 仅覆盖已有且有效的提示词（用其 revision 做更新保护），`error` 遇冲突直接拒绝。包内重复/无效条目不写入；返回逐项结果。

## 6. 验证

测试位于 `tests/core.test.mjs`（6 条主干用例，全部使用项目内 `tmp/core-tests/` 临时目录并自动清理，不触碰真实用户目录）：

```sh
node --test tests/core.test.mjs
```

覆盖：中文仓读写往返与 BOM/CRLF 外部编辑、列表/检索/校验；变量去重/单次替换/缺值/声明冲突；独占新建、版本保护、外部编辑冲突、删除与跨平台命名保护；坏 YAML/锚点/别名/标签/重复键/路径不符/未知字段/非法 UTF-8/包内重复的隔离诊断；符号链接与 Windows junction 拒绝；导入导出往返、冲突默认跳过、包内重复/错误、覆盖策略与快照复检。

## 7. 与其它端

- `packages/core/src/sync.mjs` 独立实现同步，导入本模块的 `openRepo`。
- CLI、MCP 已直接导入 `../../core/src/index.mjs`；Cindy 插件打包时由 `scripts/stage-plugin.mjs` 复制 `index.mjs` 到插件 `node/core/index.mjs`（单文件无外部相对依赖，仅使用 `node:` 内置模块）。
- `packages/core/src/types.ts` 保留共享类型说明，运行时以 `index.mjs` 为准。
