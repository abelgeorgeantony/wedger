/* report-model.js — turns raw hledger report JSON into a small display model.
 *
 * Model kinds (any of them may carry `notes: [string]`, shown under the report):
 *   { kind: "tree",  sections: [{ title, nodes, total }] , total }
 *   { kind: "table", columns: [string], align: ["left"|"right"], rows: [[string]] }
 *   { kind: "text",  text }
 *   { kind: "empty", message }
 *
 * Amounts are formatted from hledger's exact mantissa (not floating point).
 * Pure data in, pure data out: the DOM lives in report-view.js.
 */
import { amountFromHledger, formatMoney } from "./format.js";

const payloadOf = (result) => (result && typeof result === "object" && "data" in result ? result.data : result);

/* --------------------------------------------------------------- amounts */
/** hledger amount list -> [{value, commodity, side, spaced, places}] */
export const amountsOf = (list) => (Array.isArray(list) ? list.map(amountFromHledger).filter(Boolean) : []);

/**
 * Sums amounts per commodity (never across commodities), keeping the first style seen for each.
 * Exact: uses hledger's integer mantissas (BigInt), so there is no floating-point drift. This only
 * gives a PARENT account in a tree the total of its listed children; statement totals and the Net
 * line always come from hledger itself.
 */
function sumAmounts(lists) {
  const acc = new Map();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const a of list) {
      let cur = acc.get(a.commodity);
      if (!cur) { cur = { style: a, big: 0n, places: a.qplaces ?? 0, exact: true, approx: 0 }; acc.set(a.commodity, cur); }
      cur.approx += a.value;
      if (a.mantissa == null) { cur.exact = false; continue; }
      const ap = a.qplaces ?? 0;
      if (ap > cur.places) { cur.big *= 10n ** BigInt(ap - cur.places); cur.places = ap; }
      cur.big += BigInt(a.mantissa) * 10n ** BigInt(cur.places - ap);
    }
  }
  return [...acc.values()].map((c) => {
    const mantissa = !c.exact ? null
      : (c.big >= -9007199254740991n && c.big <= 9007199254740991n ? Number(c.big) : c.big.toString());
    return {
      ...c.style,
      value: c.exact ? Number(c.big) / 10 ** c.places : c.approx,
      places: c.style.hardRound ? c.style.places : Math.max(c.style.places, c.places),
      mantissa,
      qplaces: c.places,
    };
  });
}

export function formatAmounts(list, grouping = "auto") {
  if (!list.length) return "";
  return list.map((a) => formatMoney(a.value, a, grouping)).join(", ");
}

/** One formatted string per commodity (so a multi-commodity amount can be stacked, never merged). */
export const formatAmountLines = (list, grouping = "auto") => list.map((a) => formatMoney(a.value, a, grouping));

/* ----------------------------------------------------------------- trees */
/**
 * rows: [{ name: "assets:bank", amounts: [Amount] }] -> nested nodes.
 * hledger flat-mode rows carry exclusive balances, so any parent with children sums its own
 * direct postings (if any) together with its children's inclusive balances.
 */
export function buildTree(rows) {
  const roots = [];
  const index = new Map();
  for (const row of rows) {
    const parts = String(row.name ?? "").split(":").filter(Boolean);
    if (!parts.length) continue;
    let level = roots, path = "";
    parts.forEach((part, i) => {
      path = path ? `${path}:${part}` : part;
      let node = index.get(path);
      if (!node) {
        node = { name: part, full: path, amounts: null, children: [] };
        index.set(path, node);
        level.push(node);
      }
      if (i === parts.length - 1) node.amounts = node.amounts ? sumAmounts([node.amounts, row.amounts]) : row.amounts;
      level = node.children;
    });
  }
  const fill = (node) => {
    node.children.forEach(fill);
    if (node.children.length) {
      const parts = node.amounts ? [node.amounts, ...node.children.map((c) => c.amounts)] : node.children.map((c) => c.amounts);
      node.amounts = sumAmounts(parts);
    } else if (node.amounts == null) {
      node.amounts = [];
    }
  };
  roots.forEach(fill);
  return roots;
}

export function treeToRows(nodes, depth = 0, out = []) {
  for (const n of nodes) { out.push({ depth, name: n.name, full: n.full, amounts: n.amounts, leaf: !n.children.length }); treeToRows(n.children, depth + 1, out); }
  return out;
}

