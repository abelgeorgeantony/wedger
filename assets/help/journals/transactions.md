title: Adding & editing transactions
summary: Record new transactions with the form or raw mode, edit or delete existing ones, and understand locked rows.
keywords: add transaction, edit, delete, posting, amount, payee, description, date, select, bulk, swipe, include, forecast, raw
---

In a rendered journal, add a transaction using the **Add transaction** dialog—press [[shortcut:addTransaction]] (outside text inputs) or open **Transactions → Add transaction**.

```figure
{
  "source": "template:dialogs/add-transaction.html",
  "fixture": "add-transaction",
  "caption": "The Add transaction dialog",
  "callouts": [
    { "target": "#atx-date", "text": "Transaction date" },
    { "target": "#atx-desc", "text": "Payee or description" },
    { "target": "#atx-status", "text": "Transaction status (Unmarked, Cleared *, or Pending !)" },
    { "target": "[data-slot='postings']", "text": "Account and amount rows (add as many postings as needed; leave one amount blank to auto-balance)" },
    { "target": "[data-slot='submit']", "text": "Validate with hledger and save the transaction" }
  ]
}
```

In **Form** mode you can also set a **Status** (`*` cleared or `!` pending) and an optional **Note / tags** line (saved as `; ...` on the transaction header). You can switch the dialog's entry mode from **Form** to **Raw text** anytime to enter codes, secondary dates, or posting-level comments directly before hledger checks that it balances.

## Editing, duplicating, inspecting, or deleting transactions

Each transaction row in rendered view displays cleared (`*`), pending (`!`), `(code)`, and header notes, with action buttons on the right (on touch screens, swipe the row left to reveal them):

- **Edit**: opens that transaction in the editor dialog (you can also switch to **Raw text** via [[shortcut:toggleView]] to edit the file directly).
- **Delete**: removes that single transaction after confirmation.
- **More**: opens additional actions — **Duplicate transaction…** (prefills the Add transaction dialog with that transaction's description, note, and postings using today's date) and **Show in Raw view** (jumps directly to that transaction's exact lines in Raw view).

To delete several transactions at once, open **Transactions → Select transactions** (or **Select all visible**), check the rows you want, and click **Delete…** (or **Transactions → Delete selected…**). Only selected transactions that are currently visible under your active filters are deleted—hidden ones stay untouched.

## Included files & forecast rows

- **Included files**: if your journal uses `include` directives to pull entries from other files, each included row shows a clickable `From <file>` badge. You can edit or delete included journal transactions directly (changes save back to the owning file), click `From <file>` to jump to that transaction in its own file, or open **More → Show in `<file>` (Raw)** to inspect its source lines. Entries included from non-journal files (such as `.timeclock`, `.timedot`, or `.csv`) stay read-only here—click the file link to edit them in their own viewer.
- **Forecast rules**: if **Reports → Include forecast transactions** is checked for periodic (`~`) rules, generated rows appear with a **Forecast** lock badge and cannot be edited or deleted directly—edit the periodic rule in Raw view instead.

> [!TIP]
> Leave the amount blank on one posting in the Add transaction dialog and hledger calculates the balancing amount for you.
