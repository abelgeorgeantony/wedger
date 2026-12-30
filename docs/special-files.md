# Special files

In Wedger almost everything is a file. Settings, Help, "Import file",
GitHub sync, Activity, Reports output, `.timeclock`, and `.timedot` viewers
all open as **tabs in the file viewer**, exactly like a journal does. None of
them is hard-coded in `index.html`.

## The one code path

```text
host.open(uri)
   -> registry.resolve(uri)        (assets/special/manifest.json)
   -> renderer.mount(view, ctx)    (special | journal)
   -> tab in the viewer
```

Sidebar buttons, welcome-page buttons, and the Settings gear all do the same
thing: `host.open("wedger:settings")`.

## URIs

| URI                             | Opens                                                                 |
|---------------------------------|-----------------------------------------------------------------------|
| `file:finance.journal`          | a journal file (also supports nested paths like `file:2026/main.hledger`, plus `.prices`, `.csv`, `.rules` via the journal renderer) |
| `file:work.timeclock`           | a timeclock file (special viewer)                                     |
| `file:work.timedot`             | a timedot file (special viewer)                                       |
| `wedger:welcome`            | Welcome                                 |
| `wedger:import-file`        | Import file wizard                      |
| `wedger:cloud-sync`         | GitHub repository sync                  |
| `wedger:settings`           | Settings                                |
| `wedger:help`               | Help guide & live UI previews           |
| `wedger:activity`           | Activity calendar & feed                |
| `wedger:reports-output`     | Reports output                          |

Opening a URI that is already open focuses its existing tab.

## Anatomy of a special file

```text
assets/special/<name>.html        template (markup + scoped <style>)
assets/special/<name>-menu.html   menu bar template (optional)
assets/special/<name>.js          controller (optional)
assets/special/manifest.json      declaration entry
```

Controller contract:

```js
export function mount({ root, view, host, assets, params, menubar, contrib }) {
  // wire up `root` and `menubar`, talk to `host`
  return { dispose() {} };
  // Optional hooks recognized by EditorService / main.js:
  //   onParams(params), onShow(), onHide(), whenInitialReady(),
  //   isDirty(), getText(), save(), flush(), reloadFromStore(), hasParseError(),
  //   reveal(locator), revealLine({ line, endLine, raw }),
  //   canFocusSearch(), focusSearch(), canToggleView(), toggleView(),
  //   canAddTransaction(), addTransaction()
}
```

`view` provides `uri`, `params`, `container`, `menubar`, `isActive()`, `setTitle()`, `setDirty()`, and `close()`.
Wizards open the file they created and then call `view.close()`, so the wizard
tab never lingers.

Templates can skip a controller for simple declarative actions:

* `data-open="wedger:import-file"` — open another tab
* `data-action="new-file" | "sign-in" | "sign-out" | "close"`
* `data-show="signed-in" | "signed-out"` — show only in that auth state

## Adding a new special file

1. Create `assets/special/about.html` (plus `about.js` if it needs logic).
2. Add an entry to `assets/special/manifest.json`:
   ```json
   {
     "viewType": "wedger.about",
     "id": "about",
     "renderer": "special",
     "title": "About",
     "selector": { "uri": "wedger:about" },
     "priority": 10,
     "template": "special/about.html"
   }
   ```
3. Open it from anywhere with `host.open("wedger:about")`.

No changes to the shell, tab bar, or sidebar are needed.

## The Host API (`assets/js/shell/host.js`)

Special files talk to the rest of the app exclusively through `host`:
`files`, `settings`, `auth`, `sync`, `reports`, `actions`, `dialogs`,
`notify`, `engine`, `open`, `close`, `reveal`, and `download`.

Serve the site over HTTP (`./start-server.sh`) rather than `file://` during
development because templates and ES modules are fetched.

## UI Copy Rules

1. If the label or placeholder already explains the control, add **no** hint.
2. When a hint is genuinely needed (non-obvious math, local-only storage, syntax), cap it at **≤ 8 words**, no full sentences, no parentheticals.
3. Multi-step instructions belong in `assets/help/` with a single deep link from the UI.
