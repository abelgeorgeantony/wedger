/* workspace-index.js — fast, cached static autocomplete & commodity fallback across workspace files.
 *
 * Never invokes WASM hledger. Silently skips malformed lines/files so broken files elsewhere in
 * the workspace never break or delay opening Add transaction, Clock in, or Add entry.
 */
import { extOf } from "./core.js";
import {
  dirname,
  isConfigFile,
  isJournalExt,
  isJournalSyntaxExt,
  parseIncludeDirectives,
  resolveIncludePath,
} from "./paths.js";
import {
  parseAmountText,
  splitPostingAmounts,
  extractJournalCommodities,
} from "./format.js";
import { textRev } from "./record-identity.js";
import { parseTimeclock } from "./timeclock.js";
import { parseTimedot } from "./timedot.js";

const COMMENT_START_RE = /^comment(?:\s|$)/;
const COMMENT_END_RE = /^end[ \t]+comment(?:\s|$)/;
const ACCOUNT_DIR_RE = /^account[ \t]+(.+)$/;
const COMMODITY_DIR_RE = /^commodity[ \t]+(.+)$/;
const DEFAULT_COMM_DIR_RE = /^D[ \t]+(.+)$/;
const FORMAT_SUBDIR_RE = /^[ \t]+format[ \t]+(.+)$/;
const TXN_HEAD_RE = /^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2})(?:=\S+)?(?:(?:\s+(?:[*!](?=\s|\([^)]*\)|;|$)\s*)?(?:\([^)]*\)\s*)?(.*))|\s*)$/;
const RULE_HEAD_RE = /^[~=](?:\s|$)/;

function stripInlineComment(raw) {
  const idx = raw.search(/\s;/);
  return (idx >= 0 ? raw.slice(0, idx) : raw).trim();
}

function recordCommodity(counts, styles, parsed) {
  if (!parsed || !parsed.commodity) return;
  const c = parsed.commodity;
  counts.set(c, (counts.get(c) ?? 0) + 1);
  const prev = styles.get(c);
  if (!prev) styles.set(c, { side: parsed.side, spaced: parsed.spaced, places: parsed.places });
  else if (parsed.places > prev.places) prev.places = parsed.places;
}

/**
 * Fast, fault-tolerant static extractor for a single journal/hledger file.
 * Extracts declared & posted accounts, transaction descriptions (most recent first),
 * and commodity directives + observed posting commodity styles.
 */
