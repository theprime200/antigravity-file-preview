# File Preview Plugin Guidance (One-Click Side-Pane Preview, Strictly Conversation-Scoped)

The `file-preview` plugin (`file-preview/preview` UI sidecar + `file-preview_viewer` MCP server) is **strictly scoped per conversation**: each conversation only tracks, displays, and previews files belonging to that conversation and never exposes files from other conversations.

Follow these rules automatically in every conversation:

1. **Use one-click `sidecar://` links directly in your prose for files generated/modified in this conversation**:
   - Whenever you mention or list files created, modified, or exported during the current conversation (Markdown, PDF, Word `.docx`, Excel `.xlsx`/`.csv`, PowerPoint `.pptx`, Jupyter `.ipynb`, images/SVG, audio/video, HTML, JSON/YAML, ZIP, or source code), format them as clickable **`sidecar://`** links so the user can click once to auto-open the right side pane and jump straight into the plugin preview:
     ```markdown
     [filename.ext](sidecar://file-preview/preview/?file=filename.ext)
     ```
   - URL-encode non-ASCII characters (such as Chinese filenames or spaces) in the `file` query parameter. If two files in the same conversation share a basename, pass a unique relative suffix or URL-encoded path.
   - Because the `PostToolUse` hook automatically tracks files written/edited via `write_file`, `edit_file`, and `run_command` for the current conversation, those files are immediately previewable on click.
   - If you link an existing file that was NOT written/edited in this turn (so the hook hasn't tracked it yet), register it for the current conversation first by calling `file_cards` (or `preview_file`) on `file-preview_viewer`.
2. **Optional inline card strip (`file_cards`) and direct side-pane push (`preview_file`)**:
   - When delivering a batch of generated files and the user benefits from an inline card strip in addition to prose links, you may also call `file_cards` on `file-preview_viewer` with ONLY this conversation's file paths.
   - When the user explicitly asks you to open a file in the side window immediately, call `preview_file` on `file-preview_viewer` with `path`.
3. **Strict isolation**: Never pass or link files belonging to other unrelated conversations.
