/* github-sync-engine.js — Intelligent GitHub Sync scheduler, durable staged-queue store,
 * semantic commit message builder, and line-diff engine for conflict previews.
 *
 * Pure and clock-injectable so every rule (15-min deadline + 90s typing idle gate,
 * syntax soft-guard, undo-clearing, offline/backoff recovery, ETag pull cooldown,
 * unsaved-tab reactive pause, and durable localStorage staging) is deterministic
 * and directly unit-testable.
 */
import { gitBlobSha } from "../github-sync.js";
import { parseTimeclock } from "./timeclock.js";
import { parseTimedot } from "./timedot.js";
import { isConfigFile } from "./paths.js";
import { parseConfigText } from "./config.js";

export const DEFAULT_INTERVAL_MIN = 15;
export const IDLE_QUIET_MS = 90_000;            // Wait 90s after last keystroke/edit before auto-committing
export const SYNTAX_GRACE_MS = 5 * 60_000;      // Extra 5m grace if a staged file currently has a parse error
export const PULL_COOLDOWN_MS = 2 * 60_000;     // Min gap between focus-triggered ETag freshness checks
export const PULL_INTERVAL_MS = 10 * 60_000;    // Periodic ETag freshness check while tab is visible
export const BACKOFF_STEPS_MS = [60_000, 120_000, 300_000, 900_000];

const PENDING_PREFIX = "wedger_gh_pending_";
const CONFIG_BASE_PREFIX = "wedger_gh_config_base_";

function safeGet(storage, key) {
  try { return storage?.getItem(key) ?? null; } catch { return null; }
}
function safeSet(storage, key, val) {
  try { storage?.setItem(key, val); return true; } catch { return false; }
}
function safeRemove(storage, key) {
  try { storage?.removeItem(key); } catch { /* ignore */ }
}

/* ----------------------------------------------------- durable pending store */
export function pendingKeyFor(workspaceId) {
  return workspaceId ? `${PENDING_PREFIX}${workspaceId}` : null;
}

/**
 * Loads durable staged deletes (`Array<{ name, baseSha }>`), renames (`Record<to, { from, baseSha }>`),
 * displaced remote deletes (`Array<{ name, baseSha }>` for remote paths temporarily covered by a rename/recreate),
 * `firstDirtyAt`, and `refEtag`. Seamlessly upgrades legacy v1 string formats.
 */
export function loadPendingState(workspaceId, storage = globalThis.localStorage) {
  const empty = { deletes: [], renames: {}, firstDirtyAt: null, refEtag: null };
  const key = pendingKeyFor(workspaceId);
  if (!key) return empty;
  const raw = safeGet(storage, key);
  if (!raw) return empty;
  try {
    const p = JSON.parse(raw);
    const parseDeleteList = (rawList) => {
      const out = [];
      const seen = new Set();
      if (Array.isArray(rawList)) {
        for (const item of rawList) {
          const name = typeof item === "string" ? item : item?.name;
          const baseSha = typeof item === "object" && typeof item?.baseSha === "string" ? item.baseSha : null;
          if (typeof name === "string" && name && !seen.has(name)) {
            seen.add(name);
            out.push({ name, baseSha });
          }
        }
      }
      return out;
    };
    const deletes = parseDeleteList(p?.deletes);
    const replacedDeletes = parseDeleteList(p?.replacedDeletes);
    const renames = {};
    if (p?.renames && typeof p.renames === "object") {
      for (const [to, val] of Object.entries(p.renames)) {
        const from = typeof val === "string" ? val : val?.from;
        const baseSha = typeof val === "object" && typeof val?.baseSha === "string" ? val.baseSha : null;
        if (typeof to === "string" && typeof from === "string" && to && from && to !== from) {
          renames[to] = { from, baseSha };
        }
      }
    }
    const firstDirtyAt = Number.isFinite(p?.firstDirtyAt) ? p.firstDirtyAt : null;
    const refEtag = typeof p?.refEtag === "string" && p.refEtag ? p.refEtag : null;
    return {
      deletes,
      ...(replacedDeletes.length ? { replacedDeletes } : {}),
      renames,
      firstDirtyAt,
      refEtag,
    };
  } catch {
    return empty;
  }
}

