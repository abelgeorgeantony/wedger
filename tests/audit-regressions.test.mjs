import test from "node:test";
import assert from "node:assert/strict";

import { buildModel, buildTree, formatAmounts, modelToCsv } from "../assets/js/shell/report-model.js";
import {
  fmtDateLong, monthLabel, parseAmountText, isNegativeText, amountFromHledger, needsRawEditing,
} from "../assets/js/shell/format.js";
import { compileQuery, stepRange } from "../assets/js/shell/find.js";
import { daysFromIso, isoFromDays } from "../assets/js/shell/time-format.js";
import { parseTimeclock, clockOut } from "../assets/js/shell/timeclock.js";
import { parseTimedot, deleteDay, editPosting } from "../assets/js/shell/timedot.js";
import { dotView } from "../assets/js/shell/time-register.js";
import { highlightSpans } from "../assets/js/shell/time-highlight.js";
import { planTimeImport } from "../assets/js/shell/time-import.js";
import { COMMANDS } from "../assets/js/shell/keyboard-shortcuts.js";

const amt = (mantissa, places = 2, commodity = "$", side = "L", spaced = false) => ({
  acommodity: commodity,
  aquantity: { decimalMantissa: mantissa, decimalPlaces: places, floatingPoint: mantissa / 10 ** places },
  astyle: { ascommodityside: side, ascommodityspaced: spaced, asprecision: places, asdecimalmark: "." },
});

/* ----------------------------------------------------------- report-model */
test("buildTree sums direct parent postings with children and keeps exact math past depth 2", () => {
  const tree = buildTree([
    { name: "assets", amounts: [amountFromHledger(amt(10000, 2))] },
    { name: "assets:bank", amounts: [amountFromHledger(amt(50000, 2))] },
    { name: "assets:bank:a", amounts: [amountFromHledger(amt(10, 2))] },
    { name: "assets:bank:b", amounts: [amountFromHledger(amt(20, 2))] },
  ]);
  assert.equal(tree[0].amounts[0].value, 600.3);
  assert.equal(tree[0].children[0].amounts[0].value, 500.3);
  assert.doesNotThrow(() => JSON.stringify(tree), "tree model must remain JSON-serializable");
});

test("budgetModel unpacks [actual, goal] cells, inclusive month headers, and footer", () => {
  const budgetJson = {
    ok: true,
    data: {
      prDates: [[{ contents: "2026-01-01" }, { contents: "2026-02-01" }]],
      prRows: [{
        prrName: "expenses:food",
        prrAmounts: [[[amt(5000, 2)], [amt(8000, 2)]]],
        prrTotal: [[amt(5000, 2)], [amt(8000, 2)]],
      }],
      prTotals: {
        prrName: [],
        prrAmounts: [[[amt(5000, 2)], [amt(8000, 2)]]],
        prrTotal: [[amt(5000, 2)], [amt(8000, 2)]],
      },
    },
  };
  const m = buildModel("budget", budgetJson, { grouping: "western" });
  assert.equal(m.kind, "table");
  assert.deepEqual(m.columns, ["Account", "Jan 2026", "Total"]);
  assert.equal(m.rows[0][1], "$50.00 / $80.00 (63%)");
  assert.deepEqual(m.footer, ["Total", "$50.00 / $80.00 (63%)", "$50.00 / $80.00 (63%)"]);
  const csv = modelToCsv(m, "western");
  assert.match(csv, /Total,\$50\.00 \/ \$80\.00 \(63%\)/);
});

test("check, prices, print, register grouping, and statement CSV grand total", () => {
  const chk = buildModel("check", { ok: true, data: [{ name: "balanceassertions", valid: true }] });
  assert.deepEqual(chk.columns, ["Check", "Status", "Details"]);
  assert.deepEqual(chk.rows, [["balanceassertions", "Pass", ""]]);

  const prices = buildModel("prices", {
    ok: true,
    data: [{ pdsourcepos: { sourceLine: 3 }, pddate: "2026-01-01", pdcommodity: "INFY", pdamount: amt(150000, 2, "₹") }],
  }, { grouping: "indian" });
  assert.deepEqual(prices.columns, ["Date", "Commodity", "Price"]);
  assert.equal(prices.rows[0][2], "₹1,500.00");

  const pr = buildModel("print", {
    ok: true,
    data: [{ tdate: "2026-01-01", tstatus: "Cleared", tdescription: "Coffee", tpostings: [{ paccount: "expenses:food", pamount: [amt(500, 2)] }] }],
  });
  assert.equal(pr.kind, "text");
  assert.match(pr.text, /2026-01-01 \* Coffee/);
  assert.doesNotMatch(pr.text, /tpostings/);

  const stmt = buildModel("balancesheet", {
    ok: true,
    data: {
      cbrSubreports: [["Assets", { prRows: [{ prrName: "assets:bank", prrTotal: [amt(100000, 2)] }], prTotals: { prrTotal: [amt(100000, 2)] } }]],
      cbrTotals: { prrTotal: [amt(100000, 2)] },
    },
  });
  const csv = modelToCsv(stmt, "western");
  assert.match(csv, /Net assets,"\$1,000\.00"/);
});

