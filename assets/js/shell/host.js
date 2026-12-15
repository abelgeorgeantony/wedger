/* host.js — the Host API.
 *
 * The ONLY surface special files and renderers talk to. It is backed by the
 * real thing: localStorage (via storage.js) for files, GitHub REST API
 * (via github-sync.js) for GitHub sync, and the hledger WASM engine for
 * everything accounting. Special files never import any of those.
 */
import { Emitter, extOf, h } from "./core.js";
import { assets } from "./registry.js";
import * as overlays from "./overlays.js";
import { engine } from "./engine.js";
import { shortcuts } from "./keyboard-shortcuts.js";
import { StorageManager } from "../storage.js";
import { GitHubSync, normalizeFolder, toRepoPath } from "../github-sync.js";
import {
  GitHubSyncScheduler,
  loadPendingState,
  savePendingState,
  clearPendingState,
  isContentChanged,
  buildStagedSummary,
  hasStagedSyntaxError,
} from "./github-sync-engine.js";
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
  // GitHub intelligent sync policy so Git history stays clean.
  githubSyncMode: { key: "wedger_gh_sync_mode", type: "string", default: "smart", options: ["smart", "manual"] },
  githubCommitIntervalMin: { key: "wedger_gh_commit_interval", type: "number", default: 15, min: 5, max: 60 },
  githubWarnOnClose: { key: "wedger_gh_warn_close", type: "bool", default: true },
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
        modified: meta.modifiedTime ? (Date.parse(meta.modifiedTime) || 0) : 0,
        remoteId: meta.remoteId ?? null,
        remoteSha: meta.remoteSha ?? null,
      });
    }
    if (!silent) this.emit("changed", { kind: "reload" });
  }

  list() {
    return [...this.#items.values()]
      .map(({ name, modified, remoteId, remoteSha }) => ({ name, modified, remoteId, remoteSha }))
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
    this.#persist(name, content, new Date(now).toISOString(), { remoteId: null, remoteSha: null, syncedModifiedTime: null, dirty: true });
    try { localStorage.setItem("wedger_seen_user", "1"); } catch { /* ignore */ }
    this.#items.set(name, { name, content, modified: now, remoteId: null, remoteSha: null });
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
    const remoteId = f.remoteId ?? prevMeta?.remoteId ?? null;
    const remoteSha = f.remoteSha ?? prevMeta?.remoteSha ?? null;
    this.#persist(newName, f.content, keepTime, {
      remoteId,
      remoteSha,
      syncedModifiedTime: prevMeta?.syncedModifiedTime ?? null,
      dirty: true,
    });
    StorageManager.deleteLocalFile(oldName);
    this.#items.delete(oldName);
    this.#items.set(newName, { ...f, name: newName, modified: Date.parse(keepTime) || f.modified, remoteId, remoteSha });
    this.emit("changed", { kind: "rename", name: newName, oldName, remoteId, remoteSha });
  }
  remove(name) {
    const f = this.#items.get(name);
    if (!f) return;
    StorageManager.deleteLocalFile(name);
    this.#items.delete(name);
    this.emit("changed", { kind: "remove", name, remoteId: f.remoteId, remoteSha: f.remoteSha });
  }
  duplicate(name) {
    const f = this.#items.get(name);
    if (!f) throw new Error(`"${name}" was not found.`);
    const copy = suffixedName(name, "-copy", (c) => this.#items.has(c));
    return this.create(copy, f.content);
  }

  /** Bookkeeping from the sync layer (remote path, Git blob sha). Never touches content. */
  setMeta(name, patch) {
    const f = this.#items.get(name);
    if (!f) return;
    Object.assign(f, patch);
    this.emit("changed", { kind: "meta", name });
  }
  /** After a full GitHub sync: re-read the local store (downloads landed there) and attach remote ids/SHAs. */
  reconcile(results) {
    this.load({ silent: true });
    for (const r of results) {
      if (r.status !== "synced" && r.status !== "synced_local_newer") continue;
      const f = this.#items.get(r.name);
      if (!f) continue;
      if (r.id) f.remoteId = r.id;
      if (r.sha) f.remoteSha = r.sha;
    }
    this.emit("changed", { kind: "reload" });
  }
}

/* ---------------------------------------------------------------------- auth */
function workspaceKeyOf(owner, repoName, branch, folder = "") {
  return `${String(owner).toLowerCase()}/${String(repoName).toLowerCase()}@${branch}${folder ? `/${folder}` : ""}`;
}

class Auth extends Emitter {
  #provider = null;       // "github" | null
  #user = null;
  #signingOut = false;

