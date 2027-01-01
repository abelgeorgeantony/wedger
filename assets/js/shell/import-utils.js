/* import-utils.js — filename & relative path normalization for file, folder, and .zip imports. Pure. */
import { extOf } from "./core.js";
import {
  CONFIG_FILE,
  IGNORED_FOLDER_NAMES,
  MAX_SEGMENT_LENGTH,
  MAX_PATH_LENGTH,
  SANITIZE_SEGMENT_RE,
  isConfigFile,
  suffixedPath,
  validatePath,
} from "./paths.js";

export const NATIVE_IMPORT_EXTS = [".journal", ".hledger", ".prices", ".timeclock", ".timedot", ".csv", ".rules"];
export const JOURNAL_ALIAS_EXTS = [".ledger", ".j", ".txt"];
export const MAX_IMPORT_FILENAME = MAX_SEGMENT_LENGTH;

function normalizeBaseSegment(base) {
  const rawExt = extOf(base);
  const isNative = NATIVE_IMPORT_EXTS.includes(rawExt);
  const isAlias = JOURNAL_ALIAS_EXTS.includes(rawExt);
  if (!isNative && !isAlias) return null;

  const targetExt = isAlias ? ".journal" : rawExt;
  let stem = base.slice(0, base.length - rawExt.length);

  // Leading-dot dotfiles like ".hledger" or ".ledger" have an empty stem once ext is removed; keep the extension word as the stem.
  if (!stem && (isAlias || rawExt === ".hledger") && rawExt !== ".txt") {
    stem = rawExt.slice(1);
    if (rawExt === ".hledger") {
      // ".hledger" dotfile -> "hledger.journal"
      return {
        name: `${stem}.journal`,
        ext: ".journal",
        renamed: true,
      };
    }
  }
  stem = stem
    .replace(/^\.+/, "")
    .replace(SANITIZE_SEGMENT_RE, "_")
    .trim();
  if (!stem) stem = "imported";

  const maxStem = Math.max(1, MAX_IMPORT_FILENAME - targetExt.length);
  const name = `${stem.slice(0, maxStem)}${targetExt}`;
  return { name, ext: targetExt, renamed: name !== base };
}

/**
 * Normalizes a flat external filename (stripping any directory prefix).
 * - Accepts native extensions (.journal, .hledger, .prices, .timeclock, .timedot, .csv, .rules).
 * - Maps alias extensions (.ledger, .j, .txt) to .journal.
 * - Strips leading dots (e.g. ".hledger.journal" -> "hledger.journal", ".hledger" -> "hledger.journal").
 * Returns { name, ext, originalName, renamed } or null when the file type isn't supported.
 */
export function normalizeImportFilename(rawName) {
  const base = String(rawName ?? "").replaceAll("\\", "/").split("/").pop()?.trim() ?? "";
  if (!base) return null;
  const res = normalizeBaseSegment(base);
  if (!res) return null;
  return { ...res, originalName: base };
}

/**
 * Normalizes a relative path from a folder pick or .zip archive, preserving valid folder segments.
 * Drops empty, `.`, `..`, and dot-only segments, sanitizes illegal characters per segment,
 * and enforces segment & total path length limits.
 * Returns { name, ext, originalName, renamed } or null when unsupported.
 */
