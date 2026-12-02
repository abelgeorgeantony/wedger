import test from "node:test";
import assert from "node:assert/strict";
import { textRev, journalMatchKey, sessionMatchKey, postingMatchKey } from "../assets/js/shell/record-identity.js";

test("textRev is stable, and changes with the text", () => {
  assert.equal(textRev("abc"), textRev("abc"));
  assert.notEqual(textRev("abc"), textRev("abd"));
  assert.equal(textRev(null), textRev(""));
});

test("journalMatchKey prefers the raw text and falls back to what the transaction says", () => {
  assert.equal(journalMatchKey({ rawText: "2026-01-01 x\n  a  1\n  b\n\n" }), "2026-01-01 x\n  a  1\n  b");
  assert.equal(journalMatchKey({ date: "2026-01-01", description: "x", postings: [{ account: "a", amount: "1" }] }), "2026-01-01|x|a=1");
});

test("session and posting keys", () => {
  assert.equal(sessionMatchKey({ account: "w", start: { wall: 1 }, end: { wall: 2 }, description: "d", status: "closed" }), "w|1|2|d|closed");
  assert.equal(sessionMatchKey({ account: "w", start: { wall: 1 }, end: null, description: "", status: "open" }), "w|1||" + "|open");
  assert.equal(postingMatchKey({ account: "a", raw: "3", comment: "" }, { date: "2026-01-01" }), "2026-01-01|a|3|");
});
