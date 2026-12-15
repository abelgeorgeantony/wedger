/* special/help.js — controller for Wedger's unified Help page (wedger:help). */

import { h } from "../js/shell/core.js";
import { COMMANDS, bindShortcutHints, shortcuts } from "../js/shell/keyboard-shortcuts.js";
import { flattenToc, headingAnchor, parseTopic, resolveShortcutText, slugify, topicAnchor } from "../js/help/markdown.js";
import { HelpIndex, hitRanges, matcher, snippet } from "../js/help/search.js";
import { mountFigure } from "../js/help/figures.js";

const reducedMotion = () => !!globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

function renderHighlighted(text, isHit) {
  const frag = document.createDocumentFragment();
  const src = String(text ?? "");
  let pos = 0;
  for (const [a, b] of hitRanges(src, isHit)) {
    if (a > pos) frag.append(src.slice(pos, a));
    frag.append(h("mark", {}, src.slice(a, b)));
    pos = b;
  }
  if (pos < src.length) frag.append(src.slice(pos));
  return frag;
}

function renderSnippet(segs) {
  const frag = document.createDocumentFragment();
  for (const s of segs) frag.append(s.hit ? h("mark", {}, s.text) : s.text);
  return frag;
}

function estimateFigureHeight(spec) {
  if (spec.height) return spec.height;
  if (spec.source === "app") return 460;
  if (spec.source === "shell:#file-tab-bar" || spec.source === "shell:.sidebar__footer") return 96;
  if (spec.source.endsWith("-menu.html")) return 120;
  if (spec.source.startsWith("template:dialogs/")) return 360;
  return 340;
}

function shellSignature(host) {
  const user = host.auth?.user;
  const files = host.files?.list?.().map((f) => f.name).join(",") ?? "";
  const tabs = [...document.querySelectorAll("#file-tabs .tab")].map((t) => t.title).join(",");
  return `${host.auth?.provider ?? ""}:${user?.email ?? ""}|${files}|${tabs}`;
}