/**
 * Persists durable staged deletes, displaced remote deletes & renames (including `baseSha` for
 * delete/modify & rename/modify conflict detection). Accepts Maps, Sets, Arrays, or plain objects.
 */
export function savePendingState(workspaceId, state, storage = globalThis.localStorage) {
  const key = pendingKeyFor(workspaceId);
  if (!key) return false;

  const serializeDeleteList = (rawList) => {
    const out = [];
    const seen = new Set();
    if (rawList instanceof Map) {
      for (const [name, sha] of rawList.entries()) {
        if (typeof name === "string" && name && !seen.has(name)) {
          seen.add(name);
          out.push({ name, baseSha: typeof sha === "string" ? sha : (sha?.baseSha ?? null) });
        }
      }
    } else if (rawList) {
      for (const item of rawList) {
        const name = typeof item === "string" ? item : item?.name;
        const baseSha = typeof item === "object" && typeof item?.baseSha === "string" ? item.baseSha : null;
        if (typeof name === "string" && name && !seen.has(name)) {
          seen.add(name);
          out.push({ name, baseSha });
        }
      }
    }
    return out;
  };

  const deletes = serializeDeleteList(state.deletes);
  const replacedDeletes = serializeDeleteList(state.replacedDeletes);

  const renames = {};
  const rawRenames = state.renames instanceof Map
    ? state.renames.entries()
    : Object.entries(state.renames ?? {});
  for (const [to, val] of rawRenames) {
    const from = typeof val === "string" ? val : val?.from;
    const baseSha = typeof val === "object" && typeof val?.baseSha === "string" ? val.baseSha : null;
    if (typeof to === "string" && typeof from === "string" && to && from && to !== from) {
      renames[to] = { from, baseSha };
    }
  }

  const firstDirtyAt = Number.isFinite(state.firstDirtyAt) ? state.firstDirtyAt : null;
  const refEtag = typeof state.refEtag === "string" && state.refEtag ? state.refEtag : null;
  if (!deletes.length && !replacedDeletes.length && !Object.keys(renames).length && firstDirtyAt == null && !refEtag) {
    safeRemove(storage, key);
    return true;
  }
  const payload = { v: 2, deletes, renames, firstDirtyAt, refEtag };
  if (replacedDeletes.length) payload.replacedDeletes = replacedDeletes;
  return safeSet(storage, key, JSON.stringify(payload));
}

export function configBaseKeyFor(workspaceId) {
  return workspaceId ? `${CONFIG_BASE_PREFIX}${workspaceId}` : null;
}

/** Last-synced `wedger.config` snapshot for deterministic 3-way field-level JSON merge. */
export function loadConfigBase(workspaceId, storage = globalThis.localStorage) {
  const key = configBaseKeyFor(workspaceId);
  return key ? safeGet(storage, key) : null;
}

export function saveConfigBase(workspaceId, text, storage = globalThis.localStorage) {
  const key = configBaseKeyFor(workspaceId);
  if (!key) return false;
  if (typeof text !== "string") { safeRemove(storage, key); return true; }
  return safeSet(storage, key, text);
}

export function clearConfigBase(workspaceId, storage = globalThis.localStorage) {
  const key = configBaseKeyFor(workspaceId);
  if (key) safeRemove(storage, key);
}

export function clearPendingState(workspaceId, storage = globalThis.localStorage) {
  const key = pendingKeyFor(workspaceId);
  if (key) safeRemove(storage, key);
  clearConfigBase(workspaceId, storage);
}

/**
 * Checks whether a local file's current content differs from its last synced Git blob SHA.
 * Returns true if the file has never been committed (no remoteSha) or its content hash changed.
 */
export function isContentChanged(content, remoteSha) {
  if (!remoteSha) return true;
  return gitBlobSha(String(content ?? "")) !== remoteSha;
}

/**
 * Builds a structured staged-changes summary for the UI and sign-out dialog.
 * Items: { kind: "add" | "edit" | "rename" | "delete", name, from? }
 */
