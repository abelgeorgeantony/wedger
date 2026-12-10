// Reports for .journal, .timeclock and .timedot all run through ONE pipeline: host.reports.run -> engine.report
// (hledger) -> report-model -> Reports output. These tests drive the real host, report model and notes module with a
// scripted engine session, and check that no JavaScript time-report calculator is left behind.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

register("./helpers/fake-hledger-hooks.mjs", import.meta.url);
const store = new Map();
globalThis.window = globalThis;
globalThis.location = { protocol: "file:", hostname: "localhost" };
globalThis.localStorage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)), removeItem: (k) => store.delete(k), key: (i) => [...store.keys()][i] ?? null, get length() { return store.size; } };

const { log, reset, MODERN_INFO, OLD_INFO } = await import("./helpers/fake-hledger.mjs");
reset();
const { host } = await import("../assets/js/shell/host.js");
const { buildModel, rawText } = await import("../assets/js/shell/report-model.js");
const { timeReportNotes } = await import("../assets/js/shell/time-report-notes.js");
await host.engine.init();

const calls = (kind) => log.calls.filter((c) => c[0] === kind);
const hours = (q, c = "h") => ({ acommodity: c, aquantity: { decimalMantissa: q, decimalPlaces: 2 }, astyle: { ascommodityside: "R", ascommodityspaced: false, asprecision: 2, asdecimalmark: "." } });
const device = -new Date().getTimezoneOffset();

const JOURNAL = "2026-11-02 coffee\n    expenses:food  $4\n    assets:cash\n";
const CLOCK_DONE = "i 2026/11/02 09:00:00 work:a\no 2026/11/02 10:00:00\n";
const CLOCK_RUNNING = "i 2026/11/02 09:00:00 work:a\no 2026/11/02 10:00:00\ni 2026/11/03 08:00:00 work:b\n";
const DOT = "2026-11-02\nwork:a  ....\n";

test("the entry's format is chosen from the file name and kept", async () => {
  const j = await host.reports.run("balance", { file: "a.journal", text: JOURNAL, focus: false });
  const c = await host.reports.run("balance", { file: "t.timeclock", text: CLOCK_DONE, focus: false });
  const d = await host.reports.run("balance", { file: "d.timedot", text: DOT, focus: false });
  assert.deepEqual([j.format, c.format, d.format], ["journal", "timeclock", "timedot"]);
  assert.deepEqual(calls("report").slice(-3).map((c) => c[3]), ["journal", "timeclock", "timedot"], "the engine read each with its own reader");
});

test("all three formats use the same host.reports.run and the same engine.report", async () => {
  const src = readFileSync(new URL("../assets/js/shell/host.js", import.meta.url), "utf8");
  assert.equal((src.match(/engine\.report\(/g) ?? []).length, 1, "there is one place that runs a report");
  assert.doesNotMatch(src, /runNative|entry\.compute|nativeModel/);
  const sh = join(new URL("../assets/js/shell", import.meta.url).pathname);
  assert.equal(existsSync(join(sh, "time-report.js")), false, "the native time report calculator is gone");
});

test("no native time-report code is left anywhere in the app", () => {
  const root = new URL("../assets", import.meta.url).pathname;
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? (e.name === "codemirror" ? [] : walk(join(dir, e.name))) : [join(dir, e.name)]);
  const files = walk(root).filter((f) => /\.(js|html)$/.test(f));
  const bad = /time-report\.js|runNative|nativeModel|runTimeReport|isNativeTimeFile|RANGE_PRESETS|tc-running|tv-pill/;
  const hits = files.filter((f) => bad.test(readFileSync(f, "utf8")));
  assert.deepEqual(hits, [], "no module, handler, markup or style still refers to the removed pieces");
});

test("a time report is a plain hledger report type, not a native one", async () => {
  const e = await host.reports.run("register", { file: "t.timeclock", text: CLOCK_DONE, query: "date:2026-11-02", focus: false, label: "Register" });
  assert.equal(e.type, "register");
  assert.equal(e.query, "date:2026-11-02");
  assert.equal(e.label, "Register");
  const rep = calls("report").at(-1);
  assert.deepEqual([rep[1], rep[2], rep[3]], ["register", "date:2026-11-02", "timeclock"], "the query reaches hledger untouched");
});

