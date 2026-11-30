---
name: file-preview
description: Strictly conversation-scoped one-click file preview in Antigravity's side pane via `sidecar://file-preview/preview/?file=...` links, inline `file_cards`, and `preview_file`. Never displays files from other conversations.
---

# One-Click Side-Pane File Preview Workflow

`file-preview` runs a conversation-isolated sidecar panel (`file-preview/preview`, entrypoint `SIDECAR_UI_ENTRYPOINT_AUX_PANE`) paired with an MCP server (`file-preview_viewer`) and a `PostToolUse` hook.

## 1. One-Click Inline Links in Chat Prose (`sidecar://`)

Emit standard markdown links pointing directly to the sidecar panel with `?file=<name>`:

```markdown
[overview.md](sidecar://file-preview/preview/?file=overview.md)
[sales_data.xlsx](sidecar://file-preview/preview/?file=sales_data.xlsx)
```

Clicking the link immediately opens/focuses the right side pane and jumps directly into our plugin's multi-format previewer for that exact file — strictly isolated to the current conversation via `window.sidecar.conversationId`.

- Files created or modified in this conversation via `write_file`, `edit_file`, or `run_command` are registered automatically by the `PostToolUse` hook.
- For pre-existing files not modified in this turn, call `file_cards` or `preview_file` first to register them into this conversation's allowlist.
- Always URL-encode spaces and non-ASCII characters (e.g., Chinese filenames) in `?file=...`.

## 2. Inline Cards (`file_cards`) & Direct Push (`preview_file`)

- `file_cards({ paths, title })`: registers files in the current conversation and renders clickable inline preview cards.
- `preview_file({ path, paths, mode, line, page, sheet })`: registers files in the current conversation and opens/updates the side pane.
