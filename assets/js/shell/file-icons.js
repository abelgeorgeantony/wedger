/* file-icons.js — the single mapping and DOM factory for filetype icons.
 *
 * Each type is a monochrome SVG used as a CSS mask. The mask supplies the shape; the
 * element's background-color: currentColor supplies its colour. This keeps file icons
 * consistent with the rest of Wedger and automatically adapts to light/dark themes.
 */
import { ASSETS, extOf, h } from "./core.js";

/* CUSTOMISE FILE ICON PATHS HERE.
 * Every path is relative to the /assets/ directory and is the single source of truth
 * for file-type icons across the sidebar, tabs, Activity and any other view. */
export const FILE_ICON_PATHS = {
  ".journal": "icons/journal.svg",
  ".timeclock": "icons/timeclock.svg",
  ".timedot": "icons/timedot.svg",
  ".csv": "icons/csv.svg",
  ".rules": "icons/rules.svg",
};

const has = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

/** The configured path for a file name (relative to /assets/), or null for an unknown extension. */
export function fileIconPath(filename) {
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
