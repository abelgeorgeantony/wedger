// Regression tests covering fixes for the audit findings (Reports 01–06).
// Pure Node tests (plus optional jsdom for SVG sanitization), fast and deterministic.
import test from "node:test";
import assert from "node:assert/strict";

import { StorageManager } from "../assets/js/storage.js";
import { GitHubSyncScheduler } from "../assets/js/shell/github-sync-engine.js";
import { debounce } from "../assets/js/shell/core.js";
import {
  isNegativeText,
  parseAmountText,
  parseTxnText,
  needsRawEditing,
  hasCostClause,
  buildTransactionText,
} from "../assets/js/shell/format.js";
import { compileQuery } from "../assets/js/shell/find.js";
import { journalHighlightSpans } from "../assets/js/shell/journal-highlight.js";
import { parseTimeclock, splitAtMidnight, editSession } from "../assets/js/shell/timeclock.js";
import { parseTimedot, dotsFor, addDay, editPosting, analyzeTimedotLine } from "../assets/js/shell/timedot.js";
import { planTimeImport } from "../assets/js/shell/time-import.js";
import { peekCsv, suggestRules } from "../assets/special/import-file.js";
import { resolveTemplate } from "../assets/js/shell/templates.js";
import { buildModel, modelToSearchText } from "../assets/js/shell/report-model.js";
import { sanitizeSvg } from "../assets/js/shell/report-view.js";
import * as A from "../assets/js/shell/activity-model.js";
import { parseTopic, parseHelpHref } from "../assets/js/help/markdown.js";
import { HelpIndex, hitRanges, matcher, snippet } from "../assets/js/help/search.js";
import { makeZip } from "../assets/special/settings.js";

function makeMemoryStorage() {
  const map = new Map();
  return {
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(String(k), String(v)); },
    removeItem: (k) => { map.delete(String(k)); },
    clear: () => { map.clear(); },
  };
}

/* ---------------------------------------------------------------- StorageManager */
test("StorageManager isolates workspaces whose names share a prefix and migrates legacy keys", () => {
  const prevLS = globalThis.localStorage;
  globalThis.localStorage = makeMemoryStorage();
  try {
    // Seed a legacy v1 key and verify it is readable & migrates cleanly on write
    const legacyKey = "hledger_vfs_guest_legacy.journal";
    globalThis.localStorage.setItem(legacyKey, JSON.stringify({ content: "old", modifiedTime: "2026-01-01T00:00:00Z" }));

    StorageManager.setUser("guest");
    assert.equal(StorageManager.getLocalFile("legacy.journal"), "old");
    StorageManager.saveLocalFile("legacy.journal", "updated");
    assert.equal(globalThis.localStorage.getItem(legacyKey), null, "legacy key removed after migration");
    assert.equal(StorageManager.getLocalFile("legacy.journal"), "updated");

    // Prefix collision regression: github_a/b@main vs github_a/b@main_sub
    StorageManager.setUser("github_a/b@main");
    StorageManager.saveLocalFile("sub_file.journal", "main-content");
    StorageManager.setUser("github_a/b@main_sub");
    StorageManager.saveLocalFile("file.journal", "sub-content");

    StorageManager.setUser("github_a/b@main");
    assert.deepEqual(StorageManager.listLocalFiles(), ["sub_file.journal"]);
    StorageManager.setUser("github_a/b@main_sub");
    assert.deepEqual(StorageManager.listLocalFiles(), ["file.journal"]);

    // clearUserFiles must NOT wipe the other workspace
    StorageManager.clearUserFiles("github_a/b@main");
    assert.deepEqual(StorageManager.listLocalFiles(), ["file.journal"]);
  } finally {
    StorageManager.setUser("guest");
    globalThis.localStorage = prevLS;
  }
});

/* ---------------------------------------------------------------- GitHubSyncScheduler */
test("GitHubSyncScheduler keeps fatal auth pause even when pendingCount drops to 0", () => {
  const sched = new GitHubSyncScheduler({
    setTimer: () => 1,
    clearTimer: () => {},
    onCommit: async () => ({ ok: false }),
  });
  sched.configure({ enabled: true, mode: "smart", intervalMin: 15 });
  sched.syncCounts({ pendingCount: 1 });
  sched.setFatalPause("Session expired");
  assert.equal(sched.state.fatalPaused, true);
  assert.equal(sched.state.waitingReason, "fatal-error");
  sched.syncCounts({ pendingCount: 0 });
  assert.equal(sched.state.fatalPaused, true, "fatal pause must survive pendingCount=0");
  sched.syncCounts({ pendingCount: 1 });
  assert.equal(sched.state.waitingReason, "fatal-error", "fatal pause still blocks commits when changes return");
  sched.reset();
});

