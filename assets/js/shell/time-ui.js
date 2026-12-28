/* time-ui.js — the parts of the .timeclock and .timedot viewers that are the same for both.
 *
 *   createTimeShell   Raw + Rendered panes over ONE TimeSession: CodeMirror editor, view switching, status bar,
 *                     issues list, save / auto-save / dirty, cleanup. A viewer only draws its own page.
 *   issuesList        the diagnostics list (each row jumps to its line in Raw view).
 *
 * Nothing here knows what a session or a posting is; the parsers and mutations live in timeclock.js / timedot.js.
 * Dialogs are templates under assets/dialogs/ (opened with host.dialogs.openTemplate); shared dialog helpers are in
 * time-dialog.js, and the shared menu/list controls are in time-controls.js.
 */
import { Emitter, h, icon, parseUri, debounce } from "./core.js";
import { initMenubar } from "./menubar.js";
import { TimeSession } from "./time-session.js";
import { createBoundEditor } from "../codemirror/bundle.js";
import { textRev } from "./record-identity.js";
import { revealElement } from "./reveal.js";

const SEV_LABEL = { error: "Error", warning: "Warning", info: "Note" };
/**
 * A diagnostics list. Each row names the line and jumps to it in Raw view. Errors and warnings first; notes only on request.
 * `summary` (a <details>) is for the rendered page; without it the bare list is returned (the Raw view's drawer).
 */
export function issuesList(model, { onGo, showInfo = false, limit = 100, summary = true, open = false } = {}) {
  const all = model.diagnostics.filter((d) => showInfo || d.severity !== "info");
  const c = model.counts;
  const items = all.slice(0, limit).map((d) => h("li", { class: "tv-issue" },
    h("span", { class: `tv-issue__sev tv-issue__sev--${d.severity}` }, SEV_LABEL[d.severity]),
    h("span", { class: "tv-issue__msg" }, d.message),
    h("button", { class: "tv-issue__go", type: "button", title: "Show this line in the Raw view", onclick: () => onGo?.(d.line) }, `Line ${d.line}`)));
  const list = h("ul", { class: "tv-issues__list" }, ...items);
  if (all.length > limit) list.append(h("li", { class: "tv-issues__more tv-note" }, `…and ${all.length - limit} more. Fix the first ones and the list shortens.`));
  if (!summary) return all.length ? list : h("p", { class: "tv-note", style: "padding:.4rem .2rem" }, "No problems found.");
  const bits = [c.error && `${c.error} ${c.error === 1 ? "error" : "errors"}`, c.warning && `${c.warning} ${c.warning === 1 ? "warning" : "warnings"}`].filter(Boolean);
  return h("details", { class: "tv-issues", open: open || c.error > 0 ? "" : null },
    h("summary", {}, icon("warning"), `${bits.join(" and ")} in this file`,
      h("span", { class: "tv-note", style: "font-weight:400" }, "Click a line number to fix it in Raw view.")),
    list);
}

/**
 * Shows one record of a time file for Activity. The locator names the record and the text it was read from:
 *   - another text than the one in this view  -> { ok:false, reason:"stale" }  (ids and lines belong to one text);
 *   - a clock line that never became a session -> shown in Raw view at its exact line (the rendered list has no row for it);
 *   - otherwise the row is scrolled into view and highlighted, after clearing this file's own filters if they hide it.
 * @param hasRecord  () => boolean — does the CURRENT model hold this very record (id and content)?
 */
export function revealTimeRecord({ shell, host, loc, list, hasRecord, clearFilters }) {
  const session = shell.session;
  if (loc.rev !== textRev(session.text)) {
    return { ok: false, reason: "stale", dirty: session.isDirty, message: session.isDirty ? "This file has unsaved changes, so the record Activity read may have moved. Save the file and try again." : "This file changed after Activity read it." };
  }
  const rawLine = () => {
    if (!session.model.lines[(loc.line ?? 0) - 1]) return { ok: false, reason: "missing", message: `Line ${loc.line} is no longer in this file.` };
    shell.gotoLine(loc.line);
    return { ok: true, raw: true };
  };
  if (loc.kind === "event") return rawLine();
  shell.setMode("rendered");
  shell.renderNow();
  if (!hasRecord()) return loc.line ? rawLine() : { ok: false, reason: "missing", message: "That record is no longer in the file." };
  const find = () => list.querySelector(`.tv-row[data-id="${CSS.escape(String(loc.id))}"]`);
  let row = find();
  if (!row) {                                                          // this file's own filters or search are hiding it
    clearFilters();
    shell.renderNow();
    host.notify("Cleared this file's filters and search to show the record.", "info");
    row = find();
  }
  if (!row) return rawLine();
  revealElement(row);
  return { ok: true };
}

