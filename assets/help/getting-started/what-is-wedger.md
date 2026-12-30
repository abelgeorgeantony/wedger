title: What is Wedger?
summary: Plain-text accounting and time tracking in your browser, powered by hledger.
keywords: intro, overview, welcome, hledger, wasm, privacy, offline, backup
---

Wedger is a browser-based workspace for **plain-text accounting** and **time tracking**. Every ledger, timeclock log, and timedot sheet is stored as an ordinary text file, and all balance checks and reports are computed locally by **hledger** compiled to WebAssembly.

## What can I do in Wedger?

- **Track finances** in `.journal` files with a structured transaction list or a raw text editor.
- **Track time** in `.timeclock` (clock-in / clock-out sessions) or `.timedot` (daily hour blocks) files.
- **Import bank CSVs** using `.rules` files that map columns into balanced journal entries.
- **Inspect activity & reports** across your files using [Activity](wedger:activity) and [Reports output](wedger:reports-output).
- **Sync across devices** optionally with [GitHub](help:cloud-sync/github).

## Where is my data stored?

By default, all files stay **in your browser's local storage**. Nothing is uploaded to any server unless you explicitly connect GitHub sync.

> [!NOTE]
> Browser storage is tied to this browser profile and has a size limit. Clearing site data removes unsynced local files, so consider connecting [GitHub sync](wedger:cloud-sync) or downloading periodic `.zip` backups from [Settings](wedger:settings).

> [!TIP]
> Ready to start? Press [[shortcut:newFile]] (or click **New file** in the sidebar) to open the New file dialog, or click **Try sample workspace** on the [Welcome](wedger:welcome) page to explore sample finance, timeclock, and timedot files immediately. You can reopen this Help page anytime from the sidebar or with [[shortcut:openHelp]].

## Open source & hledger

Wedger is open-source on [GitHub](https://github.com/abelgeorgeantony/wedger) and powered by [hledger](https://hledger.org) compiled to WebAssembly. Once loaded, Wedger can also be installed as an offline-capable app (PWA) in supported browsers.
