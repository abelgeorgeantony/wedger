/* editor-service.js — tabs + view lifecycle.
 *
 * open(uri) is the ONE code path for everything: welcome page, settings,
 * create-file wizard, journals... It resolves a renderer through the
 * registry, mounts it into a panel and shows a tab for it.
 *
 * A renderer is { mount(view, ctx) -> { dispose?, save?, onShow?, onHide? } }.
 * `view` gives it: uri, params, container, menubar, setTitle(), setDirty(), close().
 */
import { Emitter, h, icon, parseUri, moveItem } from "./core.js";
import { shortcuts, shortcutAttrs } from "./keyboard-shortcuts.js";
import { registry, assets } from "./registry.js";
import { fileIconEl } from "./file-icons.js";
import { disambiguateTabLabels } from "./paths.js";
import * as overlays from "./overlays.js";
import special from "./renderers/special.js";
import journal from "./renderers/journal.js";

const RENDERERS = { special, journal };
const REORDER_HOLD_MS = 380;      // touch: a finger must rest on a tab this long before it can be dragged (a tap or a swipe never drags)
const REORDER_TOUCH_SLOP = 10;    // ...without moving more than this many pixels
const REORDER_MOUSE_SLOP = 5;     // mouse / pen: the pointer must travel this far before a press becomes a drag
let seq = 0;

class EditorService extends Emitter {
  tabs = [];
  activeId = null;
  #dom = null;
  #host = null;
  #reorder = null;              // the tab-reorder gesture in progress, if any: { id, pointerId, type, startX, startY, active, slot, timer, raf }
  #suppressTabClickUntil = 0;   // a drag must not also "click" the tab it started on