/* ---------------------------------------------------------------- debounce.flushIfPending */
test("debounce.flushIfPending only invokes when a call is actually pending", () => {
  let calls = 0;
  const fn = debounce(() => { calls++; }, 500);
  fn.flushIfPending();
  assert.equal(calls, 0);
  fn();
  assert.equal(fn.pending(), true);
  fn.flushIfPending();
  assert.equal(calls, 1);
  assert.equal(fn.pending(), false);
  fn.flushIfPending();
  assert.equal(calls, 1);
});

/* ---------------------------------------------------------------- format.js & find.js */
test("isNegativeText runs in linear time without catastrophic backtracking", () => {
  const t0 = performance.now();
  assert.equal(isNegativeText(`${"-".repeat(50000)}x`), false);
  assert.equal(isNegativeText("-₹1,200.00"), true);
  assert.equal(isNegativeText("₹-1,200.00"), true);
  assert.equal(isNegativeText("$-10.00"), true);
  assert.equal(isNegativeText("household-2026.journal"), false);
  assert.equal(isNegativeText("₹1,200.00"), false);
  assert.ok(performance.now() - t0 < 200, "linear time even on pathological input");
});

test("parseAmountText handles quotes, assertions, glued costs, space thousands, and European decimals", () => {
  assert.deepEqual(parseAmountText('10 "FOO@BAR" @ $2'), { value: 10, commodity: "FOO@BAR", side: "R", spaced: true, places: 0 });
  assert.equal(parseAmountText("= $100"), null);
  assert.deepEqual(parseAmountText("100@$2"), { value: 100, commodity: "", side: "R", spaced: false, places: 0 });
  assert.deepEqual(parseAmountText("1 000€"), { value: 1000, commodity: "€", side: "R", spaced: false, places: 0 });
  assert.deepEqual(parseAmountText("0,0001 BTC"), { value: 0.0001, commodity: "BTC", side: "R", spaced: true, places: 4 });
  assert.equal(parseAmountText("--10"), null);
  assert.equal(hasCostClause("10 AAPL @ $150"), true);
  assert.equal(hasCostClause('10 "A@B"'), false);
});

test("parseTxnText rejects invalid calendar dates and multiple transactions; needsRawEditing detects complex txns", () => {
  assert.equal(parseTxnText("2026-02-30 Fake day\n    a  1\n    b"), null);
  assert.equal(parseTxnText("2026-01-01 One\n    a  1\n    b\n\n2026-01-02 Two\n    a  1\n    b"), null);
  const ok = parseTxnText("; leading comment\n2026-01-01 Coffee\n    expenses:food  $5\n    assets:cash");
  assert.equal(ok?.date, "2026-01-01");
  assert.equal(ok?.description, "Coffee");
  assert.equal(needsRawEditing("2026-01-01 Coffee\n    * expenses:food  $5\n    assets:cash"), true);
  assert.equal(needsRawEditing("* heading\n2026-01-01 Coffee\n    a  1\n    b"), true);
  assert.throws(() => buildTransactionText({ date: "2026-01-01", description: "* tricky", postings: [{ account: "a", amount: "1" }, { account: "b", amount: "" }] }), /Raw/);
});

test("compileQuery uses multiline flag so ^ and $ match per line", () => {
  const q = compileQuery("^expenses:food$", { regexp: true });
  assert.equal(q.ok, true);
  assert.equal(q.test("2026-01-01 Lunch\nexpenses:food\nassets:cash"), true);
});

test("journalHighlightSpans does not style indented cleared postings as comments", () => {
  const spans = journalHighlightSpans("    * expenses:food  $5.00");
  assert.equal(spans.some((s) => s.cls === "comment"), false);
  assert.equal(spans.some((s) => s.cls === "account"), true);
  const dirSpans = journalHighlightSpans("apply tag project:alpha");
  assert.equal(dirSpans[0]?.cls, "org");
});