/* ---------------------------------------------------------- report shapes */
function periodicBalanceModel(payload, grouping = "auto", emptyMsg = "No balances to show.") {
  if (!payload?.prRows?.length) return { kind: "empty", message: emptyMsg };
  const dateHeaders = (payload.prDates ?? []).map(formatSpanHeader);
  const showTotal = payload.prTotals?.prrTotal != null && (payload.prRows.some((r) => Array.isArray(r.prrTotal) && r.prrTotal.length) || dateHeaders.length > 1);
  const columns = ["Account", ...dateHeaders, ...(showTotal ? ["Total"] : [])];
  const rows = payload.prRows.map((r) => [
    r.prrName ?? "",
    ...(Array.isArray(r.prrAmounts) ? r.prrAmounts.map((a) => formatAmounts(amountsOf(a), grouping)) : []),
    ...(showTotal ? [formatAmounts(amountsOf(r.prrTotal), grouping)] : []),
  ]);
  const totals = payload.prTotals;
  const footer = totals ? [
    typeof totals.prrName === "string" && totals.prrName ? totals.prrName : "Total",
    ...(Array.isArray(totals.prrAmounts) ? totals.prrAmounts.map((a) => formatAmounts(amountsOf(a), grouping)) : []),
    ...(showTotal ? [formatAmounts(amountsOf(totals.prrTotal), grouping)] : []),
  ] : null;
  return { kind: "table", columns, align: columns.map((_, i) => (i === 0 ? "left" : "right")), rows, ...(footer ? { footer } : {}) };
}

function balanceModel(result, grouping = "auto") {
  const payload = payloadOf(result);
  if (typeof payload === "string") return textModel(result);
  if (payload && typeof payload === "object" && !Array.isArray(payload) && Array.isArray(payload.prRows)) {
    return periodicBalanceModel(payload, grouping);
  }
  if (!Array.isArray(payload) || !Array.isArray(payload[0])) return { kind: "empty", message: "No balances to show." };
  const rows = payload[0].map((r) => ({ name: r[0], amounts: amountsOf(r[3]) }));
  if (!rows.length) return { kind: "empty", message: "No balances to show." };
  const totals = amountsOf(payload[1]);
  return { kind: "tree", sections: [{ title: "", nodes: buildTree(rows), total: totals.length ? totals : null }] };
}

export const NO_STATEMENT_DATA = "No data returned by hledger for this statement. Check the reporting period and account type declarations.";