export function normalizeImportPath(rawPath, { allowConfigFile = false } = {}) {
  const normalizedRaw = String(rawPath ?? "").replaceAll("\\", "/").replace(/^\/+|\/+$/g, "");
  if (!normalizedRaw) return null;
  const rawSegs = normalizedRaw.split("/").filter(Boolean);
  if (!rawSegs.length) return null;
  const rawBase = rawSegs[rawSegs.length - 1].trim();
  if (!rawBase) return null;
  if (allowConfigFile && isConfigFile(rawBase)) {
    if (rawSegs.length === 1) {
      return { name: CONFIG_FILE, ext: ".config", originalName: normalizedRaw, renamed: normalizedRaw !== CONFIG_FILE };
    }
    // Preserve outer folder segments only so stripRootFolder can still recognize `<backup>/wedger.config` when stripped.
    const dirSegs = [];
    for (let i = 0; i < rawSegs.length - 1; i++) {
      const rawSeg = rawSegs[i].trim();
      if (IGNORED_FOLDER_NAMES.has(rawSeg.toLowerCase())) return null;
      const seg = rawSeg
        .replace(/^\.+/, "")
        .replace(SANITIZE_SEGMENT_RE, "_")
        .trim()
        .replace(/[ .]+$/, "");
      if (!seg || seg === "." || seg === "..") continue;
      if (IGNORED_FOLDER_NAMES.has(seg.toLowerCase())) return null;
      dirSegs.push(seg.slice(0, MAX_SEGMENT_LENGTH).replace(/[ .]+$/, "") || "folder");
    }
    const full = dirSegs.length ? `${dirSegs.join("/")}/${CONFIG_FILE}` : CONFIG_FILE;
    return { name: full, ext: ".config", originalName: normalizedRaw, renamed: full !== normalizedRaw };
  }
  const baseRes = normalizeBaseSegment(rawBase);
  if (!baseRes) return null;

  const dirSegs = [];
  for (let i = 0; i < rawSegs.length - 1; i++) {
    const rawSeg = rawSegs[i].trim();
    if (IGNORED_FOLDER_NAMES.has(rawSeg.toLowerCase())) return null;
    const seg = rawSeg
      .replace(/^\.+/, "")
      .replace(SANITIZE_SEGMENT_RE, "_")
      .trim()
      .replace(/[ .]+$/, "");
    if (!seg || seg === "." || seg === "..") continue;
    if (IGNORED_FOLDER_NAMES.has(seg.toLowerCase())) return null;
    dirSegs.push(seg.slice(0, MAX_SEGMENT_LENGTH).replace(/[ .]+$/, "") || "folder");
  }

  let dirPrefix = dirSegs.join("/");
  let full = dirPrefix ? `${dirPrefix}/${baseRes.name}` : baseRes.name;
  // If nested path exceeds MAX_PATH_LENGTH, drop outermost folders until it fits cleanly.
  while (full.length > MAX_PATH_LENGTH && dirSegs.length > 0) {
    dirSegs.shift();
    dirPrefix = dirSegs.join("/");
    full = dirPrefix ? `${dirPrefix}/${baseRes.name}` : baseRes.name;
  }
  if (full.length > MAX_PATH_LENGTH) {
    full = baseRes.name;
  }
  return {
    name: full,
    ext: baseRes.ext,
    originalName: normalizedRaw,
    renamed: full !== normalizedRaw,
  };
}

/**
 * If every path in `paths` has at least two segments and shares the exact same first folder segment,
 * returns that shared outer wrapper folder name (e.g. "finances"); otherwise returns null.
 */
export function detectCommonRootFolder(paths) {
  const list = (paths ?? []).filter(Boolean);
  if (!list.length) return null;
  let shared = null;
  for (const p of list) {
    const slash = p.indexOf("/");
    if (slash <= 0) return null;
    const head = p.slice(0, slash);
    if (shared == null) shared = head;
    else if (shared !== head) return null;
  }
  return shared;
}

/** Strips `<rootFolder>/` prefix from `path` when present. */
export function stripRootFolder(path, rootFolder) {
  if (!rootFolder) return path;
  const prefix = `${rootFolder}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

/** Produces a non-colliding suffixed path like "2025/budget-imported.journal" within length limits. */
export function uniqueImportName(name, isTaken) {
  if (!isTaken(name)) return name;
  return suffixedPath(name, "-imported", isTaken);
}

/**
 * Validates every target path in a batch import or ZIP restore BEFORE mutating any workspace file.
 * Simulates sequential writes so intra-batch and workspace file-vs-folder prefix collisions fail up front.
 */
export function preflightBatchPaths(items, existingPaths = [], existingFolders = [], { allowConfigFile = false } = {}) {
  const simulated = new Set(existingPaths);
  const errors = [];
  for (const item of items ?? []) {
    const name = item?.name;
    const overwrite = !!item?.overwrite;
    const err = validatePath(name, {
      ignore: overwrite ? name : null,
      existingPaths: simulated,
      existingFolders,
      allowConfigFile: allowConfigFile && isConfigFile(name),
    });
    if (err) errors.push({ name, error: err });
    else simulated.add(name);
  }
  return { ok: errors.length === 0, errors };
}
