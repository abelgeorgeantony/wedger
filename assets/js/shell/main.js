/* main.js — bootstrap. Order matters: settings -> manifest -> host (files, sign-in) -> editors -> sidebar -> tabs.
 * The accounting engine downloads in the background; the shell is usable straight away. */
import { registry, assets } from "./registry.js";
import { host } from "./host.js";
import { engine } from "./engine.js";
import { editors } from "./editor-service.js";
import { initSidebar } from "./sidebar.js";
import { shortcuts } from "./keyboard-shortcuts.js";
import { fileUri, parseUri } from "./core.js";
import { isJournalExt, isJournalSyntaxExt } from "./paths.js";
import { installSampleWorkspace } from "./sample-workspace.js";
import { offline } from "./offline.js";
import { mountGameOfLife } from "./game-of-life.js";

const $ = (id) => document.getElementById(id);
const TABS_KEY = "wedger_open_tabs";
const BOOT_ENGINE_WAIT_MS = 8000;

function dismissOverlay(overlay) {
  if (!overlay || overlay.hidden) return;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches) {
    overlay.hidden = true;
    return;
  }
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    clearTimeout(fallback);
    overlay.removeEventListener("transitionend", onEnd);
    overlay.hidden = true;
    overlay.classList.remove("is-leaving");
  };
  const onEnd = (e) => {
    if (e.target === overlay && e.propertyName === "opacity") finish();
  };
  const fallback = setTimeout(finish, 220);
  overlay.addEventListener("transitionend", onEnd);
  overlay.classList.add("is-leaving");
}

function tabOptionsMenu() {
  const hasTabs = editors.tabs.length > 0;
  const closeKeys = shortcuts.get("closeTab");                  // read when the menu opens, so it is never stale
  host.dialogs.menu($("file-tab-options-btn"), [
    { label: "Close tab", shortcut: closeKeys ? shortcuts.label(closeKeys) : null, disabled: !hasTabs, onSelect: () => editors.activeId && editors.close(editors.activeId) },
    { label: "Close other tabs", disabled: editors.tabs.length < 2, onSelect: () => editors.closeWhere((t) => t.id !== editors.activeId) },
    { label: "Close all tabs", disabled: !hasTabs, onSelect: () => editors.closeWhere(() => true) },
    { separator: true },
    { label: "Move tab left", disabled: !hasTabs || editors.tabs[0]?.id === editors.activeId, onSelect: () => editors.activeId && editors.moveBy(editors.activeId, -1) },
    { label: "Move tab right", disabled: !hasTabs || editors.tabs[editors.tabs.length - 1]?.id === editors.activeId, onSelect: () => editors.activeId && editors.moveBy(editors.activeId, 1) },
    { separator: true },
    { label: "Open Welcome", onSelect: () => host.open("wedger:welcome") },
    { label: "Open Help", onSelect: () => host.open("wedger:help") },
    { separator: true },
    {
      label: offline.refreshing ? "Reloading resources…" : "Reload resources",
      disabled: offline.refreshing,
      onSelect: () => offline.reloadAll({ engine, registry, assets, editors, host }),
    },
  ]);
}

/* ---- keyboard shortcuts: one listener, real commands, each safe to fire when it doesn't apply ---- */
function initShortcuts() {
  const view = () => editors.active?.instance ?? null;
  shortcuts.attach({
    save: { run: () => editors.saveActive() },                                   // always handled, so the browser's own "save page" never pops up
    focusSearch: { isEnabled: () => view()?.canFocusSearch?.() === true, run: () => view().focusSearch() },
    addTransaction: { isEnabled: () => view()?.canAddTransaction?.() === true, run: () => view().addTransaction() },
    newFile: { run: () => host.open("wedger:create-file") },
    nextTab: { isEnabled: () => editors.tabs.length > 1, run: () => editors.activateRelative(1) },
    prevTab: { isEnabled: () => editors.tabs.length > 1, run: () => editors.activateRelative(-1) },
    closeTab: { isEnabled: () => !!editors.activeId, run: () => editors.close(editors.activeId) },   // asks first when there are unsaved changes
    openSettings: { run: () => host.open("wedger:settings") },
    openHelp: { run: () => host.open("wedger:help") },
    toggleView: { isEnabled: () => view()?.canToggleView?.() === true, run: () => view().toggleView() },
    githubCommit: {
      isEnabled: () => host.auth.provider === "github" && !!host.auth.user,
      run: async () => {
        if (host.auth.expired) {
          host.open("wedger:cloud-sync");
          host.notify("Your GitHub token expired. Reconnect in GitHub sync to commit & push.", "error");
          return;
        }
        if (host.sync.conflicts.length) {
          host.open("wedger:cloud-sync");
          host.notify("Resolve GitHub sync conflicts first.", "error");
          return;
        }
        const savedAll = await editors.saveAllFiles();
        if (!savedAll) {
          host.notify("Couldn't save one or more open files. Fix the issue before committing to GitHub.", "error");
          return;
        }
        if (!host.sync.pending) {
          await host.sync.checkRemoteUpdates({ force: false });
          return;
        }
        const res = await host.sync.commitAndPush({ skipSave: true });
        if (res?.ok) {
          if (res.created === false) host.notify("Already up to date with GitHub.", "info");
          else host.notify(`Committed${res.commitSha ? ` ${res.commitSha.slice(0, 7)}` : ""} and pushed to GitHub.`, "ok");
        }
      },
    },
  });
  shortcuts.init();
}

