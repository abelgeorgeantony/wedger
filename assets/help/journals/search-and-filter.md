title: Searching, filtering & sorting
summary: Quickly find transactions by text, regex, account, description, date range, amount, or sort order.
keywords: search, find, replace, regex, match case, whole word, recent, filter, sort, date range, account, amount
---

Press [[shortcut:focusSearch]] while viewing a journal to open the **Search** menu and focus the search box.

## Searching inside a journal

- **In Rendered view**: typing in **Find in this file** filters visible transactions live by **date**, **description**, **account**, and **amount**.
- **In Raw view**: typing in **Find in this file** counts matches in the raw text; press [[kbd:Enter]] to jump to the next match and [[kbd:Shift]] + [[kbd:Enter]] for the previous match. For full find **and replace**, click inside the Raw text editor and press [[kbd:Ctrl]] + [[kbd:F]] (or [[kbd:⌘]] + [[kbd:F]] on macOS) to open CodeMirror's find/replace panel.
- **Find options & recent searches**: toggle **Match Case** (`Aa`), **Match Whole Word** (`ab`), or **Use Regular Expression** (`.*`) beneath the search field, or click a **Recent** chip to reuse a previous query.

## Filtering and sorting

In Rendered view, open **Filters** in the journal menu bar to narrow transactions by:

- **Account contains** and **Description contains**
- **From date** and **To date**
- **Min posting amount** and **Max posting amount** (compared against each transaction's largest single posting as a plain number, without currency conversion)

Open **Sort** to order the list by **Date, newest first**, **Date, oldest first**, **Description A–Z / Z–A**, or **Largest posting, high to low / low to high**. Active filters, search, and non-default sort orders appear as removable chips above the transaction list (with a **Reset all** button when multiple are active).

> [!NOTE]
> Search, filters, and sorting only change what is shown on screen—they never modify your underlying `.journal` file.
