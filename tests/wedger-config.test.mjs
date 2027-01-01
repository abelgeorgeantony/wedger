import test from "node:test";
import assert from "node:assert/strict";

import { load, read } from "./dom-harness.mjs";
import { Emitter } from "../assets/js/shell/core.js";
import { CONFIG_FILE, isConfigFile, validatePath, validateFolderPath } from "../assets/js/shell/paths.js";
import { fileIconPath, fileIconForName } from "../assets/js/shell/file-icons.js";
import {
  defaultConfigObject,
  defaultConfigText,
  serializeConfig,
  parseConfigText,
  validateConfigText,
  resolveSetting,
  toWritableConfigDoc,
  detectDeviceProfile,
  watchDeviceProfile,
  migrateLegacyLocalStorage,
  mergeConfigTexts,
} from "../assets/js/shell/config.js";
import { hasStagedSyntaxError } from "../assets/js/shell/github-sync-engine.js";
import { GitHubSync, gitBlobSha, encodeBase64Utf8 } from "../assets/js/github-sync.js";
import { StorageManager } from "../assets/js/storage.js";
import { engine } from "../assets/js/shell/engine.js";
import { WorkspaceIndex } from "../assets/js/shell/workspace-index.js";
import { isExistingUser } from "../assets/special/welcome.js";

function makeMemoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    key: (i) => [...m.keys()][i] ?? null,
    get length() { return m.size; },
    clear: () => m.clear(),
    _map: m,
  };
}

function makeMatchMedia(map) {
  const listeners = new Map();
  const fn = (query) => {
    if (!listeners.has(query)) listeners.set(query, new Set());
    return {
      get matches() { return !!map[query]; },
      addEventListener(_ev, cb) { listeners.get(query).add(cb); },
      removeEventListener(_ev, cb) { listeners.get(query).delete(cb); },
    };
  };
  fn.trigger = (query, nextVal) => {
    map[query] = nextVal;
    for (const cb of listeners.get(query) ?? []) cb({ matches: nextVal });
  };
  return fn;
}

function jsonRes(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    text: async () => (body == null ? "" : JSON.stringify(body)),
  };
}

/* ----------------------------------------------------- schema & resolution */
test("default wedger.config has deterministic sorted JSON and preserves unknown keys on round-trip", () => {
  const txt = defaultConfigText();
  assert.ok(txt.endsWith("\n"), "trailing newline for clean git diffs");
  const parsed = JSON.parse(txt);
  assert.deepEqual(Object.keys(parsed), ["version", "general", "desktop", "mobile"]);
  assert.equal(parsed.version, 1);
  assert.deepEqual(Object.keys(parsed.general), ["autoSave", "defaultCommodity", "numberGrouping", "restoreTabs", "theme", "weekStart"]);
  assert.deepEqual(Object.keys(parsed.desktop), ["defaultView", "fontSize", "lineNumbers", "shortcuts"]);
  assert.deepEqual(Object.keys(parsed.mobile), ["defaultView", "fontSize", "lineNumbers"]);
  assert.equal(parsed.desktop.fontSize, 14);
  assert.equal(parsed.desktop.lineNumbers, true);
  assert.equal(parsed.mobile.fontSize, 15);
  assert.equal(parsed.mobile.lineNumbers, false);

  // Forward compatibility: unknown top-level & section keys are preserved cleanly.
  const futureText = JSON.stringify({
    version: 1,
    experimentalFeature: { enabled: true },
    general: { theme: "dark", futureGeneralKey: 42 },
    desktop: { fontSize: 16, futureDesktopKey: "keep" },
    mobile: { fontSize: 18, futureMobileKey: ["a", "b"] },
  });
  const p = parseConfigText(futureText);
  assert.equal(p.ok, true);
  const doc = toWritableConfigDoc(p);
  doc.general.theme = "light";
  const rewritten = JSON.parse(serializeConfig(doc));
  assert.deepEqual(rewritten.experimentalFeature, { enabled: true });
  assert.equal(rewritten.general.futureGeneralKey, 42);
  assert.equal(rewritten.desktop.futureDesktopKey, "keep");
  assert.deepEqual(rewritten.mobile.futureMobileKey, ["a", "b"]);
  assert.equal(rewritten.general.theme, "light");
});

