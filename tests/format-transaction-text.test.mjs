import test from "node:test";
import assert from "node:assert/strict";
import {
  buildTransactionText, parseTxnText, normalizeAmountInput,
  quoteCommodityIfNeeded, extractJournalCommodities, splitSimpleAmount,
  composePostingAmount, evaluateMathExpr,
} from "../assets/js/shell/format.js";
import { journalHighlightSpans } from "../assets/js/shell/journal-highlight.js";

const txn = (postings, extra = {}) => ({ date: "2026-01-02", description: "Test", postings, ...extra });

/** The characters between the end of `account` and the start of `amount` on the emitted posting line. */
function gapOf(text, account, amount) {
  const line = text.split("\n").find((l) => l.startsWith(`    ${account}`) && l.trimEnd().endsWith(amount));
  assert.ok(line, `posting line for ${account.slice(0, 20)}… not found`);
  return line.slice(4 + account.length, line.length - amount.length);
}

test("account lengths round-trip with a gap of at least two spaces", () => {
  for (const n of [1, 30, 31, 32, 33, 64, 200]) {
    const account = "a".repeat(n);
    const text = buildTransactionText(txn([{ account, amountText: "$100.00" }, { account: "equity:x", amountText: "" }]));
    const back = parseTxnText(text);
    assert.equal(back.postings[0].account, account, `length ${n}`);
    assert.equal(back.postings[0].amountText, "$100.00", `length ${n}`);
    assert.match(gapOf(text, account, "$100.00"), /^ {2,}$/, `length ${n}`);
  }
});

test("the 32-character savings account keeps its amount apart, alongside a short account", () => {
  const long = "assets:bank:federal:savings:7714";
  assert.equal(long.length, 32);
  const text = buildTransactionText(txn([
    { account: long, amountText: "$1,234.56" },
    { account: "expenses:food", amountText: "$5.00" },
  ]));
  const back = parseTxnText(text);
  assert.deepEqual(back.postings, [
    { account: long, amountText: "$1,234.56" },
    { account: "expenses:food", amountText: "$5.00" },
  ]);
  const gapLong = gapOf(text, long, "$1,234.56");
  const gapShort = gapOf(text, "expenses:food", "$5.00");
  assert.match(gapLong, /^ {2,}$/);
  assert.match(gapShort, /^ {2,}$/);
  assert.ok(gapShort.length > gapLong.length, "short account lines up with the long one");
});

test("a short-only transaction still lines up at column 32", () => {
  const text = buildTransactionText(txn([{ account: "a", amountText: "$1" }, { account: "expenses:food", amountText: "$2" }]));
  const [, l1, l2] = text.split("\n");
  assert.equal(l1.indexOf("$1"), 4 + 32);
  assert.equal(l2.indexOf("$2"), 4 + 32);
});

test("an account with one internal space is not confused with the separator", () => {
  const account = "assets:bank:joint account";
  const text = buildTransactionText(txn([{ account, amountText: "$10.00" }, { account: "income:pay", amountText: "" }]));
  const back = parseTxnText(text);
  assert.equal(back.postings[0].account, account);
  assert.equal(back.postings[0].amountText, "$10.00");
  assert.match(gapOf(text, account, "$10.00"), /^ {2,}$/);
});

test("whitespace runs inside an account collapse to one space", () => {
  const text = buildTransactionText(txn([{ account: "  assets:bank   joint\taccount ", amountText: " $3.00 " }, { account: "income:pay", amountText: "" }]));
  const back = parseTxnText(text);
  assert.equal(back.postings[0].account, "assets:bank joint account");
  assert.equal(back.postings[0].amountText, "$3.00");
});

test("an empty amount stays empty and does not borrow the other posting's amount", () => {
  const text = buildTransactionText(txn([{ account: "expenses:food", amountText: "$5.00" }, { account: "assets:bank:federal:savings:7714", amountText: "" }]));
  assert.equal(text.split("\n")[2], "    assets:bank:federal:savings:7714");
  const back = parseTxnText(text);
  assert.equal(back.postings[1].account, "assets:bank:federal:savings:7714");
  assert.equal(back.postings[1].amountText, "");
});

test("a posting with neither account nor amount is omitted", () => {
  const text = buildTransactionText(txn([{ account: "a:b", amountText: "$1" }, { account: "", amountText: "" }, { account: "c:d", amountText: "" }]));
  assert.equal(parseTxnText(text).postings.length, 2);
});

test("a bare number gets the default commodity, exactly like normalizeAmountInput, and round-trips", () => {
  const norm = normalizeAmountInput("500", "$");
  assert.equal(norm, "$500");
  const account = "assets:bank:federal:savings:7714";
  const text = buildTransactionText(txn([{ account, amountText: "500" }, { account: "equity:open", amountText: "-500" }]), "$");
  const back = parseTxnText(text);
  assert.equal(back.postings[0].amountText, norm);
  assert.equal(back.postings[1].amountText, normalizeAmountInput("-500", "$"));
});

