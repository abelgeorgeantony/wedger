// Comprehensive tests for nested folders, `include` graph & rewriting, multi-file editing,
// reports/Activity include fixes, ZIP/folder import preservation, sidebar tree, and tab disambiguation.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./helpers/fake-hledger-hooks.mjs", import.meta.url);
globalThis.window = globalThis;
globalThis.location = { protocol: "file:", hostname: "localhost" };

const {
  dirname,
  basename,
  parentFolders,
  normalizePath,
  normalizeFolderPath,
  validatePath,
  validateFolderPath,
  suffixedPath,
  resolveIncludePath,
  relativeIncludePath,
  parseIncludeDirectives,
  rewriteIncludeReferences,
  rewriteIncludesForMove,
  collectIncludeGraph,
  buildFileTree,
  disambiguateTabLabels,
} = await import("../assets/js/shell/paths.js");
const {
  normalizeImportPath,
  detectCommonRootFolder,
  stripRootFolder,
  uniqueImportName,
} = await import("../assets/js/shell/import-utils.js");
const { makeZip, readZip } = await import("../assets/js/shell/zip.js");
const { StorageManager } = await import("../assets/js/storage.js");
const { buildModel } = await import("../assets/js/shell/report-model.js");
const { activityFormatOf, readJournal } = await import("../assets/js/shell/activity-model.js");
const { journalHighlightSpans } = await import("../assets/js/shell/journal-highlight.js");
const { log, reset, MODERN_INFO } = await import("./helpers/fake-hledger.mjs");

let seq = 0;
async function freshEngine(info = MODERN_INFO) {
  reset(info);
  const mod = await import(`../assets/js/shell/engine.js?nfi=${++seq}`);
  await mod.engine.init();
  return mod.engine;
}

/* ---------------------------------------------------------------- paths.js */
test("paths: normalizePath, validatePath, folder-vs-file prefix collisions, and suffixedPath", () => {
  assert.equal(dirname("2025/q1/jan.journal"), "2025/q1");
  assert.equal(dirname("main.journal"), "");
  assert.equal(basename("2025/q1/jan.journal"), "jan.journal");
  assert.deepEqual(parentFolders("2025/q1/jan.journal"), ["2025", "2025/q1"]);

  assert.equal(normalizePath("  2025\\jan  ", ".journal"), "2025/jan.journal");
  assert.equal(normalizePath("./2025//prices.prices", ".journal"), "2025/prices.prices");
  assert.equal(normalizePath("2025/books.hledger", ".journal"), "2025/books.hledger");
  assert.equal(normalizeFolderPath("/2025\\q1/"), "2025/q1");

  const existing = new Set(["main.journal", "2025/jan.journal", "conflict.journal"]);
  assert.equal(validatePath("2025/feb.journal", { existingPaths: existing }), null);
  assert.equal(validatePath("prices/2025.prices", { existingPaths: existing }), null);
  assert.equal(validatePath("2025/main.hledger", { existingPaths: existing }), null);
  assert.ok(validatePath("2025/jan.journal", { existingPaths: existing }));
  assert.equal(validatePath("2025/jan.journal", { ignore: "2025/jan.journal", existingPaths: existing }), null);
  assert.ok(validatePath("../escape.journal", { existingPaths: existing }));
  assert.ok(validatePath(".git/main.journal", { existingPaths: existing }));
  assert.ok(validatePath("2025/.hidden.journal", { existingPaths: existing }));
  assert.ok(validatePath("2025/bad.png", { existingPaths: existing }));
  // Prefix collisions (file vs folder)
  assert.ok(validatePath("conflict.journal/child.journal", { existingPaths: existing }), "cannot nest inside existing file");
  assert.ok(validatePath("2025/jan.journal/nested.journal", { existingPaths: existing }));
  assert.ok(validateFolderPath("conflict.journal", { existingPaths: existing }));
  const existingWithFolderLikeExt = new Set(["sub.journal/inner.journal"]);
  assert.ok(validatePath("sub.journal", { existingPaths: existingWithFolderLikeExt }), "cannot create file colliding with existing folder");

  // suffixedPath keeps folder prefix
  const taken = new Set(["2025/jan.journal", "2025/jan-copy.journal"]);
  assert.equal(suffixedPath("2025/jan.journal", "-copy", (p) => taken.has(p)), "2025/jan-copy-2.journal");
});