/* ---------------------------------------------------------------- Timeclock & Timedot */
test("timeclock ignores legacy b/h/O lines, fixes exact midnight split, and guards editSession pairing", () => {
  const m = parseTimeclock("b 2026-01-01 09:00:00\nh 3600\nO 2026-01-01 10:00:00\ni 2026-01-01 09:00:00 work\no 2026-01-01 10:00:00\n");
  assert.equal(m.counts.error, 0);
  assert.equal(m.sessions.length, 1);

  const exactMidnight = parseTimeclock("i 2026-01-01 22:00:00 work\no 2026-01-02 00:00:00\n").sessions[0];
  const segs = splitAtMidnight(exactMidnight.start.wall, exactMidnight.end.wall);
  assert.equal(segs.length, 1);
  assert.equal(segs[0].continuesToNext, false);

  const strayText = "i 2026-01-01 09:00:00 work\no 2026-01-01 10:00:00 other\no 2026-01-01 11:00:00 work\n";
  const s = parseTimeclock(strayText).sessions[0];
  const badEdit = editSession(strayText, s.id, { account: "other" });
  assert.equal(badEdit.ok, false, "renaming session to match an earlier stray clock-out must be refused");
});

test("timedot caps dotsFor, preserves Org headings, edits comments past empty ';', and parses edge-case accounts", () => {
  assert.equal(dotsFor(150 * 3600), null);
  const org = "* Work\n2026-01-02\nwork:dev  ....\n";
  const inserted = addDay(org, { date: "2026-01-03" });
  assert.equal(inserted.ok, true, inserted.error);
  assert.ok(inserted.text.indexOf("* Work") < inserted.text.indexOf("2026-01-03"), "must not insert above Org heading");

  const withEmptyComment = "2026-01-02\nwork:dev  ....\n  ;\n  ; real note\n";
  const model = parseTimedot(withEmptyComment);
  const edited = editPosting(withEmptyComment, model.postings[0].id, {
    date: "2026-01-02", account: "work:dev", raw: "....", comment: "updated note",
  });
  assert.equal(edited.ok, true, edited.error);
  assert.ok(edited.text.includes("; updated note"));
  assert.ok(!edited.text.includes("; real note"));

  assert.equal(analyzeTimedotLine("comment\t1h", { seenDate: true }).kind, "posting");
  assert.equal(analyzeTimedotLine("account review  1h", { seenDate: true }).kind, "posting");
  assert.equal(analyzeTimedotLine("1.5  2h", { seenDate: true }).kind, "posting");
  assert.equal(analyzeTimedotLine("10.2  ....", { seenDate: true }).kind, "posting");
  assert.equal(analyzeTimedotLine("*   ; note", { seenDate: true }).kind, "comment");
});

test("time-import includes running session dates in date range and counts invalid existing clock-outs", () => {
  const plan = planTimeImport({
    kind: "timeclock",
    mode: "new",
    fragment: "i 2026-05-10 09:00:00 work\n",
  });
  assert.equal(plan.stats.running, 1);
  assert.equal(plan.stats.firstDate, "2026-05-10");
  assert.equal(plan.stats.lastDate, "2026-05-10");
});

/* ---------------------------------------------------------------- Import, Templates, Settings */
test("peekCsv handles mid-cell quotes and bare CR; suggestRules avoids duplicates and honors currency column", () => {
  const csv = 'Transaction Date,Value Date,Particulars,Remarks,Currency,Amount,Opening Balance,Closing Balance\r2026-01-05,2026-01-05,15" Monitor,Shop,USD,100,500,400';
  const peek = peekCsv(csv);
  assert.equal(peek.totalLines, 2);
  assert.equal(peek.rows[0][2], '15" Monitor');
  const rules = suggestRules(peek, "₹");
  const fieldsLine = rules.split("\n").find((l) => l.startsWith("fields "));
  const fields = fieldsLine.slice(7).split(",").map((s) => s.trim()).filter(Boolean);
  assert.equal(new Set(fields).size, fields.length, "no duplicate field names");
  assert.doesNotMatch(rules, /^currency /m, "omits default currency when currency column is mapped");
});

test("resolveTemplate uses defaultCommodity when set and keeps ₹ when empty", () => {
  const tpl = { content: "commodity ₹1000.00\n{{year}}-01-01 Open\n    a  ₹0.00\n" };
  assert.match(resolveTemplate(tpl, 2026, ""), /₹1000\.00/);
  assert.match(resolveTemplate(tpl, 2026, "$"), /\$1000\.00/);
  assert.match(resolveTemplate(tpl, 2026, "USD"), /USD 1000\.00/);
});

