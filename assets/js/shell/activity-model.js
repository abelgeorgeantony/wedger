/* activity-model.js — what the Activity page is made of, as plain data. Pure: no DOM, no storage, no engine calls.
 *
 * Activity is a record browser over every .journal, .timeclock and .timedot file. This module turns what the existing
 * readers return into ONE record shape, and holds the logic that needs to be right and testable:
 *
 *   readers      journal (from the engine's transactions), timeclock (parseTimeclock), timedot (parseTimedot)
 *   locators     the exact identity of a record inside its file's text, and how to re-find it if the text moved on
 *   filtering    format / file / date range / search, applied identically to the feed and to the calendar counts
 *   feed         date groups; real timestamps ordered, date-only records kept apart in a stable order
 *   calendar     month grid (respecting the week start), per-format counts, the activity fill scale
 *   range        the contiguous From..To interval the calendar selects and the Filters menu holds (one interval)
 *
 * Where the records come from (see also the report that accompanies this change):
 *   - journal    hledger-lib-wasm, through engine.transactions(): the engine is the authority on what a transaction is.
 *   - timeclock  Wedger's parseTimeclock. The engine can load a time file (engine.transactions is format-aware) but
 *   - timedot    its JSON gives hledger's SYNTHESISED transactions: no clock times, no per-record source line range, and
 *                a reader that stops at the first bad line. The browser needs times, source lines and the invalid or
 *                orphan lines kept visible, so these two still come from the parsers until the bridge exposes a
 *                source-level record API. Nothing here is guessed from formatted report output.
 *
 * Nothing here parses journals, reports on time or sums anything: the readers own that.
 */
import {
  isValidYmd, daysInMonth, weekdayOf, isoFromParts, addDaysIso, formatDateLong, shortClock, formatDuration,
} from "./time-format.js";
import { parseTimeclock } from "./timeclock.js";
import { parseTimedot } from "./timedot.js";
import { sessionHaystack, postingHaystack } from "./time-register.js";
import { textRev, journalMatchKey, sessionMatchKey, postingMatchKey } from "./record-identity.js";
import { resolveIncludePath } from "./paths.js";

/* ------------------------------------------------------------------ formats */
export const FORMATS = ["journal", "timeclock", "timedot"];
export const FORMAT_LABEL = { journal: "Journal", timeclock: "Timeclock", timedot: "Timedot" };
const FORMAT_RE = /\.(journal|hledger|timeclock|timedot)$/i;

/** "journal" | "timeclock" | "timedot", or null for anything Activity does not read (.csv, .rules, .prices). */
export function activityFormatOf(name) {
  const m = FORMAT_RE.exec(String(name ?? ""));
  if (!m) return null;
  const ext = m[1].toLowerCase();
  return ext === "hledger" ? "journal" : ext;
}

/* ----------------------------------------------------------------- helpers */
/** Years the calendar and picker support: Date helpers are defined from year 1 and the calendar runs 1000–9999. */
export const MIN_YEAR = 1000, MAX_YEAR = 9999;
export const clampYear = (y) => Math.min(MAX_YEAR, Math.max(MIN_YEAR, Math.trunc(Number(y)) || MIN_YEAR));

const isIsoDate = (s) => {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const y = +s.slice(0, 4);
  return y >= MIN_YEAR && y <= MAX_YEAR && isValidYmd(y, +s.slice(5, 7), +s.slice(8, 10));
};
const byFileThenOrder = (a, b) => a.file.localeCompare(b.file) || a.order - b.order;
const messagesAt = (model, lines) => {
  const want = new Set(lines.filter((n) => n != null));
  return model.diagnostics.filter((d) => d.severity !== "info" && want.has(d.line)).map((d) => d.message);
};

/** Makes the identity part of a locator: how to recognise the record again when the file's text has changed. */
function withMatch(records) {
  const total = new Map(), seen = new Map();
  const scopeKeyOf = (r) => `${r.locator.includedFrom ?? ""}\u0000${r.matchKey}`;
  for (const r of records) {
    const sk = scopeKeyOf(r);
    total.set(sk, (total.get(sk) ?? 0) + 1);
  }
  for (const r of records) {
    const sk = scopeKeyOf(r);
    const ordinal = seen.get(sk) ?? 0;
    seen.set(sk, ordinal + 1);
    r.locator.match = { key: r.matchKey, ordinal, total: total.get(sk) };
    delete r.matchKey;
  }
  return records;
}