export function extractJournalHints(text) {
  const accounts = [];
  const accountSet = new Set();
  const rawDescriptions = [];
  const commodityCounts = new Map();
  const commodityStyles = new Map();

  const addAccount = (raw) => {
    let a = String(raw ?? "").trim();
    if (!a || a.startsWith(";") || a.startsWith("#")) return;
    if ((a.startsWith("(") && a.endsWith(")")) || (a.startsWith("[") && a.endsWith("]"))) {
      a = a.slice(1, -1).trim();
    }
    if (!a || accountSet.has(a)) return;
    accountSet.add(a);
    accounts.push(a);
  };

  const lines = String(text ?? "").split(/\r\n|\n|\r/);
  let inComment = false;
  let inPostings = false;
  let inCommodityDir = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inComment) {
      if (COMMENT_END_RE.test(line)) inComment = false;
      continue;
    }
    if (COMMENT_START_RE.test(line)) {
      inComment = true;
      inPostings = false;
      inCommodityDir = false;
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed) {
      inPostings = false;
      inCommodityDir = false;
      continue;
    }
    if (trimmed.startsWith(";") || trimmed.startsWith("#") || line.startsWith("*")) {
      continue;
    }

    const isIndented = /^[ \t]/.test(line);
    if (isIndented) {
      if (inCommodityDir) {
        const fm = FORMAT_SUBDIR_RE.exec(line);
        if (fm) {
          const body = stripInlineComment(fm[1]);
          const parsed = parseAmountText(body);
          if (parsed?.commodity) recordCommodity(commodityCounts, commodityStyles, parsed);
        }
        continue;
      }
      if (!inPostings) continue;

      const body = stripInlineComment(line).replace(/^[*!]\s+/, "");
      if (!body) continue;
      const pm = /^(\S.*?)(?:\s{2,}|\t+)(.+?)\s*$/.exec(body);
      if (pm) {
        addAccount(pm[1]);
        for (const part of splitPostingAmounts(pm[2])) {
          const parsed = parseAmountText(part);
          if (parsed?.commodity) recordCommodity(commodityCounts, commodityStyles, parsed);
        }
      } else {
        addAccount(body);
      }
      continue;
    }

    // Top-level (non-indented) line
    inPostings = false;
    inCommodityDir = false;

    const accM = ACCOUNT_DIR_RE.exec(line);
    if (accM) {
      addAccount(stripInlineComment(accM[1]));
      continue;
    }

    const commM = COMMODITY_DIR_RE.exec(line);
    if (commM) {
      inCommodityDir = true;
      const body = stripInlineComment(commM[1]);
      if (body) {
        const parsed = parseAmountText(body);
        if (parsed?.commodity) {
          recordCommodity(commodityCounts, commodityStyles, parsed);
        } else {
          const bare = body.replace(/^"|"$/g, "").trim();
          if (bare && !/\s/.test(body.replace(/"[^"]*"/g, "x"))) {
            commodityCounts.set(bare, (commodityCounts.get(bare) ?? 0) + 1);
          }
        }
      }
      continue;
    }

    const defM = DEFAULT_COMM_DIR_RE.exec(line);
    if (defM) {
      const parsed = parseAmountText(stripInlineComment(defM[1]));
      if (parsed?.commodity) recordCommodity(commodityCounts, commodityStyles, parsed);
      continue;
    }

    const txnM = TXN_HEAD_RE.exec(trimmed);
    if (txnM) {
      inPostings = true;
      const rest = txnM[2] ?? "";
      const semi = rest.indexOf(";");
      const desc = (semi < 0 ? rest : rest.slice(0, semi)).trim();
      if (desc) rawDescriptions.push(desc);
      continue;
    }

    if (RULE_HEAD_RE.test(line)) {
      inPostings = true;
    }
  }

  // Most recent descriptions first, deduplicated case-insensitively.
  const descriptions = [];
  const seenDesc = new Set();
  for (let i = rawDescriptions.length - 1; i >= 0; i--) {
    const d = rawDescriptions[i];
    const k = d.toLowerCase();
    if (!seenDesc.has(k)) {
      seenDesc.add(k);
      descriptions.push(d);
    }
  }

  return { accounts, descriptions, commodityCounts, commodityStyles };
}

function readFilesMap(filesOrMap) {
  const map = new Map();
  if (filesOrMap instanceof Map) {
    for (const [k, v] of filesOrMap) if (!isConfigFile(k)) map.set(k, v);
    return map;
  }
  if (filesOrMap && typeof filesOrMap.contents === "function") {
    for (const [k, v] of filesOrMap.contents()) if (!isConfigFile(k)) map.set(k, v);
    return map;
  }
  if (filesOrMap && typeof filesOrMap.list === "function" && typeof filesOrMap.get === "function") {
    for (const f of filesOrMap.list()) {
      if (isConfigFile(f.name)) continue;
      const rec = filesOrMap.get(f.name);
      if (rec) map.set(f.name, rec.content ?? "");
    }
  }
  return map;
}

export class WorkspaceIndex {
  #journalCache = new Map(); // path -> { rev, len, hints, includes }
  #timeCache = new Map();    // path -> { rev, len, accounts }

  clear() {
    this.#journalCache.clear();
    this.#timeCache.clear();
  }

  invalidate(path) {
    this.#journalCache.delete(path);
    this.#timeCache.delete(path);
  }

  #journalEntry(path, content) {
    const src = String(content ?? "");
    const rev = textRev(src);
    const len = src.length;
    const prev = this.#journalCache.get(path);
    if (prev && prev.rev === rev && prev.len === len) return prev;

    let hints;
    try {
      hints = extractJournalHints(src);
    } catch {
      hints = { accounts: [], descriptions: [], commodityCounts: new Map(), commodityStyles: new Map() };
    }

