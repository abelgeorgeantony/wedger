/* special/reports-output.js — every report you run lands here.
 *
 * Rendered view draws trees and tables; Raw shows exactly what hledger returned.
 * The menu bar has View, Filter, Search and Output (re-run, copy, download, clear).
 */
import { h, icon, relativeTime } from "../js/shell/core.js";
import { fileIconEl, fileLinkEl } from "../js/shell/file-icons.js";
import { initMenubar } from "../js/shell/menubar.js";
import { bindShortcutHints } from "../js/shell/keyboard-shortcuts.js";
import { buildModel, rawText, modelToCsv, modelToSearchText } from "../js/shell/report-model.js";
import { renderModel, setAllOpen, sanitizeSvgMarkup } from "../js/shell/report-view.js";
import { basename } from "../js/shell/paths.js";
import { createBoundEditor } from "../js/codemirror/bundle.js";

export function mount({ root, host, menubar }) {
  const slot = (n, scope = root) => scope.querySelector(`[data-slot="${n}"]`);
  const menu = initMenubar(menubar, { onOpen: (id) => { if (id === "filter") paintFilterOptions(); } });
  const grouping = () => host.settings.get("numberGrouping");

  const view = { mode: "rendered", order: "newest", types: new Set(), file: "", search: "" };
  const collapsed = new Set();
  const closedBranches = new Map();           // entry.id -> Set<branchKey> (survives re-renders & mode switches)
  const entryNodes = new Map();               // entry.id -> { el, toggleBtn, metaEl, bodyEl, rerunBtn, copyBtn, downloadBtn, rawEditor, renderKey }
  let activeId = null;
  let cachedGrouping = grouping();
  let modelCache = new WeakMap();             // entry.result -> model (cleared whenever numberGrouping changes)
  let searchCache = new WeakMap();            // entry.result -> lowercase rendered+raw search text
  let resultSeq = 0;
  const resultIds = new WeakMap();            // entry.result -> monotonic id for stable renderKey comparison

  const resultKey = (r) => {
    if (!r) return 0;
    if (!resultIds.has(r)) resultIds.set(r, ++resultSeq);
    return resultIds.get(r);
  };

  const modelOf = (entry) => {
    if (!entry.result) return null;
    const g = grouping();
    if (g !== cachedGrouping) { cachedGrouping = g; modelCache = new WeakMap(); searchCache = new WeakMap(); }
    if (!modelCache.has(entry.result)) modelCache.set(entry.result, buildModel(entry.type, entry.result, { format: entry.format, grouping: g, file: entry.file }));
    return modelCache.get(entry.result);
  };

  const searchableBody = (entry) => {
    if (entry.status !== "ok" || !entry.result) return raw(entry).toLowerCase();
    const m = modelOf(entry);
    if (!searchCache.has(entry.result)) {
      searchCache.set(entry.result, `${modelToSearchText(m, grouping())}\n${raw(entry)}`.toLowerCase());
    }
    return searchCache.get(entry.result);
  };

  const destroyEntryEditor = (rec) => {
    if (rec?.rawEditor) { rec.rawEditor.destroy(); rec.rawEditor = null; }
  };
  const destroyAllEditors = () => {
    for (const rec of entryNodes.values()) destroyEntryEditor(rec);
  };
  const raw = (entry) => (entry.status === "error" ? `Error: ${entry.error}` : entry.result ? rawText(entry.result) : "");

  function pruneState(all) {
    const live = new Set(all.map((e) => e.id));
    for (const id of [...collapsed]) if (!live.has(id)) collapsed.delete(id);
    for (const id of [...closedBranches.keys()]) if (!live.has(id)) closedBranches.delete(id);
    for (const [id, rec] of [...entryNodes.entries()]) {
      if (!live.has(id)) {
        destroyEntryEditor(rec);
        rec.el.remove();
        entryNodes.delete(id);
      }
    }
    const liveTypes = new Set(all.map((e) => e.type));
    for (const t of [...view.types]) if (!liveTypes.has(t)) view.types.delete(t);
    const liveFiles = new Set(all.map((e) => e.file));
    if (view.file && !liveFiles.has(view.file)) view.file = "";
  }

  function shown() {
    const q = view.search.trim().toLowerCase();
    let list = host.reports.entries.filter((e) =>
      (!view.types.size || view.types.has(e.type)) && (!view.file || e.file === view.file) &&
      (!q || `${e.label} ${e.query} ${e.file}`.toLowerCase().includes(q) || searchableBody(e).includes(q)));
    if (view.order === "oldest") list = [...list].reverse();
    return list;
  }

  /* ----------------------------------------------------------------- entries */
  const metaRestText = (entry) => {
    const parts = [
      entry.options?.interval ? entry.options.interval : null,
      entry.options?.depth ? `depth ${entry.options.depth}` : null,
      entry.forecast ? "with forecast" : null,
      entry.status === "running" || entry.ms == null ? null : `${entry.ms} ms`,
      relativeTime(entry.at),
    ].filter(Boolean);
    return parts.length ? `· ${parts.join(" · ")}` : "";
  };

  const bodyRenderKey = (entry) => {
    const isCollapsed = collapsed.has(entry.id);
    const rawVisible = view.mode === "raw" && !isCollapsed;
    return [
      entry.status,
      entry.status === "running" ? host.engine.ready : "",
      view.mode,
      rawVisible ? "raw-open" : "raw-closed",
      view.mode === "rendered" ? grouping() : "",
      resultKey(entry.result),
      entry.error ?? "",
    ].join("|");
  };

  function snapshotBranches(entryId, bodyEl) {
    const branches = bodyEl.querySelectorAll("details.rv-tree__branch[data-branch]");
    if (!branches.length) return;
    let set = closedBranches.get(entryId);
    for (const d of branches) {
      const key = d.dataset.branch;
      if (d.open) set?.delete(key);
      else {
        if (!set) { set = new Set(); closedBranches.set(entryId, set); }
        set.add(key);
      }
    }
  }

  function paintEntryBody(entry, rec) {
    snapshotBranches(entry.id, rec.bodyEl);
    destroyEntryEditor(rec);
    let node;
    if (entry.status === "running") {
      node = h("div", { class: "ro-entry__status" }, h("span", { class: "spinner spinner--inline" }), host.engine.ready ? "Running…" : "Waiting for the accounting engine…");
    } else if (entry.status === "error") {
      node = h("div", { class: "banner banner--error", role: "alert" }, h("strong", {}, "This report failed."), h("pre", { class: "banner__pre" }, entry.error));
    } else if (view.mode === "raw") {
      if (collapsed.has(entry.id)) {
        node = h("div", { class: "ro-raw" });          // hidden body: no editor until it is expanded
      } else {
        const ta = h("textarea", { class: "ro-raw__text", readonly: "", spellcheck: "false", wrap: "off", "aria-label": `${entry.label} output` });
        ta.value = raw(entry);
        node = h("div", { class: "ro-raw" }, ta);
        rec.rawEditor = createBoundEditor(ta, { editable: false, lineWrapping: false, lineNumbers: !!host.settings.get("lineNumbers") });
      }
    } else {
      node = renderModel(modelOf(entry), {
        grouping: grouping(),
        closedBranches: closedBranches.get(entry.id),
        renderFile: (rawName) => fileLinkEl(rawName, host, { showIcon: true, fromFile: entry.file }),
      });
    }
    rec.bodyEl.replaceChildren(node);
    rec.renderKey = bodyRenderKey(entry);
    syncFoldButton(entry, rec);
    if (rec.rawEditor) requestAnimationFrame(() => rec.rawEditor?.refresh());
  }

  function syncFoldButton(entry, rec) {
    if (!rec.foldBtn) return;
    const branches = view.mode === "rendered" && entry.status === "ok" && !collapsed.has(entry.id)
      ? [...rec.bodyEl.querySelectorAll("details.rv-tree__branch")]
      : [];
    rec.foldBtn.hidden = !branches.length;
    if (!branches.length) return;
    const anyOpen = branches.some((d) => d.open);
    rec.foldBtn.textContent = anyOpen ? "Fold tree" : "Unfold tree";
    rec.foldBtn.title = anyOpen ? "Collapse all account branches in this report" : "Expand all account branches in this report";
  }

  function toggleEntryBranches(id) {
    const entry = host.reports.entries.find((e) => e.id === id);
    const rec = entryNodes.get(id);
    if (!entry || !rec) return;
    const branches = [...rec.bodyEl.querySelectorAll("details.rv-tree__branch")];
    if (!branches.length) return;
    const nextOpen = !branches.some((d) => d.open);
    branches.forEach((d) => { d.open = nextOpen; });
    snapshotBranches(id, rec.bodyEl);
    syncFoldButton(entry, rec);
  }

  function applyCollapseState(entry, rec) {
    const isCollapsed = collapsed.has(entry.id);
    rec.el.classList.toggle("is-collapsed", isCollapsed);
    rec.el.classList.toggle("is-error", entry.status === "error");
    rec.toggleBtn.setAttribute("aria-expanded", String(!isCollapsed));
    rec.toggleBtn.setAttribute("aria-label", `${isCollapsed ? "Expand" : "Collapse"} ${entry.label}`);
    // In raw mode, mount/unmount the CodeMirror editor lazily when expanding/collapsing ONLY this entry.
    const nextKey = bodyRenderKey(entry);
    if (nextKey !== rec.renderKey) paintEntryBody(entry, rec);
    else syncFoldButton(entry, rec);
  }

  function toggleEntry(id) {
    const entry = host.reports.entries.find((e) => e.id === id);
    const rec = entryNodes.get(id);
    if (!entry || !rec) return;
    if (collapsed.has(id)) collapsed.delete(id); else collapsed.add(id);
    activeId = id;
    applyCollapseState(entry, rec);
    paintRail(shown());
  }

  function jumpToEntry(id) {
    const entry = host.reports.entries.find((e) => e.id === id);
    const rec = entryNodes.get(id);
    if (!entry || !rec) return;
    activeId = id;
    if (collapsed.has(id)) {
      collapsed.delete(id);
      applyCollapseState(entry, rec);
    }
    paintRail(shown());
    const behavior = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
    rec.el.scrollIntoView?.({ block: "start", behavior });
  }

  function createEntryNode(entry) {
    const btn = (label, name, onclick, extra = "") => h("button", { class: `icon-btn${extra}`, type: "button", "aria-label": label, title: label, onclick }, icon(name));
    const fileEl = fileLinkEl(entry.file, host, { showIcon: true, className: "ro-entry__file" });
    const metaRestEl = h("span", { class: "ro-entry__meta-rest" }, metaRestText(entry));
    const metaEl = h("div", { class: "ro-entry__meta" }, fileEl, metaRestEl);
    const toggleBtn = h("button", {
      class: "ro-entry__toggle", type: "button",
      onclick: () => toggleEntry(entry.id),
    },
      h("span", { class: "ro-entry__chev" }, icon("chevron")),
      h("span", { class: "ro-entry__title-row" },
        h("span", { class: "ro-entry__title" }, entry.label),
        entry.query && h("span", { class: "chip chip--mono", title: "Query" }, entry.query)));
    const foldBtn = h("button", { class: "ro-entry__fold", type: "button", hidden: true, onclick: () => toggleEntryBranches(entry.id) }, "Fold tree");
    const rerunBtn = btn("Run again", "refresh", () => host.reports.rerun(entry.id));
    const copyBtn = btn("Copy", "copy", () => copy(textFor(entry)));
    const downloadBtn = btn("Download", "download", () => downloadEntry(entry));
    const removeBtn = btn("Remove", "close", () => host.reports.remove(entry.id), " icon-btn--danger");
    const bodyEl = h("div", { class: "ro-entry__body" });
    const el = h("article", { class: "ro-entry", dataset: { id: entry.id } },
      h("header", { class: "ro-entry__head" },
        h("div", { class: "ro-entry__lead" }, toggleBtn, metaEl),
        h("div", { class: "ro-entry__controls" },
          foldBtn,
          h("div", { class: "ro-entry__actions" }, rerunBtn, copyBtn, downloadBtn, removeBtn))),
      bodyEl);
    const rec = { el, toggleBtn, fileEl, metaEl: metaRestEl, lastFile: entry.file, lastExists: host.files?.exists?.(entry.file) ?? false, bodyEl, foldBtn, rerunBtn, copyBtn, downloadBtn, rawEditor: null, renderKey: null };
    entryNodes.set(entry.id, rec);
    return rec;
  }

  function syncEntryFileLink(entry, rec) {
    const exists = host.files?.exists?.(entry.file) ?? false;
    if (rec.lastFile !== entry.file || rec.lastExists !== exists) {
      const nextFileEl = fileLinkEl(entry.file, host, { showIcon: true, className: "ro-entry__file" });
      rec.fileEl.replaceWith(nextFileEl);
      rec.fileEl = nextFileEl;
      rec.lastFile = entry.file;
      rec.lastExists = exists;
    }
  }

  function syncEntryNode(entry) {
    const rec = entryNodes.get(entry.id) ?? createEntryNode(entry);
    syncEntryFileLink(entry, rec);
    rec.metaEl.textContent = metaRestText(entry);
    const running = entry.status === "running";
    rec.rerunBtn.disabled = running;
    rec.copyBtn.disabled = running;
    rec.downloadBtn.disabled = running;
    applyCollapseState(entry, rec);
    return rec;
  }

  // Persist each individual report's tree-branch open/closed state (toggle doesn't bubble, so capture it).
  slot("list").addEventListener("toggle", (e) => {
    const details = e.target;
    if (details?.tagName !== "DETAILS" || !details.classList.contains("rv-tree__branch")) return;
    const key = details.dataset.branch;
    const article = details.closest(".ro-entry");
    const id = article ? Number(article.dataset.id) : NaN;
    if (!key || !Number.isFinite(id)) return;
    let set = closedBranches.get(id);
    if (details.open) {
      set?.delete(key);
    } else {
      if (!set) { set = new Set(); closedBranches.set(id, set); }
      set.add(key);
    }
    const entry = host.reports.entries.find((en) => en.id === id);
    const rec = entryNodes.get(id);
    if (entry && rec) syncFoldButton(entry, rec);
  }, true);

  /* -------------------------------------------------------------- export helpers */
  const stamp = (e) => `${e.label}${e.query ? ` — ${e.query}` : ""} (${e.file})`;
  function textFor(e) {
    if (view.mode === "rendered" && e.status === "ok") {
      const model = modelOf(e);
      if (model) {
        const csv = modelToCsv(model, grouping());
        if (csv != null) return csv;
        if (model.kind === "text") return model.text;
        if (model.kind === "empty") return model.message ?? "";
      }
    }
    return raw(e);
  }
  async function copy(text, what = "Copied to clipboard") {
    try { await navigator.clipboard.writeText(text); host.notify(what, "ok"); }
    catch { host.notify("Your browser wouldn't allow copying. Use Download instead.", "error"); }
  }
  function downloadEntry(e) {
    const model = e.status === "ok" ? modelOf(e) : null;
    const csv = view.mode === "rendered" && model ? modelToCsv(model, grouping()) : null;
    const base = `${e.type}-${basename(e.file).replace(/\.[^.]+$/, "")}`;
    if (csv != null) host.download(`${base}.csv`, csv, "text/csv");
    else if (view.mode === "rendered" && model?.kind === "svg") {
      const safeSvg = sanitizeSvgMarkup(model.svg);
      if (safeSvg != null) host.download(`${base}.svg`, safeSvg, "image/svg+xml");
      else host.download(`${base}.txt`, textFor(e));
    } else host.download(`${base}.txt`, textFor(e));
  }
  const combined = (list) => list.map((e) => `# ${stamp(e)}\n${textFor(e)}`).join("\n\n");

  /* ------------------------------------------------------------------- painting */
  function paintFilterOptions() {
    const entries = host.reports.entries;
    const types = [...new Map(entries.map((e) => [e.type, e.label])).entries()];
    const typeFilters = slot("type-filters", menubar);
    const typeGroup = typeFilters.closest(".menubar__group");
    if (typeGroup) typeGroup.hidden = !types.length;
    typeFilters.replaceChildren(...types.map(([type, label]) => h("label", { class: "menubar__check" },
      h("input", { type: "checkbox", value: type, checked: view.types.has(type), onchange: (ev) => { ev.target.checked ? view.types.add(type) : view.types.delete(type); paint(); } }), ` ${label}`)));
    const sel = menubar.querySelector("[name=file]");
    const files = [...new Set(entries.map((e) => e.file))];
    sel.replaceChildren(h("option", { value: "" }, "All files"), ...files.map((f) => h("option", { value: f }, f)));
    sel.value = files.includes(view.file) ? view.file : "";
    sel.disabled = !files.length;
  }

  function paintSearchHint(matchCount) {
    const hint = slot("search-count", menubar);
    if (!hint) return;
    hint.textContent = view.search.trim()
      ? `${matchCount} matching ${matchCount === 1 ? "report" : "reports"}`
      : "";
  }

  function paintRail(list) {
    const rail = slot("rail");
    if (!rail) return;
    if (!list.length) { rail.hidden = true; rail.replaceChildren(); return; }
    if (!list.some((e) => e.id === activeId)) activeId = list[0].id;
    rail.hidden = false;
    rail.replaceChildren(
      h("div", { class: "ro-rail__head" }, h("span", {}, "Bookmarks"), h("span", {}, String(list.length))),
      ...list.map((e) => {
        const tag = e.status === "running" ? h("span", { class: "ro-rail__tag ro-rail__tag--run" }, "Running")
          : e.status === "error" ? h("span", { class: "ro-rail__tag ro-rail__tag--err" }, "Error")
            : collapsed.has(e.id) ? h("span", { class: "ro-rail__tag" }, "Hidden") : null;
        const active = e.id === activeId;
        return h("button", {
          class: `ro-rail__item${active ? " is-active" : ""}${collapsed.has(e.id) ? " is-collapsed" : ""}`,
          type: "button",
          "aria-current": active ? "true" : null,
          dataset: { id: e.id },
          onclick: () => jumpToEntry(e.id),
        },
          h("span", { class: "ro-rail__top" }, h("span", { class: "ro-rail__name" }, e.label), tag),
          h("span", { class: "ro-rail__sub" }, fileIconEl(e.file), h("span", { class: "ro-rail__file" }, e.file)),
          e.query ? h("span", { class: "ro-rail__q", title: e.query }, e.query) : null);
      }),
    );
  }

  // Lightweight scroll-spy: highlights whichever report is currently near the top of the scroll area.
  let spyRaf = 0;
  const scroller = slot("scroll");
  function updateScrollSpy() {
    spyRaf = 0;
    const cards = [...slot("list").querySelectorAll(".ro-entry")];
    if (!cards.length) return;
    const topEdge = scroller.getBoundingClientRect().top + 36;
    let best = cards[0];
    for (const card of cards) {
      if (card.getBoundingClientRect().top <= topEdge) best = card;
      else break;
    }
    const id = Number(best.dataset.id);
    if (Number.isFinite(id) && id !== activeId) {
      activeId = id;
      for (const btn of slot("rail").querySelectorAll(".ro-rail__item")) {
        const active = Number(btn.dataset.id) === activeId;
        btn.classList.toggle("is-active", active);
        if (active) btn.setAttribute("aria-current", "true"); else btn.removeAttribute("aria-current");
      }
    }
  }
  const onScroll = () => { if (!spyRaf) spyRaf = requestAnimationFrame(updateScrollSpy); };
  scroller.addEventListener("scroll", onScroll, { passive: true });

  function paint() {
    const all = host.reports.entries;
    pruneState(all);
    const list = shown();
    const listEl = slot("list");
    const visibleIds = new Set(list.map((e) => e.id));

    // Detach entries that are currently filtered out (destroying raw editors for hidden entries),
    // while keeping visible entries' DOM nodes & tree states completely intact in place.
    for (const [id, rec] of entryNodes) {
      if (!visibleIds.has(id)) {
        if (rec.rawEditor) { destroyEntryEditor(rec); rec.renderKey = null; }
        if (rec.el.parentNode === listEl) rec.el.remove();
      }
    }

    let cursor = listEl.firstElementChild;
    for (const entry of list) {
      const rec = syncEntryNode(entry);
      if (rec.el === cursor) {
        cursor = cursor.nextElementSibling;
      } else {
        listEl.insertBefore(rec.el, cursor);
      }
    }
    while (cursor) {
      const next = cursor.nextElementSibling;
      cursor.remove();
      cursor = next;
    }

    const filtered = view.types.size || view.file || view.search.trim();
    const empty = slot("empty");
    empty.hidden = list.length > 0;
    empty.replaceChildren();
    if (!all.length) empty.append(h("strong", {}, "No reports yet"), "Run a report from a file's Reports menu.");
    else if (!list.length) empty.append(h("strong", {}, "No reports match"), h("button", { class: "btn", type: "button", style: "margin-top:.8rem", onclick: resetAll }, "Reset filters & search"));

    const chips = slot("chips");
    const items = [...view.types].map((t) => [all.find((e) => e.type === t)?.label ?? t, () => { view.types.delete(t); paint(); }]);
    if (view.file) items.push([view.file, () => { view.file = ""; paint(); }]);
    if (view.search.trim()) items.push([`“${view.search.trim()}”`, () => { view.search = ""; menubar.querySelector("[name=search]").value = ""; paint(); }]);
    chips.hidden = !items.length;
    chips.replaceChildren(...items.map(([label, remove]) => h("span", { class: "chip chip--interactive" }, label, h("button", { type: "button", "aria-label": `Remove filter ${label}`, onclick: remove }, icon("close")))));

    const badge = slot("filter-count", menubar);
    const n = view.types.size + (view.file ? 1 : 0);
    badge.hidden = !n; badge.textContent = n;
    const resetBtn = menubar.querySelector('[data-act="reset-filters"]');
    if (resetBtn) resetBtn.disabled = !n;

    paintRail(list);
    paintSearchHint(list.length);
    slot("status-count").textContent = filtered ? `${list.length} of ${all.length} reports` : `${all.length} ${all.length === 1 ? "report" : "reports"}`;
    slot("status-mode").textContent = view.mode === "rendered" ? "Rendered" : "Raw";
    slot("status-engine").textContent = host.engine.status === "ready" ? "" : host.engine.status === "error" ? "Engine unavailable" : "Engine loading…";
    for (const id of ["expand-all", "collapse-all", "rerun-all", "copy-all", "download-all"]) menubar.querySelector(`[data-act="${id}"]`).disabled = !list.length;
    menubar.querySelector('[data-act="clear"]').disabled = !all.length;
  }

  function resetFilters() {
    view.types.clear(); view.file = "";
    paintFilterOptions(); paint();
  }
  function resetAll() {
    view.types.clear(); view.file = ""; view.search = "";
    menubar.querySelector("[name=search]").value = "";
    paintFilterOptions(); paint();
  }

  /* ---------------------------------------------------------------- menu wiring */
  menubar.addEventListener("change", (e) => {
    const t = e.target;
    if (t.name === "mode") { view.mode = t.value; paint(); }
    else if (t.name === "order") { view.order = t.value; paint(); }
    else if (t.name === "file") { view.file = t.value; paint(); }
  });
  const searchInput = menubar.querySelector("[name=search]");
  searchInput.addEventListener("input", (e) => {
    view.search = e.target.value;
    paint();
  });
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); menu.close({ restoreFocus: false }); }
  });

  menubar.addEventListener("click", async (e) => {
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (!act) return;
    const list = shown();
    if (act === "expand-all") {
      for (const en of list) {
        collapsed.delete(en.id);
        closedBranches.delete(en.id);
        const rec = entryNodes.get(en.id);
        if (rec) {
          applyCollapseState(en, rec);
          rec.el.querySelectorAll(".rv-tree").forEach((t) => setAllOpen(t, true));
        }
      }
      paintRail(list);
      menu.close();
    } else if (act === "collapse-all") {
      for (const en of list) {
        collapsed.add(en.id);
        const rec = entryNodes.get(en.id);
        if (rec) applyCollapseState(en, rec);
      }
      paintRail(list);
      menu.close();
    } else if (act === "reset-filters") resetFilters();
    else if (act === "rerun-all") { menu.close(); await Promise.all(list.map((en) => host.reports.rerun(en.id))); }
    else if (act === "copy-all") { menu.close(); copy(combined(list), `Copied ${list.length} ${list.length === 1 ? "report" : "reports"}`); }
    else if (act === "download-all") { menu.close(); host.download("wedger-reports.txt", combined(list)); }
    else if (act === "clear") {
      menu.close();
      const ok = await host.dialogs.confirm({ title: "Clear all report output?", message: `${host.reports.entries.length} ${host.reports.entries.length === 1 ? "report" : "reports"} will be removed from this list. Your files aren't affected.`, confirmLabel: "Clear output", danger: true });
      if (ok) {
        view.types.clear(); view.file = ""; view.search = "";
        menubar.querySelector("[name=search]").value = "";
        collapsed.clear();
        closedBranches.clear();
        host.reports.clear();
      }
    }
  });

  paint();
  const offs = [
    host.reports.on("changed", paint),
    host.files?.on?.("changed", () => {
      for (const entry of host.reports.entries) {
        const rec = entryNodes.get(entry.id);
        if (rec) syncEntryFileLink(entry, rec);
      }
    }),
    host.engine.on("status", paint),
    host.settings.on("numberGrouping", paint),
    host.settings.on("lineNumbers", () => {
      const on = !!host.settings.get("lineNumbers");
      for (const rec of entryNodes.values()) rec.rawEditor?.setLineNumbers(on);
    }),
    bindShortcutHints(menubar),
  ].filter(Boolean);

  /** The View menu's radios show what the state says — never what the DOM remembers. */
  function syncMenuUI() {
    for (const r of menubar.querySelectorAll("[name=mode]")) r.checked = r.value === view.mode;
    for (const r of menubar.querySelectorAll("[name=order]")) r.checked = r.value === view.order;
    for (const entry of host.reports.entries) {
      const rec = entryNodes.get(entry.id);
      if (rec) {
        syncEntryFileLink(entry, rec);
        rec.metaEl.textContent = metaRestText(entry);
      }
    }
  }

  return {
    onShow() {
      syncMenuUI();
      requestAnimationFrame(() => { for (const rec of entryNodes.values()) rec.rawEditor?.refresh(); });
    },
    onHide() { menu.close({ restoreFocus: false }); },
    canFocusSearch: () => true,
    focusSearch: () => {
      menu.open("search");
      const input = menubar.querySelector("[name=search]");
      input?.focus();
      input?.select();
    },
    dispose() {
      if (spyRaf) cancelAnimationFrame(spyRaf);
      scroller.removeEventListener("scroll", onScroll);
      offs.forEach((o) => o()); menu.dispose(); destroyAllEditors(); entryNodes.clear();
    },
  };
}