/** Fields every record has; the readers fill in the rest. */
function base({ file, format, kind, id, order, rev, line = null, endLine = null, includedFrom = null }) {
  return {
    key: `${file}\u0000${format}\u0000${id}`, file, format, kind, order,
    date: null, endDate: null, timed: false, startSec: null, endSec: null,
    title: "", status: "ok", problems: [], detail: {}, haystack: "",
    locator: { file, format, kind, id: String(id), line, endLine, rev, ...(includedFrom ? { includedFrom } : {}), match: null },
    matchKey: "",
  };
}

/* ----------------------------------------------------------------- journal */
/** Where each transaction starts in the file's text (1-based line), or null when that can't be proven. */
export function locateJournalLines(text, txns) {
  const norm = String(text ?? "").replace(/\r\n?/g, "\n");
  const totalLines = norm ? norm.split("\n").length : 0;
  const lineAt = (offset) => { let n = 1; for (let i = norm.indexOf("\n"); i !== -1 && i < offset; i = norm.indexOf("\n", i + 1)) n++; return n; };
  const out = new Map(), groups = new Map();
  for (const t of txns) {
    // Bridge v4 provides exact 1-based inclusive sourceSpan directly from hledger's parser.
    const sp = t.sourceSpan;
    if (sp && Number.isInteger(sp.startLine) && Number.isInteger(sp.endLine) && sp.startLine >= 1 && sp.endLine >= sp.startLine && sp.startLine <= totalLines) {
      out.set(t, { line: sp.startLine, endLine: Math.min(sp.endLine, totalLines) });
      continue;
    }
    const needle = String(t.rawText ?? "").replace(/\r\n?/g, "\n").replace(/\s+$/, "");
    if (!needle) { out.set(t, null); continue; }
    if (!groups.has(needle)) groups.set(needle, []);
    groups.get(needle).push(t);
  }
  for (const [needle, list] of groups) {
    const found = [];
    for (let from = 0; ;) {
      const at = norm.indexOf(needle, from);
      if (at < 0) break;
      const end = at + needle.length;
      if ((at === 0 || norm[at - 1] === "\n") && (end === norm.length || norm[end] === "\n")) { found.push(at); from = end; } else from = at + 1;
    }
    // Only a proven one-to-one match gives a line: if the text holds more or fewer copies than the engine reported
    // (comments, includes, odd formatting) a line number would be a guess, so there is none.
    list.forEach((t, i) => out.set(t, found.length === list.length ? { line: lineAt(found[i]), endLine: lineAt(found[i]) + needle.split("\n").length - 1 } : null));
  }
  return out;
}

/**
 * @param txns  host.engine.transactions(...).data of THIS text
 * @returns {{ records: object[], skipped: number }}  `skipped` = transactions that come from included Activity-readable
 *   files (they are listed under their own file so counting them here would double-count them). Transactions included
 *   from non-Activity files (e.g. `.csv`) are retained under this journal so they are never silently dropped.
 */
export function readJournal(name, text, txns, rev = textRev(text), { workspaceFiles = null } = {}) {
  const kept = [];
  const ownForLines = [];
  let skipped = 0;

  for (const t of txns) {
    if (t.isGenerated) { skipped++; continue; }
    const rawSource = t.source && t.source !== "input" ? String(t.source).trim() : null;
    if (!rawSource) {
      kept.push({ t, includedFrom: null });
      ownForLines.push(t);
      continue;
    }
    const clean = rawSource.replaceAll("\\", "/").replace(/^(?:\.\/|\/)+/, "");
    if (clean === name) {
      kept.push({ t, includedFrom: null });
      ownForLines.push(t);
      continue;
    }
    let resolved = clean;
    if (workspaceFiles && !workspaceFiles.has(clean)) {
      const rel = resolveIncludePath(name, rawSource);
      if (rel.ok && workspaceFiles.has(rel.path)) resolved = rel.path;
    } else if (!workspaceFiles && !clean.includes("/") && name.includes("/")) {
      const rel = resolveIncludePath(name, rawSource);
      if (rel.ok) resolved = rel.path;
    }
    if (resolved === name) {
      kept.push({ t, includedFrom: null });
      ownForLines.push(t);
      continue;
    }
    const readable = activityFormatOf(resolved) != null;
    const present = workspaceFiles ? workspaceFiles.has(resolved) : true;
    if (readable && present) {
      skipped++;
    } else {
      kept.push({ t, includedFrom: resolved });
    }
  }

  const lines = locateJournalLines(text, ownForLines);
  const records = kept.map(({ t, includedFrom }, order) => {
    const id = t.id ?? order;
    const pos = includedFrom ? null : lines.get(t);
    const r = base({ file: name, format: "journal", kind: "transaction", id, order, rev, line: pos?.line ?? null, endLine: pos?.endLine ?? null, includedFrom });
    const postings = (t.postings ?? []).map((p) => ({ account: String(p.account ?? ""), amount: p.amount == null ? "" : String(p.amount) }));
    const date = String(t.date ?? "");
    r.date = isIsoDate(date) ? date : null;
    if (!r.date) r.problems.push(`The date “${date}” isn't a date Activity can place on the calendar.`);
    r.status = r.date ? "ok" : "problem";
    r.title = String(t.description ?? "").trim() || "(no description)";
    r.detail = { postings, hasDescription: !!String(t.description ?? "").trim(), ...(includedFrom ? { includedFrom } : {}) };
    r.haystack = [
      name, includedFrom ?? "", date, r.date ? formatDateLong(r.date) : "",
      t.code ?? "", t.description ?? "", t.comment ?? "", t.rawText ?? "",
      ...postings.map((p) => `${p.account} ${p.amount}`),
    ].filter(Boolean).join("\n");
    r.matchKey = journalMatchKey(t);
    return r;
  });
  return { records: withMatch(records), skipped };
}

