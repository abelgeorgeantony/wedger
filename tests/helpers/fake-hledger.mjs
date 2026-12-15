// A scripted stand-in for hledger-lib-wasm's HledgerSession, with the same surface Wedger's engine uses.
// It does not parse anything: it records which format and text it was asked to load and answers reports
// from a table the test sets up, so the tests can see exactly what reached the engine.
export const log = (globalThis.__fakeHledger = globalThis.__fakeHledger ?? {
  calls: [],
  info: null,                       // what engineInfo() resolves; tests replace it
  reportData: () => ({ ok: true, data: [] }),
  loadResult: null,                 // set to force a load result (e.g. a parse error)
});

export const MODERN_INFO = {
  ok: true, bridgeVersion: 4, hledgerLib: "2.0", formats: ["journal", "timeclock", "timedot"],
  clock: { asOf: "2026-11-27 15:45:12", utcOffsetMinutes: 330 },
  features: [
    "statements-cli-semantics", "account-types", "batch-delete", "mutation-source-guard", "transaction-source-info",
    "parse-file", "timeclock-reader", "timedot-reader", "format-aware-handles", "engine-clock", "lots", "asserts",
    "report-options", "multi-period-reports", "balancesheetequity", "valuation-and-cost", "holdings-and-lots",
    "roi", "aregister", "stats", "activity", "close", "selective-check", "adhoc-assert", "charts-and-svg",
    "output-formats", "rich-transaction-json", "directives-api", "time-inspect", "multi-file-mutations",
    "preview-transaction", "format-transaction", "rich-input-opts", "csv-text-and-preview", "warnings-channel",
    "dynamic-timezone", "engine-stats",
  ],
};
export const OLD_INFO = { ok: true, bridgeVersion: 2, hledgerLib: "1.52.1", features: ["mutation-source-guard", "batch-delete"] };   // a build from before the statement fixes and the time readers

export function reset(info = MODERN_INFO) {
  log.calls.length = 0; log.info = info; log.loadResult = null;
  log.reportData = () => ({ ok: true, data: [] });
  files.clear();
}
const files = new Map();

