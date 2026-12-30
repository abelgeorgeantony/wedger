# Help (`wedger:help`)

The Help page is **one special file** for the user (one tab, one scrolling
document, one search box), but its content is stored as many small Markdown
files arranged in a hierarchy. Editing help never means editing HTML or
JavaScript.

```text
assets/special/help.html        page shell (layout + scoped styles)
assets/special/help.js          controller: loads content, TOC, search, figures
assets/js/help/markdown.js      pure: front matter + Markdown subset -> HTML + search sections
assets/js/help/search.js        pure: in-memory inverted index, ranking, snippets
assets/js/help/figures.js       live UI illustrations (sandboxed iframes) + "Show me"
assets/help/help.json           the table of contents (the hierarchy)
assets/help/<section>/<topic>.md  one file per topic
```

## The hierarchy: `assets/help/help.json`

```json
{
  "version": 1,
  "title": "Wedger Help",
  "sections": [
    {
      "id": "getting-started",
      "title": "Getting started",
      "topics": ["getting-started/what-is-wedger", "getting-started/workspace-tour"],
      "sections": []
    }
  ]
}
```

* `sections` are ordered and may nest (`sections` inside a section).
* A topic id is its path under `assets/help/` without `.md`.
  `"files/creating-files"` -> `assets/help/files/creating-files.md`.
* Order in this file is the order in the page and in the table of contents.
* To add a topic: create the `.md` file and add its id to a section. To move a
  topic, move its id. To retire one, remove its id (and the file).

## A topic file

```markdown
title: Creating a file
summary: Start a new blank journal, timeclock, or timedot file anywhere in your workspace.
keywords: new file, journal, create, start
---

Intro paragraph(s). Shown under the title.

## A sub-heading

Text...
```

> [!IMPORTANT]
> Do **not** put a leading `---` line at the very top of a `.md` topic file.
> Jekyll converts any `.md` file starting with `---` into `.html`, which causes
> Help's `.md` fetch to 404 when served via Jekyll. Keep the `title:` line first
> and end the header with `---`.

Front matter keys (all optional except `title`):

| key        | used for                                                         |
|------------|------------------------------------------------------------------|
| `title`    | heading, table of contents, search (highest weight)              |
| `summary`  | one-line lead under the title, search results                    |
| `keywords` | comma separated synonyms users might type; searched, never shown |

Start sub-headings at `##` (the page title is `<h1>` and each topic title is
`<h2>`, so `##`/`###`/`####` render as `<h3>`/`<h4>`/`<h5>`). Every `##`/`###`
becomes a search result target and every heading gets a stable anchor from its
text.

### Supported Markdown

* Paragraphs, `##`/`###`/`####` headings, `---` rules
* `**bold**`, `*italic*`, `` `code` ``, backslash escapes (`\*`, `\[`, `` \` ``, `\\`), links
* `-`/`*` bullet lists and `1.` numbered lists (indent two spaces to nest)
* Fenced code blocks (```` ``` ````), GFM pipe tables
* Callouts: a blockquote whose first line is `[!TIP]`, `[!NOTE]`, `[!WARNING]`,
  `[!IMPORTANT]` or `[!CAUTION]`; a plain `>` blockquote is a NOTE.
* Raw HTML is **not** supported (it is shown as text).

### Links

| Link target                    | Behaviour                                   |
|--------------------------------|---------------------------------------------|
| `help:files/creating-files`    | jump to another help topic                  |
| `help:files/creating-files#from-a-template` | jump to a heading in a topic   |
| `wedger:settings`              | open that page of the app in a tab          |
| `https://...`                  | external, opens in a new browser tab        |

### Inline directives

| Directive               | Renders                                                       |
|-------------------------|---------------------------------------------------------------|
| `[[shortcut:newFile]]`  | the user's **current** key binding for a command (live, from `keyboard-shortcuts.js`); muted dashed `unassigned` note if unassigned |
| `[[kbd:Esc]]`           | a literal key cap                                             |
| `[[ui:Save]]`           | a UI label styled like a button name                          |

### Block directives

````markdown
```shortcuts
```
````

Renders the live table of every keyboard shortcut (labels, hints and the
user's current bindings) and indexes every command and active binding in Help
search. Never hand-write a shortcut table.

````markdown
```figure
{
  "source": "shell:#sidebar-left",
  "caption": "The sidebar",
  "callouts": [
    { "target": "#new-file-btn", "text": "Create a new file" },
    { "target": "#settings-btn", "text": "Settings" }
  ]
}
```
````

## Figures: live UI illustrations (no screenshots)

A figure renders a **real piece of Wedger's UI** inside a sandboxed, script-free
`<iframe>` that uses the app's own stylesheets, fonts, and the current theme,
scaled to fit. Numbered callouts are drawn over the targets and listed under the
figure. Because figures are rendered from the live DOM or from the real
templates, they update themselves whenever the UI changes; there are no
screenshots to maintain.

| `source`                         | What is rendered                                            |
|----------------------------------|-------------------------------------------------------------|
| `"app"`                          | the whole app (sidebar + tab strip + editor area), live     |
| `"shell:<css selector>"`         | one live element of the app shell (`#sidebar-left`, `#file-tab-bar`, `.sidebar__footer`). Falls back to the markup in `index.html` if it is not in the page |
| `"template:<path under assets>"` | a template file: `special/settings.html`, `special/activity-menu.html`, `dialogs/add-transaction.html`, `views/journal.html` |

Other optional keys:

| key        | meaning                                                                 |
|------------|-------------------------------------------------------------------------|
| `caption`  | text under the figure (searchable)                                      |
| `callouts` | `[{ "target": "<selector>", "fallback": "<optional selector>", "text": "..." }]`, numbered in order. Callouts on `app`/`shell:` figures get a **Show me** button that highlights the real control in the app |
| `width`    | natural width of the frame in CSS px (default: the live element's width, or 880/560 for templates) |
| `height`   | natural height in px (default: measured from content, up to `maxHeight` / 1450) |
| `maxHeight`| maximum measured height in px (default: 1450, max 4000)                 |
| `editor`   | `app` only: a template to show in the editor area instead of the empty state, e.g. `"template:special/welcome.html"` |
| `fixture`  | templates only: name of a built-in safe sample fixture in `assets/js/help/figures.js` (e.g. `"new-file"`, `"add-transaction"`, `"settings"`) to populate controller-driven slots with realistic UI |
| `show`     | selectors whose `hidden` attribute is removed (reveal panels, menus)    |
| `hide`     | selectors to hide                                                       |
| `fill`     | `{ "<selector>": "plain text" }`, sample text for simple slots          |
| `wrap`     | templates only: `"special"`, `"dialog"`, `"menu"`, `"view"` or `"none"`. Inferred from the path when omitted |

Templates are rendered **without** their controllers, so data slots are empty
unless populated with `fixture` or `fill`. Prefer `shell:`/`app` sources when
the live UI is what you want to show, and `template:` with a `fixture` for pages
or dialogs that may not be open.

> If a callout target stops existing or gets clipped (the UI changed), the
> figure still renders; the callout is listed as `(not found)` or `(clipped)` so
> the stale entry is easy to spot. `npm test` checks every figure's JSON,
> templates, selectors, and every `help:` link.