/* --------------------------------------------------------------- timeclock */
export function readTimeclock(name, text, rev = textRev(text)) {
  const model = parseTimeclock(text);
  const records = [];
  let order = 0;
  for (const s of model.sessions) {
    const r = base({ file: name, format: "timeclock", kind: "session", id: s.id, order: order++, rev, line: s.line, endLine: Math.max(s.line, s.outEvent?.line ?? 0, ...s.inEvent.commentLines, ...(s.outEvent?.commentLines ?? [])) });
    const startDate = isIsoDate(s.start.date) ? s.start.date : null;
    const endDate = s.status === "closed" && s.end && isIsoDate(s.end.date) ? s.end.date : null;
    const crosses = !!(startDate && endDate && endDate !== startDate);
    r.date = startDate;
    r.endDate = crosses ? endDate : null;
    r.timed = s.start.secondsOfDay != null;
    r.startSec = s.start.secondsOfDay;
    r.endSec = s.status === "closed" ? s.end.secondsOfDay : null;
    r.title = s.account || "(no account)";
    r.status = !startDate ? "problem" : s.status === "open" ? "running" : s.status === "invalid" ? "problem" : s.problems.length ? "warn" : "ok";
    r.problems = messagesAt(model, [s.line, s.outEvent?.line]);
    if (!startDate && s.start.date && !r.problems.length) r.problems.push(`The date “${s.start.date}” isn't a date Activity can place on the calendar.`);
    r.detail = {
      account: s.account, description: s.description, comment: s.comment,
      running: s.status === "open", liveWall: s.status === "open" ? s.start.wall : null,
      seconds: s.status === "closed" ? s.durationSeconds : null, crossesMidnight: crosses,
    };
    r.haystack = `${name}\n${sessionHaystack(s)}`;
    r.matchKey = sessionMatchKey(s);
    records.push(r);
  }
  // Clock lines that never became a session (a clock-in without an account, an unmatched clock-out, a bad date or
  // time). They are real lines someone wrote, so they are listed as problems instead of vanishing.
  for (const ev of model.events) {
    if (ev.type === "ignored" || ev.sessionId != null) continue;
    const r = base({ file: name, format: "timeclock", kind: "event", id: ev.id, order: order++, rev, line: ev.line, endLine: Math.max(ev.line, ...ev.commentLines) });
    r.date = isIsoDate(ev.date) ? ev.date : null;
    r.timed = ev.secondsOfDay != null && !!r.date;
    r.startSec = r.timed ? ev.secondsOfDay : null;
    r.title = ev.account || (ev.type === "in" ? "Clock-in without an account" : "Clock-out");
    r.status = "problem";
    r.problems = messagesAt(model, [ev.line]);
    r.detail = { account: ev.account, description: ev.description, comment: ev.comment, running: false, orphan: ev.type === "out" ? "clock-out" : "clock-in", lineText: model.lines[ev.line - 1]?.text.trim() ?? "" };
    r.haystack = [name, ev.account, ev.description, ev.comment, ev.date, ev.dateText, "problem"].filter(Boolean).join("\n");
    r.matchKey = `event|${model.lines[ev.line - 1]?.text.trim() ?? ev.id}`;
    records.push(r);
  }
  return { records: withMatch(records), skipped: 0 };
}