export async function mount({ root, host, assets, params }) {
  const scroller = root.querySelector("#help-scroll");
  const tocNav = root.querySelector("#help-toc-nav");
  const tocAside = root.querySelector("#help-toc");
  const tocToggle = root.querySelector("#help-toc-toggle");
  const tocClose = root.querySelector("#help-toc-close");
  const tocBackdrop = root.querySelector("#help-toc-backdrop");
  const searchInput = root.querySelector("#help-search-input");
  const searchClear = root.querySelector("#help-search-clear");
  const searchKbd = root.querySelector("#help-search-kbd");
  const searchStatus = root.querySelector("#help-search-status");
  const resultsEl = root.querySelector("#help-results");
  const docEl = root.querySelector("#help-doc");
  const topicsEl = root.querySelector("#help-topics");

  let disposed = false;
  const disposers = [];
  const disposeAll = () => {
    if (disposed) return;
    disposed = true;
    for (const d of disposers) {
      try { d(); } catch { /* ignore */ }
    }
    disposers.length = 0;
  };

  const offHints = bindShortcutHints(root);
  disposers.push(offHints);

  let manifest, loaded;
  try {
    manifest = await assets.json("help/help.json");
    if (manifest.title) root.querySelector("#help-title").textContent = manifest.title;
    const { topics: tocList } = flattenToc(manifest);

    loaded = await Promise.all(tocList.map(async (entry) => {
      try {
        const raw = await assets.text(`help/${entry.id}.md`);
        return { ...entry, parsed: parseTopic(raw, entry.id), missing: false };
      } catch (err) {
        return {
          ...entry,
          missing: true,
          loadError: err?.message ?? "unknown error",
          parsed: {
            id: entry.id,
            meta: { title: entry.id, summary: "", keywords: [] },
            html: "",
            sections: [{ anchor: topicAnchor(entry.id), slug: "", title: entry.id, level: 1, text: "", hasShortcutsTable: false }],
            anchors: [topicAnchor(entry.id)],
            figures: [],
            errors: [],
          },
        };
      }
    }));
  } catch (err) {
    disposeAll();
    throw err;
  }

  const byId = new Map(loaded.map((t) => [t.id, t]));

  // Build hierarchical TOC
  function buildTocNodes(sections) {
    const frag = document.createDocumentFragment();
    for (const sec of sections ?? []) {
      const details = h("details", { class: "help-toc__group", open: true },
        h("summary", { class: "help-toc__summary" },
          h("span", { class: "icon icon--chevron help-toc__chev", "aria-hidden": "true" }),
          sec.title));
      const list = h("ul", { class: "help-toc__list" });
      for (const tid of sec.topics ?? []) {
        const item = byId.get(tid);
        if (!item) continue;
        list.append(h("li", {},
          h("button", {
            type: "button",
            class: "help-toc__link",
            dataset: { tocTopic: tid, anchor: topicAnchor(tid) },
          }, item.parsed.meta.title)));
      }
      if (sec.sections?.length) {
        const sub = h("li", {}, buildTocNodes(sec.sections));
        list.append(sub);
      }
      details.append(list);
      frag.append(details);
    }
    return frag;
  }
  tocNav.replaceChildren(buildTocNodes(manifest.sections));

  // Render all topics into the single scrolling document
  const rawSearchDocs = [];
  let order = 0;
  const figureTasks = [];

  for (const item of loaded) {
    const { id, sectionPath, parsed } = item;
    const article = h("section", {
      class: "help-topic",
      id: topicAnchor(id),
      dataset: { topicId: id },
    },
      h("div", { class: "help-topic__crumb" }, sectionPath.join(" › ")),
      h("h2", { class: "help-topic__title" }, parsed.meta.title),
      parsed.meta.summary ? h("p", { class: "help-topic__summary" }, parsed.meta.summary) : null);

    const body = h("div", { class: "help-topic__body" });
    if (item.missing) {
      body.append(h("p", { class: "help-fig-error" }, `This help topic could not be loaded (${item.loadError}).`));
    } else {
      body.innerHTML = parsed.html;
    }
    article.append(body);
    topicsEl.append(article);

    // Collect figure placeholders and reserve estimated height to minimize scroll layout shift
    body.querySelectorAll("[data-help-figure]").forEach((figEl) => {
      const idx = Number(figEl.dataset.helpFigure);
      const spec = parsed.figures[idx];
      if (!spec) return;
      figEl.style.minHeight = `${estimateFigureHeight(spec)}px`;
      const isLiveShell = spec.source === "app" || spec.source.startsWith("shell:");
      figureTasks.push({ el: figEl, spec, isLiveShell, mounted: false, dispose: null, sig: "", gen: 0 });
    });

    // Collect raw search documents (resolved dynamically against live shortcuts)
    parsed.sections.forEach((sec, si) => {
      rawSearchDocs.push({
        id: sec.anchor,
        topicId: id,
        topicTitle: parsed.meta.title,
        title: sec.title,
        breadcrumb: si === 0 ? sectionPath.join(" › ") : `${sectionPath.join(" › ")} › ${parsed.meta.title}`,
        summary: si === 0 ? (parsed.meta.summary ?? "") : "",
        keywords: si === 0 ? (parsed.meta.keywords ?? []) : [],
        rawText: sec.text,
        hasShortcutsTable: !!sec.hasShortcutsTable,
        level: sec.level,
        order: order++,
      });
    });
  }

  const shortcutLabel = (cmdId) => {
    const b = shortcuts.get(cmdId);
    return b ? shortcuts.label(b) : "";
  };

  function shortcutsTableSearchText() {
    return COMMANDS.map((cmd) => {
      const b = shortcuts.get(cmd.id);
      const lbl = b ? shortcuts.label(b) : "unassigned";
      const compact = lbl.replace(/\s*\+\s*/g, "+");
      return `${cmd.label} ${lbl} ${compact} ${cmd.hint || ""}`;
    }).join("\n");
  }

  function buildSearchIndex() {
    const tableText = shortcutsTableSearchText();
    const docs = rawSearchDocs.map((d) => {
      const title = resolveShortcutText(d.title, shortcutLabel);
      const topicTitle = resolveShortcutText(d.topicTitle, shortcutLabel);
      const summary = resolveShortcutText(d.summary, shortcutLabel);
      const resolved = resolveShortcutText(d.rawText, shortcutLabel);
      const text = d.hasShortcutsTable ? `${resolved}\n${tableText}`.trim() : resolved;
      return { ...d, title, topicTitle, summary, text };
    });
    return new HelpIndex(docs);
  }

  let index = buildSearchIndex();
  let selectedIdx = -1;

  function updateSearchControls(hasQuery) {
    searchClear.hidden = !hasQuery;
    searchKbd.hidden = hasQuery || !shortcuts.get("focusSearch");
  }

  // Hydrate live keyboard shortcuts (inline [[shortcut:id]] + ```shortcuts tables + search index)
  const paintShortcuts = () => {
    root.querySelectorAll("[data-help-shortcut]").forEach((el) => {
      const cmdId = el.dataset.helpShortcut;
      const b = shortcuts.get(cmdId);
      el.textContent = b ? shortcuts.label(b) : "unassigned";
      el.classList.toggle("is-unassigned", !b);
    });
    root.querySelectorAll("[data-help-shortcuts]").forEach((box) => {
      const rows = COMMANDS.map((cmd) => {
        const b = shortcuts.get(cmd.id);
        return h("tr", {},
          h("td", {}, h("strong", {}, cmd.label)),
          h("td", {}, b ? h("kbd", { class: "help-kbd" }, shortcuts.label(b)) : h("span", { style: "color:var(--text-faint)" }, "Unassigned")),
          h("td", {}, cmd.hint || ""));
      });
      box.replaceChildren(
        h("div", { class: "help-table-wrap" },
          h("table", { class: "help-table" },
            h("thead", {}, h("tr", {}, h("th", {}, "Action"), h("th", {}, "Shortcut"), h("th", {}, "Notes"))),
            h("tbody", {}, ...rows))));
    });
    updateSearchControls(!!searchInput.value.trim());
  };
  paintShortcuts();
  disposers.push(shortcuts.on("changed", () => {
    paintShortcuts();
    index = buildSearchIndex();
    if (searchInput.value.trim()) runSearch(searchInput.value);
  }));

  // Anchor stability window: if lazy figures resize shortly after an anchor jump, keep the target aligned.
  let pendingJump = null;
  const realignPendingJump = () => {
    if (!pendingJump || Date.now() > pendingJump.until) { pendingJump = null; return; }
    const target = root.querySelector(`#${CSS.escape(pendingJump.id)}`);
    if (target) target.scrollIntoView({ behavior: "auto", block: "start" });
  };

  // Dispose every mounted figure once when the Help view closes (never accumulating per-remount closures).
  disposers.push(() => {
    for (const task of figureTasks) {
      task.gen++;
      if (task.dispose) { try { task.dispose(); } catch { /* ignore */ } task.dispose = null; }
    }
  });

  // Lazy-mount live UI figures as they approach the viewport
  const mountOneFigure = (task, { force = false } = {}) => {
    if (disposed) return;
    if (task.mounted && !force) return;
    task.mounted = true;
    const gen = ++task.gen;
    const prevDispose = task.dispose;
    task.dispose = null;
    if (prevDispose) { try { prevDispose(); } catch { /* ignore */ } }
    task.sig = task.isLiveShell ? shellSignature(host) : "";
    mountFigure(task.el, task.spec, {
      assets,
      isCancelled: () => disposed || task.gen !== gen,
      onShowMeError: (sel) => host.notify(`Could not find "${sel}" in the current workspace.`, "info"),
    }).then((dispose) => {
      if (disposed || task.gen !== gen) {
        try { dispose?.(); } catch { /* ignore */ }
        return;
      }
      task.el.style.minHeight = "";
      if (dispose) task.dispose = dispose;
      realignPendingJump();
    }).catch((err) => {
      if (task.gen === gen) task.el.style.minHeight = "";
      console.error("Failed to render help figure", err);
    });
  };

  if (typeof IntersectionObserver === "function") {
    const figIo = new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        const task = figureTasks.find((t) => t.el === e.target);
        if (task) { figIo.unobserve(e.target); mountOneFigure(task); }
      }
    }, { root: scroller, rootMargin: "350px 0px" });
    figureTasks.forEach((t) => figIo.observe(t.el));
    disposers.push(() => figIo.disconnect());
  } else {
    figureTasks.forEach((t) => mountOneFigure(t));
  }

  // Mobile TOC drawer open/close helpers
  function setTocOpen(open) {
    tocAside.dataset.collapsed = String(!open);
    tocToggle.setAttribute("aria-expanded", String(open));
    tocBackdrop.hidden = !open;
  }

  tocToggle.addEventListener("click", () => {
    setTocOpen(tocAside.dataset.collapsed !== "false");
  });
  tocClose.addEventListener("click", () => setTocOpen(false));
  tocBackdrop.addEventListener("click", () => setTocOpen(false));

  const tocLinks = new Map([...tocNav.querySelectorAll("[data-toc-topic]")].map((b) => [b.dataset.tocTopic, b]));

  function setActiveToc(topicId, { scrollToc = true } = {}) {
    if (!topicId) return;
    let activeBtn = null;
    tocLinks.forEach((btn, k) => {
      const on = k === topicId;
      btn.classList.toggle("is-active", on);
      if (on) { btn.setAttribute("aria-current", "location"); activeBtn = btn; }
      else btn.removeAttribute("aria-current");
    });
    if (activeBtn) {
      let group = activeBtn.closest("details.help-toc__group");
      while (group) {
        group.open = true;
        group = group.parentElement?.closest("details.help-toc__group");
      }
      if (scrollToc) activeBtn.scrollIntoView?.({ block: "nearest" });
    }
  }

  if (loaded.length) setActiveToc(loaded[0].id, { scrollToc: false });

  // Navigation helper: jump to topic or heading anchor and flash it
  function jumpToAnchor(anchorId) {
    const target = root.querySelector(`#${CSS.escape(anchorId)}`);
    if (!target) return;
    setTocOpen(false);
    const topicSection = target.closest(".help-topic");
    if (topicSection?.dataset.topicId) setActiveToc(topicSection.dataset.topicId);
    pendingJump = { id: anchorId, until: Date.now() + 900 };
    target.scrollIntoView({ behavior: reducedMotion() ? "auto" : "smooth", block: "start" });
    target.classList.remove("help-flash");
    void target.offsetWidth;
    target.classList.add("help-flash");
  }

  tocNav.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-anchor]");
    if (!btn) return;
    clearSearch({ keepFocus: false });
    jumpToAnchor(btn.dataset.anchor);
  });

  docEl.addEventListener("click", (e) => {
    const link = e.target.closest("a[data-help-topic]");
    if (!link) return;
    e.preventDefault();
    const { helpTopic, helpSlug } = link.dataset;
    const anchor = helpSlug ? headingAnchor(helpTopic, helpSlug) : topicAnchor(helpTopic);
    jumpToAnchor(anchor);
  });

  // Track active topic in TOC as user scrolls
  if (typeof IntersectionObserver === "function") {
    const topicEls = [...topicsEl.querySelectorAll(".help-topic")];
    const topicIo = new IntersectionObserver((entries) => {
      if (scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 24 && topicEls.length) {
        setActiveToc(topicEls[topicEls.length - 1].dataset.topicId, { scrollToc: false });
        return;
      }
      const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top)[0];
      if (!visible) return;
      setActiveToc(visible.target.dataset.topicId, { scrollToc: false });
    }, { root: scroller, rootMargin: "-15% 0px -70% 0px" });
    topicEls.forEach((el) => topicIo.observe(el));
    let bottomRaf = 0;
    const onScrollBottom = () => {
      if (bottomRaf || !topicEls.length || docEl.hidden) return;
      bottomRaf = requestAnimationFrame(() => {
        bottomRaf = 0;
        if (scroller.scrollHeight > scroller.clientHeight && scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 24) {
          setActiveToc(topicEls[topicEls.length - 1].dataset.topicId, { scrollToc: false });
        }
      });
    };
    scroller.addEventListener("scroll", onScrollBottom, { passive: true });
    disposers.push(() => {
      topicIo.disconnect();
      if (bottomRaf) cancelAnimationFrame(bottomRaf);
      scroller.removeEventListener("scroll", onScrollBottom);
    });
  }

  const emptyEl = root.querySelector("#help-results-empty");

  // Search
  function clearSearch({ keepFocus = true } = {}) {
    searchInput.value = "";
    selectedIdx = -1;
    updateSearchControls(false);
    searchInput.setAttribute("aria-expanded", "false");
    searchInput.removeAttribute("aria-activedescendant");
    searchStatus.hidden = true;
    resultsEl.hidden = true;
    resultsEl.replaceChildren();
    if (emptyEl) { emptyEl.hidden = true; emptyEl.replaceChildren(); }
    docEl.hidden = false;
    if (keepFocus) searchInput.focus();
  }

  function setSelected(next, { scroll = true } = {}) {
    const items = [...resultsEl.querySelectorAll(".help-result")];
    if (!items.length) {
      selectedIdx = -1;
      searchInput.removeAttribute("aria-activedescendant");
      return;
    }
    selectedIdx = ((next % items.length) + items.length) % items.length;
    items.forEach((el, i) => {
      const on = i === selectedIdx;
      el.classList.toggle("is-selected", on);
      el.setAttribute("aria-selected", String(on));
    });
    const cur = items[selectedIdx];
    if (cur?.id) searchInput.setAttribute("aria-activedescendant", cur.id);
    if (scroll) cur?.scrollIntoView({ block: "nearest" });
  }

  function runSearch(q) {
    const trimmed = q.trim();
    updateSearchControls(!!trimmed);
    if (!trimmed) { clearSearch({ keepFocus: false }); return; }

    const { results } = index.search(trimmed);
    selectedIdx = results.length ? 0 : -1;
    docEl.hidden = true;
    searchStatus.hidden = false;
    searchInput.setAttribute("aria-expanded", String(results.length > 0));

    const partial = results[0]?.partial;
    searchStatus.replaceChildren(
      h("span", {}, results.length
        ? `${results.length} ${results.length === 1 ? "result" : "results"}${partial ? " (partial match)" : ""} for "${trimmed}"`
        : `No matches for "${trimmed}"`),
      h("button", { type: "button", class: "btn btn--small btn--ghost", onclick: () => clearSearch() }, "Show all topics"));

    if (!results.length) {
      searchInput.removeAttribute("aria-activedescendant");
      resultsEl.hidden = true;
      resultsEl.replaceChildren();
      if (emptyEl) {
        emptyEl.hidden = false;
        emptyEl.replaceChildren(
          h("p", {}, `Nothing in Help matched "${trimmed}".`),
          h("p", { style: "margin-top:.35rem;font-size:.86rem" }, "Try a shorter word, a different term (like \"csv\", \"shortcut\", \"sync\"), or browse the contents."));
      }
      return;
    }

    if (emptyEl) { emptyEl.hidden = true; emptyEl.replaceChildren(); }
    resultsEl.hidden = false;

    resultsEl.replaceChildren(...results.map((r, i) => {
      const isHit = matcher(r.matched);
      const excerptSrc = r.doc.summary && r.doc.text
        ? `${r.doc.summary} ${r.doc.text}`
        : (r.doc.summary || r.doc.text);
      const segs = snippet(excerptSrc, isHit);
      const btn = h("button", {
        type: "button",
        id: `help-result-${i}`,
        role: "option",
        "aria-selected": String(i === 0),
        class: `help-result${i === 0 ? " is-selected" : ""}`,
        onfocus: () => setSelected(i, { scroll: false }),
        onmouseenter: () => setSelected(i, { scroll: false }),
        onclick: () => {
          clearSearch({ keepFocus: false });
          jumpToAnchor(r.doc.id);
        },
      },
        h("div", { class: "help-result__crumb" }, r.doc.breadcrumb),
        h("div", { class: "help-result__title" }, renderHighlighted(r.doc.title, isHit)),
        segs.length ? h("div", { class: "help-result__snippet" }, renderSnippet(segs)) : null);
      return btn;
    }));
    searchInput.setAttribute("aria-activedescendant", "help-result-0");
  }

  searchInput.addEventListener("input", () => runSearch(searchInput.value));
  searchClear.addEventListener("click", () => clearSearch());
  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (searchInput.value) { e.preventDefault(); clearSearch(); }
      return;
    }
    if (resultsEl.hidden) return;
    if (e.key === "ArrowDown") { e.preventDefault(); setSelected(selectedIdx + 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); setSelected(selectedIdx - 1); }
    else if (e.key === "Enter" && selectedIdx >= 0) {
      e.preventDefault();
      resultsEl.querySelectorAll(".help-result")[selectedIdx]?.click();
    }
  });

  // Close mobile TOC on Escape
  root.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && tocAside.dataset.collapsed === "false") {
      e.preventDefault();
      setTocOpen(false);
      tocToggle.focus();
    }
  });

  function navigate(p) {
    if (!p) return;
    if (p.query) {
      searchInput.value = p.query;
      runSearch(p.query);
      return;
    }
    if (p.topic) {
      clearSearch({ keepFocus: false });
      const [topicId, rawSlug] = String(p.topic).split("#");
      const slug = p.slug ? slugify(p.slug) : (rawSlug ? slugify(rawSlug) : "");
      const anchor = slug ? headingAnchor(topicId, slug) : topicAnchor(topicId);
      requestAnimationFrame(() => jumpToAnchor(anchor));
    }
  }

  navigate(params);

  return {
    onParams: navigate,
    onShow: () => {
      const sig = shellSignature(host);
      for (const task of figureTasks) {
        if (task.mounted && task.isLiveShell && task.sig !== sig) {
          mountOneFigure(task, { force: true });
        }
      }
    },
    canFocusSearch: () => true,
    focusSearch: () => { searchInput.focus(); searchInput.select(); },
    dispose: disposeAll,
  };
}