export function buildStagedSummary({ files, queue, renames, deletes, conflicts }) {
  const items = [];
  const handled = new Set();

  for (const [to, val] of renames) {
    if (conflicts.has(to)) continue;
    const from = typeof val === "string" ? val : val?.from;
    if (from && files.has(to)) {
      items.push({ kind: "rename", name: to, from });
      handled.add(to);
    }
  }
  for (const name of queue) {
    if (handled.has(name) || conflicts.has(name)) continue;
    const f = files.get(name);
    if (!f) continue;
    items.push({ kind: f.remoteSha ? "edit" : "add", name });
    handled.add(name);
  }
  const delNames = deletes instanceof Map ? deletes.keys() : deletes;
  for (const name of delNames) {
    if (handled.has(name) || conflicts.has(name)) continue;
    items.push({ kind: "delete", name });
  }
  items.sort((a, b) => a.name.localeCompare(b.name));
  return items;
}

/* ----------------------------------------------------- syntax soft-guard */
/**
 * Fast, synchronous syntax check for staged time files (.timeclock / .timedot) plus optional
 * external checker (e.g. open journal tab parse state). Never blocks or throws.
 */
export function hasStagedSyntaxError(stagedFiles, externalHasError = null) {
  for (const { name, content } of stagedFiles) {
    const lower = String(name ?? "").toLowerCase();
    try {
      if (isConfigFile(lower)) {
        if (!parseConfigText(content).ok) return true;
      } else if (lower.endsWith(".timeclock")) {
        const m = parseTimeclock(content);
        if (m?.counts?.error > 0) return true;
      } else if (lower.endsWith(".timedot")) {
        const m = parseTimedot(content);
        if (m?.counts?.error > 0) return true;
      }
    } catch { /* ignore parser issues */ }
    if (externalHasError && externalHasError(name)) return true;
  }
  return false;
}

/* ------------------------------------------------ semantic commit messages */
function countLines(text) {
  if (!text) return 0;
  return String(text).split(/\r?\n/).length;
}

function summarizeFileHint(name, content) {
  const lower = String(name ?? "").toLowerCase();
  if (lower.endsWith(".timeclock")) {
    try {
      const m = parseTimeclock(content);
      const n = m?.sessions?.length ?? 0;
      if (n > 0) return `${n} ${n === 1 ? "session" : "sessions"}`;
    } catch { /* ignore */ }
  } else if (lower.endsWith(".timedot")) {
    try {
      const m = parseTimedot(content);
      const n = m?.days?.length ?? 0;
      if (n > 0) return `${n} ${n === 1 ? "day" : "days"}`;
    } catch { /* ignore */ }
  } else if (lower.endsWith(".journal")) {
    const txns = (String(content).match(/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/gm) || []).length;
    if (txns > 0) return `${txns} ${txns === 1 ? "entry" : "entries"}`;
  }
  const lines = countLines(content);
  return `${lines} ${lines === 1 ? "line" : "lines"}`;
}

/**
 * Generates an accurate, human-readable commit message from the ACTUAL tree changes
 * (computed after filtering unchanged blobs and non-existent remote deletes).
 */
export function buildSmartCommitMessage({ added = [], updated = [], renamed = [], deleted = [] }) {
  const total = added.length + updated.length + renamed.length + deleted.length;
  if (total === 0) return "Sync via Wedger";

  if (total === 1) {
    if (renamed.length === 1) return `Rename ${renamed[0].from} to ${renamed[0].to}`;
    if (deleted.length === 1) return `Delete ${deleted[0]}`;
    if (added.length === 1) {
      const f = added[0];
      const hint = f.content != null ? ` (${summarizeFileHint(f.name, f.content)})` : "";
      return `Add ${f.name}${hint}`;
    }
    if (updated.length === 1) {
      const f = updated[0];
      const hint = f.content != null ? ` (${summarizeFileHint(f.name, f.content)})` : "";
      return `Update ${f.name}${hint}`;
    }
  }

  const parts = [];
  if (added.length) parts.push(`${added.length} added`);
  if (updated.length) parts.push(`${updated.length} updated`);
  if (renamed.length) parts.push(`${renamed.length} renamed`);
  if (deleted.length) parts.push(`${deleted.length} deleted`);

  const lines = [];
  for (const r of renamed) lines.push(`- Rename ${r.from} -> ${r.to}`);
  for (const a of added) lines.push(`- Add ${a.name}`);
  for (const u of updated) lines.push(`- Update ${u.name}`);
  for (const d of deleted) lines.push(`- Delete ${d}`);

  const summary = parts.length ? ` (${parts.join(", ")})` : "";
  return `Sync ${total} files via Wedger${summary}\n\n${lines.join("\n")}`;
}

