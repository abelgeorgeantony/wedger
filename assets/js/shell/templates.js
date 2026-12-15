/* templates.js — which starter templates a file type may use, and what they expand to. Pure (used by create-file.js).
 *
 * A template declares the extensions it is for in `types` ("*" = every type). Filtering is strict: a .timeclock or
 * .timedot file is only ever offered templates that name its extension (or "*"); journal templates never show up. */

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

export const usableFor = (template, ext) => (template.types ?? []).includes("*") || (template.types ?? []).includes(ext);

export const templatesFor = (templates, ext) => templates.filter((t) => usableFor(t, ext));

function formatCurrencyPrefix(sym) {
  return /^[A-Za-z]+$/.test(sym) ? `${sym} ` : sym;
}

export function resolveTemplate(template, year, commodity = "") {
  let text = template.content.replaceAll("{{year}}", String(year));
  const sym = String(commodity ?? "").trim();
  if (text.includes("{{currency}}")) {
    const resolved = sym || "$";
    text = text.replaceAll("{{currency}}", formatCurrencyPrefix(resolved));
  } else if (sym && sym !== "₹") {
    text = text.replaceAll("₹", formatCurrencyPrefix(sym));
  }
  return text;
}

/** The first few non-empty lines, for the card preview. */
export function previewOf(template, year, lines = 4, commodity = "") {
  const rows = resolveTemplate(template, year, commodity).split("\n").filter((l) => l.trim());
  return rows.length ? rows.slice(0, lines).join("\n") : "Empty file";
}