  /** dom: { tabs, menuBar, area, empty } */
  init(dom, host) {
    this.#dom = dom;
    shortcuts.on("changed", () => this.#sync());           // the active tab's close tooltip shows the live binding
    this.#host = host;

    dom.tabs.addEventListener("keydown", (e) => {
      // Alt+Shift+Left / Right moves the focused tab; plain arrows, Home and End still just switch tabs.
      if (e.altKey && e.shiftKey && !e.ctrlKey && !e.metaKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        const el = e.target.closest?.(".tab");
        const tab = el && this.tabs.find((t) => `tab-${t.id}` === el.id);
        if (tab) { e.preventDefault(); this.moveBy(tab.id, e.key === "ArrowRight" ? 1 : -1, { keepFocus: true }); }
        return;
      }
      if (e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.target.closest?.(".tab__close")) return;
      if (e.key === "Delete" && this.activeId) {
        const el = e.target.closest?.(".tab");
        const tab = el && this.tabs.find((t) => `tab-${t.id}` === el.id);
        if (tab) { e.preventDefault(); this.close(tab.id); return; }
      }
      const i = this.tabs.findIndex((t) => t.id === this.activeId);
      let next = null;
      if (e.key === "ArrowRight") next = this.tabs[(i + 1) % this.tabs.length];
      if (e.key === "ArrowLeft") next = this.tabs[(i - 1 + this.tabs.length) % this.tabs.length];
      if (e.key === "Home") next = this.tabs[0];
      if (e.key === "End") next = this.tabs[this.tabs.length - 1];
      if (next) { e.preventDefault(); this.activate(next.id); dom.tabs.querySelector('[aria-selected="true"]')?.focus(); }
    });
    this.#initReorder(dom.tabs);
    // Many tabs overflow the strip: a plain mouse wheel (or trackpad swipe) over it scrolls sideways, no Shift needed.
    dom.tabs.addEventListener("wheel", (e) => {
      if (dom.tabs.scrollWidth <= dom.tabs.clientWidth) return;
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? dom.tabs.clientWidth : 1;
      const delta = (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY) * unit;
      if (!delta) return;
      e.preventDefault();
      dom.tabs.scrollLeft += delta;
    }, { passive: false });

    // Global key bindings (Save included) live in keyboard-shortcuts.js; nothing in here listens on the document.
  }

  get active() { return this.tabs.find((t) => t.id === this.activeId) ?? null; }

  async open(uri, { viewType, params = {}, focus = true, autoFocus = true } = {}) {
    const existing = this.tabs.find((t) => t.uri === uri && (!viewType || t.contrib?.viewType === viewType));
    if (existing) {
      if (focus) this.activate(existing.id);
      await existing.ready;
      if (params && Object.keys(params).length) existing.instance?.onParams?.(params);
      return existing;
    }

    const contrib = viewType ? registry.byViewType(viewType) : registry.resolve(uri);
    const id = `t${++seq}`;
    const tab = {
      id, uri, contrib, params, dirty: false, closed: false, closing: false, failed: false, instance: null, ready: null,
      title: contrib?.title ?? parseUri(uri).path,
      panel: h("div", { class: "view", role: "tabpanel", id: `panel-${id}`, "aria-labelledby": `tab-${id}`, hidden: true }),
      menu: h("div", { class: "view-menu", hidden: true }),
    };
    this.tabs.push(tab);
    this.#dom.area.append(tab.panel);
    this.#dom.menuBar.append(tab.menu);
    if (focus || (autoFocus && !this.active)) this.activate(id); else this.#sync();
    this.#revealActive();
    this.emit("opened", tab);
    tab.ready = this.#mount(tab);                      // reveal() waits on this: a tab found while it is still mounting is not usable yet
    await tab.ready;
    return tab;
  }

  /**
   * Opens `uri`, waits until its view is mounted, and asks it to show one exact record. The view decides whether the
   * locator still matches its text: { ok: true } | { ok: false, reason, message }. Nothing here guesses a record.
   */
  async reveal(uri, locator) {
    const tab = await this.open(uri, { focus: true });
    await tab.ready;
    if (tab.closed || !tab.instance) return { ok: false, reason: "unavailable", message: `Couldn't open ${parseUri(uri).path}.` };
    if (typeof tab.instance.reveal !== "function") return { ok: false, reason: "unsupported", message: "This file can't show a single record." };
    this.activate(tab.id);
    try { return (await tab.instance.reveal(locator)) ?? { ok: true }; }
    catch (err) { console.error(`Couldn't reveal a record in ${uri}`, err); return { ok: false, reason: "error", message: err?.message ?? String(err) }; }
  }

  /** Opens `uri`, waits until its view is mounted, and asks it to reveal a 1-based line range. */
  async revealLine(uri, { line, endLine = line, raw = true } = {}) {
    const tab = await this.open(uri, { focus: true });
    await tab.ready;
    if (tab.closed || !tab.instance) return { ok: false, reason: "unavailable", message: `Couldn't open ${parseUri(uri).path}.` };
    this.activate(tab.id);
    if (typeof tab.instance.revealLine === "function") {
      try { return (await tab.instance.revealLine({ line, endLine, raw })) ?? { ok: true }; }
      catch (err) { console.error(`Couldn't reveal line ${line} in ${uri}`, err); return { ok: false, reason: "error", message: err?.message ?? String(err) }; }
    }
    return { ok: true };
  }

  async #mount(tab) {
    tab.failed = false;
    tab.panel.replaceChildren();
    tab.menu.replaceChildren();
    const loading = h("div", { class: "view__loading", role: "status" }, h("div", { class: "spinner" }), h("p", {}, "Loading…"));
    tab.panel.append(loading);
    try {
      if (!tab.contrib) throw new Error(`No renderer is registered for "${tab.uri}".`);
      const renderer = RENDERERS[tab.contrib.renderer];
      if (!renderer) throw new Error(`Unknown renderer "${tab.contrib.renderer}".`);
      const instance = await renderer.mount(this.#makeView(tab), { host: this.#host, assets, contrib: tab.contrib });
      if (tab.closed) { instance?.dispose?.(); return; }
      tab.instance = instance ?? {};
      if (this.activeId === tab.id) tab.instance.onShow?.();
    } catch (err) {
      console.error(`Failed to open ${tab.uri}`, err);
      tab.failed = true;
      if (!tab.closed) this.#showError(tab, err);
    } finally {
      loading.remove();
      this.#sync();
    }
  }

  #showError(tab, err) {
    tab.panel.append(h("div", { class: "view__error", role: "alert" },
      h("h2", {}, "Couldn't open this file"),
      h("p", {}, tab.uri),
      h("pre", {}, err?.message ?? String(err)),
      h("div", { class: "view__error-actions" },
        h("button", { class: "btn", type: "button", onclick: () => this.close(tab.id, { force: true }) }, "Close tab"),
        h("button", { class: "btn btn--primary", type: "button", onclick: () => { tab.ready = this.#mount(tab); } }, "Retry"))));
  }

  #makeView(tab) {
    const self = this;
    return {
      get uri() { return tab.uri; },
      params: tab.params,
      container: tab.panel,
      menubar: tab.menu,
      isActive() { return self.activeId === tab.id; },
      setTitle(title) { tab.title = title; self.#sync(); },
      setDirty(dirty) { if (tab.dirty === !!dirty) return; tab.dirty = !!dirty; self.#sync(); self.emit("dirtychange", { tab, dirty: tab.dirty }); },
      close() { return self.close(tab.id, { force: true }); },
    };
  }

  activate(id) {
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab) return;
    const prev = this.active;
    if (prev && prev.id !== id) {
      prev.menu.querySelector(".menubar")?._closeMenu?.();
      prev.instance?.onHide?.();
      prev.panel.hidden = true; prev.menu.hidden = true;
    }
    this.activeId = id;
    tab.panel.hidden = false; tab.menu.hidden = false;
    if (prev?.id !== id) tab.instance?.onShow?.();
    this.#sync();
    this.#revealActive();
    this.emit("activechange", tab);
  }

  async close(id, { force = false, discard = false } = {}) {
    const tab = this.tabs.find((t) => t.id === id);
    if (!tab || tab.closed || tab.closing) return false;
    tab.closing = true;
    try {
      if (tab.dirty && !force) {
        const ok = await overlays.confirm({
          title: `Close ${tab.title}?`, message: "It has unsaved changes that will be lost.",
          confirmLabel: "Discard changes", danger: true,
        });
        if (!ok) return false;
      }
      const curIdx = this.tabs.indexOf(tab);
      if (curIdx < 0 || tab.closed) return false;
      tab.closed = true;
      try { tab.instance?.dispose?.({ discard }); } catch (err) { console.error(err); }
      tab.panel.remove(); tab.menu.remove();
      this.tabs.splice(curIdx, 1);
      if (this.activeId === id) {
        this.activeId = null;
        const next = this.tabs[curIdx] ?? this.tabs[curIdx - 1] ?? null;
        if (next) this.activate(next.id);
        else { this.#sync(); this.emit("activechange", null); }
      } else this.#sync();
      this.emit("closed", { tab });
      return true;
    } finally {
      tab.closing = false;
    }
  }

  async closeByUri(uri) {
    for (const t of this.tabs.filter((t) => t.uri === uri)) await this.close(t.id, { force: true });
  }
  async closeWhere(predicate) {
    for (const t of this.tabs.filter((t) => predicate(t))) await this.close(t.id);
  }

  /** A file was renamed: keep its tab, point it at the new URI. */
  retarget(oldUri, newUri, newTitle) {
    const tab = this.tabs.find((t) => t.uri === oldUri);
    if (!tab) return;
    tab.uri = newUri; tab.title = newTitle;
    this.#sync();
    this.emit("activechange", this.active);
  }

  /** Moves a tab so it ends up at `to` (0-based). Reorders the real list; panels, menus and renderers are untouched. */
  move(id, to, { keepFocus = false } = {}) {
    const from = this.tabs.findIndex((t) => t.id === id);
    if (from < 0) return false;
    const dest = Math.min(this.tabs.length - 1, Math.max(0, to));
    if (dest === from) return false;
    const hadFocus = keepFocus || this.#dom.tabs.contains(document.activeElement);
    this.tabs.splice(0, this.tabs.length, ...moveItem(this.tabs, from, dest));
    this.#sync();
    const el = this.#dom.tabs.querySelector(`#tab-${id}`);
    if (hadFocus) el?.focus();
    el?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    this.emit("reordered", { tab: this.tabs[dest], from, to: dest });
    return true;
  }
  moveBy(id, delta, opts) { return this.move(id, this.tabs.findIndex((t) => t.id === id) + delta, opts); }

  /** Next / previous tab, wrapping around. */
  activateRelative(delta) {
    if (this.tabs.length < 2) return;
    const i = this.tabs.findIndex((t) => t.id === this.activeId);
    this.activate(this.tabs[(i + delta + this.tabs.length) % this.tabs.length].id);
  }

  async saveActive() {
    const tab = this.active;
    if (tab?.instance?.save) await tab.instance.save();
  }

  /** Saves an open file tab by its workspace path (returns true if saved or not open/dirty, false on failure). */
  async saveFile(name) {
    for (const tab of [...this.tabs]) {
      const p = parseUri(tab.uri);
      if (p.scheme === "file" && p.path === name && tab.instance?.save) {
        try {
          const res = await tab.instance.save();
          if (res === false) return false;
        } catch { return false; }
      }
    }
    return true;
  }

  /** Saves every open file tab with unsaved changes (including debounced auto-saves). Returns false if any failed. */
  async saveAllFiles() {
    let ok = true;
    for (const tab of [...this.tabs]) {
      if (parseUri(tab.uri).scheme !== "file" || !tab.instance?.save) continue;
      try {
        const res = await tab.instance.save();
        if (res === false) ok = false;
      } catch { ok = false; }
    }
    return ok;
  }

  /** Synchronously flushes debounced auto-saves across all open file tabs (safe for visibilitychange/pagehide). */
  flushAutoSavesSync() {
    for (const tab of [...this.tabs]) {
      if (parseUri(tab.uri).scheme !== "file") continue;
      try { tab.instance?.flush?.(); } catch { /* ignore */ }
    }
  }

  /** Returns true if `tab` currently holds an unsaved in-memory buffer (even when auto-save hides the tab dot). */
  hasUnsavedBuffer(tab) {
    return Boolean(tab && !tab.closed && (tab.dirty || tab.instance?.isDirty?.() === true));
  }

  /** Returns true if any open tab currently holds unsaved changes. */
  hasUnsavedTabs() {
    return this.tabs.some((t) => this.hasUnsavedBuffer(t));
  }

  /** Returns true if an open tab for `name` currently has unsaved edits. */
  isFileDirty(name) {
    return this.tabs.some((t) => parseUri(t.uri).scheme === "file" && parseUri(t.uri).path === name && this.hasUnsavedBuffer(t));
  }

  /** Returns the live unsaved text of an open dirty tab for `name`, or null if none is dirty/available. */
  getUnsavedContent(name) {
    const tab = this.tabs.find((t) => parseUri(t.uri).scheme === "file" && parseUri(t.uri).path === name && this.hasUnsavedBuffer(t));
    const val = tab?.instance?.getText?.();
    return typeof val === "string" ? val : null;
  }

  /** Returns true if a mounted view for `name` currently reports a syntax/parse error. */
  hasParseError(name) {
    return this.tabs.some((t) => parseUri(t.uri).scheme === "file" && parseUri(t.uri).path === name && t.instance?.hasParseError?.() === true);
  }

  /** Forces any open tab for `name` to replace its buffer with the latest stored file content (e.g. after "Use GitHub"). */
  reloadFile(name) {
    for (const tab of this.tabs) {
      if (parseUri(tab.uri).scheme === "file" && parseUri(tab.uri).path === name) {
        try { tab.instance?.reloadFromStore?.(); } catch { /* ignore */ }
      }
    }
  }

  /** Re-mounts any open tabs that previously failed to load (e.g. opened while offline before caching completed). */
  async retryFailed() {
    const failed = this.tabs.filter((t) => !t.closed && t.failed);
    if (!failed.length) return 0;
    await Promise.all(failed.map((t) => {
      t.ready = this.#mount(t);
      return t.ready;
    }));
    return failed.length;
  }

  /** Scrolls the active tab into view. Only on open/activate, never on incidental re-renders. */
  #revealActive() {
    this.#dom?.tabs.querySelector('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }

  #tabMenu(tab, anchor) {
    const idx = this.tabs.indexOf(tab);
    this.#host.dialogs.menu(anchor, [
      { label: "Close", onSelect: () => this.close(tab.id) },
      { label: "Close others", disabled: this.tabs.length < 2, onSelect: () => this.closeWhere((t) => t.id !== tab.id) },
      { label: "Close to the right", disabled: idx >= this.tabs.length - 1, onSelect: () => this.closeWhere((t) => this.tabs.indexOf(t) > idx) },
      { separator: true },
      { label: "Move left", disabled: idx <= 0, onSelect: () => this.moveBy(tab.id, -1, { keepFocus: true }) },
      { label: "Move right", disabled: idx >= this.tabs.length - 1, onSelect: () => this.moveBy(tab.id, 1, { keepFocus: true }) },
    ]);
  }

  /** Re-renders the strip and chrome (menu bar, empty state, window title). Always renders: a drag in progress is
   *  re-painted afterwards, so there is no "wait until the drag ends" state that could be left behind. */
  #sync() {
    const { menuBar, empty } = this.#dom;
    if (this.#reorder && !this.tabs.some((t) => t.id === this.#reorder.id)) this.#abortReorder();   // the tab being dragged was closed
    this.#renderStrip();
    const active = this.active;
    menuBar.hidden = !active || active.menu.childElementCount === 0;
    empty.hidden = this.tabs.length > 0;
    document.title = active ? `${active.title} — Wedger` : "Wedger";
  }

  #renderStrip() {
    const strip = this.#dom.tabs;
    const focused = document.activeElement;
    const focusedTabId = focused && strip.contains(focused) ? focused.closest(".tab")?.id ?? null : null;
    const focusedClose = focusedTabId ? !!focused.closest(".tab__close") : false;
    const filePaths = this.tabs
      .map((t) => parseUri(t.uri))
      .filter((p) => p.scheme === "file")
      .map((p) => p.path);
    const labels = disambiguateTabLabels(filePaths);
    strip.replaceChildren(...this.tabs.map((t) => this.#tabEl(t, labels)));
    this.#paintReorder();
    if (focusedTabId) {
      const el = strip.querySelector(`#${CSS.escape(focusedTabId)}`);
      (focusedClose ? el?.querySelector(".tab__close") : el)?.focus({ preventScroll: true });
    }
  }

  /* ---------- reordering by dragging ----------
   * Pointer events, not native HTML drag and drop. The native version needs the browser to finish a drag lifecycle
   * (drop, then dragend) before the strip may be rebuilt; a touch browser that starts a drag and never delivers the
   * end (a long press that opens the context menu, a scroll that takes the touch over, a system gesture) left the
   * state set and the strip frozen. Here every way a gesture can end runs the same finish(), and nothing about the
   * strip depends on it having run.
   *
   *   press          records the tab and the start point. Nothing else changes: a plain click, a tap, the close
   *                  button, the middle button and the context menu all behave as before.
   *   becomes a drag mouse / pen: the pointer moves a few pixels.  touch: the finger rests on the tab for a moment
   *                  without moving (a quick swipe scrolls the strip, a tap activates the tab).
   *   while dragging the pointer is captured on the STRIP (this gesture only), the dragged tab dims, a bar marks the
   *                  gap it will drop into, and the strip scrolls near either end.
   *   ends           release moves the tab. pointercancel, lost capture, Escape, blur, a hidden page and teardown
   *                  discard the drag. All of them clear the state, the indicators and the capture.
   *
   * The state is this service's own (#reorder); the calendar in Activity keeps its own, so neither can start,
   * steer or end the other. */
  #initReorder(strip) {
    const tabOf = (el) => { const t = el?.closest?.(".tab"); return t ? this.tabs.find((x) => `tab-${x.id}` === t.id) ?? null : null; };
    const gapAt = (x) => {                                           // 0..n: the gap the pointer is over, from the tabs' CURRENT positions
      const els = [...strip.querySelectorAll(".tab")];
      for (let i = 0; i < els.length; i++) {
        const r = els[i].getBoundingClientRect();
        if (x < r.left + r.width / 2) return i;
      }
      return els.length;
    };

    const finish = ({ commit = false } = {}) => {
      const r = this.#reorder;
      if (!r) return;
      this.#reorder = null;                                          // first: releasing capture below fires lostpointercapture
      clearTimeout(r.timer); cancelAnimationFrame(r.raf);
      window.removeEventListener("keydown", onKey, true);
      try { if (strip.hasPointerCapture?.(r.pointerId)) strip.releasePointerCapture(r.pointerId); } catch { /* already released */ }
      strip.classList.remove("is-reordering");
      this.#clearReorderMarks();
      if (!r.active) return;
      this.#suppressTabClickUntil = performance.now() + 80;   // the click that follows the release arrives within a few ms
      const from = this.tabs.findIndex((t) => t.id === r.id);
      if (commit && from >= 0 && r.slot != null) {
        const to = r.slot > from ? r.slot - 1 : r.slot;
        if (to !== from) this.move(r.id, to); else this.#renderStrip();
      }
    };
    const onKey = (e) => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); finish(); } };

    const activate = () => {
      const r = this.#reorder;
      if (!r || r.active || r.dead || !this.tabs.some((t) => t.id === r.id)) return;
      r.active = true;
      try { strip.setPointerCapture(r.pointerId); } catch { /* the pointer is already gone: pointercancel follows */ }
      strip.classList.add("is-reordering");
      window.addEventListener("keydown", onKey, true);
      navigator.vibrate?.(8);
      r.slot = gapAt(r.x);
      this.#paintReorder();
      const scrollNearEdges = () => {                                // keeps scrolling while the pointer rests near an end
        const g = this.#reorder;
        if (!g || !g.active) return;
        const b = strip.getBoundingClientRect(), edge = 40;
        const step = g.x < b.left + edge ? -Math.ceil((b.left + edge - g.x) / 4) : g.x > b.right - edge ? Math.ceil((g.x - (b.right - edge)) / 4) : 0;
        if (step) { strip.scrollLeft += Math.max(-18, Math.min(18, step)); g.slot = gapAt(g.x); this.#paintReorder(); }
        g.raf = requestAnimationFrame(scrollNearEdges);
      };
      r.raf = requestAnimationFrame(scrollNearEdges);
    };

    strip.addEventListener("pointerdown", (e) => {
      if (this.#reorder) finish();                                   // stray state from an interrupted press: start clean
      if (e.pointerType !== "touch" ? e.button !== 0 : !e.isPrimary) return;
      if (e.target.closest?.(".tab__close")) return;                 // the close button never starts a drag
      const tab = tabOf(e.target);
      if (!tab) return;
      this.#reorder = { id: tab.id, pointerId: e.pointerId, type: e.pointerType, startX: e.clientX, startY: e.clientY, x: e.clientX, active: false, dead: false, slot: null, timer: 0, raf: 0 };
      if (e.pointerType === "touch") this.#reorder.timer = setTimeout(activate, REORDER_HOLD_MS);
    });

    strip.addEventListener("pointermove", (e) => {
      const r = this.#reorder;
      if (!r || e.pointerId !== r.pointerId) return;
      r.x = e.clientX;
      if (!r.active) {
        const moved = Math.hypot(e.clientX - r.startX, e.clientY - r.startY);
        if (r.type === "touch") { if (moved > REORDER_TOUCH_SLOP) { r.dead = true; clearTimeout(r.timer); } return; }   // moved before the hold finished: a swipe, not a drag
        if (moved < REORDER_MOUSE_SLOP) return;
        activate();
        if (!this.#reorder?.active) return;
      }
      e.preventDefault();
      const slot = gapAt(e.clientX);
      if (slot !== r.slot) { r.slot = slot; this.#paintReorder(); }
    });

    strip.addEventListener("pointerup", (e) => {
      const r = this.#reorder;
      if (!r || e.pointerId !== r.pointerId) return;
      const { active, dead, type, id } = r;
      const moved = Math.hypot(e.clientX - r.startX, e.clientY - r.startY);
      finish({ commit: active && !dead });
      // A touch press-and-hold that never moved is "open the menu" (the context menu a long press would give).
      if (active && type === "touch" && moved <= REORDER_TOUCH_SLOP) {
        const tab = this.tabs.find((t) => t.id === id), el = tab && strip.querySelector(`#tab-${tab.id}`);
        if (tab && el) { const b = el.getBoundingClientRect(); this.#tabMenu(tab, { x: Math.min(e.clientX, b.right - 4), y: b.bottom }); }
      }
    });
    // Everything else that can end a press discards it: the browser took the touch (a scroll), capture was lost, the
    // mouse left the strip before the press became a drag, the window lost focus, or the page was hidden.
    const abort = (e) => { if (this.#reorder && (e.pointerId == null || e.pointerId === this.#reorder.pointerId)) finish(); };
    strip.addEventListener("pointercancel", abort);
    strip.addEventListener("lostpointercapture", abort);
    strip.addEventListener("pointerleave", (e) => { if (this.#reorder && !this.#reorder.active && e.pointerType !== "touch") finish(); });
    window.addEventListener("blur", abort);
    document.addEventListener("visibilitychange", () => { if (document.hidden) abort({}); });
    // Once a touch drag has begun the strip must not scroll under the finger. (Before it begins, scrolling is left alone.)
    strip.addEventListener("touchmove", (e) => { if (this.#reorder?.active && this.#reorder.type === "touch") e.preventDefault(); }, { passive: false });
    strip.addEventListener("dragstart", (e) => e.preventDefault());   // no native drag of the tab (or its icon) can start
    this.#abortReorder = () => finish();
  }
  #abortReorder = () => { };

  #clearReorderMarks() {
    this.#dom?.tabs.querySelectorAll(".tab--drop-before, .tab--drop-after, .tab--dragging").forEach((el) => el.classList.remove("tab--drop-before", "tab--drop-after", "tab--dragging"));
  }

  /** Draws the drag: the dragged tab dims and a bar marks the gap it would drop into (none when that is where it already is). */
  #paintReorder() {
    this.#clearReorderMarks();
    const r = this.#reorder;
    if (!r?.active || !this.#dom) return;
    const strip = this.#dom.tabs;
    strip.querySelector(`#tab-${r.id}`)?.classList.add("tab--dragging");
    const els = [...strip.querySelectorAll(".tab")], from = this.tabs.findIndex((t) => t.id === r.id);
    if (r.slot == null || r.slot === from || r.slot === from + 1) return;
    if (r.slot < els.length) els[r.slot].classList.add("tab--drop-before"); else els[els.length - 1]?.classList.add("tab--drop-after");
  }

  #tabEl(tab, labels = null) {
    const selected = tab.id === this.activeId;
    const parsed = parseUri(tab.uri);
    const displayTitle = parsed.scheme === "file" && labels?.has(parsed.path) ? labels.get(parsed.path) : tab.title;
    return h("div", {
      class: "tab", role: "tab", id: `tab-${tab.id}`, tabindex: selected ? "0" : "-1",
      "aria-selected": String(selected), "aria-controls": `panel-${tab.id}`, title: parsed.scheme === "file" ? parsed.path : tab.uri,
      onclick: (e) => { if (!e.target.closest(".tab__close") && performance.now() > this.#suppressTabClickUntil) this.activate(tab.id); },
      onauxclick: (e) => { if (e.button === 1) { e.preventDefault(); this.close(tab.id); } },
      oncontextmenu: (e) => {
        e.preventDefault();
        if (this.#reorder && this.#reorder.type === "touch") return;      // a touch hold is a drag first; releasing it without moving opens the menu (see #initReorder)
        this.#tabMenu(tab, { x: e.clientX, y: e.clientY });
      },
    },
      parseUri(tab.uri).scheme === "file" && fileIconEl(parseUri(tab.uri).path, { className: "tab__icon" }),
      h("span", { class: "tab__title" }, displayTitle),
      tab.dirty && h("span", { class: "tab__dirty", role: "img", "aria-label": "Unsaved changes" }, "●"),
      h("button", { class: "tab__close", type: "button", tabindex: "-1", "aria-label": `Close ${displayTitle}`, ...(selected ? shortcutAttrs("closeTab", `Close ${displayTitle}`) : {}), onclick: () => this.close(tab.id) }, icon("close")));
  }
}

export const editors = new EditorService();



