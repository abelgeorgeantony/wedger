/* help/figures.js — live UI illustrations for Help.
 *
 * Instead of static screenshots that go stale, each ```figure block renders a real piece of Wedger's UI inside a
 * script-free <iframe sandbox="allow-same-origin"> using the app's own stylesheets, fonts, and active theme. Numbered
 * callouts are measured from the live DOM inside the frame, and callouts on "app" / "shell:" figures offer a "Show me"
 * button that spotlights the real control in the workspace.
 */

import { h } from "../shell/core.js";
import { fileIconForName } from "../shell/file-icons.js";
import { escapeHtml } from "./markdown.js";

const STYLESHEETS = ["css/fonts.css", "css/base.css", "css/components.css", "css/time.css"];
const DEFAULT_MAX_HEIGHT = 1450;
const MIN_HEIGHT = 36;

const reducedMotion = () => !!globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

let shellHtmlPromise = null;
function fallbackShellDoc() {
  if (!shellHtmlPromise) {
    shellHtmlPromise = fetch(new URL("../../index.html", import.meta.url), { cache: "no-cache" })
      .then((r) => (r.ok ? r.text() : ""))
      .then((txt) => new DOMParser().parseFromString(txt, "text/html"))
      .catch(() => null);
  }
  return shellHtmlPromise;
}

function inferWrap(rel) {
  if (rel.endsWith("-menu.html")) return "menu";
  if (rel.startsWith("dialogs/")) return "dialog";
  if (rel.startsWith("views/")) return "view";
  if (rel.startsWith("special/")) return "special";
  return "none";
}

function wrapTemplate(rel, html, wrap = inferWrap(rel)) {
  const stem = rel.split("/").pop().replace(/\.html$/i, "");
  if (wrap === "special") {
    return `<div id="workbench" class="hf-workbench"><main id="editor-area" class="hf-area"><div class="view hf-view"><div class="sf sf-${stem}">${html}</div></div></main></div>`;
  }
  if (wrap === "view") {
    return `<div id="workbench" class="hf-workbench"><main id="editor-area" class="hf-area"><div class="view hf-view"><div class="jv">${html}</div></div></main></div>`;
  }
  if (wrap === "dialog") {
    return `<div class="hf-dialog-stage"><div class="dialog hf-dialog"><div class="dialog__surface">${html}</div></div></div>`;
  }
  if (wrap === "menu") {
    return `<div id="file-menu-bar" class="hf-menubar"><div class="view-menu">${html}</div></div>`;
  }
  return html;
}

async function cloneShell(selector) {
  let el = document.querySelector(selector);
  if (!el) {
    const doc = await fallbackShellDoc();
    el = doc?.querySelector(selector) ?? null;
  }
  if (!el) return null;
  const clone = el.cloneNode(true);
  clone.hidden = false;
  clone.classList?.remove("is-hidden");
  return clone;
}

async function buildMarkup(spec, assets) {
  if (spec.source === "app") {
    const sidebar = await cloneShell("#sidebar-left");
    const tabbar = await cloneShell("#file-tab-bar");
    const liveMenubar = document.querySelector("#file-menu-bar");
    const showMenubar = liveMenubar && !liveMenubar.hidden && liveMenubar.childElementCount > 0 && !spec.editor;
    const menubar = showMenubar ? await cloneShell("#file-menu-bar") : null;
    let editorHtml = "";
    if (spec.editor) {
      const rel = spec.editor.slice("template:".length);
      const raw = await assets.text(rel);
      const wrap = inferWrap(rel);
      const stem = rel.split("/").pop().replace(/\.html$/i, "");
      editorHtml = wrap === "view"
        ? `<div class="view hf-view"><div class="jv">${raw}</div></div>`
        : `<div class="view hf-view"><div class="sf sf-${stem}">${raw}</div></div>`;
    } else {
      const empty = await cloneShell("#editor-empty");
      if (empty) editorHtml = empty.outerHTML;
    }
    return {
      bodyClass: "hf-app",
      html: `<div class="hf-app-frame">${sidebar ? sidebar.outerHTML : ""}<div id="workbench">${tabbar ? tabbar.outerHTML : ""}${menubar ? menubar.outerHTML : ""}<main id="editor-area">${editorHtml}</main></div></div>`,
      naturalWidth: spec.width ?? 1020,
      naturalHeight: spec.height ?? 560,
    };
  }

  if (spec.source.startsWith("shell:")) {
    const sel = spec.source.slice("shell:".length).trim();
    const clone = await cloneShell(sel);
    const live = document.querySelector(sel);
    const rect = live?.getBoundingClientRect();
    let naturalWidth = spec.width ?? (rect?.width > 40 ? Math.round(rect.width) : 320);
    if (sel === "#sidebar-left" || sel === ".sidebar__footer") naturalWidth = spec.width ?? Math.max(260, Math.min(340, naturalWidth));
    if (sel === "#file-tab-bar") naturalWidth = spec.width ?? Math.max(640, naturalWidth);
    const bodyClass = sel === "#sidebar-left" ? "hf-sidebar-only" : "hf-shell-only";
    return {
      bodyClass,
      html: clone ? clone.outerHTML : `<p class="hf-missing">Element ${escapeHtml(sel)} is not present.</p>`,
      naturalWidth,
      naturalHeight: spec.height ?? null,
    };
  }

  if (spec.source.startsWith("template:")) {
    const rel = spec.source.slice("template:".length);
    const raw = await assets.text(rel);
    const wrap = spec.wrap ?? inferWrap(rel);
    return {
      bodyClass: `hf-tpl hf-tpl--${wrap}`,
      html: wrapTemplate(rel, raw, wrap),
      naturalWidth: spec.width ?? (wrap === "dialog" ? 560 : 880),
      naturalHeight: spec.height ?? null,
    };
  }

  return { bodyClass: "", html: "", naturalWidth: spec.width ?? 800, naturalHeight: spec.height ?? 300 };
}