/**
 * Reveals a 1-based source line range in a time file viewer (used when jumping from an including journal).
 * When `raw` is true, opens Raw view and selects `line..endLine`. When `raw` is false, finds the matching
 * rendered row via `findId(line, endLine)` (clearing filters if needed) and falls back to Raw view if none matches.
 */
export async function revealTimeLine({ shell, host, line, endLine = line, raw = true, list, findId, clearFilters }) {
  if (!Number.isInteger(line) || line < 1) return { ok: false, reason: "missing", message: "Invalid line number." };
  if (raw) return shell.gotoLine(line, endLine);
  shell.setMode("rendered");
  shell.renderNow();
  const id = findId?.(line, endLine);
  if (id == null) return shell.gotoLine(line, endLine);
  const find = () => list.querySelector(`.tv-row[data-id="${CSS.escape(String(id))}"]`);
  let row = find();
  if (!row) {
    clearFilters?.();
    shell.renderNow();
    host.notify("Cleared this file's filters and search to show the record.", "info");
    row = find();
  }
  if (!row) return shell.gotoLine(line, endLine);
  revealElement(row);
  return { ok: true };
}

/* ================================================================== the shell */
function syncStatusText(st, providerName, { isGitHub = false, syncing = false } = {}) {
  const p = providerName || "cloud";
  if (st === "local") return "Saved on this device";
  if (st === "pending") {
    if (syncing) return isGitHub ? "Pushing to GitHub…" : `Syncing to ${p}…`;
    return isGitHub ? "Uncommitted changes" : `Waiting to sync to ${p}`;
  }
  if (st === "synced") return `Synced to ${p}`;
  if (st === "conflict") return `${p} sync conflict`;
  return `${p} sync failed`;
}

/**
 * @param {{ root: HTMLElement, view: object, host: object, kind: "timeclock"|"timedot", menubar: HTMLElement,
 *   render: (model: object, shell: object) => void, onMenuOpen?: (id: string, panel: HTMLElement) => void }} o
 */
