title: Rendered & raw views
summary: Switch between the structured register view and the plain-text CodeMirror editor.
keywords: toggle view, raw, rendered, editor, codemirror, save, autosave, save as you type
---

`.journal`, `.timeclock`, and `.timedot` files support two views (while `.csv` and `.rules` files open in Raw view):

- **Rendered view**: a clean, scannable register of transactions or time entries with quick actions, filters, sorting, and bulk selection.
- **Raw view**: a full plain-text editor (CodeMirror) with optional line numbers, cursor line/column status, syntax highlighting for `.journal`, `.timeclock`, and `.timedot` files, and CodeMirror's built-in find & replace ([[kbd:Ctrl]] + [[kbd:F]] / [[kbd:⌘]] + [[kbd:F]] while focused in the editor).

```figure
{
  "source": "template:views/journal-menu.html",
  "caption": "The journal menu bar",
  "callouts": [
    { "target": "[data-menu='transactions']", "text": "Add transactions or select multiple rows to delete" },
    { "target": "[data-menu='reports']", "text": "Run hledger checks, statements, reports, or download this file" },
    { "target": "[data-menu='search']", "text": "Search inside the current file (with Match Case, Whole Word, and Regex)" },
    { "target": "[data-menu='view']", "text": "Switch between Rendered and Raw text views" }
  ]
}
```

## How do I switch views?

Press [[shortcut:toggleView]] or open **View** in the file's menu bar and pick **Rendered** or **Raw text**. You can set your preferred starting view under **Editor & files → Open files in** in [Settings](wedger:settings).

## Saving changes

Press [[shortcut:save]] to save immediately. **Save as you type** is enabled by default under **Editor & files** in [Settings](wedger:settings), automatically saving raw edits after a short pause; turn it off if you prefer saving manually with [[shortcut:save]].
