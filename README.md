# Antigravity File Preview (`file-preview`)

一个面向 **Antigravity** 的右侧边栏多格式文件预览与隐身侧边问答插件（UI Sidecar + MCP App + `PostToolUse` 自动追踪 Hook + 历史对话自动发现），提供类似 ChatGPT Canvas / Claude Artifacts 的**一键侧边沉浸式阅读与划词/框选提问体验**。

---

## 核心亮点

- **一键侧边预览 + 独立桌面窗口弹出**：对话内点击 `[filename.ext](sidecar://file-preview/preview/?file=filename.ext)` 自动唤起右侧边栏预览；点击右上角 **`独立窗口`**（或按 `Alt+P`）即可弹出无地址栏的原生独立桌面窗口（支持拖到副屏阅读、深浅主题切换、文件管理器定位，且继续与原对话实时同步新文件与隐身侧边问答）。
- **严格按对话隔离 + 交付成品智能筛选**：结合 `PostToolUse` 实时追踪与对应会话 `transcript_full.jsonl` 自动发现，绝不跨对话泄露或访问其他会话文件（越权访问自动拒绝）。文件列表与自动跟随默认聚焦 **交付成品（PPTX / Word / Excel / PDF）**，自动隐藏 `.py` / `.cmd` / `.md` 等过程脚本文件以及 `~$` Office 临时锁文件，同时支持一键切换「成品 / 媒体 / 全部」及按 PPT / Word / Excel / PDF 细分筛选（且聊天内显式点击的 `sidecar://` 链接始终可随时直开）。
- **高质量离线多格式渲染（零外网 CDN 依赖）**：
  - **PDF (`mozilla/pdf.js` v4)**：内置离线中文字体 `standard_fonts` 与 CJK `cmaps`，支持可选文字层（`TextLayer`）、高 DPI 缩放、旋转与单页跳转。
  - **Word `.docx` (`VolodymyrBaydalka/docxjs` `docx-preview`)**：原生分页排版还原（含满幅封面背景图层级、三线表、纵横向合并单元格、页眉页脚与内嵌图片），窄屏自动适应宽度，并支持一键切换 Mammoth 兼容文本视图。
  - **PowerPoint `.pptx` (`501351981/pptx-preview` + Codex 演示工作台)**：悬浮可折叠左侧缩略图栏（`N slides` 实时微缩图 + 蓝色高亮框）、深色居中大画布自动 `适应窗口` 缩放、`▶` 全屏演示、`问本页` 快捷侧边提问、连续滚动与大纲切换；并内置 OOXML `<a:defRPr>` 字体/配色高保真修复及 Windows 原生 `.emf/.wmf` 矢量电路图高清内存转 PNG。
  - **Excel `.xlsx` / CSV (`SheetJS`)**：支持合并单元格（`rowspan` / `colspan`）、列宽还原、多 Sheet 切换、筛选排序与单元格详情。
  - **Markdown + 公式 + 本地相对图片**：GFM + KaTeX 数学公式 + `highlight.js` 语法高亮 + 自动加载同对话相对路径图片。
  - **更多格式**：Jupyter `.ipynb`、图片 / SVG（缩放、平移、旋转）、JSON / YAML 树形视图、HTML 沙盒、音视频、ZIP 压缩包浏览、源代码与 HEX 十六进制检查器。
