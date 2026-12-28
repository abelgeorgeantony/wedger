/* Regression tests for Audit #3 (docs/audit/01..12) and startup-overlay view readiness (implement_this.md). */
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { load, fakeHost, mountSpecial, disposeAll, read } from "./dom-harness.mjs";
import { Emitter, fileUri } from "../assets/js/shell/core.js";
import { TimeSession } from "../assets/js/shell/time-session.js";
import { bindSearch } from "../assets/js/shell/time-controls.js";
import {
  formatNumber,
  formatMoney,
  parseTxnText,
  needsRawEditing,
  prepareRawDuplicate,
  buildTransactionText,
} from "../assets/js/shell/format.js";
import { buildModel, modelToCsv, modelToSearchText } from "../assets/js/shell/report-model.js";
import { parseIncludeDirectives, collectIncludeGraph, validatePath, normalizePath } from "../assets/js/shell/paths.js";
import { normalizeImportPath } from "../assets/js/shell/import-utils.js";
import { makeZip, readZip } from "../assets/js/shell/zip.js";
import { journalHighlightSpans } from "../assets/js/shell/journal-highlight.js";
import { readJournal, resolveLocator } from "../assets/js/shell/activity-model.js";

const env = await load();
after(disposeAll);
const skip = env ? false : "jsdom is not installed (npm install)";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const templates = JSON.parse(readFileSync(new URL("../assets/special/templates.json", import.meta.url), "utf8"));

/* ------------------------------------------------------------------ #01 */
test("#01: TimeSession exposes live isDirty during autoSave debounce and flips tab dirty on QuotaExceededError", () => {
  let failWrite = false;
  let tabDirty = false;
  const store = new Map([["work.timeclock", "i 2026-03-01 09:00:00 work\n"]]);
  const files = Object.assign(new Emitter(), {
    get: (n) => (store.has(n) ? { name: n, content: store.get(n) } : null),
    exists: (n) => store.has(n),
    write(n, c) {
      if (failWrite) throw Object.assign(new Error("storage full"), { name: "QuotaExceededError" });
      store.set(n, c);
      this.emit("changed", { kind: "write", name: n });
    },
  });
  const settings = Object.assign(new Emitter(), { get: (k) => (k === "autoSave" ? true : false) });
  const errors = [];
  const session = new TimeSession({
    files, settings, name: () => "work.timeclock",
    setDirty: (d) => { tabDirty = d; },
    notify: (m) => errors.push(m),
    autosaveMs: 5000,
  });

  // Live edit before debounce fires: visual tab dot stays false, but session.isDirty is true!
  session.setText("i 2026-03-01 09:00:00 work\no 2026-03-01 10:00:00\n", "raw");
  assert.equal(tabDirty, false, "visual dot does not flash while autoSave debounce is pending");
  assert.equal(session.isDirty, true, "session.isDirty reports live unsaved buffer");

  // Save failure (QuotaExceededError) forces tabDirty=true even when autoSave is enabled
  failWrite = true;
  assert.equal(session.save(), false);
  assert.equal(tabDirty, true, "failed auto-save surfaces dirty indicator to prevent silent unload loss");
  assert.equal(session.isDirty, true);
  assert.equal(errors.length, 1);

  // Subsequent successful save clears both flags
  failWrite = false;
  assert.equal(session.save(), true);
  assert.equal(tabDirty, false);
  assert.equal(session.isDirty, false);

  // dispose({ discard: true }) cancels pending auto-save instead of flushing
  session.setText("i 2026-03-01 09:00:00 discarded\n", "raw");
  session.dispose({ discard: true });
  assert.ok(!store.get("work.timeclock").includes("discarded"), "discard dispose must not flush to store");
});

