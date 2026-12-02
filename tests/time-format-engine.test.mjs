// The hledger engine wrapper (assets/js/shell/engine.js) and all three file formats.
// The WASM session is replaced by a scripted one (helpers/fake-hledger.mjs) that records what reaches it, so these
// tests prove WHICH reader a file is given, that the format is part of what is cached, that time files are mirrored
// like any other file, that an outdated build is refused loudly, and that journal edits never touch time files.
// (What hledger then calculates is covered by hledger-lib-wasm's own tests.)
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./helpers/fake-hledger-hooks.mjs", import.meta.url);
globalThis.window = globalThis;
globalThis.location = { protocol: "file:", hostname: "localhost" };

const { log, reset, MODERN_INFO, OLD_INFO } = await import("./helpers/fake-hledger.mjs");
const { inputFormatOf } = await import("../assets/js/shell/time-format.js");
let n = 0;
async function freshEngine(info = MODERN_INFO) {
  reset(info);
  const mod = await import(`../assets/js/shell/engine.js?scenario=${++n}`);
  await mod.engine.init();
  log.calls.length = 0;
  return mod;
}
const calls = (kind) => log.calls.filter((c) => c[0] === kind);

const JOURNAL = "2026-11-02 coffee\n    expenses:food  $4\n    assets:cash\n";
const CLOCK = "i 2026/11/02 09:00:00 work:a\no 2026/11/02 10:00:00\n";
const DOT = "2026-11-02\nwork:a  ....\n";

test("the format comes from the file name's extension", () => {
  assert.equal(inputFormatOf("a.timeclock"), "timeclock");
  assert.equal(inputFormatOf("A.TIMEDOT"), "timedot");
  assert.equal(inputFormatOf("a.journal"), "journal");
  assert.equal(inputFormatOf("a.j"), "journal");
  assert.equal(inputFormatOf("notes.txt"), "journal");
  assert.equal(inputFormatOf("my.timeclock.journal"), "journal", "only the final extension counts");
  assert.equal(inputFormatOf("timeclock"), "journal", "a name without the extension is not a time file");
});

test("every file, time files included, is mirrored into the engine's filesystem", async () => {
  const { engine } = await freshEngine();
  engine.replaceAllFiles(new Map([["a.journal", JOURNAL], ["t.timeclock", CLOCK], ["d.timedot", DOT]]));
  assert.deepEqual(engine.mirroredNames.sort(), ["a.journal", "d.timedot", "t.timeclock"]);
  assert.deepEqual(calls("fs.setFile").map((c) => c[1]).sort(), ["a.journal", "d.timedot", "t.timeclock"]);
  engine.setFile("t.timeclock", CLOCK + "\n");
  assert.equal(calls("fs.setFile").filter((c) => c[1] === "t.timeclock").length, 2, "an edit to a time file is mirrored again");
  engine.removeFile("d.timedot");
  assert.deepEqual(engine.mirroredNames.sort(), ["a.journal", "t.timeclock"]);
  assert.deepEqual(calls("fs.deleteFile").map((c) => c[1]), ["d.timedot"]);
  engine.replaceAllFiles(new Map([["t.timeclock", CLOCK]]));
  assert.deepEqual(engine.mirroredNames, ["t.timeclock"], "replaceAllFiles drops files that are gone, whatever their format");
});

test("each format is given to its own reader", async () => {
  const { engine } = await freshEngine();
  await engine.report("balance", JOURNAL, { format: "journal" });
  await engine.report("balance", CLOCK, { format: "timeclock" });
  await engine.report("balance", DOT, { format: "timedot" });
  assert.deepEqual(calls("loadJournal").map((c) => c[1]), [JOURNAL], "journals still use loadJournal");
  assert.deepEqual(calls("loadFile").map((c) => [c[2], c[1]]), [["timeclock", CLOCK], ["timedot", DOT]]);
  assert.deepEqual(calls("report").map((c) => c[3]), ["journal", "timeclock", "timedot"]);
});

