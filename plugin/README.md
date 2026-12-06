# File Preview (`file-preview` v2.6.1)

Antigravity **对话内一键跳转侧边栏预览**插件（UI Sidecar + MCP App + 自动 `PostToolUse` 追踪 Hook + 历史对话日志自动发现 + **隐身无痕侧边 AI 划词/框选问答**），严格按对话隔离，侧边提问不进项目/会话列表且关闭即自动彻底销毁。

## 核心渲染引擎（基于 GitHub 成熟开源方案）

- **PDF (`mozilla/pdf.js` v4)**：内置离线中文 CJK `cmaps` 与 `standard_fonts`、官方可选文字层（`TextLayer`，支持框选复制中英文）、多页自适应比例与旋转缩放。
- **Word `.docx` (`VolodymyrBaydalka/docxjs` `docx-preview`)**：原生 A4/Letter 分页排版还原（封面、三线表、纵横向合并单元格、页眉页脚、内嵌图片），窄屏侧边栏自动适应宽度缩放，并支持一键切换 Mammoth 兼容文本视图。
- **PowerPoint `.pptx` (`501351981/pptx-preview`)**：真实幻灯片图形渲染，支持列表浏览 / 单页演示 / 结构大纲三种模式及演讲者备注抽屉。
- **Excel `.xlsx` / CSV (`SheetJS`)**：支持合并单元格（`rowspan`/`colspan`）、列宽还原、多 Sheet 切换、筛选排序与单元格检查器。
- **Markdown + 公式 + 本地相对图片**：GFM + KaTeX 数学公式 + 代码高亮 + 自动加载对话内相对路径图片。
- **更多格式**：Jupyter `.ipynb`、图片/SVG（缩放平移旋转）、JSON/YAML 树视图、HTML 沙盒、音视频、ZIP 压缩包内浏览、代码与 HEX 检查器。

## 核心特性

1. **对话文本内点击文件名 -> 自动打开侧边栏跳转插件预览**
   - 对话中生成的文件以 `[文件名](sidecar://file-preview/preview/?file=文件名)` 呈现，点一下自动唤起右侧边栏并全宽渲染对应文件。
2. **严格按对话隔离，同时兼容所有历史会话**
   - 结合 `PostToolUse` 实时追踪与对应对话的 `transcript_full.jsonl` 自动发现，绝不串话、绝不越权访问其他对话文件。