test("profile resolution follows config[p][k] ?? config.general[k] ?? DEFAULTS[p][k] and ignores single invalid values", () => {
  const p = parseConfigText(JSON.stringify({
    version: 1,
    general: {
      theme: "dark",
      fontSize: 17,
      weekStart: "bogus-day", // invalid -> ignored, falls back to "monday"
    },
    desktop: {
      fontSize: 13,
      lineNumbers: "not-a-bool", // invalid -> ignored, falls back to desktop default true
    },
    mobile: {
      // fontSize omitted -> inherits general.fontSize (17)
      lineNumbers: true,
    },
  }));
  assert.equal(p.ok, true);
  assert.equal(resolveSetting(p, "theme", "desktop"), "dark");
  assert.equal(resolveSetting(p, "theme", "mobile"), "dark");
  assert.equal(resolveSetting(p, "weekStart", "desktop"), "monday", "invalid enum falls back to default");
  assert.equal(resolveSetting(p, "fontSize", "desktop"), 13, "desktop override wins");
  assert.equal(resolveSetting(p, "fontSize", "mobile"), 17, "mobile inherits general fallback when omitted");
  assert.equal(resolveSetting(p, "lineNumbers", "desktop"), true, "invalid bool falls back to desktop default");
  assert.equal(resolveSetting(p, "lineNumbers", "mobile"), true, "valid mobile override applies");
});

test("corrupt JSON fails safely without crashing and pauses GitHub auto-sync syntax guard", () => {
  const bad = parseConfigText("{ version: 1, broken");
  assert.equal(bad.ok, false);
  assert.match(bad.error, /Invalid JSON/i);
  assert.equal(hasStagedSyntaxError([{ name: CONFIG_FILE, content: "{ broken" }]), true);
  assert.equal(hasStagedSyntaxError([{ name: CONFIG_FILE, content: defaultConfigText() }]), false);
});

/* ----------------------------------------------------- hardware detection */
test("detectDeviceProfile uses pointer/hover hardware capabilities, never window.innerWidth, and watches live switches", () => {
  // Touch phone: pointer coarse + hover none -> mobile
  assert.equal(detectDeviceProfile({
    matchMedia: makeMatchMedia({ "(pointer: coarse)": true, "(hover: none)": true, "(pointer: fine)": false }),
    screen: { width: 390, height: 844 },
  }), "mobile");

  // Desktop laptop tiled narrow (even with small window, pointer is fine) -> desktop
  assert.equal(detectDeviceProfile({
    matchMedia: makeMatchMedia({ "(pointer: coarse)": false, "(hover: none)": false, "(pointer: fine)": true }),
    screen: { width: 640, height: 480 },
  }), "desktop");

  // Small screen without fine pointer -> mobile
  assert.equal(detectDeviceProfile({
    matchMedia: makeMatchMedia({ "(pointer: coarse)": false, "(hover: none)": false, "(pointer: fine)": false }),
    screen: { width: 600, height: 900 },
  }), "mobile");

  // Tablet docked to keyboard/trackpad switches live from mobile -> desktop
  const mm = makeMatchMedia({ "(pointer: coarse)": true, "(hover: none)": true, "(pointer: fine)": false });
  const events = [];
  const off = watchDeviceProfile((p) => events.push(p), { matchMedia: mm, screen: { width: 1024, height: 768 } });
  mm.trigger("(pointer: coarse)", false);
  mm.trigger("(hover: none)", false);
  mm.trigger("(pointer: fine)", true);
  assert.deepEqual(events, ["desktop"]);
  off();
});