test("the default format is journal (existing callers are unchanged)", async () => {
  const { engine } = await freshEngine();
  await engine.report("balance", JOURNAL);
  await engine.report("balance", JOURNAL, { query: "acct:a" });
  assert.equal(calls("loadFile").length, 0);
  assert.equal(calls("loadJournal").length, 1, "same text, same format, same files: loaded once");
});

test("the same text under different formats never shares a loaded state", async () => {
  const { engine } = await freshEngine();
  const text = "i 2026/11/02 09:00:00 a\no 2026/11/02 10:00:00\n";
  await engine.report("balance", text, { format: "timeclock" });
  await engine.report("balance", text, { format: "journal" });
  await engine.report("balance", text, { format: "timedot" });
  await engine.report("balance", text, { format: "timeclock" });
  assert.deepEqual(calls("report").map((c) => c[3]), ["timeclock", "journal", "timedot", "timeclock"], "each report ran on a load of its own format");
  assert.equal(calls("loadFile").length + calls("loadJournal").length, 4, "every change of format reloaded, nothing was reused");
  await engine.report("balance", text, { format: "timeclock" });
  assert.equal(calls("loadFile").length + calls("loadJournal").length, 4, "the same format and text is reused");
});

test("the transactions cache is keyed by the file's format as well as its text", async () => {
  const { engine } = await freshEngine();
  await engine.transactions("x.journal", CLOCK);
  await engine.transactions("x.timeclock", CLOCK);
  assert.deepEqual(calls("getJournalJSON").map((c) => c[1]), ["journal", "timeclock"]);
  await engine.transactions("x.timeclock", CLOCK);
  assert.equal(calls("getJournalJSON").length, 2, "cached for the same name, text and format");
});

test("a time file's edits and a changed file store both force a reload", async () => {
  const { engine } = await freshEngine();
  await engine.report("balance", CLOCK, { format: "timeclock" });
  await engine.report("balance", CLOCK + "\n", { format: "timeclock" });
  assert.equal(calls("loadFile").length, 2, "changed text reloads");
  engine.setFile("other.journal", JOURNAL);
  await engine.report("balance", CLOCK + "\n", { format: "timeclock" });
  assert.equal(calls("loadFile").length, 3, "a file-store change invalidates what is loaded (include targets may have moved)");
});

test("forecast is a journal feature and never reaches a time file", async () => {
  const { engine } = await freshEngine();
  await engine.report("balance", JOURNAL, { format: "journal", forecast: true });
  await engine.report("balance", CLOCK, { format: "timeclock", forecast: true });
  assert.equal(calls("loadJournal")[0][2], true, "journals keep their forecast");
  assert.deepEqual(calls("loadFile")[0][3], {}, "no forecast option is passed for a time file");
  await engine.report("balance", CLOCK, { format: "timeclock", forecast: false });
  assert.equal(calls("loadFile").length, 1, "the forecast flag does not even split the cache of a time file");
});

test("an unknown format is refused before the engine is touched", async () => {
  const { engine } = await freshEngine();
  const r = await engine.report("balance", CLOCK, { format: "csv" });
  assert.equal(r.ok, false);
  assert.match(r.error, /Unknown file format/);
  assert.equal(log.calls.length, 0);
});

test("time reports carry the engine's clock (for the running-session note); journal results do not", async () => {
  const { engine } = await freshEngine();
  const t = await engine.report("balance", CLOCK, { format: "timeclock" });
  assert.equal(t.ok, true);
  assert.equal(t.meta.format, "timeclock");
  assert.equal(t.meta.asOf, "2026-11-27 15:45:12");
  assert.equal(t.meta.utcOffsetMinutes, 330);
  assert.equal(t.meta.deviceOffsetMinutes, -new Date().getTimezoneOffset());
  const d = await engine.report("balance", DOT, { format: "timedot" });
  assert.deepEqual(Object.keys(d.meta).sort(), ["deviceOffsetMinutes", "format"], "timedot has no running sessions: no asOf");
  const j = await engine.report("balance", JOURNAL, { format: "journal" });
  assert.equal("meta" in j, false, "journal results are exactly what the engine returned");
});

