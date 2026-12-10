/* format.js — dates, amounts and small text helpers. No DOM, no engine.
 *
 * The hledger engine already hands the UI formatted amount strings for
 * transactions ("-$45.00"). These helpers parse those strings back into
 * numbers (for summaries and filters), format hledger's structured amounts
 * for reports, and convert between a transaction's form fields and its text.
 */

const pad = (n) => String(n).padStart(2, "0");

/* ------------------------------------------------------------------ dates */
export const todayIso = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

function parseCalendarDate(iso) {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(String(iso ?? "").trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(0);
  dt.setFullYear(y, mo - 1, d);
  dt.setHours(0, 0, 0, 0);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
  return { y, m: mo, d, dt };
}

export function fmtDate(iso) {
  const p = parseCalendarDate(iso);
  if (!p) return String(iso ?? "");
  return p.dt.toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" });
}

export function fmtDateLong(iso) {
  const p = parseCalendarDate(iso);
  if (!p) return String(iso ?? "");
  return p.dt.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long", year: "numeric" });
}

/** { day: "02", weekday: "Fri" } for the date rail on a transaction row. Falls back to the raw text for odd dates. */
export function fmtDayParts(iso) {
  const p = parseCalendarDate(iso);
  if (!p) return { day: String(iso ?? ""), weekday: "" };
  return { day: pad(p.d), weekday: p.dt.toLocaleDateString("en-GB", { weekday: "short" }) };
}

export function monthLabel(iso, { short = false } = {}) {
  const m = /^(\d{4})-(\d{1,2})(?:-\d{1,2})?$/.exec(String(iso ?? "").trim());
  if (!m) return String(iso ?? "");
  const [y, mo] = [Number(m[1]), Number(m[2])];
  if (mo < 1 || mo > 12) return String(iso ?? "");
  const dt = new Date(0);
  dt.setFullYear(y, mo - 1, 1);
  return dt.toLocaleDateString("en-GB", { month: short ? "short" : "long", year: "numeric" });
}

/* ---------------------------------------------------------------- amounts */
const COMMODITY = String.raw`("[^"]+"|[^\d\s.,+\-()@;"]+)`;
const AMOUNT_RE = new RegExp(String.raw`^([-+])?\s*${COMMODITY}?\s*([-+])?\s*(\d[\d,]*(?:\.\d+)?|\.\d+)\s*${COMMODITY}?$`);

/**
 * "-$45.00" | "₹12,000.00" | "10 INFY" | "5 USD @ 83 INR"  ->
 * { value, commodity, side: "L"|"R", spaced, places }  (cost after "@" is ignored)
 */
export function parseAmountText(raw) {
  if (raw == null) return null;
  // Strip balance assertions (= / ==), cost (@ / @@), and hledger/Ledger lot annotations ({...}, [DATE], (NOTE)).
  const s = String(raw)
    .split(/\s+==?\*?\s+/)[0]
    .split(/\s+@@?\s+/)[0]
    .replace(/\s*\{\{?[^}]*\}\}?\s*/g, " ")
    .replace(/\s*\[[^\]]*\]\s*/g, " ")
    .replace(/\s*\([^)]*\)\s*/g, " ")
    .trim()
    .replace(/\s+/g, " ");
  if (!s) return null;
  // Allow space thousands separators ("1 000.00") and European decimal commas ("1.234,56", "10,50").
  let norm = s.replace(/(\d) (?=\d{3}(?:[ .,\s]|$))/g, "$1,");
  norm = norm.replace(/\b(\d{1,3}(?:\.\d{3})+),(\d+)\b/g, (_, intPart, dec) => `${intPart.replaceAll(".", ",")}.${dec}`);
  norm = norm.replace(/\b(\d+),(\d{1,2})\b(?![\d,.])/g, "$1.$2");
  const m = AMOUNT_RE.exec(norm);
  if (!m) return null;
  const neg = m[1] === "-" || m[3] === "-";
  const numText = m[4];
  const value = parseFloat(numText.replace(/,/g, "")) * (neg ? -1 : 1);
  if (!Number.isFinite(value)) return null;
  const left = m[2], right = m[5];
  const commodity = (left || right || "").replace(/^"|"$/g, "");
  const dot = numText.indexOf(".");
  const places = dot < 0 ? 0 : numText.length - dot - 1;
  const spaced = left
    ? /^[-+]?\s*(?:"[^"]+"|\S+)\s+\S/.test(norm) && /\s/.test(norm.slice(norm.indexOf(left) + left.length, norm.indexOf(left) + left.length + 1))
    : /\s/.test(norm.slice(norm.indexOf(numText) + numText.length, norm.indexOf(numText) + numText.length + 1));
  return { value, commodity, side: left ? "L" : "R", spaced: !!spaced && !!commodity, places };
}