  get user() { return this.#user; }
  get provider() { return this.#provider; }
  get providerLabel() { return this.#provider === "github" ? "GitHub" : null; }
  get repo() { return this.#provider === "github" ? GitHubSync.repo : null; }
  get expired() { return this.#provider === "github" && !!GitHubSync.expired; }
  get tokenExpiresAt() { return this.#provider === "github" ? GitHubSync.tokenExpiresAt : null; }

  init() {
    // Clean up any legacy Google session key left behind from older versions.
    try { localStorage.removeItem("wedger_google_session"); } catch { /* ignore */ }

    const gh = GitHubSync.restoreSession();
    if (gh) {
      this.#adoptGitHub(gh, { announce: false });
    } else {
      StorageManager.setUser("guest");
      StorageManager.cleanupDanglingFiles();
    }
  }

  #adoptGitHub({ user, repo, expired = false }, { announce = false, isReconnect = false } = {}) {
    const nextWs = GitHubSync.workspaceId();
    const sameWorkspace = this.#provider === "github" && StorageManager.currentUserEmail === nextWs;

    if (this.#provider === "github" && !sameWorkspace) {
      const prevWs = StorageManager.currentUserEmail;
      if (prevWs && prevWs !== nextWs && prevWs !== "guest") {
        StorageManager.clearUserFiles(prevWs);
        clearPendingState(prevWs);
      }
      sync.reset();
    }
    this.#provider = "github";
    this.#user = {
      provider: "github",
      name: user.name || user.login,
      login: user.login,
      email: user.email || `@${user.login}`,
      subtitle: `${repo.fullName}${repo.folder ? `/${repo.folder}` : ""}`,
      picture: user.avatarUrl || null,
      repo,
      expired: !!expired,
    };
    StorageManager.setUser(nextWs);
    try { localStorage.setItem("wedger_seen_user", "1"); } catch { /* ignore */ }
    StorageManager.cleanupDanglingFiles();
    if (!sameWorkspace) {
      files.load();
      sync.hydrateGitHub({ fromRestore: !announce });
    } else {
      // Reconnecting or updating token on the same workspace: keep all local files & staged changes!
      sync.clearFatalPause();
    }
    this.emit("changed", this.#user);
    if (expired) {
      sync.setFatalPause("GitHub token expired — reconnect to push changes");
      return;
    }
    if (announce) {
      overlays.toast(isReconnect ? `Reconnected to GitHub (${repo.fullName})` : `Connected to GitHub (${repo.fullName})`, "ok");
    }
    sync.syncAll();
  }

  /** Called by Sync when another browser tab signs out of GitHub. */
  _syncFromOtherTabSignOut() {
    if (this.#provider !== "github") return;
    GitHubSync.token = null;
    GitHubSync.user = null;
    GitHubSync.repo = null;
    GitHubSync.headSha = null;
    GitHubSync.expired = false;
    GitHubSync.tokenExpiresAt = null;
    StorageManager.setUser("guest");
    this.#provider = null;
    this.#user = null;
    sync.reset();
    files.load();
    this.emit("changed", null);
  }

  /** Called by Sync when another browser tab updates the GitHub session (headSha, token, repo). */
  _syncFromOtherTabSession() {
    const prevWs = StorageManager.currentUserEmail;
    const restored = GitHubSync.restoreSession();
    if (!restored) {
      this._syncFromOtherTabSignOut();
      return;
    }
    const nextWs = GitHubSync.workspaceId();
    if (this.#provider !== "github" || prevWs !== nextWs) {
      this.#adoptGitHub(restored, { announce: false });
      return;
    }
    this.#user = {
      ...this.#user,
      name: restored.user.name || restored.user.login,
      login: restored.user.login,
      picture: restored.user.avatarUrl || null,
      repo: restored.repo,
      expired: !!restored.expired,
    };
    if (restored.expired) sync.setFatalPause("GitHub token expired — reconnect to push changes");
    else sync.clearFatalPause();
    this.emit("changed", this.#user);
    sync.emit("changed");
  }

  /** Opens the GitHub sync connect dialog. */
  signIn(opts = {}) {
    const label = opts.initialMode === "github-reconnect"
      ? "Reconnect GitHub token"
      : opts.initialMode === "github-reconfigure"
        ? "GitHub repository settings"
        : "GitHub sync";
    return overlays.openTemplate("dialogs/cloud-signin.html", {
      controller: "dialogs/cloud-signin.js",
      label,
      wide: true,
      params: { host, ...opts },
    });
  }

  /** Guards switching repositories, branches, or folders so unsynced local changes are never silently wiped. */
  async #guardWorkspaceSwitch(targetLabel) {
    if (!this.#user) return true;
    const savedAll = editors?.saveAllFiles ? await editors.saveAllFiles() : true;
    if (savedAll && sync.pending === 0 && sync.conflicts.length === 0) return true;

    return this.#confirmGitHubLeave({
      savedAll,
      actionTitle: `Switch to ${targetLabel}?`,
      verb: "switch",
      commitLabel: "Commit, push & switch",
      discardLabel: "Discard & switch",
    });
  }

  /** Connects a verified GitHub token + repo/branch/folder and begins syncing. */
  async connectGitHub(config) {
    const cleanBranch = String(config?.branch ?? "").trim();
    const cleanFolder = normalizeFolder(config?.folder ?? "");
    const nextKey = workspaceKeyOf(config.owner, config.repoName, cleanBranch, cleanFolder);
    const curRepo = this.#provider === "github" ? GitHubSync.repo : null;
    const prevKey = curRepo ? workspaceKeyOf(curRepo.owner, curRepo.name, curRepo.branch, curRepo.folder || "") : null;
    const isSameWorkspace = !!prevKey && prevKey === nextKey;

    if (this.#user && !isSameWorkspace) {
      const ok = await this.#guardWorkspaceSwitch(`${config.owner}/${config.repoName}`);
      if (!ok) return null;
    }

    const res = await GitHubSync.connect({ ...config, preserveHeadIfSame: isSameWorkspace });
    if (config?.isCancelled?.()) return null;
    this.#adoptGitHub(res, { announce: true, isReconnect: isSameWorkspace });
    return this.#user;
  }

  async signOut() {
    if (!this.#user || this.#signingOut) return false;
    this.#signingOut = true;
    try {
      const savedAll = editors?.saveAllFiles ? await editors.saveAllFiles() : true;
      return await this.#signOutGitHub({ savedAll });
    } finally {
      this.#signingOut = false;
    }
  }

  /** Single-modal GitHub sign-out: shows staged changes, optional commit message, and commits atomically before signing out. */
  async #signOutGitHub({ savedAll }) {
    const staged = sync.stagedSummary();
    const conflicts = sync.conflicts;
    const repoName = GitHubSync.repo?.fullName || "GitHub";

    // Clean workspace: single simple confirmation with honest PAT revocation note.
    if (savedAll && staged.length === 0 && conflicts.length === 0) {
      let d;
      const body = h("div", { class: "dialog__body" },
        h("h2", { class: "dialog__title" }, "Sign out of GitHub?"),
        h("p", { class: "dialog__message" }, `Local copies on this device and your saved token will be removed. Your repository (${repoName}) stays untouched on GitHub.`),
        h("p", { class: "dialog__message", style: "margin-top:.55rem;font-size:.84rem;color:var(--text-muted);" },
          "Note: Signing out does not revoke your Personal Access Token on GitHub. ",
          h("a", { href: "https://github.com/settings/personal-access-tokens", target: "_blank", rel: "noopener noreferrer", style: "color:var(--accent);" }, "Revoke it in GitHub Settings ↗"),
          " if you no longer need it."));
      const actions = h("div", { class: "dialog__actions" },
        h("button", { class: "btn", type: "button", onclick: () => d.close(false) }, "Cancel"),
        h("button", { class: "btn btn--danger-solid", type: "button", onclick: () => d.close(true) }, "Sign out"));
      d = overlays.showDialog(h("div", {}, body, actions), { label: "Sign out of GitHub" });
      if ((await d.done) !== true) return false;
      this.#becomeGuest("Signed out of GitHub. Your repository stays untouched.");
      return true;
    }

    const outcome = await this.#confirmGitHubLeave({
      savedAll,
      actionTitle: `Commit ${staged.length} ${staged.length === 1 ? "file" : "files"} before signing out?`,
      verb: "sign out",
      commitLabel: "Commit, push & sign out",
      discardLabel: "Discard & sign out",
      showRevokeNote: true,
    });
    if (outcome === "committed") {
      this.#becomeGuest("Committed to GitHub and signed out.");
      return true;
    }
    if (outcome === "discard") {
      this.#becomeGuest("Signed out of GitHub. Local uncommitted changes were discarded.");
      return true;
    }
    return false;
  }

  /**
   * Shared single-modal guard when leaving a GitHub workspace (Sign out or Switch repo/provider).
   * Returns "committed" | "discard" | false.
   */
  async #confirmGitHubLeave({ savedAll, actionTitle, verb = "leave", commitLabel, discardLabel, showRevokeNote = false }) {
    const staged = sync.stagedSummary();
    const conflicts = sync.conflicts;
    const repoName = GitHubSync.repo?.fullName || "GitHub";

    // Unresolved conflicts, unsaved editor tabs, or expired token: cannot auto-push directly.
    if (!savedAll || conflicts.length > 0 || this.expired) {
      const parts = [];
      if (this.expired) parts.push("Your GitHub token has expired, so staged changes cannot be pushed until you reconnect.");
      if (!savedAll) parts.push("Some open tabs couldn't be saved.");
      if (conflicts.length) parts.push(`${conflicts.length} ${conflicts.length === 1 ? "file has an unresolved conflict" : "files have unresolved conflicts"} that cannot be pushed automatically.`);
      if (staged.length) parts.push(`${staged.length} ${staged.length === 1 ? "file has" : "files have"} uncommitted changes.`);
      parts.push(`Proceeding removes the local copies from this device, so uncommitted changes will be permanently lost. Cancel to stay and resolve, reconnect, or back up first.`);
      const discard = await overlays.confirm({
        title: "Uncommitted or conflicted changes",
        message: parts.join(" "),
        confirmLabel: discardLabel,
        danger: true,
      });
      return discard ? "discard" : false;
    }

    const kindTag = { add: "+", edit: "~", rename: "→", delete: "−" };
    const listEl = h("ul", { style: "margin:.55rem 0 .8rem;padding-left:1.15rem;font-family:var(--font-raw);font-size:.82rem;color:var(--text-muted);max-height:8rem;overflow:auto;" },
      ...staged.map((s) => h("li", {}, `${kindTag[s.kind] ?? "•"} ${s.kind === "rename" ? `${s.from} → ${s.name}` : s.name}`)));
    const msgInput = h("input", {
      class: "input", type: "text", autocomplete: "off",
      placeholder: "Optional commit message (auto-generated if blank)",
      style: "width:100%;font-size:.88rem;",
    });
    const errEl = h("div", { class: "banner banner--error", role: "alert", hidden: true, style: "margin-top:.7rem;" });

    let d;
    const cancelBtn = h("button", { class: "btn", type: "button", onclick: () => d.close(false) }, "Cancel");
    const discardBtn = h("button", { class: "btn btn--danger-solid", type: "button", onclick: () => d.close("discard") }, discardLabel);
    const commitBtn = h("button", { class: "btn btn--primary", type: "button" }, commitLabel);

    commitBtn.addEventListener("click", async () => {
      errEl.hidden = true;
      cancelBtn.disabled = true;
      discardBtn.disabled = true;
      commitBtn.disabled = true;
      commitBtn.textContent = "Committing & pushing…";
      try {
        const res = await sync.flush({ message: msgInput.value.trim() });
        if (res?.ok && sync.pending === 0 && sync.conflicts.length === 0) {
          d.close("committed");
          return;
        }
        errEl.textContent = sync.conflicts.length
          ? "A sync conflict was detected while pushing. Cancel to resolve it first, or discard local changes."
          : `Couldn't push your changes to GitHub. Check your connection or discard local changes to ${verb}.`;
        errEl.hidden = false;
      } catch (err) {
        errEl.textContent = err?.message || "Couldn't push your changes to GitHub.";
        errEl.hidden = false;
      } finally {
        cancelBtn.disabled = false;
        discardBtn.disabled = false;
        commitBtn.disabled = false;
        commitBtn.textContent = commitLabel;
      }
    });

    const revokeNote = showRevokeNote
      ? h("p", { style: "margin:.7rem 0 0;font-size:.8rem;color:var(--text-muted);font-family:var(--font-read);" },
        "Signing out removes your token from this browser only. ",
        h("a", { href: "https://github.com/settings/personal-access-tokens", target: "_blank", rel: "noopener noreferrer", style: "color:var(--accent);" }, "Revoke it on GitHub ↗"))
      : null;

    const body = h("div", { class: "dialog__body" },
      h("h2", { class: "dialog__title" }, actionTitle),
      h("p", { class: "dialog__message" }, `You have uncommitted changes for ${repoName}. Leaving this workspace removes local copies from this device.`),
      listEl,
      h("label", { class: "field" }, h("span", { class: "field__label" }, "Commit message (optional)"), msgInput),
      errEl,
      revokeNote);
    const actions = h("div", { class: "dialog__actions" }, cancelBtn, discardBtn, commitBtn);
    d = overlays.showDialog(h("div", {}, body, actions), { label: actionTitle, wide: true });
    const choice = await d.done;
    return choice === "committed" || choice === "discard" ? choice : false;
  }

  /** The token expired or was revoked. Keep local workspace & repo config intact so the user can reconnect in one step. */
  expire() {
    if (!this.#user || this.#provider !== "github") return;
    GitHubSync.clearTokenOnly();
    this.#user = { ...this.#user, expired: true };
    sync.setFatalPause("GitHub token expired — reconnect to resume syncing");
    this.emit("changed", this.#user);
    sync.emit("changed");
    const hasPending = sync.pending > 0 || sync.conflicts.length > 0;
    overlays.toast(
      hasPending
        ? "Your GitHub token expired, but your uncommitted changes are safe on this device. Open GitHub sync to reconnect."
        : "Your GitHub token expired. Your local files stay open — reconnect in GitHub sync to resume syncing.",
      "error"
    );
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
        files.create(target, g.content);                // stages the file for the next GitHub commit
        StorageManager.deleteGuestFile(name);           // only removed after the copy is saved
        done.push(target);
      } catch (err) {
        overlays.toast(err.message, "error");           // guest copy stays, so nothing is lost
      }
    }
    return done;
  }

  #becomeGuest(message, tone = "info") {
    const ws = StorageManager.currentUserEmail;
    if (ws && ws !== "guest") {
      StorageManager.clearUserFiles(ws);
      clearPendingState(ws);
    }
    GitHubSync.logout();
    StorageManager.setUser("guest");
    StorageManager.cleanupDanglingFiles();
    this.#provider = null;
    this.#user = null;
    sync.reset();
    files.load();
    this.emit("changed", null);
    overlays.toast(message, tone);
  }
}

