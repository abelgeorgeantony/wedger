/* dialogs/add-transaction.js — controller for add-transaction.html.
 *
 * params:
 *   txn              existing transaction to edit ({ date, description, postings, rawText }) or null
 *   accounts         Promise<string[]> | string[]  (for autocomplete)
 *   defaultCommodity "" | "₹" ...   global fallback commodity
 *   numberGrouping   "auto" | "indian" | "international" | "none"
 *   commodities      optional { list, defaultCommodity, styles } from extractJournalCommodities()
 *   descriptions     optional string[] for description autocomplete
 *   draftKey         optional string; for Add transaction (`txn == null`), keeps unsaved work in localStorage to restore on accidental dismiss
 *   submit(text)     async; resolves null on success or an error message to show inline.
 *                    hledger itself decides whether the transaction is valid and balanced.
 */
import { h } from "../js/shell/core.js";
import { createBoundEditor } from "../js/codemirror/bundle.js";
import {
  buildTransactionText, parseTxnText, needsRawEditing, prepareRawDuplicate, parseAmountText, hasCostClause,
  todayIso, formatMoney, formatNumber, isBareNumber, splitSimpleAmount, composePostingAmount, evaluateMathExpr,
} from "../js/shell/format.js";

const COMMON_COMMODITIES = ["$", "₹", "€", "£", "¥", "USD", "EUR", "GBP", "INR"];
const OTHER_VALUE = "__other__";
const DEFAULT_HINT = "Leave one amount empty and hledger fills in the balancing amount.";
const SVG_NS = "http://www.w3.org/2000/svg";
const ROW_COLS = ["drag", "account", "amount", "currency", "remove"];
const DRAFT_MAX_AGE = 7 * 24 * 3600 * 1000;

function formatComputedNumber(value) {
  const rounded = Math.round(value * 1e6) / 1e6;
  return String(rounded);
}

function formatSignedNumber(value, places, commodity, grouping) {
  const num = formatNumber(value, places, commodity, grouping);
  const neg = value < 0 && Number(num.replace(/[^\d]/g, "")) !== 0;
  return `${neg ? "-" : ""}${num}`;
}

/** Crisp 2×3 six-dots drag grip SVG (created in the SVG namespace so it renders everywhere). */
function sixDotsIcon() {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 10 16");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("fill", "currentColor");
  for (const cx of [3, 7]) {
    for (const cy of [3, 8, 13]) {
      const dot = document.createElementNS(SVG_NS, "circle");
      dot.setAttribute("cx", String(cx));
      dot.setAttribute("cy", String(cy));
      dot.setAttribute("r", "1.25");
      svg.append(dot);
    }
  }
  return svg;
}

/** Crisp centered × SVG for posting remove buttons. */
function closeIcon() {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
  svg.setAttribute("stroke-linecap", "round");
  for (const [x1, y1, x2, y2] of [[3, 3, 9, 9], [9, 3, 3, 9]]) {
    const line = document.createElementNS(SVG_NS, "line");
    line.setAttribute("x1", String(x1));
    line.setAttribute("y1", String(y1));
    line.setAttribute("x2", String(x2));
    line.setAttribute("y2", String(y2));
    svg.append(line);
  }
  return svg;
}

const isCoarsePointer = () => Boolean(globalThis.matchMedia?.("(pointer: coarse)")?.matches);
const isTextInput = (el) => el?.tagName === "INPUT" && (el.type === "text" || el.type === "" || el.type === "search");
const atCaretStart = (el) => !isTextInput(el) || (el.selectionStart === 0 && el.selectionEnd === 0);
const atCaretEnd = (el) => !isTextInput(el) || (el.selectionStart === el.value.length && el.selectionEnd === el.value.length);

function focusField(el, caret = "end") {
  if (!el || el.hidden || el.disabled) return false;
  el.focus();
  if (isTextInput(el)) {
    const pos = caret === "start" ? 0 : el.value.length;
    try { el.setSelectionRange(pos, pos); } catch { /* ignore unsupported inputs */ }
  }
  return true;
}