/** True for "-5", "-$5", "$-5", "₹ -5.00", '"US-DOLLAR" -5' (ignores hyphens inside quoted commodities). */
export const isNegativeText = (s) => /^(?:"[^"]*"\s*|[^\d."'-]*)*-\s*(?:"[^"]*"\s*|[^\d."'-]*)*[\d.]/.test(String(s ?? "").trim());

/** Largest absolute amount in a transaction (engine strings), used for sorting and filtering. */
export function txnMaxAbs(txn) {
  let max = 0;
  for (const p of txn.postings ?? []) {
    for (const part of String(p.amount ?? "").split(/,\s+/)) {
      const a = parseAmountText(part);
      if (a) max = Math.max(max, Math.abs(a.value));
    }
  }
  return max;
}

/** The posting amount string with the largest magnitude, as the engine printed it (sign dropped). */
export function txnHeadline(txn) {
  let best = null, bestAbs = -1;
  for (const p of txn.postings ?? []) {
    for (const part of String(p.amount ?? "").split(/,\s+/)) {
      const a = parseAmountText(part);
      if (a && Math.abs(a.value) > bestAbs) { best = part; bestAbs = Math.abs(a.value); }
    }
  }
  if (!best) return "";
  return String(best).trim().replace(/^-\s*/, "").replace(/^("[^"]*"\s*|[^\d\s"-]+)-\s*/, "$1");
}

/**
 * Like txnHeadline, but keeps the sign: the posting with the largest magnitude, exactly as the engine printed it.
 * A scan aid for a transaction row, not a total (a transaction has no single total). "" when nothing parses.
 */
export function txnHeadlineSigned(txn) {
  let best = "", bestAbs = -1;
  for (const p of txn.postings ?? []) {
    for (const part of String(p.amount ?? "").split(/,\s+/)) {
      const a = parseAmountText(part);
      if (a && Math.abs(a.value) > bestAbs) { best = part.trim(); bestAbs = Math.abs(a.value); }
    }
  }
  return best;
}

const INDIAN_COMMODITIES = new Set(["₹", "INR", "Rs", "Rs."]);

/** grouping: "auto" | "indian" | "international" | "none" */
function groupingLocale(commodity, grouping) {
  if (grouping === "none") return null;
  if (grouping === "indian") return "en-IN";
  if (grouping === "international") return "en-US";
  return INDIAN_COMMODITIES.has(commodity) ? "en-IN" : "en-US";
}

export function formatNumber(value, places, commodity = "", grouping = "auto") {
  const locale = groupingLocale(commodity, grouping);
  const opts = { minimumFractionDigits: places, maximumFractionDigits: places, useGrouping: !!locale };
  return Math.abs(value).toLocaleString(locale ?? "en-US", opts);
}

/** Formats a number in the style captured by parseAmountText / amountFromHledger. */
export function formatMoney(value, style = {}, grouping = "auto") {
  const { commodity = "", side = "L", spaced = false, places = 2 } = style;
  const num = formatNumber(value, places, commodity, grouping);
  const sign = value < 0 && Number(num.replace(/[^\d]/g, "")) !== 0 ? "-" : "";
  if (!commodity) return `${sign}${num}`;
  const gap = spaced ? " " : "";
  return side === "R" ? `${sign}${num}${gap}${commodity}` : `${sign}${commodity}${gap}${num}`;
}

/** hledger's JSON amount -> { value, commodity, side, spaced, places } (exact: built from the mantissa). */
export function amountFromHledger(a) {
  if (!a || typeof a !== "object" || Array.isArray(a) || !("aquantity" in a)) return null;
  const q = a.aquantity ?? {};
  const places = Number.isInteger(q.decimalPlaces) ? q.decimalPlaces : 0;
  let value;
  const scale = places >= 0 && places <= 300 ? 10 ** places : Infinity;
  if (typeof q.decimalMantissa === "number" && Number.isFinite(q.decimalMantissa) && Number.isFinite(scale)) {
    value = q.decimalMantissa / scale;
  } else {
    value = Number(q.floatingPoint ?? 0);
  }
  const style = a.astyle ?? {};
  const asPrecision = typeof style.asprecision === "number" ? style.asprecision : (style.asprecision?.contents ?? null);
  const hardRound = style.asrounding === "HardRounding" || style.asrounding === "AllRounding";
  const displayPlaces = Number.isInteger(asPrecision)
    ? (hardRound ? asPrecision : Math.max(places, asPrecision))
    : places;
  return {
    value,
    // exact integer form (value = mantissa / 10^qplaces); lets sums stay exact instead of using floats
    mantissa: typeof q.decimalMantissa === "number" && Number.isSafeInteger(q.decimalMantissa) ? q.decimalMantissa : null,
    qplaces: places,
    commodity: a.acommodity ?? "",
    side: style.ascommodityside === "R" ? "R" : "L",
    spaced: !!style.ascommodityspaced,
    places: displayPlaces,
    hardRound,
  };
}