/* ---- remember which tabs were open, so a reload puts you back where you were ---- */
function saveTabs() {
  try {
    const open = editors.tabs.map((t) => t.uri);
    localStorage.setItem(TABS_KEY, JSON.stringify({ open, active: editors.active?.uri ?? null }));
  } catch { /* storage blocked */ }
}

async function restoreTabs() {
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(TABS_KEY) ?? "null"); } catch { /* ignore */ }
  const valid = (uri) => {
    const { scheme, path } = parseUri(uri);
    return scheme === "wedger" ? !!registry.resolve(uri) : scheme === "file" && host.files.exists(path);
  };
  const rawOpen = Array.isArray(saved?.open) ? saved.open : [];
  const seen = new Set();
  const uris = [];
  if (host.settings.get("restoreTabs")) {
    for (const raw of rawOpen) {
      if (typeof raw !== "string") continue;
      if (seen.has(raw) || !valid(raw)) continue;
      seen.add(raw);
      uris.push(raw);
    }
  }
  if (!uris.length) { await editors.open("wedger:welcome"); return; }
  const activeUri = typeof saved?.active === "string" ? saved.active : null;
  const targetActive = activeUri && valid(activeUri) ? activeUri : uris[0];
  // Tabs are added synchronously in saved order and mount in parallel; only the target active tab starts active
  // so hidden .journal tabs stay lazy instead of queueing ahead of the active tab on engine.#chain.
  await Promise.all(uris.map((uri) => editors.open(uri, { focus: uri === targetActive, autoFocus: false })));
}

