title: Tour of the workspace
summary: Find your way around the sidebar, tab bar, menu bar, and editor area.
keywords: layout, ui, sidebar, tabs, navigation, interface, tour
---

Wedger is organized into a **left sidebar** for files and tools, and a **workbench** on the right where open files and special pages appear as tabs.

```figure
{
  "source": "app",
  "editor": "template:special/welcome.html",
  "hide": ["[data-show='signed-in']"],
  "caption": "The Wedger workspace",
  "callouts": [
    { "target": "#sidebar-left", "text": "Left sidebar: your files, Activity, Reports output, Help, GitHub sync, and Settings" },
    { "target": "#file-tab-bar", "text": "Tab strip: switch between open files and special pages" },
    { "target": "#editor-area", "text": "Editor area: shows the active journal, time log, report, or tool" }
  ]
}
```

## What is in the left sidebar?

```figure
{
  "source": "shell:#sidebar-left",
  "caption": "Left sidebar controls",
  "callouts": [
    { "target": "#new-file-btn", "text": "Create a new file from a template" },
    { "target": "#import-file-btn", "text": "Import a file or bank CSV" },
    { "target": "#files-list", "text": "Your saved files (click to open, right-click or use the menu for actions)" },
    { "target": "#activity-btn", "text": "Open the Activity calendar and feed" },
    { "target": "#reports-output-btn", "text": "View generated hledger reports" },
    { "target": "#help-btn", "text": "Open this Help page" },
    { "target": "#settings-btn", "text": "Open Settings and keyboard shortcuts" }
  ]
}
```

## How do I resize or hide the sidebar?

- **Resize**: drag the vertical divider between the sidebar and the workbench.
- **Hide**: click the collapse icon next to the Wedger wordmark in the sidebar header. When hidden, a **Show sidebar** button appears at the left of the tab strip.
