title: Creating a file
summary: Start a new blank journal, timeclock, or timedot file anywhere in your workspace.
keywords: new file, create, folder, nested, journal, timeclock, timedot, extension
---

You can create a new file at any time from the **New file** (`+`) button in the sidebar's **Files** header, a folder's hover `+` or `⋮ → New file…` menu, the [Welcome](wedger:welcome) page, or by pressing [[shortcut:newFile]].

```figure
{
  "source": "template:dialogs/new-file.html",
  "fixture": "new-file",
  "caption": "The New file dialog",
  "callouts": [
    { "target": "[data-slot='type']", "text": "Choose Journal (.journal), Timeclock (.timeclock), or Timedot (.timedot)" },
    { "target": "#nf-folder", "text": "Destination folder — pre-selected from your clicked folder, sidebar selection, or active file" },
    { "target": "[data-act='toggle-new-folder']", "text": "Create a new folder inline without leaving the dialog" },
    { "target": "#nf-name", "text": "Enter a name (extension is added automatically; use slashes like q1/mar to create nested folders)" },
    { "target": "[data-slot='preview']", "text": "Live preview of the exact workspace path that will be created" }
  ]
}
```

## Choosing a file type

- **`.journal`**: for financial transactions, accounts, budgets, and reports.
- **`.timeclock`**: for clocking in and out of work sessions in real time.
- **`.timedot`**: for logging daily time spent across projects in quarter-hour dots, letters, or time units.

## Folder pre-selection & new folders

- **Automatic folder targeting**: opening **New file** from a folder's `+` button targets that folder. Opening it from the sidebar header or with [[shortcut:newFile]] pre-selects your currently selected sidebar folder (including empty folders), or the parent folder of your active file tab, falling back to **Workspace root**.
- **Inline folder creation**: click **New folder** beside the folder picker to create a new folder (or nested folder like `q1/taxes`) inside the selected folder and target it immediately.
- **Nested shorthand**: you can also type slashes directly inside **File name** (for example `2026/mar` or `q1/mar`) to create missing intermediate folders alongside the file.
- **Power-user extensions**: typing another supported Wedger extension explicitly (`.hledger`, `.prices`, `.csv`, or `.rules`) keeps that extension verbatim without appending `.journal`, `.timeclock`, or `.timedot`.

## Starting from a blank file

Every new file starts clean and blank. When you open **Add transaction** in a new split journal (such as `2026/mar.journal`), Wedger automatically suggests accounts, descriptions, and currency styles from your parent, sibling, and workspace journals. If you want sample data to explore first, use **Try sample workspace** on the [Welcome](wedger:welcome) page.
