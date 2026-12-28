# CodeMirror 6 Integration

Wedger uses a self-hosted **CodeMirror 6** bundle (`assets/js/codemirror/bundle.js`) built from `assets/js/codemirror/entry.js` with `esbuild`. It wraps plain `<textarea>` elements as hidden value bridges so views and dialogs can read/write `textarea.value` and `textarea.disabled` while getting CodeMirror's editing, undo/redo history, search & replace, line numbers, and syntax highlighting.

## 1. Where CodeMirror is used

| Surface | File | Mode & Language |
|---|---|---|
| Journal / `.hledger` / `.prices` / `.csv` / `.rules` Raw pane | `assets/js/shell/renderers/journal.js` | Editable; `language: "journal"` (with clickable `include` widgets) for `.journal`, `.hledger`, and `.prices`, `null` for `.csv`/`.rules` |
| `.timeclock` & `.timedot` Raw pane | `assets/js/shell/time-ui.js` | Editable; `language: "timeclock"` or `"timedot"` |
| Import file wizard (paste & rules) | `assets/special/import-file.js` | Editable; `language: null` |
| Add / Edit transaction dialog (Raw tab) | `assets/dialogs/add-transaction.js` | Editable; `language: "journal"` |
| Reports output (Raw view) | `assets/special/reports-output.js` | Read-only (`editable: false`), mounted lazily when expanded |

## 2. Source of truth & build

- Entry point: `assets/js/codemirror/entry.js`
- Built bundle (committed): `assets/js/codemirror/bundle.js`
- Syntax highlighters (bundled into `bundle.js`):
  - `assets/js/shell/journal-highlight.js` — `.journal` line tokenizer (dates, status marks, codes, accounts, amounts, directives, comments)
  - `assets/js/shell/time-highlight.js` — `.timeclock` and `.timedot` line tokenizer (shared with `timeclock.js` and `timedot.js`)

Application modules always import `assets/js/codemirror/bundle.js` (never `entry.js`), because browsers cannot resolve bare `@codemirror/*` specifiers.

Rebuild the bundle whenever `entry.js`, `journal-highlight.js`, `time-highlight.js`, `timeclock.js`, `timedot.js`, or `@codemirror/*` dependencies change:

```bash
npm run build:codemirror
```

Never edit `assets/js/codemirror/bundle.js` by hand, and never load CodeMirror from a CDN.

## 3. `createBoundEditor(textarea, options)` API

`entry.js` exports a single factory: `createBoundEditor(textarea, options)`.

### Options

| Option | Default | Purpose |
|---|---|---|
| `dispatchInput` | `false` | Dispatches a bubbling `input` event on `textarea` on user edits |
| `resetHistoryOnSet` | `false` | Replaces `EditorState` (clearing undo history) when `textarea.value = ...` is set programmatically |
| `lineWrapping` | `false` | Enables soft wrapping (off by default because hledger text is columnar) |
| `editable` | inferred | Overrides `textarea.readOnly` / `textarea.disabled` |
| `lineNumbers` | `true` | Enables line number gutter and active-line gutter highlight |
| `language` | `null` | `"journal"`, `"timeclock"`, `"timedot"`, or `null` |
| `resolveInclude` | `null` | Callback `(rawTarget) => { status: "exists"\|"creatable"\|"invalid", path?, reason? }` for journal `include` decorations |
| `onIncludeClick` | `null` | Callback `(rawTarget, lineNo) => void` for inline Open/Create/Missing buttons and Ctrl/Cmd+Click on journal `include` targets |
| `onSelection` | `undefined` | Callback `(update) => void` on cursor movement, document edits, and `resetHistory` state resets |

### Controller methods

- `value` (getter) — current document text
- `setValue(text, { resetHistory })` — programmatic update without triggering `dispatchInput`
- `setEditable(bool)` — toggles editability via compartments
- `setLineNumbers(bool)` — reconfigures the line-number gutter live (bound to `host.settings` `"lineNumbers"`)
- `setLanguage(kind)` — switches syntax highlighting live (e.g., on file rename across extensions)
- `refreshDecorations()` — dispatches a decoration refresh effect so journal `include` widgets reflect workspace file additions/deletions
- `getSelection()` / `getCursor()` / `setSelection(from, to, { scroll })` — selection & cursor helpers
- `refresh()` — calls `view.requestMeasure()` (call via `requestAnimationFrame` when unhiding a pane or switching tabs)
- `focus()` — focuses the CodeMirror view
- `destroy()` — disconnects observers, removes label click listeners, destroys `EditorView`, restores `textarea` properties and original `tabindex`

## 4. Theming & styling

`wedgerTheme` in `assets/js/codemirror/entry.js` reads Wedger's CSS custom properties from `assets/css/base.css` (`--surface`, `--surface-2`, `--border`, `--border-strong`, `--text`, `--text-muted`, `--text-faint`, `--hover`, `--selected`, `--ok`, `--warn`, `--warn-soft`, `--info`, `--danger`, `--font-ui`, `--font-raw`, `--radius-xs`, `--radius-sm`). Light mode, dark mode, and the `fontSize` setting apply automatically without maintaining a second palette.

## 5. Lifecycle rules & pitfalls

- **Seed `textarea.value` before mounting** (or call `setValue(text, { resetHistory: true })` on file load/external reload) so pressing Undo (`Ctrl+Z`) never reverts an opened file to empty text.
- **Refresh after showing hidden panes:** CodeMirror measures `0` height inside `hidden` or `display: none` containers. Call `requestAnimationFrame(() => editor.refresh())` inside `onShow()` and whenever switching from Rendered to Raw mode.
- **Always call `editor.destroy()`** in the view's or dialog's `dispose()` hook to avoid detached `MutationObserver`s and label listeners.
- **Rebuild the bundle after highlighter changes:** `bundle.js` inlines `journal-highlight.js`, `time-highlight.js`, `timeclock.js`, and `timedot.js`. Forgetting `npm run build:codemirror` leaves the browser running stale highlighting code.