/* ----------------------------------------------------- legacy migration */
test("migrateLegacyLocalStorage migrates general, active profile, and desktop shortcuts, then removes legacy keys", () => {
  const ls = makeMemoryStorage();
  ls.setItem("wedger_theme", "dark");
  ls.setItem("wedger_auto_save", "0");
  ls.setItem("wedger_restore_tabs", "0");
  ls.setItem("wedger_default_commodity", "€");
  ls.setItem("wedger_number_grouping", "international");
  ls.setItem("wedger_week_start", "sunday");
  ls.setItem("wedger_font_size", "17");
  ls.setItem("wedger_default_view", "raw");
  ls.setItem("wedger_line_numbers", "1");
  ls.setItem("wedger_shortcuts_v1", JSON.stringify({ v: 1, bindings: { newFile: "Mod+Alt+KeyB", openHelp: null } }));
  // Device-local keys must remain untouched!
  ls.setItem("wedger_gh_sync_mode", "manual");

  const res = migrateLegacyLocalStorage(ls, { profile: "mobile", mac: false });
  assert.equal(res.migrated, true);
  assert.equal(res.config.general.theme, "dark");
  assert.equal(res.config.general.autoSave, false);
  assert.equal(res.config.general.restoreTabs, false);
  assert.equal(res.config.general.defaultCommodity, "€");
  assert.equal(res.config.general.numberGrouping, "international");
  assert.equal(res.config.general.weekStart, "sunday");
  // Profile keys went to mobile (detected profile); desktop kept defaults
  assert.equal(res.config.mobile.fontSize, 17);
  assert.equal(res.config.mobile.defaultView, "raw");
  assert.equal(res.config.mobile.lineNumbers, true);
  assert.equal(res.config.desktop.fontSize, 14);
  // Shortcuts went to desktop.shortcuts with non-default overrides only
  assert.deepEqual(res.config.desktop.shortcuts, { newFile: "Mod+Alt+KeyB", openHelp: null });
  // Legacy keys removed; device-local keys untouched
  assert.equal(ls.getItem("wedger_theme"), null);
  assert.equal(ls.getItem("wedger_shortcuts_v1"), null);
  assert.equal(ls.getItem("wedger_gh_sync_mode"), "manual");
});

/* ----------------------------------------------------- protection guards */
test("paths, icons, engine VFS, workspace index, and welcome.js enforce wedger.config rules", () => {
  assert.equal(isConfigFile("wedger.config"), true);
  assert.equal(isConfigFile("Wedger.Config"), true);
  assert.equal(isConfigFile("sub/wedger.config"), false);

  // Reserved against creating/renaming/moving files or folders
  assert.ok(validatePath("wedger.config"));
  assert.ok(validatePath("WEDGER.CONFIG"));
  assert.ok(validatePath("sub/wedger.config"));
  assert.ok(validateFolderPath("wedger.config"));
  assert.ok(validateFolderPath("Wedger.Config/nested"));
  assert.equal(validatePath("wedger.config", { allowConfigFile: true }), null);

  // File icon resolves cleanly
  assert.equal(fileIconPath("wedger.config"), "icons/settings.svg");
  assert.equal(fileIconForName("wedger.config").known, true);

  // Engine VFS refuses wedger.config
  engine.setFile("wedger.config", defaultConfigText());
  assert.equal(engine.mirroredNames.includes("wedger.config"), false);

  // WorkspaceIndex ignores wedger.config
  const idx = new WorkspaceIndex();
  const ctx = idx.collectJournalContext({
    files: new Map([["wedger.config", defaultConfigText()], ["a.journal", "2026-01-01 Coffee\n  expenses:food  $5\n  assets:cash\n"]]),
  });
  assert.deepEqual(ctx.accounts, ["expenses:food", "assets:cash"]);

  // Welcome isExistingUser() ignores default wedger.config in host.files AND localStorage
  const ls = makeMemoryStorage();
  ls.setItem(StorageManager.keyFor(CONFIG_FILE, "guest"), JSON.stringify({ content: defaultConfigText() }));
  const fakeGuestHost = {
    files: { list: () => [{ name: CONFIG_FILE }] },
    auth: { user: null, guestFiles: () => [{ name: CONFIG_FILE }] },
  };
  assert.equal(isExistingUser(fakeGuestHost, { storage: ls, session: makeMemoryStorage() }), false);

  // Adding a real journal flips isExistingUser() to true
  ls.setItem(StorageManager.keyFor("books.journal", "guest"), JSON.stringify({ content: "" }));
  assert.equal(isExistingUser(fakeGuestHost, { storage: ls, session: makeMemoryStorage() }), true);
});

