// Comprehensive unit & DOM tests for:
//   1. Unified path validation in paths.js (glob chars, dotfiles, ignored dirs, trailing space/dot, lengths, case-insensitive collisions)
//   2. New file modal dialog (path resolution, folder pre-selection priority, nested shorthand, power-user extensions, Cancel/Escape)
//   3. Workspace-wide autocomplete & commodity fallback (4-tier priority, transitive includes, broken-file resilience, caching, time logs)
//   4. Empty folder persistence across file moves/deletes and GitHub sync reconcile
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { load, disposeAll, fakeHost, read } from "./dom-harness.mjs";
import {
  validatePath,
  validateFolderPath,
  validateSegmentName,
  MAX_PATH_LENGTH,
  MAX_SEGMENT_LENGTH,
} from "../assets/js/shell/paths.js";
import {
  resolveInitialFolder,
  resolveNewFolderInput,
  resolveNewFileInput,
  defaultFilePath,
  mount as mountNewFile,
} from "../assets/dialogs/new-file.js";
import {
  WorkspaceIndex,
  extractJournalHints,
} from "../assets/js/shell/workspace-index.js";
import { StorageManager } from "../assets/js/storage.js";
import { GitHubSync, gitBlobSha } from "../assets/js/github-sync.js";

const env = await load();
after(disposeAll);
const skip = env ? false : "jsdom is not installed (npm install)";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const ev = (t) => new window.Event(t, { bubbles: true, cancelable: true });

/* ---------------------------------------------------------------- 1. paths.js */
test("paths.js unified validator rejects glob chars, hidden dotfiles, ignored dirs, trailing space/dot, and length overflows", () => {
  // Separators
  assert.ok(validatePath("2026\\jan.journal"), "backslash rejected");
  assert.ok(validatePath("/jan.journal"), "leading slash rejected");
  assert.ok(validatePath("2026/"), "trailing slash rejected");
  assert.ok(validatePath("2026//jan.journal"), "empty segment rejected");
  assert.ok(validateFolderPath("2026//q1", { allowEmpty: false }));

  // Glob characters (*, ?, [, ])
  assert.ok(validatePath("2026/*.journal"));
  assert.ok(validatePath("2026/q?.journal"));
  assert.ok(validatePath("2026/q[1].journal"));
  assert.ok(validatePath("2026/q]1.journal"));
  assert.ok(validateFolderPath("2026/[q1]", { allowEmpty: false }));

  // Hidden & ignored segments (case-insensitive)
  assert.ok(validatePath(".git/config.journal"));
  assert.ok(validatePath(".journal"));
  assert.ok(validatePath("2026/.hidden.journal"));
  assert.ok(validatePath("./jan.journal"));
  assert.ok(validatePath("../jan.journal"));
  assert.ok(validatePath("node_modules/pkg.journal"));
  assert.ok(validatePath("NODE_MODULES/pkg.journal"));
  assert.ok(validatePath("2026/__pycache__/x.journal"));
  assert.ok(validatePath("2026/__PYCACHE__/x.journal"));
  assert.ok(validateFolderPath("node_modules", { allowEmpty: false }));
  assert.ok(validateFolderPath("a/__PyCache__", { allowEmpty: false }));

  // Trailing space or dot on any segment
  assert.ok(validateSegmentName("notes ", "Folder name"));
  assert.ok(validateSegmentName("notes.", "Folder name"));
  assert.ok(validatePath("2026 /jan.journal"));
  assert.ok(validatePath("2026./jan.journal"));
  assert.ok(validateFolderPath("2026.", { allowEmpty: false }));

  // Length limits (segment <= 100, full path <= 200)
  const okSeg = `${"a".repeat(MAX_SEGMENT_LENGTH - 8)}.journal`;
  assert.equal(okSeg.length, MAX_SEGMENT_LENGTH);
  assert.equal(validatePath(okSeg), null);
  const tooLongSeg = `${"a".repeat(MAX_SEGMENT_LENGTH - 7)}.journal`;
  assert.ok(validatePath(tooLongSeg));

  const dir190 = `${"a".repeat(90)}/${"b".repeat(90)}`; // 181 chars
  const okFull = `${dir190}/${"c".repeat(10)}.journal`; // 181 + 1 + 18 = 200 chars
  assert.equal(okFull.length, MAX_PATH_LENGTH);
  assert.equal(validatePath(okFull), null);
  const tooLongFull = `${dir190}/${"c".repeat(11)}.journal`; // 201 chars
  assert.ok(validatePath(tooLongFull));
});

