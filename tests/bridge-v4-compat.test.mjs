// Tests verifying Wedger's compatibility with hledger-lib-wasm Bridge v4:
// native onProgress init (no global fetch monkey-patch), ReportOptions forwarding,
// v4 report models (multi-period balance & statements, balancesheetequity, aregister,
// stats, activity, holdings/lots, roi, close, files, accounttypes, tags with values, chart SVG),
// warnings surfacing, sourceSpan line location (CRLF & duplicate txns), CSV options & txnCount,
// and v4 helper methods on engine.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./helpers/fake-hledger-hooks.mjs", import.meta.url);
globalThis.window = globalThis;
globalThis.location = { protocol: "file:", hostname: "localhost" };

const { log, reset, MODERN_INFO, OLD_INFO } = await import("./helpers/fake-hledger.mjs");
const { buildModel, modelToCsv } = await import("../assets/js/shell/report-model.js");
const { locateJournalLines, readJournal } = await import("../assets/js/shell/activity-model.js");
const { amountFromHledger } = await import("../assets/js/shell/format.js");

let seq = 0;
async function freshEngine(info = MODERN_INFO) {
  reset(info);
  const mod = await import(`../assets/js/shell/engine.js?v4=${++seq}`);
  const progressEvents = [];
  mod.engine.on("progress", (p) => progressEvents.push(p));
  await mod.engine.init();
  return { ...mod, progressEvents };
}

const amt = (mantissa, places = 2, commodity = "$", side = "L", spaced = false) => ({
  acommodity: commodity,
  aquantity: { decimalMantissa: mantissa, decimalPlaces: places, floatingPoint: mantissa / 10 ** places },
  astyle: { ascommodityside: side, ascommodityspaced: spaced, asprecision: places, asdecimalmark: "." },
});

const JOURNAL = "2026-01-01 Coffee\n    expenses:food  $5\n    assets:cash\n";

test("engine.init uses native HledgerSession.init({ onProgress }) without monkey-patching window.fetch", async () => {
  const sentinelFetch = () => {};
  window.fetch = sentinelFetch;
  const { engine, progressEvents } = await freshEngine();
  assert.equal(window.fetch, sentinelFetch, "window.fetch is untouched");
  assert.equal(engine.capabilities.bridgeVersion, 4);
  assert.ok(progressEvents.some((m) => /Downloading hledger-wasm-final\.wasm\.gz/.test(m)));
});

test("engine.report forwards v4 ReportOptions and supports all v4 report types + gating", async () => {
  const { engine } = await freshEngine();
  log.calls.length = 0;

  await engine.report("balance", JOURNAL, { query: "acct:expenses", options: { interval: "monthly", depth: 2 } });
  const balCall = log.calls.find((c) => c[0] === "report" && c[1] === "balance");
  assert.deepEqual(balCall[5], { interval: "monthly", depth: 2 });

  for (const type of [
    "multibalance", "balancesheetequity", "aregister", "stats", "activity",
    "holdings", "lots", "roi", "close", "descriptions", "codes", "notes", "files", "accounttypes",
  ]) {
    const res = await engine.report(type, JOURNAL);
    assert.equal(res.ok, true, `${type} failed: ${res.error}`);
  }

  const ch = await engine.report("chart", JOURNAL, { query: "acct:expenses", options: { chartReport: "balance", svg: { width: 640 } } });
  assert.equal(ch.ok, true, ch.error);
  const chCall = log.calls.find((c) => c[0] === "chart");
  assert.equal(chCall[1], "balance", "chartReport is forwarded as the first argument");
  assert.equal(chCall[2], "acct:expenses");
  assert.deepEqual(chCall[3], { svg: { width: 640 } }, "chartReport is stripped from options before calling s.chart()");

  // balancesheetequity is also gated on statements-cli-semantics for old builds
  const old = await freshEngine(OLD_INFO);
  const gated = await old.engine.report("balancesheetequity", JOURNAL);
  assert.equal(gated.ok, false);
  assert.equal(gated.outdated, true);
});

