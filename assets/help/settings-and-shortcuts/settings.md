title: Customizing Settings
summary: Change theme, text size, journal defaults, number formatting, calendar week start, shortcuts, and backups.
keywords: settings, theme, dark mode, light mode, text size, font size, currency, commodity, digit grouping, lakh, save as you type, autosave, reopen tabs, backup, zip, reset
---

Open [Settings](wedger:settings) from the gear icon at the bottom of the left sidebar or by pressing [[shortcut:openSettings]].

```figure
{
  "source": "template:special/settings.html",
  "fixture": "settings",
  "caption": "The Settings page (Appearance, Journals, Amounts, General, and Data)",
  "callouts": [
    { "target": "#st-appearance", "text": "Switch between System, Light, and Dark themes and adjust Text size (11–20 px)" },
    { "target": "#st-amounts", "text": "Set Digit grouping (Automatic / lakh / thousands / none) and Default currency symbol" },
    { "target": "[data-act='backup']", "text": "Download a .zip backup of every file on this device" }
  ]
}
```

## Available preferences

- **Appearance**: choose **System** (follows your OS light/dark schedule), **Light**, or **Dark** under **Theme**, and adjust **Text size** (`11–20 px`, default `14 px`) with the slider, `A−` / `A+` buttons, or **Reset**.
- **Journals**: set **Open journals in** (**Rendered** or **Raw text**), toggle **Line numbers** beside raw text editors, and toggle **Save as you type** (on by default; turn off to save manually with [[shortcut:save]]).
- **Amounts**: choose **Digit grouping** (**Automatic** uses Indian lakh grouping for `₹` and thousands for other currencies, or pick **1,00,000 (lakh)**, **100,000 (thousands)**, or **No separators**) and set a **Default currency symbol** automatically applied to untagged amounts in the transaction form.
- **General**: toggle **Reopen my tabs on start** (on by default; when off, Wedger opens on the Welcome page) and choose **Monday** or **Sunday** for **Week starts on** in the Activity calendar.
- **Keyboard shortcuts**: customize or reset global shortcuts (see [Keyboard shortcuts](help:settings-and-shortcuts/keyboard-shortcuts)).
- **Data on this device**: click **Download .zip** under **Back up your files** to export all files stored in this browser as one archive, or click **Restore .zip** to review and restore files from a previous backup. Wedger also warns here if browser local storage approaches its limit.
- **Reset these settings**: returns every preference on the Settings page—including keyboard shortcuts—to its default without touching your files.

> [!NOTE]
> Settings never leave this browser—they are saved locally per browser profile and are not synced to GitHub.
