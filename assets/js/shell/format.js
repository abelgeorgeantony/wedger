/* format.js — dates, amounts and small text helpers. No DOM, no engine.
 *
 * The hledger engine already hands the UI formatted amount strings for
 * transactions ("-$45.00"). These helpers parse those strings back into
 * numbers (for summaries and filters), format hledger's structured amounts
 * for reports, and convert between a transaction's form fields and its text.
 */

const pad = (n) => String(n).padStart(2, "0");

const EURO_REGIONS = new Set([
  "AT", "BE", "CY", "DE", "EE", "ES", "FI", "FR", "GR", "HR",
  "IE", "IT", "LT", "LU", "LV", "MT", "NL", "PT", "SI", "SK",
]);

/** Best-effort default currency symbol from a BCP-47 locale (e.g. en-IN -> ₹, de-DE -> €, en-GB -> £, else $). */
export function detectDefaultCurrency(locale = globalThis.navigator?.language) {
  const tag = String(locale ?? "").trim();
  if (!tag) return "$";
  const parts = tag.split(/[-_]/);
  const lang = parts[0]?.toLowerCase() ?? "";
  const region = parts.slice(1).find((p) => /^[A-Za-z]{2}$/.test(p))?.toUpperCase() ?? "";
  if (region === "IN") return "₹";
  if (region === "GB" || region === "UK") return "£";
  if (region === "JP" || lang === "ja") return "¥";
  if (EURO_REGIONS.has(region)) return "€";
  if (region === "CH") return "CHF";
  return "$";
}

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

/** Splits a comma-separated multi-commodity amount string (e.g. "$10, €5") without breaking quoted commodities. */
export function splitPostingAmounts(raw) {
  const s = String(raw ?? "");
  const out = [];
  let inQuote = false, start = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') { inQuote = !inQuote; continue; }
    if (!inQuote && ch === "," && i + 1 < s.length && /\s/.test(s[i + 1])) {
      out.push(s.slice(start, i));
      while (i + 1 < s.length && /\s/.test(s[i + 1])) i++;
      start = i + 1;
    }
  }
  out.push(s.slice(start));
  return out;
}

/** True when an amount string contains a cost/price clause (@ / @@) outside double quotes. */
export function hasCostClause(raw) {
  const s = String(raw ?? "");
  let inQuote = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') { inQuote = !inQuote; continue; }
    if (!inQuote && ch === "@") return true;
  }
  return false;
}

/** Strips balance assertions (= / ==), cost clauses (@ / @@), and lot annotations ({...}, [...], (...)) outside double quotes. */
function stripAmountAnnotations(raw) {
  const s = String(raw ?? "").trim();
  if (!s) return "";
  // Assertion-only posting ("= 100", "==* $50") has no posting amount.
  if (s[0] === "=") return "";
  let out = "";
  let inQuote = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === '"') { inQuote = !inQuote; out += ch; continue; }
    if (inQuote) { out += ch; continue; }
    // Cost (@ / @@) or balance assertion (= / == / ==*) outside quotes (glued or spaced, e.g. "100@$2", "10 EUR @$1.20", "$50=$100").
    if (ch === "@" || ch === "=") break;
    // Lot price/date/note annotations outside quotes: {price}, {{total}}, [date], (note)
    if (ch === "{" || ch === "[" || ch === "(") {
      const close = ch === "{" ? "}" : ch === "[" ? "]" : ")";
      let depth = 1;
      i++;
      while (i < s.length && depth > 0) {
        if (s[i] === '"') {
          i++;
          while (i < s.length && s[i] !== '"') i++;
        } else if (s[i] === ch) depth++;
        else if (s[i] === close) depth--;
        if (depth > 0) i++;
      }
      out += " ";
      continue;
    }
    out += ch;
  }
  return out.trim().replace(/\s+/g, " ");
}

/**
 * "-$45.00" | "₹12,000.00" | "10 INFY" | "5 USD @ 83 INR"  ->
 * { value, commodity, side: "L"|"R", spaced, places }  (cost after "@" is ignored)
 */
