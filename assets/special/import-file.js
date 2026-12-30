/* special/import-file.js — import a journal, time log or bank CSV.
 *
 * Journals and CSVs are previewed with the real hledger engine before anything is saved: a CSV is converted with
 * its rules, a journal is parsed. .timeclock and .timedot text never goes near the engine: Wedger's own parsers
 * (js/shell/time-import.js) check it, and when text is added to an existing time file the MERGED file is checked.
 * The Import button only unlocks once there is something valid to import — except that a time file with errors can
 * be imported on purpose, as is, to repair it in the editor (an explicit choice, never the default).
 */
import { h, extOf, fileUri, debounce, formatBytes } from "../js/shell/core.js";
import { fileLinkEl } from "../js/shell/file-icons.js";
import { createBoundEditor } from "../js/codemirror/bundle.js";
import { timeKindOf, formatDuration, formatHours, formatDateLabel, plural } from "../js/shell/time-format.js";
import { planTimeImport } from "../js/shell/time-import.js";
import { readZip } from "../js/shell/zip.js";
import {
  normalizeImportFilename,
  normalizeImportPath,
  detectCommonRootFolder,
  stripRootFolder,
  uniqueImportName,
  preflightBatchPaths,
} from "../js/shell/import-utils.js";
import { isJournalExt, SANITIZE_SEGMENT_RE } from "../js/shell/paths.js";

const PREVIEW_LINES = 14;
const INCLUDE_RE = /^!?include[ \t]/m;
const sameImportFamily = (a, b) => a === b || (isJournalExt(a) && isJournalExt(b));

/* ----------------------------------------------------------------- CSV peek */
/** Small CSV reader for the preview table only (hledger does the real parsing). */
export function peekCsv(text, maxRows = 6) {
  const first = text.split(/\r\n|\n|\r/).find((l) => l.trim()) ?? "";
  const sep = [",", ";", "\t", "|"].map((s) => [s, first.split(s).length]).sort((a, b) => b[1] - a[1])[0][0];
  const rows = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < text.length && rows.length <= maxRows; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"' && cell.length === 0) quoted = true;
    else if (c === sep) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.some((x) => x.trim())) rows.push(row);
      row = [];
    } else cell += c;
  }
  if ((cell || row.length) && rows.length <= maxRows) { row.push(cell); if (row.some((x) => x.trim())) rows.push(row); }
  const total = text.split(/\r\n|\n|\r/).filter((l) => l.trim()).length;
  return { separator: sep, header: rows[0] ?? [], rows: rows.slice(1, maxRows + 1), totalLines: total };
}

/** Best-effort starter rules from the header row. Always shown as a suggestion to review. */
export function suggestRules(peek, defaultCommodity = "") {
  const used = new Set();
  const take = (field) => {
    if (!field || used.has(field)) return "";
    if (field === "amount" && (used.has("amount-in") || used.has("amount-out"))) return "";
    if ((field === "amount-in" || field === "amount-out") && used.has("amount")) return "";
    used.add(field);
    return field;
  };
  const names = peek.header.map((raw) => {
    const n = raw.trim().toLowerCase();
    if (/^(txn |transaction |value |posting )?date$|^date\b/.test(n)) return take("date");
    if (/desc|narrat|particular|memo|detail|payee|remark/.test(n)) return take("description");
    if (/^(debit|withdraw|paid out|dr)\b|withdrawal/.test(n)) return take("amount-out");
    if (/^(credit|deposit|paid in|cr)\b/.test(n)) return take("amount-in");
    if (/amount/.test(n)) return take("amount");
    if (/balance/.test(n)) return take("balance");
    if (/^currency$/.test(n)) return take("currency");
    return "";
  });
  const dateCol = names.indexOf("date");
  const sample = dateCol >= 0 ? (peek.rows[0]?.[dateCol] ?? "").trim() : "";
  let fmt = "%Y-%m-%d";
  const m = /^(\d{1,4})([-/.])(\d{1,2})\2(\d{1,4})$/.exec(sample);
  if (m) {
    const [, a, sep, b, c] = m;
    if (a.length === 4) fmt = `%Y${sep}%m${sep}%d`;
    else if (Number(a) > 12) fmt = `%d${sep}%m${sep}${c.length === 4 ? "%Y" : "%y"}`;
    else if (Number(b) > 12) fmt = `%m${sep}%d${sep}${c.length === 4 ? "%Y" : "%y"}`;
    else fmt = `%d${sep}%m${sep}${c.length === 4 ? "%Y" : "%y"}`;       // ambiguous: day-first, the common case in India
  }
  const lines = ["skip 1", `fields ${names.join(", ")}`, `date-format ${fmt}`];
  if (peek.separator !== ",") lines.splice(1, 0, `separator ${peek.separator === "\t" ? "TAB" : peek.separator}`);
  if (defaultCommodity && !used.has("currency")) lines.push(`currency ${defaultCommodity}`);
  lines.push("account1 assets:bank");
  return lines.join("\n") + "\n";
}