/* ----------------------------------------------------- line diff for conflicts */
function splitTextLines(text) {
  if (text == null || text === "") return [];
  return String(text).replace(/\r\n/g, "\n").split("\n");
}

/**
 * Computes a clean line-by-line diff from `remoteText` (GitHub) to `localText` (this device),
 * with fast common-prefix/suffix trimming and context-collapsed hunks.
 *
 * Returns `{ localLines, remoteLines, added, removed, hunks, truncated }` where:
 *  - `added` = lines present in local but not in GitHub
 *  - `removed` = lines present in GitHub but not in local
 *  - `hunks` = array of `{ rows: Array<{ type: "context"|"add"|"del", remoteLine, localLine, text }> }`
 */
export function computeLineDiff(localText, remoteText, { contextLines = 3, maxMatrixCells = 400_000 } = {}) {
  const a = splitTextLines(remoteText); // base = GitHub
  const b = splitTextLines(localText);  // target = Local
  const remoteLines = a.length;
  const localLines = b.length;

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;

  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  const ops = [];
  for (let i = 0; i < start; i++) {
    ops.push({ type: "context", remoteLine: i + 1, localLine: i + 1, text: a[i] });
  }

  let added = 0;
  let removed = 0;
  let truncated = false;

  if (midA.length === 0 && midB.length === 0) {
    // Identical
  } else if (midA.length * midB.length <= maxMatrixCells) {
    // Exact LCS DP on the trimmed middle slice
    const n = midA.length;
    const m = midB.length;
    const stride = m + 1;
    const dp = new Uint32Array((n + 1) * stride);
    for (let i = n - 1; i >= 0; i--) {
      const row = i * stride;
      const nextRow = (i + 1) * stride;
      for (let j = m - 1; j >= 0; j--) {
        if (midA[i] === midB[j]) dp[row + j] = dp[nextRow + j + 1] + 1;
        else dp[row + j] = dp[nextRow + j] >= dp[row + j + 1] ? dp[nextRow + j] : dp[row + j + 1];
      }
    }
    let i = 0, j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        ops.push({ type: "context", remoteLine: start + i + 1, localLine: start + j + 1, text: midA[i] });
        i++; j++;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
        ops.push({ type: "del", remoteLine: start + i + 1, localLine: null, text: midA[i] });
        removed++; i++;
      } else {
        ops.push({ type: "add", remoteLine: null, localLine: start + j + 1, text: midB[j] });
        added++; j++;
      }
    }
    while (i < n) {
      ops.push({ type: "del", remoteLine: start + i + 1, localLine: null, text: midA[i] });
      removed++; i++;
    }
    while (j < m) {
      ops.push({ type: "add", remoteLine: null, localLine: start + j + 1, text: midB[j] });
      added++; j++;
    }
  } else {
    // Very large divergent middle: emit bounded preview so UI stays instant
    truncated = true;
    const cap = 250;
    for (let i = 0; i < Math.min(midA.length, cap); i++) {
      ops.push({ type: "del", remoteLine: start + i + 1, localLine: null, text: midA[i] });
    }
    for (let j = 0; j < Math.min(midB.length, cap); j++) {
      ops.push({ type: "add", remoteLine: null, localLine: start + j + 1, text: midB[j] });
    }
    removed = midA.length;
    added = midB.length;
  }

  for (let k = 0; k < a.length - endA; k++) {
    ops.push({ type: "context", remoteLine: endA + k + 1, localLine: endB + k + 1, text: a[endA + k] });
  }

  // Collapse unchanged context outside ±contextLines of any change into hunks
  const keep = new Uint8Array(ops.length);
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].type !== "context") {
      const lo = Math.max(0, i - contextLines);
      const hi = Math.min(ops.length - 1, i + contextLines);
      for (let k = lo; k <= hi; k++) keep[k] = 1;
    }
  }

  const hunks = [];
  let cur = null;
  for (let i = 0; i < ops.length; i++) {
    if (keep[i]) {
      if (!cur) {
        cur = { rows: [] };
        hunks.push(cur);
      }
      cur.rows.push(ops[i]);
    } else {
      cur = null;
    }
  }

  return { localLines, remoteLines, added, removed, hunks, truncated };
}

