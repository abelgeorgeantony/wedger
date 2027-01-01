/* engine.js — the hledger-lib-wasm engine, behind one small async API.
 *
 * The WASM session holds exactly ONE loaded file at a time, and loading a
 *   different one (or converting a CSV) replaces it. All three file formats —
 *   .journal, .timeclock and .timedot — are read by hledger's own reader for
 *   them; the format comes from the file NAME and is never guessed from the text.
 *   This wrapper therefore:
 *   - runs every call through a queue so two views never race each other,
 *   - remembers which text AND format is currently loaded and only re-parses when either changed,
 *   - mirrors the whole file store into the engine's virtual filesystem (journals can `include` other files),
 *   - caches parsed transactions per file.
 *
 * Time files are a read-only reporting projection: their text is edited by the time viewers, line by line.
 * The journal transaction edits below refuse them.
 *
 * Every method resolves to a plain object; failures are { ok:false, error }.
 * Only init() / whenReady() reject (when the WASM itself can't be loaded).
 */
import { Emitter } from "./core.js";
import { inputFormatOf } from "./time-format.js";
import { parseTimeclock } from "./timeclock.js";
import { isConfigFile, resolveIncludePath } from "./paths.js";

const hasOpenTimeclock = (text) => parseTimeclock(text).sessions.some((s) => s.status === "open");

const isPrivateHost = (h) =>
  h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "[::1]" || h.endsWith(".local") ||
  /^10\.\d+\.\d+\.\d+$/.test(h) || /^192\.168\.\d+\.\d+$/.test(h) || /^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(h);

/**
 * Production WASM bundle URL pinned to an immutable release tag in `abelgeorgeantony/hledger-lib-wasm`.
 */
export const CDN_LIB_BASE = "https://cdn.jsdelivr.net/gh/abelgeorgeantony/hledger-lib-wasm@v2.1.0/";

function normalizeBaseUrl(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  try {
    const u = new URL(s, typeof location !== "undefined" ? location.href : undefined);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const href = u.href;
    return href.endsWith("/") ? href : `${href}/`;
  } catch { return null; }
}

/**
 * Resolves the candidate WASM base URLs to try in order.
 * - Explicit overrides (`?wasm=local`, `?wasm=cdn`, `?wasm=<url>`, or `localStorage.wedger_wasm_base`) win.
 * - Under `file:` (used by Node unit tests), returns only the local dev server URL.
 * - Under plain HTTP on localhost/LAN, tries local `:5001` first (for `./start-server.sh`) and falls back
 *   to `CDN_LIB_BASE` automatically so self-hosting works out of the box without a local WASM server.
 * - Under HTTPS or public hosts, uses `CDN_LIB_BASE` directly.
 */
export function resolveLibBases({ loc = globalThis.location, storage = globalThis.localStorage } = {}) {
  const proto = loc?.protocol ?? "https:";
  const host = loc?.hostname ?? "";
  const localHost = proto === "file:" || !host ? "localhost"
    : (host.includes(":") && !host.startsWith("[") ? `[${host}]` : host);
  const localBase = `http://${localHost}:5001/`;

  let override = "";
  try {
    if (loc?.search) override = new URLSearchParams(loc.search).get("wasm")?.trim() ?? "";
  } catch { /* ignore malformed query */ }
  if (!override) {
    try { override = storage?.getItem?.("wedger_wasm_base")?.trim() ?? ""; } catch { /* storage blocked */ }
  }

  if (override === "local") return { bases: [localBase], probeFirst: false };
  if (override === "cdn") return { bases: [CDN_LIB_BASE], probeFirst: false };
  const custom = normalizeBaseUrl(override);
  if (custom) return { bases: [custom], probeFirst: false };

  if (proto === "file:") return { bases: [localBase], probeFirst: false };
  if (proto !== "https:" && isPrivateHost(host)) return { bases: [localBase, CDN_LIB_BASE], probeFirst: true };
  return { bases: [CDN_LIB_BASE], probeFirst: false };
}