/* ---------------------------------------------------------------- format */
test("format.js guards invalid dates, balance assertions, quoted hyphenated commodities, and raw-only metadata", () => {
  assert.equal(fmtDateLong("2026-02-31"), "2026-02-31");
  assert.equal(monthLabel("2026-13"), "2026-13");
  assert.equal(amountFromHledger([amt(100)]), null);
  assert.equal(parseAmountText("$100.00 = $500.00")?.value, 100);
  assert.equal(parseAmountText("10 INFY @ ₹1500")?.value, 10);
  assert.equal(parseAmountText("1 000.50 EUR")?.value, 1000.5);
  assert.equal(isNegativeText('"US-DOLLAR" 100'), false);
  assert.equal(isNegativeText('-"US-DOLLAR" 100'), true);
  assert.equal(needsRawEditing("2026-01-01=2026-01-05 Paid\n    expenses:food  $5\n    assets:cash"), true);
  assert.equal(needsRawEditing("2026-01-01 Paid\n    # note\n    expenses:food  $5\n    assets:cash"), true);
  assert.equal(needsRawEditing("\n2026-01-01 * Cleared\n    expenses:food  $5\n    assets:cash"), false);
  assert.equal(needsRawEditing("\n2026-01-01 * (CHK42) Cleared\n    expenses:food  $5\n    assets:cash"), true);
  assert.equal(needsRawEditing("2026-01-01 Paid\n    expenses:food  $5 ; posting note\n    assets:cash"), true);
});

/* ------------------------------------------------------------------ find */
test("stepRange advances past zero-length regex matches without looping", () => {
  const q = compileQuery("a*", { regexp: true });
  const ranges = q.ranges("bbb");
  const r1 = stepRange(ranges, { from: 0, to: 0 }, 1);
  assert.deepEqual(r1, { from: 1, to: 1 });
  const r2 = stepRange(ranges, r1, 1);
  assert.deepEqual(r2, { from: 2, to: 2 });
});

/* --------------------------------------------------------- time tracking */
test("daysFromIso handles years 0001..0099 without 1900 shift", () => {
  assert.equal(isoFromDays(daysFromIso("0050-01-01")), "0050-01-01");
  assert.equal(isoFromDays(daysFromIso("0001-03-15")), "0001-03-15");
});

test("timeclock merges clock-out tags, allows semicolons in comments, and flags clock-out-description on session", () => {
  const m = parseTimeclock("i 2026-11-23 09:00:00 work:a  ; in_tag:1\no 2026-11-23 10:00:00 work:a  ; out_tag:2\n");
  assert.deepEqual(m.sessions[0].tags.map((t) => t.name), ["in_tag", "out_tag"]);

  const bad = parseTimeclock("i 2026-11-23 09:00 a\no 2026-11-23 10:00 a  extra\n");
  assert.ok(bad.sessions[0].problems.includes("clock-out-description"));

  const open = "i 2026-11-23 09:00:00 work:a\n";
  const res = clockOut(open, "s1", { date: "2026-11-23", time: "10:00:00", comment: "part 1; part 2" });
  assert.equal(res.ok, true, res.error);
  assert.match(res.text, /; part 1; part 2/);
});