/* ----------------------------------------------------------------- timedot */
export function readTimedot(name, text, rev = textRev(text)) {
  const model = parseTimedot(text);
  const dayById = new Map(model.days.map((d) => [d.id, d]));
  const records = model.postings.map((p, order) => {
    const day = dayById.get(p.dayId);
    const r = base({ file: name, format: "timedot", kind: "posting", id: p.id, order, rev, line: p.line, endLine: Math.max(p.line, ...p.commentLines) });
    const badAmount = !p.valid, badDate = !day?.valid || !isIsoDate(day?.date);
    r.date = badDate ? null : day.date;
    r.title = p.account || "(no account)";
    r.status = badAmount || badDate ? "problem" : "ok";
    r.problems = messagesAt(model, [p.line, badDate ? day?.line : null]);
    if (badDate && !r.problems.length) r.problems.push(`The day heading “${day?.dateText ?? ""}” isn't a date Activity can place on the calendar.`);
    r.detail = {
      account: p.account, raw: p.raw, notation: p.kind, comment: p.comment, dayDescription: day?.description ?? "",
      types: p.types.map((t) => ({ type: t.type, seconds: t.seconds })),
      seconds: badAmount || badDate ? null : p.seconds, badAmount, badDate,
    };
    r.haystack = `${name}\n${postingHaystack(p, day)}`;
    r.matchKey = postingMatchKey(p, day);
    return r;
  });
  return { records: withMatch(records), skipped: 0 };
}

/** Reads one file for Activity. `txns` is only used (and required) for journals. */
export function readFileRecords(name, text, { txns, rev, workspaceFiles = null } = {}) {
  const format = activityFormatOf(name);
  const r = rev ?? textRev(text);
  if (format === "journal") return readJournal(name, text, txns ?? [], r, { workspaceFiles });
  if (format === "timeclock") return readTimeclock(name, text, r);
  if (format === "timedot") return readTimedot(name, text, r);
  return { records: [], skipped: 0 };
}

/* ---------------------------------------------------------------- locators */
/**
 * Finds the record a locator meant among the file's CURRENT records.
 *   - same text revision: the id is authoritative (and its content is checked, never trusted blindly);
 *   - text changed: the record is recognised by what it says. It is found only if that is unambiguous: the same
 *     number of identical records as before. Otherwise there is no answer, and no guess.
 * @returns {{ ok: true, record, moved: boolean } | { ok: false, reason: "missing"|"ambiguous", message }}
 */
export function resolveLocator(locator, current) {
  const sameOrigin = (r) => (r.locator.includedFrom ?? "") === (locator.includedFrom ?? "");
  const sameRev = current.length > 0 && current[0].locator.rev === locator.rev;
  if (sameRev) {
    const hit = current.find((r) => r.locator.id === locator.id && sameOrigin(r));
    if (hit && hit.locator.match.key === locator.match.key) return { ok: true, record: hit, moved: false };
  }
  const same = current.filter((r) => sameOrigin(r) && r.locator.match.key === locator.match.key);
  if (!same.length) return { ok: false, reason: "missing", message: "That record is no longer in the file: it was changed or deleted after Activity last read it." };
  if (same.length !== locator.match.total) return { ok: false, reason: "ambiguous", message: "The file now holds a different number of identical records, so Activity can't tell which one you meant." };
  return { ok: true, record: same[Math.min(locator.match.ordinal, same.length - 1)], moved: true };
}

/* ---------------------------------------------------------------- filtering */
/**
 * The filters that apply, plus a plain-language list of what was left out and why (a From after To is ignored as a
 * pair, like in the file viewers).
 */
export function effectiveActivityFilters(raw = {}) {
  const f = { from: "", to: "", ...raw };
  const issues = [];
  for (const k of ["from", "to"]) if (f[k] && !isIsoDate(f[k])) { f[k] = ""; }
  if (f.from && f.to && f.from > f.to) { issues.push("The From date is after the To date, so neither date is applied."); f.from = f.to = ""; }
  return { f, issues };
}

/**
 * Format, file, date range and search — everything EXCEPT the selected calendar day. The calendar counts these records,
 * and the feed shows them (narrowed further by the selected day), so the two can never disagree.
 */