/* ----------------------------------------------------- 3-way JSON merge */
test("mergeConfigTexts auto-merges disjoint edits across sections & shortcuts, and flags same-key conflicts or bad JSON", () => {
  const base = defaultConfigText();

  // Disjoint: phone changed mobile.fontSize + general.weekStart; laptop changed desktop.lineNumbers + desktop.shortcuts.newFile
  const localObj = defaultConfigObject();
  localObj.mobile.fontSize = 18;
  localObj.general.weekStart = "sunday";
  localObj.desktop.shortcuts.openHelp = null;

  const remoteObj = defaultConfigObject();
  remoteObj.desktop.lineNumbers = false;
  remoteObj.desktop.shortcuts.newFile = "Mod+Alt+KeyB";
  remoteObj.futureFlag = true;

  const okRes = mergeConfigTexts(base, serializeConfig(localObj), serializeConfig(remoteObj));
  assert.equal(okRes.ok, true);
  assert.equal(okRes.merged.mobile.fontSize, 18);
  assert.equal(okRes.merged.general.weekStart, "sunday");
  assert.equal(okRes.merged.desktop.lineNumbers, false);
  assert.deepEqual(okRes.merged.desktop.shortcuts, { newFile: "Mod+Alt+KeyB", openHelp: null });
  assert.equal(okRes.merged.futureFlag, true);

  // Same-key conflict: both changed general.theme differently
  const cLocal = defaultConfigObject();
  cLocal.general.theme = "dark";
  const cRemote = defaultConfigObject();
  cRemote.general.theme = "light";
  const conflictRes = mergeConfigTexts(base, serializeConfig(cLocal), serializeConfig(cRemote));
  assert.equal(conflictRes.ok, false);
  assert.equal(conflictRes.reason, "conflict");
  assert.deepEqual(conflictRes.conflicts, ["general.theme"]);

  // Invalid JSON on either side -> conflict
  const badRes = mergeConfigTexts(base, "{ bad json", serializeConfig(cRemote));
  assert.equal(badRes.ok, false);
  assert.equal(badRes.reason, "invalid-json");
});

/* ------------------------------------------- host + GitHub sync integration */
const env = await load();

