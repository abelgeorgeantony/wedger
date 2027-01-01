/* config.js — single-source-of-truth schema, hardware profile detection, deterministic JSON
 * serialization, legacy localStorage migration, and 3-way field-level merge for `wedger.config`.
 *
 * Pure & injectable so every rule can be unit-tested without DOM or network.
 */
import {
  COMMANDS,
  STORAGE_KEY as LEGACY_SHORTCUTS_KEY,
  isMacPlatform,
  sanitizeStored,
  sanitizeOverrides,
  bindingsToOverrides,
} from "./keyboard-shortcuts.js";

export const CONFIG_VERSION = 1;
export const PROFILES = ["desktop", "mobile"];

export const GENERAL_DEFAULTS = Object.freeze({
  autoSave: true,
  defaultCommodity: "",
  numberGrouping: "auto",
  restoreTabs: true,
  theme: "system",
  weekStart: "monday",
});

export const DESKTOP_DEFAULTS = Object.freeze({
  defaultView: "rendered",
  fontSize: 14,
  lineNumbers: true,
  shortcuts: Object.freeze({}),
});

export const MOBILE_DEFAULTS = Object.freeze({
  defaultView: "rendered",
  fontSize: 15,
  lineNumbers: false,
});

export const PROFILE_DEFAULTS = Object.freeze({
  desktop: DESKTOP_DEFAULTS,
  mobile: MOBILE_DEFAULTS,
});

export const GENERAL_KEYS = Object.freeze(Object.keys(GENERAL_DEFAULTS));
export const PROFILE_KEYS = Object.freeze(["defaultView", "fontSize", "lineNumbers"]);

/** Device-local GitHub sync settings that NEVER enter `wedger.config`. */
export const LOCAL_SETTINGS_SCHEMA = Object.freeze({
  githubSyncMode: Object.freeze({ key: "wedger_gh_sync_mode", type: "string", default: "smart", options: ["smart", "manual"], tier: "local" }),
  githubCommitIntervalMin: Object.freeze({ key: "wedger_gh_commit_interval", type: "number", default: 15, min: 5, max: 60, tier: "local" }),
  githubWarnOnClose: Object.freeze({ key: "wedger_gh_warn_close", type: "bool", default: true, tier: "local" }),
});

export const CONFIG_SETTINGS_SCHEMA = Object.freeze({
  theme: Object.freeze({ type: "string", default: "system", options: ["system", "light", "dark"], tier: "general" }),
  autoSave: Object.freeze({ type: "bool", default: true, tier: "general" }),
  restoreTabs: Object.freeze({ type: "bool", default: true, tier: "general" }),
  defaultCommodity: Object.freeze({ type: "string", default: "", maxLength: 6, tier: "general" }),
  numberGrouping: Object.freeze({ type: "string", default: "auto", options: ["auto", "indian", "international", "none"], tier: "general" }),
  weekStart: Object.freeze({ type: "string", default: "monday", options: ["monday", "sunday"], tier: "general" }),
  fontSize: Object.freeze({ type: "number", default: 14, desktopDefault: 14, mobileDefault: 15, min: 11, max: 20, tier: "profile" }),
  defaultView: Object.freeze({ type: "string", default: "rendered", desktopDefault: "rendered", mobileDefault: "rendered", options: ["rendered", "raw"], tier: "profile" }),
  lineNumbers: Object.freeze({ type: "bool", default: true, desktopDefault: true, mobileDefault: false, tier: "profile" }),
});

export const ALL_SETTINGS_SCHEMA = Object.freeze({
  ...CONFIG_SETTINGS_SCHEMA,
  ...LOCAL_SETTINGS_SCHEMA,
});

export const LEGACY_STORAGE_KEYS = Object.freeze([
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
  LEGACY_SHORTCUTS_KEY,
]);

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const hasOwn = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

/* ----------------------------------------------------- hardware detection */
/**
 * Detects device profile from primary input hardware capability (never `window.innerWidth`).
 * - `(pointer: coarse)` and `(hover: none)` -> `"mobile"`
 * - Otherwise, if not `(pointer: fine)` and `Math.min(screen.width, screen.height) <= 720` -> `"mobile"`
 * - Otherwise -> `"desktop"`
 */