export function mount({ root, params, close }) {
  const {
    txn = null,
    duplicate = false,
    targetFile = null,
    accounts = [],
    defaultCommodity = "",
    numberGrouping = "auto",
    commodities = null,
    descriptions = [],
    submit,
  } = params;
  const isEdit = Boolean(txn && !duplicate);
  const isDuplicate = Boolean(txn && duplicate);

  const $ = (s) => root.querySelector(s);
  const slot = (n) => root.querySelector(`[data-slot="${n}"]`);
  const form = slot("form"), rows = slot("postings"), raw = form.elements.raw, submitBtn = slot("submit");
  const hintEl = slot("hint");
  const bodyEl = $(".dialog__body");

  const commodityStyles = new Map(commodities?.styles instanceof Map ? commodities.styles : []);
  const journalCommodities = [...new Set([
    ...(commodities?.list ?? []),
    ...(defaultCommodity ? [defaultCommodity] : []),
  ].filter(Boolean))];
  const extraCommodities = [];
  const activeDefaultCommodity = commodities?.defaultCommodity || defaultCommodity || "";

  let mode = "form", busy = false, addedCount = 0;
  let activeDragCleanup = null;

  // The raw tab is a CodeMirror editor; the textarea stays as its value bridge (raw.value still works everywhere below).
  const rawEditor = createBoundEditor(raw, { dispatchInput: true, lineWrapping: false, lineNumbers: false, language: "journal" });
  const showRawPane = () => requestAnimationFrame(() => rawEditor.refresh());     // CodeMirror measures 0 while its pane is hidden

  // Track the live visual viewport so the dialog (and Raw mode editor) always stays cleanly above the mobile keyboard.
  const dialogEl = root.closest?.("dialog") ?? null;
  let vvCleanup = null;
  if (dialogEl && typeof window !== "undefined" && window.visualViewport) {
    const vv = window.visualViewport;
    let lastH = vv.height;
    const syncViewport = () => {
      const hPx = Math.round(vv.height);
      const topPx = Math.max(0, Math.round(vv.offsetTop));
      dialogEl.style.setProperty("--atx-vv-h", `${hPx}px`);
      dialogEl.style.setProperty("--atx-vv-top", `${topPx}px`);
      if (mode === "raw") requestAnimationFrame(() => rawEditor.refresh());
      if (hPx < lastH - 40 && bodyEl) {
        const active = document.activeElement;
        if (active && bodyEl.contains(active)) {
          const target = active.closest(".atx__posting, .atx__rawbox, .field") || active;
          requestAnimationFrame(() => target.scrollIntoView?.({ block: "nearest", inline: "nearest" }));
        }
      }
      lastH = hPx;
    };
    syncViewport();
    vv.addEventListener("resize", syncViewport);
    vv.addEventListener("scroll", syncViewport);
    vvCleanup = () => {
      vv.removeEventListener("resize", syncViewport);
      vv.removeEventListener("scroll", syncViewport);
      dialogEl.style.removeProperty("--atx-vv-h");
      dialogEl.style.removeProperty("--atx-vv-top");
    };
  }

  const knownAccounts = new Set();
  const knownDescriptions = new Set(descriptions);
  const fillList = (el, values) => el?.replaceChildren(...values.map((v) => h("option", { value: v })));
  fillList($("#atx-descriptions"), [...knownDescriptions]);
  Promise.resolve(accounts).then((list) => {
    for (const a of list ?? []) knownAccounts.add(a);
    fillList($("#atx-accounts"), [...knownAccounts]);
  }).catch(() => {});

  // The engine's own text for the transaction; rebuilt from its fields if it didn't send one.
  const sourceText = txn
    ? (txn.rawText?.trim() || buildTransactionText({
        date: txn.date, status: txn.status ?? "", description: txn.description, comment: txn.comment ?? "",
        postings: txn.postings.map((p) => ({ account: p.account, amountText: p.amount })),
      })).replace(/\r\n?/g, "\n")
    : "";
  const parsed = txn ? parseTxnText(sourceText) : null;
  const txnNeedsRaw = Boolean(txn && (txn.code || txn.date2 || needsRawEditing(sourceText) || !parsed));
  form.elements.date.value = isEdit ? (txn?.date || todayIso()) : todayIso();
  form.elements.description.value = txn?.description ?? "";
  if (form.elements.status) {
    const srcStatus = parsed?.status || (txn?.status === "*" || txn?.status === "!" ? txn.status : "");
    form.elements.status.value = isDuplicate ? "" : srcStatus;
  }
  if (form.elements.comment) {
    form.elements.comment.value = parsed?.comment ?? txn?.comment ?? "";
  }
  if (isEdit) {
    slot("title").textContent = "Edit transaction";
    slot("subtitle").textContent = targetFile
      ? `Editing in ${targetFile}. hledger checks that it still balances before saving.`
      : "hledger checks that it still balances before anything is saved.";
    submitBtn.textContent = "Save changes";
    slot("again-row").hidden = true;
    if (!txn.description) form.elements.description.required = false;
  } else if (isDuplicate) {
    slot("title").textContent = "Duplicate transaction";
    slot("subtitle").textContent = "Prefilled from an existing transaction with today's date.";
    submitBtn.textContent = "Add transaction";
    if (!txn.description) form.elements.description.required = false;
  }

  /** Ensures `c` appears as a selectable option across every posting's currency dropdown. */
  function registerCommodity(c) {
    const clean = String(c ?? "").trim().replace(/^"|"$/g, "");
    if (!clean) return "";
    if (!journalCommodities.includes(clean) && !COMMON_COMMODITIES.includes(clean) && !extraCommodities.includes(clean)) {
      extraCommodities.push(clean);
      for (const sel of rows.querySelectorAll('select[name="commodity"]')) populateCurrencySelect(sel, sel.value);
    }
    return clean;
  }

  function populateCurrencySelect(sel, selected) {
    const primary = [...journalCommodities, ...extraCommodities];
    const common = COMMON_COMMODITIES.filter((c) => !primary.includes(c));
    sel.replaceChildren();
    if (primary.length) {
      sel.append(h("optgroup", { label: "In this journal" }, ...primary.map((c) => h("option", { value: c }, c))));
    }
    if (common.length) {
      sel.append(h("optgroup", { label: primary.length ? "Common" : "Currency" }, ...common.map((c) => h("option", { value: c }, c))));
    }
    sel.append(
      h("option", { value: "" }, "—"),
      h("option", { value: OTHER_VALUE }, "Other…"),
    );
    sel.value = selected ?? "";
    sel.dataset.prev = sel.value;
  }

  function addRow(account = "", amountText = "", defaultCurr = activeDefaultCommodity) {
    let comm = defaultCurr;
    let amt = "";
    if (amountText) {
      const split = splitSimpleAmount(amountText);
      comm = split.commodity ? registerCommodity(split.commodity) : "";
      if (split.commodity && split.style && !commodityStyles.has(split.commodity)) {
        commodityStyles.set(split.commodity, split.style);
      }
      amt = split.amount;
    }

    const dragBtn = h("button", {
      class: "atx__drag", type: "button",
      "aria-label": "Drag to reorder posting",
      title: "Drag to reorder (or Alt+Up/Down)",
    }, sixDotsIcon());
    const amtInput = h("input", {
      class: "atx__amt-input", name: "amount", placeholder: "0.00",
      "aria-label": "Amount", autocomplete: "off", autocorrect: "off", autocapitalize: "off", spellcheck: "false", value: amt,
    });
    const curSelect = h("select", { class: "atx__cur", name: "commodity", "aria-label": "Currency" });
    populateCurrencySelect(curSelect, comm);
    const curCustom = h("input", {
      class: "atx__cur-custom", name: "commodity-custom", placeholder: "e.g. AAPL",
      "aria-label": "Custom currency or commodity", autocomplete: "off", autocorrect: "off", autocapitalize: "off", spellcheck: "false", hidden: true,
    });
    const removeBtn = h("button", {
      class: "btn btn--ghost atx__remove", type: "button",
      "aria-label": "Remove posting", title: "Remove posting",
      dataset: { act: "remove-posting" },
    }, closeIcon());
    const row = h("div", { class: "atx__posting" },
      dragBtn,
      h("input", { class: "input", name: "account", list: "atx-accounts", placeholder: "expenses:food", "aria-label": "Account", autocomplete: "off", autocorrect: "off", autocapitalize: "off", spellcheck: "false", value: account }),
      h("div", { class: "atx__amount" }, amtInput, curSelect, curCustom),
      removeBtn);
    rows.append(row);
    syncOverrideState(row);
    return row;
  }

  /** Dim the currency selector quietly if the user typed an explicit currency/annotation in the amount box. */
  function syncOverrideState(row) {
    const amt = row.querySelector('[name="amount"]').value.trim();
    const sel = row.querySelector('select[name="commodity"]');
    const isMath = evaluateMathExpr(amt).isExpr;
    sel.classList.toggle("is-overridden", Boolean(amt) && !isBareNumber(amt) && !isMath);
  }

  function commitRowMath(row) {
    const amtEl = row.querySelector('[name="amount"]');
    const ev = evaluateMathExpr(amtEl.value);
    if (ev.ok && ev.isExpr) {
      amtEl.value = formatComputedNumber(ev.value);
      syncOverrideState(row);
    }
  }

  const initialPostings = parsed?.postings?.length
    ? parsed.postings.map((p) => [p.account, p.amountText])
    : txn?.postings.length
      ? txn.postings.map((p) => [p.account, p.amount])
      : [["", ""], ["", ""]];
  initialPostings.forEach(([a, m]) => addRow(a, m));

  function readRow(row) {
    const account = row.querySelector('[name="account"]').value.trim();
    const rawAmt = row.querySelector('[name="amount"]').value.trim();
    const sel = row.querySelector('select[name="commodity"]');
    const custom = row.querySelector('[name="commodity-custom"]');
    const commodity = custom.hidden ? (sel.value === OTHER_VALUE ? (sel.dataset.prev ?? "") : sel.value) : custom.value.trim();
    let effAmt = rawAmt;
    if (rawAmt) {
      const ev = evaluateMathExpr(rawAmt);
      if (ev.ok && ev.isExpr) effAmt = formatComputedNumber(ev.value);
    }
    const amountText = composePostingAmount(effAmt, commodity, commodityStyles);
    return { row, account, rawAmt, effAmt, commodity, amountText };
  }

  const readAllRows = () => [...rows.children].map(readRow);
  const readPostings = () => readAllRows().filter((p) => p.account || p.amountText).map(({ account, amountText }) => ({ account, amountText }));
  const readForm = () => ({
    date: form.elements.date.value,
    status: form.elements.status?.value ?? "",
    description: form.elements.description.value.trim(),
    comment: form.elements.comment?.value.trim() ?? "",
    postings: readPostings(),
  });

  /** Updates the quiet hint line (math preview / live auto-balance), count, and imbalance warning banner. */
  function refreshFeedback() { computeFeedback(); saveDraft(); }
  function computeFeedback() {
    const warn = slot("warning");
    warn.hidden = true;
    const n = rows.children.length;
    slot("count").textContent = `${n} ${n === 1 ? "posting" : "postings"}`;
    const removeTitle = n <= 2 ? "Clear posting" : "Remove posting";
    for (const btn of rows.querySelectorAll(".atx__remove")) {
      btn.title = removeTitle;
      btn.setAttribute("aria-label", removeTitle);
    }
    hintEl.textContent = DEFAULT_HINT;
    hintEl.classList.remove("is-ok");
    if (mode !== "form") return;

    const all = readAllRows();
    for (const item of all) {
      const amtEl = item.row.querySelector('[name="amount"]');
      amtEl.placeholder = "0.00";
      amtEl.classList.remove("is-autobalance");
      syncOverrideState(item.row);
    }

    const focused = document.activeElement?.name === "amount" ? evaluateMathExpr(document.activeElement.value) : null;
    if (focused?.isExpr) {
      hintEl.textContent = focused.ok ? `= ${formatComputedNumber(focused.value)}` : "Incomplete expression";
    }

    const active = all.filter((p) => p.account || p.amountText);
    if (active.length < 2) return;

    const blank = active.filter((p) => !p.amountText);
    const filled = active.filter((p) => p.amountText);
    // Cost/price clauses (@ / @@) convert between commodities; let hledger balance them rather than guessing.
    if (filled.some((p) => hasCostClause(p.amountText))) return;
    const amounts = filled.map((p) => parseAmountText(p.amountText));
    if (amounts.some((a) => !a)) return;

    const byCommodity = new Map();
    for (const a of amounts) byCommodity.set(a.commodity, (byCommodity.get(a.commodity) ?? 0) + a.value);
    if (byCommodity.size !== 1) return;                     // multi-commodity: let hledger decide

    const [commodity, sum] = [...byCommodity.entries()][0];
    const places = Math.max(2, ...amounts.map((a) => a.places ?? 0));
    const style = { commodity, side: amounts[0].side, spaced: amounts[0].spaced, places };
    const eps = 0.5 * 10 ** -places;

    if (blank.length === 1 && filled.length === active.length - 1) {
      const rem = -sum;
      const blankAmtEl = blank[0].row.querySelector('[name="amount"]');
      if (Math.abs(rem) > eps) {
        const formatted = formatMoney(rem, style, numberGrouping);
        blankAmtEl.placeholder = formatSignedNumber(rem, places, commodity, numberGrouping);
        blankAmtEl.classList.add("is-autobalance");
        if (!focused?.isExpr) hintEl.textContent = `Blank posting will balance to ${formatted}.`;
      } else if (!focused?.isExpr) {
        hintEl.textContent = "Already balanced (blank posting would be 0).";
      }
      return;
    }

    if (blank.length === 0) {
      if (Math.abs(sum) > eps) {
        warn.textContent = `These postings differ by ${formatMoney(Math.abs(sum), style, numberGrouping)}.`;
        warn.hidden = false;
      } else if (!focused?.isExpr) {
        hintEl.textContent = "Balanced.";
        hintEl.classList.add("is-ok");
      }
    }
  }

  function clearInvalid() {
    for (const el of form.querySelectorAll('[aria-invalid="true"]')) el.removeAttribute("aria-invalid");
  }

  function showError(msg, { fromEngine = false } = {}) {
    const el = slot("error");
    el.replaceChildren();
    el.hidden = !msg;
    if (!msg) return;
    if (fromEngine) el.append(h("strong", {}, "hledger said:"), h("pre", { class: "banner__pre" }, msg));
    else el.append(h("span", {}, msg));
  }

  function markInvalid(el, msg) {
    clearInvalid();
    if (el) {
      el.setAttribute("aria-invalid", "true");
      focusField(el, "end");
      el.scrollIntoView?.({ block: "nearest" });
    }
    showError(msg);
  }

  function showPanes() {
    slot("pane-form").hidden = mode !== "form";
    slot("pane-raw").hidden = mode !== "raw";
    for (const r of form.querySelectorAll('[name="mode"]')) r.checked = r.value === mode;
    if (mode === "raw") showRawPane();
  }

  function setMode(next) {
    if (next === mode) return;
    if (next === "raw") {
      for (const r of [...rows.children]) {
        finishCustomCommodity(r);
        commitRowMath(r);
      }
      try { raw.value = buildTransactionText(readForm()); }
      catch (err) {
        // Stay on the form: the text can't be built losslessly yet (e.g. an amount with no account).
        for (const r of form.querySelectorAll('[name="mode"]')) r.checked = r.value === mode;
        return showError(err.message);
      }
    } else {
      if (!raw.value.trim()) {
        rows.replaceChildren();
        addRow(); addRow();
        slot("notice").hidden = true;
      } else {
        const p = parseTxnText(raw.value);
        if (!p) {
          for (const r of form.querySelectorAll('[name="mode"]')) r.checked = r.value === mode;
          return showError("Start with a valid date before switching to Form mode (or stay in Raw text).");
        }
        if (needsRawEditing(raw.value)) {
          for (const r of form.querySelectorAll('[name="mode"]')) r.checked = r.value === mode;
          return showError("This transaction has posting comments, a code, a secondary date, or multi-line comments that Form mode can't keep. Stay in Raw text to keep them.");
        }
        form.elements.date.value = p.date;
        if (form.elements.status) form.elements.status.value = p.status ?? "";
        form.elements.description.value = p.description;
        if (form.elements.comment) form.elements.comment.value = p.comment ?? "";
        rows.replaceChildren();
        p.postings.forEach((x) => addRow(x.account, x.amountText));
        if (!p.postings.length) { addRow(); addRow(); }
        slot("notice").hidden = true;
      }
    }
    mode = next;
    showPanes();
    if (mode === "raw" && !isCoarsePointer()) requestAnimationFrame(() => rawEditor.focus());
    clearInvalid();
    showError(null);
    refreshFeedback();
  }

  // A transaction with posting comments, codes, or secondary dates would lose them in Form mode: open as raw text.
  if (txnNeedsRaw) {
    raw.value = isDuplicate
      ? prepareRawDuplicate(sourceText, todayIso())
      : sourceText;
    mode = "raw";
    showPanes();
    const n = slot("notice");
    n.textContent = "This transaction has posting comments, a code, or secondary dates, so it opens as raw text to keep them.";
    n.hidden = false;
  }

  /* --------------------------------------------------- draft: silently resume Add dialog after accidental Escape / outside tap */
  const draftStoreKey = !txn && params.draftKey ? `wedger_txn_draft:${params.draftKey}` : null;
  let draftLive = false;     // false until initial state is captured, so mounting never writes a draft

  function captureState() {
    return {
      mode,
      date: form.elements.date.value,
      status: form.elements.status?.value ?? "",
      description: form.elements.description.value,
      comment: form.elements.comment?.value ?? "",
      raw: raw.value,
      again: Boolean(form.elements.again?.checked),
      rows: [...rows.children].map((row) => {
        const sel = row.querySelector('select[name="commodity"]');
        const custom = row.querySelector('[name="commodity-custom"]');
        return {
          account: row.querySelector('[name="account"]').value,
          amount: row.querySelector('[name="amount"]').value,
          commodity: custom.hidden ? (sel.value === OTHER_VALUE ? (sel.dataset.prev ?? "") : sel.value) : custom.value.trim(),
          touched: row.dataset.curTouched === "1",
        };
      }),
    };
  }

  let pristineState = captureState();

  /** True only when the user has actual unsaved edits (ignoring tab peeking, curTouched flags, and keep-open checkbox). */
  function isStateDirty(st) {
    if (st.mode === "raw") {
      const curRaw = st.raw.trim();
      if (!curRaw || /^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}$/.test(curRaw)) return false;
      return true;
    }
    if (st.date !== pristineState.date) return true;
    if ((st.status ?? "") !== (pristineState.status ?? "")) return true;
    if (st.description !== pristineState.description) return true;
    if ((st.comment ?? "") !== (pristineState.comment ?? "")) return true;
    if (st.rows.length !== pristineState.rows.length) return true;
    for (let i = 0; i < st.rows.length; i++) {
      const a = st.rows[i], b = pristineState.rows[i];
      if (a.account !== b.account || a.amount !== b.amount || a.commodity !== b.commodity) return true;
    }
    return false;
  }

  function clearDraft() {
    if (!draftStoreKey) return;
    try { localStorage.removeItem(draftStoreKey); } catch { /* storage blocked */ }
  }

  function saveDraft() {
    if (!draftStoreKey || !draftLive) return;
    const st = captureState();
    if (!isStateDirty(st)) { clearDraft(); return; }
    try { localStorage.setItem(draftStoreKey, JSON.stringify({ v: 1, t: Date.now(), base: sourceText, state: st })); } catch { /* storage blocked / full */ }
  }

  function loadDraft() {
    if (!draftStoreKey) return null;
    try {
      const d = JSON.parse(localStorage.getItem(draftStoreKey) ?? "null");
      if (!d || d.v !== 1 || !d.state || Date.now() - d.t > DRAFT_MAX_AGE) return null;
      if (d.base !== sourceText) return null;        // the transaction was edited elsewhere since
      if (!isStateDirty(d.state)) return null;       // ignore stale clean drafts (e.g. from older versions)
      return d.state;
    } catch { return null; }
  }

  function applyState(st) {
    form.elements.date.value = st.date || form.elements.date.value;
    if (form.elements.status) form.elements.status.value = st.status ?? "";
    form.elements.description.value = st.description ?? "";
    if (form.elements.comment) form.elements.comment.value = st.comment ?? "";
    if (form.elements.again) form.elements.again.checked = Boolean(st.again);
    rows.replaceChildren();
    for (const r of st.rows ?? []) {
      const row = addRow(r.account ?? "", "");
      row.querySelector('[name="amount"]').value = r.amount ?? "";
      populateCurrencySelect(row.querySelector('select[name="commodity"]'), registerCommodity(r.commodity));
      if (r.touched) row.dataset.curTouched = "1";
      syncOverrideState(row);
    }
    while (rows.children.length < 2) addRow();
    raw.value = st.raw ?? "";
    mode = st.mode === "raw" ? "raw" : "form";
    showPanes();
    slot("notice").hidden = !(txnNeedsRaw && mode === "raw");
  }

  const savedDraft = loadDraft();
  if (savedDraft) applyState(savedDraft);
  else clearDraft();
  draftLive = true;

  /* --------------------------------------------------- drag to reorder postings */
  function moveRowBy(row, dir) {
    const sibling = dir < 0 ? row.previousElementSibling : row.nextElementSibling;
    if (!sibling) return false;
    const active = document.activeElement;
    if (dir < 0) sibling.before(row);
    else sibling.after(row);
    if (active && row.contains(active)) active.focus();
    refreshFeedback();
    return true;
  }

  function startPointerDrag(e, row, handle) {
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (rows.children.length < 2) return;
    e.preventDefault();
    activeDragCleanup?.();

    const pointerId = e.pointerId;
    let startY = e.clientY;
    let dy = 0;

    rows.classList.add("is-reordering");
    row.classList.add("is-dragging");
    try { handle.setPointerCapture?.(pointerId); } catch { /* synthetic/jsdom events */ }

    const onMove = (ev) => {
      if (ev.pointerId != null && pointerId != null && ev.pointerId !== pointerId) return;
      const box = rows.getBoundingClientRect();
      const applyClamped = (rawDy) => {
        const curRect = row.getBoundingClientRect();
        const baseTop = curRect.top - dy;
        const minDy = box.top - baseTop - 4;
        const maxDy = box.bottom - (baseTop + curRect.height) + 4;
        dy = box.height > 0 ? Math.max(minDy, Math.min(maxDy, rawDy)) : rawDy;
        row.style.transform = `translateY(${dy}px)`;
      };

      applyClamped(ev.clientY - startY);

      // Swap with adjacent siblings whenever the dragged row's visual midpoint crosses theirs.
      let guard = rows.children.length;
      while (guard-- > 0) {
        const vRect = row.getBoundingClientRect();
        const center = vRect.top + vRect.height / 2;
        const prev = row.previousElementSibling;
        if (prev) {
          const pRect = prev.getBoundingClientRect();
          if (center < pRect.top + pRect.height / 2) {
            const oldTop = vRect.top - dy;
            prev.before(row);
            row.style.transform = "";
            dy = 0;
            const newTop = row.getBoundingClientRect().top;
            startY += (newTop - oldTop);
            applyClamped(ev.clientY - startY);
            continue;
          }
        }
        const next = row.nextElementSibling;
        if (next) {
          const nRect = next.getBoundingClientRect();
          if (center > nRect.top + nRect.height / 2) {
            const oldTop = vRect.top - dy;
            next.after(row);
            row.style.transform = "";
            dy = 0;
            const newTop = row.getBoundingClientRect().top;
            startY += (newTop - oldTop);
            applyClamped(ev.clientY - startY);
            continue;
          }
        }
        break;
      }
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onEnd);
      window.removeEventListener("pointercancel", onEnd);
      try { if (handle.hasPointerCapture?.(pointerId)) handle.releasePointerCapture(pointerId); } catch { /* ignore */ }
      row.style.transform = "";
      row.classList.remove("is-dragging");
      rows.classList.remove("is-reordering");
      if (activeDragCleanup === cleanup) activeDragCleanup = null;
      refreshFeedback();
    };
    const onEnd = (ev) => {
      if (ev.pointerId != null && pointerId != null && ev.pointerId !== pointerId) return;
      cleanup();
    };

    activeDragCleanup = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onEnd);
    window.addEventListener("pointercancel", onEnd);
  }

  rows.addEventListener("pointerdown", (e) => {
    const handle = e.target.closest(".atx__drag");
    if (!handle) return;
    const row = handle.closest(".atx__posting");
    if (row) startPointerDrag(e, row, handle);
  });

  /* --------------------------------------------------- currency selector logic */
  function propagateFromFirstRow(value) {
    for (const other of [...rows.children].slice(1)) {
      const sel = other.querySelector('select[name="commodity"]');
      const amt = other.querySelector('[name="amount"]').value.trim();
      if (other.dataset.curTouched !== "1" && !amt && sel && !sel.hidden) {
        sel.value = value;
        sel.dataset.prev = value;
      }
    }
  }

  function finishCustomCommodity(row, { cancel = false, focusAmount = false } = {}) {
    const sel = row.querySelector('select[name="commodity"]');
    const custom = row.querySelector('[name="commodity-custom"]');
    if (custom.hidden) return;
    const typed = custom.value.trim();
    const effectiveCancel = cancel || !typed;
    const next = effectiveCancel ? (sel.dataset.prev ?? "") : registerCommodity(typed);
    custom.hidden = true;
    custom.value = "";
    sel.hidden = false;
    populateCurrencySelect(sel, next);
    if (!effectiveCancel) {
      row.dataset.curTouched = "1";
      if (row === rows.firstElementChild) propagateFromFirstRow(sel.value);
    }
    if (focusAmount) focusField(row.querySelector('[name="amount"]'), "end");
    else if (cancel) sel.focus();
    refreshFeedback();
  }

  rows.addEventListener("change", (e) => {
    const row = e.target.closest(".atx__posting");
    if (!row || e.target.name !== "commodity") return;
    const sel = e.target;
    if (sel.value === OTHER_VALUE) {
      const custom = row.querySelector('[name="commodity-custom"]');
      sel.hidden = true;
      custom.hidden = false;
      custom.value = "";
      custom.focus();
      return;
    }
    sel.dataset.prev = sel.value;
    row.dataset.curTouched = "1";
    if (row === rows.firstElementChild) propagateFromFirstRow(sel.value);
    refreshFeedback();
  });

  rows.addEventListener("keydown", (e) => {
    if (e.target.name !== "commodity-custom") return;
    const row = e.target.closest(".atx__posting");
    if (e.key === "Enter") { e.preventDefault(); finishCustomCommodity(row, { focusAmount: true }); }
    else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finishCustomCommodity(row, { cancel: true }); }
  });

  rows.addEventListener("focusout", (e) => {
    const row = e.target.closest(".atx__posting");
    if (!row) return;
    if (e.target.name === "commodity-custom") finishCustomCommodity(row);
    else if (e.target.name === "amount") { commitRowMath(row); refreshFeedback(); }
  });

  /* --------------------------------------------------- 2D keyboard navigation */
  function curControlOf(row) {
    const custom = row.querySelector('[name="commodity-custom"]');
    return custom && !custom.hidden ? custom : row.querySelector('select[name="commodity"]');
  }

  function colOf(el) {
    if (el.matches(".atx__drag")) return "drag";
    if (el.name === "account") return "account";
    if (el.name === "amount") return "amount";
    if (el.name === "commodity" || el.name === "commodity-custom") return "currency";
    if (el.matches(".atx__remove")) return "remove";
    return null;
  }

  function fieldInRow(row, col) {
    if (!row) return null;
    if (col === "drag") return row.querySelector(".atx__drag");
    if (col === "account") return row.querySelector('[name="account"]');
    if (col === "amount") return row.querySelector('[name="amount"]');
    if (col === "currency") return curControlOf(row);
    if (col === "remove") return row.querySelector(".atx__remove");
    return null;
  }

  /**
   * True while the browser's <datalist> suggestions are plausibly showing for this field (some known value contains
   * what was typed, without being exactly it). Up/Down then belong to that list, not to field navigation.
   */
  function suggestionsLikelyOpen(el) {
    const pool = el.name === "account" ? knownAccounts : el.name === "description" ? knownDescriptions : null;
    const typed = el.value.trim().toLowerCase();
    if (!pool || !typed) return false;
    for (const v of pool) {
      const lv = v.toLowerCase();
      if (lv !== typed && lv.includes(typed)) return true;
    }
    return false;
  }

  function handleFormArrows(e) {
    if (mode !== "form" || e.isComposing) return;
    if (!["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key)) return;
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;

    const el = e.target;
    const postingRow = el.closest?.(".atx__posting");

    // Alt+Up / Alt+Down reorders the focused posting row.
    if (e.altKey) {
      if (postingRow && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        e.preventDefault();
        moveRowBy(postingRow, e.key === "ArrowUp" ? -1 : 1);
      }
      return;
    }

    const addBtn = $('[data-act="add-posting"]');
    const againRow = slot("again-row");
    const againInput = form.elements.again;
    const cancelBtn = $('[data-act="cancel"]');
    const rowList = [...rows.children];

    // Inside a posting row
    if (postingRow) {
      const idx = rowList.indexOf(postingRow);
      const col = colOf(el);
      if (!col || idx < 0) return;

      if (el.tagName === "SELECT" && e.key !== "ArrowUp" && e.key !== "ArrowDown") return;   // native: changes the option in some browsers

      if (e.key === "ArrowUp") {
        if (el.tagName === "SELECT" || suggestionsLikelyOpen(el)) return;   // native option / suggestion selection
        e.preventDefault();
        if (idx > 0) focusField(fieldInRow(rowList[idx - 1], col), "end");
        else focusField(col === "drag" ? form.elements.date : form.elements.description, "end");
        return;
      }
      if (e.key === "ArrowDown") {
        if (el.tagName === "SELECT" || suggestionsLikelyOpen(el)) return;   // native option / suggestion selection
        e.preventDefault();
        if (idx < rowList.length - 1) focusField(fieldInRow(rowList[idx + 1], col), "end");
        else focusField(addBtn);
        return;
      }
      if (e.key === "ArrowRight") {
        if (!atCaretEnd(el)) return;
        const ci = ROW_COLS.indexOf(col);
        if (ci >= 0 && ci < ROW_COLS.length - 1) {
          e.preventDefault();
          focusField(fieldInRow(postingRow, ROW_COLS[ci + 1]), "start");
        }
        return;
      }
      if (e.key === "ArrowLeft") {
        if (!atCaretStart(el)) return;
        const ci = ROW_COLS.indexOf(col);
        if (ci > 0) {
          e.preventDefault();
          focusField(fieldInRow(postingRow, ROW_COLS[ci - 1]), "end");
        }
        return;
      }
      return;
    }

    // Header row: Date (leave ArrowUp/ArrowDown native so keyboard date segments can be incremented/decremented) & Description
    if (el === form.elements.date) {
      return;
    }
    if (el === form.elements.description) {
      if ((e.key === "ArrowDown" || e.key === "ArrowUp") && suggestionsLikelyOpen(el)) return;
      if (e.key === "ArrowDown" && rowList.length) {
        e.preventDefault();
        focusField(fieldInRow(rowList[0], "account"), "end");
      } else if (e.key === "ArrowLeft" && atCaretStart(el)) {
        e.preventDefault();
        focusField(form.elements.date);
      } else if (e.key === "ArrowRight" && atCaretEnd(el) && form.elements.status) {
        e.preventDefault();
        focusField(form.elements.status);
      }
      return;
    }
    if (el === form.elements.comment) {
      if (e.key === "ArrowUp") {
        e.preventDefault();
        focusField(form.elements.description, "end");
      } else if (e.key === "ArrowDown" && rowList.length) {
        e.preventDefault();
        focusField(fieldInRow(rowList[0], "account"), "end");
      }
      return;
    }

    // "+ Add posting" button
    if (el === addBtn) {
      if (e.key === "ArrowUp" && rowList.length) {
        e.preventDefault();
        focusField(fieldInRow(rowList[rowList.length - 1], "account"), "end");
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        focusField(!againRow.hidden ? againInput : submitBtn);
      }
      return;
    }

    // "Keep this window open" checkbox
    if (el === againInput) {
      if (e.key === "ArrowUp") { e.preventDefault(); focusField(addBtn); }
      else if (e.key === "ArrowDown") { e.preventDefault(); focusField(submitBtn); }
      return;
    }

    // Dialog footer buttons
    if (el === cancelBtn || el === submitBtn) {
      if (e.key === "ArrowUp") {
        e.preventDefault();
        focusField(!againRow.hidden ? againInput : addBtn);
      } else if (el === cancelBtn && e.key === "ArrowRight") {
        e.preventDefault();
        focusField(submitBtn);
      } else if (el === submitBtn && e.key === "ArrowLeft") {
        e.preventDefault();
        focusField(cancelBtn);
      }
    }
  }

  root.addEventListener("click", (e) => {
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act === "cancel") { clearDraft(); draftLive = false; close(addedCount > 0 ? true : null); }
    if (act === "add-posting") {
      const firstRow = rows.firstElementChild;
      const firstCurr = firstRow ? readRow(firstRow).commodity : activeDefaultCommodity;
      const row = addRow("", "", firstCurr || activeDefaultCommodity);
      focusField(row.querySelector('[name="account"]'), "start");
      row.scrollIntoView?.({ block: "nearest" });
      refreshFeedback();
    }
    if (act === "remove-posting") {
      const row = e.target.closest(".atx__posting");
      if (!row) return;
      if (rows.children.length <= 2) {
        finishCustomCommodity(row, { cancel: true });
        const acct = row.querySelector('[name="account"]');
        const amt = row.querySelector('[name="amount"]');
        acct.value = "";
        amt.value = "";
        acct.removeAttribute("aria-invalid");
        amt.removeAttribute("aria-invalid");
        syncOverrideState(row);
      } else {
        const hadFocus = row.contains(document.activeElement);
        const neighbor = row.nextElementSibling || row.previousElementSibling;
        row.remove();
        if (hadFocus && neighbor) focusField(neighbor.querySelector('[name="account"]'), "end");
      }
      refreshFeedback();
    }
  });

  root.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
      e.preventDefault();
      form.requestSubmit();
      return;
    }
    handleFormArrows(e);
  });

  root.addEventListener("input", (e) => {
    e.target?.removeAttribute?.("aria-invalid");
    refreshFeedback();
    if (!slot("error").hidden) showError(null);
  });
  form.elements.status?.addEventListener("change", () => refreshFeedback());
  form.querySelectorAll('[name="mode"]').forEach((r) => r.addEventListener("change", () => r.checked && setMode(r.value)));

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (busy) return;
    clearInvalid();
    let text, submitted = null;
    if (mode === "raw") {
      text = raw.value.trim();
      if (!parseTxnText(text)) return showError("Start with a date, e.g. 2026-10-20 Groceries.");
    } else {
      for (const r of [...rows.children]) {
        finishCustomCommodity(r);
        commitRowMath(r);
      }
      const data = readForm();
      submitted = data;
      if (!data.date) return markInvalid(form.elements.date, "Pick a date.");
      if (!data.description && (!txn || txn.description)) return markInvalid(form.elements.description, "Add a description.");
      const allRows = readAllRows();
      const missingAcct = allRows.find((p) => p.amountText && !p.account);
      if (missingAcct) {
        return markInvalid(missingAcct.row.querySelector('[name="account"]'), "Add an account for every posting.");
      }
      const singlePostingAllowed = data.postings.length === 1 && (
        Boolean(txn && txn.postings?.length === 1)
        || /^[\(\[]/.test(data.postings[0].account)
        || /=/.test(data.postings[0].amountText)
        || parseAmountText(data.postings[0].amountText)?.value === 0
      );
      if (data.postings.length === 0 || (data.postings.length < 2 && !singlePostingAllowed)) {
        let bad = allRows.find((p) => !p.account);
        if (!bad) {
          const added = addRow();
          bad = { row: added };
        }
        return markInvalid(bad.row.querySelector('[name="account"]'), "Add at least two postings, each with an account.");
      }
      try { text = buildTransactionText(data); }
      catch (err) { return showError(err.message); }
    }
    busy = true; submitBtn.disabled = true; submitBtn.setAttribute("aria-busy", "true");
    const label = submitBtn.textContent; submitBtn.textContent = "Checking…";
    let error;
    try { error = await submit(text); } catch (err) { error = { error: err?.message ?? String(err), fromEngine: false }; }
    busy = false; submitBtn.disabled = false; submitBtn.removeAttribute("aria-busy"); submitBtn.textContent = label;
    if (error) {
      if (typeof error === "object" && error !== null && "error" in error) {
        showError(error.error, { fromEngine: !!error.fromEngine });
      } else {
        showError(error, { fromEngine: true });
      }
      return;
    }
    clearDraft(); draftLive = false;

    if (!isEdit && form.elements.again?.checked) {
      addedCount++;
      const learned = submitted ?? parseTxnText(text);
      if (learned) {
        for (const p of learned.postings ?? []) if (p.account) knownAccounts.add(p.account);
        if (learned.description) knownDescriptions.add(learned.description);
        fillList($("#atx-accounts"), [...knownAccounts]);
        fillList($("#atx-descriptions"), [...knownDescriptions]);
      }
      slot("batch-status").textContent = `Added ${addedCount} ${addedCount === 1 ? "transaction" : "transactions"}. Add another, or press Done.`;
      $('[data-act="cancel"]').textContent = "Done";
      if (mode === "raw") {
        const nextDate = learned?.date || form.elements.date.value || todayIso();
        form.elements.date.value = nextDate;
        raw.value = `${nextDate} `;
        if (!isCoarsePointer()) requestAnimationFrame(() => rawEditor.focus());
      } else {
        form.elements.description.value = "";
        if (form.elements.status) form.elements.status.value = "";
        if (form.elements.comment) form.elements.comment.value = "";
        rows.replaceChildren();
        addRow(); addRow();
        computeFeedback();
        if (!isCoarsePointer()) form.elements.description.focus();
      }
      showError(null);
      pristineState = captureState();
      draftLive = true;
      return;
    }

    close(true);
  });

  computeFeedback();
  // On touch devices, let the user see an existing transaction or restored draft before popping the keyboard.
  if (!((savedDraft || txn) && isCoarsePointer())) {
    if (mode === "raw") requestAnimationFrame(() => rawEditor.focus());
    else form.elements.description.focus();
  }
  return {
    dispose() {
      if (draftLive) saveDraft();
      vvCleanup?.();
      activeDragCleanup?.();
      rawEditor.destroy();
    },
  };
}