export function parseAmountText(raw) {
  if (raw == null) return null;
  const s = stripAmountAnnotations(raw);
  if (!s) return null;
  // Allow space thousands separators ("1 000.00", "1 000€") and European decimal commas ("1.234,56", "10,50", "0,0001").
  let norm = s.replace(/(\d) (?=\d{3}(?!\d))/g, "$1,");
  norm = norm.replace(/\b(\d{1,3}(?:\.\d{3})+),(\d+)\b/g, (_, intPart, dec) => `${intPart.replaceAll(".", ",")}.${dec}`);
  if (!norm.includes(".")) {
    const commas = (norm.match(/,/g) || []).length;
    if (commas === 1) {
      norm = norm.replace(/\b(\d+),(\d+)\b/g, (full, intPart, frac) =>
        (frac.length !== 3 || intPart === "0") ? `${intPart}.${frac}` : full);
    }
  }
  const m = AMOUNT_RE.exec(norm);
  if (!m) return null;
  if (m[1] && m[3]) return null;          // reject double signs like "--5" or "+-5"
  const left = m[2], right = m[5];
  if (left && right) return null;         // reject double commodities like "foo 10 bar"
  const neg = m[1] === "-" || m[3] === "-";
  const numText = m[4];
  const value = parseFloat(numText.replace(/,/g, "")) * (neg ? -1 : 1);
  if (!Number.isFinite(value)) return null;
  const commodity = (left || right || "").replace(/^"|"$/g, "");
  const dot = numText.indexOf(".");
  const places = dot < 0 ? 0 : numText.length - dot - 1;
  const spaced = left
    ? /^[-+]?\s*(?:"[^"]+"|\S+)\s+\S/.test(norm) && /\s/.test(norm.slice(norm.indexOf(left) + left.length, norm.indexOf(left) + left.length + 1))
    : /\s/.test(norm.slice(norm.indexOf(numText) + numText.length, norm.indexOf(numText) + numText.length + 1));
  return { value, commodity, side: left ? "L" : "R", spaced: !!spaced && !!commodity, places };
}

/** True for "-5", "-$5", "$-5", "₹ -5.00", '"US-DOLLAR" -5' (O(n), ignores hyphens inside quoted commodities and words). */
export function isNegativeText(s) {
  const stripped = String(s ?? "").trim().replace(/"[^"]*"/g, " ");
  const m = /^([^\d.-]*)-(\s*[^\d.-]*(?:\d|\.\d))/.exec(stripped);
  if (!m) return false;
  return !m[1] || !/[A-Za-z0-9_]$/.test(m[1]);
}