async function boot() {
  const overlay = $("loading-overlay");
  try {
    host.settings.init();
    offline.init({ engine });
    $("loading-details").textContent = "Loading the file viewer…";
    await registry.load();

    host.init();                                      // files, sign-in, file mirror
    engine.init().catch(() => { /* surfaced inside journal views and reports, with a Retry */ });

    editors.init({ tabs: $("file-tabs"), menuBar: $("file-menu-bar"), area: $("editor-area"), empty: $("editor-empty") }, host);
    host.bind(editors);
    initShortcuts();

    // Keep open tabs truthful when files are renamed, deleted, or swapped out by a sign-in / sign-out.
    host.files.on("changed", (ev) => {
      if (ev.kind === "rename") {
        const [oldUri, newUri] = [fileUri(ev.oldName), fileUri(ev.name)];
        const tab = editors.tabs.find((t) => t.uri === oldUri);
        editors.retarget(oldUri, newUri, ev.name);
        // Renaming across kinds (e.g. work.journal -> work.timeclock, or bank.csv <-> bank.journal) needs a fresh viewer: save, close, reopen.
        const wanted = registry.resolve(newUri);
        const crossedJournal = isJournalExt(ev.oldName) !== isJournalExt(ev.name)
          || isJournalSyntaxExt(ev.oldName) !== isJournalSyntaxExt(ev.name);
        if (tab && wanted && (tab.contrib?.viewType !== wanted.viewType || crossedJournal)) {
          const focus = editors.activeId === tab.id;
          const tabIndex = editors.tabs.indexOf(tab);
          Promise.resolve(tab.instance?.save?.())
            .then(async (saved) => {
              if (saved === false) {
                host.notify("Couldn't save unsaved edits before switching viewers. Save the file, then reopen it.", "error");
                return;
              }
              await editors.close(tab.id, { force: true });
              const reopened = await editors.open(newUri, { focus });
              if (tabIndex >= 0 && reopened) editors.move(reopened.id, Math.min(tabIndex, editors.tabs.length - 1));
            })
            .catch((err) => {
              host.notify(err?.message || "Couldn't save unsaved edits before switching viewers.", "error");
            });
        }
      }
      if (ev.kind === "remove") editors.closeByUri(fileUri(ev.name));
      if (ev.kind === "reload") {
        for (const t of [...editors.tabs]) {
          const { scheme, path } = parseUri(t.uri);
          if (scheme !== "file") continue;
          if (ev.workspaceChanged) editors.close(t.id, { force: true, discard: true });
          else if (!host.files.exists(path)) editors.close(t.id, { force: true });
        }
      }
    });

    initSidebar({ host, editors });
    $("file-tab-options-btn").addEventListener("click", tabOptionsMenu);
    mountGameOfLife($("editor-empty"));

    await restoreTabs();
    try {
      const qs = new URLSearchParams(location.search);
      if (qs.get("demo") === "1") {
        await installSampleWorkspace(host);
        qs.delete("demo");
        const nextUrl = `${location.pathname}${qs.toString() ? `?${qs}` : ""}${location.hash}`;
        history.replaceState?.(null, "", nextUrl);
      }
    } catch { /* ignore demo query errors */ }
    editors.on("opened", saveTabs);
    editors.on("activechange", saveTabs);
    editors.on("closed", saveTabs);
    editors.on("reordered", saveTabs);
    saveTabs();

    // Don't lose unsaved raw edits — or forget uncommitted GitHub changes — on an accidental close/reload.
    window.addEventListener("beforeunload", (e) => {
      editors.flushAutoSavesSync();
      const hasUnsavedTabs = editors.hasUnsavedTabs();
      const hasUncommittedGitHub = host.auth.provider === "github"
        && host.settings.get("githubWarnOnClose")
        && (host.sync.pending > 0 || host.sync.conflicts.length > 0);
      if (hasUnsavedTabs || hasUncommittedGitHub) { e.preventDefault(); e.returnValue = ""; }
    });

    const activeReady = editors.active?.instance?.whenInitialReady;
    if (typeof activeReady === "function") {
      const details = $("loading-details");
      let settled = false;
      const offProgress = engine.on("progress", (msg) => {
        if (!settled && msg && details) details.textContent = msg;
      });
      let readyP;
      try { readyP = Promise.resolve(activeReady()).catch(() => {}); }
      catch { readyP = Promise.resolve(); }
      readyP.then(() => { settled = true; });
      // Only show the engine-loading status copy if the active tab actually waits past an immediate settle
      // (so .journal Raw, .csv, .rules, .prices, and journal-free Activity never flash "Loading the accounting engine…").
      Promise.resolve().then(() => Promise.resolve()).then(() => {
        if (!settled && details) {
          details.textContent = engine.progress || (engine.ready ? "Reading your journal…" : "Loading the accounting engine…");
        }
      });
      let timer = null;
      try {
        await Promise.race([
          readyP,
          new Promise((resolve) => { timer = setTimeout(resolve, BOOT_ENGINE_WAIT_MS); }),
        ]);
      } finally {
        settled = true;
        if (timer != null) clearTimeout(timer);
        offProgress();
      }
    }

    if (host.auth.provider === "github" && host.auth.expired) {
      host.notify("Your GitHub token expired, but your local files are safe. Open GitHub sync to reconnect.", "error", 6500);
    } else if (host.auth.provider === "github" && host.sync.restoredPendingCount > 0) {
      const n = host.sync.restoredPendingCount;
      host.notify(`${n} uncommitted ${n === 1 ? "change" : "changes"} restored from your last session. Open GitHub sync to commit & push.`, "info", 5500);
    }

    dismissOverlay(overlay);
  } catch (err) {
    console.error(err);
    overlay.classList.add("is-error");
    $("loading-details").textContent = `Wedger couldn't start: ${err.message} Make sure you're serving the site over http (not file://).`;
    $("loading-retry").hidden = false;
  }
}

$("loading-retry")?.addEventListener("click", () => location.reload());
boot();

