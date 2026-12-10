title: Adding & editing transactions
summary: Record new transactions with the form or raw mode, edit or delete existing ones, and understand locked rows.
keywords: add transaction, edit, delete, posting, amount, payee, description, date, select, bulk, swipe, include, forecast, raw
---

In a rendered journal, add a transaction using the **Add transaction** dialog—press [[shortcut:addTransaction]] (outside text inputs) or open **Transactions → Add transaction** in the menu bar.

```figure
{
  "source": "template:dialogs/add-transaction.html",
  "fixture": "add-transaction",
  "caption": "The Add transaction dialog",
  "callouts": [
    { "target": "#atx-date", "text": "Transaction date" },
    { "target": "#atx-desc", "text": "Payee or description" },
    { "target": "[data-slot='postings']", "text": "Account and amount rows (add as many postings as needed; leave one amount blank to auto-balance)" },
    { "target": "[data-slot='submit']", "text": "Validate with hledger and save the transaction" }
  ]
}
```

You can also switch the dialog's entry mode from **Form** to **Raw text** to type or paste a complete hledger transaction block directly before hledger checks that it balances.

## Editing, inspecting, or deleting transactions

Hover over or focus a transaction row in rendered view (or swipe the row on touch screens) to reveal its action buttons:

- **Edit**: opens that transaction in the editor dialog (you can also switch to **Raw text** via [[shortcut:toggleView]] to edit the file directly).
- **Delete**: removes that single transaction after confirmation.
- **Raw**: jumps directly to that transaction's exact lines in Raw view.

To delete several transactions at once, open **Transactions → Select transactions** (or **Select all visible**), check the rows you want, and click **Delete…** (or **Transactions → Delete selected…**). Only selected transactions that are currently visible under your active filters are deleted—hidden ones stay untouched.

## Locked transactions (included files & forecasts)

If your journal uses `include` directives to pull entries from another file, or if **Reports → Include forecast transactions** is checked for periodic (`~`) rules, those rows appear in the register with a lock note and cannot be edited or deleted directly from the parent journal. Open the included file (or edit the periodic rule in Raw view) instead.

> [!TIP]
> Leave the amount blank on one posting in the Add transaction dialog and hledger calculates the balancing amount for you.
