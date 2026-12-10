/* report-view.js — draws a report model (see report-model.js) as DOM.
 * Styles for these classes live in components.css (.rv-*). */
import { h } from "./core.js";
import { isNegativeText } from "./format.js";
import { formatAmounts, treeToRows } from "./report-model.js";

const isNeg = isNegativeText;

function renderSvg(svgMarkup) {
  const wrap = h("div", { class: "rv-svg" });
  if (typeof DOMParser === "function") {
    const doc = new DOMParser().parseFromString(String(svgMarkup ?? ""), "image/svg+xml");
    const svgEl = doc.documentElement;
    if (svgEl && svgEl.tagName.toLowerCase() === "svg" && !doc.querySelector("parsererror")) {
      svgEl.querySelectorAll("script").forEach((s) => s.remove());
      wrap.append(document.importNode(svgEl, true));
      return wrap;
    }
  }
  wrap.append(h("pre", { class: "rv-text", tabindex: "0" }, String(svgMarkup ?? "")));
  return wrap;
}

export function renderModel(model, { grouping = "auto", closedBranches = null } = {}) {
  let body;
  switch (model.kind) {
    case "tree": body = renderTree(model, grouping, closedBranches); break;
    case "table": body = renderTable(model); break;
    case "svg": body = renderSvg(model.svg); break;
    case "text": body = h("pre", { class: "rv-text", tabindex: "0" }, model.text); break;
    default: body = h("p", { class: "rv-empty" }, model.message ?? "Nothing to show.");
  }
  // Time-file reports carry notes (what is an estimate, how hledger rounds). Journal reports have none.
  if (!model.notes?.length) return body;
  return h("div", { class: "rv-block" }, body, h("ul", { class: "rv-notes" }, ...model.notes.map((n) => h("li", {}, n))));
}

function renderNumCell(cell) {
  const text = String(cell ?? "");
  if (!text.includes(", ")) return h("td", { class: `is-num${isNeg(text) ? " is-neg" : ""}` }, text);
  const parts = text.split(", ");
  const children = [];
  parts.forEach((p, idx) => {
    if (idx > 0) children.push(", ");
    children.push(isNeg(p) ? h("span", { class: "is-neg" }, p) : p);
  });
  return h("td", { class: "is-num" }, ...children);
}

function renderAmounts(list, grouping) {
  const parts = (list ?? []).map((a) => formatAmounts([a], grouping));
  if (parts.length <= 1) {
    const text = parts[0] ?? "";
    return h("span", { class: `rv-tree__amount${isNeg(text) ? " is-neg" : ""}` }, text);
  }
  const children = [];
  parts.forEach((p, idx) => {
    if (idx > 0) children.push(", ");
    children.push(isNeg(p) ? h("span", { class: "is-neg" }, p) : p);
  });
  return h("span", { class: "rv-tree__amount" }, ...children);
}

/* ---------------------------------------------------------------- table */
function renderTable(model) {
  const head = h("tr", {}, ...model.columns.map((c, i) => h("th", { scope: "col", class: model.align[i] === "right" ? "is-num" : "" }, c)));
  const renderRow = (row) => h("tr", {}, ...row.map((cell, i) => (model.align[i] === "right" ? renderNumCell(cell) : h("td", {}, cell))));
  const body = model.rows.map(renderRow);
  const foot = model.footer ? h("tfoot", {}, renderRow(model.footer)) : null;
  return h("div", { class: "rv-table-wrap", tabindex: "0" }, h("table", { class: "rv-table" }, h("thead", {}, head), h("tbody", {}, ...body), foot));
}

/* ----------------------------------------------------------------- tree */
function treeRows(nodes, grouping, sectionIdx, closedBranches, depth = 0) {
  return nodes.map((node) => {
    const amount = renderAmounts(node.amounts, grouping);
    const label = h("span", { class: "rv-tree__name", title: node.full }, node.name);
    if (!node.children.length) return h("div", { class: "rv-tree__row rv-tree__leaf", style: `--depth:${depth}` }, label, amount);
    const key = `${sectionIdx}:${node.full}`;
    const summary = h("summary", { class: "rv-tree__row", style: `--depth:${depth}` }, h("span", { class: "rv-tree__caret", "aria-hidden": "true" }), label, amount);
    return h("details", { class: "rv-tree__branch", dataset: { branch: key }, open: !closedBranches?.has(key) }, summary, h("div", { class: "rv-tree__children", style: `--depth:${depth}` }, ...treeRows(node.children, grouping, sectionIdx, closedBranches, depth + 1)));
  });
}

function renderSummaryStrip(model, grouping) {
  const items = [];
  if (model.sections.length >= 2) {
    for (const s of model.sections) {
      if (s.title && s.total?.length) items.push({ label: s.title, amounts: s.total, net: false });
    }
    if (model.total?.length) items.push({ label: model.totalLabel ?? "Net", amounts: model.total, net: true });
  }
  if (items.length < 2) return null;
  return h("div", { class: "rv-summary", role: "group", "aria-label": "Summary totals" }, ...items.map((it) => {
    const text = formatAmounts(it.amounts, grouping);
    return h("div", { class: `rv-summary__item${it.net ? " rv-summary__item--net" : ""}` },
      h("span", { class: "rv-summary__label" }, it.label),
      h("span", { class: `rv-summary__val${isNeg(text) ? " is-neg" : ""}`, title: text }, text || "0"));
  }));
}

function renderTree(model, grouping, closedBranches) {
  const wrap = h("div", { class: "rv-tree" });
  const summary = renderSummaryStrip(model, grouping);
  if (summary) wrap.append(summary);
  model.sections.forEach((section, sectionIdx) => {
    const block = h("section", { class: "rv-tree__section" });
    if (section.title) block.append(h("h3", { class: "rv-tree__title" }, section.title));
    block.append(...treeRows(section.nodes, grouping, sectionIdx, closedBranches));
    if (section.total) {
      block.append(h("div", { class: "rv-tree__row rv-tree__total" }, h("span", { class: "rv-tree__name" }, "Total"), renderAmounts(section.total, grouping)));
    }
    wrap.append(block);
  });
  if (model.total) {
    wrap.append(h("div", { class: "rv-tree__row rv-tree__total rv-tree__grand" }, h("span", { class: "rv-tree__name" }, model.totalLabel ?? "Total"), renderAmounts(model.total, grouping)));
  }
  return wrap;
}

/** Expands or collapses every branch below `root`. */
export function setAllOpen(root, open) {
  root.querySelectorAll("details.rv-tree__branch").forEach((d) => { d.open = open; });
}

export { treeToRows };