/* ----------------------------------------------- transaction <-> form text */
const TXN_HEAD = /^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2})(?:=\S+)?\s*(?:[*!]\s*)?(?:\(([^)]*)\)\s*)?(.*)$/;

/**
 * Reads ONE transaction's text into form fields. Used only by the
 * add/edit dialog to switch between its Form and Raw tabs; the engine is the
 * authority on what a valid transaction is.
 */
export function parseTxnText(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const first = lines.findIndex((l) => l.trim());
  if (first < 0) return null;
  const m = TXN_HEAD.exec(lines[first].trim());
  if (!m) return null;
  const date = m[1].replace(/[/.]/g, "-").split("-").map((p, i) => (i === 0 ? p : pad(p))).join("-");
  const postings = [];
  for (const line of lines.slice(first + 1)) {
    if (!/^\s+\S/.test(line) || /^\s*[;#]/.test(line)) continue;
    const body = line.replace(/\s;.*$/, "");
    const mm = /^\s+(\S.*?)(?:\s{2,}|\t+)(.+?)\s*$/.exec(body);
    postings.push(mm ? { account: mm[1].trim(), amountText: mm[2].trim() } : { account: body.trim(), amountText: "" });
  }
  return { date, description: m[3].split(/\s;/)[0].trim(), postings };
}

/** True when the text carries things the form can't show (comments, tags, status, code, secondary date). */
export function needsRawEditing(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  if (lines.some((l) => /;/.test(l) || /^\s*#/.test(l))) return true;
  const head = (lines.find((l) => l.trim()) ?? "").trim();
  if (/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}=\S+/.test(head)) return true;
  return /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:=\S+)?\s+(?:[*!]|\()/.test(head);
}

/** A bare number gets `defaultCommodity` in front (if one is configured); anything else is kept as typed. */
export function normalizeAmountInput(raw, defaultCommodity = "") {
  const s = String(raw ?? "").trim();
  if (defaultCommodity && /^[-+]?[\d,]*\.?\d+$/.test(s)) {
    const neg = s.startsWith("-");
    return `${neg ? "-" : ""}${defaultCommodity}${s.replace(/^[-+]/, "")}`;
  }
  return s;
}

/* hledger separates an account from its amount with TWO OR MORE spaces (or a tab).
 * A single space belongs to the account name. So the gap is a grammar rule;
 * the alignment column is only cosmetic and never wins over it. */
export const PREFERRED_AMOUNT_COLUMN = 32;
export const MIN_POSTING_SEPARATOR = 2;

/**
 * Form fields -> one transaction's text. Round-trips through parseTxnText for
 * every account length; throws (instead of handing the engine a glued
 * account+amount) if it ever would not.
 */
export function buildTransactionText({ date, description, postings }, defaultCommodity = "") {
  const entries = [];
  for (const p of postings ?? []) {
    const account = String(p?.account ?? "").trim().replace(/\s+/g, " ");
    const amount = normalizeAmountInput(p?.amountText, defaultCommodity);
    if (account || amount) entries.push({ account, amount });
  }
  const widest = entries.reduce((w, e) => (e.amount ? Math.max(w, e.account.length) : w), 0);
  const column = Math.max(PREFERRED_AMOUNT_COLUMN, widest + MIN_POSTING_SEPARATOR);
  const rows = entries.map(({ account, amount }) =>
    amount ? `    ${account}${" ".repeat(Math.max(MIN_POSTING_SEPARATOR, column - account.length))}${amount}` : `    ${account}`);
  const cleanDesc = String(description ?? "").trim();
  if (/[\r\n]/.test(cleanDesc)) throw new Error("The description must be on one line.");
  const text = [`${date} ${cleanDesc}`.trimEnd(), ...rows].join("\n");

  const back = parseTxnText(text);
  const ok = back && back.description === cleanDesc && back.postings.length === entries.length
    && entries.every((e, i) => back.postings[i].account === e.account && back.postings[i].amountText === e.amount);
  if (!ok) throw new Error("This transaction's text would not round-trip (check the description, accounts and amounts for stray ';' or blank accounts), so it was not sent to hledger.");
  return text;
}