/** Largest absolute amount in a transaction (engine strings), used for sorting and filtering. */
export function txnMaxAbs(txn) {
  let max = 0;
  for (const p of txn.postings ?? []) {
    for (const part of splitPostingAmounts(p.amount ?? "")) {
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
    for (const part of splitPostingAmounts(p.amount ?? "")) {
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
    for (const part of splitPostingAmounts(p.amount ?? "")) {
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

const MAX_LOCALE_FRACTION_DIGITS = 20;

export function formatNumber(value, places, commodity = "", grouping = "auto") {
  const locale = groupingLocale(commodity, grouping);
  const safePlaces = Number.isInteger(places)
    ? Math.min(MAX_LOCALE_FRACTION_DIGITS, Math.max(0, places))
    : 0;
  const opts = { minimumFractionDigits: safePlaces, maximumFractionDigits: safePlaces, useGrouping: !!locale };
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
const TXN_HEAD = /^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2})(?:=\S+)?(?:(?:\s+(?:([*!])(?=\s|\([^)]*\)|;|$)\s*)?(?:\(([^)]*)\)\s*)?(.*))|\s*)$/;

/**
 * Reads ONE transaction's text into form fields. Used only by the
 * add/edit dialog to switch between its Form and Raw tabs; the engine is the
 * authority on what a valid transaction is.
 */
export function parseTxnText(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  // Skip leading blank lines and leading comment lines before the transaction header.
  const first = lines.findIndex((l) => {
    const t = l.trim();
    return t && !/^[;#]/.test(t) && !l.startsWith("*");
  });
  if (first < 0) return null;
  const m = TXN_HEAD.exec(lines[first].trim());
  if (!m) return null;
  const date = m[1].replace(/[/.]/g, "-").split("-").map((p, i) => (i === 0 ? p : pad(p))).join("-");
  if (!parseCalendarDate(date)) return null;
  const postings = [];
  for (const line of lines.slice(first + 1)) {
    if (!line.trim()) continue;
    if (/^\s*[;#]/.test(line) || line.startsWith("*")) continue;
    // A second non-indented, non-comment line means multiple transactions (never merge them into one).
    if (!/^\s+\S/.test(line)) return null;
    const body = line.replace(/\s;.*$/, "");
    const mm = /^\s+(\S.*?)(?:\s{2,}|\t+)(.+?)\s*$/.exec(body);
    postings.push(mm ? { account: mm[1].trim(), amountText: mm[2].trim() } : { account: body.trim(), amountText: "" });
  }
  const rest = m[4] ?? "";
  const semi = rest.indexOf(";");
  const description = (semi < 0 ? rest : rest.slice(0, semi)).trim();
  const comment = semi < 0 ? "" : rest.slice(semi + 1).trim();
  return { date, status: m[2] ?? "", code: m[3] ?? "", description, comment, postings };
}

/**
 * Prepares a raw-mode transaction duplicate:
 *  - Skips blank lines and leading `;` / `#` / `*` comment lines to find the transaction header line.
 *  - Replaces the primary date with `nextDate` and drops any stale `=date2` secondary date.
 *  - Clears any `*` or `!` status marker on the header line (matching Form-mode duplication).
 *  - Preserves all comments, codes, descriptions, postings, and original line endings.
 */
export function prepareRawDuplicate(sourceText, nextDate = todayIso()) {
  const src = String(sourceText ?? "");
  const parts = src.split(/(\r\n|\n|\r)/);
  const HEADER_RE = /^(\s*)(\d{4}[-/.]\d{1,2}[-/.]\d{1,2})(?:=\d{4}[-/.]\d{1,2}[-/.]\d{1,2})?(?:([ \t]+)([*!])(?=[ \t]|\([^)]*\)|;|$))?(.*)$/;
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i];
    if (!line.trim() || /^\s*[;#]/.test(line) || /^\*/.test(line)) continue;
    const m = HEADER_RE.exec(line);
    if (!m) break;
    const [, indent, , wsBeforeStatus, status, rest] = m;
    const needSpace = Boolean(status && rest && !/^[ \t]/.test(rest));
    parts[i] = status
      ? `${indent}${nextDate}${needSpace ? wsBeforeStatus : ""}${rest}`
      : `${indent}${nextDate}${wsBeforeStatus ?? ""}${rest}`;
    break;
  }
  return parts.join("");
}

/**
 * True when the text carries things Form mode can't keep (leading/multiline/posting comments,
 * `#` comments, Org headings, posting-level status marks, transaction codes, secondary dates,
 * or multiple transactions). Transaction-level status (`*` / `!`) and a single inline header
 * comment (`; ...`) ARE supported in Form mode.
 */
export function needsRawEditing(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  if (lines.some((l) => /^\s*#/.test(l) || l.startsWith("*"))) return true;
  const first = lines.findIndex((l) => l.trim());
  if (first < 0) return false;
  if (/^\s*;/.test(lines[first])) return true;
  if (/^\s/.test(lines[first])) return true;
  const restLines = lines.slice(first + 1);
  if (restLines.some((l) => l.trim() && !/^\s/.test(l))) return true;
  if (restLines.some((l) => /;/.test(l) || /^\s+[*!](?:\s|$)/.test(l))) return true;
  const head = lines[first].trim();
  if (/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}=\S+/.test(head)) return true;
  if (/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\s+(?:[*!]\s*)?\([^)]*\)/.test(head)) return true;
  return false;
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

const BARE_NUMBER_RE = /^[-+]?(?:\d[\d,]*(?:\.\d*)?|\.\d+)$/;
const SYMBOL_COMMODITY_RE = /^[^\p{L}\p{N}\s"]+$/u;
const NEEDS_QUOTES_RE = /[\s\d.,+\-()@;="{}[\]]/;

/** True when `raw` is a plain signed/unsigned number without a commodity or annotation. */
export const isBareNumber = (raw) => BARE_NUMBER_RE.test(String(raw ?? "").trim());

/** Wraps a commodity in double quotes when hledger grammar requires it (spaces, digits, punctuation). */
export function quoteCommodityIfNeeded(commodity) {
  const c = String(commodity ?? "").trim().replace(/^"|"$/g, "");
  if (!c) return "";
  if (SYMBOL_COMMODITY_RE.test(c) && !/[+\-()@;="{}[\].,]/.test(c)) return c;
  return NEEDS_QUOTES_RE.test(c) ? `"${c.replace(/"/g, "")}"` : c;
}

/**
 * Inspects in-memory journal transactions to discover commodities, their frequency,
 * and their observed formatting styles ({ side: "L"|"R", spaced, places }).
 */
export function extractJournalCommodities(txns = [], fallbackDefault = "") {
  const counts = new Map();
  const styles = new Map();
  for (const t of txns ?? []) {
    for (const p of t?.postings ?? []) {
      for (const part of splitPostingAmounts(p?.amount ?? "")) {
        const parsed = parseAmountText(part);
        if (!parsed || !parsed.commodity) continue;
        const c = parsed.commodity;
        counts.set(c, (counts.get(c) ?? 0) + 1);
        const prev = styles.get(c);
        if (!prev) styles.set(c, { side: parsed.side, spaced: parsed.spaced, places: parsed.places });
        else if (parsed.places > prev.places) prev.places = parsed.places;
      }
    }
  }
  const list = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([c]) => c);
  const cleanFallback = String(fallbackDefault ?? "").trim().replace(/^"|"$/g, "");
  if (cleanFallback && !list.includes(cleanFallback)) list.push(cleanFallback);
  const defaultCommodity = cleanFallback || list[0] || "";
  return { list, defaultCommodity, styles };
}

/**
 * Splits a plain single-commodity amount ("-$45.00", "50.00 EUR", "₹ 1,240.00") into
 * { commodity, amount, style } for the form's currency selector + amount field.
 * Complex amounts with costs (@/@@), assertions (=), or lot annotations stay verbatim with commodity "".
 */
export function splitSimpleAmount(amountText) {
  const s = String(amountText ?? "").trim();
  if (!s) return { commodity: "", amount: "", style: null };
  if (/[@={}[\]()]/.test(s.replace(/"[^"]*"/g, ""))) return { commodity: "", amount: s, style: null };
  const m = AMOUNT_RE.exec(s);
  if (!m) return { commodity: "", amount: s, style: null };
  const left = m[2], right = m[5];
  if (left && right) return { commodity: "", amount: s, style: null };
  const commodity = (left || right || "").replace(/^"|"$/g, "");
  if (!commodity) return { commodity: "", amount: s, style: null };
  const neg = m[1] === "-" || m[3] === "-";
  const numText = m[4];
  const dot = numText.indexOf(".");
  const places = dot < 0 ? 0 : numText.length - dot - 1;
  const spaced = left
    ? /^[-+]?\s*(?:"[^"]+"|\S+)\s+\S/.test(s) && /\s/.test(s.slice(s.indexOf(left) + left.length, s.indexOf(left) + left.length + 1))
    : /\s/.test(s.slice(s.indexOf(numText) + numText.length, s.indexOf(numText) + numText.length + 1));
  return {
    commodity,
    amount: `${neg ? "-" : ""}${numText}`,
    style: { side: left ? "L" : "R", spaced: !!spaced, places },
  };
}

/**
 * Combines a posting's amount input with its selected commodity, honouring observed journal
 * style (prefix/suffix, spacing) and auto-quoting. If the user already typed a commodity or
 * annotation in `amountInput`, it is kept verbatim without double-prefixing.
 */
export function composePostingAmount(amountInput, commodity = "", styles = null) {
  const s = String(amountInput ?? "").trim();
  if (!s) return "";
  if (!BARE_NUMBER_RE.test(s)) return s;
  const cleanComm = String(commodity ?? "").trim().replace(/^"|"$/g, "");
  if (!cleanComm) return s;
  const neg = s.startsWith("-") ? "-" : "";
  const unsigned = s.replace(/^[-+]/, "");
  const observed = styles?.get?.(cleanComm);
  const isSymbol = SYMBOL_COMMODITY_RE.test(cleanComm);
  const side = observed ? observed.side : (isSymbol ? "L" : "R");
  const spaced = observed ? observed.spaced : !isSymbol;
  const quoted = quoteCommodityIfNeeded(cleanComm);
  const gap = spaced ? " " : "";
  return side === "R" ? `${neg}${unsigned}${gap}${quoted}` : `${neg}${quoted}${gap}${unsigned}`;
}

/**
 * Safe arithmetic evaluator for amount inputs (+, -, *, /, parentheses).
 * Returns { ok, value, isExpr } where `isExpr` is true only when an operator or parens are present.
 */
export function evaluateMathExpr(input) {
  const raw = String(input ?? "").trim();
  if (!raw) return { ok: false, value: null, isExpr: false };
  const stripped = raw.replace(/(\d),(?=(?:\d{2,3},)*\d{3}(?:[^\d]|$))/g, "$1");
  if (/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(stripped)) {
    const value = Number(stripped);
    return Number.isFinite(value) ? { ok: true, value, isExpr: false } : { ok: false, value: null, isExpr: false };
  }
  if (!/^[\d.+\-*/()\s]+$/.test(stripped)) return { ok: false, value: null, isExpr: false };
  const tokens = stripped.match(/\d+(?:\.\d*)?|\.\d+|[+\-*/()]/g);
  if (!tokens || tokens.join("") !== stripped.replace(/\s+/g, "")) return { ok: false, value: null, isExpr: false };
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];
  function parseExpr() {
    let val = parseTerm();
    while (peek() === "+" || peek() === "-") {
      const op = next(), rhs = parseTerm();
      val = op === "+" ? val + rhs : val - rhs;
    }
    return val;
  }
  function parseTerm() {
    let val = parseFactor();
    while (peek() === "*" || peek() === "/") {
      const op = next(), rhs = parseFactor();
      if (op === "/" && rhs === 0) throw new Error("Division by zero");
      val = op === "*" ? val * rhs : val / rhs;
    }
    return val;
  }
  function parseFactor() {
    const t = peek();
    if (t === "+") { next(); return parseFactor(); }
    if (t === "-") { next(); return -parseFactor(); }
    if (t === "(") {
      next();
      const val = parseExpr();
      if (next() !== ")") throw new Error("Unclosed paren");
      return val;
    }
    if (t != null && /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(t)) { next(); return Number(t); }
    throw new Error("Unexpected token");
  }
  try {
    const value = parseExpr();
    if (pos !== tokens.length || !Number.isFinite(value)) return { ok: false, value: null, isExpr: true };
    return { ok: true, value, isExpr: true };
  } catch {
    return { ok: false, value: null, isExpr: true };
  }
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
export function buildTransactionText({ date, status = "", description, comment = "", postings }, defaultCommodity = "") {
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
  const cleanStatus = String(status ?? "").trim();
  if (cleanStatus && cleanStatus !== "*" && cleanStatus !== "!") {
    throw new Error("Transaction status must be unmarked, cleared (*), or pending (!).");
  }
  const cleanDesc = String(description ?? "").trim();
  if (/[\r\n]/.test(cleanDesc)) throw new Error("The description must be on one line.");
  if (/;/.test(cleanDesc)) throw new Error("Descriptions can't contain ';' in Form mode (hledger treats ';' as a comment). Put comments or tags in the Note / tags field, or switch to Raw text.");
  if (/^[*!](?:\s|\([^)]*\)|;|$)/.test(cleanDesc) || /^\([^)]*\)/.test(cleanDesc)) throw new Error("Descriptions can't start with '*', '!', or '(code)' in Form mode (hledger treats those as status marks or codes). Use the Status selector or switch to Raw text.");
  const cleanComment = String(comment ?? "").trim();
  if (/[\r\n]/.test(cleanComment)) throw new Error("Notes / tags must be on one line in Form mode. Switch to Raw text for multi-line comments.");

  const headParts = [date];
  if (cleanStatus) headParts.push(cleanStatus);
  if (cleanDesc) headParts.push(cleanDesc);
  let head = headParts.join(" ");
  if (cleanComment) head += `  ; ${cleanComment}`;
  const text = [head, ...rows].join("\n");

  const back = parseTxnText(text);
  const ok = back && back.date === date && back.status === cleanStatus && back.description === cleanDesc && back.comment === cleanComment
    && back.postings.length === entries.length
    && entries.every((e, i) => back.postings[i].account === e.account && back.postings[i].amountText === e.amount);
  if (!ok) throw new Error("This transaction's text would not round-trip (check the description, accounts and amounts for stray ';' or blank accounts), so it was not sent to hledger.");
  return text;
}

