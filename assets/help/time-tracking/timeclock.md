title: Tracking sessions with Timeclock
summary: Clock in, clock out, add past sessions, and filter or edit work sessions in .timeclock files.
keywords: timeclock, clock in, clock out, session, timer, running, active, concurrent, past session, overnight, filter
---

A `.timeclock` file records exact timestamps when you start (`i`) and stop (`o`) working on an account or project.

```figure
{
  "source": "template:special/timeclock.html",
  "fixture": "timeclock",
  "caption": "The Timeclock viewer",
  "callouts": [
    { "target": "[data-pane='rendered']", "text": "Rendered session list with running sessions, live elapsed time, and Clock out buttons" },
    { "target": "[data-slot='status']", "text": "Status bar showing line count, save state, diagnostics, and sync status" }
  ]
}
```

## How do I clock in, clock out, or add a past session?

- **Clock in**: open **Sessions → Clock in…** in the menu bar to pick an account/project and start a live session—or pick one of your recent accounts directly from **Clock in to `<account>`** in the **Sessions** menu. (On an empty file, you can also use the **Clock in…** button on the page.)
- **Concurrent sessions**: following hledger's timeclock rules, you can have **multiple sessions running at the same time** as long as each uses a **different account name**. Only two simultaneous open sessions for the same account are disallowed.
- **Clock out**: click **Clock out** directly on the running session row when you finish—Wedger appends the matching `o` line. Sessions that cross midnight are supported and split cleanly in reports.
- **Add past session**: open **Sessions → Add past session…** to record a completed session with custom start and end times.

## Editing, filtering & deleting sessions

- **Edit, duplicate, or delete a session**: use the **Edit**, **Delete**, and **More** buttons on any session row (on touch screens, swipe the row left to reveal them) to edit, delete, duplicate a session, inspect it in Raw view, or manage individual events. You can also press [[shortcut:toggleView]] to edit the raw `.timeclock` text directly.
- **Bulk delete**: choose **Sessions → Select sessions** (or **Select all visible**), check sessions, and click **Delete…**.
- **Filters, Sort & Search**: use **Filters** to narrow by date range, **Account**, **Project**, or **Status** (**All sessions**, **Running**, **Completed**, **With problems**); use **Sort** to order by date, duration, or account; and press [[shortcut:focusSearch]] to search with Match Case (`Aa`), Whole Word (`ab`), or Regex (`.*`).