/* ------------------------------------------------------------------ #02 */
test("#02: formatNumber & formatMoney clamp precision >20 and high-precision reports never throw RangeError", () => {
  for (const grouping of ["auto", "indian", "international", "none"]) {
    for (const places of [0, 2, 18, 20, 21, 50, 255, -1, NaN]) {
      const s = formatNumber(1.25, places, "$", grouping);
      assert.equal(typeof s, "string");
      assert.ok(s.length > 0);
      const m = formatMoney(-1.25, { commodity: "$", side: "L", spaced: false, places }, grouping);
      assert.match(m, /^-\$/);
    }
  }

  // Simulate an hledger balance & register report with 24 decimal places
  const highPrecAmt = {
    acommodity: "ETH",
    aquantity: { decimalPlaces: 24, decimalMantissa: 123456789012345, floatingPoint: 1.23456789012345e-10 },
    astyle: { ascommodityside: "R", ascommodityspaced: true, asprecision: 24 },
  };
  const balModel = buildModel("balance", {
    ok: true,
    data: [[["assets:crypto", "assets:crypto", 0, [highPrecAmt]]], [highPrecAmt]],
  }, { grouping: "international" });
  assert.equal(balModel.kind, "tree");
  assert.doesNotThrow(() => modelToCsv(balModel));
  assert.doesNotThrow(() => modelToSearchText(balModel));

  const regModel = buildModel("register", {
    ok: true,
    data: [["2026-03-01", "Swap", "assets:crypto", [highPrecAmt], [highPrecAmt]]],
  }, { grouping: "international" });
  assert.equal(regModel.kind, "table", "register table must not fall back to raw JSON on 24-decimal amounts");
  assert.doesNotThrow(() => modelToCsv(regModel));
});

/* ------------------------------------------------------------------ #04 */
test("#04: status mark adjoining transaction code (*(code) / !(code)) is parsed, protected, duplicated, and highlighted", async () => {
  const rawCleared = "2026-03-01 *(1042) Landlord Rent\n    expenses:rent    $1200\n    assets:checking  -$1200";
  const rawPending = "2026-03-01 !(CHK-9) Landlord Rent\n    expenses:rent    $1200\n    assets:checking  -$1200";

  assert.deepEqual(parseTxnText(rawCleared), {
    date: "2026-03-01",
    status: "*",
    code: "1042",
    description: "Landlord Rent",
    comment: "",
    postings: [
      { account: "expenses:rent", amountText: "$1200" },
      { account: "assets:checking", amountText: "-$1200" },
    ],
  });
  assert.equal(needsRawEditing(rawCleared), true);
  assert.equal(needsRawEditing(rawPending), true);
  assert.equal(prepareRawDuplicate(rawCleared, "2026-04-01"),
    "2026-04-01 (1042) Landlord Rent\n    expenses:rent    $1200\n    assets:checking  -$1200");
  assert.equal(prepareRawDuplicate("2026-03-01 *; note\n    a  1\n    b", "2026-04-01"),
    "2026-04-01 ; note\n    a  1\n    b");

  // Regular descriptions starting with *word are not falsely treated as status
  const starWord = parseTxnText("2026-03-01 *starbucks\n    a  $5\n    b");
  assert.equal(starWord.status, "");
  assert.equal(starWord.description, "*starbucks");

  // buildTransactionText rejects *(code) smuggled into description
  assert.throws(() => buildTransactionText({
    date: "2026-03-01", description: "*(1042) Rent", postings: [{ account: "a", amountText: "$1" }, { account: "b", amountText: "" }],
  }));

  // journal-highlight.js highlights *(1042) status + code properly
  const hl = journalHighlightSpans("2026-03-01 *(1042) Landlord Rent");
  assert.deepEqual(hl, [
    { from: 0, to: 10, cls: "daydate" },
    { from: 11, to: 12, cls: "in" },
    { from: 12, to: 18, cls: "org" },
    { from: 19, to: 32, cls: "desc" },
  ]);

  if (!skip) {
    document.body.replaceChildren();
    const root = document.createElement("div");
    root.innerHTML = read("dialogs/add-transaction.html");
    document.body.append(root);
    const mod = await import("../assets/dialogs/add-transaction.js");
    const ctrl = mod.mount({
      root,
      close() {},
      params: {
        txn: {
          date: "2026-03-01",
          status: "*",
          code: "1042",
          description: "Landlord Rent",
          postings: [{ account: "expenses:rent", amount: "$1200" }, { account: "assets:checking", amount: "-$1200" }],
          rawText: rawCleared,
        },
        submit: async () => null,
      },
    });
    assert.equal(root.querySelector('[data-slot="pane-raw"]').hidden, false, "*(1042) opens in Raw mode");
    assert.equal(root.querySelector('[data-slot="pane-form"]').hidden, true);
    assert.ok(root.querySelector('textarea[name="raw"]').value.includes("*(1042)"));
    ctrl?.dispose?.();
  }
});