test("paths.js enforces case-insensitive file & folder collisions while permitting case-only self-renames", () => {
  const existingPaths = ["Main.journal", "2026/Jan.journal", "books.journal"];
  const existingFolders = ["2026", "Notes", "sub.journal"];

  // Case-insensitive file collision
  assert.ok(validatePath("main.journal", { existingPaths, existingFolders }));
  assert.ok(validatePath("2026/JAN.journal", { existingPaths, existingFolders }));

  // Case-only self-rename is permitted when `ignore` matches the old path
  assert.equal(validatePath("main.journal", { ignore: "Main.journal", existingPaths, existingFolders }), null);
  assert.equal(validatePath("2026/jan.journal", { ignore: "2026/Jan.journal", existingPaths, existingFolders }), null);

  // File-vs-folder prefix collisions (case-insensitive)
  assert.ok(validatePath("BOOKS.journal/child.journal", { existingPaths, existingFolders }));
  assert.ok(validatePath("SUB.journal", { existingPaths, existingFolders }));
  assert.ok(validatePath("notes/jan.journal", { existingPaths, existingFolders }), "folder case mismatch rejected");
  assert.ok(validateFolderPath("BOOKS.JOURNAL", { allowEmpty: false, existingPaths, existingFolders }));
  assert.ok(validateFolderPath("notes", { allowEmpty: false, existingPaths, existingFolders }));

  // Case-only folder self-rename is permitted when `ignore` / `ignoreFolder` excludes the old folder
  assert.equal(validateFolderPath("notes", { allowEmpty: false, ignore: "Notes", existingPaths, existingFolders }), null);
  assert.equal(validatePath("notes/jan.journal", { ignoreFolder: "Notes", existingPaths, existingFolders }), null);
});

/* ---------------------------------------------------------------- 2. new-file dialog */
test("new-file: resolveInitialFolder enforces deterministic 4-step priority", () => {
  const folders = ["2025", "2026", "empty-dir"];
  // 1. Explicit folder wins over selectedFolder and activeUri
  assert.equal(resolveInitialFolder({ explicitFolder: "2025", selectedFolder: "empty-dir", activeUri: "file:2026/jan.journal", folders }), "2025");
  // Explicit "" means Workspace root even if a folder or nested tab is active
  assert.equal(resolveInitialFolder({ explicitFolder: "", selectedFolder: "empty-dir", activeUri: "file:2026/jan.journal", folders }), "");
  // 2. Selected sidebar folder (including empty folder) wins over active tab
  assert.equal(resolveInitialFolder({ selectedFolder: "empty-dir", activeUri: "file:2026/jan.journal", folders }), "empty-dir");
  // 3. Active open file tab's parent folder wins over root
  assert.equal(resolveInitialFolder({ selectedFolder: "", activeUri: "file:2026/jan.journal", folders }), "2026");
  // 4. Fallback to Workspace root when active tab is special page or root file
  assert.equal(resolveInitialFolder({ selectedFolder: "", activeUri: "wedger:welcome", folders }), "");
  assert.equal(resolveInitialFolder({ selectedFolder: "", activeUri: "file:main.journal", folders }), "");
});

