/* import-utils.js — filename normalization & extension recognition for file imports and .zip restore. Pure. */
import { extOf } from "./core.js";

export const NATIVE_IMPORT_EXTS = [".journal", ".timeclock", ".timedot", ".csv", ".rules"];
export const JOURNAL_ALIAS_EXTS = [".hledger", ".ledger", ".j", ".txt"];
export const MAX_IMPORT_FILENAME = 100;

/**
 * Normalizes an external filename (from disk or a .zip archive) into a valid Wedger filename.
 * - Accepts native extensions (.journal, .timeclock, .timedot, .csv, .rules).
 * - Maps common PTA & text extensions (.hledger, .ledger, .j, .txt) to .journal.
 * - Strips leading dots (e.g. ".hledger.journal" -> "hledger.journal", ".hledger" -> "hledger.journal").
 * - Sanitizes illegal characters and enforces MAX_IMPORT_FILENAME.
 * Returns { name, ext, originalName, renamed } or null when the file type isn't supported.
 */
export function normalizeImportFilename(rawName) {
  const base = String(rawName ?? "").replaceAll("\\", "/").split("/").pop()?.trim() ?? "";
  if (!base) return null;

  const rawExt = extOf(base);
  const isNative = NATIVE_IMPORT_EXTS.includes(rawExt);
  const isAlias = JOURNAL_ALIAS_EXTS.includes(rawExt);
  if (!isNative && !isAlias) return null;

  const targetExt = isAlias ? ".journal" : rawExt;
  let stem = base.slice(0, base.length - rawExt.length);

  // Leading-dot dotfiles like ".hledger" or ".ledger" have an empty stem once ext is removed; keep the extension word as the stem.
  if (!stem && isAlias && rawExt !== ".txt") {
    stem = rawExt.slice(1);
  }
  stem = stem
    .replace(/^\.+/, "")
    .replace(/[<>:"/\\|?*'&\x00-\x1f]/g, "_")
    .trim();
  if (!stem) stem = "imported";

  const maxStem = Math.max(1, MAX_IMPORT_FILENAME - targetExt.length);
  const name = `${stem.slice(0, maxStem)}${targetExt}`;
  return { name, ext: targetExt, originalName: base, renamed: name !== base };
}

/** Produces a non-colliding suffixed name like "budget-imported.journal" within MAX_IMPORT_FILENAME. */
export function uniqueImportName(name, isTaken) {
  if (!isTaken(name)) return name;
  const ext = extOf(name);
  const rawBase = name.slice(0, name.length - ext.length);
  const fit = (tag) => `${rawBase.slice(0, Math.max(1, MAX_IMPORT_FILENAME - ext.length - tag.length))}${tag}${ext}`;
  let cand = fit("-imported"), n = 2;
  while (isTaken(cand)) cand = fit(`-imported-${n++}`);
  return cand;
}