export function detectDeviceProfile({
  matchMedia = typeof globalThis.matchMedia === "function" ? globalThis.matchMedia.bind(globalThis) : null,
  screen = globalThis.screen ?? null,
} = {}) {
  const mq = (query) => {
    try { return !!matchMedia?.(query)?.matches; } catch { return false; }
  };
  if (mq("(pointer: coarse)") && mq("(hover: none)")) return "mobile";
  const w = Number(screen?.width);
  const h = Number(screen?.height);
  const minDim = (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) ? Math.min(w, h) : Infinity;
  if (!mq("(pointer: fine)") && minDim <= 720) return "mobile";
  return "desktop";
}

/** Subscribes to hardware input capability changes (e.g. tablet docking a keyboard/trackpad). */
export function watchDeviceProfile(onChange, {
  matchMedia = typeof globalThis.matchMedia === "function" ? globalThis.matchMedia.bind(globalThis) : null,
  screen = globalThis.screen ?? null,
} = {}) {
  if (typeof matchMedia !== "function" || typeof onChange !== "function") return () => {};
  let current = detectDeviceProfile({ matchMedia, screen });
  const handler = () => {
    const next = detectDeviceProfile({ matchMedia, screen });
    if (next !== current) {
      current = next;
      onChange(next);
    }
  };
  const lists = ["(pointer: coarse)", "(hover: none)", "(pointer: fine)"]
    .map((q) => { try { return matchMedia(q); } catch { return null; } })
    .filter((mql) => mql && typeof mql.addEventListener === "function");
  for (const mql of lists) mql.addEventListener("change", handler);
  return () => {
    for (const mql of lists) mql.removeEventListener?.("change", handler);
  };
}

/* ----------------------------------------------------- schema & defaults */
export function schemaFor(name, profile = "desktop") {
  const def = ALL_SETTINGS_SCHEMA[name];
  if (!def) return null;
  if (def.tier !== "profile") return { ...def };
  const p = profile === "mobile" ? "mobile" : "desktop";
  return {
    ...def,
    default: p === "mobile" ? def.mobileDefault : def.desktopDefault,
  };
}

/** Validates a value read from JSON strictly; returns `{ valid: true, value }` or `{ valid: false }`. */
export function validateJsonSetting(name, value) {
  const def = CONFIG_SETTINGS_SCHEMA[name];
  if (!def) return { valid: false };
  if (def.type === "bool") {
    return typeof value === "boolean" ? { valid: true, value } : { valid: false };
  }
  if (def.type === "number") {
    if (typeof value !== "number" || !Number.isFinite(value)) return { valid: false };
    const rounded = Math.round(value);
    if (rounded < def.min || rounded > def.max) return { valid: false };
    return { valid: true, value: rounded };
  }
  if (def.type === "string") {
    if (typeof value !== "string") return { valid: false };
    if (def.options) {
      return def.options.includes(value) ? { valid: true, value } : { valid: false };
    }
    const trimmed = value.trim();
    const out = def.maxLength ? trimmed.slice(0, def.maxLength) : trimmed;
    return { valid: true, value: out };
  }
  return { valid: false };
}

/** Coerces a programmatic `settings.set(name, value)` input to a valid value for `profile`. */
export function coerceSettingValue(name, value, profile = "desktop") {
  const def = schemaFor(name, profile);
  if (!def) throw new Error(`Unknown setting "${name}".`);
  if (def.type === "bool") return Boolean(value);
  if (def.type === "number") {
    const n = Number(value);
    return Number.isFinite(n)
      ? Math.min(def.max ?? Infinity, Math.max(def.min ?? -Infinity, Math.round(n)))
      : def.default;
  }
  if (def.type === "string") {
    const s = String(value ?? "");
    if (def.options) return def.options.includes(s) ? s : def.default;
    const trimmed = s.trim();
    return def.maxLength ? trimmed.slice(0, def.maxLength) : trimmed;
  }
  return def.default;
}

export function defaultConfigObject() {
  return {
    version: CONFIG_VERSION,
    general: { ...GENERAL_DEFAULTS },
    desktop: {
      defaultView: DESKTOP_DEFAULTS.defaultView,
      fontSize: DESKTOP_DEFAULTS.fontSize,
      lineNumbers: DESKTOP_DEFAULTS.lineNumbers,
      shortcuts: {},
    },
    mobile: { ...MOBILE_DEFAULTS },
  };
}