/* ---------------------------------------------------------------------- sync */
const is401 = (e) => e?.status === 401 || /\b401\b/.test(e?.message ?? "");

/** Intelligent Checkpoint Sync Engine + two-way reconcile for GitHub. */
class Sync extends Emitter {
  lastSync = null;
  syncing = false;
  #queue = new Set();               // names with content changes remote hasn't seen yet
  #ghRenames = new Map();           // GitHub: currentName -> { from, baseSha } (persisted)
  #ghDeletes = new Map();           // GitHub: remoteName -> baseSha|null (persisted)
  #conflicts = new Map();           // GitHub: name -> { kind, name, remoteName, remotePath, remoteSha, baseSha, remoteContent, localContent }
  #ghInflightUpserts = new Map();   // GitHub: name -> content currently being pushed
  #ghInflightRenames = new Map();   // GitHub: origName -> currentName renamed while push in flight
  #ghInflightDeleted = new Set();   // GitHub: names deleted while push in flight
  #errors = new Map();              // name -> message
  #running = null;
  #reconciling = false;
  #reconcilePromise = null;
  #checkingRemote = false;
  #refEtag = null;                  // GitHub branch ref ETag for zero-cost 304 freshness checks
  #lastPersistedDirtyAt = null;
  #restoredPendingCount = 0;        // Uncommitted count restored from a previous session
  #hasSubfolders = false;            // True when the connected GitHub folder contains nested subfolders that Wedger skips
  #scheduler = null;
  loadError = null;
  get loading() { return this.#reconciling; }
  get checkingRemote() { return this.#checkingRemote; }
  get providerName() { return auth.providerLabel; }
  get headSha() { return auth.provider === "github" ? GitHubSync.headSha : null; }
  get conflicts() { return [...this.#conflicts.values()]; }
  get restoredPendingCount() { return this.#restoredPendingCount; }
  get hasSubfolders() { return this.#hasSubfolders; }
  get schedulerState() { return auth.provider === "github" ? (this.#scheduler?.state ?? null) : null; }
  conflictOf(name) { return this.#conflicts.get(name) ?? null; }

  dismissRestoredNotice() {
    if (!this.#restoredPendingCount) return;
    this.#restoredPendingCount = 0;
    this.emit("changed");
  }

  /** Structured list of staged GitHub changes: [{ kind: "add"|"edit"|"rename"|"delete", name, from? }]. */
  stagedSummary() {
    if (auth.provider !== "github") return [];
    const fileMap = new Map(files.list().map((f) => [f.name, f]));
    return buildStagedSummary({
      files: fileMap,
      queue: this.#queue,
      renames: this.#ghRenames,
      deletes: this.#ghDeletes,
      conflicts: this.#conflicts,
    });
  }

  /** Call on raw keystrokes / edits so the GitHub idle gate never interrupts active typing. */
  noteActivity() {
    if (auth.provider === "github") this.#scheduler?.noteActivity();
  }

  /** Call when editor dirty state changes so an unsaved-tabs pause resumes reactively without polling. */
  noteEditorStateChanged() {
    if (auth.provider === "github") this.#scheduler?.noteEditorStateChanged();
  }

  setFatalPause(reason) {
    if (auth.provider === "github") this.#scheduler?.setFatalPause(reason);
  }

  clearFatalPause() {
    if (auth.provider === "github") this.#scheduler?.clearFatalPause();
  }

  attach() {
    this.#scheduler = new GitHubSyncScheduler({
      hasOpenModal: () => typeof document !== "undefined" && !!document.querySelector("dialog[open]"),
      hasUnsavedTabs: () => !!editors?.tabs?.some((t) => t.dirty),
      hasSyntaxError: () => {
        const staged = [];
        for (const name of this.#queue) {
          if (this.#conflicts.has(name)) continue;
          const f = files.get(name);
          if (f) staged.push({ name, content: f.content });
        }
        return hasStagedSyntaxError(staged, (n) => editors?.hasParseError?.(n) === true);
      },
      onCommit: async () => {
        if (auth.provider !== "github" || !auth.user || auth.expired || !this.pending || this.syncing) return { ok: true };
        if (editors?.saveAllFiles) await editors.saveAllFiles();
        return this.flush();
      },
      onPullCheck: async () => {
        if (auth.provider !== "github" || !auth.user || auth.expired || this.syncing || this.#reconciling) return;
        await this.checkRemoteUpdates({ silent: true });
      },
      onStateChange: (state) => {
        if (state.firstDirtyAt !== this.#lastPersistedDirtyAt) {
          this.#lastPersistedDirtyAt = state.firstDirtyAt;
          this.#persistGitHubPending();
        }
        this.emit("changed");
      },
    });

    files.on("changed", (ev) => this.#onFile(ev));
    const syncGhSettings = () => {
      this.#configureScheduler();
      this.emit("changed");
    };
    settings.onChange("githubSyncMode", syncGhSettings);
    settings.onChange("githubCommitIntervalMin", syncGhSettings);
    settings.onChange("githubWarnOnClose", () => this.emit("changed"));

    document.addEventListener("visibilitychange", () => {
      if (auth.provider !== "github" || !auth.user) return;
      if (document.visibilityState === "hidden") {
        // Flush debounced auto-saves synchronously BEFORE checking overdue checkpoint!
        editors?.flushAutoSavesSync?.();
      }
      this.#scheduler?.onVisibilityChange(document.visibilityState);
    });
    window.addEventListener("online", () => {
      if (auth.provider === "github" && auth.user && !auth.expired) this.#scheduler?.onOnline();
    });
    window.addEventListener("offline", () => {
      if (auth.provider === "github" && auth.user) this.#scheduler?.onOffline();
    });
    // Multi-tab localStorage synchronization (RACE-4): keep session, headSha, staged queue, and files coherent across tabs.
    window.addEventListener("storage", (e) => {
      if (!e || e.key == null) return;
      if (e.key === GitHubSync.SESSION_KEY) {
        if (e.newValue == null) {
          let movedRecently = false;
          try {
            const movedAt = Number(localStorage.getItem("wedger_github_session_moved") || 0);
            movedRecently = Number.isFinite(movedAt) && movedAt > 0 && (Date.now() - movedAt) < 5000;
          } catch { /* ignore */ }
          if (!movedRecently) auth._syncFromOtherTabSignOut();
        } else {
          auth._syncFromOtherTabSession();
        }
        return;
      }
      if (auth.provider === "github") {
        const ws = GitHubSync.workspaceId();
        if (ws && e.key === `wedger_gh_pending_${ws}`) {
          this.hydrateGitHub({ fromRestore: false });
          return;
        }
      }
      if (StorageManager.belongsToWorkspace(e.key)) {
        files.load();
        if (auth.provider === "github") this.hydrateGitHub({ fromRestore: false });
      }
    });
  }

  #configureScheduler() {
    this.#scheduler?.configure({
      enabled: auth.provider === "github" && !!auth.user,
      mode: settings.get("githubSyncMode"),
      intervalMin: settings.get("githubCommitIntervalMin"),
    });
  }

  #persistGitHubPending() {
    if (auth.provider !== "github") return;
    const ws = GitHubSync.workspaceId();
    if (!ws) return;
    const firstDirtyAt = this.#scheduler?.firstDirtyAt ?? null;
    this.#lastPersistedDirtyAt = firstDirtyAt;
    savePendingState(ws, {
      deletes: this.#ghDeletes,
      renames: this.#ghRenames,
      firstDirtyAt,
      refEtag: this.#refEtag,
    });
  }

  #syncSchedulerCounts({ firstDirtyAt = undefined } = {}) {
    if (auth.provider !== "github") return;
    this.#scheduler?.syncCounts({
      pendingCount: this.pending,
      conflictCount: this.#conflicts.size,
      firstDirtyAt,
    });
    this.#persistGitHubPending();
  }

  /** Hydrates durable GitHub staged changes from localStorage synchronously on boot/adopt. */
  hydrateGitHub({ fromRestore = false } = {}) {
    const ws = GitHubSync.workspaceId();
    const persisted = loadPendingState(ws);
    this.#ghDeletes.clear();
    this.#ghRenames.clear();
    this.#queue.clear();
    this.#refEtag = persisted.refEtag ?? null;
    this.#restoredPendingCount = 0;

    for (const d of persisted.deletes) {
      if (d?.name) this.#ghDeletes.set(d.name, d.baseSha ?? null);
    }
    for (const [to, info] of Object.entries(persisted.renames)) {
      const from = info?.from;
      const baseSha = info?.baseSha ?? null;
      if (!from) continue;
      if (files.exists(to)) {
        this.#ghRenames.set(to, { from, baseSha });
        this.#queue.add(to);
      } else {
        this.#ghDeletes.set(from, baseSha);
      }
    }

    for (const f of files.list()) {
      const meta = StorageManager.getLocalFileMetadata(f.name);
      if (!meta) continue;
      // Non-UTF-8 downloaded file untouched locally: treat as synced.
      if (meta.nonUtf8 && meta.remoteSha && meta.dirty !== true && !this.#ghRenames.has(f.name)) {
        continue;
      }
      if (meta.dirty === true || isContentChanged(meta.content, meta.remoteSha)) {
        if (meta.remoteSha && !isContentChanged(meta.content, meta.remoteSha) && !this.#ghRenames.has(f.name)) {
          // Content actually matches remoteSha (e.g. edited and reverted before reload): clear dirty cleanly.
          StorageManager.markLocalSynced(f.name, meta.remoteId ?? toRepoPath(f.name, GitHubSync.repo?.folder || ""), meta.modifiedTime, {
            remoteId: meta.remoteId, remoteSha: meta.remoteSha,
          });
        } else {
          this.#queue.add(f.name);
        }
      }
    }

    // Prune conflicts/errors already resolved by a sibling tab in localStorage.
    for (const [cName, c] of [...this.#conflicts]) {
      const remoteName = c.remoteName || c.name;
      if (c.kind === "delete-modify") {
        const restored = StorageManager.getLocalFileMetadata(remoteName);
        if ((restored && restored.remoteSha === c.remoteSha) || this.#ghDeletes.get(remoteName) === c.remoteSha) {
          this.#conflicts.delete(cName);
        }
      } else {
        const localMeta = StorageManager.getLocalFileMetadata(cName);
        const restoredRemote = remoteName !== cName ? StorageManager.getLocalFileMetadata(remoteName) : null;
        if (!localMeta || localMeta.remoteSha === c.remoteSha || (restoredRemote && restoredRemote.remoteSha === c.remoteSha)) {
          this.#conflicts.delete(cName);
        }
      }
    }
    for (const errName of [...this.#errors.keys()]) {
      const meta = StorageManager.getLocalFileMetadata(errName);
      if (!meta || meta.dirty === false) this.#errors.delete(errName);
    }

    const restoredCount = this.pending;
    if (fromRestore && restoredCount > 0) {
      this.#restoredPendingCount = restoredCount;
    }

    this.#configureScheduler();
    this.#syncSchedulerCounts({
      firstDirtyAt: restoredCount > 0 ? (persisted.firstDirtyAt ?? Date.now()) : null,
    });
    this.emit("changed");
  }

  /** "local" (not signed in) | "pending" | "synced" | "conflict" | "error" */
  statusOf(name) {
    if (!auth.user) return "local";
    if (this.#conflicts.has(name)) return "conflict";
    if (this.#errors.has(name)) return "error";
    const f = files.get(name);
    if (!f) return "local";
    return this.#queue.has(name) || this.#ghRenames.has(name) || !f.remoteSha ? "pending" : "synced";
  }
  errorOf(name) {
    if (this.#conflicts.has(name)) {
      const c = this.#conflicts.get(name);
      if (c?.kind === "delete-modify") return "Deleted locally, but edited on GitHub. Open GitHub sync to resolve.";
      if (c?.kind === "rename-modify") return `Renamed from ${c.remoteName}, which was also edited on GitHub. Open GitHub sync to resolve.`;
      return "Changed both here and on GitHub. Open GitHub sync to resolve.";
    }
    return this.#errors.get(name) ?? null;
  }
  get pending() {
    if (auth.provider !== "github") return 0;
    const queuedNonConflicted = [...this.#queue].filter((n) => !this.#conflicts.has(n));
    const renamesNonConflicted = [...this.#ghRenames.keys()].filter((n) => !this.#conflicts.has(n));
    const deletesNonConflicted = [...this.#ghDeletes.keys()].filter((n) => !this.#conflicts.has(n));
    return new Set([...queuedNonConflicted, ...renamesNonConflicted]).size + deletesNonConflicted.length;
  }

  reset() {
    this.#queue.clear();
    this.#ghRenames.clear(); this.#ghDeletes.clear(); this.#conflicts.clear();
    this.#ghInflightUpserts.clear(); this.#ghInflightRenames.clear(); this.#ghInflightDeleted.clear();
    this.#errors.clear(); this.lastSync = null; this.loadError = null;
    this.#refEtag = null; this.#lastPersistedDirtyAt = null; this.#restoredPendingCount = 0; this.#hasSubfolders = false;
    this.#scheduler?.reset();
    this.#scheduler?.configure({ enabled: false });
    this.emit("changed");
  }

  #onFile(ev) {
    if (!auth.user || auth.provider !== "github") return;
    this.#onFileGitHub(ev);
  }

  #onFileGitHub(ev) {
    let changed = false;
    if (ev.kind === "create" || ev.kind === "write") {
      changed = true;
      this.#ghDeletes.delete(ev.name);
      this.#ghInflightDeleted.delete(ev.name);
      this.#errors.delete(ev.name);
      const f = files.get(ev.name);
      // Undo-aware: if user reverted edits back to exact committed blob SHA (and not renamed), unstage automatically!
      if (ev.kind === "write" && f && f.remoteSha && !this.#ghRenames.has(ev.name) && !isContentChanged(f.content, f.remoteSha)) {
        this.#queue.delete(ev.name);
        const remotePath = f.remoteId || toRepoPath(ev.name, GitHubSync.repo?.folder || "");
        StorageManager.markLocalSynced(ev.name, remotePath, new Date().toISOString(), {
          remoteId: remotePath, remoteSha: f.remoteSha,
        });
      } else {
        this.#queue.add(ev.name);
      }
      this.#scheduler?.noteActivity();
    } else if (ev.kind === "rename") {
      changed = true;
      this.#queue.delete(ev.oldName);
      this.#errors.delete(ev.oldName);
      const prevRename = this.#ghRenames.get(ev.oldName);
      this.#ghRenames.delete(ev.oldName);
      if (this.#conflicts.has(ev.oldName)) {
        const c = this.#conflicts.get(ev.oldName);
        this.#conflicts.delete(ev.oldName);
        this.#conflicts.set(ev.name, {
          ...c,
          kind: c.kind === "edit" ? "rename-modify" : c.kind,
          name: ev.name,
          remoteName: c.remoteName || ev.oldName,
        });
      }
      if (this.#running) {
        let tracked = false;
        for (const [orig, cur] of this.#ghInflightRenames) {
          if (cur === ev.oldName) { this.#ghInflightRenames.set(orig, ev.name); tracked = true; }
        }
        if (!tracked && this.#ghInflightUpserts.has(ev.oldName)) {
          this.#ghInflightRenames.set(ev.oldName, ev.name);
        }
      }
      const remoteOrigin = prevRename ? prevRename.from : (ev.remoteSha ? ev.oldName : null);
      const originBaseSha = prevRename ? prevRename.baseSha : (ev.remoteSha ?? null);
      if (remoteOrigin && remoteOrigin !== ev.name) {
        this.#ghRenames.set(ev.name, { from: remoteOrigin, baseSha: originBaseSha });
      }
      this.#ghDeletes.delete(ev.name);
      this.#ghInflightDeleted.delete(ev.name);
      const f = files.get(ev.name);
      // Rename-back undo awareness: if renamed back to its committed remote name with unchanged content, unstage!
      if (f && f.remoteSha && !this.#ghRenames.has(ev.name) && !isContentChanged(f.content, f.remoteSha)) {
        this.#queue.delete(ev.name);
        const remotePath = f.remoteId || toRepoPath(ev.name, GitHubSync.repo?.folder || "");
        StorageManager.markLocalSynced(ev.name, remotePath, new Date().toISOString(), {
          remoteId: remotePath, remoteSha: f.remoteSha,
        });
      } else {
        this.#queue.add(ev.name);
      }
      this.#scheduler?.noteActivity();
    } else if (ev.kind === "remove") {
      changed = true;
      this.#queue.delete(ev.name);
      this.#errors.delete(ev.name);
      this.#conflicts.delete(ev.name);
      const prevRename = this.#ghRenames.get(ev.name);
      this.#ghRenames.delete(ev.name);
      if (this.#running) {
        if (this.#ghInflightUpserts.has(ev.name)) this.#ghInflightDeleted.add(ev.name);
        for (const [orig, cur] of this.#ghInflightRenames) {
          if (cur === ev.name) {
            this.#ghInflightRenames.delete(orig);
            this.#ghInflightDeleted.add(orig);
          }
        }
      }
      const remoteOrigin = prevRename ? prevRename.from : (ev.remoteSha ? ev.name : null);
      const originBaseSha = prevRename ? prevRename.baseSha : (ev.remoteSha ?? null);
      if (remoteOrigin) {
        this.#ghDeletes.set(remoteOrigin, originBaseSha);
      }
      this.#scheduler?.noteActivity();
    }
    if (changed) {
      this.#syncSchedulerCounts();
    }
    this.emit("changed");
  }

  /** Runs `fn`; on a 401 from GitHub, marks the session expired while keeping local files safe. */
  async #withAuth(fn) {
    try { return await fn(); }
    catch (e) {
      if (!is401(e)) throw e;
      auth.expire();
      throw new Error("GitHub token expired or revoked");
    }
  }

  /**
   * Resolves a GitHub conflict ("local" | "remote" | "both") for edit, delete-modify, or rename-modify conflicts.
   * Never silently ignores open dirty tabs, never auto-pushes a "-github" conflict copy, and never forces
   * an unrequested push of unrelated staged files.
   */
  async resolveConflict(name, choice) {
    const c = this.#conflicts.get(name);
    if (!c || auth.provider !== "github") return false;
    const remoteName = c.remoteName || c.name;
    const isRenamedConflict = c.kind === "rename-modify" || remoteName !== name;
    const storageErrorMessage = (err) => (err?.name === "QuotaExceededError"
      ? "This device's browser storage is full, so the conflict couldn't be resolved."
      : (err?.message || "Couldn't resolve conflict."));

    if (choice === "remote") {
      if (editors?.isFileDirty?.(name)) {
        const ok = await overlays.confirm({
          title: `Replace unsaved edits in ${name}?`,
          message: `${name} has unsaved edits in an open tab. Choosing the GitHub version will replace them.`,
          confirmLabel: "Use GitHub version",
          danger: true,
        });
        if (!ok) return false;
      }

      if (c.kind === "delete-modify") {
        try {
          StorageManager.saveLocalFile(remoteName, c.remoteContent, null, {
            modifiedTime: null, remoteId: c.remotePath, remoteSha: c.remoteSha, syncedModifiedTime: null, dirty: false,
          });
        } catch (err) {
          overlays.toast(storageErrorMessage(err), "error");
          return false;
        }
        this.#conflicts.delete(name);
        this.#errors.delete(name);
        this.#ghDeletes.delete(remoteName);
        files.load();
        this.#syncSchedulerCounts();
        this.emit("changed");
        overlays.toast(`Restored ${remoteName} from GitHub.`, "ok");
        return true;
      }

      if (isRenamedConflict) {
        try {
          // Persist restored remote file BEFORE removing the local renamed copy so QuotaExceededError never loses both.
          StorageManager.saveLocalFile(remoteName, c.remoteContent, null, {
            modifiedTime: null, remoteId: c.remotePath, remoteSha: c.remoteSha, syncedModifiedTime: null, dirty: false,
          });
        } catch (err) {
          overlays.toast(storageErrorMessage(err), "error");
          return false;
        }
        if (name !== remoteName && files.exists(name)) StorageManager.deleteLocalFile(name);
        this.#conflicts.delete(name);
        this.#errors.delete(name);
        this.#ghRenames.delete(name);
        this.#queue.delete(name);
        files.load();
        editors?.reloadFile?.(remoteName);
        this.#syncSchedulerCounts();
        this.emit("changed");
        overlays.toast(`Restored ${remoteName} from GitHub.`, "ok");
        return true;
      }

      try {
        StorageManager.saveLocalFile(name, c.remoteContent, null, {
          modifiedTime: null, remoteId: c.remotePath, remoteSha: c.remoteSha, syncedModifiedTime: null, dirty: false,
        });
      } catch (err) {
        overlays.toast(storageErrorMessage(err), "error");
        return false;
      }
      this.#conflicts.delete(name);
      this.#errors.delete(name);
      this.#ghRenames.delete(name);
      this.#queue.delete(name);
      files.load();
      editors?.reloadFile?.(name);
      this.#syncSchedulerCounts();
      this.emit("changed");
      overlays.toast(`Updated ${name} with the GitHub version.`, "ok");
      return true;
    }

    if (choice === "both") {
      if (isRenamedConflict) {
        // Restore remote file cleanly under its original name AND keep the renamed file as a new local file.
        const cur = files.get(name);
        const localContent = editors?.getUnsavedContent?.(name) ?? cur?.content ?? null;
        try {
          StorageManager.saveLocalFile(remoteName, c.remoteContent, null, {
            modifiedTime: null, remoteId: c.remotePath, remoteSha: c.remoteSha, syncedModifiedTime: null, dirty: false,
          });
          if (cur) {
            StorageManager.saveLocalFile(name, localContent, new Date().toISOString(), {
              remoteId: null, remoteSha: null, syncedModifiedTime: null, dirty: true,
            });
          }
        } catch (err) {
          if (remoteName !== name) StorageManager.deleteLocalFile(remoteName);
          overlays.toast(storageErrorMessage(err), "error");
          return false;
        }
        this.#conflicts.delete(name);
        this.#errors.delete(name);
        this.#ghRenames.delete(name);
        if (cur) this.#queue.add(name);
        files.load();
        if (cur) editors?.reloadFile?.(name);
        this.#syncSchedulerCounts();
        this.emit("changed");
        overlays.toast(`Restored ${remoteName} from GitHub and kept ${name} staged locally. Review and commit when ready.`, "ok");
        return true;
      }

      // Standard edit conflict -> save GitHub version as `<name>-github.<ext>` locally WITHOUT pushing immediately!
      const copyName = suffixedName(name, "-github", (cand) => files.exists(cand));
      const cur = files.get(name);
      const localContent = editors?.getUnsavedContent?.(name) ?? cur?.content ?? null;
      let createdCopy = false;
      try {
        files.create(copyName, c.remoteContent);
        createdCopy = true;
        if (cur) {
          StorageManager.saveLocalFile(name, localContent, new Date().toISOString(), {
            remoteId: c.remotePath, remoteSha: c.remoteSha, syncedModifiedTime: null, dirty: true,
          });
        }
      } catch (err) {
        if (createdCopy) files.remove(copyName);
        overlays.toast(storageErrorMessage(err), "error");
        return false;
      }
      this.#conflicts.delete(name);
      this.#errors.delete(name);
      if (cur) {
        files.load({ silent: true });
        files.setMeta(name, { remoteId: c.remotePath, remoteSha: c.remoteSha });
        editors?.reloadFile?.(name);
        this.#queue.add(name);
      }
      this.#syncSchedulerCounts();
      this.emit("changed");
      overlays.toast(`Saved GitHub's version as ${copyName}. Review and merge your files, then Commit & push when ready.`, "ok");
      return true;
    }

    // "local": acknowledge remoteSha as resolved base and leave staged for user's next commit (no forced immediate push!).
    if (c.kind === "delete-modify") {
      this.#conflicts.delete(name);
      this.#errors.delete(name);
      this.#ghDeletes.set(remoteName, c.remoteSha);
      this.#syncSchedulerCounts();
      this.emit("changed");
      overlays.toast(`Kept deletion of ${remoteName} staged for your next GitHub commit.`, "ok");
      return true;
    }

    const cur = files.get(name);
    const localContent = editors?.getUnsavedContent?.(name) ?? cur?.content ?? null;
    if (cur) {
      try {
        StorageManager.saveLocalFile(name, localContent, new Date().toISOString(), {
          remoteId: c.remotePath, remoteSha: c.remoteSha, syncedModifiedTime: null, dirty: true,
        });
      } catch (err) {
        overlays.toast(storageErrorMessage(err), "error");
        return false;
      }
    }
    this.#conflicts.delete(name);
    this.#errors.delete(name);
    if (isRenamedConflict) {
      this.#ghRenames.set(name, { from: remoteName, baseSha: c.remoteSha });
    }
    if (cur) {
      files.load({ silent: true });
      files.setMeta(name, { remoteId: c.remotePath, remoteSha: c.remoteSha });
      editors?.reloadFile?.(name);
      this.#queue.add(name);
    }
    this.#syncSchedulerCounts();
    this.emit("changed");
    overlays.toast(
      isRenamedConflict
        ? `Kept renamed copy ${name} staged for your next GitHub commit.`
        : `Kept your local copy of ${name}. Ready to commit & push.`,
      "ok"
    );
    return true;
  }

  /** Explicit user-triggered GitHub commit & push: flushes open editors first, then commits atomically. */
  async commitAndPush({ message = "", skipSave = false } = {}) {
    if (auth.provider !== "github" || !auth.user || auth.expired) return { ok: false, failedCount: 0, created: false, commitSha: null };
    if (!skipSave && editors?.saveAllFiles) {
      const savedAll = await editors.saveAllFiles();
      if (!savedAll) return { ok: false, failedCount: 1, created: false, commitSha: null };
    }
    this.#scheduler?.clearFatalPause();
    return this.flush({ message });
  }

  /** Pull-only check for GitHub: never discards typed commit messages or unexpectedly pushes. */
  async pullOnly() {
    if (auth.provider !== "github" || !auth.user || auth.expired) return;
    return this.syncAll();
  }

  /**
   * Zero-cost ETag freshness check (304 Not Modified costs 0 GitHub API quota).
   * Always sends If-None-Match so manual clicks still benefit from free 304s, while recovering
   * from earlier partial download errors when `force === true`. Passes the fetched head into
   * `syncAll` to avoid fetching `/git/ref/heads/{branch}` twice.
   */
  async checkRemoteUpdates({ force = false, silent = false } = {}) {
    if (auth.provider !== "github" || !auth.user || auth.expired || this.syncing || this.#reconciling || this.#checkingRemote) {
      return { checked: false };
    }
    // Manual click after a prior loadError or per-file download error: re-run full syncAll to retry failed files!
    if (force && (this.loadError || this.#errors.size > 0)) {
      await this.syncAll();
      return { checked: true, updated: !this.loadError };
    }

    const checkWorkspace = StorageManager.currentUserEmail;
    this.#checkingRemote = true;
    this.emit("changed");
    try {
      const res = await this.#withAuth(() => GitHubSync.checkRemoteHead({ etag: this.#refEtag }));
      if (!auth.user || auth.provider !== "github" || StorageManager.currentUserEmail !== checkWorkspace) {
        return { checked: false };
      }
      if (res.etag) this.#refEtag = res.etag;
      this.#scheduler?.notePullChecked();
      this.#persistGitHubPending();
      if (!res.unchanged) {
        const hadConflictsBefore = this.#conflicts.size;
        this.#checkingRemote = false;
        await this.syncAll({
          prefetchedHead: { headSha: res.headSha, etag: res.etag, emptyRepo: res.emptyRepo },
        });
        if (!auth.user || auth.provider !== "github" || StorageManager.currentUserEmail !== checkWorkspace) {
          return { checked: false };
        }
        if (!this.loadError && this.#conflicts.size <= hadConflictsBefore) {
          const shortSha = GitHubSync.headSha ? ` (${GitHubSync.headSha.slice(0, 7)})` : "";
          overlays.toast(`Pulled latest changes from GitHub${shortSha}.`, "ok");
        }
        return { checked: true, updated: true };
      }
      this.lastSync = Date.now();
      if (!silent) overlays.toast("GitHub branch is already up to date.", "info");
      return { checked: true, updated: false };
    } catch (e) {
      if (!silent && auth.user && StorageManager.currentUserEmail === checkWorkspace) {
        overlays.toast(`Couldn't check GitHub: ${e?.message || e}`, "error");
      }
      return { checked: false, error: e };
    } finally {
      this.#checkingRemote = false;
      this.emit("changed");
    }
  }

  /** Runs all queued GitHub mutations. Returns { ok, failedCount, commitSha?, created? }. */
  async flush({ message = "" } = {}) {
    if (this.#reconcilePromise) await this.#reconcilePromise.catch(() => { });
    if (this.#running) return this.#running;
    if (!auth.user || auth.provider !== "github" || auth.expired || !this.pending) {
      return { ok: true, failedCount: 0, created: false, commitSha: null };
    }
    const run = () => this.#flushGitHub({ message });
    // Serialize pushes across browser tabs via Web Locks API when available (RACE-4).
    this.#running = globalThis.navigator?.locks?.request
      ? globalThis.navigator.locks.request("wedger_gh_flush", run)
      : run();
    return this.#running;
  }

  async #flushGitHub({ message = "" } = {}) {
    const pushWorkspace = StorageManager.currentUserEmail;
    const isSameWorkspace = () => auth.user && auth.provider === "github" && StorageManager.currentUserEmail === pushWorkspace;
    this.syncing = true; this.emit("changed");
    let failedCount = 0;
    let pushFatal = false;
    let pushReason = null;
    let retryAfterMs = null;
    let committed = false;
    let commitSha = null;
    let created = false;
    let aborted = false;

    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!isSameWorkspace()) { aborted = true; break; }
        this.#ghInflightUpserts.clear();
        this.#ghInflightRenames.clear();
        this.#ghInflightDeleted.clear();

        const upserts = [];
        const upsertNames = new Set();
        const renames = [];
        const committedRenames = new Map(); // to -> from included in this batch
        const deleteSet = new Set(this.#ghDeletes.keys());

        for (const [to, info] of this.#ghRenames) {
          if (this.#conflicts.has(to)) continue;
          const from = info?.from;
          if (!from) continue;
          if (files.exists(to)) {
            renames.push({ from, to });
            committedRenames.set(to, from);
            deleteSet.add(from);
            this.#queue.add(to);
          } else {
            deleteSet.add(from);
          }
        }

        for (const name of [...this.#queue]) {
          if (this.#conflicts.has(name)) continue;
          const f = files.get(name);
          if (!f) { this.#queue.delete(name); continue; }
          upserts.push({ name, content: f.content });
          upsertNames.add(name);
          this.#ghInflightUpserts.set(name, f.content);
        }

        const deletes = [...deleteSet].filter((d) => !upsertNames.has(d));

        if (!upserts.length && !deletes.length) {
          committed = true;
          created = false;
          commitSha = GitHubSync.headSha;
          break;
        }

        const res = await this.#withAuth(() => GitHubSync.pushBatch({ upserts, deletes, renames, message }));
        if (!isSameWorkspace() || res?.aborted) {
          aborted = true;
          break;
        }
        if (res.needReconcile) {
          if (attempt === 0) {
            // Reconcile without triggering a second concurrent flush, then retry inside this single lock!
            this.syncing = false;
            await this.syncAll();
            if (!isSameWorkspace()) { aborted = true; break; }
            if (this.loadError) {
              failedCount++;
              pushReason = this.loadError;
              break;
            }
            if (!this.pending) {
              committed = this.#conflicts.size === 0;
              failedCount = this.#conflicts.size;
              created = false;
              commitSha = GitHubSync.headSha;
              break;
            }
            this.syncing = true; this.emit("changed");
            continue;
          }
          failedCount++;
          pushReason = "GitHub branch changed while syncing.";
          overlays.toast("GitHub branch changed while syncing. Click Commit & push to retry.", "error");
          break;
        }

        const nowIso = new Date().toISOString();
        const folder = GitHubSync.repo?.folder || "";
        for (const { name, content } of upserts) {
          const blobSha = res.blobShas.get(name) ?? null;
          const remotePath = toRepoPath(name, folder);

          // RACE-3 #1: File was deleted locally while its push was in flight -> queue remote delete immediately!
          if (this.#ghInflightDeleted.has(name)) {
            this.#ghInflightDeleted.delete(name);
            this.#queue.delete(name);
            this.#ghRenames.delete(name);
            this.#errors.delete(name);
            if (blobSha) this.#ghDeletes.set(name, blobSha);
            continue;
          }

          // RACE-3 #3: File was renamed locally while its push was in flight -> link rename to committed remote path & SHA!
          const renamedTo = this.#ghInflightRenames.get(name);
          if (renamedTo) {
            this.#ghInflightRenames.delete(name);
            this.#queue.delete(name);
            if (files.exists(renamedTo)) {
              if (blobSha) {
                files.setMeta(renamedTo, { remoteId: remotePath, remoteSha: blobSha });
                StorageManager.updateLocalRemoteMeta(renamedTo, { remoteId: remotePath, remoteSha: blobSha, dirty: true });
              }
              this.#ghRenames.set(renamedTo, { from: name, baseSha: blobSha });
              this.#queue.add(renamedTo);
            } else if (blobSha) {
              this.#ghDeletes.set(name, blobSha);
            }
            continue;
          }

          const cur = files.get(name);
          const stillSame = cur && cur.content === content;
          if (cur && blobSha) {
            files.setMeta(name, { remoteId: remotePath, remoteSha: blobSha });
          }
          if (stillSame) {
            StorageManager.markLocalSynced(name, remotePath, nowIso, { remoteId: remotePath, remoteSha: blobSha });
            this.#queue.delete(name);
          } else if (cur && blobSha) {
            // RACE-3 #2: Edited mid-push (V2 locally while V1 landed) -> persist V1 remoteSha while keeping dirty: true!
            StorageManager.updateLocalRemoteMeta(name, { remoteId: remotePath, remoteSha: blobSha, dirty: true });
          }

          // Only remove #ghRenames if it still matches the exact rename committed in this batch.
          const curRen = this.#ghRenames.get(name);
          if (curRen && committedRenames.get(name) === curRen.from) {
            this.#ghRenames.delete(name);
          }
          this.#errors.delete(name);
        }

        for (const d of deletes) {
          if (!this.#ghInflightDeleted.has(d)) this.#ghDeletes.delete(d);
        }
        this.#refEtag = null;
        this.#restoredPendingCount = 0;
        this.lastSync = Date.now();
        committed = true;
        commitSha = res.commitSha ?? GitHubSync.headSha;
        created = res.created !== false;
        break;
      }
    } catch (e) {
      if (!isSameWorkspace()) {
        aborted = true;
      } else {
        failedCount++;
        pushReason = e?.message || "GitHub push failed";
        retryAfterMs = e?.retryAfterMs ?? null;
        pushFatal = e?.status === 401
          || (e?.status === 403 && e?.code === "forbidden")
          || e?.code === "branch_missing"
          || e?.code === "branch_protected";

        // BUG-7: If empty-repo bootstrap committed file #1 before step 2 failed, mark file #1 synced accurately!
        if (e?.partialBlobShas && Array.isArray(e.partialCommittedNames)) {
          const nowIso = new Date().toISOString();
          const folder = GitHubSync.repo?.folder || "";
          for (const name of e.partialCommittedNames) {
            const blobSha = e.partialBlobShas.get(name) ?? null;
            const remotePath = toRepoPath(name, folder);
            const sentContent = this.#ghInflightUpserts.get(name);
            const cur = files.get(name);
            if (cur && blobSha) {
              files.setMeta(name, { remoteId: remotePath, remoteSha: blobSha });
              if (cur.content === sentContent) {
                StorageManager.markLocalSynced(name, remotePath, nowIso, { remoteId: remotePath, remoteSha: blobSha });
                this.#queue.delete(name);
              } else {
                StorageManager.updateLocalRemoteMeta(name, { remoteId: remotePath, remoteSha: blobSha, dirty: true });
              }
            }
            this.#errors.delete(name);
          }
        }

        if (auth.user) {
          console.error("GitHub push failed:", e);
          for (const name of this.#queue) {
            if (!this.#conflicts.has(name)) this.#errors.set(name, e.message);
          }
          overlays.toast(`Couldn't push to GitHub: ${e.message}`, "error");
        }
      }
    } finally {
      this.#ghInflightUpserts.clear();
      this.#ghInflightRenames.clear();
      this.#ghInflightDeleted.clear();
      this.syncing = false;
      this.#running = null;
      if (!aborted && isSameWorkspace()) {
        this.#syncSchedulerCounts();
        if (failedCount) {
          this.#scheduler?.recordPushResult({ ok: false, fatal: pushFatal, reason: pushReason, retryAfterMs });
        } else if (committed) {
          this.#scheduler?.recordPushResult({ ok: true });
        }
      }
      this.emit("changed");
    }

    if (aborted) return { ok: false, failedCount: 0, commitSha: null, created: false, aborted: true };
    return { ok: failedCount === 0, failedCount, commitSha, created };
  }

  /** Full two-way reconcile with GitHub (on connect, and from "Check GitHub"). */
  async syncAll({ prefetchedHead = null } = {}) {
    if (!auth.user || auth.provider !== "github" || auth.expired || this.syncing || this.#reconciling) return;
    const syncWorkspace = StorageManager.currentUserEmail;
    this.syncing = true; this.#reconciling = true; this.loadError = null; this.emit("changed");
    this.#reconcilePromise = (async () => {
      try {
        const out = await this.#withAuth(() => GitHubSync.syncAll(StorageManager, {
          pendingDeletes: this.#ghDeletes,
          pendingRenames: this.#ghRenames,
          prefetchedHead,
          isDirtyFile: (name) => editors?.isFileDirty?.(name) === true,
          getUnsavedContent: (name) => editors?.getUnsavedContent?.(name) ?? null,
        }));
        if (!auth.user || auth.provider !== "github" || StorageManager.currentUserEmail !== syncWorkspace || !out) return;
        files.reconcile(out.results);
        this.#conflicts.clear();
        for (const c of out.conflicts) this.#conflicts.set(c.name, c);
        for (const delName of out.resolvedDeletes ?? []) {
          this.#ghDeletes.delete(delName);
        }
        for (const r of out.results) {
          if (r.status === "error") this.#errors.set(r.name, r.error ?? "Couldn't download it from GitHub.");
          else this.#errors.delete(r.name);
          if (r.status === "synced_local_newer") this.#queue.add(r.name);
          else if (r.status === "synced") this.#queue.delete(r.name);
        }
        if (out.etag) this.#refEtag = out.etag;
        this.#hasSubfolders = !!out.hasSubfolders;
        this.#scheduler?.notePullChecked();
        if (out.truncated) {
          overlays.toast("This GitHub folder has too many entries to list completely; remote deletion cleanup was skipped. Consider selecting a subfolder in GitHub sync.", "info", 7000);
        }
        if (out.conflicts.length) {
          const names = out.conflicts.map((c) => c.name).join(", ");
          overlays.toast(`Sync conflict in ${names}. Open GitHub sync to compare and choose which copy to keep.`, "error");
        }
        this.lastSync = Date.now();
      } catch (e) {
        console.error("GitHub sync failed", e);
        if (auth.user) {
          const isOffline = e?.code === "network" || (typeof navigator !== "undefined" && navigator.onLine === false);
          this.loadError = e?.message || "Couldn't load your files from GitHub.";
          const toastMsg = isOffline
            ? "Couldn't reach GitHub. Working offline; changes will sync later."
            : this.loadError;
          overlays.toast(toastMsg, "error");
        }
      } finally {
        this.syncing = false; this.#reconciling = false; this.#reconcilePromise = null;
        this.#syncSchedulerCounts();
        this.emit("changed");
      }
    })();
    return this.#reconcilePromise;
  }
  refresh(opts) { return this.syncAll(opts); }
}

/* ------------------------------------------------------------------- reports */
export const REPORT_LABELS = {
  check: "Check", checkstrict: "Strict check", accounts: "Accounts", payees: "Payees", commodities: "Commodities",
  tags: "Tags", descriptions: "Descriptions", codes: "Codes", notes: "Notes", files: "Files", accounttypes: "Account types",
  balance: "Balance", multibalance: "Multi-period balance", register: "Register", aregister: "Account register",
  print: "Print", prices: "Prices", stats: "Journal stats", activity: "Activity",
  holdings: "Holdings", lots: "Lots", roi: "Return on investment", close: "Closing / opening entries",
  balancesheet: "Balance sheet", balancesheetequity: "Balance sheet with equity", bse: "Balance sheet with equity",
  incomestatement: "Income statement", cashflow: "Cash flow", budget: "Budget report",
  chart: "Chart", printtext: "Journal text",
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
  async run(type, { file, text, query = "", forecast = false, options = null, focus = true, label } = {}) {
    const format = inputFormatOf(file);
    const entry = this.#add({ type, label: label ?? REPORT_LABELS[type] ?? type, file, format, query, forecast: forecast && format === "journal", ...(options ? { options } : {}) });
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
    const runId = (entry._run = (entry._run ?? 0) + 1);
    const t0 = performance.now();
    try {
      const source = text ?? files.get(entry.file)?.content;
      if (source == null) throw new Error(`"${entry.file}" no longer exists.`);
      let result = await engine.report(entry.type, source, { query: entry.query, forecast: entry.forecast, format: entry.format, ...(entry.options ? { options: entry.options } : {}) });
      if (entry._run !== runId || !this.entries.includes(entry)) return;
      if (result?.ok !== false && entry.format !== "journal" && result?.meta) {
        // What the reader must know about a time report (running sessions, rounding, the engine's clock).
        result = { ...result, meta: { ...result.meta, notes: timeReportNotes(entry.format, source, result.meta, entry.type) } };
      }
      entry.result = result;
      entry.status = result?.ok === false ? "error" : "ok";
      entry.error = result?.ok === false ? (result.error ?? "The report failed.") : null;
    } catch (err) {
      if (entry._run !== runId || !this.entries.includes(entry)) return;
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
    if (final !== name) {
      try { files.rename(name, final); }
      catch (err) { overlays.toast(err?.message || `Couldn't rename "${name}".`, "error"); return null; }
    }
    return final;
  },
  async remove(name) {
    const msg = !auth.user
      ? "This removes the file from this device. It can't be undone."
      : "This removes the file from this device and queues its deletion for your next GitHub commit. (Older versions remain in Git history on GitHub.)";
    const ok = await overlays.confirm({
      title: `Delete ${name}?`,
      message: msg,
      confirmLabel: "Delete", danger: true,
    });
    if (ok) files.remove(name);
    return ok;
  },
  duplicate(name) {
    try {
      const copy = files.duplicate(name);
      host.open(`file:${copy.name}`);
      return copy.name;
    } catch (err) {
      overlays.toast(err?.message || `Couldn't duplicate "${name}".`, "error");
      return null;
    }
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
          if (e.file === ev.oldName) {
            e.file = ev.name;
            e.format = inputFormatOf(ev.name);
            if (e.format !== "journal") e.forecast = false;
            moved = true;
          }
        }
        if (moved) reports.emit("changed");
      }
      else if (ev.kind === "remove") engine.removeFile(ev.name);
    });
    sync.attach();
    auth.init();                                                    // may restore a saved GitHub session and start syncing
  },

  /** Called once by main.js so special files can open/close tabs without importing the editor service. */
  bind(editorService) {
    editors = editorService;
    editors?.on?.("dirtychange", () => sync.noteEditorStateChanged());
  },
  open: (uri, opts) => editors.open(uri, opts),
  close: (uri) => editors.closeByUri(uri),
  isFileDirty: (name) => editors?.isFileDirty?.(name) ?? false,
  reloadFile: (name) => editors?.reloadFile?.(name),
  /** Opens the locator's file and shows that exact record (Activity uses this). Resolves { ok } or { ok:false, reason, message }. */
  reveal: (locator) => editors.reveal(`file:${locator.file}`, locator),
};