test("makeZip creates a valid PKZIP archive with UTF-8 flag", () => {
  const enc = new TextEncoder();
  const zip = makeZip([{ name: "budget-₹.journal", data: enc.encode("2026-01-01 Test\n") }]);
  const dv = new DataView(zip.buffer);
  assert.equal(dv.getUint32(0, true), 0x04034b50, "local file header signature");
  assert.equal(dv.getUint16(6, true), 0x0800, "UTF-8 filename flag");
  assert.ok(zip.length > 60);
});

/* ---------------------------------------------------------------- Reports & SVG Sanitization */
test("report-model handles string fallbacks, register description reset, rich print, and stats noSign", () => {
  for (const type of ["register", "budget", "files", "accounttypes"]) {
    const m = buildModel(type, { ok: true, data: "plain text output" });
    assert.equal(m.kind, "text", `${type} handles plain text`);
  }
  const reg = buildModel("register", {
    ok: true,
    data: [
      ["2026-01-01", null, "Coffee", { paccount: "expenses:food", pamount: [] }, []],
      ["2026-01-02", null, null, { paccount: "expenses:misc", pamount: [] }, []],
    ],
  });
  assert.equal(reg.rows[1][1], "", "new transaction without description does not inherit previous description");

  const pr = buildModel("print", {
    ok: true,
    data: [{
      tdate: "2026-01-01",
      tdescription: "Buy",
      tcomment: "line 1\nline 2",
      tpostings: [{
        paccount: "assets:inv",
        ptype: "BalancedVirtualPosting",
        pamount: [{
          acommodity: "AAPL",
          aquantity: { decimalMantissa: 2, decimalPlaces: 0, floatingPoint: 2 },
          astyle: { ascommodityside: "R", ascommodityspaced: true, asprecision: 0, asdecimalmark: "." },
          aprice: {
            tag: "UnitPrice",
            contents: { acommodity: "$", aquantity: { decimalMantissa: 15000, decimalPlaces: 2, floatingPoint: 150 }, astyle: { ascommodityside: "L", ascommodityspaced: false, asprecision: 2, asdecimalmark: "." } },
          },
        }],
        pbalanceassertion: {
          baamount: { acommodity: "AAPL", aquantity: { decimalMantissa: 2, decimalPlaces: 0, floatingPoint: 2 }, astyle: { ascommodityside: "R", ascommodityspaced: true, asprecision: 0, asdecimalmark: "." } },
          batotal: false,
          bainclusive: false,
        },
        pcomment: "p1\np2",
      }],
    }],
  });
  assert.match(pr.text, /\[assets:inv\]/);
  assert.match(pr.text, /@ \$150\.00/);
  assert.match(pr.text, /= 2 AAPL/);
  assert.match(pr.text, /; line 1\n    ; line 2/);
  assert.match(pr.text, /; p1\n    ; p2/);

  const st = buildModel("stats", { ok: true, data: { mainFile: "household-2026.journal" } });
  assert.equal(st.noSign, true);
  assert.match(modelToSearchText(st), /household-2026\.journal/);
});

test("sanitizeSvg strips active content, event handlers, javascript links, and unsafe styles", async () => {
  let JSDOM;
  try { ({ JSDOM } = await import("jsdom")); } catch { return; }
  const dom = new JSDOM("<!doctype html><body></body>");
  const doc = new dom.window.DOMParser().parseFromString(
    `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">
      <script>alert(2)</script>
      <foreignObject><div onclick="alert(3)">x</div></foreignObject>
      <a href="javascript:alert(4)"><rect width="10" height="10" style="fill:url(http://evil)" onclick="x()"/></a>
      <use href="https://evil.test/x.svg#id"/>
      <use href="#local-ok"/>
      <animate attributeName="x" to="1"/>
      <text x="0" y="10">Safe</text>
    </svg>`,
    "image/svg+xml",
  );
  const svg = sanitizeSvg(doc.documentElement);
  assert.equal(svg.getAttribute("onload"), null);
  assert.equal(svg.querySelector("script"), null);
  assert.equal(svg.querySelector("foreignObject"), null);
  assert.equal(svg.querySelector("animate"), null);
  assert.equal(svg.querySelector("a").getAttribute("href"), null);
  assert.equal(svg.querySelector("rect").getAttribute("onclick"), null);
  assert.equal(svg.querySelector("rect").getAttribute("style"), null);
  assert.equal(svg.querySelectorAll("use").length, 1);
  assert.equal(svg.querySelector("use").getAttribute("href"), "#local-ok");
  assert.equal(svg.querySelector("text").textContent, "Safe");
});