/* ------------------------------------------- intelligent checkpoint scheduler */
/**
 * Coordinates smart GitHub auto-commit checkpoints and zero-cost ETag pull checks.
 *
 * Smart Auto-Commit policy:
 *  - Deadline clock starts on the FIRST uncommitted change (firstDirtyAt + intervalMin).
 *  - Idle gate requires IDLE_QUIET_MS (90s) since the last typing/edit activity AND no open
 *    modal dialog AND no unsaved editor buffer.
 *  - Unsaved tabs with autoSave OFF pause cleanly ("unsaved-tabs") and resume reactively
 *    when tabs are saved, avoiding 30-second polling churn.
 *  - Syntax soft-guard delays auto-commit once by SYNTAX_GRACE_MS (5m) if a staged file has
 *    a parse error, preventing half-finished syntax from polluting git history.
 *  - Never spams commits on Alt-Tab; only opportunistically flushes on tab-hide if the
 *    deadline was ALREADY due and user is not inside a dialog.
 */
export class GitHubSyncScheduler {
  #now;
  #setTimer;
  #clearTimer;
  #isOnline;
  #isVisible;
  #isBusy;
  #hasOpenModal;
  #hasUnsavedTabs;
  #hasSyntaxError;
  #onCommit;
  #onPullCheck;
  #onStateChange;

  #enabled = false;
  #mode = "smart";                  // "smart" | "manual"
  #intervalMs = DEFAULT_INTERVAL_MIN * 60_000;
  #idleQuietMs = IDLE_QUIET_MS;
  #syntaxGraceMs = SYNTAX_GRACE_MS;
  #pullCooldownMs = PULL_COOLDOWN_MS;
  #pullIntervalMs = PULL_INTERVAL_MS;

  #pendingCount = 0;
  #conflictCount = 0;
  #firstDirtyAt = null;
  #lastActivityAt = 0;
  #syntaxGraceUntil = null;
  #backoffStep = 0;
  #backoffUntil = null;
  #fatalPaused = false;
  #fatalReason = null;

  #commitTimer = null;
  #pullTimer = null;
  #lastPullCheckAt = 0;
  #nextCheckpointAt = null;
  #waitingReason = null;

  constructor({
    now = () => Date.now(),
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    isOnline = () => (typeof navigator === "undefined" ? true : navigator.onLine !== false),
    isVisible = () => (typeof document === "undefined" ? true : document.visibilityState === "visible"),
    isBusy = null,
    hasOpenModal = null,
    hasUnsavedTabs = null,
    hasSyntaxError = () => false,
    onCommit = async () => ({ ok: true }),
    onPullCheck = async () => {},
    onStateChange = () => {},
    idleQuietMs = IDLE_QUIET_MS,
    syntaxGraceMs = SYNTAX_GRACE_MS,
    pullCooldownMs = PULL_COOLDOWN_MS,
    pullIntervalMs = PULL_INTERVAL_MS,
  } = {}) {
    this.#now = now;
    this.#setTimer = setTimer;
    this.#clearTimer = clearTimer;
    this.#isOnline = isOnline;
    this.#isVisible = isVisible;
    this.#isBusy = isBusy;
    this.#hasOpenModal = hasOpenModal;
    this.#hasUnsavedTabs = hasUnsavedTabs;
    this.#hasSyntaxError = hasSyntaxError;
    this.#onCommit = onCommit;
    this.#onPullCheck = onPullCheck;
    this.#onStateChange = onStateChange;
    this.#idleQuietMs = idleQuietMs;
    this.#syntaxGraceMs = syntaxGraceMs;
    this.#pullCooldownMs = pullCooldownMs;
    this.#pullIntervalMs = pullIntervalMs;
  }

