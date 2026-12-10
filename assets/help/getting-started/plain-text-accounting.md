title: Plain-text accounting basics
summary: Understand transactions, postings, accounts, and double-entry balance in hledger.
keywords: double entry, ledger, journal, posting, account, commodity, currency, balance
---

In plain-text accounting, your financial history is a human-readable text file (`.journal`). Every **transaction** records money moving *from* one account *to* another.

## Anatomy of a transaction

```text
2026-04-12 Grocery Market
    expenses:food:groceries     $42.50
    assets:checking            -$42.50
```

- **Date & description**: the first line gives the date (`YYYY-MM-DD`) and the payee or description.
- **Postings**: the indented lines below list each **account** and **amount**.
- **Balance rule**: the sum of all postings in a transaction must equal **zero**. You can omit the amount on one posting and hledger will calculate it automatically.

## Account hierarchy

Use colons (`:`) to group accounts into a hierarchy. Top-level categories are conventionally:

| Category | Represents | Example |
|---|---|---|
| `assets` | Things you own | `assets:bank:checking` |
| `liabilities` | Debts you owe | `liabilities:credit-card` |
| `income` | Money coming in | `income:salary` |
| `expenses` | Money going out | `expenses:rent` |
| `equity` | Opening balances | `equity:opening` |

> [!NOTE]
> Wedger checks your journal with hledger automatically. If a transaction doesn't balance, see [Balance checks & syntax errors](help:journals/checks-and-errors).
