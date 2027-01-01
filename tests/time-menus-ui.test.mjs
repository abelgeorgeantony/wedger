// The three file-format menus: one shape, Search's shortcut only in its tooltip, hledger Reports in the time menus.
// Static checks read the markup. The DOM checks need jsdom, which is not a dependency of this project, so they are
// skipped (with the reason shown) when it is not installed.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

globalThis.window = globalThis;
globalThis.location = { protocol: "file:", hostname: "localhost" };
const html = (rel) => readFileSync(new URL(`../assets/${rel}`, import.meta.url), "utf8");
const MENUS = { journal: "views/journal-menu.html", timeclock: "special/timeclock-menu.html", timedot: "special/timedot-menu.html" };
const ALL_SEARCH_MENUS = { ...MENUS, config: "views/config-menu.html", activity: "special/activity-menu.html", reportsOutput: "special/reports-output-menu.html" };
const FIRST = { journal: "Transactions", timeclock: "Sessions", timedot: "Entries" };

const menuLabels = (src) => [...src.matchAll(/<button class="menubar__btn"[^>]*>\s*([A-Za-z]+)/g)].map((m) => m[1]);
const searchButton = (src) => /<button[^>]*data-shortcut-title="focusSearch"[^>]*>[\s\S]*?<\/button>/.exec(src)?.[0] ?? "";
const panelOf = (src, name) => new RegExp(`data-menu="${name}"[\\s\\S]*?(?=\\n  <div class="menubar__item"|\\n</nav>)`).exec(src)?.[0] ?? "";

for (const [name, rel] of Object.entries(ALL_SEARCH_MENUS)) {
  test(`${name}: Search says just "Search"; the shortcut lives in the tooltip mechanism`, () => {
    const src = html(rel);
    const btn = searchButton(src);
    assert.ok(btn, "the Search trigger uses data-shortcut-title");
    assert.match(btn, />Search<\/button>/, "its visible text is only Search");
    assert.doesNotMatch(btn, /class="kbd"|data-shortcut="focusSearch"/, "no visible shortcut element inside the button");
    assert.match(btn, /title="Search"/, "the tooltip's base text");
    assert.doesNotMatch(src, /Ctrl\s*\+\s*K|⌘\s*K|Control\+K/i, "the shortcut is never hardcoded");
    assert.doesNotMatch(src, /data-shortcut="focusSearch"/);
  });
}

for (const [format, rel] of Object.entries(MENUS)) {
  test(`${format}: the first menu keeps its format-specific name; Filters, Sort and Reports follow`, () => {
    const labels = menuLabels(html(rel));
    assert.equal(labels[0], FIRST[format]);
    for (const l of ["Search", "Filters", "Sort", "Reports"]) assert.ok(labels.includes(l), `${format} has ${l}`);
  });

  test(`${format}: Sort applies immediately (no Apply / Cancel)`, () => {
    const sort = panelOf(html(rel), "sort");
    assert.ok(sort.length > 50, "found the Sort panel");
    assert.doesNotMatch(sort, />\s*(Apply|Cancel|OK)\s*</i);
    assert.match(sort, /type="radio"/);
  });

  test(`${format}: Filters is its own menu`, () => {
    const filters = panelOf(html(rel), "filters");
    assert.ok(filters.length > 50);
    assert.doesNotMatch(filters, /name="sort"/, "sort controls are not inside Filters");
  });

  test(`${format}: file menu bar has no Download file button (export reports stay)`, () => {
    const src = html(rel);
    assert.doesNotMatch(src, /data-file-action="download"|Download this file/i);
    if (format === "journal") {
      const reports = panelOf(src, "reports");
      assert.match(reports, /data-report="printtext"/);
      assert.match(reports, /data-report="close"/);
    }
  });
}