/* ------------------------------------------------------------------ #05 */
test("#05: ampersand (&) paths survive .zip backup and restore without renaming", async () => {
  const enc = new TextEncoder();
  const zipBytes = makeZip([
    { name: "main.journal", data: enc.encode("include R&D/P&L.journal\ninclude AT&T.csv\n") },
    { name: "R&D/P&L.journal", data: enc.encode("2026-03-01 Lab\n    expenses:rd  $10\n    assets:bank\n") },
    { name: "AT&T.csv", data: enc.encode("date,desc,amount\n2026-03-01,Phone,50\n") },
  ]);
  const entries = await readZip(zipBytes);
  const paths = entries.map((e) => normalizeImportPath(e.path));
  assert.deepEqual(paths.map((p) => p.name), ["main.journal", "R&D/P&L.journal", "AT&T.csv"]);
  assert.equal(paths.every((p) => p.renamed === false), true);
  for (const p of paths) assert.equal(validatePath(p.name), null);
});

/* ------------------------------------------------------------------ #06 */
test("#06: indented include postings are ignored and colon-glued words are not highlighted as directives", () => {
  const txn = [
    "include valid.journal",
    "!include also-valid.journal",
    "2026-03-01 Consulting",
    "    include fees.journal  $50",
    "  include indented-invalid.journal",
    "    assets:bank  -$50",
  ].join("\n");
  const directives = parseIncludeDirectives(txn);
  assert.deepEqual(directives.map((d) => [d.line, d.directive, d.rawTarget]), [
    [1, "include", "valid.journal"],
    [2, "!include", "also-valid.journal"],
  ]);

  const graph = collectIncludeGraph("main.journal", () => null, { rootText: txn });
  assert.deepEqual(graph.missing.map((m) => m.resolvedPath), ["valid.journal", "also-valid.journal"]);

  assert.deepEqual(journalHighlightSpans("account:cash"), []);
  assert.deepEqual(journalHighlightSpans("include:foo.journal"), []);
  assert.deepEqual(journalHighlightSpans("tag:project"), []);
  assert.deepEqual(journalHighlightSpans("include foo.journal"), [
    { from: 0, to: 7, cls: "org" },
    { from: 8, to: 19, cls: "include-path" },
  ]);
  assert.deepEqual(journalHighlightSpans("comment"), [{ from: 0, to: 7, cls: "org" }]);
});

/* ------------------------------------------------------------------ #07 */
test("#07: collectIncludeGraph tracks implicit .csv.rules companions and create-file supports .rules", { skip }, async () => {
  const storeMissingRules = new Map([
    ["main.journal", "include bank.csv\n"],
    ["bank.csv", "date,desc,amount\n2026-03-01,Coffee,5\n"],
  ]);
  const g1 = collectIncludeGraph("main.journal", (p) => storeMissingRules.get(p));
  assert.deepEqual([...g1.resolved], ["bank.csv"]);
  assert.deepEqual(g1.missing.map((m) => m.resolvedPath), ["bank.csv.rules"]);

  const storeWithRules = new Map([
    ...storeMissingRules,
    ["bank.csv.rules", "include common.rules\nskip 1\n"],
    ["common.rules", "account1 assets:bank\n"],
  ]);
  const g2 = collectIncludeGraph("main.journal", (p) => storeWithRules.get(p));
  assert.deepEqual([...g2.resolved].sort(), ["bank.csv", "bank.csv.rules", "common.rules"]);
  assert.equal(g2.missing.length, 0);

  // create-file supports .rules type & typing bank.csv.rules
  const m = await mountSpecial("create-file", { assetsJson: { "special/templates.json": templates } });
  const extOpts = [...m.form.elements.ext.options].map((o) => o.value);
  assert.ok(extOpts.includes(".rules"), "create-file type dropdown includes .rules");
  m.form.elements.ext.value = ".rules";
  m.form.elements.ext.dispatchEvent(new window.Event("change", { bubbles: true }));
  const tplNames = [...m.root.querySelectorAll(".template-card__name")].map((e) => e.textContent);
  assert.ok(tplNames.includes("Blank") && tplNames.includes("Bank CSV rules"));
  m.form.elements.name.value = "bank.csv.rules";
  m.form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  await wait(15);
  assert.equal(m.raw.files.creates.length, 1);
  assert.equal(m.raw.files.creates[0][0], "bank.csv.rules");
});

