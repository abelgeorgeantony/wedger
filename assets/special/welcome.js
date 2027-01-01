/* special/welcome.js — controller for the Welcome page ("Try sample workspace" action).
 *
 * The sample workspace button is only meant for first-time visitors who haven't used Wedger yet.
 * It stays hidden once the user has files, is connected to GitHub, has run reports, or shows any
 * persisted history in browser storage (settings, shortcuts, saved files, tabs, or prior usage).
 */
import { installSampleWorkspace } from "../js/shell/sample-workspace.js";
import { isConfigFile } from "../js/shell/paths.js";

const SEEN_KEY = "wedger_seen_user";
const TABS_KEY = "wedger_open_tabs";
const HISTORY_KEYS = [
  SEEN_KEY,
  "wedger_github_session",
  "wedger_shortcuts_v1",
  "wedger_recent_searches",
  "wedger_sidebar_width",
  "wedger_theme",
  "wedger_dark_mode",
  "wedger_font_size",
  "wedger_default_view",
  "wedger_line_numbers",
  "wedger_auto_save",
  "wedger_number_grouping",
  "wedger_default_commodity",
  "wedger_restore_tabs",
  "wedger_week_start",
  "wedger_gh_sync_mode",
  "wedger_gh_commit_interval",
  "wedger_gh_warn_close",
];

function safeGet(store, key) {
  try { return store?.getItem?.(key) ?? null; } catch { return null; }
}

function safeKeys(store) {
  try {
    if (!store || typeof store.length !== "number") return [];
    const out = [];
    for (let i = 0; i < store.length; i++) {
      const k = store.key(i);
      if (k != null) out.push(k);
    }
    return out;
  } catch { return []; }
}

const defaultStorage = () => {
  try { return globalThis.localStorage ?? globalThis.window?.localStorage ?? null; } catch { return null; }
};

const defaultSession = () => {
  try { return globalThis.sessionStorage ?? globalThis.window?.sessionStorage ?? null; } catch { return null; }
};

export function markReturningUser(storage = defaultStorage()) {
  try { storage?.setItem?.(SEEN_KEY, "1"); } catch { /* storage blocked */ }
}

function isConfigVfsKey(key) {
  if (key.startsWith("hledger_vfs_v2_")) {
    const sep = key.indexOf(":", "hledger_vfs_v2_".length);
    return sep >= 0 && isConfigFile(key.slice(sep + 1));
  }
  if (key.startsWith("hledger_vfs_")) {
    return key.toLowerCase().endsWith("_wedger.config");
  }
  return false;
}

/** True when any signal indicates the user is not brand new to Wedger. */
export function isExistingUser(host, { storage = defaultStorage(), session = defaultSession() } = {}) {
  if ((host?.files?.list?.() ?? []).some((f) => !isConfigFile(f?.name))) return true;
  if (host?.auth?.user) return true;
  if ((host?.auth?.guestFiles?.() ?? []).some((f) => !isConfigFile(f?.name))) return true;

  if (safeGet(session, "wedger_github_session") != null) return true;
  for (const key of HISTORY_KEYS) {
    if (safeGet(storage, key) != null) return true;
  }
  for (const key of safeKeys(storage)) {
    if (key.startsWith("wedger_gh_pending_")) return true;
    if (key.startsWith("hledger_vfs_") && !isConfigVfsKey(key)) return true;
  }

  const rawTabs = safeGet(storage, TABS_KEY);
  if (rawTabs) {
    try {
      const parsed = JSON.parse(rawTabs);
      const open = Array.isArray(parsed?.open) ? parsed.open : [];
      if (open.some((uri) => typeof uri === "string" && uri && uri !== "wedger:welcome")) return true;
    } catch { /* ignore malformed tab data */ }
  }
  return false;
}

export function mount({ root, host }) {
  const btn = root.querySelector('[data-act="try-sample"]');
  if (!btn) return {};

  const syncVisibility = () => {
    const existing = isExistingUser(host);
    if (existing && ((host.files?.list?.() ?? []).some((f) => !isConfigFile(f?.name)) || host.auth?.user)) {
      markReturningUser();
    }
    btn.hidden = existing;
  };

  let busy = false;
  const onClick = async () => {
    if (busy) return;
    busy = true;
    btn.disabled = true;
    try {
      markReturningUser();
      await installSampleWorkspace(host);
      syncVisibility();
    } catch (err) {
      host.notify(err?.message ?? "Couldn't create the sample workspace.", "error");
    } finally {
      busy = false;
      btn.disabled = false;
    }
  };

  syncVisibility();
  btn.addEventListener("click", onClick);
  const offs = [
    host.files?.on?.("changed", syncVisibility),
    host.auth?.on?.("changed", syncVisibility),
  ].filter(Boolean);

  return {
    onShow() { syncVisibility(); },
    dispose() {
      btn.removeEventListener("click", onClick);
      offs.forEach((off) => off());
    },
  };
}
