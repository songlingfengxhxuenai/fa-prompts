# FA Prompt Studio for Windows · 原生工作室

[中文首页](../README.zh-CN.md) · [English overview](../README.md) · [Source](../packages/native-studio) · [App.tsx](../packages/native-studio/app/App.tsx)

The Chinese-language Windows app runs locally with 16 bundled examples. Use the PowerShell commands below from a source checkout. F2 changes the theme, F3 switches views, Ctrl+F searches and Enter copies from a search or variable field. All changes last for one session. The app leaves your Markdown library untouched.

## 从源码启动

在 Windows x64 上准备 Git、Node.js 20、22 或 24，以及 [Native Shell 0.11.1 的 Windows x86_64 发行包](https://github.com/longbridge/nsh/releases/tag/v0.11.1)。保留解压后的配套运行文件。启动脚本优先读取当前终端的 `NSH_BIN`，随后查找用户本地应用目录下的 `nsh\bin\nsh.exe` 和 PATH 中的 `nsh`。使用自定义目录时，可在 PowerShell 中执行 `$env:NSH_BIN = (Resolve-Path .\bin\nsh.exe).Path`，其中路径指向解压后的可执行文件。

首次获取源码可运行以下两行。已有源码时直接进入仓库根目录。原生工作室随 Git 源码提供，无需安装 npm 依赖。

```powershell
git clone https://github.com/songlingfengxhxuenai/fa-prompts.git
cd fa-prompts
```

```powershell
node packages/native-studio/run.mjs start
```

`start` 会重新打包并打开原生窗口。只想再次打开已构建的版本，可以直接运行下面的程序。请保留它旁边的 `nsh` 目录。

```powershell
& ".\packages\native-studio\dist\FA Prompt Studio\FA Prompt Studio.exe"
```

## 试一遍旅行手记

按 Ctrl+F，输入 `lxsj`。底栏留空时，预览采用「杭州」和「春雨」。把地点填成「上海」，主题填成「黄昏」，开头和章节里的同名变量会一起更新。点击「复制全文」会用渲染后的完整正文覆盖系统剪贴板。程序不会把内容发给模型。

![浅色工作室，旅行手记的开篇、沿途和收尾三节](native/studio-light.png)

点左上角目录按钮可收起左栏，点分类名可折叠该组。宽窗可拖动目录右边缘。点右上角星标改变收藏状态，再点「我的收藏」筛选。点「编辑」可修改当前正文，点「完成」或按 Esc 退出。编辑时保留原来的搜索结果，再次搜索时更新匹配。

![深色工作室与山水细线](native/studio-dark.png)

## 快捷窗与键盘

| 操作 | 效果 |
| --- | --- |
| F2 | 切换浅色和深色 |
| F3 | 在工作室和 640 × 360 快捷窗间切换，保留搜索和填空 |
| Ctrl+F | 聚焦搜索，必要时展开目录。可搜标题、短名、分类、正文或预设拼音首字母 |
| ↑ / ↓ | 在结果中选择上一条或下一条 |
| Tab | 在可聚焦的输入框之间移动 |
| Enter | 在搜索框或变量框提交复制。多行正文编辑时用于换行 |
| Esc | 编辑中退出编辑并保留修改，其余时候清空搜索和收藏筛选 |

![浅色快捷窗及变量底栏](native/quick-light.png)

![深色快捷窗及复制按钮](native/quick-dark.png)

## 窄窗和短文

工作室宽度小于 900 个逻辑像素时，目录改为覆盖式侧栏。点「属性」可查看分类、短名和当前预览长度。字数按 JavaScript 字符串去掉首尾空白后的长度计算，包含内部换行和标点。

![窄窗中展开的属性和底部变量](native/narrow.png)

搜 `release` 可直接复制「版本说明」。搜「中文摘要」则需要先填「读者」，空着提交时会提示补填。

![无变量的版本说明只保留复制按钮](native/short.png)

## 数据和构建

[示例数据](../packages/native-studio/app/library.ts)随应用打包。收藏、正文修改和变量值只存在于本次进程中。应用不扫描、导入或回写个人提示词库。每条示例最多显示两个预定义变量，编辑正文不会自动新增或删除字段。要持久保存模板，可使用 [CLI](cli.md) 或 `fa ui`。

在仓库根目录分别运行类型检查、原生交互测试和 Windows 打包。首次检查时 nsh 可能联网下载 TypeScript 编译器。

```powershell
node packages/native-studio/run.mjs check
node packages/native-studio/run.mjs test
node packages/native-studio/run.mjs build
```

构建输出在 `packages/native-studio/dist/`，包括应用目录和 ZIP。本机使用 nsh 预编译宿主，未安装 Rust 或 Inno Setup，未生成安装器。项目图标、字标和山水均在 [app 目录](../packages/native-studio/app)中。nsh 为单独安装的工具，分发包含其宿主的产物前请核对该版本所附许可及第三方声明。

原有 CLI、MCP、浏览器工作室和插件的回归检查另行运行。

```powershell
npm run verify
```

## 实测范围

以上截图来自 Windows 11 x64、125% 缩放的实际窗口。测试环境使用 Node.js 24.18.0 和 nsh 0.11.1。原生测试使用模拟剪贴板和输入法组合事件，检查检索、必填提示、变量替换、模式切换、收藏和编辑。实拍没有覆盖系统剪贴板写入。尚未逐一验证真实中文输入法的候选选词与回车行为、其他缩放比例、跨屏移动或其他系统。仓库的 Linux CI 运行 Node.js 回归检查，Windows 原生测试需单独运行。