test("paths: resolveIncludePath, relativeIncludePath, parseIncludeDirectives, rewriteIncludesForMove, collectIncludeGraph", () => {
  assert.deepEqual(resolveIncludePath("2025/2025.journal", "jan.journal"), { ok: true, path: "2025/jan.journal" });
  assert.deepEqual(resolveIncludePath("2025/2025.journal", "./jan.journal"), { ok: true, path: "2025/jan.journal" });
  assert.deepEqual(resolveIncludePath("2025/2025.journal", "../accounts.journal"), { ok: true, path: "accounts.journal" });
  assert.deepEqual(resolveIncludePath("2025/2025.journal", "../../escape.journal"), { ok: false, reason: "escapes-root" });
  assert.deepEqual(resolveIncludePath("main.journal", "/etc/passwd"), { ok: false, reason: "absolute" });

  assert.equal(relativeIncludePath("main.journal", "2025/jan.journal"), "2025/jan.journal");
  assert.equal(relativeIncludePath("2025/2025.journal", "2025/jan.journal"), "jan.journal");
  assert.equal(relativeIncludePath("2025/2025.journal", "accounts.journal"), "../accounts.journal");
  assert.equal(relativeIncludePath("2025/q1/jan.journal", "2025/q2/apr.journal"), "../q2/apr.journal");

  const src = [
    "; leading comment",
    "include accounts.journal  ; chart",
    "!include 2025/jan.journal",
    "comment",
    "include ignored.journal",
    "end comment",
    "include 2025/*.journal",
  ].join("\r\n");
  const parsed = parseIncludeDirectives(src);
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed.map((d) => [d.line, d.directive, d.rawTarget, d.isGlob]), [
    [2, "include", "accounts.journal", false],
    [3, "!include", "2025/jan.journal", false],
    [7, "include", "2025/*.journal", true],
  ]);

  // Surgical rewrite preserves CRLF, !include, and inline comments
  const rw = rewriteIncludeReferences(src, "main.journal", "2025/jan.journal", "archive/2025/jan.journal");
  assert.equal(rw.count, 1);
  assert.ok(rw.text.includes("!include archive/2025/jan.journal\r\n"));
  assert.ok(rw.text.includes("include accounts.journal  ; chart\r\n"));

  // Moving a journal into a subfolder updates its outgoing relative paths AND moved targets
  const movedSrc = "include accounts.journal\ninclude jan.journal\n";
  const moves = new Map([["main.journal", "2025/main.journal"], ["jan.journal", "2025/jan.journal"]]);
  const existsAfter = (p) => p === "accounts.journal" || p === "2025/main.journal" || p === "2025/jan.journal";
  const movedRw = rewriteIncludesForMove(movedSrc, "main.journal", "2025/main.journal", moves, existsAfter);
  assert.equal(movedRw.text, "include ../accounts.journal\ninclude jan.journal\n");

  // Transitive include graph + missing + self-include
  const store = new Map([
    ["main.journal", "include 2025/year.journal\ninclude missing.journal\n"],
    ["2025/year.journal", "include jan.journal\ninclude ../main.journal\n"],
    ["2025/jan.journal", "2025-01-01 Coffee\n  a  $1\n  b\n"],
  ]);
  const graph = collectIncludeGraph("main.journal", (p) => store.get(p));
  assert.deepEqual([...graph.resolved].sort(), ["2025/jan.journal", "2025/year.journal"]);
  assert.equal(graph.selfInclude, true);
  assert.equal(graph.missing.length, 1);
  assert.equal(graph.missing[0].resolvedPath, "missing.journal");
});

test("paths: buildFileTree sorts folders before files and disambiguateTabLabels resolves basename collisions", () => {
  const tree = buildFileTree([
    { name: "z.journal" },
    { name: "2025/b.journal" },
    { name: "2025/a.journal" },
    { name: "2024/sub/jan.journal" },
    { name: "a.journal" },
  ], ["empty-dir", "2025/sub-empty"]);
  assert.deepEqual(tree.map((n) => `${n.type}:${n.name}`), [
    "folder:2024",
    "folder:2025",
    "folder:empty-dir",
    "file:a.journal",
    "file:z.journal",
  ]);
  assert.deepEqual(tree[1].children.map((n) => `${n.type}:${n.name}`), ["folder:sub-empty", "file:a.journal", "file:b.journal"]);

  const labels = disambiguateTabLabels([
    "main.journal",
    "2024/jan.journal",
    "2025/jan.journal",
    "2024/q1/bank.journal",
    "2025/q1/bank.journal",
  ]);
  assert.equal(labels.get("main.journal"), "main.journal");
  assert.equal(labels.get("2024/jan.journal"), "2024/jan.journal");
  assert.equal(labels.get("2025/jan.journal"), "2025/jan.journal");
  assert.equal(labels.get("2024/q1/bank.journal"), "2024/q1/bank.journal");
  assert.equal(labels.get("2025/q1/bank.journal"), "2025/q1/bank.journal");
});