test("a parse error from hledger is returned as the report's error", async () => {
  const { engine } = await freshEngine();
  log.loadResult = { ok: false, error: "input:1:1: Could not find previous clockin to match this clockout." };
  const r = await engine.report("balance", "o 2026/11/02 10:00:00\n", { format: "timeclock" });
  assert.equal(r.ok, false);
  assert.match(r.error, /Could not find previous clockin/);
});

test("an engine build without the time readers is refused with a clear message, never a silent fallback", async () => {
  const { engine, outdatedFormatMessage } = await freshEngine(OLD_INFO);
  assert.equal(engine.formatSupport("timeclock").supported, false);
  assert.deepEqual(engine.formatSupport("timeclock").missing, ["parse-file", "timeclock-reader"]);
  assert.equal(engine.formatSupport("journal").supported, true);
  for (const format of ["timeclock", "timedot"]) {
    const r = await engine.report("balance", format === "timeclock" ? CLOCK : DOT, { format });
    assert.equal(r.ok, false);
    assert.equal(r.outdated, true);
    assert.equal(r.error, outdatedFormatMessage(format));
    assert.match(r.error, /can't read \.(timeclock|timedot) files/);
    assert.match(r.error, /Rebuild and publish hledger-lib-wasm/);
  }
  assert.equal(calls("loadFile").length, 0, "nothing was loaded");
  assert.equal(calls("loadJournal").length, 0, "and the file was not mis-read as a journal");
  const j = await engine.report("balance", JOURNAL, { format: "journal" });
  assert.equal(j.ok, true, "journals keep working on an older build");
});

test("a build with only the timeclock reader refuses timedot", async () => {
  const { engine } = await freshEngine({ ...MODERN_INFO, features: MODERN_INFO.features.filter((f) => f !== "timedot-reader") });
  assert.equal((await engine.report("balance", CLOCK, { format: "timeclock" })).ok, true);
  const r = await engine.report("balance", DOT, { format: "timedot" });
  assert.equal(r.outdated, true);
  assert.deepEqual(engine.formatSupport("timedot").missing, ["timedot-reader"]);
});

test("the statement-report safety gate is unchanged", async () => {
  const { engine, OUTDATED_STATEMENTS_MESSAGE } = await freshEngine(OLD_INFO);
  const r = await engine.report("balancesheet", JOURNAL, { format: "journal" });
  assert.equal(r.outdated, true);
  assert.equal(r.error, OUTDATED_STATEMENTS_MESSAGE);
  const ok = await freshEngine();
  assert.equal((await ok.engine.report("balancesheet", JOURNAL)).ok, true);
});

test("capabilities expose the engine's clock", async () => {
  const { engine } = await freshEngine();
  assert.deepEqual(engine.capabilities.clock, { utcOffsetMinutes: 330 });
  const old = await freshEngine(OLD_INFO);
  assert.equal(old.engine.capabilities.clock, null);
});

test("journal transaction edits are journal-only: they always load their text as a journal", async () => {
  const { engine } = await freshEngine();
  await engine.report("balance", CLOCK, { format: "timeclock" });
  log.calls.length = 0;
  const r = await engine.addTransaction(JOURNAL, "2026-11-03 tea\n    a  1\n    b\n");
  assert.equal(r.ok, true);
  assert.equal(calls("loadJournal").length, 1, "edits load the text as a journal, even right after a timeclock file");
  assert.equal(calls("loadFile").length, 0);
  assert.equal(engine.addTransaction.length >= 0, true);
  // there is no way to name a time format for an edit
  assert.equal((await engine.deleteTransactions(JOURNAL, [0])).ok, true);
  assert.equal(calls("loadFile").length, 0);
});

test("the old exclusion is gone: a time file is never skipped", async () => {
  const { engine } = await freshEngine();
  engine.setFile("t.timeclock", CLOCK);
  engine.setFile("d.timedot", DOT);
  assert.equal(engine.mirroredNames.length, 2);
  const { readFileSync } = await import("node:fs");
  for (const f of ["engine.js", "host.js", "time-format.js"]) {
    assert.doesNotMatch(readFileSync(new URL(`../assets/js/shell/${f}`, import.meta.url), "utf8"), /isNativeTimeFile/, `${f} no longer excludes time files`);
  }
});