test("engine exposes v4 helpers: convertCsv options/txnCount, multi-file mutations, preview, format, directives, time inspect, tz", async () => {
  const { engine } = await freshEngine();
  log.calls.length = 0;
  log.reportData = (name) => (name === "printtext" ? { ok: true, data: JOURNAL, warnings: [] } : { ok: true, data: [] });

  const csvRes = await engine.convertCsv("Date\tDesc\tAmt\n", "skip 1\n", { format: "tsv" });
  assert.equal(csvRes.ok, true, csvRes.error);
  assert.equal(csvRes.count, 2, "uses txnCount from parseCsv without extra getJournalJSON");
  assert.equal(log.calls.filter((c) => c[0] === "getJournalJSON").length, 0);
  assert.deepEqual(log.calls.find((c) => c[0] === "parseCsv")[3], { format: "tsv" });

  assert.equal((await engine.previewTransaction(JOURNAL, JOURNAL)).ok, true);
  assert.equal((await engine.formatTransaction({ date: "2026-01-01", postings: [] })).ok, true);
  assert.equal((await engine.directives(JOURNAL)).ok, true);
  assert.equal((await engine.inspectTimeclock("i 2026-01-01 09:00:00 work\n")).ok, true);
  assert.equal((await engine.inspectTimedot("2026-01-01\nwork  ..\n")).ok, true);
  assert.equal((await engine.parseCsvPreview("a,b\n1,2\n")).ok, true);
  assert.equal((await engine.updateTransactionInFile(JOURNAL, 0, JOURNAL)).file, "inc.journal");
  assert.equal((await engine.deleteTransactionsInFile(JOURNAL, [0])).file, "inc.journal");
  assert.equal((await engine.memoryStats()).ok, true);

  const tz = await engine.setTimeZone("UTC");
  assert.equal(tz.ok, true);
  assert.deepEqual(engine.capabilities.clock, { utcOffsetMinutes: 0 });
});

test("report-model renders multi-period balance, multi-period statements, and all v4 report shapes + warnings", () => {
  // Multi-period balance / multibalance
  const mb = buildModel("balance", {
    ok: true,
    warnings: ["Sample warning"],
    data: {
      prDates: [[{ contents: "2026-01-01" }, { contents: "2026-02-01" }], [{ contents: "2026-02-01" }, { contents: "2026-03-01" }]],
      prRows: [{ prrName: "expenses:food", prrAmounts: [[amt(500)], [amt(700)]], prrTotal: [amt(1200)] }],
      prTotals: { prrName: [], prrAmounts: [[amt(500)], [amt(700)]], prrTotal: [amt(1200)] },
    },
  });
  assert.equal(mb.kind, "table");
  assert.deepEqual(mb.columns, ["Account", "Jan 2026", "Feb 2026", "Total"]);
  assert.deepEqual(mb.rows[0], ["expenses:food", "$5.00", "$7.00", "$12.00"]);
  assert.deepEqual(mb.notes, ["Sample warning"]);

  // Multi-period statement (incomestatement with interval)
  const isMulti = buildModel("incomestatement", {
    ok: true,
    data: {
      cbrDates: [[{ contents: "2026-01-01" }, { contents: "2026-02-01" }], [{ contents: "2026-02-01" }, { contents: "2026-03-01" }]],
      cbrSubreports: [["Expenses", {
        prRows: [{ prrName: "expenses:food", prrAmounts: [[amt(500)], [amt(700)]], prrTotal: [amt(1200)] }],
        prTotals: { prrAmounts: [[amt(500)], [amt(700)]], prrTotal: [amt(1200)] },
      }]],
      cbrTotals: { prrAmounts: [[amt(-500)], [amt(-700)]], prrTotal: [amt(-1200)] },
    },
  });
  assert.equal(isMulti.kind, "table");
  assert.deepEqual(isMulti.columns, ["Account", "Jan 2026", "Feb 2026", "Total"]);
  assert.equal(isMulti.footer[0], "Net");

  // balancesheetequity single period renders as tree
  const bse = buildModel("balancesheetequity", {
    ok: true,
    data: {
      cbrDates: [[{ contents: "2026-01-01" }, { contents: "2026-02-01" }]],
      cbrSubreports: [
        ["Assets", { prRows: [{ prrName: "assets:bank", prrTotal: [amt(10000)] }], prTotals: { prrTotal: [amt(10000)] } }],
        ["Equity", { prRows: [{ prrName: "equity:open", prrTotal: [amt(-10000)] }], prTotals: { prrTotal: [amt(-10000)] } }],
      ],
      cbrTotals: { prrTotal: [] },
    },
  });
  assert.equal(bse.kind, "tree");
  assert.equal(bse.sections.length, 2);

  // aregister, stats, activity, holdings, roi, close, files, accounttypes, tags-values, chart
  const areg = buildModel("aregister", {
    ok: true,
    data: { account: "assets:cash", items: [{ date: "2026-01-01", description: "Coffee", otherAccounts: ["expenses:food"], change: [amt(-500)], balance: [amt(4500)] }] },
  });
  assert.equal(areg.kind, "table");
  assert.equal(areg.rows[0][3], "-$5.00");

  const st = buildModel("stats", { ok: true, data: { mainFile: "input", fileCount: 1, transactionCount: 4, postingCount: 8, accountCount: 3, accountMaxDepth: 2, commodities: ["$"] } });
  assert.equal(st.kind, "table");
  assert.ok(st.rows.some(([k, v]) => k === "Transactions" && v === "4"));

  const act = buildModel("activity", { ok: true, data: { mode: "transactions", periods: [{ period: "2026-01", count: 3 }, { period: "2026-02", count: 2 }] } });
  assert.equal(act.kind, "table");
  assert.deepEqual(act.footer, ["Total", "5"]);

  const hold = buildModel("holdings", {
    ok: true,
    data: {
      rows: [{ account: "assets:brokerage", commodity: "AAPL", units: amt(5, 0, "AAPL", "R", true), costBasis: [amt(60000)], marketValue: [amt(80000)], unrealisedGain: [amt(20000)], realisedGain: [amt(25000)], unrealisedGainPct: 33.33 }],
      totals: { costBasis: [amt(60000)], marketValue: [amt(80000)], unrealisedGain: [amt(20000)], realisedGain: [amt(25000)] },
    },
  });
  assert.equal(hold.kind, "table");
  assert.equal(hold.rows[0][6], "$250.00");
  assert.equal(hold.footer[6], "$250.00");

  const roi = buildModel("roi", {
    ok: true,
    data: {
      begin: "2026-01-01", end: "2026-02-28", valueBefore: [], cashflow: [amt(-100000)], valueAfter: [amt(120000)], pnl: [amt(20000)], irrPct: 150.5, twrTotalPct: 20, twrAnnualPct: 150.5,
      periods: [
        { begin: "2026-01-01", end: "2026-01-31", valueBefore: [], cashflow: [amt(-100000)], valueAfter: [amt(110000)], pnl: [amt(10000)], irrPct: 100, twrTotalPct: 10, twrAnnualPct: 100 },
        { begin: "2026-02-01", end: "2026-02-28", valueBefore: [amt(110000)], cashflow: [], valueAfter: [amt(120000)], pnl: [amt(10000)], irrPct: 120, twrTotalPct: 9.09, twrAnnualPct: 120 },
      ],
    },
  });
  assert.equal(roi.kind, "table");
  assert.equal(roi.rows.length, 2);
  assert.equal(roi.footer[0], "Total");

  const cl = buildModel("close", { ok: true, data: { text: "2026-12-31 closing balances\n    assets:bank  -$100\n" } });
  assert.equal(cl.kind, "text");

  const fl = buildModel("files", { ok: true, data: { files: [{ path: "input", depth: 0, lines: 12 }] } });
  assert.equal(fl.kind, "table");
  assert.deepEqual(fl.rows[0], ["input", "0", "12"]);

  const at = buildModel("accounttypes", { ok: true, data: [{ account: "assets:bank", type: "Asset" }, { account: "misc", type: null }] });
  assert.deepEqual(at.rows, [["assets:bank", "Asset"], ["misc", "Unclassified"]]);

  const tg = buildModel("tags", { ok: true, data: { project: ["alpha", "beta"] } });
  assert.deepEqual(tg.rows, [["project", "alpha, beta"]]);

  const chart = buildModel("chart", { ok: true, data: { svg: "<svg></svg>", csv: "a,b\n1,2\n" } });
  assert.equal(chart.kind, "svg");
  assert.equal(modelToCsv(chart), "a,b\n1,2\n");
});