test("date and description survive", () => {
  const text = buildTransactionText({ date: "2026-10-20", description: "Groceries & more", postings: [{ account: "expenses:food", amountText: "$5" }, { account: "assets:cash", amountText: "" }] });
  const back = parseTxnText(text);
  assert.equal(back.date, "2026-10-20");
  assert.equal(back.description, "Groceries & more");
});

test("throws instead of emitting text that would not round-trip", () => {
  assert.throws(() => buildTransactionText(txn([{ account: "", amountText: "$5" }, { account: "a:b", amountText: "" }])), /round-trip/);
  assert.throws(() => buildTransactionText(txn([{ account: "a:b", amountText: "$5 ; note" }, { account: "c:d", amountText: "" }])), /round-trip/);
});

test("splitSimpleAmount and composePostingAmount preserve styles, verbatim costs/assertions, and quoted commodities", () => {
  const styles = new Map([
    ["$", { side: "L", spaced: false, places: 2 }],
    ["₹", { side: "L", spaced: true, places: 2 }],
    ["EUR", { side: "R", spaced: true, places: 2 }],
  ]);

  const s1 = splitSimpleAmount("-$45.00");
  assert.equal(s1.commodity, "$");
  assert.equal(s1.amount, "-45.00");
  assert.equal(composePostingAmount(s1.amount, s1.commodity, styles), "-$45.00");

  const s2 = splitSimpleAmount("₹ 1,240.00");
  assert.equal(s2.commodity, "₹");
  assert.equal(s2.amount, "1,240.00");
  assert.equal(composePostingAmount(s2.amount, s2.commodity, styles), "₹ 1,240.00");

  const s3 = splitSimpleAmount("50.00 EUR");
  assert.equal(s3.commodity, "EUR");
  assert.equal(s3.amount, "50.00");
  assert.equal(composePostingAmount(s3.amount, s3.commodity, styles), "50.00 EUR");

  // Complex amounts stay verbatim with commodity "" so nothing is mangled.
  assert.deepEqual(splitSimpleAmount("100 USD @ 83.50 INR"), { commodity: "", amount: "100 USD @ 83.50 INR", style: null });
  assert.equal(composePostingAmount("100 USD @ 83.50 INR", "$", styles), "100 USD @ 83.50 INR");
  assert.deepEqual(splitSimpleAmount("$100.00 = $500.00"), { commodity: "", amount: "$100.00 = $500.00", style: null });

  // Explicit commodity typed in amount is never double-prefixed.
  assert.equal(composePostingAmount("$50", "₹", styles), "$50");
  assert.equal(composePostingAmount("10 INFY", "$", styles), "10 INFY");

  // Unobserved alphabetic tickers get spaced; complex names get auto-quoted.
  assert.equal(composePostingAmount("10", "INFY"), "10 INFY");
  assert.equal(quoteCommodityIfNeeded("S&P 500"), '"S&P 500"');
  assert.equal(composePostingAmount("2", "S&P 500"), '2 "S&P 500"');
});

test("extractJournalCommodities ranks by frequency and captures formatting styles", () => {
  const info = extractJournalCommodities([
    { postings: [{ amount: "50.00 EUR" }, { amount: "-50.00 EUR" }] },
    { postings: [{ amount: "₹1,200.00" }, { amount: "-₹1,200.00" }] },
    { postings: [{ amount: "20.00 EUR" }, { amount: "-20.00 EUR" }] },
  ], "");
  assert.deepEqual(info.list, ["EUR", "₹"]);
  assert.equal(info.defaultCommodity, "EUR");
  assert.deepEqual(info.styles.get("EUR"), { side: "R", spaced: true, places: 2 });
  assert.deepEqual(info.styles.get("₹"), { side: "L", spaced: false, places: 2 });
});

test("evaluateMathExpr evaluates arithmetic safely without flagging plain numbers", () => {
  assert.deepEqual(evaluateMathExpr("-42.50"), { ok: true, value: -42.5, isExpr: false });
  assert.deepEqual(evaluateMathExpr("12.50 + 4.25"), { ok: true, value: 16.75, isExpr: true });
  assert.deepEqual(evaluateMathExpr("(100 + 20) / 3"), { ok: true, value: 40, isExpr: true });
  assert.equal(evaluateMathExpr("10 / 0").ok, false);
  assert.equal(evaluateMathExpr("alert(1)").ok, false);
});

test("journalHighlightSpans produces non-overlapping sorted spans", () => {
  const header = journalHighlightSpans("2026-03-15 * (101) Coffee  ; morning");
  assert.deepEqual(header.map((s) => s.cls), ["daydate", "in", "org", "desc", "comment"]);
  for (let i = 1; i < header.length; i++) assert.ok(header[i].from >= header[i - 1].to);

  const posting = journalHighlightSpans("    expenses:food    $5.00  ; latte");
  assert.deepEqual(posting.map((s) => s.cls), ["account", "number", "comment"]);
});