/* ---------------------------------------------------------------- storage & zip */
test("StorageManager stores, lists, and deletes nested V2 paths alongside legacy flat keys", () => {
  const mem = new Map();
  globalThis.localStorage = {
    get length() { return mem.size; },
    key: (i) => [...mem.keys()][i] ?? null,
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(k, String(v)),
    removeItem: (k) => mem.delete(k),
  };
  StorageManager.setUser("guest");
  mem.set("hledger_vfs_guest_legacy.journal", JSON.stringify({ content: "legacy", modifiedTime: "2026-01-01T00:00:00Z" }));
  StorageManager.saveLocalFile("2025/jan.journal", "jan-content");
  StorageManager.saveLocalFile("2025/prices.prices", "P 2025-01-01 EUR $1.10\n");

  assert.deepEqual(StorageManager.listLocalFiles("guest"), [
    "2025/jan.journal",
    "2025/prices.prices",
    "legacy.journal",
  ]);
  assert.equal(StorageManager.getLocalFile("2025/jan.journal"), "jan-content");
  StorageManager.deleteLocalFile("2025/jan.journal");
  assert.equal(StorageManager.getLocalFile("2025/jan.journal"), null);

  StorageManager.saveLocalFolders(["2026", "2026/q1"]);
  assert.deepEqual(StorageManager.listLocalFolders("guest"), ["2026", "2026/q1"]);
  StorageManager.clearUserFiles("guest");
  assert.deepEqual(StorageManager.listLocalFolders("guest"), []);
});

test("import-utils & zip preserve nested paths and detect/strip common outer folder", async () => {
  assert.equal(normalizeImportPath("my-ledger/2025/jan.hledger")?.name, "my-ledger/2025/jan.hledger");
  assert.equal(normalizeImportPath("my-ledger/prices/fx.prices")?.name, "my-ledger/prices/fx.prices");
  assert.equal(normalizeImportPath("my-ledger/.hidden/2025/a:b.ledger")?.name, "my-ledger/hidden/2025/a_b.journal");
  assert.equal(normalizeImportPath("../2025/jan.journal")?.name, "2025/jan.journal");

  const paths = ["finances/main.journal", "finances/2025/jan.journal"];
  assert.equal(detectCommonRootFolder(paths), "finances");
  assert.equal(stripRootFolder("finances/2025/jan.journal", "finances"), "2025/jan.journal");
  assert.equal(detectCommonRootFolder(["main.journal", "2025/jan.journal"]), null);

  const enc = new TextEncoder();
  const archive = makeZip([
    { name: "main.journal", data: enc.encode("include 2025/jan.journal\n") },
    { name: "2025/jan.journal", data: enc.encode("2025-01-01 Coffee\n  a  $1\n  b\n") },
  ]);
  const entries = await readZip(archive);
  assert.deepEqual(entries.map((e) => normalizeImportPath(e.path)?.name), ["main.journal", "2025/jan.journal"]);
  assert.equal(uniqueImportName("2025/jan.journal", (p) => p === "2025/jan.journal"), "2025/jan-imported.journal");
});