export function createTimeShell({ root, view, host, kind, menubar, render, onMenuOpen }) {
  const shell = new Emitter();
  const $ = (sel, scope = root) => scope.querySelector(sel);
  const slot = (n, scope = root) => scope.querySelector(`[data-slot="${n}"]`);
  const name = () => parseUri(view.uri).path;

  const session = new TimeSession({ files: host.files, settings: host.settings, name, setDirty: (d) => view.setDirty(d), notify: host.notify });
  const menu = initMenubar(menubar, { onOpen: (id, panel) => onMenuOpen?.(id, panel) });
  const rendered = $("[data-pane=rendered]"), rawPane = $("[data-pane=raw]");
  const page = slot("page");
  const content = slot("content"), renderError = slot("render-error");     // templates that have them keep their skeleton on a failed draw
  let mode = host.settings.get("defaultView") === "raw" ? "raw" : "rendered";
  let stale = true, disposed = false, issuesOpen = false;

  /* ----- raw editor: the textarea is the value bridge, CodeMirror the editor; undo survives rendered edits ----- */
  const ta = slot("text");
  // Seed textarea BEFORE mounting CodeMirror so initial load isn't pushed as an undoable "" -> file edit.
  ta.value = session.text;
  const editor = createBoundEditor(ta, {
    dispatchInput: true, resetHistoryOnSet: false, lineWrapping: false, language: kind,
    lineNumbers: !!host.settings.get("lineNumbers"), onSelection: () => updatePos(),
  });
  const syncEditorFromSession = ({ resetHistory = false } = {}) => {
    const norm = session.text.replace(/\r\n?/g, "\n");
    if (!resetHistory && norm === editor.value) return;
    if (typeof editor.setValue === "function") editor.setValue(session.text, { resetHistory });
    else ta.value = session.text;
  };
  ta.addEventListener("input", () => {
    host.sync.noteActivity?.();
    session.setText(ta.value, "raw");
  });
  editor.wrapper.addEventListener("focusout", () => session.flush());

  function updatePos() {
    const el = slot("status-pos");
    if (mode !== "raw") { el.textContent = ""; return; }
    const { line, col } = editor.getCursor();
    el.textContent = `Ln ${line}, Col ${col}`;
  }

  /* ----- rendering ----- */
  function renderNow() {
    if (disposed) return;
    if (mode !== "rendered") { stale = true; return; }
    stale = false;
    const keep = rendered.scrollTop;
    try {
      render(session.model, shell);
      if (renderError) { renderError.hidden = true; if (content) content.hidden = false; }
    } catch (err) {
      console.error(`Couldn't render ${name()}`, err);
      const banner = h("div", { class: "banner banner--error", role: "alert" },
        h("strong", {}, "This file couldn't be drawn."), h("span", {}, `${err?.message ?? err} Your text is safe — open the Raw view to read or fix it.`),
        h("button", { class: "btn btn--small", type: "button", onclick: () => setMode("raw") }, "Open Raw view"));
      if (renderError && content) { content.hidden = true; renderError.hidden = false; renderError.replaceChildren(banner); }
      else page.replaceChildren(banner);
    }
    rendered.scrollTop = keep;
  }
  const renderSoon = debounce(renderNow, 200);

  session.on("text", ({ source }) => {
    if (source !== "raw") {
      // External sync / store reloads reset undo history; in-app rendered mutations keep undo history.
      syncEditorFromSession({ resetHistory: source === "external" || source === "reload" });
    }
    if (source === "raw") { stale = true; if (mode === "rendered") renderSoon(); }
    else renderNow();
    renderStatus({ deferIssues: source === "raw" });
  });
  session.on("saved", renderStatus);

  /* ----- status bar (Raw view only) ----- */
  // Line count and saved state are cheap and update at once; the problem count needs a parse, so while someone is
  // typing in a very large file it waits for a short pause instead of re-parsing on every keystroke.
  function renderStatus({ deferIssues = false } = {}) {
    const bar = slot("status");
    bar.hidden = mode !== "raw";
    if (mode !== "raw") return;
    const n = editor.view.state.doc.lines;
    slot("status-lines").textContent = `${n} ${n === 1 ? "line" : "lines"}`;
    const st = host.sync.statusOf(name());
    const sync = slot("status-sync");
    sync.textContent = syncStatusText(st, host.sync.providerName, {
      isGitHub: host.auth.provider === "github",
      syncing: !!host.sync.syncing,
    });
    sync.classList.toggle("statusbar__warn", st === "error" || st === "conflict");
    sync.title = (st === "error" || st === "conflict")
      ? (host.sync.errorOf(name()) ?? "")
      : (host.auth.user ? `Open ${host.sync.providerName || "cloud"} sync` : "");
    if ("disabled" in sync) sync.disabled = !host.auth.user;
    else sync.style.cursor = host.auth.user ? "pointer" : "";
    slot("status-saved").textContent = session.isDirty ? "Unsaved changes" : "Saved";
    if (deferIssues) renderIssuesSoon(); else renderIssuesPart();
  }
  function renderIssuesPart() {
    if (disposed || mode !== "raw") return;
    const c = session.model.counts;
    const btn = slot("status-issues");
    const problems = c.error + c.warning;
    btn.hidden = !problems;
    btn.classList.toggle("is-error", c.error > 0);
    btn.textContent = [c.error && `${c.error} ${c.error === 1 ? "error" : "errors"}`, c.warning && `${c.warning} ${c.warning === 1 ? "warning" : "warnings"}`].filter(Boolean).join(", ");
    btn.setAttribute("aria-expanded", String(issuesOpen && !!problems));
    drawRawIssues(problems);
  }
  const renderIssuesSoon = debounce(renderIssuesPart, 300);
  function drawRawIssues(problems) {
    const box = slot("raw-issues");
    box.hidden = !(issuesOpen && problems);
    if (!box.hidden) box.replaceChildren(issuesList(session.model, { summary: false, onGo: gotoLine }));
  }
  slot("status-issues").addEventListener("click", () => { issuesOpen = !issuesOpen; renderStatus(); });
  slot("status-sync")?.addEventListener("click", () => { if (host.auth.user) host.open("wedger:cloud-sync"); });

  const syncHeading = () => { const h1 = slot("heading"); if (h1) h1.textContent = name(); };
  syncHeading();

  /* ----- modes ----- */
  function setMode(next) {
    mode = next === "raw" ? "raw" : "rendered";
    rendered.hidden = mode !== "rendered";
    rawPane.hidden = mode !== "raw";
    for (const r of menubar.querySelectorAll("[name=view]")) r.checked = r.value === mode;
    for (const el of menubar.querySelectorAll("[data-needs=rendered]")) el.disabled = mode !== "rendered";
    menu.close();
    if (mode === "rendered") { if (stale) renderNow(); }
    else { syncEditorFromSession(); requestAnimationFrame(() => { if (!disposed) editor.refresh(); }); updatePos(); }
    renderStatus();
    shell.emit("mode", mode);
  }
  for (const r of menubar.querySelectorAll("[name=view]")) r.addEventListener("change", () => { if (r.checked) setMode(r.value); });

  /** Shows a 1-based source line (or inclusive line range) in the Raw editor. */
  async function gotoLine(n, endLine = n) {
    setMode("raw");
    await new Promise((resolve) => requestAnimationFrame(resolve));
    if (disposed) return { ok: false, reason: "unavailable", message: "This file was closed." };
    const doc = editor.view?.state?.doc;
    if (doc && typeof doc.line === "function") {
      if (!Number.isInteger(n) || n < 1 || n > doc.lines) {
        return { ok: false, reason: "missing", message: `Line ${n} is no longer in this file.` };
      }
      const first = doc.line(n);
      const last = doc.line(Math.min(Math.max(n, Number.isInteger(endLine) ? endLine : n), doc.lines));
      editor.refresh(); editor.setSelection(first.from, last.to); editor.focus(); updatePos();
      return { ok: true, raw: true };
    }
    const first = session.model.lines[n - 1];
    if (!first) return { ok: false, reason: "missing", message: `Line ${n} is no longer in this file.` };
    const endIdx = Math.min(Math.max(n, Number.isInteger(endLine) ? endLine : n), session.model.lines.length) - 1;
    const last = session.model.lines[endIdx] ?? first;
    editor.refresh(); editor.setSelection(first.start, last.end); editor.focus(); updatePos();
    return { ok: true, raw: true };
  }

  /* ----- housekeeping ----- */
  const flushNow = () => session.flush();
  const onHidden = () => { if (document.visibilityState === "hidden") flushNow(); };
  window.addEventListener("pagehide", flushNow);
  document.addEventListener("visibilitychange", onHidden);
  const offs = [
    host.settings.on("lineNumbers", () => editor.setLineNumbers(!!host.settings.get("lineNumbers"))),
    host.settings.on("autoSave", renderStatus),
    host.sync.on("changed", renderStatus),
    host.auth.on("changed", renderStatus),
    host.files.on("changed", (ev) => { if (ev.kind === "rename") syncHeading(); }),
    () => { window.removeEventListener("pagehide", flushNow); document.removeEventListener("visibilitychange", onHidden); },
  ];

  Object.assign(shell, {
    session, editor, menu, page, root, $, slot,
    setMode, gotoLine, renderNow, renderSoon,
    /** Runs a structured mutation and saves immediately; on refusal tells the person why and returns false. */
    run(mutation) {
      const res = session.applyAndSave(mutation);
      if (!res.ok) { if (!res.saveFailed) host.notify(res.error, "error"); return false; }
      return true;
    },
    onShow() { syncHeading(); editor.refresh(); setMode(mode); if (mode === "raw") { editor.focus(); updatePos(); } shell.emit("show"); },
    onHide() { menu.close(); session.flush(); shell.emit("hide"); },
    getText: () => session.text,
    isDirty: () => session.isDirty,
    save: () => session.save(),
    flush: () => session.flush(),
    reloadFromStore: () => session.reloadFromStore(),
    dispose(opts = {}) {
      if (disposed) return;
      session.dispose(opts);                                      // flushes auto-save (or cancels it when discarding), unsubscribes
      disposed = true;
      renderSoon.cancel();
      renderIssuesSoon.cancel();
      offs.forEach((off) => off());
      menu.dispose();
      editor.destroy();
      shell.emit("dispose");
    },
  });
  Object.defineProperty(shell, "mode", { get() { return mode; }, enumerable: true });
  // First paint happens in onShow(): the viewer's own controls exist by then, so its render function can use them.
  rendered.hidden = mode !== "rendered";
  rawPane.hidden = mode !== "raw";
  return shell;
}

