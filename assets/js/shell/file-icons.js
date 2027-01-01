/* file-icons.js — the single mapping and DOM factory for filetype icons.
 *
 * Each type is a monochrome SVG used as a CSS mask. The mask supplies the shape; the
 * element's background-color: currentColor supplies its colour. This keeps file icons
 * consistent with the rest of Wedger and automatically adapts to light/dark themes.
 */
import { ASSETS, extOf, fileUri, h } from "./core.js";
import { isConfigFile, resolveIncludePath } from "./paths.js";

/* CUSTOMISE FILE ICON PATHS HERE.
 * Every path is relative to the /assets/ directory and is the single source of truth
 * for file-type icons across the sidebar, tabs, Activity and any other view. */
export const FILE_ICON_PATHS = {
  ".journal": "icons/journal.svg",
  ".hledger": "icons/journal.svg",
  ".prices": "icons/journal.svg",
  ".timeclock": "icons/timeclock.svg",
  ".timedot": "icons/timedot.svg",
  ".csv": "icons/csv.svg",
  ".rules": "icons/rules.svg",
};

const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

/** The configured path for a file name (relative to /assets/), or null for an unknown extension. */
export function fileIconPath(filename) {
  if (isConfigFile(filename)) return "icons/settings.svg";
  const ext = extOf(String(filename ?? ""));
  return ext && has(FILE_ICON_PATHS, ext) ? FILE_ICON_PATHS[ext] : null;
}

/** { ext, path, url, known } — `url` is absolute (baseurl-safe); `known` is false for the generic fallback. */
export function fileIconForName(filename) {
  const ext = extOf(String(filename ?? ""));
  const path = fileIconPath(filename);
  return { ext, path, url: path ? new URL(path, ASSETS).href : null, known: !!path };
}

/** A filetype mask, or the generic file icon for an unknown extension. */
export function fileIconEl(filename, { className = "" } = {}) {
  const { ext, url, known } = fileIconForName(filename);
  const classes = known ? `file-icon file-icon--${ext.slice(1)} ${className}` : `icon icon--file file-icon-fallback ${className}`;
  const attrs = { class: classes.trim(), "aria-hidden": "true" };
  if (known && url) attrs.style = `--file-icon: url("${url}")`;
  return h("span", attrs);
}

/** For tests and tooling: every distinct path the configuration refers to. */
export const configuredIconPaths = () => [...new Set(Object.values(FILE_ICON_PATHS))];

/**
 * Resolves a filename or relative include path (possibly prefixed with "./", "../", or "/" from WASM output)
 * against the workspace file store, optionally relative to `fromFile`.
 */
export function resolveWorkspaceFile(rawName, host, { fromFile = "" } = {}) {
  const s = String(rawName ?? "").trim().replaceAll("\\", "/");
  if (!s || !host?.files?.exists) return null;
  if (host.files.exists(s)) return s;
  if (fromFile) {
    const rel = resolveIncludePath(fromFile, s);
    if (rel.ok && host.files.exists(rel.path)) return rel.path;
  }
  const clean = s.replace(/^(?:\.\/|\/)+/, "");
  if (clean && clean !== s && host.files.exists(clean)) return clean;
  return null;
}

/**
 * Renders a filename as a clickable button that opens the file when it exists in the workspace,
 * or as plain text (never a dead link) if the file isn't present.
 */
export function fileLinkEl(rawName, host, { showIcon = false, label = null, className = "", stopPropagation = false, fromFile = "", onOpen = null } = {}) {
  const display = String(label ?? rawName ?? "");
  const target = resolveWorkspaceFile(rawName, host, { fromFile });
  const iconNode = showIcon ? fileIconEl(target ?? rawName) : null;
  const nameNode = h("span", { class: "file-link__name" }, display);
  if (!target) {
    return h("span", { class: `file-link--missing ${className}`.trim() }, iconNode, nameNode);
  }
  return h("button", {
    class: `file-link ${className}`.trim(),
    type: "button",
    dataset: { fileLink: target },
    title: `Open ${target}`,
    "aria-label": `Open ${target}`,
    onclick: (e) => {
      e.preventDefault();
      if (stopPropagation) e.stopPropagation();
      if (!host.files.exists(target)) {
        host.notify?.(`“${target}” no longer exists.`, "info");
        return;
      }
      if (typeof onOpen === "function") onOpen(target, e);
      else host.open(fileUri(target));
    },
  }, iconNode, nameNode);
}
