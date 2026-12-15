title: Logging hours with Timedot
summary: Record daily hours per project using dots, time units, or letter types in .timedot files.
keywords: timedot, dots, letters, tags, hours, minutes, units, daily, day, timesheet, quarter hour
---

A `.timedot` file groups time entries by **day**, making it fast to log how you spent your time at the end of a day or week.

```figure
{
  "source": "template:special/timedot.html",
  "fixture": "timedot",
  "caption": "The Timedot viewer",
  "callouts": [
    { "target": "[data-pane='rendered']", "text": "Day-by-day summary with original notation, letter-type breakdowns, and totals" },
    { "target": "[data-slot='status']", "text": "Status bar showing line count, save state, and diagnostics" }
  ]
}
```

## How do I log, edit, or organize time?

- **Add entries & days**: open **Entries → Add entry…** or **Entries → Add day…** in the menu bar. Each day header also has a **`+`** button to add an entry straight to that day and a **`⋮`** menu for day-level actions (edit day description/date or delete the day).
- **Edit, duplicate, or delete**: use the **Edit**, **Delete**, and **More** buttons on any entry row (on touch screens, swipe the row left to reveal them) to edit, delete, duplicate an entry, or jump straight to that line in Raw view. Use **Entries → Select entries** to delete multiple entries at once.
- **Filters, Sort & Search**: filter by date range, **Account**, or **Project**; sort by date (grouped by day), duration, or account; or press [[shortcut:focusSearch]] to search across accounts, comments, notation, dates, and letter types.

## Supported `.timedot` quantities

In both the entry dialog and Raw view ([[shortcut:toggleView]]), separate the account name from the quantity with at least two spaces (or a tab):

- **Dots**: each `.` equals 15 minutes (`....` = 1 hour, `.... ..` = 1h 30m). Spaces between dots are only for readability.
- **Numbers & units**: decimal hours (`1.5`) or a number immediately followed by a unit with no space: `s` (seconds), `m` (minutes), `h` (hours), `d` (days), `w` (weeks), `mo` (months, 30d), or `y` (years, 365d)—for example `45m`, `1.5h`, `2d`.
- **Letter types**: letters like `ccer` where each letter equals 15 minutes and tags that time with a `t` tag (shown as **By type** chips in rendered view, and queryable in hledger reports with e.g. `tag:t=c`).