    const includes = [];
    try {
      for (const d of parseIncludeDirectives(src)) {
        if (d.isGlob) continue;
        const res = resolveIncludePath(path, d.rawTarget);
        if (res.ok && res.path !== path) includes.push(res.path);
      }
    } catch { /* ignore malformed includes */ }

    const entry = { rev, len, hints, includes };
    this.#journalCache.set(path, entry);
    return entry;
  }

  #timeAccounts(path, content, ext) {
    const src = String(content ?? "");
    const rev = textRev(src);
    const len = src.length;
    const prev = this.#timeCache.get(path);
    if (prev && prev.rev === rev && prev.len === len) return prev.accounts;

    let accounts = [];
    try {
      const model = ext === ".timeclock" ? parseTimeclock(src) : parseTimedot(src);
      accounts = Array.isArray(model?.accounts) ? model.accounts : [];
    } catch {
      accounts = [];
    }
    this.#timeCache.set(path, { rev, len, accounts });
    return accounts;
  }

  /**
   * Collects prioritized accounts, descriptions, and commodities for a journal:
   *   1. Active file (engine txns + active text static extraction)
   *   2. Parent journals (that directly or transitively include activeFile), then sibling journals
   *   3. Remaining workspace journals
   *   4. Settings defaultCommodity fallback (only if no workspace files define a commodity)
   */
  collectJournalContext({ activeFile = "", activeText = "", activeTxns = [], files = null, defaultCommodity = "" } = {}) {
    const allFiles = new Map(readFilesMap(files));
    if (activeFile) allFiles.set(activeFile, String(activeText ?? ""));

    // Prune deleted files from cache so memory stays bounded.
    for (const k of this.#journalCache.keys()) {
      if (!allFiles.has(k)) this.#journalCache.delete(k);
    }

    const journalFiles = [...allFiles.keys()].filter((p) => isJournalExt(p)).sort((a, b) => a.localeCompare(b));

    // Build reverse include adjacency to find parents that directly or transitively include activeFile.
    const includedBy = new Map();
    for (const [p, content] of allFiles) {
      if (!isJournalSyntaxExt(p)) continue;
      const entry = this.#journalEntry(p, content);
      for (const target of entry.includes) {
        if (!includedBy.has(target)) includedBy.set(target, new Set());
        includedBy.get(target).add(p);
      }
    }

    const parentsSet = new Set();
    if (activeFile) {
      const queue = [activeFile];
      const visited = new Set([activeFile]);
      while (queue.length) {
        const cur = queue.shift();
        for (const parent of includedBy.get(cur) ?? []) {
          if (visited.has(parent)) continue;
          visited.add(parent);
          if (isJournalExt(parent)) parentsSet.add(parent);
          queue.push(parent);
        }
      }
    }

    const activeDir = activeFile ? dirname(activeFile) : "";
    const parents = [...parentsSet].sort((a, b) => a.localeCompare(b));
    const siblings = journalFiles.filter((p) => p !== activeFile && !parentsSet.has(p) && dirname(p) === activeDir);
    const siblingSet = new Set(siblings);
    const rest = journalFiles.filter((p) => p !== activeFile && !parentsSet.has(p) && !siblingSet.has(p));

    const accounts = [];
    const seenAccounts = new Set();
    const addAccount = (a) => {
      if (a && !seenAccounts.has(a)) { seenAccounts.add(a); accounts.push(a); }
    };

    const descriptions = [];
    const seenDesc = new Set();
    const addDesc = (d) => {
      const clean = String(d ?? "").trim();
      if (!clean) return;
      const k = clean.toLowerCase();
      if (!seenDesc.has(k)) { seenDesc.add(k); descriptions.push(clean); }
    };

    const commodityList = [];
    const seenCommodity = new Set();
    const commodityStyles = new Map();

    const mergeCommodityTier = (counts, styles) => {
      const ranked = [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .map(([c]) => c);
      for (const c of ranked) {
        if (!seenCommodity.has(c)) {
          seenCommodity.add(c);
          commodityList.push(c);
        }
      }
      for (const [c, st] of styles) {
        if (!st) continue;
        if (!commodityStyles.has(c)) commodityStyles.set(c, { ...st });
      }
    };

    // Tier 1: Active file (parsed engine txns + static extraction from activeText)
    const activeTxnComm = extractJournalCommodities(activeTxns, "");
    const activeStatic = activeFile
      ? this.#journalEntry(activeFile, activeText).hints
      : extractJournalHints(activeText);

    for (const a of activeStatic.accounts) addAccount(a);
    for (let i = (activeTxns?.length ?? 0) - 1; i >= 0; i--) addDesc(activeTxns[i]?.description);
    for (const d of activeStatic.descriptions) addDesc(d);

    const tier1Counts = new Map();
    const tier1Styles = new Map();
    for (let i = 0; i < activeTxnComm.list.length; i++) {
      const c = activeTxnComm.list[i];
      tier1Counts.set(c, (activeTxnComm.list.length - i) * 1000);
    }
    for (const [c, st] of activeTxnComm.styles) tier1Styles.set(c, { ...st });
    for (const [c, n] of activeStatic.commodityCounts) {
      tier1Counts.set(c, (tier1Counts.get(c) ?? 0) + n);
    }
    for (const [c, st] of activeStatic.commodityStyles) {
      if (!tier1Styles.has(c)) tier1Styles.set(c, { ...st });
    }
    mergeCommodityTier(tier1Counts, tier1Styles);

    // Helper for Tier 2a (parents), Tier 2b (siblings), Tier 3 (rest)
    const mergeFileTier = (paths) => {
      if (!paths.length) return;
      const counts = new Map();
      const styles = new Map();
      for (const p of paths) {
        const { hints } = this.#journalEntry(p, allFiles.get(p));
        for (const a of hints.accounts) addAccount(a);
        for (const d of hints.descriptions) addDesc(d);
        for (const [c, n] of hints.commodityCounts) {
          counts.set(c, (counts.get(c) ?? 0) + n);
        }
        for (const [c, st] of hints.commodityStyles) {
          const prev = styles.get(c);
          if (!prev) styles.set(c, { ...st });
          else if (st.places > prev.places) prev.places = st.places;
        }
      }
      mergeCommodityTier(counts, styles);
    };

    mergeFileTier(parents);
    mergeFileTier(siblings);
    mergeFileTier(rest);

    // Tier 4: Settings defaultCommodity fallback (only if no workspace files define a commodity)
    const cleanFallback = String(defaultCommodity ?? "").trim().replace(/^"|"$/g, "");
    const resolvedDefault = commodityList[0] || cleanFallback || "";
    if (cleanFallback && !seenCommodity.has(cleanFallback)) {
      seenCommodity.add(cleanFallback);
      commodityList.push(cleanFallback);
    }

    return {
      accounts,
      descriptions,
      commodities: {
        list: commodityList,
        defaultCommodity: resolvedDefault,
        styles: commodityStyles,
      },
    };
  }

  /** Collects fallback account names from sibling & workspace time logs of the same extension (.timeclock / .timedot). */
  collectTimeAccounts({ activeFile = "", ext = ".timeclock", files = null } = {}) {
    const allFiles = readFilesMap(files);
    for (const k of this.#timeCache.keys()) {
      if (!allFiles.has(k)) this.#timeCache.delete(k);
    }
    const want = String(ext ?? "").toLowerCase();
    const activeDir = activeFile ? dirname(activeFile) : "";
    const matching = [...allFiles.keys()]
      .filter((p) => p !== activeFile && extOf(p) === want)
      .sort((a, b) => a.localeCompare(b));
    const ordered = [
      ...matching.filter((p) => dirname(p) === activeDir),
      ...matching.filter((p) => dirname(p) !== activeDir),
    ];
    const out = [];
    const seen = new Set();
    for (const p of ordered) {
      for (const a of this.#timeAccounts(p, allFiles.get(p), want)) {
        if (a && !seen.has(a)) { seen.add(a); out.push(a); }
      }
    }
    return out;
  }
}

export const workspaceIndex = new WorkspaceIndex();
