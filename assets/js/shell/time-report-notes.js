/* time-report-notes.js — what a reader must be told about a report hledger calculated from a .timeclock or .timedot file.
 *
 * Pure: text and the engine's load info in, a few plain sentences out. It calculates NOTHING about time: every figure in
 * the report comes from hledger. The only thing taken from Wedger's own parser is how many sessions were still running,
 * because hledger closes them silently and the reader should know their time is an estimate.
 */
import { parseTimeclock } from "./timeclock.js";

const AMOUNT_REPORTS = new Set(["balance", "register", "print", "printtext"]);

const offsetText = (minutes) => {
  const abs = Math.abs(minutes);
  return `UTC${minutes < 0 ? "−" : "+"}${Math.floor(abs / 60)}:${String(abs % 60).padStart(2, "0")}`;
};

/** "2026-11-27 15:45:12" -> "27 Nov 2026, 15:45" */
function clockText(asOf) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/.exec(String(asOf ?? ""));
  if (!m) return String(asOf ?? "");
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${Number(m[3])} ${months[Number(m[2]) - 1]} ${m[1]}, ${m[4]}:${m[5]}`;
}

/**
 * @param format  "timeclock" | "timedot"
 * @param text    the file text the report was run on
 * @param meta    engine.report's `meta`: { asOf?, utcOffsetMinutes?, deviceOffsetMinutes }
 * @param type    the report type ("balance", "register", ...)
 * @returns       [string] — in the order they should be read
 */
export function timeReportNotes(format, text, meta = {}, type = "") {
  const notes = [];

  if (format === "timeclock") {
    const running = parseTimeclock(text).sessions.filter((s) => s.status === "open").length;
    if (running && AMOUNT_REPORTS.has(type)) {
      notes.push(`Includes ${running} running ${running === 1 ? "session" : "sessions"}, counted up to ${meta.asOf ? clockText(meta.asOf) : "now"}. That time is an estimate and keeps growing until you clock out.`);
    }
  }

  const engine = meta.utcOffsetMinutes, device = meta.deviceOffsetMinutes;
  if (Number.isFinite(engine) && Number.isFinite(device) && engine !== device) {
    notes.push(`The engine's clock is ${offsetText(engine)} but this device is ${offsetText(device)}. Running sessions and relative dates such as date:today follow the engine's clock, so they can be off by ${Math.abs(device - engine)} minutes.`);
  }

  if (AMOUNT_REPORTS.has(type)) {
    notes.push(format === "timeclock"
      ? "Hours are in decimal hours. hledger rounds each session to 0.01 h, so very short sessions can show as 0 and totals add up the rounded sessions."
      : "Amounts are decimal hours. hledger rounds quantities written with a unit (such as 20m) to 0.01 h; dots and plain numbers are exact.");
  }
  return notes;
}