function statementModel(result, { totalLabel = "Net", grouping = "auto" } = {}) {
  const payload = payloadOf(result);
  if (typeof payload === "string") return textModel(result);
  if (payload && typeof payload === "object" && typeof payload.svg === "string") return chartModel(result);
  const subs = payload?.cbrSubreports;
  if (!Array.isArray(subs)) return { kind: "empty", message: NO_STATEMENT_DATA };

  // Multi-period statement (cbrDates.length > 1): render as a multi-column table with period headers.
  if (Array.isArray(payload.cbrDates) && payload.cbrDates.length > 1) {
    const dateHeaders = payload.cbrDates.map(formatSpanHeader);
    const columns = ["Account", ...dateHeaders, "Total"];
    const rows = [];
    const rowKinds = [];
    for (const sub of subs) {
      const title = typeof sub?.[0] === "string" ? sub[0] : "";
      const subRows = sub?.[1]?.prRows;
      if (!Array.isArray(subRows) || !subRows.length) continue;
      if (title) {
        rows.push([title, ...dateHeaders.map(() => ""), ""]);
        rowKinds.push("section");
      }
      for (const r of subRows) {
        rows.push([
          r.prrName ?? "",
          ...(Array.isArray(r.prrAmounts) ? r.prrAmounts.map((a) => formatAmounts(amountsOf(a), grouping)) : dateHeaders.map(() => "")),
          formatAmounts(amountsOf(r.prrTotal), grouping),
        ]);
        rowKinds.push("");
      }
      const st = sub[1].prTotals;
      if (st) {
        rows.push([
          `${title ? `${title} ` : ""}Total`,
          ...(Array.isArray(st.prrAmounts) ? st.prrAmounts.map((a) => formatAmounts(amountsOf(a), grouping)) : dateHeaders.map(() => "")),
          formatAmounts(amountsOf(st.prrTotal), grouping),
        ]);
        rowKinds.push("subtotal");
      }
    }
    if (!rows.length) return { kind: "empty", message: NO_STATEMENT_DATA };
    const ct = payload.cbrTotals;
    const footer = ct ? [
      totalLabel,
      ...(Array.isArray(ct.prrAmounts) ? ct.prrAmounts.map((a) => formatAmounts(amountsOf(a), grouping)) : dateHeaders.map(() => "")),
      formatAmounts(amountsOf(ct.prrTotal), grouping),
    ] : null;
    return { kind: "table", columns, align: columns.map((_, i) => (i === 0 ? "left" : "right")), rows, rowKinds, ...(footer ? { footer } : {}) };
  }

  const sections = [];
  for (const sub of subs) {
    const title = typeof sub?.[0] === "string" ? sub[0] : "";
    const rows = sub?.[1]?.prRows;
    if (!Array.isArray(rows) || !rows.length) continue;
    const total = amountsOf(sub[1].prTotals?.prrTotal);
    sections.push({ title, nodes: buildTree(rows.map((r) => ({ name: r.prrName, amounts: amountsOf(r.prrTotal) }))), total: total.length ? total : null });
  }
  if (!sections.length) return { kind: "empty", message: NO_STATEMENT_DATA };
  const net = amountsOf(payload.cbrTotals?.prrTotal);
  return { kind: "tree", sections, total: net.length ? net : null, totalLabel };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

function parseIso(s) {
  const m = typeof s === "string" ? ISO_RE.exec(s) : null;
  return m ? [+m[1], +m[2], +m[3]] : null;
}

function prevIsoDay(s) {
  const p = parseIso(s);
  if (!p) return s;
  const d = new Date(Date.UTC(p[0], p[1] - 1, p[2] - 1));
  return `${String(d.getUTCFullYear()).padStart(4, "0")}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/** Formats hledger's half-open [start, end) DateSpan as an inclusive column header. */
function formatSpanHeader(pair) {
  const start = pair?.[0]?.contents ?? "";
  const end = pair?.[1]?.contents ?? "";
  const sp = parseIso(start), ep = parseIso(end);
  if (sp && ep) {
    if (sp[2] === 1 && ep[2] === 1) {
      if ((ep[0] === sp[0] && ep[1] === sp[1] + 1) || (ep[0] === sp[0] + 1 && sp[1] === 12 && ep[1] === 1)) {
        return `${MONTHS[sp[1] - 1]} ${sp[0]}`;
      }
      if (sp[1] === 1 && ep[1] === 1 && ep[0] === sp[0] + 1) return String(sp[0]);
    }
    const incEnd = prevIsoDay(end);
    return start === incEnd ? start : `${start} – ${incEnd}`;
  }
  if (start && !end) return `From ${start}`;
  if (!start && end) return `Until ${prevIsoDay(end)}`;
  return "Period";
}

function registerModel(result, grouping = "auto") {
  const payload = payloadOf(result);
  if (typeof payload === "string") return textModel(result);
  if (!Array.isArray(payload) || !payload.length) return { kind: "empty", message: "No postings to show." };
  let lastDate = "", lastDesc = "";
  const rows = payload.map((row) => {
    if (row[0] != null) {
      lastDate = row[0];
      lastDesc = row[2] != null ? row[2] : "";
    } else if (row[2] != null) {
      lastDesc = row[2];
    }
    const p = row[3] ?? {};
    return [lastDate, lastDesc, p.paccount ?? "", formatAmounts(amountsOf(p.pamount), grouping), formatAmounts(amountsOf(row[4]), grouping)];
  });
  return { kind: "table", columns: ["Date", "Description", "Account", "Amount", "Balance"], align: ["left", "left", "left", "right", "right"], rows };
}

/** Unpacks hledger's BudgetCell (`[actual | null, goal | null]`) into a readable cell string. */
function formatBudgetCell(cell, grouping) {
  if (!Array.isArray(cell)) return "";
  const [rawActual, rawGoal] = cell;
  if (rawActual == null && rawGoal == null) return "—";
  const actual = Array.isArray(rawActual) ? amountsOf(rawActual) : [];
  const goal = Array.isArray(rawGoal) ? amountsOf(rawGoal) : [];
  const hasActual = rawActual != null && actual.length > 0;
  const hasGoal = rawGoal != null && goal.length > 0;
  if (!hasActual && !hasGoal) return "0";
  const aStr = hasActual ? formatAmounts(actual, grouping) : "0";
  if (!hasGoal) return aStr;
  const gStr = formatAmounts(goal, grouping);
  if (!hasActual) return `0 / ${gStr} (0%)`;
  if (actual.length === 1 && goal.length === 1 && actual[0].commodity === goal[0].commodity && goal[0].value !== 0) {
    const pct = Math.round((actual[0].value / goal[0].value) * 100);
    return `${aStr} / ${gStr} (${pct}%)`;
  }
  return `${aStr} / ${gStr}`;
}

function budgetModel(result, grouping = "auto") {
  const payload = payloadOf(result);
  if (typeof payload === "string") return textModel(result);
  if (!payload?.prRows?.length) return { kind: "empty", message: "No budget data to show. Add a periodic rule (like ~ monthly) to define a budget." };
  const columns = ["Account", ...(payload.prDates ?? []).map(formatSpanHeader), "Total"];
  const rows = payload.prRows.map((r) => [
    r.prrName ?? "",
    ...(Array.isArray(r.prrAmounts) ? r.prrAmounts.map((c) => formatBudgetCell(c, grouping)) : []),
    formatBudgetCell(r.prrTotal, grouping),
  ]);
  const totals = payload.prTotals;
  const totalsLabel = typeof totals?.prrName === "string" && totals.prrName ? totals.prrName : "Total";
  const footer = totals ? [
    totalsLabel,
    ...(Array.isArray(totals.prrAmounts) ? totals.prrAmounts.map((c) => formatBudgetCell(c, grouping)) : []),
    formatBudgetCell(totals.prrTotal, grouping),
  ] : null;
  return { kind: "table", columns, align: columns.map((_, i) => (i === 0 ? "left" : "right")), rows, ...(footer ? { footer } : {}) };
}

function checkModel(result) {
  const payload = payloadOf(result);
  if (typeof payload === "string") return textModel(result);
  if (!Array.isArray(payload) || !payload.length) return { kind: "empty", message: "All checks passed." };
  const rows = payload.map((c) => [
    String(c?.name ?? ""),
    c?.valid ? "Pass" : "Fail",
    c?.valid ? (c?.rule ? String(c.rule) : "") : String(c?.error ?? c?.rule ?? "Failed"),
  ]);
  return { kind: "table", columns: ["Check", "Status", "Details"], align: ["left", "left", "left"], rows };
}

function aregisterModel(result, grouping = "auto") {
  const payload = payloadOf(result);
  if (typeof payload === "string") return textModel(result);
  const items = payload?.items;
  if (!Array.isArray(items) || !items.length) return { kind: "empty", message: "No transactions for this account." };
  const rows = items.map((it) => [
    String(it?.date ?? ""),
    String(it?.description ?? ""),
    Array.isArray(it?.otherAccounts) ? it.otherAccounts.join(", ") : "",
    formatAmounts(amountsOf(it?.change), grouping),
    formatAmounts(amountsOf(it?.balance), grouping),
  ]);
  return { kind: "table", columns: ["Date", "Description", "Other accounts", "Change", "Balance"], align: ["left", "left", "left", "right", "right"], rows };
}

function statsModel(result, file = "") {
  const payload = payloadOf(result);
  if (typeof payload === "string") return textModel(result);
  if (!payload || typeof payload !== "object") return { kind: "empty", message: "No statistics available." };
  const span = payload.startDate && payload.endDate
    ? `${payload.startDate} – ${payload.endDate} (${payload.daysSpanned ?? 0} days)`
    : "—";
  const rawMain = String(payload.mainFile ?? "");
  const mainFile = rawMain === "input" && file ? file : rawMain;
  const rows = [
    ["Main file", mainFile],
    ["Files", String(payload.fileCount ?? 0)],
    ["Date span", span],
    ["Last transaction", String(payload.lastTransactionDate ?? "none")],
    ["Transactions", String(payload.transactionCount ?? 0)],
    ["Transactions (last 30 days)", String(payload.transactionsLast30Days ?? 0)],
    ["Transactions (last 7 days)", String(payload.transactionsLast7Days ?? 0)],
    ["Postings", String(payload.postingCount ?? 0)],
    ["Accounts", `${payload.accountCount ?? 0} (max depth ${payload.accountMaxDepth ?? 0})`],
    ["Unique payees", String(payload.uniquePayees ?? 0)],
    ["Unique descriptions", String(payload.uniqueDescriptions ?? 0)],
    ["Commodities", Array.isArray(payload.commodities) && payload.commodities.length ? payload.commodities.join(", ") : "—"],
    ["Tags", String(payload.tagCount ?? 0)],
    ["Market prices", String(payload.marketPriceCount ?? 0)],
  ];
  return { kind: "table", columns: ["Metric", "Value"], align: ["left", "right"], rows, noSign: true, fileCells: [[0, 1]] };
}

function activityModel(result) {
  const payload = payloadOf(result);
  if (typeof payload === "string") return textModel(result);
  const periods = payload?.periods;
  if (!Array.isArray(periods) || !periods.length) return { kind: "empty", message: "No activity to show." };
  const total = periods.reduce((sum, p) => sum + (Number(p?.count) || 0), 0);
  const countCol = payload.mode === "postings" ? "Postings" : "Transactions";
  return {
    kind: "table",
    columns: ["Period", countCol],
    align: ["left", "right"],
    rows: periods.map((p) => [String(p?.period ?? ""), String(p?.count ?? 0)]),
    footer: ["Total", String(total)],
  };
}

function holdingsModel(result, grouping = "auto") {
  const payload = payloadOf(result);
  if (typeof payload === "string") return textModel(result);
  const list = payload?.rows;
  if (!Array.isArray(list) || !list.length) return { kind: "empty", message: "No holdings or lots to show." };
  const pct = (v) => (typeof v === "number" && Number.isFinite(v) ? `${v.toFixed(2)}%` : "");
  const rows = list.map((r) => [
    String(r?.account ?? ""),
    String(r?.commodity ?? ""),
    r?.units ? formatAmounts(amountsOf([r.units]), grouping) : "",
    formatAmounts(amountsOf(r?.costBasis), grouping),
    r?.marketValue ? formatAmounts(amountsOf(r.marketValue), grouping) : "",
    formatAmounts(amountsOf(r?.unrealisedGain), grouping),
    formatAmounts(amountsOf(r?.realisedGain), grouping),
    pct(r?.unrealisedGainPct),
  ]);
  const t = payload.totals;
  const footer = t ? [
    "Total", "", "",
    formatAmounts(amountsOf(t.costBasis), grouping),
    formatAmounts(amountsOf(t.marketValue), grouping),
    formatAmounts(amountsOf(t.unrealisedGain), grouping),
    formatAmounts(amountsOf(t.realisedGain), grouping),
    "",
  ] : null;
  return {
    kind: "table",
    columns: ["Account", "Commodity", "Units", "Cost basis", "Market value", "Unrealised gain", "Realised gain", "Gain %"],
    align: ["left", "left", "right", "right", "right", "right", "right", "right"],
    rows,
    ...(footer ? { footer } : {}),
  };
}

function roiModel(result, grouping = "auto") {
  const payload = payloadOf(result);
  if (typeof payload === "string") return textModel(result);
  if (!payload || typeof payload !== "object") return { kind: "empty", message: "No ROI data to show." };
  const pct = (v, err) => (typeof v === "number" && Number.isFinite(v) ? `${v.toFixed(2)}%` : (err ? "n/a" : ""));
  const toRow = (p) => [
    String(p?.begin ?? ""),
    String(p?.end ?? ""),
    formatAmounts(amountsOf(p?.valueBefore), grouping),
    formatAmounts(amountsOf(p?.cashflow), grouping),
    formatAmounts(amountsOf(p?.valueAfter), grouping),
    formatAmounts(amountsOf(p?.pnl), grouping),
    pct(p?.irrPct, p?.irrError),
    pct(p?.twrTotalPct, p?.twrError),
    pct(p?.twrAnnualPct, p?.twrError),
  ];
  const periods = Array.isArray(payload.periods) && payload.periods.length ? payload.periods : [payload];
  const rows = periods.map(toRow);
  const footer = periods.length > 1 ? ["Total", ...toRow(payload).slice(1)] : null;
  return {
    kind: "table",
    columns: ["Begin", "End", "Value before", "Cashflow", "Value after", "PnL", "IRR", "TWR total", "TWR annual"],
    align: ["left", "left", "right", "right", "right", "right", "right", "right", "right"],
    rows,
    ...(footer ? { footer } : {}),
  };
}

function closeModel(result) {
  const payload = payloadOf(result);
  if (typeof payload === "string") return textModel(result);
  const text = typeof payload?.text === "string" ? payload.text : "";
  return text.trim() ? { kind: "text", text } : { kind: "empty", message: "No balances to close." };
}

function filesModel(result, file = "") {
  const payload = payloadOf(result);
  if (typeof payload === "string") return textModel(result);
  const list = payload?.files;
  if (!Array.isArray(list) || !list.length) return { kind: "empty", message: "No files." };
  return {
    kind: "table",
    columns: ["File", "Depth", "Lines"],
    align: ["left", "right", "right"],
    rows: list.map((f) => {
      const p = String(f?.path ?? "");
      return [p === "input" && file ? file : p, String(f?.depth ?? 0), String(f?.lines ?? 0)];
    }),
    fileCols: [0],
  };
}

function accountTypesModel(result) {
  const payload = payloadOf(result);
  if (typeof payload === "string") return textModel(result);
  if (!Array.isArray(payload) || !payload.length) return { kind: "empty", message: "No accounts found." };
  return {
    kind: "table",
    columns: ["Account", "Type"],
    align: ["left", "left"],
    rows: payload.map((a) => [String(a?.account ?? ""), a?.type ? String(a.type) : "Unclassified"]),
  };
}

function tagsModel(result, grouping = "auto") {
  const payload = payloadOf(result);
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const entries = Object.entries(payload);
    if (!entries.length) return { kind: "empty", message: "No tags found." };
    return {
      kind: "table",
      columns: ["Tag", "Values"],
      align: ["left", "left"],
      rows: entries.map(([k, vs]) => [k, Array.isArray(vs) ? vs.join(", ") : String(vs ?? "")]),
    };
  }
  return listModel(result, "Tag", grouping);
}

function chartModel(result) {
  const payload = payloadOf(result);
  if (payload && typeof payload === "object" && typeof payload.svg === "string") {
    return { kind: "svg", svg: payload.svg, csv: typeof payload.csv === "string" ? payload.csv : null };
  }
  return textModel(result);
}

function pricesModel(result, grouping = "auto") {
  const payload = payloadOf(result);
  if (typeof payload === "string") return textModel(result);
  if (!Array.isArray(payload) || !payload.length) return { kind: "empty", message: "No prices found." };
  if (payload.some((p) => p && typeof p === "object" && ("pddate" in p || "pdcommodity" in p || "pdamount" in p))) {
    const rows = payload.map((p) => [
      String(p?.pddate ?? ""),
      String(p?.pdcommodity ?? ""),
      p?.pdamount ? formatAmounts(amountsOf([p.pdamount]), grouping) : "",
    ]);
    return { kind: "table", columns: ["Date", "Commodity", "Price"], align: ["left", "left", "right"], rows };
  }
  return listModel(result, "Price", grouping);
}

const STATUS_MARK = { Cleared: "*", Pending: "!" };

function formatPrintPrice(aprice, grouping) {
  if (!aprice || typeof aprice !== "object") return "";
  const op = aprice.tag === "TotalPrice" ? "@@" : aprice.tag === "UnitPrice" ? "@" : null;
  if (!op || !aprice.contents) return "";
  const amt = formatAmounts(amountsOf([aprice.contents]), grouping);
  return amt ? ` ${op} ${amt}` : "";
}

function formatPrintAmounts(rawList, grouping) {
  if (!Array.isArray(rawList) || !rawList.length) return "";
  return rawList.map((raw) => {
    const parsed = amountFromHledger(raw);
    if (!parsed) return "";
    return `${formatMoney(parsed.value, parsed, grouping)}${formatPrintPrice(raw?.aprice, grouping)}`;
  }).filter(Boolean).join(", ");
}

function formatPrintAssertion(ba, grouping) {
  if (!ba || typeof ba !== "object" || !ba.baamount) return "";
  const amt = formatAmounts(amountsOf([ba.baamount]), grouping);
  if (!amt) return "";
  return ` ${ba.batotal ? "==" : "="}${ba.bainclusive ? "*" : ""} ${amt}`;
}

function formatPrintAccount(p) {
  const name = p.paccount ?? "";
  if (p.ptype === "VirtualPosting") return `(${name})`;
  if (p.ptype === "BalancedVirtualPosting") return `[${name}]`;
  return name;
}

function commentLinesOf(raw) {
  if (typeof raw !== "string") return [];
  const parts = raw.replace(/\r\n?/g, "\n").split("\n");
  while (parts.length && !parts[parts.length - 1].trim()) parts.pop();
  return parts;
}

function formatPrintTransaction(t, grouping) {
  const head = [t.tdate || ""];
  if (t.tdate2) head[0] += `=${t.tdate2}`;
  const mark = STATUS_MARK[t.tstatus];
  if (mark) head.push(mark);
  if (t.tcode) head.push(`(${t.tcode})`);
  if (t.tdescription) head.push(t.tdescription);
  let first = head.filter(Boolean).join(" ");
  const tcLines = commentLinesOf(t.tcomment);
  if (tcLines.length && tcLines[0].trim()) first += `  ; ${tcLines[0].trim()}`;
  const lines = [first];
  for (let i = 1; i < tcLines.length; i++) {
    const c = tcLines[i].trim();
    lines.push(c ? `    ; ${c}` : "    ;");
  }
  for (const p of t.tpostings ?? []) {
    const pmark = STATUS_MARK[p.pstatus] ? `${STATUS_MARK[p.pstatus]} ` : "";
    const amt = formatPrintAmounts(p.pamount, grouping);
    const assertion = formatPrintAssertion(p.pbalanceassertion, grouping);
    const pcLines = commentLinesOf(p.pcomment);
    let line = `    ${pmark}${formatPrintAccount(p)}`;
    if (amt || assertion) line += `  ${amt}${assertion}`.replace(/^  \s+/, "  ");
    if (pcLines.length && pcLines[0].trim()) line += `  ; ${pcLines[0].trim()}`;
    lines.push(line);
    for (let i = 1; i < pcLines.length; i++) {
      const c = pcLines[i].trim();
      lines.push(c ? `    ; ${c}` : "    ;");
    }
  }
  return lines.join("\n");
}

function printModel(result, grouping = "auto") {
  const payload = payloadOf(result);
  if (typeof payload === "string") return textModel(result);
  if (!Array.isArray(payload) || !payload.length) return { kind: "empty", message: "No transactions to show." };
  if (payload.every((t) => t && typeof t === "object" && "tdate" in t)) {
    return { kind: "text", text: payload.map((t) => formatPrintTransaction(t, grouping)).join("\n\n") };
  }
  return textModel(result);
}

const isAmount = (v) => v && typeof v === "object" && !Array.isArray(v) && "acommodity" in v && "aquantity" in v;

function cellText(v, grouping = "auto") {
  if (v == null) return "";
  if (isAmount(v)) return formatAmounts(amountsOf([v]), grouping);
  if (Array.isArray(v)) return v.every(isAmount) ? formatAmounts(amountsOf(v), grouping) : v.map((x) => cellText(x, grouping)).join(", ");
  if (typeof v === "object") return v.contents != null ? cellText(v.contents, grouping) : JSON.stringify(v);
  return String(v);
}

function listModel(result, columnTitle, grouping = "auto") {
  const payload = payloadOf(result);
  if (typeof payload === "string") return { kind: "text", text: payload };
  if (!Array.isArray(payload) || !payload.length) return { kind: "empty", message: `No ${columnTitle.toLowerCase()} found.` };
  if (payload.every((x) => typeof x !== "object" || x === null)) {
    return { kind: "table", columns: [columnTitle], align: ["left"], rows: payload.map((x) => [String(x)]) };
  }
  const columns = [...new Set(payload.flatMap((o) => (o && typeof o === "object" && !Array.isArray(o) ? Object.keys(o) : [])))];
  if (!columns.length) return { kind: "text", text: JSON.stringify(payload, null, 2) };
  return { kind: "table", columns, align: columns.map(() => "left"), rows: payload.map((o) => columns.map((c) => cellText(o?.[c], grouping))) };
}

function textModel(result) {
  const payload = payloadOf(result);
  const text = typeof payload === "string" ? payload : JSON.stringify(payload, null, 2);
  return text?.trim() ? { kind: "text", text } : { kind: "empty", message: "Nothing to report. All good." };
}

const BUILDERS = {
  balance: (r, g) => balanceModel(r, g),
  multibalance: (r, g) => balanceModel(r, g),
  register: (r, g) => registerModel(r, g),
  aregister: (r, g) => aregisterModel(r, g),
  balancesheet: (r, g) => statementModel(r, { totalLabel: "Net assets", grouping: g }),
  balancesheetequity: (r, g) => statementModel(r, { totalLabel: "Net", grouping: g }),
  bse: (r, g) => statementModel(r, { totalLabel: "Net", grouping: g }),
  incomestatement: (r, g) => statementModel(r, { totalLabel: "Net", grouping: g }),
  cashflow: (r, g) => statementModel(r, { totalLabel: "Net", grouping: g }),
  budget: (r, g) => budgetModel(r, g),
  accounts: (r, g) => listModel(r, "Account", g),
  payees: (r, g) => listModel(r, "Payee", g),
  commodities: (r, g) => listModel(r, "Commodity", g),
  tags: (r, g) => tagsModel(r, g),
  descriptions: (r, g) => listModel(r, "Description", g),
  codes: (r, g) => listModel(r, "Code", g),
  notes: (r, g) => listModel(r, "Note", g),
  files: (r, _g, file) => filesModel(r, file),
  accounttypes: (r) => accountTypesModel(r),
  stats: (r, _g, file) => statsModel(r, file),
  activity: (r) => activityModel(r),
  holdings: (r, g) => holdingsModel(r, g),
  lots: (r, g) => holdingsModel(r, g),
  roi: (r, g) => roiModel(r, g),
  close: (r) => closeModel(r),
  chart: (r) => chartModel(r),
  prices: (r, g) => pricesModel(r, g),
  print: (r, g) => printModel(r, g),
  printtext: (r) => textModel(r),
  check: (r) => checkModel(r),
  checkstrict: (r) => checkModel(r),
};

/**
 * hledger reports timeclock time in the commodity "h" but timedot time as a bare number (a timedot file has no
 * commodity). Both are hours, so a bare number from a time file is shown with the same "h" unit. This only labels what
 * hledger returned; every quantity stays exactly as hledger computed it.
 */
function withHourUnit(value) {
  if (Array.isArray(value)) return value.map(withHourUnit);
  if (!value || typeof value !== "object") return value;
  if ("acommodity" in value && "aquantity" in value) {
    return value.acommodity === "" ? { ...value, acommodity: "h", astyle: { ...(value.astyle ?? {}), ascommodityside: "R", ascommodityspaced: false } } : value;
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withHourUnit(v)]));
}

/**
 * Never throws: a report we can't interpret still shows as text.
 * `format` is the file's format ("journal" | "timeclock" | "timedot"): time files are in hours, and carry the notes
 * (running sessions, rounding) the host attached to the result as `meta.notes`.
 */
export function buildModel(type, result, { format = "journal", grouping = "auto", file = "" } = {}) {
  try {
    const model = (BUILDERS[type] ?? textModel)(format === "journal" ? result : withHourUnit(result), grouping, file);
    const notes = [
      ...(Array.isArray(result?.meta?.notes) ? result.meta.notes : []),
      ...(Array.isArray(result?.warnings) ? result.warnings.filter(Boolean) : []),
    ];
    return notes.length ? { ...model, notes } : model;
  } catch (err) {
    console.error(`Couldn't render the "${type}" report`, err);
    return textModel(result);
  }
}