/* ------------------------------------------------------------------ #08 */
test("#08: Activity resolveLocator scopes identical records by includedFrom origin", () => {
  const txns = [
    {
      id: 0, date: "2026-03-01", description: "Coffee",
      postings: [{ account: "expenses:food", amount: "$5" }, { account: "assets:cash", amount: "-$5" }],
      rawText: "2026-03-01 Coffee\n    expenses:food  $5\n    assets:cash  -$5",
    },
    {
      id: 1, date: "2026-03-01", description: "Coffee", source: "bank.csv",
      postings: [{ account: "expenses:food", amount: "$5" }, { account: "assets:cash", amount: "-$5" }],
      rawText: "2026-03-01 Coffee\n    expenses:food  $5\n    assets:cash  -$5",
    },
  ];
  const ws = new Set(["main.journal", "bank.csv"]);
  const r1 = readJournal("main.journal", "v1", txns, "rev1", { workspaceFiles: ws });
  const r2 = readJournal("main.journal", "v2\n; edit", txns, "rev2", { workspaceFiles: ws });

  const ownRes = resolveLocator(r1.records[0].locator, r2.records);
  assert.equal(ownRes.ok, true);
  assert.equal(ownRes.record.locator.includedFrom, undefined);

  const csvRes = resolveLocator(r1.records[1].locator, r2.records);
  assert.equal(csvRes.ok, true);
  assert.equal(csvRes.record.locator.includedFrom, "bank.csv");
});

/* ------------------------------------------------------------------ #09 */
test("#09: import-file accepts .hledger targets for journal/CSV imports and passes subfolder filePath to inspectJournal", { skip }, async () => {
  const ev = (t) => new window.Event(t, { bubbles: true, cancelable: true });
  const inspectedCalls = [];
  const { raw } = fakeHost({
    "books.hledger": "2026-01-01 Open\n    assets:bank  $10\n    equity:open\n",
    "accounts.journal": "account expenses:food\n",
    "2026/jan.journal": "",
  });
  raw.files.normalize = (n, ext) => normalizePath(n, ext);
  raw.engine = Object.assign(new Emitter(), {
    ready: true,
    whenReady: async () => {},
    convertCsv: async () => ({ ok: true, count: 1, text: "2026-03-01 Coffee\n    expenses:food  $5\n    assets:bank\n" }),
    inspectJournal: async (text, opts = {}) => {
      inspectedCalls.push({ text, opts });
      if (text.includes("include ../accounts.journal") && !opts.filePath?.startsWith("2026/")) {
        return { ok: false, error: "../accounts.journal escapes root" };
      }
      return { ok: true, count: 1 };
    },
  });

  document.body.replaceChildren();
  const root = document.createElement("div");
  root.innerHTML = read("special/import-file.html");
  document.body.append(root);
  const closed = [];
  const view = { uri: "wedger:import-file", params: {}, close: () => closed.push(true), setDirty() {} };
  const mod = await import("../assets/special/import-file.js");
  const api = mod.mount({ root, view, host: raw });
  const form = root.querySelector('[data-slot="form"]');

  // 1) CSV import sees books.hledger in Append/Replace dropdowns and accepts new.hledger
  const csvText = "date,description,amount\n2026-03-01,Coffee,5\n";
  Object.defineProperty(form.elements.file, "files", {
    value: [{ name: "bank.csv", size: csvText.length, text: async () => csvText }],
    configurable: true,
  });
  form.elements.file.dispatchEvent(ev("change"));
  await wait(40);
  const appendOpts = [...form.elements.target.options].map((o) => o.value);
  assert.ok(appendOpts.includes("books.hledger"), "books.hledger offered as CSV append target");
  form.elements.rules.value = "skip 1\nfields date, description, amount\n";
  form.elements.rules.dispatchEvent(ev("input"));
  await wait(420);
  form.elements.newName.value = "new.hledger";
  form.dispatchEvent(ev("submit"));
  await wait(30);
  assert.ok(raw.store.has("new.hledger"), "CSV import created new.hledger");
  api.dispose();

  // 2) Subfolder journal import with `include ../accounts.journal` passes filePath on Replace
  inspectedCalls.length = 0;
  document.body.replaceChildren();
  const root2 = document.createElement("div");
  root2.innerHTML = read("special/import-file.html");
  document.body.append(root2);
  const api2 = mod.mount({ root: root2, view, host: raw });
  const form2 = root2.querySelector('[data-slot="form"]');
  root2.querySelector("[data-src=paste]").dispatchEvent(ev("click"));
  form2.elements.pasteType.value = ".journal";
  form2.elements.pasteType.dispatchEvent(ev("change"));
  form2.elements.pasteText.value = "include ../accounts.journal\n\n2026-01-02 Lunch\n    expenses:food  $10\n    assets:bank\n";
  form2.elements.pasteText.dispatchEvent(ev("input"));
  const replaceRadio = form2.querySelector('[name=dest][value=replace]');
  replaceRadio.checked = true;
  replaceRadio.dispatchEvent(ev("change"));
  form2.elements.replaceTarget.value = "2026/jan.journal";
  form2.elements.replaceTarget.dispatchEvent(ev("change"));
  await wait(450);
  assert.ok(inspectedCalls.some((c) => c.opts?.filePath === "2026/jan.journal"), "plan() passed destination subfolder filePath");
  assert.equal(root2.querySelector('[data-slot="submit"]').disabled, false, "Import button unlocked for valid subfolder include");
  api2.dispose();
});