test("new-file: resolveNewFileInput handles auto-extension, no-doubling, nested shorthand, and power-user extensions", () => {
  // Default auto-extension
  assert.equal(resolveNewFileInput({ rawName: "mar", selectedFolder: "2026", selectedExt: ".journal" }).path, "2026/mar.journal");
  assert.equal(resolveNewFileInput({ rawName: "work", selectedFolder: "", selectedExt: ".timeclock" }).path, "work.timeclock");
  assert.equal(resolveNewFileInput({ rawName: "week", selectedFolder: "", selectedExt: ".timedot" }).path, "week.timedot");

  // No double extension
  assert.equal(resolveNewFileInput({ rawName: "mar.journal", selectedFolder: "2026", selectedExt: ".journal" }).path, "2026/mar.journal");

  // Nested folder shorthand & new folder tracking
  const nested = resolveNewFileInput({ rawName: "q1/mar", selectedFolder: "2026", selectedExt: ".journal", existingFolders: ["2026"] });
  assert.equal(nested.path, "2026/q1/mar.journal");
  assert.deepEqual(nested.newFolders, ["2026/q1"]);

  // Power-user typed extensions respected verbatim without appending selectedExt
  assert.equal(resolveNewFileInput({ rawName: "prices/2026.prices", selectedFolder: "", selectedExt: ".journal" }).path, "prices/2026.prices");
  assert.equal(resolveNewFileInput({ rawName: "bank.csv.rules", selectedFolder: "imports", selectedExt: ".journal" }).path, "imports/bank.csv.rules");
  assert.equal(resolveNewFileInput({ rawName: "main.hledger", selectedFolder: "", selectedExt: ".journal" }).path, "main.hledger");
  assert.equal(resolveNewFileInput({ rawName: "raw.csv", selectedFolder: "", selectedExt: ".timeclock" }).path, "raw.csv");

  // Blank input falls back to matching defaultFilePath (auto-incrementing if taken)
  assert.equal(defaultFilePath({ selectedFolder: "", selectedExt: ".journal", existingPaths: [] }), "untitled.journal");
  assert.equal(defaultFilePath({ selectedFolder: "2026", selectedExt: ".journal", existingPaths: ["2026/untitled.journal"] }), "2026/untitled-2.journal");
  const blankRes = resolveNewFileInput({ rawName: "", selectedFolder: "2026", selectedExt: ".timeclock", existingPaths: ["2026/untitled.timeclock"] });
  assert.equal(blankRes.empty, true);
  assert.equal(blankRes.path, "2026/untitled-2.timeclock");
  assert.equal(blankRes.placeholder, "untitled-2.timeclock");

  // Malformed separators stay intact so validatePath catches them
  assert.ok(validatePath(resolveNewFileInput({ rawName: "bad\\name", selectedFolder: "", selectedExt: ".journal" }).path));
  assert.ok(validatePath(resolveNewFileInput({ rawName: "/abs", selectedFolder: "", selectedExt: ".journal" }).path));
  assert.ok(validatePath(resolveNewFileInput({ rawName: "a//b", selectedFolder: "", selectedExt: ".journal" }).path));

  // New folder resolution preserves malformed separators for validateFolderPath
  assert.deepEqual(resolveNewFolderInput({ rawFolder: "", parentFolder: "2026" }), { empty: true, path: "" });
  assert.deepEqual(resolveNewFolderInput({ rawFolder: "q1", parentFolder: "2026" }), { empty: false, path: "2026/q1" });
  assert.deepEqual(resolveNewFolderInput({ rawFolder: "2026/q1", parentFolder: "" }), { empty: false, path: "2026/q1" });
  assert.ok(validateFolderPath(resolveNewFolderInput({ rawFolder: "bad\\dir", parentFolder: "2026" }).path, { allowEmpty: false }));
  assert.ok(validateFolderPath(resolveNewFolderInput({ rawFolder: "/root", parentFolder: "2026" }).path, { allowEmpty: false }));
  assert.ok(validateFolderPath(resolveNewFolderInput({ rawFolder: "a//b", parentFolder: "" }).path, { allowEmpty: false }));
});