/** The report exactly as the engine returned it (the "Raw" view). */
export function rawText(result) {
  const payload = payloadOf(result);
  if (typeof payload === "string") return payload;
  if (result && typeof result === "object") { const { meta, ...fromEngine } = result; return JSON.stringify(fromEngine, null, 2); }   // `meta` is Wedger's note about the run, not engine output
  return JSON.stringify(result, null, 2);
}

/** Plain-text summary of a rendered model for search matching. */
export function modelToSearchText(model, grouping = "auto") {
  if (!model) return "";
  const parts = [];
  if (model.kind === "table") {
    if (model.columns?.length) parts.push(model.columns.join(" "));
    for (const r of model.rows ?? []) parts.push(r.join(" "));
    if (model.footer) parts.push(model.footer.join(" "));
  } else if (model.kind === "tree") {
    for (const s of model.sections ?? []) {
      if (s.title) parts.push(s.title);
      for (const r of treeToRows(s.nodes ?? [])) parts.push(`${r.full} ${formatAmounts(r.amounts, grouping)}`);
      if (s.total) parts.push(`Total ${formatAmounts(s.total, grouping)}`);
    }
    if (model.total) parts.push(`${model.totalLabel ?? "Total"} ${formatAmounts(model.total, grouping)}`);
  } else if (model.kind === "text") {
    parts.push(model.text ?? "");
  } else if (model.kind === "empty") {
    parts.push(model.message ?? "");
  } else if (model.kind === "svg" && typeof model.csv === "string") {
    parts.push(model.csv);
  }
  if (model.notes?.length) parts.push(...model.notes);
  return parts.join("\n");
}

/** Plain-text/CSV exports of a model (copy & download). */
export function modelToCsv(model, grouping = "auto") {
  const esc = (v) => {
    const s = String(v ?? "");
    return /[",\r\n]/.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  if (model.kind === "table") {
    const rows = [model.columns, ...model.rows, ...(model.footer ? [model.footer] : [])];
    return rows.map((r) => r.map(esc).join(",")).join("\n");
  }
  if (model.kind === "tree") {
    const rows = [["Account", "Amount"]];
    for (const s of model.sections) {
      if (s.title) rows.push([s.title, ""]);
      for (const r of treeToRows(s.nodes)) rows.push([r.full, formatAmounts(r.amounts, grouping)]);
      if (s.total) rows.push(["Total", formatAmounts(s.total, grouping)]);
    }
    if (model.total) rows.push([model.totalLabel ?? "Total", formatAmounts(model.total, grouping)]);
    return rows.map((r) => r.map(esc).join(",")).join("\n");
  }
  if (model.kind === "svg" && typeof model.csv === "string" && model.csv.trim()) {
    return model.csv;
  }
  return null;
}

