title: Customizing Settings
summary: Configure General, Desktop, and Mobile preferences in wedger.config, customize shortcuts, and back up your workspace.
keywords: settings, wedger.config, config, theme, dark mode, light mode, desktop, mobile, profile, text size, font size, currency, commodity, digit grouping, lakh, save as you type, autosave, reopen tabs, backup, zip, reset
---

Open [Settings](wedger:settings) from the gear icon at the bottom of the left sidebar or by pressing [[shortcut:openSettings]].

```figure
{
  "source": "template:special/settings.html",
  "fixture": "settings",
  "caption": "The Settings page (General, Display & editor profiles, and Data)",
  "callouts": [
    { "target": "#st-general", "text": "General preferences apply identically on every device (Theme, Amounts, workflow)" },
    { "target": "[data-slot='profile-seg']", "text": "Switch between Desktop and Mobile display & editor profiles" },
    { "target": "[data-act='backup']", "text": "Download a .zip backup of every file on this device, including wedger.config" }
  ]
}
```

## How `wedger.config` works

All workspace preferences live in a single **`wedger.config`** JSON file at the workspace root. It appears in the sidebar **Files** list so you can inspect or edit it in Raw view anytime, and it is protected from accidental deletion, renaming, or moving.

When you connect [GitHub sync](help:cloud-sync/github), `wedger.config` syncs automatically alongside your journals and time logs so your settings follow you across devices.

## Available preferences

- **General** *(applies on all devices)*:
  - **Theme**: choose **System** (follows your OS light/dark schedule), **Light**, or **Dark**.
  - **Digit grouping**: choose **Automatic** (Indian lakh grouping for `₹` and thousands for other currencies), **1,00,000 (lakh)**, **100,000 (thousands)**, or **No separators**.
  - **Default currency symbol**: added automatically when an amount omits a symbol in the transaction form.
  - **Save as you type**: on by default; turn off to save manually with [[shortcut:save]].
  - **Reopen my tabs on start**: on by default; when off, Wedger opens on the Welcome page.
  - **Week starts on**: choose **Monday** or **Sunday** for the Activity calendar.
- **Display & editor** *(separate **Desktop** and **Mobile** profiles)*:
  - Wedger detects whether your current device is **Desktop** or **Mobile** from its input hardware (pointer and hover capability—narrowing a desktop window never flips you to Mobile) and highlights **(this device)** on the active profile.
  - Switch between **Desktop** and **Mobile** to configure **Text size** (`11–20 px`, default `14 px` on Desktop / `15 px` on Mobile), **Open files in** (**Rendered** or **Raw text**), and **Line numbers** (on by default on Desktop, off on Mobile). Editing the other profile updates `wedger.config` without changing your current device's live display.
  - **Keyboard shortcuts**: available under the **Desktop** profile (see [Keyboard shortcuts](help:settings-and-shortcuts/keyboard-shortcuts)).
- **Data on this device**: click **Download .zip** to export every workspace file (including `wedger.config`) as one archive, or **Restore .zip** to review and restore files from a backup.
- **Reset**: use **Reset Desktop**, **Reset Mobile**, or **Reset all settings** to rewrite `wedger.config` cleanly back to built-in defaults without touching your accounting files.

> [!NOTE]
> GitHub tokens, repository connection details, sync schedule options, and open tabs stay device-local in browser storage and are never written to `wedger.config`.
