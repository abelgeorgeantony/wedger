title: Activity calendar & feed
summary: See all your transactions and time entries across every file on a single calendar and timeline.
keywords: activity, calendar, feed, timeline, filter, preset, picker, sort, search, jump, reveal
---

[Activity](wedger:activity) combines entries from all of your `.journal`, `.timeclock`, and `.timedot` files into one interactive calendar and chronological feed—including a live strip at the top for any currently running timeclock sessions.

```figure
{
  "source": "template:special/activity-menu.html",
  "fixture": "activity-menu",
  "caption": "Activity filters in the menu bar",
  "callouts": [
    { "target": "#axf-from", "text": "Filter by start date (synced live with the calendar selection)" },
    { "target": "#axf-to", "text": "Filter by end date" },
    { "target": "[data-slot='file-choices']", "text": "Include or exclude specific files and formats" }
  ]
}
```

## How do I jump to an entry from Activity?

Click any item in the Activity feed (or a running-session card) to open its source file and scroll straight to that exact transaction or time entry. If a file has parse problems or an entry changed since the feed loaded, Activity shows a notice banner with an **Open file** button.

## Navigating the calendar & picking date ranges

- **Single day or drag a range**: click a day to filter the feed to that date, or drag across days with a mouse (press-and-hold then drag on touch screens) to select a date range.
- **Extend a selection**: [[kbd:Shift]]-click selects from your anchor day to the clicked day; [[kbd:Ctrl]]-click (or [[kbd:⌘]]-click on macOS) expands the current range to include the clicked day.
- **Quick presets & month navigation**: use **Week**, **Month**, or **30d** presets in the calendar header, click **Today** or `‹` / `›` arrows (or swipe horizontally on touch) to change months, or click the **month/year title** to open the Month/Year picker (dots mark months that contain records).

## Filtering, sorting & searching

- **Format toggles**: toggle **Journal**, **Timeclock**, or **Timedot** directly in the calendar footer bar or inside **Filters**.
- **Individual files**: open **Filters** in the menu bar to include or exclude specific files or enter exact **From date** / **To date** values.
- **Sort & Search**: open **Sort** to order days **Newest first** or **Oldest first**, or press [[shortcut:focusSearch]] to search across descriptions, accounts, comments, tags, dates, times, and notation (with Match Case `Aa`, Whole Word `ab`, and Regex `.*`).