export function filterRecords(records, { excludedFormats = new Set(), excludedFiles = new Set(), from = "", to = "", compiled = null, query = "" } = {}) {
  const { f, issues } = effectiveActivityFilters({ from, to });
  const q = String(query ?? "").trim();
  if (q && compiled && !compiled.ok) return { records: [], issues, invalidSearch: true };
  const out = records.filter((r) => {
    if (excludedFormats.has(r.format) || excludedFiles.has(r.file)) return false;
    if (f.from || f.to) {
      if (!r.date) return false;                                   // an unreadable date can't be compared with a range
      const lastDate = r.endDate && r.endDate >= r.date ? r.endDate : r.date;
      if ((f.from && lastDate < f.from) || (f.to && r.date > f.to)) return false;
    }
    if (q && compiled && !compiled.test(r.haystack)) return false;
    return true;
  });
  return { records: out, issues, invalidSearch: false };
}

/**
 * iso date -> { journal, timeclock, timedot, total }: how many records of each format fall on that day. Every record is
 * counted once, under its own format, so the three numbers always add up to `total`. Records without a placeable date
 * are not on the calendar.
 */
export function countByDate(records) {
  const m = new Map();
  for (const r of records) {
    if (!r.date) continue;
    let c = m.get(r.date);
    if (!c) { c = { journal: 0, timeclock: 0, timedot: 0, total: 0 }; m.set(r.date, c); }
    c[r.format]++; c.total++;
  }
  return m;
}

/** The months (1–12) of `year` that have at least one record in a countByDate map. */
export function monthsWithRecords(counts, year) {
  const out = new Set(), prefix = `${String(year).padStart(4, "0")}-`;
  for (const iso of counts.keys()) if (iso.startsWith(prefix)) out.add(+iso.slice(5, 7));
  return out;
}

/* -------------------------------------------------------------------- feed */
/**
 * @param sort  "date-desc" | "date-asc"
 * @returns {{ groups: {date, timed: object[], untimed: object[], count: number}[], attention: object[] }}
 *   Inside a day, records with a real time come first in clock order (latest first when newest-first); records that
 *   only have a date come after, in file order. No time is ever invented for them. `attention` holds records whose
 *   date can't be read: they have no place in a calendar, so they are listed apart (a From/To filter leaves them out,
 *   because an unreadable date can't be compared with a range).
 */
export function buildFeed(records, { sort = "date-desc" } = {}) {
  const desc = sort !== "date-asc";
  const byDate = new Map(), attention = [];
  for (const r of records) {
    if (!r.date) { attention.push(r); continue; }
    if (!byDate.has(r.date)) byDate.set(r.date, []);
    byDate.get(r.date).push(r);
  }
  const dir = desc ? -1 : 1;
  const groups = [...byDate].sort((a, b) => dir * a[0].localeCompare(b[0])).map(([d, list]) => {
    const timed = list.filter((r) => r.timed).sort((a, b) => dir * (a.startSec - b.startSec) || byFileThenOrder(a, b));
    const untimed = list.filter((r) => !r.timed).sort(byFileThenOrder);
    return { date: d, timed, untimed, count: list.length };
  });
  return { groups, attention: attention.sort(byFileThenOrder) };
}

/** "09:00–10:30", "09:00 – now", "09:00", or "" for a record with no time. */
export function timeText(r) {
  if (!r.timed) return "";
  const start = shortClock(r.startSec);
  if (r.detail.running) return `${start} – now`;
  return r.endSec != null ? `${start}–${shortClock(r.endSec)}` : start;
}

/** The text a screen reader gets for a record's row. */
export function describeRecord(r) {
  const bits = [r.title, r.date ? formatDateLong(r.date) : "unreadable date"];
  if (r.timed) bits.push(timeText(r));
  else bits.push("time not recorded");
  if (r.format === "timeclock" && r.detail.seconds != null) bits.push(formatDuration(r.detail.seconds));
  if (r.format === "timedot" && r.detail.seconds != null) bits.push(formatDuration(r.detail.seconds));
  if (r.status === "problem") bits.push("has a problem");
  bits.push(`${r.file}, ${FORMAT_LABEL[r.format]}`);
  return bits.join(", ");
}

/* ---------------------------------------------------------------- calendar */
export function monthTitle(y, m) {
  const d = new Date(0);
  d.setUTCFullYear(y, m - 1, 1);
  return d.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
}

