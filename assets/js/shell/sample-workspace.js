/* sample-workspace.js — realistic multi-format sample files for first-time visitors.
 *
 * Pure content generator (`buildSampleWorkspace`) plus a non-destructive installer (`installSampleWorkspace`)
 * that creates missing sample files and opens `sample-finance.journal`.
 */
import { detectDefaultCurrency } from "./templates.js";
import { fileUri } from "./core.js";

const pad = (n) => String(n).padStart(2, "0");

/** Returns YYYY-MM-DD shifted by `daysOffset` calendar days from `now` (local time). */
function isoDaysAgo(now, daysOffset) {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysOffset);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Returns YYYY-MM-DD for `day` of the month `monthsAgo` before `now` (clamped safely to day 28, and never future). */
function isoMonthDay(now, monthsAgo, day) {
  const maxDay = monthsAgo === 0 ? Math.min(28, now.getDate()) : 28;
  const d = new Date(now.getFullYear(), now.getMonth() - monthsAgo, Math.min(maxDay, Math.max(1, day)));
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function money(sym, amount) {
  const prefix = /^[A-Za-z]+$/.test(sym) ? `${sym} ` : sym;
  return `${prefix}${amount}`;
}

export const SAMPLE_MAIN_FILE = "sample-finance.journal";

/**
 * Generates three valid, realistic sample files covering all major Wedger capabilities:
 *   - sample-finance.journal  (multi-month ledger, cleared/pending status, codes, tags, budget, investments & prices)
 *   - sample-work.timeclock   (completed clock-in/clock-out work sessions across the past week)
 *   - sample-week.timedot     (daily dot & letter-typed time blocks)
 */
export function buildSampleWorkspace({ currency = "", now = new Date() } = {}) {
  const sym = String(currency ?? "").trim() || detectDefaultCurrency();
  const m = (amt) => money(sym, amt);

  const journal = [
    "; Sample personal finance journal — explore Rendered & Raw views, Reports, and Activity.",
    "",
    `commodity ${m("1000.00")}`,
    "commodity 1000. VTI",
    "",
    "account assets:bank:checking",
    "account assets:bank:savings",
    "account assets:investments",
    "account liabilities:card",
    "account equity:opening",
    "account income:salary",
    "account expenses:rent",
    "account expenses:food:groceries",
    "account expenses:food:dining",
    "account expenses:utilities",
    "account expenses:transport",
    "",
    "~ monthly",
    `    expenses:rent                     ${m("1400.00")}`,
    `    expenses:food:groceries           ${m("450.00")}`,
    `    expenses:food:dining              ${m("180.00")}`,
    `    expenses:utilities                ${m("140.00")}`,
    "    assets:bank:checking",
    "",
    `P ${isoMonthDay(now, 2, 1)} VTI ${m("250.00")}`,
    `P ${isoMonthDay(now, 1, 1)} VTI ${m("262.50")}`,
    `P ${isoMonthDay(now, 0, 1)} VTI ${m("274.00")}`,
    "",
    `${isoMonthDay(now, 2, 1)} * Opening balances`,
    `    assets:bank:checking              ${m("4200.00")}`,
    `    assets:bank:savings               ${m("8500.00")}`,
    "    equity:opening",
    "",
    `${isoMonthDay(now, 2, 2)} * (ACH) Monthly salary  ; employer:acme`,
    `    assets:bank:checking              ${m("4600.00")}`,
    "    income:salary",
    "",
    `${isoMonthDay(now, 2, 3)} * Apartment rent  ; recurring:true`,
    `    expenses:rent                     ${m("1400.00")}`,
    "    assets:bank:checking",
    "",
    `${isoMonthDay(now, 2, 7)} * Green Valley Market  ; category:groceries`,
    `    expenses:food:groceries           ${m("142.80")}`,
    "    liabilities:card",
    "",
    `${isoMonthDay(now, 2, 12)} * Buy index ETF`,
    `    assets:investments                4 VTI @ ${m("250.00")}`,
    "    assets:bank:checking",
    "",
    `${isoMonthDay(now, 2, 18)} * Electric & fiber internet`,
    `    expenses:utilities                ${m("128.50")}`,
    "    assets:bank:checking",
    "",
    `${isoMonthDay(now, 1, 2)} * (ACH) Monthly salary  ; employer:acme`,
    `    assets:bank:checking              ${m("4600.00")}`,
    "    income:salary",
    "",
    `${isoMonthDay(now, 1, 3)} * Apartment rent  ; recurring:true`,
    `    expenses:rent                     ${m("1400.00")}`,
    "    assets:bank:checking",
    "",
    `${isoMonthDay(now, 1, 9)} * Neighborhood Co-op  ; category:groceries`,
    `    expenses:food:groceries           ${m("168.40")}`,
    "    liabilities:card",
    "",
    `${isoMonthDay(now, 1, 14)} * Dinner with friends  ; split:sam`,
    `    expenses:food:dining              ${m("64.00")}`,
    "    liabilities:card",
    "",
    `${isoMonthDay(now, 1, 16)} * Buy index ETF`,
    `    assets:investments                4 VTI @ ${m("262.50")}`,
    "    assets:bank:checking",
    "",
    `${isoMonthDay(now, 1, 22)} * Credit card autopay`,
    `    liabilities:card                  ${m("375.20")}`,
    "    assets:bank:checking",
    "",
    `${isoMonthDay(now, 0, 2)} * (ACH) Monthly salary  ; employer:acme`,
    `    assets:bank:checking              ${m("4600.00")}`,
    "    income:salary",
    "",
    `${isoMonthDay(now, 0, 3)} * Apartment rent  ; recurring:true`,
    `    expenses:rent                     ${m("1400.00")}`,
    "    assets:bank:checking",
    "",
    `${isoDaysAgo(now, 4)} * Weekly groceries`,
    `    expenses:food:groceries           ${m("118.25")}`,
    "    liabilities:card",
    "",
    `${isoDaysAgo(now, 2)} * Metro transit pass`,
    `    expenses:transport                ${m("48.00")}`,
    "    assets:bank:checking",
    "",
    `${isoDaysAgo(now, 1)} ! Morning coffee & pastries  ; pending:receipt`,
    `    expenses:food:dining              ${m("14.50")}`,
    "    liabilities:card",
    "",
  ].join("\n");

  const timeclock = [
    "; Sample timeclock log — clock in, edit sessions, or run Balance reports.",
    `i ${isoDaysAgo(now, 4)} 09:05:00 work:product:api  Sprint planning and schema design`,
    `o ${isoDaysAgo(now, 4)} 11:35:00`,
    `i ${isoDaysAgo(now, 4)} 13:15:00 client:northwind  Integration review`,
    `o ${isoDaysAgo(now, 4)} 15:45:00`,
    `i ${isoDaysAgo(now, 2)} 09:30:00 work:product:ui  Register layout polish`,
    `o ${isoDaysAgo(now, 2)} 12:15:00`,
    `i ${isoDaysAgo(now, 1)} 10:00:00 work:product:api  Write regression tests`,
    `o ${isoDaysAgo(now, 1)} 12:30:00`,
    `i ${isoDaysAgo(now, 1)} 14:00:00 client:northwind  Release walkthrough`,
    `o ${isoDaysAgo(now, 1)} 15:30:00`,
    "",
  ].join("\n");

  const timedot = [
    "; Sample timedot sheet — each dot or letter is 15 minutes.",
    `${isoDaysAgo(now, 3)} Deep work day`,
    "work:product:api    .... .... ..",
    "work:review         ..  ; PR reviews",
    "admin:email         ..",
    "",
    `${isoDaysAgo(now, 2)} Client & design`,
    "client:northwind    .... ....",
    "work:product:ui     ccer  ; coding and review",
    "",
    `${isoDaysAgo(now, 1)} Wrap-up`,
    "work:product:api    .... ..",
    "admin:planning      ....",
    "",
  ].join("\n");

  return [
    { name: SAMPLE_MAIN_FILE, content: journal },
    { name: "sample-work.timeclock", content: timeclock },
    { name: "sample-week.timedot", content: timedot },
  ];
}

/**
 * Installs any missing sample files into `host.files` without overwriting existing user files,
 * then opens `sample-finance.journal`.
 */
export async function installSampleWorkspace(host, { now = new Date() } = {}) {
  const currency = host.settings.get("defaultCommodity") || detectDefaultCurrency();
  const sampleFiles = buildSampleWorkspace({ currency, now });
  const created = [];
  for (const f of sampleFiles) {
    if (!host.files.exists(f.name)) {
      host.files.create(f.name, f.content);
      created.push(f.name);
    }
  }
  await host.open(fileUri(SAMPLE_MAIN_FILE));
  if (created.length) {
    host.notify(`Created ${created.length} sample ${created.length === 1 ? "file" : "files"} to explore.`, "ok");
  } else {
    host.notify("Opened existing sample workspace.", "info");
  }
  return created;
}
