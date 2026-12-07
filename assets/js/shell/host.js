/* host.js — the Host API.
 *
 * The ONLY surface special files and renderers talk to. It is backed by the
 * real thing: localStorage (via storage.js) for files, Google Identity
 * Services + the Drive API for sign-in and sync, and the hledger WASM engine
 * for everything accounting. Special files never import any of those.
 */
import { Emitter, extOf } from "./core.js";
import { assets } from "./registry.js";
import * as overlays from "./overlays.js";
import { engine } from "./engine.js";
import { shortcuts } from "./keyboard-shortcuts.js";
import { StorageManager } from "../storage.js";
import { inputFormatOf } from "./time-format.js";
import { timeReportNotes } from "./time-report-notes.js";

/* ------------------------------------------------------------------ settings */
const SCHEMA = {
  theme: { key: "wedger_theme", type: "string", default: "system", options: ["system", "light", "dark"] },
  fontSize: { key: "wedger_font_size", type: "number", default: 14, min: 11, max: 20 },
  defaultView: { key: "wedger_default_view", type: "string", default: "rendered", options: ["rendered", "raw"] },
  lineNumbers: { key: "wedger_line_numbers", type: "bool", default: true },
  autoSave: { key: "wedger_auto_save", type: "bool", default: true },
  numberGrouping: { key: "wedger_number_grouping", type: "string", default: "auto", options: ["auto", "indian", "international", "none"] },
  defaultCommodity: { key: "wedger_default_commodity", type: "string", default: "" },
  restoreTabs: { key: "wedger_restore_tabs", type: "bool", default: true },
  weekStart: { key: "wedger_week_start", type: "string", default: "monday", options: ["monday", "sunday"] },
  // Lives on the Google settings page, not the Settings page: it only means something when signed in.
  syncAuto: { key: "wedger_sync_auto", type: "bool", default: true },
};
const defaultOf = (def) => (typeof def.default === "function" ? def.default() : def.default);

class Settings extends Emitter {
  #values = {};
  init() {
    for (const [name, def] of Object.entries(SCHEMA)) {
      let raw = null;
      try { raw = localStorage.getItem(def.key); } catch { /* storage blocked */ }
      if (name === "theme" && raw == null) raw = this.#legacyTheme();
      this.#values[name] = raw == null ? defaultOf(def) : this.#parse(def, raw);
      this.#apply(name);
    }
    // "System" follows the OS live: switching it at sunset repaints the app without a reload.
    const watch = globalThis.matchMedia?.("(prefers-color-scheme: dark)");
    watch?.addEventListener?.("change", () => { if (this.#values.theme === "system") this.#apply("theme"); });
  }
  /** Before there was a Theme setting there was a Dark mode switch ("1" / "0"). Keep what people chose. */
  #legacyTheme() {
    try {
      const old = localStorage.getItem("wedger_dark_mode");
      return old == null ? null : old === "1" ? "dark" : "light";
    } catch { return null; }
  }
  #parse(def, raw) {
    if (def.type === "bool") return raw === "1";
    if (def.type === "number") {
      const n = Number(raw);
      return Number.isFinite(n) ? Math.min(def.max, Math.max(def.min, Math.round(n))) : defaultOf(def);
    }
    return def.options && !def.options.includes(raw) ? defaultOf(def) : raw;
  }
  #apply(name) {
    const v = this.#values[name];
    if (name === "theme") {
      const dark = v === "dark" || (v === "system" && !!globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches);
      document.documentElement.classList.toggle("dark-mode", dark);
    }
    if (name === "fontSize") document.documentElement.style.setProperty("--base-font-size", `${v}px`);
  }
  get(name) { return this.#values[name]; }
  schema(name) { return SCHEMA[name]; }
  set(name, value) {
    const def = SCHEMA[name];
    if (!def) throw new Error(`Unknown setting "${name}".`);
    if (def.type === "bool") value = Boolean(value);
    if (def.type === "number") {
      const n = Number(value);
      value = Number.isFinite(n) ? Math.min(def.max ?? Infinity, Math.max(def.min ?? -Infinity, Math.round(n))) : defaultOf(def);
    }
    if (def.type === "string" && def.options && !def.options.includes(value)) value = defaultOf(def);
    if (this.#values[name] === value) return;
    this.#values[name] = value;
    try { localStorage.setItem(def.key, def.type === "bool" ? (value ? "1" : "0") : String(value)); } catch { /* ignore */ }
    this.#apply(name);
    this.emit(name, value);
    this.emit("*", { name, value });
  }
  /** Back to defaults. Pass names to reset only some (the Settings page leaves out settings that live elsewhere). */
  reset(names = Object.keys(SCHEMA)) { for (const name of names) this.set(name, defaultOf(SCHEMA[name])); }
  onChange(name, fn) { return this.on(name, fn); }
}

/* --------------------------------------------------------------------- files */
const KNOWN_EXTS = [".journal", ".timeclock", ".timedot", ".csv", ".rules"];
const MAX_FILENAME = 100;

/** Builds `<base><suffix><ext>` truncated to MAX_FILENAME so duplicate/import names never exceed the length cap. */
function suffixedName(name, suffix, exists) {
  const ext = extOf(name);
  const rawBase = name.slice(0, name.length - ext.length);
  const fit = (tag) => {
    const maxBase = Math.max(1, MAX_FILENAME - ext.length - tag.length);
    return `${rawBase.slice(0, maxBase)}${tag}${ext}`;
  };
  let candidate = fit(suffix), n = 2;
  while (exists(candidate)) candidate = fit(`${suffix}-${n++}`);
  return candidate;
}

/** Files live in localStorage (per signed-in user, see storage.js) and are mirrored into the engine. */
class Files extends Emitter {
  #items = new Map();

  /** (Re)reads everything from this user's local store. */
  load({ silent = false } = {}) {
    this.#items.clear();
    for (const name of StorageManager.listLocalFiles()) {
      const meta = StorageManager.getLocalFileMetadata(name);
      if (!meta) continue;
      this.#items.set(name, {
        name,
        content: meta.content ?? "",
        modified: Date.parse(meta.modifiedTime) || 0,
        driveId: meta.driveId ?? null,
      });
    }
    if (!silent) this.emit("changed", { kind: "reload" });
  }