/* ------------------------------------------- deterministic serialization */
const TOP_KEY_ORDER = ["version", "general", "desktop", "mobile"];

function sortDeep(value, isTopLevel = false) {
  if (Array.isArray(value)) return value.map((item) => sortDeep(item, false));
  if (!isPlainObject(value)) return value;
  const keys = Object.keys(value);
  if (isTopLevel) {
    keys.sort((a, b) => {
      const ia = TOP_KEY_ORDER.indexOf(a);
      const ib = TOP_KEY_ORDER.indexOf(b);
      if (ia >= 0 && ib >= 0) return ia - ib;
      if (ia >= 0) return -1;
      if (ib >= 0) return 1;
      return a < b ? -1 : a > b ? 1 : 0;
    });
  } else {
    keys.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }
  const out = {};
  for (const k of keys) {
    if (value[k] !== undefined) out[k] = sortDeep(value[k], false);
  }
  return out;
}

export function serializeConfig(doc) {
  const clean = isPlainObject(doc) ? { ...doc } : defaultConfigObject();
  if (!Number.isInteger(clean.version) || clean.version < 1) clean.version = CONFIG_VERSION;
  return `${JSON.stringify(sortDeep(clean, true), null, 2)}\n`;
}

export function defaultConfigText() {
  return serializeConfig(defaultConfigObject());
}

/* ------------------------------------------------ parsing & resolution */
function deepCloneJson(v) {
  if (Array.isArray(v)) return v.map(deepCloneJson);
  if (!isPlainObject(v)) return v;
  const out = {};
  for (const k of Object.keys(v)) out[k] = deepCloneJson(v[k]);
  return out;
}

/**
 * Parses `wedger.config` text safely.
 * - Syntax error or non-object JSON -> `{ ok: false, error, raw: null, sections: empty, shortcuts: {} }`
 * - Valid JSON object -> preserves unknown top-level & section keys in `raw`, extracts validated
 *   known keys into `sections` (ignoring invalid single-key values so they fall back cleanly).
 */
export function parseConfigText(text, { mac = isMacPlatform() } = {}) {
  const emptySections = { general: {}, desktop: {}, mobile: {} };
  if (typeof text !== "string" || !text.trim()) {
    return { ok: false, error: "wedger.config is empty.", raw: null, sections: emptySections, shortcuts: {} };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      error: `Invalid JSON in wedger.config: ${err?.message || "syntax error"}`,
      raw: null,
      sections: emptySections,
      shortcuts: {},
    };
  }
  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      error: "wedger.config must contain a JSON object at the top level.",
      raw: null,
      sections: emptySections,
      shortcuts: {},
    };
  }

  const rawGeneral = isPlainObject(parsed.general) ? parsed.general : {};
  const rawDesktop = isPlainObject(parsed.desktop) ? parsed.desktop : {};
  const rawMobile = isPlainObject(parsed.mobile) ? parsed.mobile : {};

  const general = {};
  // General keys + optional profile-key fallbacks placed inside `general`.
  for (const k of [...GENERAL_KEYS, ...PROFILE_KEYS]) {
    if (!hasOwn(rawGeneral, k)) continue;
    const v = validateJsonSetting(k, rawGeneral[k]);
    if (v.valid) general[k] = v.value;
  }

  const desktop = {};
  for (const k of PROFILE_KEYS) {
    if (!hasOwn(rawDesktop, k)) continue;
    const v = validateJsonSetting(k, rawDesktop[k]);
    if (v.valid) desktop[k] = v.value;
  }

  const mobile = {};
  for (const k of PROFILE_KEYS) {
    if (!hasOwn(rawMobile, k)) continue;
    const v = validateJsonSetting(k, rawMobile[k]);
    if (v.valid) mobile[k] = v.value;
  }

  const rawShortcuts = isPlainObject(rawDesktop.shortcuts) ? rawDesktop.shortcuts : {};
  const { overrides: shortcuts } = sanitizeOverrides(rawShortcuts, mac);

  return {
    ok: true,
    error: null,
    raw: deepCloneJson(parsed),
    sections: { general, desktop, mobile },
    shortcuts,
  };
}