function frameCss() {
  return `
    html, body { background: var(--bg); color: var(--text); height: auto !important; min-height: 0 !important; overflow: hidden !important; display: block !important; }
    body { margin: 0; padding: 0; pointer-events: none; user-select: none; }
    .hf-app-frame { display: flex; width: 100%; height: 100%; min-height: 520px; background: var(--bg); overflow: hidden; }
    .hf-app-frame #sidebar-left { flex: 0 0 230px; width: 230px; min-width: 230px; height: 100%; }
    .hf-app-frame #workbench { flex: 1 1 auto; min-width: 0; height: 100%; position: relative; }
    .hf-app-frame #editor-area { position: relative; flex: 1 1 auto; overflow: hidden; }
    .hf-sidebar-only #sidebar-left { position: static !important; width: 100% !important; min-width: 0 !important; height: auto !important; max-height: none !important; overflow: visible !important; }
    .hf-sidebar-only .sidebar__nav { flex: none !important; overflow: visible !important; }
    .hf-shell-only { padding: 4px; background: var(--bg); }
    .hf-workbench { height: auto !important; min-height: 0 !important; }
    .hf-area { position: relative !important; height: auto !important; overflow: visible !important; }
    .hf-view { position: static !important; inset: auto !important; overflow: visible !important; }
    .hf-view .sf { min-height: 0 !important; padding: 1.25rem 1.5rem 1.5rem; }
    .hf-dialog-stage { padding: 1.25rem; display: flex; justify-content: center; background: color-mix(in srgb, var(--bg) 70%, black 12%); }
    .hf-dialog { position: static !important; display: block !important; margin: 0 !important; width: 100%; max-width: 34rem; background: var(--surface); color: var(--text); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow); }
    .hf-menubar { position: static !important; overflow: visible !important; min-height: 2.6rem; }
    .hf-menubar .menubar__panel:not([hidden]) { position: static !important; max-height: none !important; overflow: visible !important; margin: .35rem .5rem .5rem; box-shadow: none; }
    .hf-missing { padding: 1rem; color: var(--text-muted); font-size: .9rem; }
  `;
}