export class HledgerSession {
  #loaded = null;
  #utcOffset = 330;
  static async init(options = {}) {
    log.calls.push(["init", options]);
    if (typeof options?.onProgress === "function") {
      options.onProgress({ loaded: 1048576, total: 2097152, url: "http://localhost:5001/wasm/hledger-wasm-final.wasm.gz" });
    }
    return new HledgerSession();
  }
  get fs() {
    return {
      setFile: (n, c) => { files.set(n, c); log.calls.push(["fs.setFile", n]); },
      getFile: (n) => files.get(n) ?? null,
      deleteFile: (n) => { files.delete(n); log.calls.push(["fs.deleteFile", n]); },
      clear: () => files.clear(), list: () => [...files.keys()],
    };
  }
  get files() { return files; }
  get isLoaded() { return this.#loaded !== null; }
  get format() { return this.#loaded?.format ?? null; }
  get loadInfo() { return this.#loaded?.info ?? null; }

  async engineInfo() { return log.info; }

  async loadJournal(text, forecast = false) {
    log.calls.push(["loadJournal", text, forecast]);
    if (log.loadResult) return log.loadResult;
    this.#loaded = { format: "journal", text, info: { format: "journal" } };
    return { ok: true, handle: 1 };
  }
  async loadFile(text, format, options = {}) {
    log.calls.push(["loadFile", text, format, options]);
    if (log.loadResult) return log.loadResult;
    const info = { format, ...(format === "timeclock" ? { asOf: "2026-11-27 15:45:12", utcOffsetMinutes: this.#utcOffset } : {}) };
    this.#loaded = { format, text, info };
    return { ok: true, handle: 2, format, ...info };
  }
  async parseCsv(csv, rules, options = {}) {
    log.calls.push(["parseCsv", csv, rules, options]);
    return { ok: true, handle: 3, format: "journal", txnCount: 2, warnings: [] };
  }
  async parseCsvPreview(csv, sep = "") {
    log.calls.push(["parseCsvPreview", csv, sep]);
    return { ok: true, data: { separator: sep || ",", headers: [], rows: [], rowCount: 0, columnCount: 0 } };
  }

  async #report(name, query, options = null) {
    log.calls.push(["report", name, query, this.#loaded?.format, this.#loaded?.text, ...(options ? [options] : [])]);
    return log.reportData(name, query, this.#loaded, options);
  }
  accounts(q = "", o = null) { return this.#report("accounts", q, o); }
  balance(q = "", o = null) { return this.#report("balance", q, o); }
  multiBalance(q = "", o = null) { return this.#report("multibalance", q, o); }
  check(q = "", o = null) { return this.#report("check", q, o); }
  checkStrict(q = "", o = null) { return this.#report("checkstrict", q, o); }
  register(q = "", o = null) { return this.#report("register", q, o); }
  aregister(q = "", o = null) { return this.#report("aregister", q, o); }
  print(q = "", o = null) { return this.#report("print", q, o); }
  printText(q = "", o = null) { return this.#report("printtext", q, o); }
  prices(q = "", o = null) { return this.#report("prices", q, o); }
  payees(q = "", o = null) { return this.#report("payees", q, o); }
  commodities(q = "", o = null) { return this.#report("commodities", q, o); }
  tags(q = "", o = null) { return this.#report("tags", q, o); }
  descriptions(q = "", o = null) { return this.#report("descriptions", q, o); }
  codes(q = "", o = null) { return this.#report("codes", q, o); }
  notes(q = "", o = null) { return this.#report("notes", q, o); }
  files() { return this.#report("files", ""); }
  accountTypes() { return this.#report("accounttypes", ""); }
  stats(q = "", o = null) { return this.#report("stats", q, o); }
  activity(q = "", o = null) { return this.#report("activity", q, o); }
  holdings(q = "", o = null) { return this.#report("holdings", q, o); }
  lots(q = "", o = null) { return this.#report("lots", q, o); }
  roi(q = "", o = null) { return this.#report("roi", q, o); }
  close(q = "", o = null) { return this.#report("close", q, o); }
  balancesheet(q = "", o = null) { return this.#report("balancesheet", q, o); }
  balancesheetequity(q = "", o = null) { return this.#report("balancesheetequity", q, o); }
  incomestatement(q = "", o = null) { return this.#report("incomestatement", q, o); }
  cashflow(q = "", o = null) { return this.#report("cashflow", q, o); }
  budget(q = "", o = null) { return this.#report("budget", q, o); }
  chart(reportName = "balance", q = "", o = {}) {
    log.calls.push(["chart", reportName, q, o]);
    return this.#report("chart", q, o);
  }

  async getJournalJSON() { log.calls.push(["getJournalJSON", this.#loaded?.format]); return { ok: true, data: [] }; }
  async getDirectives() { log.calls.push(["getDirectives"]); return { ok: true, data: {} }; }
  async inspectTimeclock(t, o = {}) { log.calls.push(["inspectTimeclock", t, o]); return { ok: true, data: { entries: [], sessions: [], diagnostics: [] } }; }
  async inspectTimedot(t) { log.calls.push(["inspectTimedot", t]); return { ok: true, data: { days: [], entries: [], diagnostics: [] } }; }
  async balanceTransaction(t, o) { log.calls.push(["balanceTransaction", t, ...(o !== undefined ? [o] : [])]); return { ok: true, rawText: "added" }; }
  async previewTransaction(t, o) { log.calls.push(["previewTransaction", t, ...(o !== undefined ? [o] : [])]); return { ok: true, data: t, transaction: {} }; }
  async formatTransaction(obj) { log.calls.push(["formatTransaction", obj]); return { ok: true, data: "" }; }
  async updateTransaction(i, t) { log.calls.push(["updateTransaction", i, t]); return { ok: true, rawText: "updated" }; }
  async updateTransactionInFile(i, t) { log.calls.push(["updateTransactionInFile", i, t]); return { ok: true, file: "inc.journal", rawText: "updated-inc" }; }
  async deleteTransaction(i) { log.calls.push(["deleteTransaction", i]); return { ok: true, rawText: "deleted" }; }
  async deleteTransactions(ids) { log.calls.push(["deleteTransactions", ids]); return { ok: true, rawText: "deleted-many", deleted: ids.length }; }
  async deleteTransactionsInFile(ids) { log.calls.push(["deleteTransactionsInFile", ids]); return { ok: true, file: "inc.journal", rawText: "deleted-inc", deleted: ids.length }; }
  async setTimeZone(tz) {
    log.calls.push(["setTimeZone", tz]);
    this.#utcOffset = tz === "UTC" ? 0 : 330;
    return { ok: true, clock: { asOf: "2026-11-27 10:15:12", utcOffsetMinutes: this.#utcOffset } };
  }
  async memoryStats() { log.calls.push(["memoryStats"]); return { ok: true, wasmMemoryBytes: 1024, activeHandles: 1, isLoaded: true, format: this.#loaded?.format ?? null }; }
  async dispose() {}
}
