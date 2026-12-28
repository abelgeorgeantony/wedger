title: Importing files & bank CSVs
summary: Bring existing journals, time logs, pasted text, or bank CSV statements into Wedger.
keywords: import, upload, csv, rules, bank statement, paste, append, replace, repair, txt
---

Open [Import file](wedger:import-file) from the sidebar to bring external files or pasted text into Wedger. You can preview the parsed result before anything is saved.

```figure
{
  "source": "template:special/import-file.html",
  "fixture": "import-file",
  "caption": "The Import file workflow with CSV rules and live preview",
  "callouts": [
    { "target": "[data-src='file']", "text": "Choose a file from disk or switch to Paste text" },
    { "target": "[data-slot='dropzone']", "text": "Drop a .journal, .csv, .timeclock, .timedot, or .txt file" },
    { "target": "[data-slot='rules-step']", "text": "For CSVs, edit rules, click Suggest from columns, pick a saved ruleset, or click Upload .rules" },
    { "target": "[data-slot='submit']", "text": "Import once the live preview is ready" }
  ]
}
```

## Importing journals, time logs, rules, or .zip archives

- **From files, folders, or `.zip` archives**: drop or browse for one or more `.journal`, `.hledger`, `.ledger`, `.j`, `.prices`, `.csv`, `.rules`, `.timeclock`, `.timedot`, `.txt`, or `.zip` files—or drop a folder / click **Browse folder…**. `.hledger` and `.prices` keep their extensions natively so existing `include` directives stay intact; `.ledger`, `.j`, and `.txt` are normalized to `.journal`. Multi-file, folder, and `.zip` imports preserve nested subfolders (with an option to strip a single shared outer wrapper folder).
- **Paste text**: switch the source toggle to **Paste text**, choose the **Format** (`Journal`, `CSV`, `CSV rules`, `Timeclock`, or `Timedot`), and paste directly into the editor.
- **Destination**: choose **Create a new file**, **Add to an existing file** (appended to a file of the same type), or **Replace an existing file** (asks for confirmation first).
- **Repairing time logs with errors**: if a `.timeclock` or `.timedot` file has syntax errors, Wedger lists them in the preview and lets you tick **Import it anyway, exactly as it is, so I can fix the errors in the editor** to bring it in for repair.

## How do I import a bank CSV?

1. Drop or select your `.csv` statement in [Import file](wedger:import-file) (or paste CSV rows in **Paste text** mode).
2. In step 2 (**Rules for this CSV**), inspect the detected column chips and either pick a saved `.rules` file, click **Upload .rules** to load one from disk, or click **Suggest from columns** to generate starter rules automatically.
3. Review the live **Preview** on the right to verify the CSV rows and converted hledger transactions.
4. Choose **Create a new file**, **Add to an existing file**, or **Replace an existing file**, then click **Import**.

> [!TIP]
> Leave **Save these rules as `<name>.rules` so I can reuse them** checked so next month's bank statement imports in seconds from the saved rules dropdown.