/* ---------------------------------------------------------------- engine, reports, activity, highlight */
test("engine normalizes 'input' to filePath in files/stats reports and resolves relative res.file on multi-file mutations", async () => {
  const engine = await freshEngine();
  engine.replaceAllFiles(new Map([
    ["2025/main.journal", "include jan.journal\n"],
    ["2025/jan.journal", "2025-01-01 Coffee\n  a  $5\n  b\n"],
  ]));
  log.reportData = (name) => {
    if (name === "files") return { ok: true, data: { files: [{ path: "input", depth: 0, lines: 1 }, { path: "jan.journal", depth: 1, lines: 3 }] } };
    if (name === "stats") return { ok: true, data: { mainFile: "input", fileCount: 2 } };
    return { ok: true, data: [] };
  };

  const filesRes = await engine.report("files", "include jan.journal\n", { filePath: "2025/main.journal" });
  assert.equal(filesRes.data.files[0].path, "2025/main.journal");

  const statsRes = await engine.report("stats", "include jan.journal\n", { filePath: "2025/main.journal" });
  assert.equal(statsRes.data.mainFile, "2025/main.journal");

  // Fake engine returns file: "inc.journal"; if "2025/inc.journal" is in VFS, resolveEngineFile returns canonical path!
  engine.setFile("2025/inc.journal", "old");
  const upd = await engine.updateTransactionInFile("include inc.journal\n", 0, "new", { filePath: "2025/main.journal" });
  assert.equal(upd.ok, true);
  assert.equal(upd.file, "2025/inc.journal");

  // Also test path-aware loadJournal when engine advertises vfs-paths
  const vfsEngine = await freshEngine({ ...MODERN_INFO, features: [...MODERN_INFO.features, "vfs-paths"] });
  log.calls.length = 0;
  await vfsEngine.transactions("2025/main.journal", "include jan.journal\n");
  const loadCall = log.calls.find((c) => c[0] === "loadJournal");
  assert.equal(loadCall[1], "include jan.journal\n");
  assert.deepEqual(loadCall[2], { forecast: false, filePath: "2025/main.journal" });
});

test("report-model replaces 'input' with real root file path; activity-model retains CSV includes and supports .hledger", () => {
  const fm = buildModel("files", { ok: true, data: { files: [{ path: "input", depth: 0, lines: 5 }] } }, { file: "2025/main.journal" });
  assert.equal(fm.rows[0][0], "2025/main.journal");
  const sm = buildModel("stats", { ok: true, data: { mainFile: "input", fileCount: 2 } }, { file: "2025/main.journal" });
  assert.equal(sm.rows[0][1], "2025/main.journal");

  assert.equal(activityFormatOf("2025/books.hledger"), "journal");
  assert.equal(activityFormatOf("prices/fx.prices"), null);

  const txns = [
    { id: 0, date: "2026-01-01", description: "Own", postings: [], source: "input", rawText: "2026-01-01 Own" },
    { id: 1, date: "2026-01-02", description: "From journal", postings: [], source: "2026/jan.journal", rawText: "2026-01-02 From journal" },
    { id: 2, date: "2026-01-03", description: "From CSV", postings: [], source: "imports/bank.csv", rawText: "2026-01-03 From CSV" },
  ];
  const ws = new Set(["main.journal", "2026/jan.journal", "imports/bank.csv"]);
  const res = readJournal("main.journal", "2026-01-01 Own\n", txns, "rev1", { workspaceFiles: ws });
  assert.equal(res.skipped, 1, "only Activity-readable included journal is skipped");
  assert.deepEqual(res.records.map((r) => r.title), ["Own", "From CSV"]);
  assert.equal(res.records[1].detail.includedFrom, "imports/bank.csv");

  // Nested root journal with canonical workspace-relative sources from root-filepath engine
  const nestedTxns = [
    { id: 0, date: "2025-01-01", description: "Parent Acct", postings: [], source: "accounts.journal", rawText: "2025-01-01 Parent Acct" },
    { id: 1, date: "2025-01-02", description: "Sibling Jan", postings: [], source: "2025/jan.journal", rawText: "2025-01-02 Sibling Jan" },
    { id: 2, date: "2025-01-03", description: "Own Nested", postings: [], source: "2025/2025.journal", rawText: "2025-01-03 Own Nested" },
    { id: 3, date: "2025-01-04", description: "Bank CSV", postings: [], source: "imports/bank.csv", rawText: "2025-01-04 Bank CSV" },
  ];
  const nestedWs = new Set(["accounts.journal", "2025/2025.journal", "2025/jan.journal", "imports/bank.csv"]);
  const nestedRes = readJournal("2025/2025.journal", "2025-01-03 Own Nested\n", nestedTxns, "rev2", { workspaceFiles: nestedWs });
  assert.equal(nestedRes.skipped, 2, "parent & sibling journals skipped without path doubling");
  assert.deepEqual(nestedRes.records.map((r) => r.title), ["Own Nested", "Bank CSV"]);
  assert.equal(nestedRes.records[0].detail.includedFrom, undefined);
  assert.equal(nestedRes.records[1].detail.includedFrom, "imports/bank.csv");
});