/**
 * Validates `wedger.config` text and reports any malformed sections or known keys
 * whose values will fall back to defaults.
 */
export function validateConfigText(text, opts) {
  const parsed = parseConfigText(text, opts);
  if (!parsed.ok) return { ok: false, error: parsed.error, warnings: [] };
  const raw = parsed.raw;
  const warnings = [];
  for (const sec of ["general", "desktop", "mobile"]) {
    if (hasOwn(raw, sec) && !isPlainObject(raw[sec])) warnings.push(`${sec} (expected an object)`);
  }
  const rawGeneral = isPlainObject(raw.general) ? raw.general : {};
  for (const k of [...GENERAL_KEYS, ...PROFILE_KEYS]) {
    if (hasOwn(rawGeneral, k) && !validateJsonSetting(k, rawGeneral[k]).valid) warnings.push(`general.${k}`);
  }
  for (const sec of ["desktop", "mobile"]) {
    const rawSec = isPlainObject(raw[sec]) ? raw[sec] : {};
    for (const k of PROFILE_KEYS) {
      if (hasOwn(rawSec, k) && !validateJsonSetting(k, rawSec[k]).valid) warnings.push(`${sec}.${k}`);
    }
  }
  if (isPlainObject(raw.desktop) && hasOwn(raw.desktop, "shortcuts") && !isPlainObject(raw.desktop.shortcuts)) {
    warnings.push("desktop.shortcuts (expected an object)");
  }
  return { ok: true, error: null, warnings };
}

/**
 * Resolves a single setting for `profile` (`"desktop"` | `"mobile"`):
 * - General keys: `general[k] ?? GENERAL_DEFAULTS[k]`
 * - Profile keys: `profileSection[k] ?? general[k] ?? PROFILE_DEFAULTS[profile][k]`
 */
export function resolveSetting(parsed, name, profile = "desktop") {
  const def = CONFIG_SETTINGS_SCHEMA[name];
  if (!def) return undefined;
  const sections = parsed?.sections ?? { general: {}, desktop: {}, mobile: {} };
  if (def.tier === "general") {
    return hasOwn(sections.general, name) ? sections.general[name] : GENERAL_DEFAULTS[name];
  }
  const p = profile === "mobile" ? "mobile" : "desktop";
  const sec = sections[p] ?? {};
  if (hasOwn(sec, name)) return sec[name];
  if (hasOwn(sections.general, name)) return sections.general[name];
  return PROFILE_DEFAULTS[p][name];
}

/** Resolves all effective config values for `profile`. */
export function resolveAllSettings(parsed, profile = "desktop") {
  const out = {};
  for (const k of [...GENERAL_KEYS, ...PROFILE_KEYS]) {
    out[k] = resolveSetting(parsed, k, profile);
  }
  return out;
}

/**
 * Produces a canonical editable document object from a parsed config while preserving
 * unknown top-level and section keys for forward compatibility.
 */
export function toWritableConfigDoc(parsed) {
  const base = parsed?.raw && isPlainObject(parsed.raw) ? deepCloneJson(parsed.raw) : {};
  const prevGeneral = isPlainObject(base.general) ? base.general : {};
  const prevDesktop = isPlainObject(base.desktop) ? base.desktop : {};
  const prevMobile = isPlainObject(base.mobile) ? base.mobile : {};

  const nextGeneral = { ...prevGeneral };
  for (const k of GENERAL_KEYS) nextGeneral[k] = resolveSetting(parsed, k, "desktop");

  const nextDesktop = { ...prevDesktop };
  for (const k of PROFILE_KEYS) nextDesktop[k] = resolveSetting(parsed, k, "desktop");
  nextDesktop.shortcuts = { ...(parsed?.shortcuts ?? {}) };

  const nextMobile = { ...prevMobile };
  for (const k of PROFILE_KEYS) nextMobile[k] = resolveSetting(parsed, k, "mobile");

  return {
    ...base,
    version: Number.isInteger(base.version) && base.version >= CONFIG_VERSION ? base.version : CONFIG_VERSION,
    general: nextGeneral,
    desktop: nextDesktop,
    mobile: nextMobile,
  };
}

