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
  ok: true, bridgeVersion: 3, hledgerLib: "1.52.1", formats: ["journal", "timeclock", "timedot"],
  clock: { utcOffsetMinutes: 330 },
  features: ["statements-cli-semantics", "account-types", "batch-delete", "mutation-source-guard", "transaction-source-info",
    "parse-file", "timeclock-reader", "timedot-reader", "format-aware-handles", "engine-clock"],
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
  static async init() { return new HledgerSession(); }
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
    const info = { format, ...(format === "timeclock" ? { asOf: "2026-11-27 15:45:12", utcOffsetMinutes: 330 } : {}) };
    this.#loaded = { format, text, info };
    return { ok: true, handle: 2, format, ...info };
  }
  async parseCsv() { return { ok: true, handle: 3 }; }

  async #report(name, query) {
    log.calls.push(["report", name, query, this.#loaded?.format, this.#loaded?.text]);
    return log.reportData(name, query, this.#loaded);
  }
  accounts(q = "") { return this.#report("accounts", q); }
  balance(q = "") { return this.#report("balance", q); }
  check(q = "") { return this.#report("check", q); }
  checkStrict(q = "") { return this.#report("checkstrict", q); }
  register(q = "") { return this.#report("register", q); }
  print(q = "") { return this.#report("print", q); }
  printText(q = "") { return this.#report("printtext", q); }
  prices(q = "") { return this.#report("prices", q); }
  payees(q = "") { return this.#report("payees", q); }
  commodities(q = "") { return this.#report("commodities", q); }
  tags(q = "") { return this.#report("tags", q); }
  balancesheet(q = "") { return this.#report("balancesheet", q); }
  incomestatement(q = "") { return this.#report("incomestatement", q); }
  cashflow(q = "") { return this.#report("cashflow", q); }
  budget(q = "") { return this.#report("budget", q); }
  accountTypes() { return this.#report("accounttypes", ""); }

  async getJournalJSON() { log.calls.push(["getJournalJSON", this.#loaded?.format]); return { ok: true, data: [] }; }
  async balanceTransaction(t) { log.calls.push(["balanceTransaction", t]); return { ok: true, rawText: "added" }; }
  async updateTransaction(i, t) { log.calls.push(["updateTransaction", i, t]); return { ok: true, rawText: "updated" }; }
  async deleteTransaction(i) { log.calls.push(["deleteTransaction", i]); return { ok: true, rawText: "deleted" }; }
  async deleteTransactions(ids) { log.calls.push(["deleteTransactions", ids]); return { ok: true, rawText: "deleted-many", deleted: ids.length }; }
  async dispose() {}
}