  configure({ enabled, mode, intervalMin } = {}) {
    if (enabled !== undefined) this.#enabled = !!enabled;
    if (mode === "smart" || mode === "manual") this.#mode = mode;
    if (Number.isFinite(intervalMin) && intervalMin >= 1) {
      this.#intervalMs = Math.round(intervalMin) * 60_000;
    }
    if (!this.#enabled) {
      this.#clearCommitTimer();
      this.#clearPullTimer();
      this.#nextCheckpointAt = null;
      this.#waitingReason = null;
      this.#emit();
      return;
    }
    this.#armPullTimer();
    this.#recompute();
  }

  reset() {
    this.#clearCommitTimer();
    this.#clearPullTimer();
    this.#pendingCount = 0;
    this.#conflictCount = 0;
    this.#firstDirtyAt = null;
    this.#lastActivityAt = 0;
    this.#syntaxGraceUntil = null;
    this.#backoffStep = 0;
    this.#backoffUntil = null;
    this.#fatalPaused = false;
    this.#fatalReason = null;
    this.#nextCheckpointAt = null;
    this.#waitingReason = null;
    this.#lastPullCheckAt = 0;
    this.#emit();
  }

  /** Call whenever the user types in an editor or performs a file edit. Resets idle gate without resetting deadline. */
  noteActivity() {
    const t = this.#now();
    this.#lastActivityAt = t;
    if (!this.#enabled || this.#mode !== "smart" || this.#pendingCount <= 0) return;
    if (this.#nextCheckpointAt != null && this.#nextCheckpointAt < t + this.#idleQuietMs) {
      this.#recompute();
    }
  }

  /** Call reactively when an editor tab's dirty/saved state or open-modal state changes. */
  noteEditorStateChanged() {
    if (!this.#enabled || this.#mode !== "smart" || this.#pendingCount <= 0) return;
    if (this.#waitingReason === "unsaved-tabs" || this.#waitingReason === "modal-open") {
      this.#recompute();
    }
  }

  /** Call whenever pending count, conflict count, or persisted firstDirtyAt changes. */
  syncCounts({ pendingCount, conflictCount = 0, firstDirtyAt = undefined }) {
    const wasPending = this.#pendingCount;
    this.#pendingCount = Math.max(0, pendingCount | 0);
    this.#conflictCount = Math.max(0, conflictCount | 0);

    if (this.#pendingCount === 0) {
      this.#firstDirtyAt = null;
      this.#syntaxGraceUntil = null;
      this.#backoffStep = 0;
      this.#backoffUntil = null;
      // Preserve #fatalPaused / #fatalReason (e.g. expired token or missing branch) until explicitly cleared.
    } else {
      if (firstDirtyAt !== undefined) {
        this.#firstDirtyAt = firstDirtyAt ?? this.#now();
      } else if (wasPending === 0 || this.#firstDirtyAt == null) {
        this.#firstDirtyAt = this.#now();
      }
      if (this.#lastActivityAt === 0) this.#lastActivityAt = this.#now();
    }
    this.#recompute();
  }

  /** Pauses automatic commits with a fatal reason (e.g. expired token, permission error). */
  setFatalPause(reason) {
    this.#fatalPaused = true;
    this.#fatalReason = reason || "Configuration or permission error";
    this.#backoffUntil = null;
    this.#recompute();
  }

  /** Clears a fatal-pause state (e.g., after user updates token or fixes repo settings). */
  clearFatalPause() {
    this.#fatalPaused = false;
    this.#fatalReason = null;
    this.#backoffStep = 0;
    this.#backoffUntil = null;
    this.#recompute();
  }

  /** Called after any push attempt finishes. */
  recordPushResult({ ok = false, fatal = false, reason = null, retryAfterMs = null } = {}) {
    if (ok) {
      this.#backoffStep = 0;
      this.#backoffUntil = null;
      this.#fatalPaused = false;
      this.#fatalReason = null;
      this.#syntaxGraceUntil = null;
      this.#recompute();
      return;
    }
    if (fatal) {
      this.#fatalPaused = true;
      this.#fatalReason = reason || "Configuration or permission error";
      this.#backoffUntil = null;
      this.#recompute();
      return;
    }
    const stepMs = retryAfterMs != null && retryAfterMs > 0
      ? retryAfterMs
      : BACKOFF_STEPS_MS[Math.min(this.#backoffStep, BACKOFF_STEPS_MS.length - 1)];
    this.#backoffStep = Math.min(this.#backoffStep + 1, BACKOFF_STEPS_MS.length - 1);
    this.#backoffUntil = this.#now() + stepMs;
    this.#recompute();
  }

  /** Called after any pull/reconcile check completes. */
  notePullChecked() {
    this.#lastPullCheckAt = this.#now();
  }

  #checkUnsavedTabs() {
    return this.#hasUnsavedTabs ? !!this.#hasUnsavedTabs() : false;
  }

  #checkModalOrBusy() {
    if (this.#hasOpenModal && this.#hasOpenModal()) return true;
    if (this.#isBusy && this.#isBusy()) return true;
    return false;
  }

  /** Browser visibilitychange handler. */
  onVisibilityChange(state) {
    if (!this.#enabled) return;
    if (state === "visible") {
      this.#armPullTimer();
      const elapsed = this.#now() - this.#lastPullCheckAt;
      if (this.#isOnline() && elapsed >= this.#pullCooldownMs) {
        this.#triggerPullCheck();
      }
      this.#recompute();
    } else if (state === "hidden") {
      this.#clearPullTimer();
      // Never spam commits on quick Alt-Tab! Only flush on hide if smart deadline was ALREADY due
      // and the syntax soft-guard isn't holding the commit back.
      const now = this.#now();
      if (
        this.#mode === "smart" &&
        this.#pendingCount > 0 &&
        this.#conflictCount === 0 &&
        !this.#fatalPaused &&
        this.#isOnline() &&
        !this.#checkUnsavedTabs() &&
        !this.#checkModalOrBusy() &&
        this.#firstDirtyAt != null &&
        now >= this.#firstDirtyAt + this.#intervalMs &&
        (!this.#backoffUntil || now >= this.#backoffUntil) &&
        (!this.#syntaxGraceUntil || now >= this.#syntaxGraceUntil)
      ) {
        if (this.#syntaxGraceUntil == null && this.#hasSyntaxError()) {
          this.#syntaxGraceUntil = now + this.#syntaxGraceMs;
          this.#recompute();
          return;
        }
        this.#clearCommitTimer();
        Promise.resolve(this.#onCommit({ trigger: "hidden-overdue" })).catch(() => {});
      }
    }
  }

  /** Browser online recovery handler. */
  onOnline() {
    if (!this.#enabled) return;
    this.#backoffUntil = null;
    this.#backoffStep = 0;
    this.#triggerPullCheck();
    this.#recompute();
  }

  /** Browser offline handler. */
  onOffline() {
    if (!this.#enabled) return;
    this.#recompute();
  }

  get firstDirtyAt() { return this.#firstDirtyAt; }

  get state() {
    return {
      enabled: this.#enabled,
      mode: this.#mode,
      intervalMin: Math.round(this.#intervalMs / 60_000),
      pendingCount: this.#pendingCount,
      conflictCount: this.#conflictCount,
      firstDirtyAt: this.#firstDirtyAt,
      nextCheckpointAt: this.#nextCheckpointAt,
      waitingReason: this.#waitingReason,
      backoffUntil: this.#backoffUntil,
      fatalPaused: this.#fatalPaused,
      fatalReason: this.#fatalReason,
    };
  }

  /* ------------------------------------------------------------- internals */
  #clearCommitTimer() {
    if (this.#commitTimer != null) {
      this.#clearTimer(this.#commitTimer);
      this.#commitTimer = null;
    }
  }

  #clearPullTimer() {
    if (this.#pullTimer != null) {
      this.#clearTimer(this.#pullTimer);
      this.#pullTimer = null;
    }
  }

  #armPullTimer() {
    this.#clearPullTimer();
    if (!this.#enabled || !this.#isVisible()) return;
    this.#pullTimer = this.#setTimer(() => {
      this.#pullTimer = null;
      if (!this.#enabled || !this.#isVisible()) return;
      if (this.#isOnline()) this.#triggerPullCheck();
      this.#armPullTimer();
    }, this.#pullIntervalMs);
  }

  #triggerPullCheck() {
    this.#lastPullCheckAt = this.#now();
    Promise.resolve(this.#onPullCheck()).catch(() => {});
  }

  #recompute() {
    this.#clearCommitTimer();

    if (!this.#enabled || this.#pendingCount === 0) {
      this.#nextCheckpointAt = null;
      this.#waitingReason = null;
      this.#emit();
      return;
    }
    if (this.#conflictCount > 0) {
      this.#nextCheckpointAt = null;
      this.#waitingReason = "conflict";
      this.#emit();
      return;
    }
    if (this.#mode === "manual") {
      this.#nextCheckpointAt = null;
      this.#waitingReason = "manual";
      this.#emit();
      return;
    }
    if (this.#fatalPaused) {
      this.#nextCheckpointAt = null;
      this.#waitingReason = "fatal-error";
      this.#emit();
      return;
    }
    if (!this.#isOnline()) {
      this.#nextCheckpointAt = null;
      this.#waitingReason = "offline";
      this.#emit();
      return;
    }

    const now = this.#now();
    const deadlineAt = (this.#firstDirtyAt ?? now) + this.#intervalMs;
    const idleReadyAt = this.#lastActivityAt + this.#idleQuietMs;
    const backoffAt = this.#backoffUntil ?? 0;
    const syntaxAt = this.#syntaxGraceUntil ?? 0;

    let targetAt = Math.max(deadlineAt, idleReadyAt, backoffAt, syntaxAt);
    let reason = "deadline";
    if (backoffAt >= targetAt && backoffAt > now) reason = "backoff";
    else if (syntaxAt >= targetAt && syntaxAt > now) reason = "syntax-grace";
    else if (idleReadyAt > deadlineAt && idleReadyAt > now) reason = "idle";

    const delay = Math.max(0, targetAt - now);

    // If deadline is already due and open tabs have unsaved changes (autoSave OFF), pause reactively without polling!
    if (delay === 0 && this.#checkUnsavedTabs()) {
      this.#nextCheckpointAt = null;
      this.#waitingReason = "unsaved-tabs";
      this.#emit();
      return;
    }

    this.#nextCheckpointAt = now + delay;
    this.#waitingReason = reason;
    this.#emit();

    this.#commitTimer = this.#setTimer(() => this.#onTimerFired(), delay);
  }

  async #onTimerFired() {
    this.#commitTimer = null;
    if (!this.#enabled || this.#mode !== "smart" || this.#pendingCount === 0 || this.#conflictCount > 0 || this.#fatalPaused) {
      this.#recompute();
      return;
    }
    if (!this.#isOnline()) {
      this.#recompute();
      return;
    }
    const now = this.#now();

    // Unsaved editor tabs (autoSave OFF): pause cleanly without polling; resumes on noteEditorStateChanged().
    if (this.#checkUnsavedTabs()) {
      this.#nextCheckpointAt = null;
      this.#waitingReason = "unsaved-tabs";
      this.#emit();
      return;
    }

    // Open modal dialog (or legacy isBusy): wait gently until modal closes.
    if (this.#checkModalOrBusy()) {
      this.#nextCheckpointAt = now + 30_000;
      this.#waitingReason = this.#hasOpenModal ? "modal-open" : "idle";
      this.#emit();
      this.#commitTimer = this.#setTimer(() => this.#onTimerFired(), 30_000);
      return;
    }

    // Typing idle gate
    if (now < this.#lastActivityAt + this.#idleQuietMs) {
      this.#recompute();
      return;
    }

    // Syntax soft-guard: if a staged file has a parse error, grant ONE 5-minute grace window
    if (this.#syntaxGraceUntil == null && this.#hasSyntaxError()) {
      this.#syntaxGraceUntil = now + this.#syntaxGraceMs;
      this.#recompute();
      return;
    }

    this.#nextCheckpointAt = null;
    this.#waitingReason = "committing";
    this.#emit();
    try {
      await this.#onCommit({ trigger: "smart-checkpoint" });
    } catch {
      if (this.#waitingReason === "committing") this.recordPushResult({ ok: false });
      return;
    }
    // Never stay stuck in "committing" if #onCommit returned early without calling recordPushResult()/syncCounts().
    if (this.#waitingReason === "committing") {
      this.#waitingReason = null;
      this.#emit();
    }
  }

  #emit() {
    this.#onStateChange(this.state);
  }
}
