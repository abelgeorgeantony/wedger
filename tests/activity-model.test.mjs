import test from "node:test";
import assert from "node:assert/strict";
import * as M from "../assets/js/shell/activity-model.js";

const rec = (format, date, extra = {}) => ({ key: `${format}-${date}-${Math.random()}`, file: `f.${format}`, format, date, haystack: "", ...extra });

/* ---------------------------------------------------------------- formats */
test("activityFormatOf reads the format from the file name only", () => {
  assert.equal(M.activityFormatOf("a.journal"), "journal");
  assert.equal(M.activityFormatOf("A.TIMECLOCK"), "timeclock");
  assert.equal(M.activityFormatOf("x.timedot"), "timedot");
  assert.equal(M.activityFormatOf("x.csv"), null);
  assert.equal(M.activityFormatOf("journal"), null);
});

/* ----------------------------------------------------------- per-format counts */
test("countByDate counts each record once, under its own format, and never prints a combined number as a format", () => {
  const counts = M.countByDate([
    ...Array.from({ length: 4 }, () => rec("journal", "2026-12-05")),
    ...Array.from({ length: 2 }, () => rec("timeclock", "2026-12-05")),
    ...Array.from({ length: 2 }, () => rec("timedot", "2026-12-05")),
    rec("timedot", "2026-12-06"),
    rec("journal", null),                                  // unreadable date: not on the calendar
  ]);
  assert.deepEqual(counts.get("2026-12-05"), { journal: 4, timeclock: 2, timedot: 2, total: 8 });
  assert.deepEqual(counts.get("2026-12-06"), { journal: 0, timeclock: 0, timedot: 1, total: 1 });
  assert.equal(counts.size, 2);
  const c = counts.get("2026-12-05");
  assert.equal(c.journal + c.timeclock + c.timedot, c.total);
});

test("records from several files of one format all count towards that format", () => {
  const counts = M.countByDate([rec("journal", "2026-01-01", { file: "a.journal" }), rec("journal", "2026-01-01", { file: "b.journal" })]);
  assert.equal(counts.get("2026-01-01").journal, 2);
});

test("monthsWithRecords lists only months of that year that have records", () => {
  const counts = M.countByDate([rec("journal", "2026-03-02"), rec("journal", "2026-11-30"), rec("journal", "2025-07-01")]);
  assert.deepEqual([...M.monthsWithRecords(counts, 2026)].sort((a, b) => a - b), [3, 11]);
  assert.deepEqual([...M.monthsWithRecords(counts, 2024)], []);
});

/* ------------------------------------------------------------- fill scaling */
test("activityFill: none is empty, little is short, heavy is tall, and it is monotonic", () => {
  assert.equal(M.activityFill(0, 4), 0);
  const f = [1, 2, 3, 4, 8].map((n) => M.activityFill(n, 4));
  assert.ok(f[0] >= 0.12 && f[0] < 0.7);
  assert.equal(f[3], 1);
  assert.equal(f[4], 1, "at or above the reference the fill is full");
  for (let i = 1; i < f.length; i++) assert.ok(f[i] >= f[i - 1]);
});

test("activityReference: one exceptionally busy day does not make every other day look empty", () => {
  const month = [1, 2, 1, 3, 2, 2, 1, 2, 3, 2, 1, 200];
  const ref = M.activityReference(month);
  assert.ok(ref <= 4, `reference ${ref} should come from the typical days, not the outlier`);
  assert.ok(M.activityFill(2, ref) > 0.6, "a typical busy day still has a substantial fill");
  assert.equal(M.activityFill(200, ref), 1);
  assert.equal(M.activityReference([]), 4);
  assert.equal(M.activityReference([0, 0]), 4);
});

test("activityLevel steps 0..4 with the same reference as the fill", () => {
  assert.deepEqual([0, 1, 2, 3, 4, 40].map((n) => M.activityLevel(n, 4)), [0, 1, 2, 3, 4, 4]);
});

/* ------------------------------------------------------------------- range */
test("rangeBetween is inclusive and order-independent", () => {
  assert.deepEqual(M.rangeBetween("2026-12-05", "2026-12-12"), { from: "2026-12-05", to: "2026-12-12" });
  assert.deepEqual(M.rangeBetween("2026-12-12", "2026-12-05"), { from: "2026-12-05", to: "2026-12-12" });
  assert.deepEqual(M.rangeBetween(null, "2026-12-05"), { from: "2026-12-05", to: "2026-12-05" });
});