- **无感刷新 + 阅读进度无缝衔接**：无论手动点 `刷新`（`Ctrl+R`）、实时监听到文件改动自动刷新，还是多标签来回切换，均在后台静默拉取新版内容并在渲染后自动恢复原工作位置（PPTX 当前页/视图模式/缩放/缩略图滚动、Word 段落锚点与缩放/排版模式、PDF 精确页内位置与缩放旋转、Excel 当前工作表/筛选排序/翻页与滚动、Markdown/代码/图片/音视频滚动与缩放状态），不再跳回开头。
- **划词 & 框选视觉隐身侧边问答**：
  - 选中任意文本弹出浮动菜单，或点击 `✂ 框选`（快捷键 `Alt+S`）在任意文档上拖拽框选区域，自动提取文字并截取高清 PNG 图块（支持图表、电路、公式、表格看图问答）。
  - 支持右侧分栏 / 底部抽屉切换（`◫`）与拖拽缩放；也可一键 `📋 复制给原生侧边提问`。
  - **全程隐身、关闭即永久销毁**：接入 Antigravity 官方 `product.v1.ConversationService`，临时问答会话创建后立即归档隐藏（**不进项目列表，也不进会话列表**），关闭侧边栏、点击清空、切换会话或关闭预览窗口时自动调用 `DeleteConversation` 永久删除并清理临时截图。
  - **双引擎可选**：免配置使用 Antigravity 内置模型（极速 / Flash / Pro），也可点击右上角 `⚙` 切换为纯内存直连 OpenAI 兼容接口 / 本地 Ollama / Gemini API。

---

## 快速安装

### 前置要求
- [Node.js](https://nodejs.org/) `>= 18`（需在系统 `PATH` 中）
- 已安装 Antigravity 客户端

### 构建并部署到 Antigravity

```bash
git clone https://github.com/theprime200/antigravity-file-preview.git
cd antigravity-file-preview
npm install
npm run deploy
```

`npm run deploy` 会自动完成前端单文件打包、Sidecar 前端资源构建、服务端与 Hook 打包，并将完整离线插件部署到用户全局目录：

```text
~/.gemini/config/plugins/file-preview/
```

部署完成后在 Antigravity 中启用 **文件预览 (File Preview)** 插件（或重启一次插件 / MCP Server）即可生效。由于插件安装在用户配置目录且全静态离线打包，**Antigravity 日常升级不会覆盖或丢失本插件**。

---

## 更新后一键体检 & 测试

每次 Antigravity 大版本升级后，可以运行以下命令检查所有核心兼容性（Node 环境、插件完整性、MCP 工具注册、Sidecar 存活、ConversationService 接口连通性）：

```bash
npm run doctor
```

运行服务端自动化与跨对话隔离测试：

```bash
npm run test:server
```

---

## 目录结构

```text
.
├── plugin/                  # Antigravity 插件清单、规则、Skill、Hook 与 Sidecar 配置
│   ├── plugin.json
│   ├── mcp_config.json
│   ├── hooks.json
│   ├── rules/AGENTS.md
│   ├── skills/file-preview/SKILL.md
│   └── sidecars/preview/sidecar.json
├── server/                  # MCP Server、Sidecar HTTP Server、文件解析器、会话隔离与隐身侧边问答
├── src/                     # 浏览器端 UI 与多格式渲染器（PDF / DOCX / PPTX / XLSX / MD / 框选问答）
├── scripts/                 # 打包、部署、自动化测试与升级体检脚本
│   ├── build-server.mjs
│   ├── deploy-plugin.mjs
│   ├── test-server.mjs
│   └── doctor.mjs
└── vite.config.ts           # MCP App 单文件 + Sidecar 静态资源双目标构建配置
```

---

## 致谢（开源渲染引擎）

本项目基于以下优秀开源项目构建：
- [mozilla/pdf.js](https://github.com/mozilla/pdf.js)
- [VolodymyrBaydalka/docxjs](https://github.com/VolodymyrBaydalka/docxjs) (`docx-preview`)
- [501351981/pptx-preview](https://github.com/501351981/pptx-preview)
- [SheetJS](https://github.com/SheetJS/sheetjs) / [mammoth.js](https://github.com/mwilliamson/mammoth.js) / [KaTeX](https://github.com/KaTeX/KaTeX) / [marked](https://github.com/markedjs/marked) / [highlight.js](https://github.com/highlightjs/highlight.js)
- [modelcontextprotocol/ext-apps](https://github.com/modelcontextprotocol/ext-apps)

## License

[MIT](./LICENSE)