/* ---------------------------------------------------------------- fixtures */
/* Safe DOM helpers inside an iframe document so template previews show realistic populated UI instead of empty slots. */
function makeEl(doc, tag, attrs = {}, ...children) {
  const el = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs ?? {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  el.append(...children.flat().filter((c) => c != null && c !== false));
  return el;
}

const FIXTURES = {
  "new-file"(doc) {
    const mkFileIcon = (filename) => {
      const { ext, url, known } = fileIconForName(filename);
      const cls = known ? `file-icon file-icon--${ext.slice(1)}` : "icon icon--file file-icon-fallback";
      return makeEl(doc, "span", { class: cls, "aria-hidden": "true", ...(known && url ? { style: `--file-icon: url("${url}")` } : {}) });
    };
    for (const btn of doc.querySelectorAll('[data-slot="type"] [data-ext]')) {
      btn.querySelector('[data-slot="type-icon"]')?.replaceChildren(mkFileIcon(`x${btn.dataset.ext}`));
    }
    const folder = doc.querySelector("#nf-folder");
    if (folder) {
      folder.replaceChildren(
        makeEl(doc, "option", { value: "" }, "Workspace root"),
        makeEl(doc, "option", { value: "2026", selected: true }, "2026/"),
        makeEl(doc, "option", { value: "prices" }, "prices/"),
      );
      folder.value = "2026";
    }
    doc.querySelector('[data-slot="name-icon"]')?.replaceChildren(mkFileIcon("2026/q1/mar.journal"));
    const namePrefix = doc.querySelector('[data-slot="name-prefix"]');
    if (namePrefix) {
      namePrefix.textContent = "2026/";
      namePrefix.hidden = false;
    }
    const name = doc.querySelector("#nf-name");
    if (name) name.value = "q1/mar";
    doc.querySelector('[data-slot="preview-icon"]')?.replaceChildren(mkFileIcon("2026/q1/mar.journal"));
    const chipEl = doc.querySelector('[data-slot="preview-chip"]');
    if (chipEl) chipEl.classList.remove("is-placeholder");
    const pathEl = doc.querySelector('[data-slot="preview-path"]');
    if (pathEl) pathEl.textContent = "2026/q1/mar.journal";
    const noteEl = doc.querySelector('[data-slot="preview-note"]');
    if (noteEl) {
      noteEl.textContent = "Creates folder 2026/q1/";
      noteEl.hidden = false;
    }
  },

  "import-file"(doc) {
    const rulesStep = doc.querySelector('[data-slot="rules-step"]');
    if (rulesStep) rulesStep.hidden = false;
    const destNum = doc.querySelector('[data-slot="dest-num"]');
    if (destNum) destNum.textContent = "3";
    const cols = doc.querySelector('[data-slot="columns"]');
    if (cols) {
      cols.replaceChildren(...["Date", "Description", "Amount"].map((c) => makeEl(doc, "span", { class: "chip chip--mono" }, c)));
    }
    const savedRules = doc.querySelector('[name="savedRules"]');
    if (savedRules) savedRules.replaceChildren(makeEl(doc, "option", { value: "" }, "Use a saved rules file…"));
    const rulesTa = doc.querySelector("#imp-rules");
    if (rulesTa) { rulesTa.rows = 4; rulesTa.style.minHeight = "5.5rem"; rulesTa.value = "skip 1\nfields date, description, amount\ndate-format %Y-%m-%d\naccount1 assets:bank"; }
    const rulesName = doc.querySelector('[data-slot="rules-name"]');
    if (rulesName) rulesName.textContent = "statement.csv.rules";
    const pill = doc.querySelector('[data-slot="pill"]');
    if (pill) { pill.textContent = "2 transactions"; pill.className = "chip"; pill.dataset.tone = "ok"; }
    const preview = doc.querySelector('[data-slot="preview"]');
    if (preview) {
      preview.replaceChildren(
        makeEl(doc, "div", { class: "imp-preview__label" }, "Your CSV · 2 rows"),
        makeEl(doc, "div", { class: "imp-table-wrap" },
          makeEl(doc, "table", { class: "imp-table" },
            makeEl(doc, "thead", {}, makeEl(doc, "tr", {}, makeEl(doc, "th", {}, "Date"), makeEl(doc, "th", {}, "Description"), makeEl(doc, "th", {}, "Amount"))),
            makeEl(doc, "tbody", {},
              makeEl(doc, "tr", {}, makeEl(doc, "td", {}, "2026-04-12"), makeEl(doc, "td", {}, "Grocery Market"), makeEl(doc, "td", {}, "-42.50")),
              makeEl(doc, "tr", {}, makeEl(doc, "td", {}, "2026-04-14"), makeEl(doc, "td", {}, "Coffee Shop"), makeEl(doc, "td", {}, "-5.25"))))),
        makeEl(doc, "div", { class: "imp-preview__label" }, "Becomes"),
        makeEl(doc, "pre", { class: "imp-code" }, "2026-04-12 Grocery Market\n    assets:bank        -42.50\n    expenses:unknown    42.50"));
    }
    const summary = doc.querySelector('[data-slot="summary"]');
    if (summary) summary.textContent = "2 transactions will be imported.";
    const submit = doc.querySelector('[data-slot="submit"]');
    if (submit) submit.disabled = false;
  },

  "add-transaction"(doc) {
    const date = doc.querySelector("#atx-date");
    if (date) date.value = "2026-04-12";
    const desc = doc.querySelector("#atx-desc");
    if (desc) desc.value = "Grocery Market";
    const postings = doc.querySelector('[data-slot="postings"]');
    if (postings) {
      const mkGrip = () => {
        const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("viewBox", "0 0 10 16");
        svg.setAttribute("aria-hidden", "true");
        svg.setAttribute("fill", "currentColor");
        for (const cx of [3, 7]) for (const cy of [3, 8, 13]) {
          const c = doc.createElementNS("http://www.w3.org/2000/svg", "circle");
          c.setAttribute("cx", String(cx)); c.setAttribute("cy", String(cy)); c.setAttribute("r", "1.25");
          svg.append(c);
        }
        return makeEl(doc, "button", { class: "atx__drag", type: "button", "aria-label": "Drag to reorder posting" }, svg);
      };
      const mkClose = () => {
        const svg = doc.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("viewBox", "0 0 12 12");
        svg.setAttribute("aria-hidden", "true");
        svg.setAttribute("fill", "none");
        svg.setAttribute("stroke", "currentColor");
        svg.setAttribute("stroke-width", "1.6");
        svg.setAttribute("stroke-linecap", "round");
        for (const [x1, y1, x2, y2] of [[3, 3, 9, 9], [9, 3, 3, 9]]) {
          const line = doc.createElementNS("http://www.w3.org/2000/svg", "line");
          line.setAttribute("x1", String(x1)); line.setAttribute("y1", String(y1));
          line.setAttribute("x2", String(x2)); line.setAttribute("y2", String(y2));
          svg.append(line);
        }
        return makeEl(doc, "button", { class: "btn btn--ghost atx__remove", type: "button", "aria-label": "Remove posting" }, svg);
      };
      const mkRow = (acct, amt, cur, ph = "0.00") => makeEl(doc, "div", { class: "atx__posting" },
        mkGrip(),
        makeEl(doc, "input", { class: "input", type: "text", value: acct, placeholder: "expenses:food" }),
        makeEl(doc, "div", { class: "atx__amount" },
          makeEl(doc, "input", { class: `atx__amt-input${ph !== "0.00" ? " is-autobalance" : ""}`, type: "text", value: amt, placeholder: ph }),
          makeEl(doc, "select", { class: "atx__cur" }, makeEl(doc, "option", { value: cur }, cur))),
        mkClose());
      postings.replaceChildren(
        mkRow("expenses:food:groceries", "42.50", "$"),
        mkRow("assets:checking", "", "$", "-42.50"));
    }
    const count = doc.querySelector('[data-slot="count"]');
    if (count) count.textContent = "2 postings";
    const hint = doc.querySelector('[data-slot="hint"]');
    if (hint) hint.textContent = "Blank posting will balance to -$42.50.";
  },

  "timeclock"(doc) {
    const meta = doc.querySelector('[data-slot="list-meta"]');
    if (meta) meta.textContent = "2 sessions";
    const list = doc.querySelector('[data-slot="list"]');
    if (list) {
      list.classList.add("tv-register--grouped");
      const mkSession = ({ account, desc, range, dur, sub, running }) =>
        makeEl(doc, "article", { class: `tv-row tv-row--clock${running ? " is-running" : ""}` },
          makeEl(doc, "div", { class: "tv-row__main" },
            makeEl(doc, "div", { class: "tv-row__head" },
              makeEl(doc, "span", { class: "tv-row__acct" }, account),
              running ? makeEl(doc, "span", { class: "tv-status tv-status--running" }, "Running") : null),
            desc ? makeEl(doc, "div", { class: "tv-row__desc" }, desc) : null),
          makeEl(doc, "div", { class: "tv-row__when" }, makeEl(doc, "span", { class: "tv-row__range" }, range)),
          makeEl(doc, "div", { class: "tv-row__amount" },
            makeEl(doc, "span", { class: "tv-dur" }, dur),
            makeEl(doc, "span", { class: "tv-row__sub" }, sub),
            running ? makeEl(doc, "button", { class: "btn btn--small tv-row__clockout", type: "button" }, "Clock out") : null));
      list.replaceChildren(
        makeEl(doc, "section", { class: "tv-day" },
          makeEl(doc, "div", { class: "group-head" },
            makeEl(doc, "h3", { class: "group-head__title tv-day__date" }, "Sun, 12 Apr 2026"),
            makeEl(doc, "span", { class: "group-head__meta" }, "2 sessions")),
          mkSession({ account: "work:review", desc: "Pull request review", range: "13:00 – now", dur: "45m", sub: "so far (estimate)", running: true }),
          mkSession({ account: "client:acme", desc: "API integration", range: "09:00 – 11:30", dur: "2h 30m", sub: "2.50 h", running: false })));
    }
    const status = doc.querySelector('[data-slot="status"]');
    if (status) status.hidden = false;
    const lines = doc.querySelector('[data-slot="status-lines"]');
    if (lines) lines.textContent = "4 lines";
    const saved = doc.querySelector('[data-slot="status-saved"]');
    if (saved) saved.textContent = "Saved";
  },

  "timedot"(doc) {
    const meta = doc.querySelector('[data-slot="list-meta"]');
    if (meta) meta.textContent = "2 entries";
    const list = doc.querySelector('[data-slot="list"]');
    if (list) {
      list.classList.add("tv-register--grouped");
      const mkEntry = ({ account, raw, dur, hrs, types = [] }) =>
        makeEl(doc, "article", { class: "tv-row tv-row--dot" },
          makeEl(doc, "div", { class: "tv-row__main" },
            makeEl(doc, "div", { class: "tv-row__head" }, makeEl(doc, "span", { class: "tv-row__acct" }, account)),
            types.length ? makeEl(doc, "div", { class: "tv-types" }, ...types.map(([t, d]) => makeEl(doc, "span", { class: "tv-type" }, makeEl(doc, "b", {}, t), d))) : null),
          makeEl(doc, "div", { class: "tv-row__note" }, makeEl(doc, "span", { class: "tv-notation" }, raw)),
          makeEl(doc, "div", { class: "tv-row__amount" },
            makeEl(doc, "span", { class: "tv-dur" }, dur),
            makeEl(doc, "span", { class: "tv-row__sub" }, hrs)));
      list.replaceChildren(
        makeEl(doc, "section", { class: "tv-day" },
          makeEl(doc, "div", { class: "group-head" },
            makeEl(doc, "h3", { class: "group-head__title tv-day__date" }, "Sun, 12 Apr 2026"),
            makeEl(doc, "span", { class: "tv-day__spacer" }),
            makeEl(doc, "span", { class: "tv-day__total" }, "3h 30m")),
          mkEntry({ account: "client:acme", raw: ".... .... ..", dur: "2h 30m", hrs: "2.50 h" }),
          mkEntry({ account: "work:dev", raw: "ccer", dur: "1h 00m", hrs: "1.00 h", types: [["c", "30m"], ["e", "15m"], ["r", "15m"]] })));
    }
    const status = doc.querySelector('[data-slot="status"]');
    if (status) status.hidden = false;
    const lines = doc.querySelector('[data-slot="status-lines"]');
    if (lines) lines.textContent = "6 lines";
    const saved = doc.querySelector('[data-slot="status-saved"]');
    if (saved) saved.textContent = "Saved";
  },

  "activity-menu"(doc) {
    const filters = doc.querySelector('[data-form="filters"]');
    if (filters) filters.hidden = false;
    const box = doc.querySelector('[data-slot="file-choices"]');
    if (box) {
      box.replaceChildren(...["finance.journal", "work.timeclock", "work.timedot"].map((name) =>
        makeEl(doc, "label", { class: "menubar__check" },
          makeEl(doc, "input", { type: "checkbox", checked: true }),
          ` ${name}`)));
    }
  },

  "cloud-sync"(doc) {
    const signedOut = doc.querySelector('[data-show="signed-out"]');
    if (signedOut) signedOut.hidden = true;
    const signedIn = doc.querySelector('[data-show="signed-in"]');
    if (signedIn) signedIn.hidden = false;
    const set = (sel, text) => { const el = doc.querySelector(sel); if (el) el.textContent = text; };
    const unhide = (sel) => { const el = doc.querySelector(sel); if (el) el.hidden = false; };
    unhide('[data-slot="gh-repo-bar"]');
    unhide('[data-slot="gh-commit-link"]');
    unhide('[data-slot="gh-commit-box"]');

    set('[data-slot="avatar"]', "A");
    set('[data-slot="name"]', "Alex");
    set('[data-slot="email"]', "@alex");
    set('[data-slot="gh-repo-link"]', "alex/wedger-books");
    set('[data-slot="gh-branch-pill"]', "main");
    set('[data-slot="gh-commit-link"]', "Latest commit ↗");
    set('[data-slot="sync-main"]', "1 uncommitted file");
    set('[data-slot="sync-sub"]', "Auto-sync in about 14 min (when not typing), or push now below.");
    set('[data-slot="sync-btn-label"]', "Check GitHub");
    set('[data-slot="gh-commit-btn"]', "Commit & push (1)");
    set('[data-slot="gh-options-summary"]', "Automatic · every 15 min");
    const stagedList = doc.querySelector('[data-slot="gh-staged-list"]');
    if (stagedList) {
      stagedList.replaceChildren(
        makeEl(doc, "li", { class: "chip chip--mono" },
          makeEl(doc, "span", { class: "gs-staged__tag gs-staged__tag--edit" }, "~"),
          "finance.journal"));
    }
    const smartBtn = doc.querySelector('[data-gh-mode="smart"]');
    if (smartBtn) smartBtn.setAttribute("aria-pressed", "true");
    const warnSwitch = doc.querySelector('[data-act="gh-warn-close"]');
    if (warnSwitch) warnSwitch.checked = true;
    const filesBox = doc.querySelector('[data-slot="files"]');
    if (filesBox) {
      const mkRow = (name, edited, status, tone) => makeEl(doc, "tr", {},
        makeEl(doc, "td", { class: "gs-files__name" }, name),
        makeEl(doc, "td", {}, edited),
        makeEl(doc, "td", {}, makeEl(doc, "span", { class: "chip", ...(tone ? { "data-tone": tone } : {}) }, status)));
      filesBox.replaceChildren(
        makeEl(doc, "table", { class: "gs-files" },
          makeEl(doc, "thead", {}, makeEl(doc, "tr", {}, makeEl(doc, "th", {}, "File"), makeEl(doc, "th", {}, "Edited"), makeEl(doc, "th", {}, "Status"))),
          makeEl(doc, "tbody", {},
            mkRow("finance.journal", "just now", "Uncommitted", ""),
            mkRow("work.timeclock", "Synced from GitHub", "Synced", "ok"))));
    }
  },

  "settings"(doc) {
    const press = (setting, val) => {
      doc.querySelectorAll(`[data-setting="${setting}"] [data-value]`).forEach((b) => {
        b.setAttribute("aria-pressed", String(b.dataset.value === val));
      });
    };
    press("theme", "system");
    press("defaultView", "rendered");
    press("weekStart", "monday");
    for (const s of ["lineNumbers", "autoSave", "restoreTabs"]) {
      const el = doc.querySelector(`[data-setting="${s}"]`);
      if (el) el.checked = true;
    }
    const deskTag = doc.querySelector('[data-device-tag="desktop"]');
    if (deskTag) deskTag.hidden = false;
    const slider = doc.querySelector('[data-setting="fontSize"]');
    if (slider) { slider.min = "11"; slider.max = "20"; slider.value = "14"; }
    const fval = doc.querySelector('[data-slot="font-value"]');
    if (fval) fval.textContent = "14 px";
    const backupDesc = doc.querySelector('[data-slot="backup-desc"]');
    if (backupDesc) backupDesc.textContent = "4 files, 4.5 KB on this device. Download them all as one .zip.";
    const cfgStatus = doc.querySelector('[data-slot="config-status"]');
    if (cfgStatus) cfgStatus.replaceChildren("Stored locally in ", makeEl(doc, "code", {}, "wedger.config"));
    // Hide the long Keyboard shortcuts list in the Settings overview figure so General, Display & editor, and Backup all fit cleanly.
    const kbBlock = doc.querySelector("#st-shortcuts");
    if (kbBlock) kbBlock.hidden = true;
  },
};

function applySpecMutations(doc, spec) {
  if (spec.fixture && FIXTURES[spec.fixture]) {
    FIXTURES[spec.fixture](doc);
  }
  for (const sel of spec.show ?? []) {
    doc.querySelectorAll(sel).forEach((el) => { el.hidden = false; el.style.removeProperty("display"); });
  }
  for (const sel of spec.hide ?? []) {
    doc.querySelectorAll(sel).forEach((el) => { el.hidden = true; });
  }
  for (const [sel, val] of Object.entries(spec.fill ?? {})) {
    doc.querySelectorAll(sel).forEach((el) => {
      if ("value" in el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT")) el.value = String(val);
      else el.textContent = String(val);
    });
  }
  // Never leave modal <dialog> elements stuck closed or blocking
  doc.querySelectorAll("dialog").forEach((d) => d.setAttribute("open", ""));
}

function syncThemeToFrame(frameDoc) {
  if (!frameDoc?.documentElement) return false;
  const src = document.documentElement;
  frameDoc.documentElement.classList.toggle("dark-mode", src.classList.contains("dark-mode"));
  const fs = src.style.getPropertyValue("--base-font-size");
  const prevFs = frameDoc.documentElement.style.getPropertyValue("--base-font-size");
  if (fs) frameDoc.documentElement.style.setProperty("--base-font-size", fs);
  else frameDoc.documentElement.style.removeProperty("--base-font-size");
  return fs !== prevFs;
}

function isRectVisible(r) {
  return !!r && r.width > 0 && r.height > 0;
}

function resolveCalloutTarget(doc, callout) {
  for (const sel of [callout.target, callout.fallback].filter(Boolean)) {
    let el = null;
    try { el = doc.querySelector(sel); } catch { el = null; }
    if (el && isRectVisible(el.getBoundingClientRect())) return el;
  }
  return null;
}

/** Syncs the sidebar visibility cleanly (matching sidebar.js's setHidden). */
function setSidebarHidden(hidden) {
  document.body.classList.toggle("sidebar-hidden", hidden);
  const showBtn = document.getElementById("show-sidebar-btn");
  if (showBtn) showBtn.hidden = !hidden;
}

/** Highlights a real element in the main app window when the user clicks "Show me". */
export function spotlightTarget(selector, fallback = null) {
  const pick = () => {
    for (const sel of [selector, fallback].filter(Boolean)) {
      let el = null;
      try { el = document.querySelector(sel); } catch { el = null; }
      if (el) return el;
    }
    return null;
  };
  let el = pick();
  if (!el) return false;

  const isMobile = !!globalThis.matchMedia?.("(max-width: 720px)").matches;
  const wasHiddenSidebar = document.body.classList.contains("sidebar-hidden");
  let autoRehideSidebar = false;

  // Reveal the sidebar cleanly if the target lives inside it while hidden.
  if (el.closest("#sidebar-left") && wasHiddenSidebar) {
    setSidebarHidden(false);
    autoRehideSidebar = isMobile;
  }
  // If targeting the collapsed file list, expand it so the spotlight is visible.
  if (el.id === "files-list" && el.hidden) {
    el.hidden = false;
    document.getElementById("files-dropdown-btn")?.setAttribute("aria-expanded", "true");
  }

  // If primary target is still hidden (e.g. #cloud-sync-btn while signed in), try the fallback selector.
  if (!isRectVisible(el.getBoundingClientRect()) && fallback) {
    let fb = null;
    try { fb = document.querySelector(fallback); } catch { fb = null; }
    if (fb && isRectVisible(fb.getBoundingClientRect())) el = fb;
  }
  if (!isRectVisible(el.getBoundingClientRect())) {
    if (autoRehideSidebar) setSidebarHidden(true);
    return false;
  }

  // Clear any prior spotlight so only one target is highlighted at a time.
  document.querySelectorAll(".help-spotlight").forEach((prev) => {
    clearTimeout(prev._helpSpotTimer);
    prev.classList.remove("help-spotlight");
  });

  el.scrollIntoView({ block: "nearest", inline: "nearest", behavior: reducedMotion() ? "auto" : "smooth" });
  el.classList.remove("help-spotlight");
  void el.offsetWidth;
  el.classList.add("help-spotlight");
  clearTimeout(el._helpSpotTimer);
  el._helpSpotTimer = setTimeout(() => {
    el.classList.remove("help-spotlight");
    if (autoRehideSidebar) setSidebarHidden(true);
  }, 2400);
  return true;
}

function measureContentHeight(fdoc, maxH) {
  let maxBottom = 0;
  for (const child of fdoc.body.children) {
    const r = child.getBoundingClientRect();
    if (r.bottom > maxBottom) maxBottom = r.bottom;
  }
  const raw = Math.max(fdoc.body.scrollHeight || 0, fdoc.documentElement.scrollHeight || 0, maxBottom);
  return Math.min(maxH, Math.max(MIN_HEIGHT, Math.ceil(raw || 240)));
}

/**
 * Mounts one figure into `container` (a <figure class="help-fig">).
 * Returns a dispose function (plus a `refresh()` method on it for live shell figures).
 */
export async function mountFigure(container, spec, { assets, onShowMeError, isCancelled } = {}) {
  const alive = () => container.isConnected && !isCancelled?.();
  if (!alive()) return () => {};
  container.replaceChildren();
  const stage = h("div", { class: "help-fig__stage" },
    h("div", { class: "help-fig__loading" }, "Rendering preview…"));
  const viewport = h("div", { class: "help-fig__viewport" });
  const overlay = h("div", { class: "help-fig__overlay" });
  const frame = h("iframe", {
    class: "help-fig__frame",
    sandbox: "allow-same-origin",
    tabindex: "-1",
    "aria-hidden": "true",
    title: spec.caption || "Wedger UI preview",
  });
  viewport.append(frame, overlay);
  stage.append(viewport);
  container.append(stage);

  const built = await buildMarkup(spec, assets);
  if (!alive()) return () => {};

  const links = STYLESHEETS.map((s) => `<link rel="stylesheet" href="${escapeHtml(assets.url(s).href)}">`).join("");
  const dark = document.documentElement.classList.contains("dark-mode") ? ' class="dark-mode"' : "";
  const fs = document.documentElement.style.getPropertyValue("--base-font-size");
  const fsStyle = fs ? ` style="--base-font-size:${escapeHtml(fs)}"` : "";

  const srcdoc = `<!DOCTYPE html><html lang="en"${dark}${fsStyle}><head><meta charset="utf-8">${links}<style>${frameCss()}</style></head><body class="${escapeHtml(built.bodyClass)}">${built.html}</body></html>`;

  await new Promise((resolve) => {
    frame.addEventListener("load", resolve, { once: true });
    frame.srcdoc = srcdoc;
  });
  if (!alive()) return () => {};
  stage.querySelector(".help-fig__loading")?.remove();

  const fdoc = frame.contentDocument;
  if (!fdoc?.body) return () => {};
  applySpecMutations(fdoc, spec);
  syncThemeToFrame(fdoc);

  const maxH = spec.maxHeight ?? DEFAULT_MAX_HEIGHT;
  let naturalH = built.naturalHeight ?? 240;
  let measured = !!built.naturalHeight;

  const measureHeight = async () => {
    if (!container.isConnected) return;
    frame.style.width = `${built.naturalWidth}px`;
    if (built.naturalHeight) {
      naturalH = built.naturalHeight;
      frame.style.height = `${naturalH}px`;
      measured = true;
      return;
    }
    // If hidden (e.g. inside hidden #help-doc during search or a background tab), defer until visible.
    if (stage.clientWidth === 0) {
      measured = false;
      return;
    }
    // Collapse height to 1px first so documentElement.scrollHeight never echoes a stale fallback height.
    frame.style.height = "1px";
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    if (!container.isConnected || stage.clientWidth === 0) {
      measured = false;
      return;
    }
    naturalH = measureContentHeight(fdoc, maxH);
    frame.style.height = `${naturalH}px`;
    measured = true;
  };

  // Wait briefly for web fonts (e.g. Pirata One / Work Sans / Archivo) without ever blocking offline renders.
  if (fdoc.fonts?.ready) {
    await Promise.race([fdoc.fonts.ready, new Promise((r) => setTimeout(r, 250))]);
    if (!alive()) return () => {};
  }
  await measureHeight();
  if (!alive()) return () => {};

  const callouts = spec.callouts ?? [];
  const isLiveShell = spec.source === "app" || spec.source.startsWith("shell:");
  let legendEl = null;

  const layout = () => {
    if (!container.isConnected) return;
    const avail = Math.max(220, stage.clientWidth || built.naturalWidth);
    const scale = Math.min(1, avail / built.naturalWidth);
    const viewW = Math.round(built.naturalWidth * scale);
    const viewH = Math.round(naturalH * scale);
    viewport.style.width = `${viewW}px`;
    viewport.style.height = `${viewH}px`;
    frame.style.transform = `scale(${scale})`;
    frame.style.transformOrigin = "top left";

    const rootPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 14;
    const pinPx = Math.ceil(rootPx * 1.35) + 4;
    const placed = [];

    overlay.replaceChildren();
    const statuses = [];

    callouts.forEach((c, idx) => {
      const target = resolveCalloutTarget(fdoc, c);
      if (!target) { statuses.push("missing"); return; }
      const r = target.getBoundingClientRect();
      if (r.top > naturalH + 2 || r.bottom > naturalH + 8) { statuses.push("clipped"); return; }
      statuses.push("ok");

      // Prefer near top-left edge, nudged slightly inward, avoiding collisions with earlier pins.
      const maxLeft = Math.max(4, viewW - pinPx);
      const maxTop = Math.max(4, viewH - pinPx);
      let left = Math.max(4, Math.min(maxLeft, (r.left + Math.min(r.width * 0.12, 14)) * scale));
      let top = Math.max(4, Math.min(maxTop, (r.top + Math.min(r.height * 0.12, 10)) * scale));
      const collides = (x, y) => placed.some((p) => Math.hypot(p.left - x, p.top - y) < pinPx - 2);
      if (collides(left, top)) {
        const offsets = [
          [pinPx, 0], [0, pinPx], [-pinPx, 0], [0, -pinPx],
          [pinPx * 2, 0], [pinPx, pinPx], [-pinPx, pinPx], [0, pinPx * 2],
        ];
        for (const [dx, dy] of offsets) {
          const cx = Math.max(4, Math.min(maxLeft, left + dx));
          const cy = Math.max(4, Math.min(maxTop, top + dy));
          if (!collides(cx, cy)) { left = cx; top = cy; break; }
        }
      }
      placed.push({ left, top });

      overlay.append(h("span", {
        class: "help-fig__pin",
        title: c.text,
        "aria-hidden": "true",
        style: `left:${left}px;top:${top}px`,
      }, String(idx + 1)));
    });

    if (legendEl) {
      [...legendEl.children].forEach((li, i) => {
        const st = statuses[i] ?? "missing";
        li.classList.toggle("is-missing", st !== "ok");
        const stale = li.querySelector(".help-fig__stale");
        if (stale) {
          stale.hidden = st === "ok";
          stale.textContent = st === "clipped" ? "(clipped)" : "(not found)";
        }
      });
    }
  };

  if (callouts.length) {
    legendEl = h("ol", { class: "help-fig__legend" },
      ...callouts.map((c, idx) => h("li", { class: "help-fig__legend-item" },
        h("span", { class: "help-fig__num", "aria-hidden": "true" }, String(idx + 1)),
        h("span", { class: "help-fig__text" }, c.text),
        h("span", { class: "help-fig__stale", hidden: true }, "(not found)"),
        isLiveShell ? h("button", {
          type: "button",
          class: "btn btn--small btn--ghost help-fig__showme",
          onclick: () => { if (!spotlightTarget(c.target, c.fallback)) onShowMeError?.(c.target); },
        }, "Show me") : null)));
    container.append(legendEl);
  }

  if (spec.caption) {
    container.append(h("figcaption", { class: "help-fig__caption" }, spec.caption));
  }

  const onResize = () => {
    if (!alive() || stage.clientWidth === 0) return;
    if (!measured) { measureHeight().then(() => { if (alive()) layout(); }); return; }
    layout();
  };

  if (measured && stage.clientWidth > 0) layout();
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(onResize) : null;
  ro?.observe(stage);

  const mo = new MutationObserver(() => {
    if (!alive()) return;
    const fontChanged = syncThemeToFrame(fdoc);
    if (fontChanged) {
      measured = !!built.naturalHeight;
      measureHeight().then(() => { if (alive()) layout(); });
    }
  });
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] });

  return () => { ro?.disconnect(); mo.disconnect(); };
}