/* ------------------------------------------- legacy localStorage migration */
function safeLsGet(storage, key) {
  try { return storage?.getItem?.(key) ?? null; } catch { return null; }
}
function safeLsRemove(storage, key) {
  try { storage?.removeItem?.(key); } catch { /* ignore */ }
}

/**
 * One-time migration from scattered `localStorage` keys into a `wedger.config` object.
 * Returns `{ migrated: false, config: null, text: null }` if no legacy keys exist.
 * When legacy keys exist, migrates them (general -> general, profile -> detected profile,
 * shortcuts -> desktop.shortcuts) and deletes the migrated keys from `storage`.
 */
export function migrateLegacyLocalStorage(storage, {
  profile = detectDeviceProfile(),
  mac = isMacPlatform(),
  removeLegacy = true,
} = {}) {
  if (!storage) return { migrated: false, config: null, text: null };
  const raw = {};
  let foundAny = false;
  for (const key of LEGACY_STORAGE_KEYS) {
    const val = safeLsGet(storage, key);
    if (val != null) {
      raw[key] = val;
      foundAny = true;
    }
  }
  if (!foundAny) return { migrated: false, config: null, text: null };

  const p = profile === "mobile" ? "mobile" : "desktop";
  const cfg = defaultConfigObject();

  // General keys
  let themeRaw = raw.wedger_theme ?? null;
  if (themeRaw == null && raw.wedger_dark_mode != null) {
    themeRaw = raw.wedger_dark_mode === "1" ? "dark" : raw.wedger_dark_mode === "0" ? "light" : null;
  }
  if (themeRaw != null) {
    const v = validateJsonSetting("theme", themeRaw);
    if (v.valid) cfg.general.theme = v.value;
  }
  if (raw.wedger_auto_save != null) cfg.general.autoSave = raw.wedger_auto_save === "1";
  if (raw.wedger_restore_tabs != null) cfg.general.restoreTabs = raw.wedger_restore_tabs === "1";
  if (raw.wedger_default_commodity != null) {
    const v = validateJsonSetting("defaultCommodity", raw.wedger_default_commodity);
    if (v.valid) cfg.general.defaultCommodity = v.value;
  }
  if (raw.wedger_number_grouping != null) {
    const v = validateJsonSetting("numberGrouping", raw.wedger_number_grouping);
    if (v.valid) cfg.general.numberGrouping = v.value;
  }
  if (raw.wedger_week_start != null) {
    const v = validateJsonSetting("weekStart", raw.wedger_week_start);
    if (v.valid) cfg.general.weekStart = v.value;
  }

  // Profile keys -> active detected hardware profile
  if (raw.wedger_font_size != null) {
    const n = Number(raw.wedger_font_size);
    if (Number.isFinite(n)) {
      cfg[p].fontSize = Math.min(20, Math.max(11, Math.round(n)));
    }
  }
  if (raw.wedger_default_view != null) {
    const v = validateJsonSetting("defaultView", raw.wedger_default_view);
    if (v.valid) cfg[p].defaultView = v.value;
  }
  if (raw.wedger_line_numbers != null) {
    cfg[p].lineNumbers = raw.wedger_line_numbers === "1";
  }

  // Shortcuts -> always desktop.shortcuts (non-default overrides only)
  if (raw[LEGACY_SHORTCUTS_KEY] != null) {
    try {
      const parsedSc = JSON.parse(raw[LEGACY_SHORTCUTS_KEY]);
      const sanitized = sanitizeStored(parsedSc, mac);
      cfg.desktop.shortcuts = bindingsToOverrides(sanitized);
    } catch { /* ignore corrupt legacy shortcuts */ }
  }

  if (removeLegacy) {
    for (const key of LEGACY_STORAGE_KEYS) safeLsRemove(storage, key);
  }

  return { migrated: true, config: cfg, text: serializeConfig(cfg) };
}

/* ------------------------------------------- 3-way field-level JSON merge */
function jsonCanonical(v) {
  return JSON.stringify(sortDeep(v, false));
}

function jsonEqual(a, b) {
  return jsonCanonical(a) === jsonCanonical(b);
}

