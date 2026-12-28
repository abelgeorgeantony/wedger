/* report-view.js — draws a report model (see report-model.js) as DOM.
 * Styles for these classes live in components.css (.rv-*). */
import { h } from "./core.js";
import { isNegativeText } from "./format.js";
import { formatAmounts, formatAmountLines, treeToRows } from "./report-model.js";

const isNeg = isNegativeText;

const BLOCKED_SVG_TAGS = new Set([
  "script", "style", "foreignobject", "iframe", "object", "embed", "applet",
  "audio", "video", "canvas", "form", "input", "button", "textarea", "select",
  "link", "meta", "base", "animate", "animatemotion", "animatetransform", "set",
  "discard", "mpath", "feimage", "handler", "listener",
]);
const URL_ATTRS = new Set(["href", "xlink:href", "src", "action", "formaction", "data", "poster"]);
const PAINT_URL_ATTRS = new Set([
  "fill", "stroke", "filter", "clip-path", "mask",
  "marker-start", "marker-mid", "marker-end", "cursor",
]);
const LOCAL_FRAGMENT_ID_RE = /^#[A-Za-z_][\w:.-]*$/;
const LOCAL_FRAGMENT_ARG_RE = /^\s*['"]?#[A-Za-z_][\w:.-]*['"]?\s*$/;
const LOCAL_PAINT_URL_RE = /^url\(\s*['"]?#[A-Za-z_][\w:.-]*['"]?\s*\)(?:\s+(?:none|currentColor|#[0-9a-f]{3,8}|[a-z]+))?$/i;
const UNSAFE_STYLE_RE = /\\|\/\*|\*\/|@import|expression\s*\(|javascript\s*:|vbscript\s*:|-moz-binding|behavior\s*:/i;
const STYLE_URL_RE = /url\s*\(([^)]*)\)/gi;

function isSafeInlineStyle(value) {
  const s = String(value ?? "");
  if (UNSAFE_STYLE_RE.test(s)) return false;
  STYLE_URL_RE.lastIndex = 0;
  let m;
  while ((m = STYLE_URL_RE.exec(s)) !== null) {
    if (!LOCAL_FRAGMENT_ARG_RE.test(m[1])) return false;
  }
  if (/url\s*\(/i.test(s.replace(STYLE_URL_RE, ""))) return false;
  return true;
}

function isSafePaintAttr(value) {
  const s = String(value ?? "").trim();
  if (!/url\s*\(|\\|\/\*|javascript\s*:/i.test(s)) return true;
  return LOCAL_PAINT_URL_RE.test(s);
}

/** Strips active content, `<style>` tags, event handlers, external/JS links, and unsafe styles from a parsed SVG root. */
export function sanitizeSvg(svgEl) {
  if (!svgEl) return svgEl;
  const walk = (el) => {
    for (const child of [...el.children]) {
      const tag = child.tagName.toLowerCase();
      if (BLOCKED_SVG_TAGS.has(tag)) { child.remove(); continue; }
      if (tag === "use") {
        const ref = (child.getAttribute("href") ?? child.getAttribute("xlink:href") ?? "").trim();
        if (!LOCAL_FRAGMENT_ID_RE.test(ref)) { child.remove(); continue; }
      }
      walk(child);
    }
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      if (name.startsWith("on")) { el.removeAttribute(attr.name); continue; }
      if (URL_ATTRS.has(name)) {
        const val = attr.value.trim();
        if (!LOCAL_FRAGMENT_ID_RE.test(val)) { el.removeAttribute(attr.name); continue; }
      }
      if (PAINT_URL_ATTRS.has(name) && !isSafePaintAttr(attr.value)) {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === "style" && !isSafeInlineStyle(attr.value)) {
        el.removeAttribute(attr.name);
      }
    }
  };
  walk(svgEl);
  return svgEl;
}

/** Parses, sanitizes, and re-serializes SVG markup for safe export; returns null when markup isn't valid SVG. */
export function sanitizeSvgMarkup(svgMarkup, { DOMParserCtor = globalThis.DOMParser, XMLSerializerCtor = globalThis.XMLSerializer } = {}) {
  if (typeof DOMParserCtor !== "function" || typeof XMLSerializerCtor !== "function") return null;
  const doc = new DOMParserCtor().parseFromString(String(svgMarkup ?? ""), "image/svg+xml");
  const svgEl = doc.documentElement;
  if (!svgEl || svgEl.tagName.toLowerCase() !== "svg" || doc.querySelector("parsererror")) return null;
  sanitizeSvg(svgEl);
  return new XMLSerializerCtor().serializeToString(svgEl);
}

function renderSvg(svgMarkup) {
  const wrap = h("div", { class: "rv-svg" });
  if (typeof DOMParser === "function") {
    const doc = new DOMParser().parseFromString(String(svgMarkup ?? ""), "image/svg+xml");
    const svgEl = doc.documentElement;
    if (svgEl && svgEl.tagName.toLowerCase() === "svg" && !doc.querySelector("parsererror")) {
      sanitizeSvg(svgEl);
      wrap.append(document.importNode(svgEl, true));
      return wrap;
    }
  }
  wrap.append(h("pre", { class: "rv-text", tabindex: "0" }, String(svgMarkup ?? "")));
  return wrap;
}

export function renderModel(model, { grouping = "auto", closedBranches = null, renderFile = null } = {}) {
  let body;
  switch (model.kind) {
    case "tree": body = renderTree(model, grouping, closedBranches); break;
    case "table": body = renderTable(model, { renderFile }); break;
    case "svg": body = renderSvg(model.svg); break;
    case "text": body = h("pre", { class: "rv-text", tabindex: "0" }, model.text); break;
    default: body = h("p", { class: "rv-empty" }, model.message ?? "Nothing to show.");
  }
  // Time-file reports carry notes (what is an estimate, how hledger rounds). Journal reports have none.
  if (!model.notes?.length) return body;
  return h("div", { class: "rv-block" }, body, h("ul", { class: "rv-notes" }, ...model.notes.map((n) => h("li", {}, n))));
}

function renderNumCell(cell, { noSign = false } = {}) {
  const text = String(cell ?? "");
  if (noSign) return h("td", { class: "is-num" }, text);
  if (!text.includes(", ")) return h("td", { class: `is-num${isNeg(text) ? " is-neg" : ""}` }, text);
  const parts = text.split(", ");
  const children = [];
  parts.forEach((p, idx) => {
    if (idx > 0) children.push(", ");
    children.push(isNeg(p) ? h("span", { class: "is-neg" }, p) : p);
  });
  return h("td", { class: "is-num" }, ...children);
}

function renderSignedParts(parts, className, extraAttrs = {}) {
  if (parts.length <= 1) {
    const text = parts[0] ?? "";
    return h("span", { class: `${className}${isNeg(text) ? " is-neg" : ""}`, ...extraAttrs }, text || (extraAttrs._emptyFallback ?? ""));
  }
  const children = [];
  parts.forEach((p, idx) => {
    if (idx > 0) children.push(", ");
    children.push(isNeg(p) ? h("span", { class: "is-neg" }, p) : p);
  });
  return h("span", { class: className, ...extraAttrs }, ...children);
}

function renderAmounts(list, grouping) {
  const parts = (list ?? []).map((a) => formatAmounts([a], grouping));
  return renderSignedParts(parts, "rv-tree__amount");
}

/* ---------------------------------------------------------------- table */
function renderTable(model, { renderFile = null } = {}) {
  const head = h("tr", {}, ...model.columns.map((c, i) => h("th", { scope: "col", class: model.align[i] === "right" ? "is-num" : "" }, c)));
  const noSign = !!model.noSign;
  const fileCols = Array.isArray(model.fileCols) ? new Set(model.fileCols) : null;
  const fileCells = Array.isArray(model.fileCells) ? new Set(model.fileCells.map(([r, c]) => `${r}:${c}`)) : null;
  const isFileCell = (rowIdx, colIdx) => rowIdx >= 0 && (fileCols?.has(colIdx) || fileCells?.has(`${rowIdx}:${colIdx}`));
  const renderRow = (row, rowKind = "", rowIdx = -1) => h("tr", { class: rowKind ? `rv-table__${rowKind}` : "" },
    ...row.map((cell, i) => {
      if (renderFile && cell && isFileCell(rowIdx, i)) {
        return h("td", { class: model.align[i] === "right" ? "is-num" : "" }, renderFile(cell));
      }
      return model.align[i] === "right" ? renderNumCell(cell, { noSign }) : h("td", {}, cell);
    }));
  const body = model.rows.map((row, idx) => renderRow(row, model.rowKinds?.[idx] ?? "", idx));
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
    const parts = formatAmountLines(it.amounts, grouping);
    const text = parts.join(", ");
    const valEl = parts.length <= 1
      ? h("span", { class: `rv-summary__val${isNeg(text) ? " is-neg" : ""}`, title: text }, text || "0")
      : renderSignedParts(parts, "rv-summary__val", { title: text });
    return h("div", { class: `rv-summary__item${it.net ? " rv-summary__item--net" : ""}` },
      h("span", { class: "rv-summary__label" }, it.label),
      valEl);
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