/* ------------------------------------------------------------------ #11 */
test("#11: bindSearch toggles dataset.active on Search menubar button across search, clear, and disable", { skip }, async () => {
  const bar = document.createElement("div");
  bar.innerHTML = `
    <div data-menu="search">
      <button class="menubar__btn" type="button">Search</button>
      <input name="search" type="search">
      <button name="findCase" type="button" aria-pressed="false">Aa</button>
      <button name="findWord" type="button" aria-pressed="false">W</button>
      <button name="findRegexp" type="button" aria-pressed="false">.*</button>
      <span data-slot="search-count"></span>
    </div>
  `;
  const btn = bar.querySelector(".menubar__btn");
  const s = bindSearch(bar, { menu: { close() {} }, onChange() {} });
  assert.equal(btn.dataset.active, "false");
  s.input.value = "coffee";
  s.input.dispatchEvent(new window.Event("input", { bubbles: true }));
  await wait(160);
  assert.equal(btn.dataset.active, "true");
  s.setEnabled(false);
  assert.equal(btn.dataset.active, "false");
  s.setEnabled(true);
  assert.equal(btn.dataset.active, "true");
  s.clear();
  assert.equal(btn.dataset.active, "false");
  s.dispose();
});

/* ------------------------------------------------------------------ implement_this.md */
test("journal renderer: lazy background parsing, whenInitialReady() settling (ok/parse-error/engine-error/raw/csv), and #11 clearSearch", { skip }, async () => {
  const journalMod = (await import("../assets/js/shell/renderers/journal.js")).default;
  const assets = { text: async (p) => read(p) };

  const makeJournalHost = ({ filesMap, defaultView = "rendered", engineImpl }) => {
    const { raw } = fakeHost(filesMap, { autoSave: true, defaultView });
    raw.engine = Object.assign(new Emitter(), {
      ready: true,
      progress: "",
      supports: () => false,
      whenReady: async () => {},
      transactions: async () => ({ ok: true, data: [] }),
      accounts: async () => [],
      ...engineImpl,
    });
    raw.auth.workspaceId = "guest";
    return raw;
  };

  // 1) Inactive background tab does NOT invoke engine.transactions until onShow()
  let txnCalls = 0;
  let activeFlag = false;
  const h1 = makeJournalHost({
    filesMap: { "bg.journal": "2026-03-01 Coffee\n    expenses:food  $5\n    assets:bank\n" },
    engineImpl: {
      transactions: async () => {
        txnCalls++;
        return { ok: true, data: [{ id: 0, date: "2026-03-01", description: "Coffee", postings: [{ account: "expenses:food", amount: "$5" }] }] };
      },
    },
  });
  const c1 = document.createElement("div"), m1 = document.createElement("div");
  document.body.replaceChildren(c1, m1);
  const inst1 = await journalMod.mount(
    { uri: fileUri("bg.journal"), container: c1, menubar: m1, isActive: () => activeFlag, setTitle() {}, setDirty() {}, close() {} },
    { host: h1, assets },
  );
  await wait(30);
  assert.equal(txnCalls, 0, "inactive background journal tab must not parse eagerly on mount");
  activeFlag = true;
  inst1.onShow();
  await inst1.whenInitialReady();
  assert.equal(txnCalls, 1, "onShow() triggers lazy parse once");
  await inst1.whenInitialReady(); // idempotent once settled
  assert.equal(txnCalls, 1);
  inst1.dispose();

  // 2) Active tab settles whenInitialReady() on parse-error and engine-error without rejecting
  for (const kind of ["parse-error", "engine-error"]) {
    const hErr = makeJournalHost({
      filesMap: { "bad.journal": "2026-03-01 Bad\n    a  $5\n    b  $5\n" },
      engineImpl: kind === "engine-error"
        ? { ready: false, whenReady: async () => { throw new Error("CDN offline"); } }
        : { transactions: async () => ({ ok: false, error: "Transaction does not balance" }) },
    });
    const ce = document.createElement("div"), me = document.createElement("div");
    document.body.replaceChildren(ce, me);
    const instErr = await journalMod.mount(
      { uri: fileUri("bad.journal"), container: ce, menubar: me, isActive: () => true, setTitle() {}, setDirty() {}, close() {} },
      { host: hErr, assets },
    );
    await instErr.whenInitialReady();
    assert.equal(instErr.hasParseError(), kind === "parse-error");
    instErr.dispose();
  }

  // 3) .csv (always Raw) resolves whenInitialReady() immediately without touching engine, and #11 clears Search active state
  let csvEngineTouched = false;
  const hCsv = makeJournalHost({
    filesMap: { "bank.csv": "date,desc,amount\n2026-03-01,Coffee,5\n" },
    engineImpl: {
      whenReady: async () => { csvEngineTouched = true; },
      transactions: async () => { csvEngineTouched = true; return { ok: true, data: [] }; },
    },
  });
  const cc = document.createElement("div"), mc = document.createElement("div");
  document.body.replaceChildren(cc, mc);
  let csvDirty = false;
  const instCsv = await journalMod.mount(
    { uri: fileUri("bank.csv"), container: cc, menubar: mc, isActive: () => true, setTitle() {}, setDirty(d) { csvDirty = d; }, close() {} },
    { host: hCsv, assets },
  );
  await instCsv.whenInitialReady();
  assert.equal(csvEngineTouched, false, ".csv must never wait on WASM");

  // Search active indicator in Raw mode clears cleanly (#11)
  const searchInput = mc.querySelector('[name="search"]');
  const searchBtn = mc.querySelector('[data-menu="search"] .menubar__btn');
  searchInput.value = "Coffee";
  searchInput.dispatchEvent(new window.Event("input", { bubbles: true }));
  await wait(160);
  assert.equal(searchBtn.dataset.active, "true");
  // Trigger clear via empty input + Enter or via clearSearch path (resetting search in Raw mode)
  searchInput.value = "";
  searchInput.dispatchEvent(new window.Event("input", { bubbles: true }));
  await wait(160);
  assert.equal(searchBtn.dataset.active, "false");

  // Also test #01 QuotaExceededError + live isDirty() on journal renderer
  hCsv.files.write = () => { throw Object.assign(new Error("Quota exceeded"), { name: "QuotaExceededError" }); };
  const ta = cc.querySelector('[data-slot="text"]');
  ta.value = "date,desc,amount\n2026-03-01,Tea,4\n";
  ta.dispatchEvent(new window.Event("input", { bubbles: true }));
  assert.equal(csvDirty, false, "visual dirty dot hidden during pending auto-save");
  assert.equal(instCsv.isDirty(), true, "live isDirty() detects unsaved buffer");
  assert.equal(instCsv.save(), false);
  assert.equal(csvDirty, true, "failed save flips tab dirty indicator on");
  instCsv.dispose({ discard: true });
});