function mergeObjects3Way(baseObj, localObj, remoteObj, prefix = "") {
  const keys = [...new Set([
    ...Object.keys(baseObj),
    ...Object.keys(localObj),
    ...Object.keys(remoteObj),
  ])].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const out = {};
  const conflicts = [];

  for (const k of keys) {
    const path = prefix ? `${prefix}.${k}` : k;
    const hasB = hasOwn(baseObj, k);
    const hasL = hasOwn(localObj, k);
    const hasR = hasOwn(remoteObj, k);
    const vB = baseObj[k];
    const vL = localObj[k];
    const vR = remoteObj[k];

    // Both sides converged to the same state (including both deleted).
    if (hasL === hasR && (!hasL || jsonEqual(vL, vR))) {
      if (hasL) out[k] = deepCloneJson(vL);
      continue;
    }

    // Only remote changed (local equals base).
    if (hasL === hasB && (!hasL || jsonEqual(vL, vB))) {
      if (hasR) out[k] = deepCloneJson(vR);
      continue;
    }

    // Only local changed (remote equals base).
    if (hasR === hasB && (!hasR || jsonEqual(vR, vB))) {
      if (hasL) out[k] = deepCloneJson(vL);
      continue;
    }

    // Both sides changed differently. Recurse if both are plain objects.
    if (hasL && hasR && isPlainObject(vL) && isPlainObject(vR)) {
      const sub = mergeObjects3Way(isPlainObject(vB) ? vB : {}, vL, vR, path);
      if (sub.conflicts.length) conflicts.push(...sub.conflicts);
      else out[k] = sub.merged;
      continue;
    }

    conflicts.push(path);
  }

  return { merged: out, conflicts };
}

function hasDuplicateShortcutBindings(doc, mac) {
  const rawShortcuts = doc?.desktop?.shortcuts;
  if (!isPlainObject(rawShortcuts)) return false;
  const used = new Map();
  for (const cmd of COMMANDS) {
    const val = hasOwn(rawShortcuts, cmd.id) ? rawShortcuts[cmd.id] : cmd.default;
    if (typeof val !== "string" || !val) continue;
    if (used.has(val)) return true;
    used.set(val, cmd.id);
  }
  // Ensure sanitizeOverrides didn't silently drop any binding due to collision.
  const { bindings } = sanitizeOverrides(rawShortcuts, mac);
  for (const cmd of COMMANDS) {
    const expected = hasOwn(rawShortcuts, cmd.id) ? rawShortcuts[cmd.id] : cmd.default;
    if (typeof expected === "string" && bindings[cmd.id] !== expected) return true;
  }
  return false;
}

/**
 * Deterministic 3-way field-level JSON merge for `wedger.config`.
 * - If either local or remote is invalid JSON (or not an object), returns `{ ok: false, reason: "invalid-json" }`.
 * - If all changes across `general`, `desktop`, `desktop.shortcuts`, `mobile` (and unknown keys) are disjoint,
 *   returns `{ ok: true, merged, text, conflicts: [] }`.
 * - If the same key was changed differently on both sides (or merged shortcuts collide on one binding),
 *   returns `{ ok: false, reason: "conflict", conflicts }`.
 */
export function mergeConfigTexts(baseText, localText, remoteText, { mac = isMacPlatform() } = {}) {
  let localObj, remoteObj;
  try { localObj = JSON.parse(localText); } catch { return { ok: false, reason: "invalid-json", conflicts: ["<local>"] }; }
  try { remoteObj = JSON.parse(remoteText); } catch { return { ok: false, reason: "invalid-json", conflicts: ["<remote>"] }; }
  if (!isPlainObject(localObj) || !isPlainObject(remoteObj)) {
    return { ok: false, reason: "invalid-json", conflicts: ["<root>"] };
  }

  let baseObj = null;
  if (typeof baseText === "string" && baseText.trim()) {
    try {
      const parsedBase = JSON.parse(baseText);
      if (isPlainObject(parsedBase)) baseObj = parsedBase;
    } catch { /* fall through to default base */ }
  }
  if (!baseObj) baseObj = defaultConfigObject();

  const { merged, conflicts } = mergeObjects3Way(baseObj, localObj, remoteObj);
  if (conflicts.length) {
    return { ok: false, reason: "conflict", conflicts };
  }
  if (hasDuplicateShortcutBindings(merged, mac)) {
    return { ok: false, reason: "conflict", conflicts: ["desktop.shortcuts"] };
  }
  return { ok: true, merged, text: serializeConfig(merged), conflicts: [] };
}