test("growRange only ever yields one contiguous interval", () => {
  assert.deepEqual(M.growRange({ from: "", to: "" }, "2026-12-05"), { from: "2026-12-05", to: "2026-12-05" });
  assert.deepEqual(M.growRange({ from: "2026-12-05", to: "2026-12-08" }, "2026-12-20"), { from: "2026-12-05", to: "2026-12-20" });
  assert.deepEqual(M.growRange({ from: "2026-12-05", to: "2026-12-08" }, "2026-11-20"), { from: "2026-11-20", to: "2026-12-08" });
  assert.deepEqual(M.growRange({ from: "2026-12-05", to: "2026-12-08" }, "2026-12-06"), { from: "2026-12-05", to: "2026-12-08" });
  assert.deepEqual(M.growRange({ from: "2026-12-05", to: "" }, "2026-12-01"), { from: "2026-12-01", to: "2026-12-05" });
});

test("inRange honours one-sided and empty intervals", () => {
  assert.equal(M.inRange("2026-12-05", {}), false);
  assert.equal(M.inRange("2026-12-05", { from: "2026-12-05", to: "2026-12-05" }), true);
  assert.equal(M.inRange("2026-12-06", { from: "2026-12-05", to: "2026-12-05" }), false);
  assert.equal(M.inRange("2030-01-01", { from: "2026-12-05" }), true);
  assert.equal(M.inRange("2020-01-01", { from: "2026-12-05" }), false);
  assert.equal(M.inRange("2020-01-01", { to: "2026-12-05" }), true);
});

test("effectiveActivityFilters keeps the existing validation: unreadable dates and a reversed pair are dropped", () => {
  assert.deepEqual(M.effectiveActivityFilters({ from: "2026-12-05", to: "2026-12-12" }).f, { from: "2026-12-05", to: "2026-12-12" });
  assert.equal(M.effectiveActivityFilters({ from: "2026-02-30", to: "" }).f.from, "");
  const rev = M.effectiveActivityFilters({ from: "2026-12-12", to: "2026-12-05" });
  assert.deepEqual(rev.f, { from: "", to: "" });
  assert.equal(rev.issues.length, 1);
});

test("filterRecords: the date range narrows the feed but the calendar's own pass (no range) keeps every day", () => {
  const all = [rec("journal", "2026-12-05"), rec("timeclock", "2026-12-06"), rec("timedot", "2026-12-20"), rec("journal", null)];
  const feed = M.filterRecords(all, { from: "2026-12-05", to: "2026-12-06" }).records;
  assert.equal(feed.length, 2);
  const cal = M.filterRecords(all, {}).records;
  assert.equal(cal.length, 4);
  assert.equal(M.countByDate(cal).size, 3);
  assert.equal(M.filterRecords(all, { excludedFormats: new Set(["journal"]) }).records.length, 2);
});

/* ---------------------------------------------------------------- calendar */
test("shiftMonth crosses year boundaries both ways", () => {
  assert.deepEqual(M.shiftMonth(2026, 12, 1), { year: 2027, month: 1 });
  assert.deepEqual(M.shiftMonth(2026, 1, -1), { year: 2025, month: 12 });
  assert.deepEqual(M.shiftMonth(2026, 11, 14), { year: 2028, month: 1 });
  assert.deepEqual(M.shiftMonth(2026, 3, -27), { year: 2023, month: 12 });
});

test("monthGrid respects the week start and leap years", () => {
  const mon = M.monthGrid(2026, 12, "monday"), sun = M.monthGrid(2026, 12, "sunday");
  assert.equal(mon.weekdays[0].short, "Mon");
  assert.equal(sun.weekdays[0].short, "Sun");
  assert.equal(mon.leading, 1, "1 Dec 2026 is a Tuesday");
  assert.equal(sun.leading, 2);
  assert.equal(mon.days.length, 31);
  assert.equal(M.monthGrid(2028, 2).days.length, 29);
  assert.equal(M.monthGrid(2027, 2).days.length, 28);
});

test("monthBounds and clampYear", () => {
  assert.deepEqual(M.monthBounds(2028, 2), { first: "2028-02-01", last: "2028-02-29" });
  assert.equal(M.clampYear(5), M.MIN_YEAR);
  assert.equal(M.clampYear(123456), M.MAX_YEAR);
  assert.equal(M.clampYear("1999"), 1999);
  assert.equal(M.clampYear("abc"), M.MIN_YEAR);
});

test("buildFeed groups by date, no selected-day option any more", () => {
  const feed = M.buildFeed([rec("journal", "2026-12-05", { order: 0 }), rec("journal", "2026-12-06", { order: 1 }), rec("journal", null, { order: 2 })]);
  assert.deepEqual(feed.groups.map((g) => g.date), ["2026-12-06", "2026-12-05"]);
  assert.equal(feed.attention.length, 1);
});
