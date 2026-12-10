title: Timeclock vs. Timedot
summary: Choose the right plain-text time tracking format for your workflow.
keywords: time, tracking, hours, timeclock, timedot, format, difference, letters, dots
---

Wedger supports two native hledger time-tracking formats, each with its own dedicated rendered register, syntax-highlighted raw editor, filters, sorting, search, and hledger reports:

| Format | Best for | How it looks |
|---|---|---|
| **`.timeclock`** | Live work sessions (clock in / clock out) with exact timestamps | `i 2026-04-12 09:00:00 client:acme` / `o 2026-04-12 11:30:00` |
| **`.timedot`** | End-of-day time logs grouped by day | `client:acme  .... ..` (dots = 15m), `1.5h` / `45m`, or letter types like `ccec` |

Both formats are plain text, appear alongside your journals in [Activity](wedger:activity), and can be queried with hledger reports from their **Reports** menu.