test("activity-model uses Bridge v4 sourceSpan for exact lines on duplicate and CRLF transactions, and skips generated txns", () => {
  const crlfDup = "2026-01-01 Coffee\r\n    expenses:food  $5\r\n    assets:cash\r\n\r\n2026-01-01 Coffee\r\n    expenses:food  $5\r\n    assets:cash\r\n";
  const txns = [
    { id: 0, date: "2026-01-01", description: "Coffee", postings: [{ account: "expenses:food", amount: "$5" }], rawText: "2026-01-01 Coffee\n    expenses:food  $5\n    assets:cash", source: "input", sourceSpan: { startLine: 1, endLine: 3 }, isGenerated: false },
    { id: 1, date: "2026-01-01", description: "Coffee", postings: [{ account: "expenses:food", amount: "$5" }], rawText: "2026-01-01 Coffee\n    expenses:food  $5\n    assets:cash", source: "input", sourceSpan: { startLine: 5, endLine: 7 }, isGenerated: false },
    { id: 2, date: "2026-02-01", description: "Forecast", postings: [], rawText: "", source: "input", sourceSpan: null, isGenerated: true },
  ];
  const locMap = locateJournalLines(crlfDup, txns.slice(0, 2));
  assert.deepEqual(locMap.get(txns[0]), { line: 1, endLine: 3 });
  assert.deepEqual(locMap.get(txns[1]), { line: 5, endLine: 7 });

  const { records } = readJournal("a.journal", crlfDup, txns);
  assert.equal(records.length, 2, "generated forecast transaction is skipped");
  assert.equal(records[0].locator.line, 1);
  assert.equal(records[1].locator.line, 5);
});

test("amountFromHledger guards extreme decimalPlaces without returning NaN or 0", () => {
  const huge = amountFromHledger({
    acommodity: "h",
    aquantity: { decimalMantissa: 1e305, decimalPlaces: 310, floatingPoint: 0.3333333333 },
    astyle: { ascommodityside: "R", ascommodityspaced: false, asprecision: 2, asrounding: "HardRounding" },
  });
  assert.ok(Math.abs(huge.value - 0.3333333333) < 1e-9);
});
