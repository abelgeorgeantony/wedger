# Wedger

**Plain text accounting and time tracking in your browser, powered by real [hledger](https://hledger.org) compiled to WebAssembly.**

Wedger is a local-first workspace for `.journal`, `.hledger`, `.prices`, `.timeclock`, `.timedot`, `.csv`, and `.rules` files. Every balance check, statement, and report is calculated locally inside your browser by `hledger` — no backend server, no account required, and your books stay plain text you own.

---

## Features

- **Real `hledger` in WebAssembly** — balance verification, multi-currency semantics, periodic rules (`~`), balance assertions, and full financial reports run locally via [hledger-lib-wasm](https://github.com/abelgeorgeantony/hledger-lib-wasm).
- **Plain-text formats in one workspace** — `.journal` / `.hledger`, `.timeclock`, and `.timedot` with structured **Rendered** registers and syntax-highlighted **CodeMirror 6 Raw** editors, alongside `.prices` (with journal syntax highlighting), `.csv`, and `.rules` files in Raw view.
- **Fast transaction entry** — inline math (`120 + 45`), live auto-balance hints, currency detection, status (`*` / `!`) and header notes/tags in Form mode, seamless Form ↔ Raw switching, batch keep-open mode, one-click row duplication, and draft recovery.
- **Rich reports & Activity calendar** — Balance, Register, Account register, Balance sheet (with or without equity), Income statement, Cash flow, Budget, Holdings, Lots, ROI, Charts, Stats, multi-period intervals (`weekly` / `monthly` / `quarterly` / `yearly`), depth control, CSV export, and a cross-file Activity calendar.
- **Bank CSV import & backups** — live CSV preview with column-based starter `.rules` generation, multi-file & `.zip` import, and one-click `.zip` backup and restore.
- **Optional zero-backend GitHub sync** — sync directly from your browser to a private GitHub repository using a fine-grained Personal Access Token, with atomic multi-file commits, smart auto-sync, conflict diff modal, and offline queuing.
- **Offline-capable PWA** — installable on desktop and mobile; works offline once cached.

---

## Privacy & Network Guarantees

Wedger has **no backend server**, **no telemetry**, and **no analytics**.

- **Local by default:** All files and settings stay in your browser's local storage.
- **Exact outbound network requests:**
  - `cdn.jsdelivr.net` — downloads the `hledger-lib-wasm` engine bundle (cached offline by the service worker).
  - `api.github.com` — **only** if you explicitly sign in to GitHub sync.

---

## Try It or Self-Host

Wedger is a static site (no build step required to serve it).

```bash
git clone https://github.com/abelgeorgeantony/wedger.git
cd wedger
python3 -m http.server 8000
# or: npx serve .
```

Then open `http://localhost:8000` (or `http://localhost:8000/?demo=1` to start immediately with a sample workspace).

### Local WASM engine development

If you have a sibling checkout of `hledger-lib-wasm`, `./start-server.sh` serves Jekyll on port `4000` and the local WASM files on port `5001`. On `localhost` / LAN HTTP, Wedger automatically uses `:5001` if running and falls back to the CDN otherwise. You can also force a source with `?wasm=local`, `?wasm=cdn`, or `?wasm=https://your-host/path/`.

---

## Development & Tests

```bash
npm install
npm test                # Node unit & DOM tests
npm run test:browser    # Playwright end-to-end browser tests
npm run build:codemirror  # Rebuild CodeMirror 6 bundle after editing assets/js/codemirror/entry.js
```

---

## Attribution & License

- Accounting engine powered by [hledger](https://hledger.org) via [hledger-lib-wasm](https://github.com/abelgeorgeantony/hledger-lib-wasm).
- Code editor powered by [CodeMirror 6](https://codemirror.net/).
- Licensed under the **ISC** license (see `package.json`).