test("Run again reads the saved file with the same format", async () => {
  host.files.create("saved.timedot", DOT);
  host.files.create("saved.journal", JOURNAL);
  const e = await host.reports.run("balance", { file: "saved.timedot", text: DOT + "x  .\n", focus: false });
  assert.equal(calls("report").at(-1)[4], DOT + "x  .\n", "the first run used the viewer's current text");
  log.calls.length = 0;
  await host.reports.rerun(e.id);
  const rep = calls("report").at(-1);
  assert.equal(rep[3], "timedot", "same reader");
  assert.equal(rep[4], DOT, "the saved file's text");
  assert.equal(e.format, "timedot");
  host.files.remove("saved.timedot"); host.files.remove("saved.journal");
});

test("Run again sees a time file as last saved", async () => {
  host.files.create("live.timeclock", CLOCK_DONE);
  const e = await host.reports.run("balance", { file: "live.timeclock", focus: false });
  assert.equal(e.status, "ok");
  host.files.write("live.timeclock", CLOCK_DONE + "\n; edited\n");
  await host.reports.rerun(e.id);
  assert.match(calls("report").at(-1)[4], /edited/);
  host.files.remove("live.timeclock");
});

test("Run again after the file is gone says so instead of reading something else", async () => {
  host.files.create("gone.timeclock", CLOCK_DONE);
  const e = await host.reports.run("balance", { file: "gone.timeclock", focus: false });
  host.files.remove("gone.timeclock");
  await host.reports.rerun(e.id);
  assert.equal(e.status, "error");
  assert.match(e.error, /no longer exists/);
});

test("journal reports are exactly what they were: no meta, no notes, forecast kept", async () => {
  host.files.create("fc.journal", JOURNAL);
  const e = await host.reports.run("balance", { file: "fc.journal", text: JOURNAL, forecast: true, focus: false });
  assert.equal(e.forecast, true);
  assert.equal("meta" in e.result, false);
  assert.equal(buildModel("balance", e.result, { format: e.format }).notes, undefined);
  const t = await host.reports.run("balance", { file: "t.timeclock", text: CLOCK_DONE, forecast: true, focus: false });
  assert.equal(t.forecast, false, "forecast never applies to a time file");
  host.files.remove("fc.journal");
});