/* ---------------------------------------------------------------- controller */
export function mount({ root, view, host }) {
  const form = root.querySelector('[data-slot="form"]');
  const el = form.elements;
  // Both text boxes are CodeMirror editors over their textareas (value bridges), destroyed when the view closes.
  const mountEditor = (ta) => createBoundEditor(ta, { dispatchInput: true, lineWrapping: false, lineNumbers: !!host.settings.get("lineNumbers") });
  const editors = [mountEditor(el.pasteText), mountEditor(el.rules)];
  const refreshEditors = () => requestAnimationFrame(() => editors.forEach((ed) => ed.refresh()));   // they measure 0 while hidden
  const slot = (n) => root.querySelector(`[data-slot="${n}"]`);
  const st = { src: "file", picked: null, batch: null, preview: { state: "empty" }, busy: false };
  let seq = 0, planned = Promise.resolve();

  /* ---------- source ---------- */
  const isBatch = () => st.src === "file" && !!st.batch;
  const source = () => {
    if (st.src === "file") return st.picked;
    const text = el.pasteText.value;
    return text.trim() ? { name: `pasted${el.pasteType.value}`, text, size: new Blob([text]).size } : null;
  };
  const ext = () => extOf(source()?.name ?? "");
  const isCsv = () => ext() === ".csv";
  const isRules = () => ext() === ".rules";
  const isPrices = () => ext() === ".prices";
  const targetExt = () => (isCsv() ? ".journal" : ext());
  const timeKind = () => timeKindOf(source()?.name ?? "");
  const TIME_STATES = ["time-ok", "time-warn", "time-error"];

  function setSrc(next) {
    st.src = next;
    root.querySelectorAll("[data-src]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.src === next)));
    slot("src-file").hidden = next !== "file";
    slot("src-paste").hidden = next !== "paste";
    refreshEditors();
    onSourceChanged();
  }
  root.querySelectorAll("[data-src]").forEach((b) => b.addEventListener("click", () => setSrc(b.dataset.src)));

  /** Reads all files inside dropped DataTransferItems, recursing into folders when supported. */
  async function collectDroppedFiles(dataTransfer) {
    const items = [...(dataTransfer?.items ?? [])];
    const entries = items.map((it) => it.webkitGetAsEntry?.()).filter(Boolean);
    if (!entries.length) {
      return { files: [...(dataTransfer?.files ?? [])].map((f) => ({ file: f, relPath: f.webkitRelativePath || f.name })), fromFolder: false };
    }
    const out = [];
    let fromFolder = false;
    const readEntry = async (entry, prefix = "") => {
      if (entry.isFile) {
        const file = await new Promise((resolve, reject) => entry.file(resolve, reject));
        out.push({ file, relPath: prefix ? `${prefix}/${entry.name}` : entry.name });
      } else if (entry.isDirectory) {
        fromFolder = true;
        const reader = entry.createReader();
        const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
        for (;;) {
          const batch = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
          if (!batch.length) break;
          for (const child of batch) await readEntry(child, nextPrefix);
        }
      }
    };
    for (const entry of entries) await readEntry(entry, "");
    return { files: out, fromFolder };
  }

  async function pickMany(fileList, { fromFolder = false, relPathOf = null } = {}) {
    const rawList = [...(fileList ?? [])].filter(Boolean);
    if (!rawList.length) return;
    const list = rawList.map((entry) => (entry?.file ? entry : { file: entry, relPath: relPathOf ? relPathOf(entry) : (entry.webkitRelativePath || entry.name) }));
    const hasNested = fromFolder || list.some((x) => x.relPath.includes("/"));

    // Single non-zip flat file -> standard rich single-file preview flow.
    if (!hasNested && list.length === 1 && extOf(list[0].file.name) !== ".zip") {
      const file = list[0].file;
      const norm = normalizeImportFilename(file.name);
      if (!norm) {
        return host.notify("That file type isn't supported. Choose .journal, .hledger, .ledger, .j, .prices, .csv, .rules, .timeclock, .timedot, .txt, or .zip.", "error");
      }
      let text;
      try { text = await file.text(); } catch { return host.notify("That file couldn't be read.", "error"); }
      st.batch = null;
      st.picked = { name: norm.name, originalName: norm.originalName, renamed: norm.renamed, text, size: file.size };
      el.newName.value = "";
      if (norm.ext === ".csv") el.saveRules.checked = true;
      onSourceChanged();
      return;
    }

    // Multiple files, a folder, or a .zip archive -> batch import flow preserving folder structure.
    const dec = new TextDecoder("utf-8", { fatal: false });
    const rawItems = [];
    const skipped = [];
    for (const { file, relPath } of list) {
      if (extOf(file.name) === ".zip") {
        let entries;
        try { entries = await readZip(await file.arrayBuffer()); }
        catch (err) { return host.notify(err?.message ?? `Couldn't read ${file.name}.`, "error"); }
        for (const entry of entries) {
          const norm = normalizeImportPath(entry.path || entry.name);
          if (!norm) { skipped.push(entry.path || entry.name); continue; }
          rawItems.push({ rawName: norm.name, originalName: entry.path || entry.name, text: dec.decode(entry.data), size: entry.data.byteLength });
        }
      } else {
        const usePath = hasNested ? relPath : file.name;
        const norm = hasNested ? normalizeImportPath(usePath) : normalizeImportFilename(usePath);
        if (!norm) { skipped.push(usePath); continue; }
        let text;
        try { text = await file.text(); } catch { skipped.push(usePath); continue; }
        rawItems.push({ rawName: norm.name, originalName: usePath, text, size: file.size });
      }
    }
    if (!rawItems.length) {
      return host.notify("No supported files were found. Choose .journal, .hledger, .ledger, .prices, .csv, .rules, .timeclock, .timedot, .txt, or .zip.", "error");
    }
    const commonRoot = detectCommonRootFolder(rawItems.map((x) => x.rawName));
    const stripDefault = !!commonRoot && fromFolder;
    st.picked = null;
    const label = fromFolder && commonRoot
      ? `${commonRoot}/`
      : list.length === 1 ? list[0].file.name : `${list.length} files selected`;
    const totalSize = rawItems.reduce((n, f) => n + f.size, 0);
    st.batch = { label, rawItems, commonRoot, stripRoot: stripDefault, skipped, totalSize };
    if (el.stripRoot) el.stripRoot.checked = stripDefault;
    onSourceChanged();
  }
  el.file.addEventListener("change", () => { pickMany(el.file.files); el.file.value = ""; });
  el.folder?.addEventListener("change", () => { pickMany(el.folder.files, { fromFolder: true }); el.folder.value = ""; });
  const dz = slot("dropzone");
  dz.addEventListener("dragover", (e) => { e.preventDefault(); dz.classList.add("is-over"); });
  dz.addEventListener("dragleave", () => dz.classList.remove("is-over"));
  dz.addEventListener("drop", async (e) => {
    e.preventDefault();
    dz.classList.remove("is-over");
    const dropped = await collectDroppedFiles(e.dataTransfer);
    pickMany(dropped.files, { fromFolder: dropped.fromFolder });
  });
  el.pasteText.addEventListener("input", onSourceChanged);
  el.pasteType.addEventListener("change", onSourceChanged);
  root.addEventListener("click", async (e) => {
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act === "remove-file") { st.picked = null; st.batch = null; onSourceChanged(); }
    if (act === "suggest-rules") {
      const src = source();
      if (!src) return;
      if (el.rules.value.trim() && !(await host.dialogs.confirm({ title: "Replace your rules?", message: "The rules you've written will be replaced by a suggestion based on the CSV's columns.", confirmLabel: "Replace" }))) return;
      el.rules.value = suggestRules(peekCsv(src.text), host.settings.get("defaultCommodity"));
      replan();
    }
  });

  /* ---------- rules ---------- */
  function rulesNameFor(src) {
    const raw = src && st.src === "file" ? src.name : "imported.csv";
    const clean = raw.replace(SANITIZE_SEGMENT_RE, "_").replace(/^\.+/, "") || "imported.csv";
    const suffix = ".rules";
    return `${clean.slice(0, 100 - suffix.length)}${suffix}`;
  }
  function paintSaveRulesLabel() {
    const src = source();
    const rulesName = rulesNameFor(src);
    const exists = !!src && isCsv() && host.files.exists(rulesName);
    slot("rules-name").replaceChildren(exists ? fileLinkEl(rulesName, host) : document.createTextNode(rulesName));
    const note = slot("rules-exists-note");
    if (note) {
      note.hidden = !exists;
      note.textContent = exists ? " (already exists — won't be overwritten)" : "";
    }
  }
  function renderSavedRules() {
    const rules = host.files.list().filter((f) => extOf(f.name) === ".rules");
    el.savedRules.replaceChildren(h("option", { value: "" }, rules.length ? "Use a saved rules file…" : "No saved rules files yet"),
      ...rules.map((f) => h("option", { value: f.name }, f.name)));
    el.savedRules.disabled = !rules.length;
  }
  el.savedRules.addEventListener("change", () => {
    if (!el.savedRules.value) return;
    el.rules.value = host.files.get(el.savedRules.value)?.content ?? "";
    el.saveRules.checked = false; el.savedRules.value = "";
    replan();
  });
  el.rulesFile.addEventListener("change", async () => {
    const f = el.rulesFile.files[0];
    if (f) {
      try { el.rules.value = await f.text(); el.saveRules.checked = false; replan(); }
      catch { host.notify("That rules file couldn't be read.", "error"); }
    }
    el.rulesFile.value = "";
  });
  el.rules.addEventListener("input", () => replan());

  /* ---------- destination ---------- */
  function renderTargets() {
    // Compatible types only: .journal and .hledger share the journal family; timeclock never meets timedot or journal.
    const wantExt = targetExt() || ".journal";
    const options = host.files.list().filter((f) => sameImportFamily(extOf(f.name), wantExt)).map((f) => f.name);
    for (const sel of [el.target, el.replaceTarget]) {
      const keep = sel.value;
      if (options.length) {
        sel.replaceChildren(...options.map((n) => h("option", { value: n }, n)));
        if (options.includes(keep)) sel.value = keep;
        sel.disabled = false;
      } else {
        sel.replaceChildren(h("option", { value: "" }, `No ${wantExt} files yet`));
        sel.disabled = true;
      }
    }
  }
  const needsPathReplan = () => isJournalExt(ext()) && INCLUDE_RE.test(source()?.text ?? "");
  function previewFilePath() {
    const dest = form.elements.dest.value;
    if (dest === "append") return el.target.value || "";
    if (dest === "replace") return el.replaceTarget.value || "";
    const raw = el.newName.value.trim() || el.newName.placeholder || "";
    return raw ? host.files.normalize(raw, targetExt() || ".journal") : "";
  }
  function showDest() {
    const dest = form.elements.dest.value;
    root.querySelectorAll("[data-for]").forEach((f) => { f.hidden = f.dataset.for !== dest; });
    updateSubmit();
  }
  form.querySelectorAll('[name="dest"]').forEach((r) => r.addEventListener("change", () => { showDest(); if (timeKind() || needsPathReplan()) replan(); }));
  form.querySelectorAll('[name="batchPolicy"]').forEach((r) => r.addEventListener("change", () => { if (isBatch()) setPreview({ state: "batch" }); }));
  el.stripRoot?.addEventListener("change", () => {
    if (st.batch) {
      st.batch.stripRoot = !!el.stripRoot.checked;
      setPreview({ state: "batch" });
    }
  });
  el.target.addEventListener("change", () => { if (timeKind() || needsPathReplan()) replan(); });
  el.replaceTarget.addEventListener("change", () => { if (needsPathReplan()) replan(); });
  const destError = (msg) => { const p = slot("dest-error"); p.textContent = msg ?? ""; p.hidden = !msg; };
  const batchError = (msg) => { const p = slot("batch-error"); if (p) { p.textContent = msg ?? ""; p.hidden = !msg; } };
  el.newName.addEventListener("input", () => { destError(null); if (needsPathReplan()) replan(); });

  /* ---------- preview ---------- */
  const PILLS = {
    empty: ["Waiting for a file", ""], "needs-rules": ["Rules needed", "warn"], loading: ["Checking…", ""],
    ok: ["Ready", "ok"], batch: ["Ready", "ok"], error: ["Needs attention", "error"], "engine-error": ["Not checked", "warn"],
    "time-ok": ["Ready", "ok"], "time-warn": ["Ready, with warnings", "warn"], "time-error": ["Has errors", "error"],
  };
  const entries = (n) => (n === 1 ? "entry" : "entries");
  // "Allow importing with errors" is remembered across re-renders of the preview; it resets when the source changes.
  const repair = h("input", { type: "checkbox", name: "repair" });
  repair.addEventListener("change", updateSubmit);
  const repairRow = h("label", { class: "check", style: "margin-top:.8rem" }, repair,
    h("span", {}, "Import it anyway, exactly as it is, so I can fix the errors in the editor."));

  /** What the native parser found, as preview elements. */
  function timeBlocks(p) {
    const plan = p.plan, st2 = plan.stats, out = [];
    const facts = [];
    if (plan.kind === "timeclock") {
      facts.push(`${st2.completed} completed ${plural(st2.completed, "session")}`, `${formatDuration(st2.completedSeconds)} (${formatHours(st2.completedSeconds)} h)`);
      if (st2.running) facts.push(`${st2.running} still running`);
      if (st2.invalid) facts.push(`${st2.invalid} with problems`);
      if (st2.accounts.length) facts.push(`${st2.accounts.length} ${plural(st2.accounts.length, "account")}`);
    } else {
      facts.push(`${st2.days} ${plural(st2.days, "day")}`, `${st2.postings} ${entries(st2.postings)}`, `${formatDuration(st2.totalSeconds)} (${formatHours(st2.totalSeconds)} h)`);
      if (st2.skipped) facts.push(`${st2.skipped} can't be counted`);
    }
    if (st2.firstDate) facts.push(st2.firstDate === st2.lastDate ? formatDateLabel(st2.firstDate) : `${formatDateLabel(st2.firstDate)} – ${formatDateLabel(st2.lastDate)}`);
    out.push(h("div", { class: "imp-preview__label" }, "What's in it"), h("div", { class: "imp-cols", style: "margin-bottom:.4rem" }, ...facts.map((f) => h("span", { class: "chip" }, f))));
    if (plan.kind === "timedot" && st2.types.length) out.push(h("div", { class: "tv-types", style: "margin-top:.3rem" }, "By type:", ...st2.types.map((t) => h("span", { class: "tv-type" }, h("b", {}, t.type), formatDuration(t.seconds)))));
    for (const n of plan.notes) out.push(h("div", { class: "banner banner--warn", style: "margin-top:.6rem" }, n));
    if (plan.issues.length) {
      const where = (d) => { const l = d.line - plan.lineOffset; return plan.mode === "append" && l > 0 ? `line ${l} of this text` : `line ${d.line}${plan.mode === "append" ? " of the file" : ""}`; };
      out.push(h("div", { class: "imp-preview__label", style: "margin-top:.8rem" }, `${plan.counts.error ? `${plan.counts.error} ${plural(plan.counts.error, "error")}` : ""}${plan.counts.error && plan.counts.warning ? ", " : ""}${plan.counts.warning ? `${plan.counts.warning} ${plural(plan.counts.warning, "warning")}` : ""}`),
        h("ul", { class: "tv-issues__list", style: "padding:0" }, ...plan.issues.slice(0, 10).map((d) => h("li", { class: "tv-issue" },
          h("span", { class: `tv-issue__sev tv-issue__sev--${d.severity}` }, d.severity === "error" ? "Error" : "Warning"),
          h("span", { class: "tv-issue__msg" }, d.message), h("span", { class: "tv-note" }, where(d))))),
        plan.issues.length > 10 ? h("p", { class: "imp-preview__more" }, `…and ${plan.issues.length - 10} more`) : null);
    }
    if (plan.counts.error) {
      out.push(h("div", { class: "banner banner--error", role: "alert", style: "margin-top:.8rem" },
        h("strong", {}, "This isn't a valid file yet."), " Totals leave out whatever has an error. You can import it as it is and fix it in the editor."), repairRow);
    }
    return out.filter(Boolean);
  }

  const codeBlock = (text, lines = PREVIEW_LINES) => {
    const all = text.replace(/\s+$/, "").split("\n");
    return [h("pre", { class: "imp-code", tabindex: "0" }, all.slice(0, lines).join("\n")),
      all.length > lines ? h("p", { class: "imp-preview__more" }, `…and ${all.length - lines} more lines`) : null];
  };
  const tableBlock = (peek) => h("div", { class: "imp-table-wrap", tabindex: "0" }, h("table", { class: "imp-table" },
    h("thead", {}, h("tr", {}, ...peek.header.map((c) => h("th", { scope: "col" }, c)))),
    h("tbody", {}, ...peek.rows.map((r) => h("tr", {}, ...peek.header.map((_, i) => h("td", {}, r[i] ?? "")))))));

  function resolvedBatchItems() {
    if (!st.batch) return [];
    const strip = st.batch.stripRoot && st.batch.commonRoot ? st.batch.commonRoot : null;
    const seenLower = new Set();
    return st.batch.rawItems.map((item) => {
      const baseName = strip ? stripRootFolder(item.rawName, strip) : item.rawName;
      const name = uniqueImportName(baseName, (c) => seenLower.has(c.toLowerCase()));
      seenLower.add(name.toLowerCase());
      return { ...item, name };
    });
  }

  function batchPlan() {
    if (!st.batch) return { items: [], toWrite: [], skippedExisting: 0, skippedUnsupported: [] };
    const items = resolvedBatchItems();
    const policy = form.elements.batchPolicy?.value ?? "skip";
    const existingList = host.files.list().map((f) => f.name);
    const existingByLower = new Map(existingList.map((n) => [n.toLowerCase(), n]));
    const takenLower = new Set(existingByLower.keys());
    const toWrite = [];
    let skippedExisting = 0;
    for (const item of items) {
      const existingName = existingByLower.get(item.name.toLowerCase()) ?? null;
      if (existingName && policy === "skip") { skippedExisting++; continue; }
      if (existingName && policy === "rename") {
        const finalName = uniqueImportName(item.name, (c) => takenLower.has(c.toLowerCase()));
        takenLower.add(finalName.toLowerCase());
        toWrite.push({ ...item, finalName, action: "create" });
      } else if (existingName) {
        toWrite.push({ ...item, finalName: existingName, action: "overwrite" });
      } else {
        takenLower.add(item.name.toLowerCase());
        toWrite.push({ ...item, finalName: item.name, action: "create" });
      }
    }
    return { items, toWrite, skippedExisting, skippedUnsupported: st.batch.skipped };
  }

  function setPreview(p) {
    st.preview = p;
    const [label, tone] = PILLS[p.state];
    const pill = slot("pill");
    if (p.state === "batch" && st.batch) {
      const n = st.batch.rawItems.length;
      pill.textContent = `${n} ${n === 1 ? "file" : "files"}`;
    } else {
      pill.textContent = p.state === "ok" && p.count != null ? `${p.count} ${p.count === 1 ? "transaction" : "transactions"}` : label;
      if (TIME_STATES.includes(p.state)) pill.textContent = label;
    }
    pill.className = "chip";
    if (tone) pill.dataset.tone = tone;
    else delete pill.dataset.tone;
    const box = slot("preview");
    box.replaceChildren();
    if (p.state === "empty") box.append(h("p", { class: "imp-preview__empty" }, "Choose a file or paste some text and a preview will appear here."));
    if (p.state === "batch" && st.batch) {
      const bp = batchPlan();
      const policy = form.elements.batchPolicy?.value ?? "skip";
      box.append(
        h("div", { class: "imp-preview__label" }, `Files to import · ${bp.items.length}`),
        h("div", { class: "imp-table-wrap", tabindex: "0" },
          h("table", { class: "imp-table" },
            h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "File"), h("th", { scope: "col" }, "Size"), h("th", { scope: "col" }, "Status"))),
            h("tbody", {}, ...bp.items.map((item) => {
              const exists = host.files.exists(item.name);
              const status = !exists ? "New" : policy === "skip" ? "Skip (exists)" : policy === "rename" ? "Keep both" : "Overwrite";
              return h("tr", {},
                h("td", {}, exists ? fileLinkEl(item.name, host, { showIcon: true }) : item.name),
                h("td", {}, formatBytes(item.size)),
                h("td", {}, status));
            })))));
      if (bp.skippedUnsupported.length) {
        box.append(h("div", { class: "banner banner--warn", style: "margin-top:.8rem" },
          `Skipped ${bp.skippedUnsupported.length} unsupported ${bp.skippedUnsupported.length === 1 ? "file" : "files"}: ${bp.skippedUnsupported.slice(0, 6).join(", ")}${bp.skippedUnsupported.length > 6 ? "…" : ""}`));
      }
    }
    if (p.table) box.append(h("div", { class: "imp-preview__label" }, `Your CSV · ${Math.max(0, p.table.totalLines - 1)} rows`), tableBlock(p.table));
    if (p.state === "needs-rules") box.append(h("div", { class: "banner banner--warn", style: "margin-top:.9rem" }, "Add rules to see how this CSV turns into transactions. “Suggest from columns” gives you a starting point."));
    if (p.state === "loading") box.append(h("div", { class: "imp-preview__empty" }, h("div", { class: "spinner", style: "margin:0 auto .5rem" }), host.engine.ready ? "Converting with hledger…" : "Loading the accounting engine…"));
    if (p.state === "error") box.append(h("div", { class: "banner banner--error", role: "alert", style: "margin-top:.9rem" }, h("strong", {}, "hledger said:"), h("pre", { class: "banner__pre" }, p.message)));
    if (p.state === "engine-error") box.append(h("div", { class: "banner banner--warn", style: "margin-top:.9rem" }, `The accounting engine isn't available, so this can't be checked first. ${p.message}`));
    if (TIME_STATES.includes(p.state)) {
      box.append(...timeBlocks(p));
      box.append(h("div", { class: "imp-preview__label", style: "margin-top:.8rem" }, p.plan.mode === "append" ? "Text to add" : "File contents"), ...codeBlock(p.text).filter(Boolean));
    }
    if (p.text != null && (p.state === "ok" || p.state === "engine-error")) {
      box.append(h("div", { class: "imp-preview__label" }, isCsv() ? "Becomes" : "File contents"), ...codeBlock(p.text).filter(Boolean));
    }
    updateSubmit();
  }

  async function plan() {
    const mine = ++seq;
    if (isBatch()) return setPreview({ state: "batch" });
    const src = source();
    if (!src) return setPreview({ state: "empty" });
    const e = extOf(src.name);
    if (e === ".rules" || e === ".prices") return setPreview({ state: "ok", text: src.text });
    const kind = timeKindOf(src.name);
    if (kind) return setPreview(timePreview(src, kind));
    const table = e === ".csv" ? peekCsv(src.text) : null;
    if (e === ".csv") {
      slot("columns").replaceChildren(...table.header.map((c) => h("span", { class: "chip chip--mono" }, c || "(blank)")));
      if (!el.rules.value.trim()) return setPreview({ state: "needs-rules", table });
    }

    setPreview({ state: "loading", table });
    try { await host.engine.whenReady(); }
    catch (err) { if (mine === seq) setPreview({ state: "engine-error", table, text: isJournalExt(src.name) ? src.text : null, message: err.message }); return; }
    const filePath = e === ".csv" ? "" : previewFilePath();
    const res = e === ".csv"
      ? await host.engine.convertCsv(src.text, el.rules.value)
      : await host.engine.inspectJournal(src.text, { filePath });
    if (mine !== seq) return;
    if (!res.ok) return setPreview({ state: "error", table, message: res.error });
    setPreview({ state: "ok", table, count: res.count, text: e === ".csv" ? res.text : src.text });
  }
  /** Native check of time-log text, in the context of where it's going (append => the merged file is parsed). */
  function timePreview(src, kind) {
    const mode = form.elements.dest.value;
    const existing = mode === "append" ? (host.files.get(el.target.value)?.content ?? "") : "";
    const plan = planTimeImport({ kind, fragment: src.text, mode, existing });
    return { state: plan.status === "error" ? "time-error" : plan.status === "warning" ? "time-warn" : "time-ok", kind, plan, text: src.text };
  }
  const planSoon = debounce(() => { planned = plan(); }, 350);
  const planSoonTime = debounce(() => { planned = plan(); }, 120);        // no engine involved, so no "Checking…" flash
  const replan = () => {
    if (isBatch()) { setPreview({ state: "batch" }); return; }
    if (timeKind() || isRules()) return planSoonTime();
    setPreview({ ...st.preview, state: st.preview.state === "empty" ? "empty" : "loading" });
    planSoon();
  };

  function onSourceChanged() {
    const batch = isBatch();
    const src = source();
    repair.checked = false;
    destError(null);
    batchError(null);
    const hasFileSelection = st.src === "file" && (st.picked || st.batch);
    const dzWrap = slot("dropzone-wrap") ?? slot("dropzone");
    dzWrap.hidden = !!hasFileSelection;
    slot("file-card").hidden = !hasFileSelection;
    if (st.src === "file" && st.batch) {
      slot("file-name").textContent = st.batch.label;
      slot("file-meta").textContent = `${st.batch.rawItems.length} ${st.batch.rawItems.length === 1 ? "file" : "files"} · ${formatBytes(st.batch.totalSize)}`;
      const stripWrap = slot("strip-root-wrap");
      if (stripWrap) {
        stripWrap.hidden = !st.batch.commonRoot;
        if (st.batch.commonRoot) {
          slot("strip-root-label").textContent = `Strip outer folder “${st.batch.commonRoot}/”`;
        }
      }
    } else if (st.src === "file" && st.picked) {
      slot("file-name").textContent = st.picked.renamed ? `${st.picked.originalName} → ${st.picked.name}` : st.picked.name;
      slot("file-meta").textContent = `${formatBytes(st.picked.size)} · ${st.picked.text.split(/\r\n|\n|\r/).length} lines`;
      if (slot("strip-root-wrap")) slot("strip-root-wrap").hidden = true;
    }
    slot("rules-step").hidden = batch || !isCsv();
    if (slot("dest-step")) slot("dest-step").hidden = batch;
    if (slot("batch-step")) slot("batch-step").hidden = !batch;
    refreshEditors();
    slot("dest-num").textContent = isCsv() ? "3" : "2";
    if (!batch && src && !el.newName.value.trim()) el.newName.placeholder = (isCsv() ? src.name.replace(/\.csv$/i, ".journal") : src.name).replace(/^pasted/, "imported");
    paintSaveRulesLabel();
    renderTargets();
    if (batch) return setPreview({ state: "batch" });
    if (!src) return setPreview({ state: "empty" });
    replan();
  }

  function updateSubmit() {
    const p = st.preview;
    if (p.state === "batch" && st.batch) {
      const bp = batchPlan();
      const n = bp.toWrite.length;
      slot("submit").disabled = st.busy || n === 0;
      slot("submit").textContent = n ? `Import ${n} ${n === 1 ? "file" : "files"}` : "Import";
      slot("summary").textContent = n
        ? `${n} ${n === 1 ? "file" : "files"} will be imported${bp.skippedExisting ? ` (${bp.skippedExisting} existing skipped)` : ""}.`
        : "All files already exist. Choose “Keep both” or “Overwrite existing files” to import them.";
      return;
    }
    const time = TIME_STATES.includes(p.state);
    const ok = !st.busy && (["ok", "engine-error"].includes(p.state) && (p.state !== "engine-error" || !isCsv())
      || p.state === "time-ok" || p.state === "time-warn" || (p.state === "time-error" && repair.checked));
    slot("submit").disabled = !ok;
    slot("submit").textContent = p.state === "time-error" ? "Import for repair" : "Import";
    const src = source();
    const stats = p.plan?.stats;
    slot("summary").textContent = !src ? "" : time
      ? (p.state === "time-error" ? "Has errors — tick the box above to import it as it is." : p.plan.kind === "timeclock" ? `${stats.completed} completed ${plural(stats.completed, "session")}${stats.running ? ` and ${stats.running} running` : ""} will be imported.` : `${stats.postings} ${entries(stats.postings)} on ${stats.days} ${plural(stats.days, "day")} will be imported.`)
      : p.state === "ok" && isRules() ? "CSV rules file ready to import."
      : p.state === "ok" && isPrices() ? "Prices file ready to import."
      : p.state === "ok" && p.count != null ? `${p.count} ${p.count === 1 ? "transaction" : "transactions"} will be imported.` : p.state === "error" ? "Fix the problem above to import." : "";
  }

  /* ---------- submit ---------- */
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (st.busy) return;
    destError(null);
    batchError(null);

    if (isBatch()) {
      const bp = batchPlan();
      if (!bp.toWrite.length) return;
      const preflight = preflightBatchPaths(
        bp.toWrite.map((x) => ({ name: x.finalName, overwrite: x.action === "overwrite" })),
        host.files.list().map((f) => f.name),
        host.files.folders?.() ?? [],
      );
      if (!preflight.ok) {
        batchError(preflight.errors[0].error);
        return;
      }
      const overwrites = bp.toWrite.filter((x) => x.action === "overwrite");
      if (overwrites.length) {
        const dirtyOverwrites = overwrites.filter((x) => host.isFileDirty?.(x.finalName));
        const dirtyNote = dirtyOverwrites.length
          ? ` Unsaved edits in open ${dirtyOverwrites.length === 1 ? "tab" : "tabs"} (${dirtyOverwrites.slice(0, 4).map((x) => x.finalName).join(", ")}${dirtyOverwrites.length > 4 ? ` and ${dirtyOverwrites.length - 4} more` : ""}) will also be discarded.`
          : "";
        const ok = await host.dialogs.confirm({
          title: `Overwrite ${overwrites.length} existing ${overwrites.length === 1 ? "file" : "files"}?`,
          message: `Existing contents of ${overwrites.slice(0, 4).map((x) => x.finalName).join(", ")}${overwrites.length > 4 ? ` and ${overwrites.length - 4} more` : ""} will be replaced.${dirtyNote}`,
          confirmLabel: "Overwrite & import",
          danger: true,
        });
        if (!ok) return;
      }
      st.busy = true; updateSubmit();
      const btn = slot("submit");
      const label = btn.textContent;
      btn.replaceChildren(h("span", { class: "spinner spinner--inline" }), " Importing…");
      try {
        const importedNames = [];
        for (const item of bp.toWrite) {
          if (item.action === "overwrite") {
            host.files.write(item.finalName, item.text);
            host.reloadFile?.(item.finalName);
          } else {
            host.files.create(item.finalName, item.text);
          }
          importedNames.push(item.finalName);
        }
        const firstToOpen = importedNames.find((n) => isJournalExt(n)) ?? importedNames[0];
        host.notify(`Imported ${importedNames.length} ${importedNames.length === 1 ? "file" : "files"}`, "ok");
        if (firstToOpen) await host.open(fileUri(firstToOpen));
        view.close();
      } catch (err) {
        st.busy = false;
        btn.textContent = label;
        batchError(err.message);
        updateSubmit();
      }
      return;
    }
    planSoon.flushIfPending();
    planSoonTime.flushIfPending();
    await planned;                                           // never import from a stale preview
    const p = st.preview, src = source();
    const kind = timeKind();
    if (!src || ![...TIME_STATES, "ok", "engine-error"].includes(p.state)) return;
    if (p.state === "engine-error" && isCsv()) return;
    const text = isCsv() ? p.text : src.text;
    const dest = form.elements.dest.value;

    let name;
    if (dest === "new") {
      name = host.files.normalize(el.newName.value.trim() || el.newName.placeholder, targetExt() || ".journal");
      const err = host.files.validateName(name);
      if (err) return destError(err);
    } else {
      name = dest === "append" ? el.target.value : el.replaceTarget.value;
      if (!name) return destError(`There's no ${targetExt() || ".journal"} file to ${dest === "append" ? "add to" : "replace"}. Create a new file instead.`);
    }
    if (!sameImportFamily(extOf(name), targetExt())) {
      const expectedLabel = isJournalExt(targetExt()) ? ".journal or .hledger" : targetExt();
      return destError(dest === "new"
        ? `“${name}” ends with ${extOf(name)}, but this import produces a ${expectedLabel} file. End the name with ${expectedLabel} or leave the extension off.`
        : `${name} is not a ${expectedLabel} file, so it can't take this ${targetExt().slice(1)} data. Choose a ${expectedLabel} file or create a new one.`);
    }
    let timePlan = null;
    if (kind) {                                                         // re-check against the file as it is NOW, never a stale preview
      timePlan = planTimeImport({ kind, fragment: src.text, mode: dest, existing: dest === "append" ? (host.files.get(name)?.content ?? "") : "" });
      if (timePlan.status === "error" && !repair.checked) { setPreview(timePreview(src, kind)); return destError("This has errors. Tick “Import it anyway” to import it as it is."); }
    }
    const dirty = dest !== "new" && !!host.isFileDirty?.(name);
    if (dest === "replace") {
      const msg = dirty
        ? "Everything currently in this file — including unsaved changes in its open tab — will be overwritten."
        : "Everything currently in this file will be overwritten.";
      const ok = await host.dialogs.confirm({ title: `Replace ${name}?`, message: msg, confirmLabel: "Replace", danger: true });
      if (!ok) return;
    } else if (dest === "append" && dirty) {
      const ok = await host.dialogs.confirm({
        title: `Discard unsaved edits in ${name}?`,
        message: `“${name}” has unsaved edits. Importing discards them.`,
        confirmLabel: "Discard & import",
        danger: true,
      });
      if (!ok) return;
    }

    st.busy = true; updateSubmit();
    const btn = slot("submit");
    const label = btn.textContent;
    btn.replaceChildren(h("span", { class: "spinner spinner--inline" }), " Importing…");
    try {
      if (dest === "new") host.files.create(name, text);
      else if (dest === "replace") host.files.write(name, text);
      else if (timePlan) host.files.write(name, timePlan.finalText);       // the imported text verbatim, added after the existing text
      else {
        const existingFile = host.files.get(name);
        if (!existingFile) throw new Error(`“${name}” no longer exists.`);
        const current = existingFile.content.replace(/\s*$/, "");
        const merged = current ? `${current}\n\n${text.replace(/^\s+/, "")}` : text;
        if (isJournalExt(name) && host.engine.ready) {              // don't let an import break a working journal
          const [before, after] = [
            await host.engine.inspectJournal(current, { filePath: name }),
            await host.engine.inspectJournal(merged, { filePath: name }),
          ];
          if (before.ok && !after.ok) throw new Error(`Adding this would make ${name} invalid:\n${after.error}`);
        }
        host.files.write(name, merged);
      }
      if (dirty) host.reloadFile?.(name);
      if (isCsv() && el.saveRules.checked && el.rules.value.trim()) {
        const rulesName = rulesNameFor(src);
        try {
          if (!host.files.exists(rulesName)) host.files.create(rulesName, el.rules.value);
          else host.notify(`Kept existing ${rulesName} (not overwritten).`, "info");
        } catch (rulesErr) {
          host.notify(`Imported ${name}, but couldn't save ${rulesName}: ${rulesErr.message}`, "warn");
        }
      }
      host.notify(dest === "new" ? `Imported as ${name}` : dest === "append" ? `Added to ${name}` : `Replaced ${name}`, "ok");
      await host.open(fileUri(name));
      view.close();
    } catch (err) {
      st.busy = false;
      btn.textContent = label;
      destError(err.message);
      updateSubmit();
    }
  });

  renderSavedRules(); renderTargets(); showDest(); setPreview({ state: "empty" });
  const offs = [
    host.files.on("changed", () => { renderSavedRules(); renderTargets(); paintSaveRulesLabel(); if (isBatch()) setPreview({ state: "batch" }); else if (timeKind() && form.elements.dest.value === "append") replan(); }),
    host.settings.on("lineNumbers", () => editors.forEach((ed) => ed.setLineNumbers(!!host.settings.get("lineNumbers")))),
  ];
  return { dispose() { offs.forEach((o) => o()); planSoon.cancel(); planSoonTime.cancel(); seq++; editors.forEach((ed) => ed.destroy()); } };
}