test("new-file dialog DOM: matches placeholder with preview, supports inline new folder creation, validates collisions, and leaves storage untouched on Cancel", { skip }, async () => {
  const { raw } = fakeHost({ "2026/jan.journal": "" });
  const folderSet = new Set(["2026", "empty-box"]);
  const createdFolders = [];
  raw.files.folders = () => [...folderSet].sort((a, b) => a.localeCompare(b));
  raw.files.validateName = (p) => validatePath(p, { existingPaths: raw.files.list().map((f) => f.name), existingFolders: raw.files.folders() });
  raw.files.validateFolder = (f, { allowEmpty = true, checkCollision = false } = {}) =>
    validateFolderPath(f, { allowEmpty, existingPaths: raw.files.list().map((x) => x.name), existingFolders: checkCollision ? raw.files.folders() : null });
  raw.files.createFolder = (f) => {
    const err = raw.files.validateFolder(f, { allowEmpty: false, checkCollision: true });
    if (err) throw new Error(err);
    folderSet.add(f);
    createdFolders.push(f);
    return f;
  };

  const root = document.createElement("div");
  root.innerHTML = read("dialogs/new-file.html");
  document.body.replaceChildren(root);

  const expanded = [];
  let closedWith = undefined;
  mountNewFile({
    root,
    params: { host: raw, selectedFolder: "empty-box", activeUri: "file:2026/jan.journal", expandFolder: (d) => expanded.push(d) },
    close: (v) => { closedWith = v; },
  });

  const form = root.querySelector('[data-slot="form"]');
  const folderSel = root.querySelector("#nf-folder");
  const nameIn = root.querySelector("#nf-name");
  const namePrefix = root.querySelector('[data-slot="name-prefix"]');
  const previewPath = root.querySelector('[data-slot="preview-path"]');

  // Preview lives in header alongside the dialog title (outside the File name field)
  assert.ok(root.querySelector(".nf__head [data-slot='preview']"), "preview is placed alongside dialog title");
  // Pre-selected empty folder: prefix + placeholder equals preview path exactly
  assert.equal(folderSel.value, "empty-box");
  assert.equal(namePrefix.hidden, false);
  assert.equal(namePrefix.textContent, "empty-box/");
  assert.equal(nameIn.placeholder, "untitled.journal");
  assert.equal(`${namePrefix.textContent}${nameIn.placeholder}`, previewPath.textContent);
  assert.equal(previewPath.textContent, "empty-box/untitled.journal");

  // Switching to Workspace root hides prefix and keeps placeholder === preview
  folderSel.value = "";
  folderSel.dispatchEvent(ev("change"));
  assert.equal(namePrefix.hidden, true);
  assert.equal(nameIn.placeholder, "untitled.journal");
  assert.equal(previewPath.textContent, "untitled.journal");

  // Switching back to empty-box and changing type updates placeholder, preview, and file icons in lockstep
  assert.ok(root.querySelector('[data-ext=".journal"] .file-icon--journal'), "journal type button shows journal icon");
  assert.ok(root.querySelector('[data-ext=".timeclock"] .file-icon--timeclock'), "timeclock type button shows timeclock icon");
  assert.ok(root.querySelector('[data-ext=".timedot"] .file-icon--timedot'), "timedot type button shows timedot icon");
  assert.ok(root.querySelector('[data-slot="preview-icon"] .file-icon--journal'), "preview shows journal icon");
  assert.ok(root.querySelector('[data-slot="name-icon"] .file-icon--journal'), "name input shows journal icon");

  folderSel.value = "empty-box";
  folderSel.dispatchEvent(ev("change"));
  root.querySelector('[data-ext=".timedot"]').click();
  assert.equal(namePrefix.textContent, "empty-box/");
  assert.equal(nameIn.placeholder, "untitled.timedot");
  assert.equal(previewPath.textContent, "empty-box/untitled.timedot");
  assert.ok(root.querySelector('[data-slot="preview-icon"] .file-icon--timedot'), "preview icon updates to timedot");
  assert.ok(root.querySelector('[data-slot="name-icon"] .file-icon--timedot'), "name input icon updates to timedot");

  // Typing a power-user extension (.csv) updates preview & input icons live
  nameIn.value = "bank.csv";
  nameIn.dispatchEvent(ev("input"));
  assert.ok(root.querySelector('[data-slot="preview-icon"] .file-icon--csv'), "preview icon updates to csv for typed .csv");
  assert.ok(root.querySelector('[data-slot="name-icon"] .file-icon--csv'), "name input icon updates to csv for typed .csv");
  nameIn.value = "";
  nameIn.dispatchEvent(ev("input"));

  // Cancel leaves storage untouched
  root.querySelector('[data-act="cancel"]').click();
  assert.equal(closedWith, null);
  assert.equal(raw.files.creates.length, 0);

  // Inline New folder creation: validation, Escape closes only inline panel, Enter/Add creates & selects folder
  closedWith = undefined;
  root.innerHTML = read("dialogs/new-file.html");
  mountNewFile({
    root,
    params: { host: raw, folder: "2026", expandFolder: (d) => expanded.push(d) },
    close: (v) => { closedWith = v; },
  });
  const toggleBtn = root.querySelector('[data-act="toggle-new-folder"]');
  const panel = root.querySelector('[data-slot="new-folder-panel"]');
  const folderIn = root.querySelector("#nf-new-folder-name");
  const folderErr = root.querySelector('[data-slot="folder-error"]');
  const addFolderBtn = root.querySelector('[data-act="create-folder"]');

  assert.equal(panel.hidden, true);
  toggleBtn.click();
  assert.equal(panel.hidden, false);
  assert.equal(toggleBtn.getAttribute("aria-expanded"), "true");
  assert.equal(root.querySelector('[data-slot="folder-prefix"]').textContent, "2026/");

  // Invalid folder name rejected inline
  folderIn.value = "bad*folder";
  folderIn.dispatchEvent(ev("input"));
  addFolderBtn.click();
  assert.equal(folderErr.hidden, false);
  assert.equal(createdFolders.length, 0);

  // Duplicate folder name rejected (switch parent to root and try "2026")
  root.querySelector("#nf-folder").value = "";
  root.querySelector("#nf-folder").dispatchEvent(ev("change"));
  folderIn.value = "2026";
  folderIn.dispatchEvent(ev("input"));
  addFolderBtn.click();
  assert.equal(folderErr.hidden, false);
  assert.match(folderErr.textContent, /already exists/i);

  // Escape closes only the inline panel (does not close the dialog)
  folderIn.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  assert.equal(panel.hidden, true);
  assert.equal(closedWith, undefined);

  // Open again in 2026, create nested folder "q1/taxes", verify dropdown selects it and preview updates
  root.querySelector("#nf-folder").value = "2026";
  root.querySelector("#nf-folder").dispatchEvent(ev("change"));
  toggleBtn.click();
  folderIn.value = "q1/taxes";
  folderIn.dispatchEvent(ev("input"));
  assert.equal(root.querySelector('[data-slot="preview-path"]').textContent, "2026/q1/taxes/untitled.journal");
  assert.match(root.querySelector('[data-slot="preview-note"]').textContent, /Creates 2 folders/);
  addFolderBtn.click();
  assert.deepEqual(createdFolders, ["2026/q1/taxes"]);
  assert.equal(panel.hidden, true);
  assert.equal(root.querySelector("#nf-folder").value, "2026/q1/taxes");
  assert.equal(root.querySelector('[data-slot="name-prefix"]').textContent, "2026/q1/taxes/");
  assert.equal(root.querySelector('[data-slot="preview-path"]').textContent, "2026/q1/taxes/untitled.journal");
  assert.ok(expanded.includes("2026/q1/taxes"));

  // Submitting blank input creates the exact default file shown in prefix + placeholder & preview
  root.querySelector('[data-slot="form"]').dispatchEvent(ev("submit"));
  await wait(10);
  assert.deepEqual(raw.files.creates, [["2026/q1/taxes/untitled.journal", ""]]);
  assert.equal(closedWith, "2026/q1/taxes/untitled.journal");
  raw.files.creates.length = 0;
  raw.opened.length = 0;
  expanded.length = 0;

  // Direct submit with pending inline folder name (without clicking Add) creates file in that new folder
  closedWith = undefined;
  root.innerHTML = read("dialogs/new-file.html");
  mountNewFile({
    root,
    params: { host: raw, folder: "2026", expandFolder: (d) => expanded.push(d) },
    close: (v) => { closedWith = v; },
  });
  root.querySelector('[data-act="toggle-new-folder"]').click();
  const pendingFolderIn = root.querySelector("#nf-new-folder-name");
  pendingFolderIn.value = "q2";
  pendingFolderIn.dispatchEvent(ev("input"));
  const name2 = root.querySelector("#nf-name");
  name2.value = "apr";
  name2.dispatchEvent(ev("input"));
  assert.equal(root.querySelector('[data-slot="preview-path"]').textContent, "2026/q2/apr.journal");
  assert.match(root.querySelector('[data-slot="preview-note"]').textContent, /Creates folder 2026\/q2\//);
  root.querySelector('[data-slot="form"]').dispatchEvent(ev("submit"));
  await wait(10);
  assert.deepEqual(raw.files.creates, [["2026/q2/apr.journal", ""]]);
  assert.deepEqual(expanded, ["2026/q2"]);
  assert.equal(closedWith, "2026/q2/apr.journal");
  raw.files.creates.length = 0;
  raw.opened.length = 0;
  expanded.length = 0;

  // Re-mount targeting 2026, test case-insensitive collision then nested shorthand
  closedWith = undefined;
  root.innerHTML = read("dialogs/new-file.html");
  mountNewFile({
    root,
    params: { host: raw, folder: "2026", expandFolder: (d) => expanded.push(d) },
    close: (v) => { closedWith = v; },
  });
  const form2 = root.querySelector('[data-slot="form"]');
  const name3 = root.querySelector("#nf-name");
  name3.value = "JAN";
  name3.dispatchEvent(ev("input"));
  form2.dispatchEvent(ev("submit"));
  await wait(10);
  assert.equal(raw.files.creates.length, 0, "case-insensitive collision blocked");
  assert.equal(root.querySelector('[data-slot="error"]').hidden, false);

  name3.value = "q1/mar";
  name3.dispatchEvent(ev("input"));
  assert.equal(root.querySelector('[data-slot="preview-path"]').textContent, "2026/q1/mar.journal");
  assert.match(root.querySelector('[data-slot="preview-note"]').textContent, /Creates folder 2026\/q1\//);
  form2.dispatchEvent(ev("submit"));
  await wait(10);
  assert.deepEqual(raw.files.creates, [["2026/q1/mar.journal", ""]]);
  assert.deepEqual(raw.opened, ["file:2026/q1/mar.journal"]);
  assert.deepEqual(expanded, ["2026/q1"]);
  assert.equal(closedWith, "2026/q1/mar.journal");
});

/* ---------------------------------------------------------------- 3. workspace-index */
test("workspace-index: blank split journal inherits accounts, descriptions, and commodity styles in strict priority order and ignores broken files", () => {
  const idx = new WorkspaceIndex();
  const files = new Map([
    ["main.journal", [
      "commodity €1,000.00",
      "account assets:parent-bank",
      "include 2026/year.journal",
      "2026-01-01 Parent Opening",
      "    assets:parent-bank   €1000.00",
      "    equity:opening",
    ].join("\n")],
    ["2026/year.journal", [
      "include mar.journal",
      "account expenses:year-tax",
    ].join("\n")],
    ["2026/feb.journal", [
      "2026-02-05 Sibling Grocery",
      "    expenses:food:groceries   45.50 EUR",
      "    assets:checking",
    ].join("\n")],
    ["2026/mar.journal", ""],
    ["archive/2024.journal", [
      "2024-06-01 Old Trip",
      "    expenses:travel   $250.00",
      "    assets:old-card",
    ].join("\n")],
    ["broken.journal", "2026-99-99 !!! @@@\n    not a valid amount $$$$\n\x00garbage\n"],
  ]);

  const ctx = idx.collectJournalContext({
    activeFile: "2026/mar.journal",
    activeText: "",
    activeTxns: [],
    files,
    defaultCommodity: "₹",
  });

  // Parent (main.journal & 2026/year.journal) > Sibling (2026/feb.journal) > Rest (archive/2024.journal)
  const iParent = ctx.accounts.indexOf("assets:parent-bank");
  const iYear = ctx.accounts.indexOf("expenses:year-tax");
  const iSibling = ctx.accounts.indexOf("expenses:food:groceries");
  const iRest = ctx.accounts.indexOf("expenses:travel");
  assert.ok(iParent >= 0 && iYear >= 0 && iSibling >= 0 && iRest >= 0);
  assert.ok(iParent < iSibling && iYear < iSibling && iSibling < iRest, `unexpected account order: ${JSON.stringify(ctx.accounts)}`);

  // Descriptions follow same priority order
  assert.equal(ctx.descriptions[0], "Parent Opening");
  assert.equal(ctx.descriptions[1], "Sibling Grocery");
  assert.equal(ctx.descriptions[2], "Old Trip");

  // Commodity default comes from parent (€) ahead of sibling (EUR), rest ($), and Settings (₹)
  assert.equal(ctx.commodities.defaultCommodity, "€");
  assert.deepEqual(ctx.commodities.list, ["€", "EUR", "$", "₹"]);
  assert.deepEqual(ctx.commodities.styles.get("€"), { side: "L", spaced: false, places: 2 });
  assert.deepEqual(ctx.commodities.styles.get("EUR"), { side: "R", spaced: true, places: 2 });

  // Active file overrides parent when active file has its own commodity
  const activeCtx = idx.collectJournalContext({
    activeFile: "2026/mar.journal",
    activeText: "commodity £100.00\n",
    activeTxns: [],
    files,
    defaultCommodity: "₹",
  });
  assert.equal(activeCtx.commodities.defaultCommodity, "£");
  assert.equal(activeCtx.commodities.list[0], "£");

  // Settings fallback applies ONLY when no workspace files define a commodity; stays "" when empty
  const emptyFiles = new Map([["blank.journal", ""]]);
  const withSetting = idx.collectJournalContext({ activeFile: "blank.journal", activeText: "", files: emptyFiles, defaultCommodity: "CHF" });
  assert.equal(withSetting.commodities.defaultCommodity, "CHF");
  const withoutSetting = idx.collectJournalContext({ activeFile: "blank.journal", activeText: "", files: emptyFiles, defaultCommodity: "" });
  assert.equal(withoutSetting.commodities.defaultCommodity, "");

  // Cache invalidates cleanly when a sibling file edits
  files.set("2026/feb.journal", "2026-02-09 Updated Coffee\n    expenses:coffee   $4.00\n    assets:cash\n");
  const refreshed = idx.collectJournalContext({ activeFile: "2026/mar.journal", activeText: "", files, defaultCommodity: "" });
  assert.ok(refreshed.accounts.includes("expenses:coffee"));
  assert.ok(!refreshed.accounts.includes("expenses:food:groceries"));
  assert.ok(refreshed.descriptions.includes("Updated Coffee"));
});

test("workspace-index: timeclock and timedot blank files inherit accounts from same-extension workspace files", () => {
  const idx = new WorkspaceIndex();
  const files = new Map([
    ["2026/feb.timeclock", "i 2026-02-01 09:00:00 client:alpha\no 2026-02-01 10:00:00\n"],
    ["2026/mar.timeclock", ""],
    ["other/old.timeclock", "i 2025-01-01 09:00:00 work:ops\no 2025-01-01 10:00:00\n"],
    ["2026/feb.timedot", "2026-02-01\nclient:beta  ....\n"],
    ["2026/mar.timedot", ""],
  ]);
  assert.deepEqual(idx.collectTimeAccounts({ activeFile: "2026/mar.timeclock", ext: ".timeclock", files }), ["client:alpha", "work:ops"]);
  assert.deepEqual(idx.collectTimeAccounts({ activeFile: "2026/mar.timedot", ext: ".timedot", files }), ["client:beta"]);
});

test("extractJournalHints handles comment blocks, virtual accounts, D directives, and commodity format subdirectives", () => {
  const src = [
    "comment",
    "2026-01-01 Ignored Txn",
    "    expenses:ignored  $99",
    "end comment",
    "commodity JPY",
    "  format 1,000 JPY",
    "D $100.00",
    "2026-01-02 Real Txn ; tag:x",
    "    (budget:food)    500 JPY",
    "    assets:cash",
  ].join("\n");
  const h = extractJournalHints(src);
  assert.ok(!h.accounts.includes("expenses:ignored"));
  assert.ok(h.accounts.includes("budget:food"));
  assert.ok(h.accounts.includes("assets:cash"));
  assert.deepEqual(h.descriptions, ["Real Txn"]);
  assert.deepEqual(h.commodityStyles.get("JPY"), { side: "R", spaced: true, places: 0 });
  assert.deepEqual(h.commodityStyles.get("$"), { side: "L", spaced: false, places: 2 });
});

/* ---------------------------------------------------------------- 4. empty folder persistence & GitHub sync */
test("empty folder persists when moving/deleting the last file and survives GitHub sync reconcile", async () => {
  const prevLS = globalThis.localStorage;
  const prevFetch = globalThis.fetch;
  const mem = new Map();
  globalThis.localStorage = {
    get length() { return mem.size; },
    key: (i) => [...mem.keys()][i] ?? null,
    getItem: (k) => (mem.has(k) ? mem.get(k) : null),
    setItem: (k, v) => mem.set(String(k), String(v)),
    removeItem: (k) => mem.delete(k),
    clear: () => mem.clear(),
  };

  try {
    const { host } = await import("../assets/js/shell/host.js");
    StorageManager.setUser("guest");
    host.files.load({ silent: true });

    // Create a file inside a new folder, then move it to root -> parent folder persists!
    host.files.create("2026/jan.journal", "");
    assert.ok(host.files.folders().includes("2026"));
    host.files.rename("2026/jan.journal", "jan.journal");
    assert.ok(host.files.folders().includes("2026"), "moving last file out preserves empty folder");
    assert.ok(StorageManager.listLocalFolders("guest").includes("2026"));

    // Create another file in a new folder, then delete it -> parent folder persists!
    host.files.create("scratch/tmp.journal", "");
    host.files.remove("scratch/tmp.journal");
    assert.ok(host.files.folders().includes("scratch"), "deleting last file preserves empty folder");

    // Case-only self-rename works cleanly in host.files & StorageManager
    host.files.create("Main.journal", "2026-01-01 A\n  x  $1\n  y\n");
    host.files.rename("Main.journal", "main.journal");
    assert.equal(host.files.exists("Main.journal"), false);
    assert.equal(host.files.exists("main.journal"), true);

    // GitHub sync reconcile does NOT wipe local empty placeholder folders
    const remoteText = "2026-01-01 Remote\n  a  $1\n  b\n";
    const remoteSha = gitBlobSha(remoteText);
    StorageManager.setUser("github_alice/books@main");
    host.files.load({ silent: true });
    host.files.createFolder("2026");
    host.files.createFolder("2026/q2");
    assert.deepEqual(host.files.folders(), ["2026", "2026/q2"]);

    GitHubSync.token = "ghp_test";
    GitHubSync.user = { login: "alice", name: "Alice" };
    GitHubSync.repo = { owner: "alice", name: "books", fullName: "alice/books", branch: "main", folder: "", private: true, htmlUrl: "", defaultBranch: "main" };
    GitHubSync.headSha = null;

    globalThis.fetch = async (url) => {
      const u = String(url);
      const okJson = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { "content-type": "application/json" } });
      if (u.includes("/git/ref/heads/main")) return okJson({ ref: "refs/heads/main", object: { sha: "commit1" } });
      if (u.includes("/git/commits/commit1")) return okJson({ tree: { sha: "tree1" } });
      if (u.includes("/git/trees/tree1?recursive=1")) {
        return okJson({ truncated: false, tree: [{ path: "remote.journal", type: "blob", mode: "100644", sha: remoteSha, size: remoteText.length }] });
      }
      if (u.includes(`/git/blobs/${remoteSha}`)) {
        return okJson({ encoding: "base64", content: Buffer.from(remoteText, "utf8").toString("base64") });
      }
      return new Response("not found", { status: 404 });
    };

    const synced = await GitHubSync.syncAll(StorageManager);
    host.files.reconcile(synced.results);
    assert.equal(host.files.exists("remote.journal"), true);
    assert.deepEqual(host.files.folders(), ["2026", "2026/q2"], "local empty placeholder folders survive GitHub pull/sync");
  } finally {
    GitHubSync.logout();
    StorageManager.setUser("guest");
    globalThis.fetch = prevFetch;
    globalThis.localStorage = prevLS;
  }
});
