Keep Markdown prompts in a local folder. The bundled Node process has your system account's permissions; the plugin remembers the folder you choose and only reads and maintains Markdown files there, without scanning chat history.

- Type `/fa` in the composer for pins and category picks, `/fa:写作` to limit to a category, or `/fa:rs` to find entries such as 润色 by pinyin initials. Change the trigger prefix in the FA sidebar or Cindy's plugin settings.
- Open **FA** in the toolbar to fill variables. `{{变量:default}}` pre-fills the default and `{{DATE}}` fills today's UTC date. Append is the default; replacement checks the draft revision first. Nothing is sent automatically.
- To save an excerpt, identify the exact text in chat. A file is created only after you review and confirm the preview; existing files are never overwritten.
