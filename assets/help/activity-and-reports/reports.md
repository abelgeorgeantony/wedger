title: Running reports
summary: Run hledger checks, statements, and custom queries, then browse, filter, or export them in Reports output.
keywords: reports, balance, income statement, balance sheet, cash flow, cashflow, register, budget, prices, accounts, payees, query, forecast, csv, export
---

Wedger runs real **hledger** reports in the browser and collects every run in [Reports output](wedger:reports-output).

## How do I run a report?

1. Open any `.journal`, `.timeclock`, or `.timedot` file.
2. Open the **Reports** menu in that file's menu bar.
3. Optionally enter an hledger filter in **Query (optional)**—for example `acct:assets depth:2`, `date:thismonth`, or `tag:t=A`—to control date range, accounts, depth, or tags. For journals, you can also pick a **Period** (`Daily`, `Weekly`, `Monthly`, `Quarterly`, or `Yearly`) for multi-period tables, set an account **Depth**, or check **Include forecast transactions** to include periodic (`~`) budget/forecast rules.
4. Choose a report:
   - **`.journal` files**:
     - **Checks & lists**: **Check**, **Strict check**, **Accounts**, **Account types**, **Payees**, **Descriptions**, **Codes**, **Notes**, **Commodities**, **Tags**, **Files**, **Journal stats**, and **Activity**.
     - **Statements & summaries**: **Balance**, **Register**, **Account register**, **Balance sheet**, **Balance sheet with equity**, **Income statement**, **Cash flow**, **Budget report**, **Holdings**, **Lots**, **Return on investment**, **Chart**, **Prices**, **Print**, **Cleaned-up journal text**, and **Closing / opening entries**.
   - **`.timeclock` & `.timedot` files**: **Accounts**, **Tags**, **Balance**, **Register**, and **Print**.

## Working with Reports output

Every report you run is added as a card in [Reports output](wedger:reports-output), with a **Bookmarks** rail on the side to jump quickly between runs:

- **View menu**: switch between **Rendered (tables and trees)** and **Raw (exactly what hledger returned)**, order **Newest first** or **Oldest first**, or **Expand all** / **Collapse all** cards. Account trees also have a **Fold tree / Unfold tree** button on each card.
- **Filters & Search**: use **Filters** in the Reports output menu bar to narrow the list by **Report type** or **From file**, or press [[shortcut:focusSearch]] to show only reports whose output contains matching text.
- **Re-run, copy & export**: each report card has **Run again**, **Copy**, **Download**, and **Remove** buttons. In **Rendered** mode, downloading or copying tabular/tree reports exports **CSV** (`.csv`); in **Raw** mode—or via **Output → Download shown reports (.txt)**—it exports plain text. Use **Output → Re-run all reports** to refresh all visible reports after editing your files.