/** Moves a (year, month 1–12) by `delta` months across year boundaries. */
export function shiftMonth(y, m, delta) {
  const idx = y * 12 + (m - 1) + delta;
  return { year: Math.floor(idx / 12), month: (idx % 12 + 12) % 12 + 1 };
}

const DOW = [["Sun", "Sunday"], ["Mon", "Monday"], ["Tue", "Tuesday"], ["Wed", "Wednesday"], ["Thu", "Thursday"], ["Fri", "Friday"], ["Sat", "Saturday"]];

/**
 * The month as a calendar needs it: weekday headings in the user's order, how many empty cells come before the 1st,
 * and every day. Leap years and month lengths come from the same date helpers the time files use.
 */
export function monthGrid(year, month, weekStart = "monday") {
  const first = isoFromParts(year, month, 1);
  const startsOn = weekStart === "sunday" ? 0 : 1;
  const order = Array.from({ length: 7 }, (_, i) => (startsOn + i) % 7);
  const n = daysInMonth(year, month);
  return {
    year, month, title: monthTitle(year, month),
    weekdays: order.map((d) => ({ short: DOW[d][0], long: DOW[d][1], letter: DOW[d][1][0] })),
    leading: (weekdayOf(first) - startsOn + 7) % 7,
    days: Array.from({ length: n }, (_, i) => ({ iso: isoFromParts(year, month, i + 1), day: i + 1, weekday: weekdayOf(isoFromParts(year, month, i + 1)) })),
  };
}

/**
 * The count that counts as a "full" fill this month: the 80th percentile of the days that have records (never below
 * 4). One unusually busy day therefore can't squash every other day into an empty-looking fill; it just fills its cell
 * completely. The numbers printed in the cell stay exact either way.
 */
export function activityReference(monthTotals) {
  const v = [...monthTotals].filter((n) => n > 0).sort((a, b) => a - b);
  if (!v.length) return 4;
  return Math.max(4, v[Math.min(v.length - 1, Math.ceil(v.length * 0.8) - 1)]);
}

/** 0 for no records; otherwise 0.12–1 (the share of the cell's height) on a square-root scale, so 2 and 8 records differ clearly. */
export function activityFill(count, reference) {
  if (!(count > 0)) return 0;
  return +(0.12 + 0.88 * Math.sqrt(Math.min(1, count / reference))).toFixed(3);
}

/** 0 for no records, then 1 (quiet) to 4 (at or above the month's reference): the colour step of the fill. */
export function activityLevel(count, reference) {
  if (!(count > 0)) return 0;
  const ratio = count / reference;
  return ratio < 1 / 3 ? 1 : ratio < 2 / 3 ? 2 : ratio < 1 ? 3 : 4;
}

/* ------------------------------------------------------------------- range */
/**
 * The calendar's selection IS the Filters menu's From..To: one inclusive, contiguous interval, either end optional.
 * These helpers are the only place that interval is computed, so the calendar and the filter can't disagree.
 */
export const isIsoDateText = isIsoDate;

/** Two dates in either order -> { from, to } with from <= to. */
export const orderedRange = (a, b) => (a <= b ? { from: a, to: b } : { from: b, to: a });

/** Shift-click / Shift+Arrow: everything between the anchor and the target, inclusive. */
export const rangeBetween = (anchor, iso) => orderedRange(anchor ?? iso, iso);

/**
 * Ctrl/Cmd-click: grows the current interval just enough to include `iso`. With no interval, just that day. It can
 * never produce separate islands, because the filter can't represent them.
 */
export function growRange({ from = "", to = "" } = {}, iso) {
  if (!from && !to) return { from: iso, to: iso };
  const lo = from || to, hi = to || from;                       // a one-sided filter grows from its one end
  return { from: iso < lo ? iso : lo, to: iso > hi ? iso : hi };
}

/** Is `iso` inside the (possibly one-sided) interval? An empty interval contains nothing. */
export const inRange = (iso, { from = "", to = "" } = {}) => !!(from || to) && (!from || iso >= from) && (!to || iso <= to);

/** The first and last day of a month as ISO dates. */
export const monthBounds = (year, month) => ({ first: isoFromParts(year, month, 1), last: isoFromParts(year, month, daysInMonth(year, month)) });

/** "2026-11-03" moved by `n` days. Re-exported so the calendar's keyboard handling needs only this module. */
export const moveDay = (iso, n) => addDaysIso(iso, n);