test("journalHighlightSpans highlights include target paths without swallowing trailing comments", () => {
  const line = "include 2025/jan.journal  ; January entries";
  const spans = journalHighlightSpans(line);
  const pathSpan = spans.find((s) => s.cls === "include-path");
  assert.ok(pathSpan, "include-path span emitted");
  assert.equal(line.slice(pathSpan.from, pathSpan.to), "2025/jan.journal");
  const commentSpan = spans.find((s) => s.cls === "comment");
  assert.ok(commentSpan && line.slice(commentSpan.from, commentSpan.to).startsWith(";"));
});

/* ---------------------------------------------------------------- DOM integration (journal & sidebar) */
const harness = await import("./dom-harness.mjs");
const domEnv = await harness.load();
const skipDom = domEnv ? false : "jsdom not installed";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("journal renderer: missing-include quick-fix, direct included delete, From link jump, and unsaved included notice", { skip: skipDom }, async () => {
  const { raw } = harness.fakeHost({ "main.journal": "include 2025/jan.journal\n" });
  const dirtyFiles = new Set();
  const savedFiles = [];
  const revealedLines = [];
  const reloadedFiles = [];
  let txnsResponse = { ok: false, error: "2025/jan.journal: openFile: does not exist" };
  const deleteCalls = [];

  raw.isFileDirty = (n) => dirtyFiles.has(n);
  raw.saveFile = async (n) => { savedFiles.push(n); dirtyFiles.delete(n); return true; };
  raw.reloadFile = (n) => reloadedFiles.push(n);
  raw.revealLine = (file, line, endLine, opts) => { revealedLines.push({ file, line, endLine, opts }); };
  raw.engine = Object.assign(new (await import("../assets/js/shell/core.js")).Emitter(), {
    ready: true,
    progress: "",
    supports: (f) => f === "multi-file-mutations" || f === "mutation-source-guard",
    whenReady: async () => {},
    transactions: async () => txnsResponse,
    accounts: async () => [],
    deleteTransactionsInFile: async (_text, ids, opts) => {
      deleteCalls.push({ ids, opts });
      return { ok: true, file: "2025/jan.journal", text: "", deleted: ids.length };
    },
  });

  const container = document.createElement("div");
  const menubar = document.createElement("div");
  document.body.replaceChildren(menubar, container);
  const view = { uri: "file:main.journal", container, menubar, setDirty() {}, close() {} };
  const journalMod = (await import("../assets/js/shell/renderers/journal.js")).default;
  const api = await journalMod.mount(view, {
    host: raw,
    assets: { text: async (p) => harness.read(p) },
    contrib: {},
  });

  try {
    await wait(30);
    // 1. Parse error card offers a one-click "Create 2025/jan.journal" button.
    const createBtn = [...container.querySelectorAll(".jv__state-actions button")].find((b) => b.textContent === "Create 2025/jan.journal");
    assert.ok(createBtn, "missing-include quick-fix button should render");

    // Once created, simulate engine now returning an included transaction from 2025/jan.journal.
    txnsResponse = {
      ok: true,
      data: [{
        id: 0,
        date: "2025-01-10",
        description: "Included coffee",
        postings: [{ account: "expenses:food", amount: "$5" }, { account: "assets:cash", amount: "-$5" }],
        rawText: "2025-01-10 Included coffee\n  expenses:food  $5\n  assets:cash",
        source: "2025/jan.journal",
        sourceSpan: { startLine: 1, endLine: 3 },
        editable: false,
      }],
    };
    createBtn.click();
    await wait(50);
    assert.equal(raw.files.exists("2025/jan.journal"), true, "quick-fix created the nested file");

    // 2. Included row shows clickable From 2025/jan.journal link and is editable/deletable directly.
    const row = container.querySelector('.txn[data-id="0"]');
    assert.ok(row, "included transaction row rendered");
    assert.equal(row.classList.contains("is-locked"), false, "included journal txn is editable with multi-file-mutations");
    const srcLink = row.querySelector("button.txn__source-link");
    assert.ok(srcLink, "From 2025/jan.journal link rendered on editable included row");
    srcLink.click();
    assert.deepEqual(revealedLines, [{ file: "2025/jan.journal", line: 1, endLine: 3, opts: { raw: false } }]);

    // 3. Unsaved included file notice banner appears on show and offers "Save & refresh".
    dirtyFiles.add("2025/jan.journal");
    api.onShow();
    const noticeText = container.querySelector('[data-slot="list-notice"]').textContent;
    assert.match(noticeText, /2025\/jan\.journal.*unsaved changes/i);
    const saveRefreshBtn = [...container.querySelectorAll('[data-slot="list-notice"] button')].find((b) => b.textContent === "Save & refresh");
    assert.ok(saveRefreshBtn);
    saveRefreshBtn.click();
    await wait(30);
    assert.deepEqual(savedFiles, ["2025/jan.journal"]);

    // 4. Deleting the included transaction calls deleteTransactionsInFile and updates 2025/jan.journal.
    txnsResponse = { ok: true, data: [] };
    const delBtn = container.querySelector('.txn[data-id="0"] .row-ctl__btn--delete');
    delBtn.click();
    await wait(50);
    assert.equal(deleteCalls.length, 1);
    assert.deepEqual(deleteCalls[0].ids, [0]);
    assert.equal(raw.files.get("2025/jan.journal").content, "");
    assert.ok(reloadedFiles.includes("2025/jan.journal"));
  } finally {
    api.dispose();
  }
});