/* ---------------------------------------------------------------- Activity */
test("activity-model fixes crossesMidnight on invalid sessions, pre-1000 years, search haystack, and cross-midnight range", () => {
  const badClock = "i 2026-05-05 10:00:00 work\no 2026-05-04 09:00:00\n";
  const badRec = A.readTimeclock("bad.timeclock", badClock).records[0];
  assert.equal(badRec.detail.crossesMidnight, false);
  assert.equal(badRec.endDate, null);

  assert.equal(A.monthTitle(26, 5), "May 26");
  const earlyJournal = A.readJournal("early.journal", "0026-05-01 Ancient\n    a  1\n    b\n", [
    { id: 0, date: "0026-05-01", description: "Ancient", postings: [], rawText: "0026-05-01 Ancient ; #tag" },
  ]);
  assert.equal(earlyJournal.records[0].date, null, "year < 1000 goes to Needs attention instead of breaking calendar");

  const tagged = A.readJournal("notes.journal", "2026-05-01 Lunch\n    a  1\n    b\n", [
    { id: 0, date: "2026-05-01", code: "CHK42", description: "Lunch", postings: [], rawText: "2026-05-01 (CHK42) Lunch ; team:alpha" },
  ]).records;
  assert.equal(A.filterRecords(tagged, { query: "team:alpha", compiled: compileQuery("team:alpha") }).records.length, 1);
  assert.equal(A.filterRecords(tagged, { query: "CHK42", compiled: compileQuery("CHK42") }).records.length, 1);
  assert.equal(A.filterRecords(tagged, { query: "notes.journal", compiled: compileQuery("notes.journal") }).records.length, 1);

  const overnight = A.readTimeclock("w.timeclock", "i 2026-05-01 23:00:00 work\no 2026-05-02 01:00:00\n").records;
  assert.equal(A.filterRecords(overnight, { from: "2026-05-02", to: "2026-05-02" }).records.length, 1, "cross-midnight session matches end date");
});

/* ---------------------------------------------------------------- Help Markdown & Search */
test("help markdown preserves unknown [!tag], rejects empty help:, supports parens in URLs, code in bold, and start=0", () => {
  const parsed = parseTopic(
    "title: Test\n---\n> [!CUSTOM] keep me\n\n[broken](help:)\n\n[wiki](https://en.wikipedia.org/wiki/Foo_(bar))\n\n**a `b**c` d**\n\n0. zero item\n1. one item\n",
    "test/topic",
  );
  assert.match(parsed.html, /\[!CUSTOM\] keep me/);
  assert.equal(parseHelpHref("help:"), null);
  assert.doesNotMatch(parsed.html, /href="#help-section"/);
  assert.match(parsed.html, /href="https:\/\/en\.wikipedia\.org\/wiki\/Foo_\(bar\)"/);
  assert.match(parsed.html, /<strong>a <code>b\*\*c<\/code> d<\/strong>/);
  assert.match(parsed.html, /<ol start="0">/);
});

test("help search highlights apostrophe words, matches phrases across newlines, and avoids mid-word fallback snippets", () => {
  const idx = new HelpIndex([{
    id: "t1", topicId: "t", topicTitle: "Time", title: "O'clock entry", breadcrumb: "Time",
    summary: "Meet at 5 o'clock", keywords: ["schedule"],
    text: "Start working\nearly in the morning with verylongwordboundarycheck right here to verify clean truncation",
    level: 1, order: 0,
  }]);
  const res = idx.search("o'clock");
  assert.equal(res.results.length, 1);
  const ranges = hitRanges("Meet at 5 o'clock today", matcher(res.results[0].matched));
  assert.equal(ranges.length, 1);
  assert.equal("Meet at 5 o'clock today".slice(ranges[0][0], ranges[0][1]), "o'clock");

  const phraseRes = idx.search("working early");
  assert.ok(phraseRes.results[0].score > 1, "phrase bonus matches across newline");

  const fb = snippet("alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu", () => false, { radius: 10 });
  const joined = fb.map((s) => s.text).join("");
  assert.ok(!joined.endsWith("del…"), `fallback should break on word boundary, got ${joined}`);
});