async function isReachable(url, timeoutMs = 800) {
  if (typeof fetch !== "function") return true;
  const ctrl = typeof AbortController === "function" ? new AbortController() : null;
  const timer = ctrl ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetch(url, { method: "HEAD", cache: "no-store", ...(ctrl ? { signal: ctrl.signal } : {}) });
    return res.ok;
  } catch {
    return false;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function importHledgerModule() {
  const { bases, probeFirst } = resolveLibBases();
  let lastErr = null;
  for (let i = 0; i < bases.length; i++) {
    const baseUrl = bases[i];
    const entryUrl = `${baseUrl}js/hledger.js`;
    // When trying a local dev server with a CDN fallback behind it, probe quickly so
    // self-hosted LAN instances don't hang waiting on an unreachable port 5001.
    if (i === 0 && probeFirst && bases.length > 1) {
      const ok = await isReachable(entryUrl);
      if (!ok) continue;
    }
    try {
      const mod = await import(entryUrl);
      return { mod, baseUrl, entryUrl };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr ?? new Error("No hledger engine URL could be loaded.");
}

/* What an engine build must be able to do before Wedger trusts it (see engineInfo in hledger-lib-wasm). */
const STATEMENTS_FEATURE = "statements-cli-semantics";
const GATED_REPORTS = new Set(["balancesheet", "balancesheetequity", "bse", "incomestatement"]);
export const OUTDATED_STATEMENTS_MESSAGE =
  "This build of the hledger engine calculates Balance sheet and Income statement totals incorrectly (liabilities and revenues carry the wrong sign, " +
  "the Net line is wrong, and a Balance sheet with a start date drops earlier balances), so Wedger won't show them. " +
  "Rebuild and publish hledger-lib-wasm with the corrected statement reports, then reload this page.";
const INCLUDE_RE = /^!?include[ \t]/m;

/** What an engine build must provide before it may read each time format. Journals work on every build. */
const FORMAT_FEATURES = { journal: [], timeclock: ["parse-file", "timeclock-reader"], timedot: ["parse-file", "timedot-reader"] };
const FORMAT_LABEL = { timeclock: ".timeclock", timedot: ".timedot", journal: ".journal" };
export const outdatedFormatMessage = (format) =>
  `This build of the hledger engine can't read ${FORMAT_LABEL[format] ?? format} files, so Wedger can't calculate reports for them. ` +
  "Rebuild and publish hledger-lib-wasm with timeclock and timedot support (bridge version 3), then reload this page.";

const REPORT_METHODS = {
  accounts: "accounts",
  balance: "balance",
  multibalance: "multiBalance",
  check: "check",
  checkstrict: "checkStrict",
  register: "register",
  aregister: "aregister",
  print: "print",
  printtext: "printText",
  prices: "prices",
  payees: "payees",
  commodities: "commodities",
  tags: "tags",
  descriptions: "descriptions",
  codes: "codes",
  notes: "notes",
  files: "files",
  accounttypes: "accountTypes",
  stats: "stats",
  activity: "activity",
  holdings: "holdings",
  lots: "lots",
  roi: "roi",
  close: "close",
  balancesheet: "balancesheet",
  balancesheetequity: "balancesheetequity",
  bse: "balancesheetequity",
  incomestatement: "incomestatement",
  cashflow: "cashflow",
  budget: "budget",
  chart: "chart",
};

const failure = (err) => ({ ok: false, error: err?.message ?? String(err) });

/** Mutations report errors as { error } (sometimes with ok:false). */
const mutationError = (res) => (!res ? "The engine returned nothing." : res.error ?? (res.ok === false ? "The engine rejected the change." : null));

class Engine extends Emitter {
  /** "idle" | "loading" | "ready" | "error" */
  status = "idle";
  error = null;
  progress = "";

  #session = null;
  #caps = { bridgeVersion: 1, hledgerLib: null, features: new Set(), clock: null };
  #initPromise = null;
  #baseUrl = null;
  #resourceUrls = new Set();
  #chain = Promise.resolve();
  #loaded = null;             // { text, format, forecast, fsVersion, info }
  #fsVersion = 0;
  #files = new Map();         // mirror of the file store (name -> content)
  #txCache = new Map();       // name -> { text, format, forecast, fsVersion, result }

  get ready() { return this.status === "ready"; }
  get baseUrl() { return this.#baseUrl; }
  get resourceUrls() { return [...this.#resourceUrls]; }

  /** What the loaded WASM build can do. A build that predates engineInfo reports bridgeVersion 1 and no features. */
  get capabilities() { return { bridgeVersion: this.#caps.bridgeVersion, hledgerLib: this.#caps.hledgerLib, features: [...this.#caps.features], clock: this.#caps.clock }; }
  supports(feature) { return this.#caps.features.has(feature); }
  /** { supported, missing } — whether the loaded build can read `format` ("journal" | "timeclock" | "timedot"). */
  formatSupport(format) {
    const needs = FORMAT_FEATURES[format];
    if (!needs) return { supported: false, missing: [`format:${format}`] };
    const missing = needs.filter((f) => !this.supports(f));
    return { supported: missing.length === 0, missing };
  }

  /* ------------------------------------------------------------ lifecycle */
  init() {
    if (this.#initPromise) return this.#initPromise;
    this.#setStatus("loading");
    const mb = (n) => (n / 1048576).toFixed(1);
    const onProgress = ({ loaded, total, url } = {}) => {
      if (typeof url === "string" && url.trim()) {
        try {
          const resolved = new URL(url, this.#baseUrl ?? (typeof location !== "undefined" ? location.href : undefined)).href;
          if (resolved.startsWith("http://") || resolved.startsWith("https://")) this.#resourceUrls.add(resolved);
        } catch { /* ignore unresolvable progress URLs */ }
      }
      if (!Number.isFinite(loaded)) return;
      const name = String(url ?? "hledger-wasm").split("/").pop();
      this.progress = `Downloading ${name} · ${mb(loaded)}${total ? ` / ${mb(total)}` : ""} MB`;
      this.emit("progress", this.progress);
    };
    this.#initPromise = (async () => {
      try {
        const { mod, baseUrl, entryUrl } = await importHledgerModule();
        this.#baseUrl = baseUrl;
        this.#resourceUrls.add(entryUrl);
        const { HledgerSession } = mod;
        const session = await HledgerSession.init({ onProgress });
        await this.#probe(session);
        for (const [name, content] of this.#files) session.fs.setFile(name, content);
        this.#session = session;
        this.error = null;
        this.#setStatus("ready");
      } catch (err) {
        this.#session = null;
        console.error("hledger engine failed to start", err);
        this.error = new Error(`The accounting engine couldn't be loaded (${err?.message ?? err}). Check your connection.`);
        this.#setStatus("error");
        throw this.error;
      } finally { this.progress = ""; }
    })();
    return this.#initPromise;
  }

  async #probe(session) {
    let info = null;
    try { info = typeof session.engineInfo === "function" ? await session.engineInfo() : null; }
    catch (err) { console.warn("engineInfo failed; treating the engine as an old build", err); }
    this.#caps = {
      bridgeVersion: Number.isInteger(info?.bridgeVersion) ? info.bridgeVersion : 1,
      hledgerLib: info?.hledgerLib ?? null,
      features: new Set(Array.isArray(info?.features) ? info.features : []),
      clock: info?.clock && Number.isFinite(info.clock.utcOffsetMinutes) ? { utcOffsetMinutes: info.clock.utcOffsetMinutes } : null,
    };
    this.emit("capabilities", this.capabilities);
  }

  /** Starts over after a failed init (used by the Retry buttons). */
  retry() {
    if (this.status !== "error") return this.#initPromise ?? this.init();
    this.#initPromise = null;
    return this.init();
  }

  async whenReady() {
    if (this.ready) return;
    await this.init();
  }

  #setStatus(status) { this.status = status; this.emit("status", status); }

  /* ------------------------------------------------ virtual filesystem mirror */
  /** Names currently mirrored into the engine's virtual filesystem (for diagnostics and tests). */
  get mirroredNames() { return [...this.#files.keys()]; }

  /** Every accounting/time file is mirrored; `wedger.config` is never mirrored into hledger's WASM VFS. */
  setFile(name, content) {
    if (isConfigFile(name)) return;
    this.#files.set(name, content);
    this.#fsVersion++;
    this.#session?.fs.setFile(name, content);
  }
  removeFile(name) {
    if (isConfigFile(name)) return;
    this.#files.delete(name);
    this.#txCache.delete(name);
    this.#fsVersion++;
    this.#session?.fs.deleteFile(name);
  }
  replaceAllFiles(map) {
    for (const name of [...this.#files.keys()]) if (!map.has(name)) this.removeFile(name);
    for (const [name, content] of map) this.setFile(name, content);
  }

  /* ------------------------------------------------------------- plumbing */
  #run(fn) {
    const p = this.#chain.then(async () => {
      if (!this.ready || !this.#session) await this.whenReady();
      return fn(this.#session);
    });
    this.#chain = p.catch(() => {});
    return p;
  }

  /**
   * Makes `text` the loaded file, parsed as `format`. Text, format, forecast and filePath are all part of the identity
   * of what is loaded, so the same text under two formats or folders can never be answered from the other's parse.
   * Forecasts are a journal feature; they never apply to (or split the cache of) a time file.
   */
  async #use(session, text, format, forecast, filePath = "") {
    const wantForecast = format === "journal" && forecast;
    const loaded = this.#loaded;
    // Timeclock files with running sessions depend on wall-clock time at parse time; always re-parse so asOf stays current.
    const timeDependent = format === "timeclock" && hasOpenTimeclock(text);
    if (!timeDependent && loaded && loaded.text === text && loaded.format === format && loaded.forecast === wantForecast && loaded.filePath === filePath && loaded.fsVersion === this.#fsVersion) return { ok: true };
    this.#loaded = null;
    const passPath = !!filePath && (this.supports("vfs-paths") || this.supports("root-filepath"));
    let res;
    if (format === "journal") {
      res = passPath
        ? await session.loadJournal(text, { forecast: wantForecast, filePath })
        : await session.loadJournal(text, wantForecast);
    } else {
      const { supported } = this.formatSupport(format);
      if (!supported || typeof session.loadFile !== "function") return { ok: false, outdated: true, error: outdatedFormatMessage(format) };
      res = passPath
        ? await session.loadFile(text, format, { filePath })
        : await session.loadFile(text, format);
    }
    if (res?.ok) this.#loaded = { text, format, forecast: wantForecast, filePath, fsVersion: this.#fsVersion, info: format === "journal" ? null : (session.loadInfo ?? null) };
    return res ?? { ok: false, error: "The engine returned nothing." };
  }

  /** Resolves a filename returned by the engine (`"input"`, `"./inc.journal"`, `"../a.journal"`) to a canonical VFS path. */
  #resolveEngineFile(rawFile, rootFile = "") {
    const s = String(rawFile ?? "").trim().replaceAll("\\", "/");
    if (!s || s === "input") return rootFile || "input";
    const clean = s.replace(/^(?:\.\/|\/)+/, "");
    if (rootFile && clean === rootFile) return rootFile;
    if (this.#files.has(s)) return s;
    if (clean && this.#files.has(clean)) return clean;
    if (rootFile) {
      const rel = resolveIncludePath(rootFile, s);
      if (rel.ok && this.#files.has(rel.path)) return rel.path;
    }
    return clean || s;
  }

  /* ------------------------------------------------------------ operations */
  /** Parsed transactions of `text`: { ok, data:[{id,date,description,postings:[{account,amount}],rawText}] } */
  transactions(name, text, { forecast = false } = {}) {
    const format = inputFormatOf(name);
    const wantForecast = format === "journal" && forecast;
    const timeDependent = format === "timeclock" && hasOpenTimeclock(text);
    const hit = timeDependent ? null : this.#txCache.get(name);
    if (hit && hit.text === text && hit.format === format && hit.forecast === wantForecast && hit.fsVersion === this.#fsVersion) return Promise.resolve(hit.result);
    return this.#run(async (s) => {
      const loaded = await this.#use(s, text, format, forecast, name);
      if (!loaded.ok) return { ok: false, error: loaded.error, ...(loaded.outdated ? { outdated: true } : {}) };
      const result = await s.getJournalJSON();
      const out = result?.ok ? { ok: true, data: this.#withEditability(result.data ?? [], text, forecast) } : { ok: false, error: result?.error ?? "Couldn't read the journal." };
      if (out.ok && !timeDependent) this.#txCache.set(name, { text, format, forecast: wantForecast, fsVersion: this.#fsVersion, result: out });
      return out;
    }).catch(failure);
  }

  /** Account names (declared + used) for autocomplete. */
  accounts(text, { forecast = false, format = "journal", filePath = "" } = {}) {
    return this.#run(async (s) => {
      const loaded = await this.#use(s, text, format, forecast, filePath);
      if (!loaded.ok) return [];
      const res = await s.accounts("");
      return res?.ok && Array.isArray(res.data) ? res.data.map(String) : [];
    }).catch(() => []);
  }

  /**
   * Runs a report on `text`, which is read as `format` ("journal" | "timeclock" | "timedot"; the caller names it,
   * from the file name). Resolves { ok, data, warnings? } or { ok:false, error }.
   * Optional `options` (bridge v4 ReportOptions) are forwarded when supplied.
   * Reports on a time file also carry `meta`: { format, asOf, utcOffsetMinutes, deviceOffsetMinutes } — the moment
   * running timeclock sessions were counted up to, and the zone that clock uses. Journal results are unchanged.
   */
  report(type, text, { query = "", forecast = false, format = "journal", options = null, filePath = "" } = {}) {
    const method = REPORT_METHODS[type];
    if (!method) return Promise.resolve({ ok: false, error: `Unknown report "${type}".` });
    if (!FORMAT_FEATURES[format]) return Promise.resolve({ ok: false, error: `Unknown file format "${format}".` });
    const hasOptions = options && typeof options === "object" && Object.keys(options).length > 0;
    return this.#run(async (s) => {
      // Never show statement figures from a build known to get them wrong.
      if (GATED_REPORTS.has(type) && !this.supports(STATEMENTS_FEATURE)) return { ok: false, outdated: true, error: OUTDATED_STATEMENTS_MESSAGE };
      if (typeof s[method] !== "function") return { ok: false, unsupported: true, error: `This hledger engine build doesn't provide the "${type}" report.` };
      const loaded = await this.#use(s, text, format, forecast, filePath);
      if (!loaded.ok) return { ok: false, error: loaded.error, ...(loaded.outdated ? { outdated: true } : {}) };
      let result;
      if (type === "chart") {
        const target = options?.chartReport ?? "balance";
        const { chartReport: _ignored, ...rest } = options ?? {};
        result = (await s.chart(target, query, rest)) ?? { ok: false, error: "The engine returned nothing." };
      } else if (type === "files" || type === "accounttypes") {
        result = (await s[method]()) ?? { ok: false, error: "The engine returned nothing." };
      } else if (hasOptions) {
        result = (await s[method](query, options)) ?? { ok: false, error: "The engine returned nothing." };
      } else {
        result = (await s[method](query)) ?? { ok: false, error: "The engine returned nothing." };
      }
      if (result?.ok !== false && filePath) {
        if (type === "files" && Array.isArray(result.data?.files)) {
          result = {
            ...result,
            data: {
              ...result.data,
              files: result.data.files.map((f) => (f?.path === "input" ? { ...f, path: filePath } : f)),
            },
          };
        } else if (type === "stats" && result.data && typeof result.data === "object" && result.data.mainFile === "input") {
          result = { ...result, data: { ...result.data, mainFile: filePath } };
        }
      }
      if (format === "journal" || result.ok === false) return result;
      return { ...result, meta: { format, ...(this.#loaded?.info ?? {}), deviceOffsetMinutes: -new Date().getTimezoneOffset() } };
    }).catch(failure);
  }

  /** Appends a transaction. Resolves { ok:true, text, warnings? } (the new journal text) or { ok:false, error }. */
  addTransaction(text, txnText, { forecast = false, options = null, filePath = "" } = {}) {
    const optArg = options && typeof options === "object" ? { forecast, ...options } : undefined;
    return this.#mutate(text, forecast, (s) => (optArg ? s.balanceTransaction(txnText, optArg) : s.balanceTransaction(txnText)), { filePath });
  }
  updateTransaction(text, id, txnText, { forecast = false, filePath = "" } = {}) {
    return this.#mutate(text, forecast, (s) => s.updateTransaction(id, txnText), { guard: true, filePath });
  }
  deleteTransaction(text, id, { forecast = false, filePath = "" } = {}) {
    return this.#mutate(text, forecast, (s) => s.deleteTransaction(id), { guard: true, filePath });
  }
  // These four are JOURNAL operations: they always load `text` as a journal and hand back journal text. They have
  // no format option on purpose, so a .timeclock/.timedot file can never be edited through them.

  /** Bridge v4 dry-run transaction preview without modifying the loaded journal. */
  previewTransaction(text, txnText, { forecast = false, options = null, filePath = "" } = {}) {
    return this.#run(async (s) => {
      if (typeof s.previewTransaction !== "function") {
        return { ok: false, unsupported: true, error: "This hledger engine build doesn't support previewTransaction." };
      }
      const loaded = await this.#use(s, text, "journal", forecast, filePath);
      if (!loaded.ok) return { ok: false, error: loaded.error };
      const optArg = options && typeof options === "object" ? { forecast, ...options } : undefined;
      return (optArg ? await s.previewTransaction(txnText, optArg) : await s.previewTransaction(txnText))
        ?? { ok: false, error: "The engine returned nothing." };
    }).catch(failure);
  }

  /** Bridge v4 structured transaction formatter (no journal load required). */
  formatTransaction(txnObj) {
    return this.#run(async (s) => {
      if (typeof s.formatTransaction !== "function") {
        return { ok: false, unsupported: true, error: "This hledger engine build doesn't support formatTransaction." };
      }
      return (await s.formatTransaction(txnObj)) ?? { ok: false, error: "The engine returned nothing." };
    }).catch(failure);
  }

  /** Bridge v4 multi-file transaction update (root or included file). Resolves { ok, file, text, warnings? }. */
  updateTransactionInFile(text, id, txnText, { forecast = false, filePath = "" } = {}) {
    return this.#run(async (s) => {
      if (typeof s.updateTransactionInFile !== "function") {
        return { ok: false, unsupported: true, error: "This hledger engine build doesn't support editing included files." };
      }
      const loaded = await this.#use(s, text, "journal", forecast, filePath);
      if (!loaded.ok) return { ok: false, error: loaded.error };
      const res = await s.updateTransactionInFile(id, txnText);
      this.#loaded = null;
      const err = mutationError(res);
      if (err) return { ok: false, error: err };
      if (typeof res.rawText !== "string") return { ok: false, error: "The engine didn't return the updated file." };
      return { ok: true, file: this.#resolveEngineFile(res.file, filePath), text: res.rawText, ...(res.warnings?.length ? { warnings: res.warnings } : {}) };
    }).catch(failure);
  }

  /** Bridge v4 multi-file batch transaction delete (root or included file). Resolves { ok, file, text, deleted, warnings? }. */
  deleteTransactionsInFile(text, ids, { forecast = false, filePath = "" } = {}) {
    const unique = [...new Set(ids)];
    if (!unique.length) return Promise.resolve({ ok: false, error: "No transactions are selected." });
    if (unique.some((id) => !Number.isInteger(id) || id < 0)) return Promise.resolve({ ok: false, error: "The selection contains an invalid transaction." });
    return this.#run(async (s) => {
      if (typeof s.deleteTransactionsInFile !== "function") {
        return { ok: false, unsupported: true, error: "This hledger engine build doesn't support deleting from included files." };
      }
      const loaded = await this.#use(s, text, "journal", forecast, filePath);
      if (!loaded.ok) return { ok: false, error: loaded.error };
      const res = await s.deleteTransactionsInFile(unique);
      this.#loaded = null;
      const err = mutationError(res);
      if (err) return { ok: false, error: err };
      if (typeof res.rawText !== "string") return { ok: false, error: "The engine didn't return the updated file." };
      return { ok: true, file: this.#resolveEngineFile(res.file, filePath), text: res.rawText, deleted: res.deleted ?? unique.length, ...(res.warnings?.length ? { warnings: res.warnings } : {}) };
    }).catch(failure);
  }

  /** Bridge v4 directives & top-level journal structure (accounts, commodities, periodic rules, asserts, includes, etc.). */
  directives(text, { forecast = false, filePath = "" } = {}) {
    return this.#run(async (s) => {
      if (typeof s.getDirectives !== "function") {
        return { ok: false, unsupported: true, error: "This hledger engine build doesn't support getDirectives." };
      }
      const loaded = await this.#use(s, text, "journal", forecast, filePath);
      if (!loaded.ok) return { ok: false, error: loaded.error };
      return (await s.getDirectives()) ?? { ok: false, error: "The engine returned nothing." };
    }).catch(failure);
  }

  /** Bridge v4 source-level timeclock / timedot inspection & CSV preview. */
  inspectTimeclock(text, options = {}) {
    return this.#run(async (s) => {
      if (typeof s.inspectTimeclock !== "function") {
        return { ok: false, unsupported: true, error: "This hledger engine build doesn't support inspectTimeclock." };
      }
      return (await s.inspectTimeclock(text, options)) ?? { ok: false, error: "The engine returned nothing." };
    }).catch(failure);
  }

  inspectTimedot(text) {
    return this.#run(async (s) => {
      if (typeof s.inspectTimedot !== "function") {
        return { ok: false, unsupported: true, error: "This hledger engine build doesn't support inspectTimedot." };
      }
      return (await s.inspectTimedot(text)) ?? { ok: false, error: "The engine returned nothing." };
    }).catch(failure);
  }

  parseCsvPreview(csvText, separator = "") {
    return this.#run(async (s) => {
      if (typeof s.parseCsvPreview !== "function") {
        return { ok: false, unsupported: true, error: "This hledger engine build doesn't support parseCsvPreview." };
      }
      return (await s.parseCsvPreview(csvText, separator)) ?? { ok: false, error: "The engine returned nothing." };
    }).catch(failure);
  }

  setTimeZone(tzString) {
    return this.#run(async (s) => {
      if (typeof s.setTimeZone !== "function") {
        return { ok: false, unsupported: true, error: "This hledger engine build doesn't support setTimeZone." };
      }
      const res = await s.setTimeZone(tzString);
      if (res?.ok) {
        this.#loaded = null;
        this.#txCache.clear();
        if (res.clock && Number.isFinite(res.clock.utcOffsetMinutes)) {
          this.#caps = { ...this.#caps, clock: { utcOffsetMinutes: res.clock.utcOffsetMinutes } };
          this.emit("capabilities", this.capabilities);
        }
      }
      return res ?? { ok: false, error: "The engine returned nothing." };
    }).catch(failure);
  }

  memoryStats() {
    return this.#run(async (s) => {
      if (typeof s.memoryStats !== "function") {
        return { ok: false, unsupported: true, error: "This hledger engine build doesn't support memoryStats." };
      }
      return (await s.memoryStats()) ?? { ok: false, error: "The engine returned nothing." };
    }).catch(failure);
  }

  /**
   * Deletes several transactions as ONE operation. `ids` are the ids from transactions() of this same `text`.
   * Resolves { ok:true, text, deleted, warnings? } with the new journal text, or { ok:false, error } with nothing changed
   * (the caller only saves on ok, so a failure can never leave a half-edited file behind).
   * Newer engines do this atomically in one call; older ones are driven here, one deletion at a time from the
   * highest original id down (so earlier ids never shift), never in parallel, and abandoned on the first failure.
   */
  deleteTransactions(text, ids, { forecast = false, filePath = "" } = {}) {
    const unique = [...new Set(ids)];
    if (!unique.length) return Promise.resolve({ ok: false, error: "No transactions are selected." });
    if (unique.some((id) => !Number.isInteger(id) || id < 0)) return Promise.resolve({ ok: false, error: "The selection contains an invalid transaction." });
    return this.#run(async (s) => {
      const blocked = this.#mutationBlocker(text, forecast);
      if (blocked) return { ok: false, error: blocked };
      const loaded = await this.#use(s, text, "journal", forecast, filePath);
      if (!loaded.ok) return { ok: false, error: loaded.error };
      if (this.supports("batch-delete") && typeof s.deleteTransactions === "function") {
        const res = await s.deleteTransactions(unique);
        this.#loaded = null;
        const err = mutationError(res);
        if (err) return { ok: false, error: err };
        if (typeof res.rawText !== "string") return { ok: false, error: "The engine didn't return the updated journal." };
        return { ok: true, text: res.rawText, deleted: res.deleted ?? unique.length, ...(res.warnings?.length ? { warnings: res.warnings } : {}) };
      }
      let working = null;
      for (const id of [...unique].sort((a, b) => b - a)) {
        const res = await s.deleteTransaction(id);
        const err = mutationError(res) ?? (typeof res?.rawText === "string" ? null : "The engine didn't return the updated journal.");
        if (err) { this.#loaded = null; return { ok: false, error: `Stopped while deleting (${err}). Nothing was saved.` }; }
        working = res.rawText;
      }
      this.#loaded = null;
      return { ok: true, text: working, deleted: unique.length };
    }).catch(failure);
  }

  /**
   * Why edits/deletes can't be trusted on this text with this engine build (null = fine).
   * Newer builds decide per transaction; an old build can't tell which file a transaction came from
   * (and would splice an included file's line numbers into the root file), so it is refused outright.
   */
  #mutationBlocker(text, forecast) {
    if (this.supports("mutation-source-guard")) return null;
    if (forecast) return "Forecast transactions are included, and this engine build can't tell them from real ones. Turn off “Include forecast transactions” first.";
    if (INCLUDE_RE.test(text)) return "This journal includes other files, and this engine build can't tell which file a transaction lives in, so changing it could damage the wrong text. Update hledger-lib-wasm, or edit the file in Raw text.";
    return null;
  }

  #withEditability(data, text, forecast) {
    const legacy = this.#mutationBlocker(text, forecast);
    return data.map((t) => (typeof t.editable === "boolean" ? t : { ...t, editable: !legacy, blockedReason: legacy }));
  }

  #mutate(text, forecast, op, { guard = false, filePath = "" } = {}) {
    return this.#run(async (s) => {
      const blocked = guard ? this.#mutationBlocker(text, forecast) : null;
      if (blocked) return { ok: false, error: blocked };
      const loaded = await this.#use(s, text, "journal", forecast, filePath);
      if (!loaded.ok) return { ok: false, error: loaded.error };
      const res = await op(s);
      this.#loaded = null;              // the handle no longer matches any saved text
      const err = mutationError(res);
      if (err) return { ok: false, error: err };
      if (typeof res.rawText !== "string") return { ok: false, error: "The engine didn't return the updated journal." };
      return { ok: true, text: res.rawText, ...(res.warnings?.length ? { warnings: res.warnings } : {}) };
    }).catch(failure);
  }

  /** CSV/TSV/SSV + rules -> journal text. Resolves { ok, text, count, warnings? } or { ok:false, error }. */
  convertCsv(csv, rules, options = {}) {
    const csvOpts = options && typeof options === "object" ? options : {};
    return this.#run(async (s) => {
      this.#loaded = null;              // parseCsv replaces whatever was loaded
      const parsed = await s.parseCsv(csv, rules, csvOpts);
      if (!parsed?.ok) return { ok: false, error: parsed?.error ?? "hledger couldn't read this CSV with those rules." };
      const printed = await s.printText("");
      if (!printed?.ok || typeof printed.data !== "string") {
        return { ok: false, error: printed?.error ?? "hledger couldn't format the converted journal." };
      }
      const text = printed.data;
      let count = Number.isInteger(parsed.txnCount) ? parsed.txnCount : null;
      if (count == null) {
        const json = await s.getJournalJSON();
        count = json?.ok ? (json.data?.length ?? 0) : null;
      }
      const warnings = [...(parsed.warnings ?? []), ...(printed.warnings ?? [])];
      return { ok: true, text, count, ...(warnings.length ? { warnings } : {}) };
    }).catch(failure);
  }

  /** Validates journal text without keeping it. Resolves { ok, count } or { ok:false, error }. */
  inspectJournal(text, { filePath = "" } = {}) {
    return this.#run(async (s) => {
      const loaded = await this.#use(s, text, "journal", false, filePath);
      this.#loaded = null;
      if (!loaded?.ok) return { ok: false, error: loaded?.error ?? "hledger couldn't read this journal." };
      const json = await s.getJournalJSON();
      return { ok: true, count: json?.ok ? (json.data?.length ?? 0) : null };
    }).catch(failure);
  }
}

export const engine = new Engine();