test("sidebar renders collapsible folder tree and auto-expands ancestor folders on active nested file", { skip: skipDom }, async () => {
  const { readFileSync } = await import("node:fs");
  const { Emitter } = await import("../assets/js/shell/core.js");
  document.body.innerHTML = readFileSync(new URL("../index.html", import.meta.url), "utf8").match(/<body[^>]*>([\s\S]*)<\/body>/i)[1];
  const { raw } = harness.fakeHost({
    "main.journal": "include 2025/jan.journal\n",
    "2025/jan.journal": "2025-01-01 Coffee\n  a  $1\n  b\n",
    "2025/feb.journal": "2025-02-01 Tea\n  a  $2\n  b\n",
  });
  const emptyFolders = new Set();
  raw.files.folders = () => [...new Set(["2025", ...emptyFolders])].sort();
  raw.files.folderExists = (f) => raw.files.folders().includes(f);
  raw.files.createFolder = (f) => { emptyFolders.add(f); raw.files.emit("changed", { kind: "folder", folder: f }); return f; };
  raw.actions = { rename() {}, renameTo() {}, moveFile() {}, moveFileDialog() {}, moveFolder() {}, moveFolderDialog() {}, duplicate() {}, export() {}, remove() {}, renameFolder() {}, renameFolderTo() {}, removeFolder() {} };
  const editors = Object.assign(new Emitter(), { active: null });
  const { initSidebar } = await import("../assets/js/shell/sidebar.js");
  initSidebar({ host: raw, editors });

  const folderBtn = document.querySelector('#files-list button.sidebar__folder-row[data-folder="2025"]');
  assert.ok(folderBtn, "folder 2025 renders in sidebar");
  assert.equal(folderBtn.getAttribute("aria-expanded"), "true");
  const nestedRow = document.querySelector('#files-list button.sidebar__row[data-uri="file:2025/jan.journal"]');
  assert.ok(nestedRow);
  assert.equal(nestedRow.querySelector(".sidebar__row-name").textContent, "jan.journal", "nested row displays basename");

  // Inline new folder via header #new-folder-btn
  document.getElementById("new-folder-btn").click();
  const inlineInput = document.querySelector("#files-list .sidebar__inline-input");
  assert.ok(inlineInput, "clicking New folder opens inline tree input");
  inlineInput.value = "archive";
  inlineInput.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  assert.ok(document.querySelector('#files-list button.sidebar__folder-row[data-folder="archive"]'), "new empty folder renders immediately");

  // Collapse all button collapses every folder
  document.getElementById("collapse-folders-btn").click();
  const collapsedBtn = document.querySelector('#files-list button.sidebar__folder-row[data-folder="2025"]');
  assert.equal(collapsedBtn.getAttribute("aria-expanded"), "false");
  assert.equal(collapsedBtn.closest(".sidebar__folder").querySelector(".sidebar__tree").hidden, true);

  // Activating a nested file auto-expands its parent folder
  editors.active = { uri: "file:2025/jan.journal" };
  editors.emit("activechange", editors.active);
  const reExpanded = document.querySelector('#files-list button.sidebar__folder-row[data-folder="2025"]');
  assert.equal(reExpanded.getAttribute("aria-expanded"), "true");
  assert.equal(document.querySelector('#files-list button.sidebar__row[data-uri="file:2025/jan.journal"]').classList.contains("is-active"), true);
});