for (const format of ["timeclock", "timedot"]) {
  test(`${format}: Reports are hledger reports with a query, and no file download button`, () => {
    const reports = panelOf(html(MENUS[format]), "reports");
    const types = [...reports.matchAll(/data-report="([a-z]+)"/g)].map((m) => m[1]);
    assert.deepEqual(types, ["accounts", "tags", "balance", "register", "printtext"]);
    assert.match(reports, /name="query"/);
    assert.doesNotMatch(reports, /by-account|by-project|by-type|daily|weekly|monthly|name="from"|name="to"|name="order"|data-slot="presets"|data-form="reports"/, "none of the old native report controls");
    assert.doesNotMatch(reports, /data-report="(balancesheet|incomestatement|cashflow|budget|check|checkstrict|prices|payees|commodities)"/, "no financial reports for a time log");
    assert.doesNotMatch(reports, /data-file-action="download"|Download this file/i);
  });
}

let JSDOM = null;
try { ({ JSDOM } = await import("jsdom")); } catch { /* optional */ }
const dom = { skip: JSDOM ? false : "jsdom is not installed (it is not a dependency of this project)" };

test("the Search tooltip carries the configured shortcut and follows a change; aria-keyshortcuts too", dom, async () => {
  const { window: w } = new JSDOM("<!doctype html><body></body>");
  globalThis.document = w.document;
  const { KeyboardShortcuts, bindShortcutHints } = await import("../assets/js/shell/keyboard-shortcuts.js");
  for (const [format, rel] of Object.entries(ALL_SEARCH_MENUS)) {
    const store = new Map();
    const svc = new KeyboardShortcuts({ storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) }, mac: false });
    w.document.body.innerHTML = html(rel);
    const bar = w.document.querySelector(".menubar");
    const off = bindShortcutHints(bar, svc);
    const btn = bar.querySelector("[data-shortcut-title=focusSearch]");
    assert.equal(btn.textContent.trim(), "Search", `${format}: visible text`);
    const first = btn.title;
    assert.match(first, /^Search \(.+\)$/, `${format}: the tooltip adds the shortcut`);
    assert.equal(first, `Search (${svc.label(svc.get("focusSearch"))})`, "it is the configured binding, not a literal");
    assert.ok(btn.getAttribute("aria-keyshortcuts"), `${format}: aria-keyshortcuts`);
    assert.equal(btn.querySelector(".kbd"), null);

    assert.equal(svc.set("focusSearch", "Alt+Shift+KeyJ").ok, true);
    assert.notEqual(btn.title, first, `${format}: the tooltip follows a changed shortcut`);
    assert.equal(btn.title, `Search (${svc.label("Alt+Shift+KeyJ")})`);
    assert.match(btn.getAttribute("aria-keyshortcuts"), /Alt\+Shift\+J/i);
    svc.clear("focusSearch");
    assert.equal(btn.title, "Search", "no shortcut, no parenthesis");
    assert.equal(btn.hasAttribute("aria-keyshortcuts"), false);
    off?.();
  }
});

test("bindReports runs hledger reports on the viewer's text, by file name, with the query", dom, async () => {
  const { window: w } = new JSDOM("<!doctype html><body></body>");
  globalThis.document = w.document;
  const { bindReports } = await import("../assets/js/shell/time-controls.js");
  for (const format of ["timeclock", "timedot"]) {
    w.document.body.innerHTML = html(MENUS[format]);
    const bar = w.document.querySelector(".menubar");
    const runs = []; let closed = 0;
    const host = { reports: { run: (type, o) => runs.push([type, o]) } };
    bindReports(bar, { menu: { close: () => closed++ }, host, getText: () => "THE CURRENT TEXT", getName: () => `log.${format}` });
    bar.querySelector("[name=query]").value = "  date:thismonth acct:work ";
    bar.querySelector('[data-report="balance"]').dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
    bar.querySelector('[data-report="printtext"]').dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
    assert.equal(closed, 2, "the menu closes");
    assert.deepEqual(runs.map((r) => r[0]), ["balance", "printtext"]);
    assert.deepEqual(runs[0][1], { file: `log.${format}`, text: "THE CURRENT TEXT", query: "date:thismonth acct:work", label: "Balance" });
    assert.equal(runs[1][1].label, "Print", "the Print entry keeps its own label");
  }
});