test("host + GitHub sync: auto-create, carry-over, protection, corrupt safety, and 3-way merge", { skip: !env }, async () => {
  const prevFetch = globalThis.fetch;
  const prevLS = globalThis.localStorage;
  const prevSS = globalThis.sessionStorage;
  globalThis.localStorage = makeMemoryStorage();
  globalThis.sessionStorage = makeMemoryStorage();

  const { host } = await import("../assets/js/shell/host.js");
  const reloadedFiles = [];
  const fakeEditors = Object.assign(new Emitter(), {
    tabs: [],
    saveAllFiles: async () => true,
    flushAutoSavesSync() {},
    isFileDirty: () => false,
    hasParseError: () => false,
    reloadFile: (n) => reloadedFiles.push(n),
  });

  // 1) Guest boot auto-creates wedger.config without marking wedger_seen_user
  host.settings.init();
  host.bind(fakeEditors);
  host.init();
  assert.equal(host.files.exists(CONFIG_FILE), true, "guest workspace creates wedger.config by default");
  assert.equal(globalThis.localStorage.getItem("wedger_seen_user"), null, "auto-creating default wedger.config must not mark seen user");
  assert.equal(engine.mirroredNames.includes(CONFIG_FILE), false, "wedger.config must stay out of engine VFS");

  // 2) Protection guards refuse delete/rename/move/duplicate
  assert.throws(() => host.files.remove(CONFIG_FILE), /cannot be deleted/i);
  assert.throws(() => host.files.rename(CONFIG_FILE, "other.journal"), /cannot be renamed/i);
  assert.throws(() => host.files.duplicate(CONFIG_FILE), /cannot be duplicated/i);
  assert.equal(await host.actions.remove(CONFIG_FILE), false);
  assert.equal(await host.actions.rename(CONFIG_FILE), null);
  assert.equal(await host.actions.moveFile(CONFIG_FILE, "2026"), null);
  assert.equal(host.actions.duplicate(CONFIG_FILE), null);

  // 3) Corrupt JSON safety: falls back to defaults, never overwrites, refuses settings.set
  host.files.write(CONFIG_FILE, "{ broken json");
  assert.ok(host.settings.configError, "configError set on corrupt JSON");
  assert.equal(host.settings.get("theme"), "system", "falls back to default in memory");
  const blocked = host.settings.set("theme", "dark");
  assert.equal(blocked.ok, false);
  assert.equal(host.files.get(CONFIG_FILE).content, "{ broken json", "corrupt file is never overwritten");

  // Recover via explicit resetAll
  host.settings.resetAll();
  assert.equal(host.settings.configError, null);
  assert.equal(host.files.exists(CONFIG_FILE), true);

  // Customize guest config before connecting to a GitHub repo that has NO wedger.config
  host.settings.set("theme", "dark");
  host.settings.set("fontSize", 18, { profile: "mobile" });
  assert.equal(host.settings.get("fontSize", { profile: "desktop" }), 14);
  assert.equal(host.settings.get("fontSize", { profile: "mobile" }), 18);
  // Desktop live CSS font-size stays 14px when editing mobile profile!
  assert.equal(document.documentElement.style.getPropertyValue("--base-font-size"), "14px");

  // 4) Connect to GitHub repo WITHOUT wedger.config -> carries over guest wedger.config, excludes from guestFiles()
  let remoteHead = "gh-h1";
  const remoteTree = new Map([
    ["ledger.journal", { sha: gitBlobSha("2026-01-01 Init\n"), content: "2026-01-01 Init\n" }],
    ["sub/wedger.config", { sha: gitBlobSha("{}"), content: "{}" }], // nested must NEVER sync!
  ]);
  let counter = 1;
  globalThis.fetch = async (url, opts = {}) => {
    const method = opts.method || "GET";
    if (url.endsWith("/repos/alice/books")) {
      return jsonRes(200, { owner: { login: "alice" }, name: "books", full_name: "alice/books", private: true, default_branch: "main", html_url: "https://github.com/alice/books", permissions: { push: true } });
    }
    if (url.endsWith("/git/ref/heads/main") && method === "GET") {
      return jsonRes(200, { ref: "refs/heads/main", object: { sha: remoteHead } });
    }
    if (url.includes("/git/commits/") && method === "GET") {
      return jsonRes(200, { tree: { sha: `tree-${remoteHead}` } });
    }
    if (url.includes("/git/trees/") && method === "GET") {
      const tree = [...remoteTree.entries()].map(([path, v]) => ({ path, type: "blob", mode: "100644", sha: v.sha }));
      return jsonRes(200, { tree });
    }
    if (url.includes("/git/blobs/") && method === "GET") {
      const sha = url.split("/").pop();
      for (const v of remoteTree.values()) {
        if (v.sha === sha) return jsonRes(200, { encoding: "base64", content: encodeBase64Utf8(v.content) });
      }
      return jsonRes(404, { message: "Not found" });
    }
    if (url.endsWith("/git/blobs") && method === "POST") {
      const body = JSON.parse(opts.body);
      const text = Buffer.from(body.content, "base64").toString("utf8");
      const sha = gitBlobSha(text);
      remoteTree.set(`__blob_${sha}`, { sha, content: text });
      return jsonRes(201, { sha });
    }
    if (url.endsWith("/git/trees") && method === "POST") {
      const body = JSON.parse(opts.body);
      for (const entry of body.tree) {
        if (entry.sha === null) remoteTree.delete(entry.path);
        else {
          const blob = remoteTree.get(`__blob_${entry.sha}`);
          remoteTree.set(entry.path, { sha: entry.sha, content: blob?.content ?? "" });
        }
      }
      for (const k of [...remoteTree.keys()]) if (k.startsWith("__blob_")) remoteTree.delete(k);
      return jsonRes(201, { sha: `tree-next-${++counter}` });
    }
    if (url.endsWith("/git/commits") && method === "POST") return jsonRes(201, { sha: `gh-c${counter}` });
    if (url.endsWith("/git/refs/heads/main") && method === "PATCH") {
      remoteHead = JSON.parse(opts.body).sha;
      return jsonRes(200, { object: { sha: remoteHead } });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };

  try {
    await host.auth.connectGitHub({
      token: "github_pat_test",
      user: { login: "alice", name: "Alice" },
      owner: "alice",
      repoName: "books",
      branch: "main",
      folder: "",
    });
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(host.files.exists("sub/wedger.config"), false, "nested wedger.config is never synced");
    assert.equal(host.files.exists(CONFIG_FILE), true, "guest wedger.config carried over when remote lacked it");
    assert.equal(host.settings.get("theme"), "dark", "carried-over guest theme applied");
    assert.equal(host.settings.get("fontSize", { profile: "mobile" }), 18, "carried-over mobile fontSize preserved");
    assert.equal(host.auth.guestFiles().some((f) => isConfigFile(f.name)), false, "guestFiles() excludes wedger.config");
    assert.deepEqual(host.auth.importGuestFiles([CONFIG_FILE]), [], "importGuestFiles() never imports wedger.config");

    // Push carried-over wedger.config to GitHub (establishes base snapshot)
    const pushRes = await host.sync.flush();
    assert.equal(pushRes.ok, true);
    assert.equal(host.sync.pending, 0);
    assert.equal(remoteTree.has(CONFIG_FILE), true);

    // 5) Disjoint edits on two devices -> automatic 3-way field-level merge!
    // Local edits desktop.lineNumbers = false
    host.settings.set("lineNumbers", false, { profile: "desktop" });
    // Remote edits mobile.fontSize = 19
    const remoteCfgObj = JSON.parse(remoteTree.get(CONFIG_FILE).content);
    remoteCfgObj.mobile.fontSize = 19;
    const remoteCfgText = serializeConfig(remoteCfgObj);
    remoteHead = "gh-disjoint";
    remoteTree.set(CONFIG_FILE, { sha: gitBlobSha(remoteCfgText), content: remoteCfgText });

    await host.sync.syncAll();
    assert.equal(host.sync.conflicts.length, 0, "disjoint wedger.config edits auto-merge without conflict");
    assert.equal(host.sync.pending, 1, "merged wedger.config stays staged for next push");
    assert.equal(host.settings.get("lineNumbers", { profile: "desktop" }), false, "local edit kept");
    assert.equal(host.settings.get("fontSize", { profile: "mobile" }), 19, "remote edit merged and applied live");

    await host.sync.flush();
    assert.equal(host.sync.pending, 0);

    // 6) Same-key conflict -> surfaces normal conflict and forbids "Keep both"
    host.settings.set("theme", "light");
    const conflictRemoteObj = JSON.parse(remoteTree.get(CONFIG_FILE).content);
    conflictRemoteObj.general.theme = "system";
    const conflictRemoteText = serializeConfig(conflictRemoteObj);
    remoteHead = "gh-conflict-theme";
    remoteTree.set(CONFIG_FILE, { sha: gitBlobSha(conflictRemoteText), content: conflictRemoteText });

    await host.sync.syncAll();
    assert.equal(host.sync.conflicts.length, 1);
    assert.equal(host.sync.conflicts[0].name, CONFIG_FILE);
    assert.equal(await host.sync.resolveConflict(CONFIG_FILE, "both"), false, "Keep both is forbidden for wedger.config");
    assert.equal(await host.sync.resolveConflict(CONFIG_FILE, "remote"), true);
    assert.equal(host.sync.conflicts.length, 0);
    assert.equal(host.settings.get("theme"), "system", "Use GitHub applies remote wedger.config live");
  } finally {
    host.sync.reset();
    GitHubSync.logout();
    StorageManager.setUser("guest");
    globalThis.fetch = prevFetch;
    globalThis.localStorage = prevLS;
    globalThis.sessionStorage = prevSS;
  }
});

test("sidebar.js disables drag/F2 on wedger.config and limits its menu to Open and Download", { skip: !env }, async () => {
  const { initSidebar } = await import("../assets/js/shell/sidebar.js");
  document.body.innerHTML = `
    <aside id="sidebar-left">
      <button id="slide-btn"></button>
      <nav class="sidebar__nav">
        <div class="sidebar__section-head">
          <button id="files-dropdown-btn" aria-expanded="true"></button>
          <button id="new-file-btn"></button>
          <button id="new-folder-btn"></button>
          <button id="collapse-folders-btn"></button>
        </div>
        <ul id="files-list"></ul>
      </nav>
      <button id="cloud-sync-btn"></button>
      <div id="user-profile-container" hidden><button id="user-avatar-btn"><span id="user-avatar"></span><span id="user-name"></span><span id="user-email"></span><span id="user-sync-badge"></span></button></div>
      <button id="settings-btn"></button>
    </aside>
    <div id="workbench"><button id="show-sidebar-btn" hidden></button></div>
  `;

  const menus = [];
  const fakeHost = {
    files: Object.assign(new Emitter(), {
      list: () => [{ name: "books.journal" }, { name: CONFIG_FILE }],
      folders: () => [],
      exists: (n) => n === "books.journal" || n === CONFIG_FILE,
    }),
    sync: Object.assign(new Emitter(), { statusOf: () => "local", errorOf: () => null, loading: false, loadError: null, conflicts: [], pending: 0 }),
    auth: Object.assign(new Emitter(), { user: null, repo: null }),
    actions: { newFile() {}, export() {}, remove() {}, duplicate() {}, moveFileDialog() {} },
    dialogs: { menu(_anchor, items) { menus.push(items); } },
    open() {},
    bindSidebar() {},
    notify() {},
  };
  const fakeEditors = Object.assign(new Emitter(), { active: null });
  initSidebar({ host: fakeHost, editors: fakeEditors });

  const cfgLi = document.querySelector('#files-list .sidebar__file[data-name="wedger.config"]');
  assert.ok(cfgLi, "wedger.config is listed in sidebar Files");
  assert.equal(cfgLi.getAttribute("draggable"), "false", "wedger.config is not draggable");

  // Pressing F2 on wedger.config does not start inline rename
  cfgLi.querySelector(".sidebar__row").dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true }));
  assert.equal(document.querySelector("#files-list .sidebar__inline-input"), null);

  // Opening its menu shows ONLY Open and Download
  cfgLi.querySelector(".sidebar__file-menu").click();
  assert.deepEqual(menus.at(-1).map((i) => i.label), ["Open", "Download"]);

  // Normal file still gets full menu
  const jLi = document.querySelector('#files-list .sidebar__file[data-name="books.journal"]');
  assert.equal(jLi.getAttribute("draggable"), "true");
  jLi.querySelector(".sidebar__file-menu").click();
  assert.ok(menus.at(-1).some((i) => i.label === "Delete"));
  assert.ok(menus.at(-1).some((i) => i.label === "Rename"));
});

test("validateConfigText reports syntax errors, invalid values, and clean configs", () => {
  assert.deepEqual(validateConfigText(defaultConfigText()), { ok: true, error: null, warnings: [] });
  const badJson = validateConfigText("{ broken");
  assert.equal(badJson.ok, false);
  assert.match(badJson.error, /Invalid JSON/i);
  const badVals = validateConfigText(JSON.stringify({
    version: 1,
    general: { theme: "neon", autoSave: "yes" },
    desktop: { fontSize: 99, shortcuts: "nope" },
    mobile: "not-an-object",
  }));
  assert.equal(badVals.ok, true);
  assert.deepEqual(badVals.warnings, [
    "mobile (expected an object)",
    "general.autoSave",
    "general.theme",
    "desktop.fontSize",
    "desktop.shortcuts (expected an object)",
  ]);
});