test("an engine build without the time readers shows a compatibility error in the report, not an empty or native one", async () => {
  const engine = host.engine;
  const original = engine.formatSupport.bind(engine);
  engine.formatSupport = (f) => (f === "journal" ? original(f) : { supported: false, missing: ["parse-file"] });
  try {
    const e = await host.reports.run("balance", { file: "old.timeclock", text: "i 2026/11/09 09:00:00 never-loaded-before\no 2026/11/09 10:00:00\n", focus: false });
    assert.equal(e.status, "error");
    assert.match(e.error, /can't read \.timeclock files/);
    assert.match(e.error, /Rebuild and publish hledger-lib-wasm/);
  } finally { delete engine.formatSupport; }
});

/* ------------------------------------------------------------------ the model */
test("hours: timedot's bare numbers are shown as hours, timeclock's h stays, money is untouched", () => {
  const bal = (c, q) => ({ ok: true, data: [[["work:a", "work:a", 0, [hours(q, c)]]], [hours(q, c)]] });
  const commodities = (model) => [...JSON.stringify(model).matchAll(/"commodity":"([^"]*)"/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(commodities(buildModel("balance", bal("", 150), { format: "timedot" })))], ["h"]);
  assert.deepEqual([...new Set(commodities(buildModel("balance", bal("h", 150), { format: "timeclock" })))], ["h"]);
  assert.deepEqual([...new Set(commodities(buildModel("balance", bal("", 150), { format: "journal" })))], [""], "a journal's bare numbers are not relabelled");
  const money = { ok: true, data: [[["a", "a", 0, [{ ...hours(450, "$"), astyle: { ascommodityside: "L", ascommodityspaced: false, asprecision: 2, asdecimalmark: "." } }]]], []] };
  assert.deepEqual([...new Set(commodities(buildModel("balance", money, { format: "timeclock" })))], ["$"]);
  const model = buildModel("balance", bal("", 150), { format: "timedot" });
  assert.equal(model.sections[0].nodes[0].amounts[0].value, 1.5, "only the unit is labelled; the quantity is hledger's");
});

test("notes travel with the model and the raw view stays the engine's own output", () => {
  const result = { ok: true, data: ["work"], meta: { notes: ["Includes 1 running session"], format: "timeclock" } };
  const model = buildModel("accounts", result, { format: "timeclock" });
  assert.deepEqual(model.notes, ["Includes 1 running session"]);
  assert.doesNotMatch(rawText(result), /meta|notes|running/);
  assert.match(rawText(result), /work/);
});

/* ------------------------------------------------------------------ the notes */
const clockMeta = { format: "timeclock", asOf: "2026-11-27 15:45:12", utcOffsetMinutes: device, deviceOffsetMinutes: device };

test("running sessions are called out, as an estimate counted up to the report time", () => {
  const notes = timeReportNotes("timeclock", CLOCK_RUNNING, clockMeta, "balance");
  assert.match(notes[0], /Includes 1 running session, counted up to 27 Nov 2026, 15:45/);
  assert.match(notes[0], /estimate/);
  assert.match(notes[0], /until you clock out/);
});

test("no running session, no estimate note; the rounding note stays", () => {
  const notes = timeReportNotes("timeclock", CLOCK_DONE, clockMeta, "register");
  assert.equal(notes.length, 1);
  assert.match(notes[0], /exact session durations.*0\.01 h/);
});

test("several running sessions are counted", () => {
  const text = "i 2026/11/02 09:00:00 a\ni 2026/11/02 09:05:00 b\n";
  assert.match(timeReportNotes("timeclock", text, clockMeta, "balance")[0], /Includes 2 running sessions/);
});

test("listings (accounts, tags) say nothing about hours", () => {
  assert.deepEqual(timeReportNotes("timeclock", CLOCK_RUNNING, clockMeta, "accounts"), []);
  assert.deepEqual(timeReportNotes("timedot", DOT, { format: "timedot", deviceOffsetMinutes: 0 }, "tags"), []);
});

test("timedot notes explain exact totals and display rounding, never mention running sessions", () => {
  const notes = timeReportNotes("timedot", DOT, { format: "timedot", deviceOffsetMinutes: 0 }, "balance");
  assert.equal(notes.length, 1);
  assert.match(notes[0], /summed exactly.*0\.01 h/);
  assert.doesNotMatch(notes[0], /running/);
});

test("when the engine's clock is in another zone than the device, the report says so", () => {
  const notes = timeReportNotes("timeclock", CLOCK_RUNNING, { ...clockMeta, utcOffsetMinutes: 0, deviceOffsetMinutes: 330 }, "balance");
  const zone = notes.find((n) => /engine's clock/.test(n));
  assert.ok(zone, "a clock note is present");
  assert.match(zone, /UTC\+0:00 but this device is UTC\+5:30/);
  assert.match(zone, /off by 330 minutes/);
  assert.equal(timeReportNotes("timeclock", CLOCK_RUNNING, clockMeta, "balance").some((n) => /engine's clock/.test(n)), false, "no note when they agree");
});

/* ------------------------------------------------------- end to end through the host */
test("a timeclock report with a running session ends up with its notes on the entry's model", async () => {
  log.reportData = () => ({ ok: true, data: [[["work:a", "work:a", 0, [hours(100)]]], [hours(100)]] });
  const e = await host.reports.run("balance", { file: "t.timeclock", text: CLOCK_RUNNING, focus: false });
  assert.equal(e.status, "ok");
  const model = buildModel(e.type, e.result, { format: e.format });
  assert.ok(model.notes.some((n) => /Includes 1 running session/.test(n)));
  assert.ok(model.notes.some((n) => /rounded to 0\.01 h/.test(n)));
  log.reportData = () => ({ ok: true, data: [] });
});