  list() {
    return [...this.#items.values()]
      .map(({ name, modified, driveId }) => ({ name, modified, driveId }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  contents() { return new Map([...this.#items].map(([name, f]) => [name, f.content])); }
  get(name) { const f = this.#items.get(name); return f ? { ...f } : null; }
  exists(name) { return this.#items.has(name); }

  /** Appends `fallbackExt` when no known extension is present. */
  normalize(raw, fallbackExt = ".journal") {
    const name = (raw ?? "").trim();
    if (!name) return "";
    return KNOWN_EXTS.some((e) => name.toLowerCase().endsWith(e)) ? name : `${name}${fallbackExt}`;
  }
  /** Returns an error message, or null when the name is acceptable. */
  validateName(name, { ignore = null } = {}) {
    if (!name) return "Filename cannot be empty.";
    if (/[\\/]/.test(name)) return "Filename cannot contain slashes.";
    if (/['":<>|?*]/.test(name)) return "Filename cannot contain quotes, colons, or any of < > | ? *.";
    if (name.startsWith(".")) return "Filename cannot start with a dot.";
    if (name.length > MAX_FILENAME) return "Filename is too long.";
    if (!KNOWN_EXTS.includes(extOf(name))) return `Use one of: ${KNOWN_EXTS.join(", ")}`;
    if (name !== ignore && this.#items.has(name)) return `A file named "${name}" already exists.`;
    return null;
  }

  #persist(name, content, forcedTime = null, meta = null) {
    try { StorageManager.saveLocalFile(name, content, forcedTime, meta); }
    catch (err) { throw new Error(err?.name === "QuotaExceededError" ? "This device's browser storage is full, so the file couldn't be saved." : `Couldn't save "${name}": ${err?.message ?? err}`); }
  }

  create(name, content = "") {
    const err = this.validateName(name);
    if (err) throw new Error(err);
    const now = Date.now();
    this.#persist(name, content, new Date(now).toISOString(), { driveId: null, syncedModifiedTime: null, dirty: true });
    this.#items.set(name, { name, content, modified: now, driveId: null });
    this.emit("changed", { kind: "create", name });
    return this.get(name);
  }
  write(name, content) {
    const f = this.#items.get(name);
    if (!f) throw new Error(`"${name}" was not found.`);
    if (f.content === content) return;
    const now = Date.now();
    this.#persist(name, content, new Date(now).toISOString());
    f.content = content; f.modified = now;
    this.emit("changed", { kind: "write", name });
  }
  rename(oldName, newName) {
    const f = this.#items.get(oldName);
    if (!f) throw new Error(`"${oldName}" was not found.`);
    const err = this.validateName(newName, { ignore: oldName });
    if (err) throw new Error(err);
    if (newName === oldName) return;
    const prevMeta = StorageManager.getLocalFileMetadata(oldName);
    const keepTime = prevMeta?.modifiedTime || (f.modified ? new Date(f.modified).toISOString() : new Date().toISOString());
    this.#persist(newName, f.content, keepTime, {
      driveId: f.driveId ?? prevMeta?.driveId ?? null,
      syncedModifiedTime: prevMeta?.syncedModifiedTime ?? null,
      dirty: prevMeta?.dirty ?? false,
    });
    StorageManager.deleteLocalFile(oldName);
    this.#items.delete(oldName);
    this.#items.set(newName, { ...f, name: newName, modified: Date.parse(keepTime) || f.modified });
    this.emit("changed", { kind: "rename", name: newName, oldName, driveId: f.driveId });
  }
  remove(name) {
    const f = this.#items.get(name);
    if (!f) return;
    StorageManager.deleteLocalFile(name);
    this.#items.delete(name);
    this.emit("changed", { kind: "remove", name, driveId: f.driveId });
  }
  duplicate(name) {
    const f = this.#items.get(name);
    if (!f) throw new Error(`"${name}" was not found.`);
    const copy = suffixedName(name, "-copy", (c) => this.#items.has(c));
    return this.create(copy, f.content);
  }

  /** Bookkeeping from the sync layer (Drive id, ...). Never touches content. */
  setMeta(name, patch) {
    const f = this.#items.get(name);
    if (!f) return;
    Object.assign(f, patch);
    this.emit("changed", { kind: "meta", name });
  }
  /** After a full Drive sync: re-read the local store (downloads landed there) and attach Drive ids. */
  reconcile(results) {
    this.load({ silent: true });
    for (const r of results) {
      const f = this.#items.get(r.name);
      if (f && r.id) f.driveId = r.id;
    }
    this.emit("changed", { kind: "reload" });
  }
}

/* ---------------------------------------------------------------------- auth */
const AUTH_ERRORS = {
  popup_closed: "Sign-in was cancelled.",
  popup_failed_to_open: "Your browser blocked the Google sign-in window. Allow pop-ups for this site and try again.",
  profile_unavailable: "Signed in, but Google didn't share your profile. Please try again.",
};

class Auth extends Emitter {
  #user = null;
  #interactive = false;

  get user() { return this.#user; }
  /** False while Google's sign-in script is still loading (or blocked). */
  get available() { return StorageManager.isReady; }

  init() {
    StorageManager.onError = (err) => {
      this.#interactive = false;
      overlays.toast(AUTH_ERRORS[err?.type] ?? "Couldn't sign in with Google. Please try again.", "error");
    };
    // Calls back immediately when a saved session is still valid, and again after each interactive sign-in.
    StorageManager.init((profile) => this.#adopt(profile));
  }

  #adopt(profile) {
    const announce = this.#interactive;
    this.#interactive = false;
    this.#user = { name: profile.name || profile.email, email: profile.email, picture: profile.picture || null };
    files.load();                       // the local store is now this user's
    this.emit("changed", this.#user);
    if (announce) overlays.toast(`Signed in as ${this.#user.email}`, "ok");
    sync.syncAll();
  }

  signIn() {
    this.#interactive = true;
    if (!StorageManager.promptLogin()) {
      this.#interactive = false;
      overlays.toast("Google sign-in is still loading, or your browser is blocking it. Try again in a moment.", "error");
    }
  }

  async signOut() {
    if (!this.#user) return true;
    const savedAll = editors?.saveAllFiles ? await editors.saveAllFiles() : true;
    const res = await sync.flush();
    if (!savedAll || !res.ok || sync.pending > 0) {
      const n = sync.pending;
      const discard = await overlays.confirm({
        title: "Some changes haven't synced to Drive",
        message: `${!savedAll ? "Some open tabs couldn't be saved. " : ""}${n ? `${n} ${n === 1 ? "change still hasn't" : "changes still haven't"} uploaded to Google Drive. ` : ""}Signing out removes the copies on this device, so unsynced changes will be permanently lost. Cancel to stay signed in and download a backup first.`,
        confirmLabel: "Sign out and discard", danger: true,
      });
      if (!discard) return false;
    }
    this.#becomeGuest("Logged out. Your files are still in Google Drive.");
    return true;
  }

  /** The token couldn't be renewed. Keep local copies safe if unsynced changes exist; otherwise clear local account data. */
  expire() {
    if (!this.#user) return;
    if (sync.pending > 0) {
      StorageManager.clearTokenOnly();
      overlays.toast("Your Google session expired, but you have unsynced local changes. Sign in again to upload them (nothing was deleted).", "error");
      sync.emit("changed");
      return;
    }
    this.#becomeGuest("Your Google session expired. Copies on this device were removed. Sign in again to bring them back from Drive.", "error");
  }

  guestFiles() { return StorageManager.listGuestFiles(); }

  /** Copies guest files into the signed-in account. Returns the names they ended up with. */
  importGuestFiles(names) {
    if (!this.#user) return [];
    const done = [];
    for (const name of names) {
      const g = this.guestFiles().find((f) => f.name === name);
      if (!g) continue;
      const target = files.exists(name) ? suffixedName(name, "-guest", (c) => files.exists(c)) : name;
      try {
        files.create(target, g.content);                // the normal sync queue uploads it to Drive
        StorageManager.deleteGuestFile(name);           // only removed after the copy is saved
        done.push(target);
      } catch (err) {
        overlays.toast(err.message, "error");           // guest copy stays, so nothing is lost
      }
    }
    return done;
  }

  #becomeGuest(message, tone = "info") {
    StorageManager.logout();
    this.#user = null;
    sync.reset();
    files.load();
    this.emit("changed", null);
    overlays.toast(message, tone);
  }
}

/* ---------------------------------------------------------------------- sync */
const is401 = (e) => /401/.test(e?.message ?? "");

/** Debounced upload queue + full Drive reconcile. Local files are always the working copy. */
class Sync extends Emitter {
  lastSync = null;
  syncing = false;
  #queue = new Set();               // names with content changes Drive hasn't seen yet
  #renames = new Map();             // name -> driveId needing a Drive rename
  #deletes = new Set();             // driveIds needing a Drive delete
  #inflightRenames = new Map();     // oldName -> newName for files renamed while saveToDrive is in flight
  #inflightDeleted = new Set();     // names deleted while saveToDrive is in flight
  #errors = new Map();              // name -> message
  #timer = null;
  #running = null;
  #reconciling = false;             // a full Drive sync is in flight (Drive ids aren't known yet)
  #reconcilePromise = null;
  loadError = null;                   // set when the full Drive load fails, cleared when it starts again
  get loading() { return this.#reconciling; }

  attach() {
    files.on("changed", (ev) => this.#onFile(ev));
    settings.onChange("syncAuto", (on) => { if (on && this.pending) this.#schedule(); this.emit("changed"); });
  }

  /** "local" (not signed in) | "pending" | "synced" | "error" */
  statusOf(name) {
    if (!auth.user) return "local";
    if (this.#errors.has(name)) return "error";
    const f = files.get(name);
    if (!f) return "local";
    return this.#queue.has(name) || this.#renames.has(name) || !f.driveId ? "pending" : "synced";
  }
  errorOf(name) { return this.#errors.get(name) ?? null; }
  get pending() { return new Set([...this.#queue, ...this.#renames.keys()]).size + this.#deletes.size; }

  reset() {
    clearTimeout(this.#timer);
    this.#queue.clear(); this.#renames.clear(); this.#deletes.clear();
    this.#inflightRenames.clear(); this.#inflightDeleted.clear();
    this.#errors.clear(); this.lastSync = null; this.loadError = null;
    this.emit("changed");
  }

  #onFile(ev) {
    if (!auth.user) return;
    if (ev.kind === "create" || ev.kind === "write") {
      this.#inflightDeleted.delete(ev.name);
      this.#queue.add(ev.name);
      this.#errors.delete(ev.name);
      this.#schedule();
    } else if (ev.kind === "rename") {
      const wasQueued = this.#queue.delete(ev.oldName);
      const pendingDriveId = this.#renames.get(ev.oldName) ?? ev.driveId;
      this.#renames.delete(ev.oldName);
      this.#errors.delete(ev.oldName);
      if (this.#running) {
        // Track chained renames while an upload for the old name may be in flight.
        let tracked = false;
        for (const [orig, cur] of this.#inflightRenames) {
          if (cur === ev.oldName) { this.#inflightRenames.set(orig, ev.name); tracked = true; }
        }
        if (!tracked) this.#inflightRenames.set(ev.oldName, ev.name);
      }
      if (pendingDriveId) this.#renames.set(ev.name, pendingDriveId);
      if (!pendingDriveId || wasQueued) this.#queue.add(ev.name);
      this.#schedule();
    } else if (ev.kind === "remove") {
      this.#queue.delete(ev.name);
      const pendingDriveId = this.#renames.get(ev.name) ?? ev.driveId;
      this.#renames.delete(ev.name);
      this.#errors.delete(ev.name);
      if (this.#running) {
        this.#inflightDeleted.add(ev.name);
        for (const [orig, cur] of this.#inflightRenames) {
          if (cur === ev.name) { this.#inflightRenames.delete(orig); this.#inflightDeleted.add(orig); }
        }
      }
      if (pendingDriveId) {
        this.#deletes.add(pendingDriveId);
        this.#schedule();
      }
    }
    this.emit("changed");
  }

  #schedule() {
    if (!settings.get("syncAuto")) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.flush(), 2000);
  }

  /** Runs `fn`; on an expired token renews it once and retries. */
  async #withAuth(fn) {
    try { return await fn(); }
    catch (e) {
      if (!is401(e)) throw e;
      try { await StorageManager.refreshToken(); }
      catch { auth.expire(); throw new Error("Session expired"); }
      return fn();
    }
  }

  /** Runs all queued Drive mutations (deletes, renames, uploads). Returns { ok, failedCount }. */
  async flush() {
    if (this.#reconcilePromise) await this.#reconcilePromise.catch(() => { });
    if (this.#running) return this.#running;
    if (!auth.user || !this.pending) return { ok: true, failedCount: 0 };
    clearTimeout(this.#timer);
    this.#running = (async () => {
      this.syncing = true; this.emit("changed");
      let failedCount = 0;

      // 1. Deletes first (frees names / avoids recreating removed files)
      for (const driveId of [...this.#deletes]) {
        try {
          await this.#withAuth(() => StorageManager.deleteFromDrive(driveId));
          this.#deletes.delete(driveId);
        } catch (e) {
          failedCount++;
          if (!auth.user) break;
          console.error("Drive delete failed for", driveId, e);
        }
      }

      // 2. Renames before content uploads (so uploads patch the renamed Drive file)
      for (const [name, driveId] of [...this.#renames]) {
        if (!files.exists(name)) { this.#renames.delete(name); continue; }
        try {
          const res = await this.#withAuth(() => StorageManager.renameInDrive(driveId, name));
          this.#renames.delete(name);
          this.#errors.delete(name);
          if (!this.#queue.has(name)) StorageManager.markLocalSynced(name, res?.id ?? driveId, res?.modifiedTime ?? null);
        } catch (e) {
          failedCount++;
          if (!auth.user) break;
          console.error("Drive rename failed for", name, e);
          this.#errors.set(name, `Couldn't rename it in Drive (${e.message}).`);
        }
      }

      // 3. Content uploads (handling mid-upload deletes or renames safely)
      for (const name of [...this.#queue]) {
        const f = files.get(name);
        if (!f) { this.#queue.delete(name); continue; }
        try {
          const res = await this.#withAuth(() => StorageManager.saveToDrive(name, f.content, f.driveId));
          if (this.#inflightDeleted.has(name)) {
            this.#inflightDeleted.delete(name);
            this.#queue.delete(name);
            if (res?.id) this.#deletes.add(res.id);
            continue;
          }
          const renamedTo = this.#inflightRenames.get(name);
          if (renamedTo) {
            this.#inflightRenames.delete(name);
            this.#queue.delete(name);
            if (files.exists(renamedTo)) {
              files.setMeta(renamedTo, { driveId: res.id });
              this.#renames.set(renamedTo, res.id);
            } else if (res?.id) {
              this.#deletes.add(res.id);
            }
            continue;
          }
          const stillSame = files.get(name)?.content === f.content;
          const syncedTime = res?.modifiedTime ? Date.parse(res.modifiedTime) : f.modified;
          files.setMeta(name, { driveId: res.id, ...(stillSame && Number.isFinite(syncedTime) ? { modified: syncedTime } : {}) });
          if (stillSame) {
            StorageManager.markLocalSynced(name, res.id, res?.modifiedTime ?? null);
            this.#queue.delete(name);
          }
          this.#errors.delete(name);
        } catch (e) {
          failedCount++;
          if (!auth.user) break;                                        // session expired
          console.error("Drive upload failed for", name, e);
          this.#errors.set(name, `Couldn't upload to Drive (${e.message}).`);
        }
      }

      this.#inflightRenames.clear();
      this.#inflightDeleted.clear();
      if (!failedCount) this.lastSync = Date.now();
      this.syncing = false;
      this.#running = null;
      this.emit("changed");
      if (failedCount && auth.user && settings.get("syncAuto")) this.#timer = setTimeout(() => this.flush(), 30000);
      else if (this.pending && settings.get("syncAuto")) this.#schedule();
      return { ok: failedCount === 0, failedCount };
    })();
    return this.#running;
  }

  /** Full two-way reconcile with Drive (on sign-in, and from the "Sync now" button). */
  async syncAll() {
    if (!auth.user || this.syncing || this.#reconciling) return;
    const syncEmail = auth.user.email;
    this.syncing = true; this.#reconciling = true; this.loadError = null; this.emit("changed");
    this.#reconcilePromise = (async () => {
      try {
        const results = await this.#withAuth(() => StorageManager.syncAllDriveFiles());
        if (!auth.user || auth.user.email !== syncEmail || !results) return;
        files.reconcile(results);
        let dupNames = [];
        for (const r of results) {
          if (r.status === "error") this.#errors.set(r.name, r.error ?? "Couldn't download it from Drive.");
          else this.#errors.delete(r.name);
          if (r.status === "synced_local_newer") this.#queue.add(r.name);
          if (r.duplicates > 0) dupNames.push(r.name);
        }
        if (dupNames.length) {
          overlays.toast(`Duplicate files with the same name in Google Drive (${dupNames.join(", ")}). Keeping the newest copy.`, "info");
        }
        this.lastSync = Date.now();
      } catch (e) {
        console.error("Drive sync failed", e);
        if (auth.user) {
          this.loadError = "Couldn't load your files from Drive.";
          overlays.toast("Couldn't reach Google Drive. Working offline; changes will sync later.", "error");
        }
      } finally {
        this.syncing = false; this.#reconciling = false; this.#reconcilePromise = null;
        this.emit("changed");
      }
      if (this.pending && auth.user && settings.get("syncAuto")) this.flush();
    })();
    return this.#reconcilePromise;
  }
  refresh() { return this.syncAll(); }
}

/* ------------------------------------------------------------------- reports */
export const REPORT_LABELS = {
  check: "Check", checkstrict: "Strict check", accounts: "Accounts", payees: "Payees", commodities: "Commodities",
  tags: "Tags", balance: "Balance", register: "Register", print: "Print", prices: "Prices",
  balancesheet: "Balance sheet", incomestatement: "Income statement", cashflow: "Cash flow", budget: "Budget report",
  printtext: "Journal text",
};
const MAX_REPORTS = 40;

class Reports extends Emitter {
  entries = [];
  #seq = 0;

  /**
   * Runs a report on `file` and shows it in Reports output. Every format goes through the same hledger engine:
   * the reader is chosen from the FILE NAME ("journal" | "timeclock" | "timedot") and kept on the entry, so "Run again"
   * reads the saved file with the same reader. `text` is what to run on now (defaults to the saved file).
   * `label` names the report when the menu's wording differs from the default (e.g. "Print" for time files).
   */
  async run(type, { file, text, query = "", forecast = false, focus = true, label } = {}) {
    const format = inputFormatOf(file);
    const entry = this.#add({ type, label: label ?? REPORT_LABELS[type] ?? type, file, format, query, forecast: forecast && format === "journal" });
    if (focus) host.open("wedger:reports-output");
    await this.#execute(entry, text);
    return entry;
  }

  #add(fields) {
    const entry = { id: ++this.#seq, at: Date.now(), ms: null, status: "running", result: null, error: null, ...fields };
    this.entries.unshift(entry);
    if (this.entries.length > MAX_REPORTS) this.entries.length = MAX_REPORTS;
    this.emit("changed");
    return entry;
  }

  async rerun(id) {
    const entry = this.entries.find((e) => e.id === id);
    if (!entry) return;
    Object.assign(entry, { status: "running", result: null, error: null, at: Date.now() });
    this.emit("changed");
    await this.#execute(entry, undefined);
  }

  async #execute(entry, text) {
    const t0 = performance.now();
    try {
      const source = text ?? files.get(entry.file)?.content;
      if (source == null) throw new Error(`"${entry.file}" no longer exists.`);
      let result = await engine.report(entry.type, source, { query: entry.query, forecast: entry.forecast, format: entry.format });
      if (result?.ok !== false && entry.format !== "journal" && result?.meta) {
        // What the reader must know about a time report (running sessions, rounding, the engine's clock).
        result = { ...result, meta: { ...result.meta, notes: timeReportNotes(entry.format, source, result.meta, entry.type) } };
      }
      entry.result = result;
      entry.status = result?.ok === false ? "error" : "ok";
      entry.error = result?.ok === false ? (result.error ?? "The report failed.") : null;
    } catch (err) {
      entry.status = "error";
      entry.error = err?.message ?? String(err);
    }
    entry.ms = Math.round(performance.now() - t0);
    this.emit("changed");
  }

  remove(id) { this.entries = this.entries.filter((e) => e.id !== id); this.emit("changed"); }
  clear() { this.entries = []; this.emit("changed"); }
}

/* ---------------------------------------------------------------- the object */
const files = new Files();
const settings = new Settings();
const auth = new Auth();
const sync = new Sync();
const reports = new Reports();
let editors = null;

function download(name, content, type = "text/plain") {
  const url = URL.createObjectURL(new Blob([content], { type: `${type};charset=utf-8` }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const actions = {
  async rename(name) {
    const ext = extOf(name);
    const next = await overlays.prompt({
      title: "Rename file", label: "New filename", value: name, confirmLabel: "Rename",
      validate: (v) => files.validateName(files.normalize(v, ext), { ignore: name }),
    });
    if (next == null) return null;
    const final = files.normalize(next, ext);
    if (final !== name) files.rename(name, final);
    return final;
  },
  async remove(name) {
    const ok = await overlays.confirm({
      title: `Delete ${name}?`,
      message: auth.user
        ? "This removes the file from this device and from Google Drive. It can't be undone."
        : "This removes the file from this device. It can't be undone.",
      confirmLabel: "Delete", danger: true,
    });
    if (ok) files.remove(name);
    return ok;
  },
  duplicate(name) {
    const copy = files.duplicate(name);
    host.open(`file:${copy.name}`);
    return copy.name;
  },
  export(name) {
    const f = files.get(name);
    if (f) download(name, f.content);
  },
};

let initialised = false;

export const host = {
  files, settings, auth, sync, reports, actions, assets, engine, download, shortcuts,
  dialogs: overlays,
  notify: overlays.toast,

  /** Starts storage, sign-in and the file mirror. Call once, after settings.init(). */
  init() {
    if (initialised) return;
    initialised = true;
    files.load({ silent: true });
    // The engine's virtual filesystem mirrors the whole file store: .journal, .timeclock and .timedot alike. The engine
    // reads each file with the hledger reader its extension selects (see engine.js).
    engine.replaceAllFiles(files.contents());
    files.on("changed", (ev) => {
      if (ev.kind === "reload") engine.replaceAllFiles(files.contents());
      else if (ev.kind === "create" || ev.kind === "write") engine.setFile(ev.name, files.get(ev.name).content);
      else if (ev.kind === "rename") {
        engine.removeFile(ev.oldName);
        engine.setFile(ev.name, files.get(ev.name).content);
        let moved = false;
        for (const e of reports.entries) {
          if (e.file === ev.oldName) { e.file = ev.name; moved = true; }
        }
        if (moved) reports.emit("changed");
      }
      else if (ev.kind === "remove") engine.removeFile(ev.name);
    });
    sync.attach();
    auth.init();                                                    // may restore a saved session and start a Drive sync
  },

  /** Called once by main.js so special files can open/close tabs without importing the editor service. */
  bind(editorService) { editors = editorService; },
  open: (uri, opts) => editors.open(uri, opts),
  close: (uri) => editors.closeByUri(uri),
  /** Opens the locator's file and shows that exact record (Activity uses this). Resolves { ok } or { ok:false, reason, message }. */
  reveal: (locator) => editors.reveal(`file:${locator.file}`, locator),
};