test("timedot deleteDay keeps standalone comments, editPosting edits/clears continuation comments, dotView guards sort", () => {
  const src = "2026-11-23\nwork:a  ....\n# important note\nwork:b  ..\n\n2026-11-24\nwork:c  .\n";
  const del = deleteDay(src, "d1");
  assert.equal(del.ok, true, del.error);
  assert.match(del.text, /# important note/);
  assert.ok(!del.text.includes("work:a") && !del.text.includes("work:b"));

  const cont = "2026-11-23\nwork:dev  ....\n  ; initial note\n";
  const upd = editPosting(cont, "p2", { comment: "updated note" });
  assert.equal(upd.ok, true, upd.error);
  assert.equal(upd.text, "2026-11-23\nwork:dev  ....\n  ; updated note\n");

  const clr = editPosting(cont, "p2", { comment: "" });
  assert.equal(clr.ok, true, clr.error);
  assert.equal(clr.text, "2026-11-23\nwork:dev  ....\n");

  const view = dotView(parseTimedot(src), { sort: "not-a-sort" });
  assert.equal(view.grouped, true);
  assert.equal(view.days[0].date, "2026-11-24");
});

test("time-highlight highlights tz on b/h/O lines", () => {
  const spans = highlightSpans("timeclock", "b 2026-11-23 09:00:00+0530");
  assert.ok(spans.some((s) => s.cls === "tz" && s.from === 21 && s.to === 26), JSON.stringify(spans));
});

test("time-import append stats and error attribution", () => {
  const td = planTimeImport({ kind: "timedot", mode: "append", existing: "2026-11-23\nwork:a  ..\n", fragment: "work:b  ....\n" });
  assert.equal(td.stats.days, 1);
  assert.equal(td.stats.firstDate, "2026-11-23");

  const tc = planTimeImport({ kind: "timeclock", mode: "append", existing: "i 2026-11-23 09:00:00 work:a\n", fragment: "o 2026-11-23 11:00:00 work:a\n" });
  assert.equal(tc.stats.completed, 1);
  assert.equal(tc.stats.completedSeconds, 7200);

  const errPlan = planTimeImport({
    kind: "timeclock",
    mode: "append",
    existing: "o 2026-11-22 10:00:00 work:old\ni 2026-11-23 09:00:00 work:a\no 2026-11-23 10:00:00 work:a\n",
    fragment: "o 2026-11-24 11:00:00 work:new\n",
  });
  assert.equal(errPlan.issues.length, 1);
  assert.equal(errPlan.issues[0].line, 4);
});

/* ---------------------------------------------------- keyboard shortcuts */
test("navigation and search shortcuts work inside CodeMirror editable views", () => {
  const byId = new Map(COMMANDS.map((c) => [c.id, c]));
  for (const id of ["focusSearch", "newFile", "nextTab", "prevTab", "closeTab", "openSettings", "save", "toggleView"]) {
    assert.equal(byId.get(id)?.inEditable, true, `${id} must allow firing in editable views`);
  }
});

/* ---------------------------------------------------------- hledger 2.0 */
test("hledger 2.0: HardRounding display precision keeps exact sums without printing 10-digit fractions", () => {
  const thirdHour = {
    acommodity: "",
    aquantity: { decimalMantissa: 3333333333, decimalPlaces: 10, floatingPoint: 0.3333333333 },
    astyle: { ascommodityside: "L", ascommodityspaced: false, asprecision: 2, asrounding: "HardRounding" },
  };
  const bal = {
    ok: true,
    data: [
      [
        ["work:a", "work:a", 0, [thirdHour]],
        ["work:b", "work:b", 0, [thirdHour]],
        ["work:c", "work:c", 0, [thirdHour]],
      ],
      [{ ...thirdHour, aquantity: { decimalMantissa: 10000000000, decimalPlaces: 10, floatingPoint: 1 } }],
    ],
  };
  const model = buildModel("balance", bal, { format: "timedot" });
  const parent = model.sections[0].nodes[0];
  assert.equal(formatAmounts(parent.children[0].amounts), "0.33h");
  assert.equal(formatAmounts(parent.amounts), "1.00h", "exact sum of three 20m entries displays as 1.00h, not 0.99h or 1.0000000000h");
});

test("hledger 2.0: parseAmountText strips native and Ledger-style lot annotations", () => {
  const nativeLot = parseAmountText('10 INFY {2026-01-02, "lot1", ₹1500} @ ₹1500');
  assert.equal(nativeLot?.value, 10);
  assert.equal(nativeLot?.commodity, "INFY");

  const ledgerLot = parseAmountText("-5 AAPL {$100} [2026-01-10] (tax-lot) @ $150");
  assert.equal(ledgerLot?.value, -5);
  assert.equal(ledgerLot?.commodity, "AAPL");
});
