title: Balance checks & syntax errors
summary: Understand why hledger reports an error and how to fix unbalanced transactions.
keywords: error, check, strict, strict check, unbalanced, syntax, parse, problem, fix
---

Whenever you open a journal in **Rendered** view, switch back to Rendered view after editing, add/edit a transaction, or run a report, Wedger runs **hledger** to parse the file and verify that every transaction balances.

> [!NOTE]
> While you are typing in **Raw** view, hledger does not interrupt every keystroke with parse banners. Switch back to **Rendered** view ([[shortcut:toggleView]]) or run **Reports → Check** whenever you want to validate your raw edits.

## Common journal errors

- **Unbalanced transaction**: the postings do not sum to zero. Check for a missing minus sign (`-`), a typo in an amount, or a mismatched currency symbol.
- **Syntax error**: an unindented posting line, an invalid date format (use `YYYY-MM-DD`), or fewer than two spaces (or a tab) between an account name and its amount.

## How do I fix an error?

1. Read the error banner—hledger includes the **line number** and offending text.
2. Click **Fix it in raw text** (or press [[shortcut:toggleView]]) to switch to Raw view, locate that line using line numbers, and correct it.
3. Run **Reports → Check**—or **Reports → Strict check** to also require declared accounts, commodities, and payees—from the journal menu bar to confirm everything passes.
