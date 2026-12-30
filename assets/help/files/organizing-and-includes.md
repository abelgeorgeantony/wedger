title: Folders & include directives
summary: Organize multi-year ledgers into nested folders, split journals with include directives, and edit included transactions directly.
keywords: folder, subfolder, nested, include, !include, multi-file, prices, hledger, split, organize, rename, move
---

As your ledger grows, you can organize files into **folders** (such as `2025/jan.journal`, `prices/2026.prices`, or `imports/bank.csv`) and link them together with hledger's `include` directive.

## Organizing files in folders

- **Create folders**: click the **New folder** icon in the **Files** header (or right-click empty space in the file list) and type a folder name inline—press **Enter** to create or **Escape** to cancel. You can also create nested subfolders from any folder's hover buttons or `⋮` menu (**New subfolder…**).
- **Create files inside a folder**: select a folder (including an empty folder) and click **New file** (or press [[shortcut:newFile]]), or click the `+` (**New file**) icon on a folder row (`⋮ → New file…`). You can also pick any destination from the **Folder** selector or type `subfolder/name` directly in **File name** to create nested folders on the fly.
- **Empty folders stay put**: creating a folder persists it locally, and moving or deleting the last file inside a folder keeps the empty folder in your workspace until you delete it explicitly. Running a GitHub pull/sync preserves local empty placeholder folders.
- **Move files & folders**: drag and drop any file or folder onto another folder (or onto the **Files** header / list background to move it back to root). On touch devices or with the keyboard, open `⋮ → Move to…` on any file or folder to pick a destination from the folder tree.
- **Rename inline**: open `⋮ → Rename` (or press `F2` on a focused sidebar row) to rename a file or folder right inside the tree.
- **Collapse all**: click the **Collapse all folders** icon in the **Files** header whenever you want to fold the tree back up.
- **Import folders or `.zip` archives**: in [Import file](wedger:import-file), drop a folder, click **Browse folder…**, or drop a `.zip` backup—Wedger preserves nested directories automatically.
- **GitHub sync**: all nested subfolders under your configured repository folder sync recursively with GitHub (hidden dotfolders like `.git` and `.github` are skipped automatically).
- **Tab labels**: when two open tabs share the same filename in different folders (for example `2024/bank.journal` and `2025/bank.journal`), Wedger automatically shows enough of the parent folder to tell them apart.

## Using `include` directives

Write standard hledger `include` (or `!include`) lines in any `.journal` or `.hledger` file to pull transactions, account declarations, commodities, and market prices from other files in your workspace:

```text
include accounts.journal
include prices/2026.prices
include 2026/jan.journal
include work.timeclock
```

Every file in your workspace (`.journal`, `.hledger`, `.prices`, `.timeclock`, `.timedot`, `.csv`, and `.rules`) is mirrored into hledger's virtual filesystem automatically.

## Working with included transactions

- **Edit & delete directly**: in Rendered view, included rows display a clickable `From <file>` badge. With a modern engine build, you can **Edit**, **Delete**, or bulk-delete included journal transactions directly—Wedger writes the change back to the owning file cleanly (and prompts to save if that file has unsaved edits in another open tab).
- **Jump to source**: click the `From <file>` badge on any included row to jump straight to that transaction in its owning file, or open **More → Show in `<file>` (Raw)** to inspect its exact lines.
- **Clickable Raw links**: in Raw view, `include` lines show an inline **Open** (or **Create**) button and support `Ctrl+Click` (`⌘+Click` on macOS) directly on the path.
- **Missing files**: if an `include` points to a file that doesn't exist yet, the error banner offers a one-click **Create `<file>`** button right next to **Fix it in raw text**.
- **Safe renames & deletes**: renaming or moving an included file offers to automatically update every matching `include` directive across your workspace; deleting a referenced file warns you which journals include it.

## How included files interact with Activity & Reports

- **Reports**: all reports (including **Reports → Files** and **Reports → Journal stats**) evaluate the complete include tree and render every referenced file as a clickable workspace link.
- **Activity**: transactions included from other `.journal`, `.hledger`, `.timeclock`, or `.timedot` files are automatically deduplicated so they appear once under their own file. Transactions included from `.csv` files remain visible under the journal that includes them.

> [!TIP]
> If an included file has unsaved edits in another open tab (when Auto-save is off), the parent journal shows a banner with a **Save & refresh** button so you always know you are looking at the latest numbers.
