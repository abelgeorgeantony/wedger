/* special/activity.js — Activity: every record in every journal, timeclock and timedot file, by date, with a calendar.
 *
 * Activity is a record BROWSER. It reads through the existing readers (journal: the hledger engine's transactions;
 * timeclock / timedot: Wedger's own parsers, see activity-model.js for why), never calculates a total, never edits
 * anything, and sends you to the exact record in the file that owns it (host.reveal).
 * The data rules live in js/shell/activity-model.js.
 *
 *   load      one cache entry per file, valid for that file's text; superseded loads can't overwrite newer ones
 *   calendar  one month grid; each day shows the records of each format (square / circle / hexagon) over a fill whose
 *             height and colour follow how busy the day is
 *   range     the calendar's selection IS the Filters menu's From..To. There is no separate "selected day": the grid,
 *             the two date fields, the chips, the filter count and the feed all read the same two values
 *   feed      date groups; real times in clock order, date-only records apart; the From..To range narrows it
 *   navigate  locator -> view.reveal(); a stale locator is re-resolved against the file's current text or refused
 *
 * Pointer gestures on the calendar (drag a range, tap, long-press on touch) are scoped to the calendar grid with
 * pointer capture, and their state lives in this closure only: nothing is shared with the file-tab strip's reorder
 * gesture (editor-service.js).
 */
import { h, fileUri, debounce } from "../js/shell/core.js";
import { fileIconEl, fileLinkEl } from "../js/shell/file-icons.js";
import { isConfigFile } from "../js/shell/paths.js";
import { initMenubar } from "../js/shell/menubar.js";
import { bindSearch, bindFilters, bindSort, paintChips } from "../js/shell/time-controls.js";
import { bindShortcutHints } from "../js/shell/keyboard-shortcuts.js";
import { isNegativeText } from "../js/shell/format.js";
import {
  formatDateLong, formatDateLabel, formatDuration, shortClock, todayLocal, localNow, plural, daysFromIso, weekdayOf, isoFromParts, daysInMonth,
} from "../js/shell/time-format.js";
import { liveElapsed } from "../js/shell/timeclock.js";
import { textRev } from "../js/shell/record-identity.js";
import * as M from "../js/shell/activity-model.js";

const SORTS = { "date-desc": "Newest first", "date-asc": "Oldest first" };
const PAGE_DAYS = 40;                   // date groups drawn at first, and added by "Show more days"
const MAX_POSTINGS = 3;                 // postings previewed per journal transaction
const INCLUDE_RE = /^!?include[ \t]/m;
const TOUCH_HOLD_MS = 380;              // a touch must rest this long on a day before a drag starts (a quick tap or a scroll never drags)
const TOUCH_SLOP_PX = 10;               // ...without moving more than this
const word = (n, one, many) => `${n} ${n === 1 ? one : many}`;
const MONTH_SHORT = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2000, i, 1)).toLocaleDateString("en-GB", { month: "short", timeZone: "UTC" }));
const MONTH_LONG = Array.from({ length: 12 }, (_, i) => new Date(Date.UTC(2000, i, 1)).toLocaleDateString("en-GB", { month: "long", timeZone: "UTC" }));

export function mount({ root, view, host, menubar }) {
  const bar = menubar;
  const $s = (n) => root.querySelector(`[data-slot="${n}"]`);
  const $b = (sel) => bar.querySelector(sel);

  /* ------------------------------------------------------------------ state */
  const cache = new Map();              // file name -> { rev, ctx, format, records, skipped, error, pending }
  const inflight = new Map();           // "name rev ctx" -> Promise<entry>, so a file is never read twice at once
  const excluded = { formats: new Set(), files: new Set() };
  let token = 0, loaded = false, landed = false, disposed = false, visible = false, ticker = null;
  let sort = "date-desc", shownDays = PAGE_DAYS;
  let year = +todayLocal().slice(0, 4), month = +todayLocal().slice(5, 7), focusIso = null, userMoved = false;
  let anchor = null;                    // where a Shift-extension starts: the day the last selection began at (view state only)
  let lastRangeKey = "";                // the From..To the calendar last knew, to tell "the user typed new dates" from other changes
  let gesture = null;                   // the calendar's pointer gesture, if one is in progress (see "pointer gestures")
  let cur = { all: [], filtered: [], calRecords: [], calCounts: new Map(), range: { from: "", to: "" }, feed: { groups: [], attention: [] }, issues: [], invalidSearch: false, byKey: new Map() };
  let nav = null;                       // { message, file } — why the last "open this record" didn't happen
  let fileSig = null;
  let savedScrollTop = null;

  /* ------------------------------------------------------------------ menu bar controls */
  const lazyMenu = { close: (o) => menu.close(o) };
  const search = bindSearch(bar, { menu: lazyMenu, onChange: () => { shownDays = PAGE_DAYS; render(); } });
  // From / To are the calendar's selection. When the user types a new range in the menu, the calendar follows it
  // (selection, month shown, Shift-anchor); every other change in the form just re-renders.
  const filter = bindFilters(bar, { fields: ["from", "to"], onChange: () => { shownDays = PAGE_DAYS; syncFromForm(); render(); } });
  const sorter = bindSort(bar, { sorts: SORTS, def: "date-desc", onChange: () => { sort = sorter.value; shownDays = PAGE_DAYS; render(); } });
  const offHints = bindShortcutHints(bar);
  const menu = initMenubar(bar, { onOpen: (m) => { if (m === "search") search.renderRecent(); } });

  /** The From..To that actually applies (an unreadable date or a From after the To is dropped, as the feed drops it). */
  const effectiveRange = () => M.effectiveActivityFilters(filter.values).f;
  const rangeKey = () => { const r = effectiveRange(); return `${r.from}|${r.to}`; };
  lastRangeKey = rangeKey();

  function syncFromForm() {
    const key = rangeKey();
    if (key === lastRangeKey) return;
    lastRangeKey = key;
    const r = effectiveRange();
    anchor = r.from || r.to || null;
    revealRangeMonth(r);
  }

  /* ------------------------------------------------------------------ reading files */
  const dataFiles = () => host.files.list().filter((f) => M.activityFormatOf(f.name));
  // Hash accounting/time workspace files (including .csv, .rules, .prices) because a journal can `include` any of them.
  const worldRev = () => textRev(host.files.list().filter((f) => !isConfigFile(f.name)).map((f) => `${f.name}:${textRev(host.files.get(f.name)?.content)}`).join("|"));

  /** Reads ONE file now (cache hit when its text hasn't changed). Resolves the cache entry; never rejects. */
  async function loadOne(name, { force = false, world = null } = {}) {
    const f = host.files.get(name);
    if (!f) { cache.delete(name); return null; }
    const text = f.content, format = M.activityFormatOf(name), rev = textRev(text);
    // A journal that includes other files depends on them too, so its cache is keyed on the whole file set.
    const ctx = format === "journal" && INCLUDE_RE.test(text) ? (world ?? worldRev()) : "";
    const hit = cache.get(name);
    const retryable = hit?.error?.kind === "engine" && host.engine.ready;
    if (!force && hit && !hit.pending && hit.rev === rev && hit.ctx === ctx && !retryable) return hit;
    const id = `${name}\u0000${rev}\u0000${ctx}`;
    if (inflight.has(id)) return inflight.get(id);
    const job = (async () => {
      const entry = { rev, ctx, format, records: [], skipped: 0, error: null, pending: false };
      try {
        if (format === "journal") {
          await host.engine.whenReady();
          const res = await host.engine.transactions(name, text);
          if (!res.ok) entry.error = { kind: res.outdated ? "engine" : "parse", message: res.error ?? "hledger couldn't read this journal." };
          else {
            const workspaceFiles = new Set(host.files.list().map((x) => x.name));
            Object.assign(entry, M.readFileRecords(name, text, { txns: res.data, rev, workspaceFiles }));
          }
        } else Object.assign(entry, M.readFileRecords(name, text, { rev }));
      } catch (err) {
        entry.error = { kind: format === "journal" && !host.engine.ready ? "engine" : "parse", message: err?.message ?? String(err) };
      }
      // Only keep it if the file is still what we read (it may have been edited, renamed or deleted meanwhile).
      if (host.files.get(name)?.content === text) cache.set(name, entry);
      return entry;
    })();
    inflight.set(id, job);
    job.finally(() => inflight.delete(id));
    return job;
  }

  /** Brings the cache in line with the file store. Cheap when nothing changed. */
  async function refresh({ force = [] } = {}) {
    const mine = ++token;
    const files = dataFiles();
    const names = new Set(files.map((f) => f.name));
    for (const n of [...cache.keys()]) if (!names.has(n)) cache.delete(n);
    const world = worldRev();
    const stale = files.filter((f) => {
      const text = host.files.get(f.name)?.content ?? "", hit = cache.get(f.name), format = M.activityFormatOf(f.name);
      const ctx = format === "journal" && INCLUDE_RE.test(text) ? world : "";
      return force.includes(f.name) || !hit || hit.pending || hit.rev !== textRev(text) || hit.ctx !== ctx || (hit.error?.kind === "engine" && host.engine.ready);
    });
    // Changed files must not show their old records: they wait (as "reading") until their new text has been read.
    for (const f of stale) cache.set(f.name, { rev: null, ctx: "", format: M.activityFormatOf(f.name), records: [], skipped: 0, error: null, pending: true });
    render();
    const quick = stale.filter((f) => M.activityFormatOf(f.name) !== "journal"), slow = stale.filter((f) => M.activityFormatOf(f.name) === "journal");
    for (const f of quick) { await loadOne(f.name, { force: true, world }); if (mine !== token) return; }
    if (quick.length) render();
    for (const f of slow) {
      await loadOne(f.name, { force: true, world });
      if (mine !== token) return;                                  // a newer refresh owns the page now; what we read stays cached
      render();
    }
    if (mine !== token) return;
    loaded = true;
    if (!userMoved && !landed) { landed = true; landOnBusyMonth(); }
    render();
  }
  const refreshSoon = debounce(() => refresh(), 150);

  /* ------------------------------------------------------------------ the filtered view of the data */
  function computeCurrent() {
    const all = [...cache.keys()].sort((a, b) => a.localeCompare(b)).flatMap((n) => cache.get(n).records);
    const common = { excludedFormats: excluded.formats, excludedFiles: excluded.files, compiled: search.compiled, query: search.query };
    // The feed is narrowed by everything, From..To included.
    const res = M.filterRecords(all, { ...common, from: filter.values.from, to: filter.values.to });
    // The calendar counts the same records WITHOUT the date range: its job is to let you choose that range, so days
    // outside the current selection must keep showing what they hold. Same records, each counted once, same filters otherwise.
    const calRes = M.filterRecords(all, { ...common, from: "", to: "" });
    cur = {
      all, filtered: res.records, issues: res.issues, invalidSearch: res.invalidSearch,
      calRecords: calRes.records, calCounts: M.countByDate(calRes.records),
      range: effectiveRange(),
      feed: M.buildFeed(res.records, { sort }),
      byKey: new Map(res.records.map((r) => [r.key, r])),
    };
  }

  /** First time only: the current month if it has records, else the month of the newest record. */
  function landOnBusyMonth() {
    computeCurrent();
    const dates = [...cur.calCounts.keys()];
    if (dates.some((d) => d.startsWith(todayLocal().slice(0, 7)))) return;
    const newest = dates.sort().pop();
    if (newest) { year = M.clampYear(+newest.slice(0, 4)); month = +newest.slice(5, 7); }
  }

  function render() {
    if (disposed) return;
    computeCurrent();
    drawMenu();
    drawNotices();
    const btn = (f) => root.querySelector(`.ax-key__toggle[data-fmt="${f}"]`);
    for (const f of M.FORMATS) btn(f)?.setAttribute("aria-pressed", String(!excluded.formats.has(f)));
    drawCalendar();
    drawFeed();
  }

  /* ------------------------------------------------------------------ menu state */
  const activeFilters = () => {
    const f = effectiveRange();
    return (excluded.formats.size ? 1 : 0) + (excluded.files.size ? 1 : 0) + (f.from ? 1 : 0) + (f.to ? 1 : 0);
  };

  function drawMenu() {
    const names = dataFiles().map((f) => f.name);
    for (const n of [...excluded.files]) if (!names.includes(n)) excluded.files.delete(n);
    const sig = names.join("\u0000");
    if (sig !== fileSig) {                                          // repaint the file choices only when the files changed
      fileSig = sig;
      $b("[data-slot=file-choices]").replaceChildren(...names.map((n) => h("label", { class: "menubar__check" },
        h("input", { type: "checkbox", name: "file", value: n }), fileIconEl(n), ` ${n}`)));
      $b("[data-slot=file-hint]").textContent = names.length ? "" : "No files yet.";
    }
    for (const box of bar.querySelectorAll("[name=file]")) box.checked = !excluded.files.has(box.value);
    for (const box of bar.querySelectorAll("[name=format]")) box.checked = !excluded.formats.has(box.value);
    const n = activeFilters();
    const badge = $b("[data-slot=filter-count]");
    badge.hidden = !n; badge.textContent = String(n);
    $b("[data-act=clear-filters]").disabled = !n && !filter.values.from && !filter.values.to;
    const err = $b("[data-slot=filter-error]");
    err.hidden = !cur.issues.length; err.textContent = cur.issues.join(" ");
    search.paintCount(`${cur.filtered.length} of ${cur.all.length} ${plural(cur.all.length, "record")} match`);
  }

  // Format and file checkboxes live in the Filters form alongside From / To (which bindFilters owns).
  filter.form.addEventListener("change", (e) => {
    const t = e.target;
    if (t.name === "format") (t.checked ? excluded.formats.delete(t.value) : excluded.formats.add(t.value));
    else if (t.name === "file") (t.checked ? excluded.files.delete(t.value) : excluded.files.add(t.value));
    else return;                                                    // from / to are handled by bindFilters
    shownDays = PAGE_DAYS;
    render();
  }, true);

  function clearFilters() {
    filter.clear(); excluded.formats.clear(); excluded.files.clear();
    anchor = null; lastRangeKey = rangeKey();
    shownDays = PAGE_DAYS; render();
  }
  function resetAll() {
    filter.clear(); search.clear(); sorter.reset(); sort = "date-desc";
    excluded.formats.clear(); excluded.files.clear(); anchor = null; lastRangeKey = rangeKey(); shownDays = PAGE_DAYS;
    render();
  }
  bar.addEventListener("click", (e) => { if (e.target.closest("[data-act=clear-filters]:not(:disabled)")) clearFilters(); });

  /**
   * THE one place the calendar changes the filter: it writes From and To into the Filters form's own values, repaints
   * the two inputs, and renders. Nothing else holds "the selected dates".
   */
  function setRange(from, to, { keepAnchor = false, anchorIso = null } = {}) {
    filter.values.from = from; filter.values.to = to; filter.sync();
    lastRangeKey = rangeKey();
    if (!keepAnchor) anchor = anchorIso;
    shownDays = PAGE_DAYS;
    render();
  }
  const clearRange = () => setRange("", "");

  /** After the user typed new dates in the menu: show a month that holds some of them. */
  function revealRangeMonth(r) {
    if (!r.from && !r.to) return;
    const { first, last } = M.monthBounds(year, month);
    if ((!r.from || last >= r.from) && (!r.to || first <= r.to)) return;      // the month on screen already holds part of it
    const iso = r.from || r.to;
    year = M.clampYear(+iso.slice(0, 4)); month = +iso.slice(5, 7); focusIso = null; userMoved = true;
  }

  /* ------------------------------------------------------------------ notices: files that couldn't be read */
  function banner(tone, content, actions) {
    const parts = Array.isArray(content) ? content : [content];
    return h("div", { class: `banner banner--${tone}`, role: tone === "error" ? "alert" : "status" }, h("span", {}, ...parts),
      h("span", { class: "banner__actions" }, ...actions.map(([label, fn]) => h("button", { class: "btn btn--small", type: "button", onclick: fn }, label))));
  }

  function drawNotices() {
    const box = $s("notices"), items = [];
    const failed = [...cache].filter(([, e]) => e.error).sort((a, b) => a[0].localeCompare(b[0]));
    const engineDown = failed.filter(([, e]) => e.error.kind === "engine");
    if (engineDown.length) {
      const names = engineDown.map(([n]) => n);
      const linked = names.flatMap((n, i) => (i ? [", ", fileLinkEl(n, host)] : [fileLinkEl(n, host)]));
      items.push(banner("warn", [
        `The accounting engine isn't available, so ${word(names.length, "journal file", "journal files")} can't be read yet (`,
        ...linked,
        "). Your timeclock and timedot records are shown.",
      ], [
        ["Retry", () => { host.engine.retry().catch(() => { }); refresh({ force: names }); }],
      ]));
    }
    for (const [name, e] of failed.filter(([, x]) => x.error.kind !== "engine")) {
      items.push(banner("warn", [
        "“", fileLinkEl(name, host), `” couldn't be read, so its records are missing here: ${e.error.message.split("\n")[0]}`,
      ], [
        ["Open file", () => host.open(fileUri(name))],
        ["Retry", () => refresh({ force: [name] })],
      ]));
    }
    const pendingJournals = [...cache.values()].filter((e) => e.pending && e.format === "journal").length;
    if (pendingJournals && !engineDown.length) {
      items.push(h("p", { class: "ax-meta", role: "status" }, host.engine.ready ? `Reading ${word(pendingJournals, "journal", "journals")}…` : `Loading the accounting engine… ${host.engine.progress ?? ""}`.trim()));
    }
    const skipped = [...cache.values()].reduce((n, e) => n + (e.skipped || 0), 0);
    if (skipped) items.push(h("p", { class: "ax-meta" }, `${word(skipped, "transaction", "transactions")} from included files ${skipped === 1 ? "is" : "are"} listed under ${skipped === 1 ? "its" : "their"} own file.`));
    if (cur.issues.length) {
      items.push(banner("warn", cur.issues.join(" "), [["Clear dates", clearRange]]));
    }
    if (nav) items.push(banner("error", nav.message, [...(nav.file && host.files.exists(nav.file) ? [["Open file", () => host.open(fileUri(nav.file))]] : []), ["Dismiss", () => { nav = null; drawNotices(); }]]));
    box.replaceChildren(...items);
  }

  /* ------------------------------------------------------------------ calendar */
  const weekStart = () => (host.settings.get("weekStart") === "sunday" ? "sunday" : "monday");
  const startsOn = () => (weekStart() === "sunday" ? 0 : 1);
  const gridEl = $s("grid");
  const cellEls = new Map();            // iso -> { btn, row, col }, for the month on screen
  let gridRows = 0;
  let gridIsos = [];                    // flat [row * 7 + col] -> iso | null (for orthogonal neighbor checks)
  let gridCells = [];                   // flat [row * 7 + col] -> .ax-cell element (for exact SVG boundary coordinates)
  let lastStatus = "";

  const SVG_NS = "http://www.w3.org/2000/svg";
  const selSvg = document.createElementNS(SVG_NS, "svg");
  selSvg.setAttribute("class", "ax-cal__sel");
  selSvg.setAttribute("aria-hidden", "true");
  const selPath = document.createElementNS(SVG_NS, "path");
  selPath.setAttribute("class", "ax-cal__sel-path");
  selSvg.append(selPath);

  // Clockwise grid directions: 0 = East, 1 = South, 2 = West, 3 = North.
  // Selected interior lies to the RIGHT of every directed boundary edge.
  const EDGE_DR = [0, 1, 0, -1];
  const EDGE_DC = [1, 0, -1, 0];
  const INWARD_NX = [0, -1, 0, 1];
  const INWARD_NY = [1, 0, -1, 0];

  const fmtLabel = (r, n) => word(n, `${M.FORMAT_LABEL[r].toLowerCase()} record`, `${M.FORMAT_LABEL[r].toLowerCase()} records`);

  function drawCalendar() {
    const g = M.monthGrid(year, month, weekStart());
    $s("cal-title").textContent = g.title;
    if (g.title !== lastStatus) { lastStatus = g.title; $s("cal-status").textContent = g.title; }
    const totals = g.days.map((d) => cur.calCounts.get(d.iso)?.total ?? 0);
    const ref = M.activityReference(totals);
    const today = todayLocal();
    const prefix = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-`;
    const tabStop = [focusIso, anchor, cur.range.from, cur.range.to, today].find((iso) => iso && iso.startsWith(prefix)) ?? g.days[0].iso;

    const blank = () => h("div", { class: "ax-cell ax-blank", role: "gridcell", "aria-hidden": "true" });
    const head = h("div", { class: "ax-cal__row", role: "row" }, ...g.weekdays.map((d) =>
      h("div", { class: "ax-dow", role: "columnheader", "aria-label": d.long },
        h("span", { class: "ax-dow__long", "aria-hidden": "true" }, d.short), h("span", { class: "ax-dow__short", "aria-hidden": "true" }, d.letter))));
    const cells = [...Array(g.leading)].map(blank);
    gridIsos = [...Array(g.leading)].fill(null);
    cellEls.clear();
    g.days.forEach((d, i) => {
      const idx = g.leading + i;
      const row = Math.floor(idx / 7);
      const col = idx % 7;
      const c = cur.calCounts.get(d.iso), n = totals[i], isToday = d.iso === today;
      const level = M.activityLevel(n, ref), fill = M.activityFill(n, ref);
      const parts = c ? M.FORMATS.filter((f) => c[f] > 0).map((f) => fmtLabel(f, c[f])) : [];
      const label = `${formatDateLong(d.iso)}, ${parts.length ? parts.join(", ") : "no records"}${isToday ? ", today" : ""}`;
      const fmts = c ? M.FORMATS.filter((f) => c[f] > 0).map((f) =>
        h("span", { class: `ax-fmt ax-fmt--${f}`, title: fmtLabel(f, c[f]) },
          fileIconEl(`x.${f}`, { className: "ax-fmt__icon" }),
          String(c[f]))) : [];
      const btn = h("button", {
        class: `ax-day${n ? ` has-records lv-${level}` : ""}${isToday ? " is-today" : ""}`, type: "button", style: n ? `--fill:${fill}` : "",
        tabindex: d.iso === tabStop ? "0" : "-1", "aria-label": label, dataset: { date: d.iso },
      },
        n ? h("span", { class: "ax-day__fill", "aria-hidden": "true" }) : null,
        h("span", { class: "ax-day__num", "aria-hidden": "true" }, h("span", {}, String(d.day))),
        fmts.length ? h("span", { class: "ax-day__fmts", "aria-hidden": "true" }, ...fmts) : null);
      cellEls.set(d.iso, { btn, row, col });
      gridIsos.push(d.iso);
      cells.push(h("div", { class: "ax-cell", role: "gridcell", "aria-selected": "false" }, btn));
    });
    while (cells.length % 7) { cells.push(blank()); gridIsos.push(null); }   // keep the last week a full row
    gridRows = cells.length / 7;
    gridCells = cells;
    const rows = [selSvg, head];
    for (let i = 0; i < cells.length; i += 7) rows.push(h("div", { class: "ax-cal__row", role: "row" }, ...cells.slice(i, i + 7)));
    gridEl.style.setProperty("--weeks", String(gridRows));
    gridEl.replaceChildren(...rows);
    paintSelection();
    drawPresets();
    if (!$s("picker").hidden) paintPicker();
  }

  /** Computes the From..To range for one of the quick preset pills, respecting weekStart. */
  function presetBounds(id) {
    const today = todayLocal();
    if (id === "this-week") {
      const start = M.moveDay(today, -((weekdayOf(today) - startsOn() + 7) % 7));
      return { from: start, to: M.moveDay(start, 6) };
    }
    if (id === "this-month") {
      const { first, last } = M.monthBounds(+today.slice(0, 4), +today.slice(5, 7));
      return { from: first, to: last };
    }
    if (id === "last-30") return { from: M.moveDay(today, -29), to: today };
    return null;
  }

  function drawPresets() {
    const r = cur.range;
    for (const b of root.querySelectorAll("[data-preset]")) {
      const p = presetBounds(b.dataset.preset);
      const active = !!p && r.from === p.from && r.to === p.to;
      b.setAttribute("aria-pressed", String(active));
    }
  }

  /** Traces every orthogonally-connected selected region into a closed, rounded SVG polygon path. */
  function paintSelectionSvg() {
    const gw = gridEl.clientWidth;
    const gh = gridEl.clientHeight;
    if (!gw || !gh || !gridRows || gridCells.length < gridRows * 7) {
      selPath.removeAttribute("d");
      return;
    }
    const pv = gesture?.active ? M.rangeBetween(gesture.startIso, gesture.curIso) : null;
    const activeRange = pv ?? cur.range;
    const isSel = (rIdx, cIdx) => {
      if (rIdx < 0 || rIdx >= gridRows || cIdx < 0 || cIdx >= 7) return false;
      const nIso = gridIsos[rIdx * 7 + cIdx];
      return !!nIso && M.inRange(nIso, activeRange);
    };

    const edgeCount = (gridRows + 1) * 8 * 4;
    const edges = new Uint8Array(edgeCount);
    const eKey = (r, c, dir) => (r * 8 + c) * 4 + dir;
    let totalEdges = 0;

    for (let r = 0; r < gridRows; r++) {
      for (let c = 0; c < 7; c++) {
        if (!isSel(r, c)) continue;
        if (!isSel(r - 1, c)) { edges[eKey(r, c, 0)] = 1; totalEdges++; }
        if (!isSel(r, c + 1)) { edges[eKey(r, c + 1, 1)] = 1; totalEdges++; }
        if (!isSel(r + 1, c)) { edges[eKey(r + 1, c + 1, 2)] = 1; totalEdges++; }
        if (!isSel(r, c - 1)) { edges[eKey(r + 1, c, 3)] = 1; totalEdges++; }
      }
    }

    if (!totalEdges) {
      selPath.removeAttribute("d");
      return;
    }

    const colX = new Float64Array(8);
    for (let c = 0; c < 7; c++) colX[c] = gridCells[c].offsetLeft;
    colX[7] = gridCells[6].offsetLeft + gridCells[6].offsetWidth;

    const rowY = new Float64Array(gridRows + 1);
    for (let r = 0; r < gridRows; r++) rowY[r] = gridCells[r * 7].offsetTop;
    rowY[gridRows] = gridCells[(gridRows - 1) * 7].offsetTop + gridCells[(gridRows - 1) * 7].offsetHeight;

    selSvg.setAttribute("viewBox", `0 0 ${gw} ${gh}`);

    const compact = gw < 440;
    const pad = compact ? 1.5 : 2.25;
    const rConvex = compact ? 4 : 5.5;
    const rConcave = compact ? 3 : 4.5;
    const fmt = (v) => Number(v.toFixed(2));

    const dParts = [];

    for (let startKey = 0; startKey < edgeCount; startKey++) {
      if (!edges[startKey]) continue;
      edges[startKey] = 0;
      const startDir = startKey & 3;
      const startV = startKey >> 2;
      const startR = startV >> 3;
      const startC = startV & 7;

      let vr = startR + EDGE_DR[startDir];
      let vc = startC + EDGE_DC[startDir];
      let dir = startDir;
      const corners = [];

      for (let guard = 0; guard <= totalEdges + 4; guard++) {
        // Prefer right turn (convex, cleanly separates diagonal saddle touches), then straight, then left turn (concave step).
        const cands = [(dir + 1) & 3, dir, (dir + 3) & 3];
        let closed = false;
        let nextDir = -1;
        for (const cand of cands) {
          if (vr === startR && vc === startC && cand === startDir) {
            if (dir !== startDir) corners.push({ r: vr, c: vc, inDir: dir, outDir: startDir });
            closed = true;
            break;
          }
          const k = eKey(vr, vc, cand);
          if (edges[k]) {
            edges[k] = 0;
            nextDir = cand;
            break;
          }
        }
        if (closed || nextDir === -1) break;
        if (nextDir !== dir) corners.push({ r: vr, c: vc, inDir: dir, outDir: nextDir });
        dir = nextDir;
        vr += EDGE_DR[dir];
        vc += EDGE_DC[dir];
      }

      const m = corners.length;
      if (m < 4) continue;

      const pts = corners.map(({ r, c, inDir, outDir }) => ({
        x: colX[c] + pad * (INWARD_NX[inDir] + INWARD_NX[outDir]),
        y: rowY[r] + pad * (INWARD_NY[inDir] + INWARD_NY[outDir]),
        convex: ((inDir + 1) & 3) === outDir,
      }));

      const arcs = new Array(m);
      for (let i = 0; i < m; i++) {
        const prev = pts[(i + m - 1) % m];
        const curr = pts[i];
        const next = pts[(i + 1) % m];
        const inDx = curr.x - prev.x, inDy = curr.y - prev.y;
        const outDx = next.x - curr.x, outDy = next.y - curr.y;
        const inLen = Math.hypot(inDx, inDy);
        const outLen = Math.hypot(outDx, outDy);
        const targetR = curr.convex ? rConvex : rConcave;
        const rad = Math.max(0, Math.min(targetR, inLen / 2, outLen / 2));
        const uxIn = inLen ? inDx / inLen : 0, uyIn = inLen ? inDy / inLen : 0;
        const uxOut = outLen ? outDx / outLen : 0, uyOut = outLen ? outDy / outLen : 0;
        arcs[i] = {
          ax: curr.x - uxIn * rad,
          ay: curr.y - uyIn * rad,
          bx: curr.x + uxOut * rad,
          by: curr.y + uyOut * rad,
          rad,
          sweep: curr.convex ? 1 : 0,
        };
      }

      const last = arcs[m - 1];
      const cmds = [`M${fmt(last.bx)} ${fmt(last.by)}`];
      for (let i = 0; i < m; i++) {
        const a = arcs[i];
        cmds.push(`L${fmt(a.ax)} ${fmt(a.ay)}`);
        if (a.rad > 0.05) cmds.push(`A${fmt(a.rad)} ${fmt(a.rad)} 0 0 ${a.sweep} ${fmt(a.bx)} ${fmt(a.by)}`);
      }
      cmds.push("Z");
      dParts.push(cmds.join(""));
    }

    if (dParts.length) selPath.setAttribute("d", dParts.join(" "));
    else selPath.removeAttribute("d");
  }

  /** Marks the selected days (and the one being dragged) and paints the unified closed SVG polygon block. */
  function paintSelection() {
    const r = cur.range;
    const pv = gesture?.active ? M.rangeBetween(gesture.startIso, gesture.curIso) : null;
    const activeRange = pv ?? r;
    gridEl.classList.toggle("is-previewing", !!pv);
    gridEl.classList.toggle("is-dragging", !!pv);

    const isSelectedAt = (rIdx, cIdx) => {
      if (rIdx < 0 || rIdx >= gridRows || cIdx < 0 || cIdx >= 7) return false;
      const nIso = gridIsos[rIdx * 7 + cIdx];
      return !!nIso && M.inRange(nIso, activeRange);
    };
    const setFlag = (el, attr, on) => { if (on) el.setAttribute(attr, ""); else el.removeAttribute(attr); };

    for (const [iso, { btn, row, col }] of cellEls) {
      const inR = M.inRange(iso, r);
      const inP = !!pv && M.inRange(iso, pv);
      const active = pv ? inP : inR;
      btn.classList.toggle("in-range", inR);
      btn.classList.toggle("is-range-start", inR && !!r.from && iso === r.from);
      btn.classList.toggle("is-range-end", inR && !!r.to && iso === r.to);
      btn.classList.toggle("in-preview", inP);
      btn.parentElement.setAttribute("aria-selected", String(inR));

      if (active) {
        btn.setAttribute("data-sel", "1");
        setFlag(btn, "data-edge-top", !isSelectedAt(row - 1, col));
        setFlag(btn, "data-edge-bottom", !isSelectedAt(row + 1, col));
        setFlag(btn, "data-edge-left", !isSelectedAt(row, col - 1));
        setFlag(btn, "data-edge-right", !isSelectedAt(row, col + 1));
      } else {
        btn.removeAttribute("data-sel");
        btn.removeAttribute("data-edge-top");
        btn.removeAttribute("data-edge-bottom");
        btn.removeAttribute("data-edge-left");
        btn.removeAttribute("data-edge-right");
      }
    }

    paintSelectionSvg();
  }

  // preventScroll: the focused day is the one just pressed, so it is already on screen. Letting focus() scroll would fight the
  // deliberate feed scroll (stacked layout) and bounce the page back to the calendar.
  const focusDay = (iso) => gridEl.querySelector(`[data-date="${iso}"]`)?.focus({ preventScroll: true });
  function showMonthOf(iso) { year = M.clampYear(+iso.slice(0, 4)); month = +iso.slice(5, 7); }
  function goTo(iso) {
    showMonthOf(iso); focusIso = iso; userMoved = true;
    drawCalendar();
    focusDay(iso);
  }
  function stepMonth(delta, { animate = false } = {}) {
    const n = M.shiftMonth(year, month, delta);
    if (n.year < M.MIN_YEAR || n.year > M.MAX_YEAR) return false;
    year = n.year; month = n.month; userMoved = true; focusIso = null;
    gridEl.classList.remove("is-enter-next", "is-enter-prev");
    drawCalendar();
    if (animate) {
      void gridEl.offsetWidth;
      gridEl.classList.add(delta > 0 ? "is-enter-next" : "is-enter-prev");
    }
    return true;
  }

  /* ------------------------------------------------------------------ selecting days */
  const isStacked = () => getComputedStyle(root.querySelector(".ax__layout")).gridTemplateColumns.trim().split(/\s+/).length === 1;
  // Stacked layout: bring the records into view, but only when the selection left some to show (cur is already the result of
  // the new range under the current filters and search). With nothing to show the page stays where the user is.
  const showFeed = () => {
    if (!cur.filtered.length) return;
    if (!isStacked()) {
      const feedPane = root.querySelector(".ax-feed");
      if (feedPane) feedPane.scrollTop = 0;
      return;
    }
    const behavior = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
    $s("meta").scrollIntoView?.({ block: "start", behavior });
  };

  /**
   * What one click, tap or Enter on a day does. Every outcome is ONE contiguous From..To, because that is all the filter can hold:
   *   plain          that day only (the same day again clears it)
   *   Shift          from the anchor (where the last selection began) to this day, inclusive, in either direction
   *   Ctrl / Cmd     the current range, grown just enough to take in this day
   */
  function selectDay(iso, { shift = false, ctrl = false, scroll = true } = {}) {
    focusIso = iso; userMoved = true;
    const r = effectiveRange();
    if (shift) {
      const from = anchor ?? (r.from || r.to || iso);
      const next = M.rangeBetween(from, iso);
      setRange(next.from, next.to, { anchorIso: from });
    } else if (ctrl) {
      const next = M.growRange(r, iso);
      setRange(next.from, next.to, { anchorIso: anchor ?? (r.from || iso) });
    } else if (r.from === iso && r.to === iso) {
      setRange("", "");                                              // a second click on a lone selected day returns to the full feed
    } else {
      setRange(iso, iso, { anchorIso: iso });
      if (scroll) showFeed();
    }
    focusDay(iso);
  }

  /* ---- pointer gestures: scoped to the grid, one gesture at a time, always reset ----
   * A press records where it started and captures the pointer on the GRID (not the document), so moves and the release
   * arrive here even outside the calendar or the window. Nothing is selected until the press is known to be a drag:
   *   mouse / pen   dragging across days selects a date range
   *   touch         resting briefly on a day starts a range drag; swiping horizontally changes months (left = next,
   *                 right = previous, standard calendar feel); swiping vertically scrolls the page cleanly
   * A press that never becomes a drag or swipe is a tap and selects one day (or applies Shift / Ctrl / Cmd). Every
   * other ending (cancel, lost capture, Escape, blur, teardown) discards the gesture cleanly. */
  const dayOf = (el) => (el?.closest?.("[data-date]") && gridEl.contains(el) ? el.closest("[data-date]").dataset.date : null);
  const dayAtPoint = (x, y) => dayOf(document.elementFromPoint(x, y));

  function clearMonthSwipeVisual() {
    gridEl.classList.remove("is-month-swiping");
    gridEl.style.removeProperty("--cal-swipe");
  }

  function endGesture() {
    const g = gesture;
    if (!g) return;
    gesture = null;                                                  // first: the release below fires lostpointercapture
    clearTimeout(g.timer);
    clearMonthSwipeVisual();
    window.removeEventListener("keydown", onGestureKey, true);
    try { if (gridEl.hasPointerCapture?.(g.id)) gridEl.releasePointerCapture(g.id); } catch { /* already released */ }
    paintSelection();
  }
  function activateGesture() {
    const g = gesture;
    if (!g || g.active || g.dead || g.swiping || !g.startIso) return;
    g.active = true;
    window.addEventListener("keydown", onGestureKey, true);
    navigator.vibrate?.(8);
    paintSelection();
  }
  function onGestureKey(e) { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); endGesture(); } }

  gridEl.addEventListener("animationend", () => {
    gridEl.classList.remove("is-enter-next", "is-enter-prev");
  });

  gridEl.addEventListener("pointerdown", (e) => {
    if (gesture) endGesture();                                       // stray state from an interrupted press: start clean
    gridEl.classList.remove("is-enter-next", "is-enter-prev");       // settle any in-flight month entrance slide so pointer coords never drift
    if (e.pointerType === "mouse" ? e.button !== 0 : !e.isPrimary) return;
    const iso = dayOf(e.target);
    // Mouse/pen only starts on day cells; touch can also start on blank cells or weekday header to swipe months.
    if (!iso && e.pointerType !== "touch") return;
    try { gridEl.setPointerCapture(e.pointerId); } catch { /* the pointer is already gone */ }
    gesture = {
      id: e.pointerId, type: e.pointerType, startIso: iso, curIso: iso,
      x: e.clientX, y: e.clientY, t0: performance.now(),
      active: false, dead: false, swiping: false, dx: 0, timer: 0,
    };
    if (e.pointerType === "touch" && iso) gesture.timer = setTimeout(activateGesture, TOUCH_HOLD_MS);
  });

  gridEl.addEventListener("pointermove", (e) => {
    const g = gesture;
    if (!g || e.pointerId !== g.id || g.dead) return;
    if (g.swiping) {
      const dx = e.clientX - g.x;
      const n = M.shiftMonth(year, month, dx < 0 ? 1 : -1);
      const bounded = n.year >= M.MIN_YEAR && n.year <= M.MAX_YEAR;
      g.dx = dx;
      gridEl.style.setProperty("--cal-swipe", `${Math.round(dx * (bounded ? 0.85 : 0.25))}px`);
      e.preventDefault();
      return;
    }
    if (!g.active) {
      if (g.type === "touch") {                                      // touch moved before hold finished: horizontal = change month, vertical = scroll page
        const dx = e.clientX - g.x;
        const dy = e.clientY - g.y;
        if (Math.hypot(dx, dy) > TOUCH_SLOP_PX) {
          clearTimeout(g.timer);
          if (g.type === "touch" && Math.abs(dx) > Math.abs(dy) * 1.25) {
            closePicker();
            g.swiping = true;
            g.dx = dx;
            gridEl.classList.remove("is-enter-next", "is-enter-prev");
            gridEl.classList.add("is-month-swiping");
            const n = M.shiftMonth(year, month, dx < 0 ? 1 : -1);
            const bounded = n.year >= M.MIN_YEAR && n.year <= M.MAX_YEAR;
            gridEl.style.setProperty("--cal-swipe", `${Math.round(dx * (bounded ? 0.85 : 0.25))}px`);
            e.preventDefault();
          } else {
            g.dead = true;
            try { if (gridEl.hasPointerCapture?.(g.id)) gridEl.releasePointerCapture(g.id); } catch { /* ignore */ }
          }
        }
        return;
      }
      const over = dayAtPoint(e.clientX, e.clientY);
      if (!over || over === g.startIso) return;
      activateGesture();
    }
    const over = dayAtPoint(e.clientX, e.clientY);
    if (over && over !== g.curIso) { g.curIso = over; paintSelection(); }
    e.preventDefault();
  });

  let suppressClick = false;
  let suppressTimer = 0;
  const armSuppressClick = () => {
    suppressClick = true;
    clearTimeout(suppressTimer);
    suppressTimer = setTimeout(() => { suppressClick = false; }, 0);
  };
  root.addEventListener("pointerdown", () => { suppressClick = false; clearTimeout(suppressTimer); }, true);
  root.addEventListener("click", (e) => {
    if (!suppressClick || e.detail === 0) return;
    suppressClick = false;
    clearTimeout(suppressTimer);
    e.preventDefault();
    e.stopPropagation();
  }, true);

  gridEl.addEventListener("pointerup", (e) => {
    const g = gesture;
    if (!g || e.pointerId !== g.id) return;
    const { startIso, active, dead, swiping, x, t0 } = g;
    const dx = e.clientX - x;
    const elapsed = Math.max(1, performance.now() - t0);
    const width = gridEl.getBoundingClientRect().width || 320;
    const endIso = dayAtPoint(e.clientX, e.clientY) ?? g.curIso;
    const mods = { shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey };
    const preview = g.curIso;
    endGesture();
    if (dead) return;
    if (swiping) {
      armSuppressClick();
      const dist = Math.abs(dx);
      const velocity = dist / elapsed;
      const commit = dist >= Math.min(72, width * 0.22) || (dist >= 32 && velocity >= 0.35);
      if (commit) stepMonth(dx < 0 ? 1 : -1, { animate: true });
      return;
    }
    if (active) {                                                    // a drag: both ends inclusive, everything between
      armSuppressClick();
      const next = M.rangeBetween(startIso, preview);
      focusIso = preview; userMoved = true;
      setRange(next.from, next.to, { anchorIso: startIso });
      focusDay(preview);
      showFeed();
      return;
    }
    if (startIso && endIso === startIso) { armSuppressClick(); selectDay(startIso, mods); }   // a tap (suppress follow-up click in case showFeed scrolled a record under the pointer)
  });

  // Every other way a gesture can end discards it: the browser took the pointer (scroll, system gesture), capture was
  // lost (the grid was detached, the pointer was taken over), the window lost focus, or the page was hidden.
  const abort = (e) => { if (gesture && (e.pointerId == null || e.pointerId === gesture.id)) endGesture(); };
  gridEl.addEventListener("pointercancel", abort);
  gridEl.addEventListener("lostpointercapture", abort);
  window.addEventListener("blur", abort);
  const onVisibility = () => { if (document.hidden) abort({}); };
  document.addEventListener("visibilitychange", onVisibility);
  gridEl.addEventListener("contextmenu", (e) => { if (gesture && gesture.type === "touch") e.preventDefault(); });   // the long-press menu must not open mid-drag
  gridEl.addEventListener("dragstart", (e) => e.preventDefault());
  // Prevent page scrolling once a touch range-drag or horizontal month-swipe has locked in.
  gridEl.addEventListener("touchmove", (e) => { if (gesture && gesture.type === "touch" && (gesture.active || gesture.swiping)) e.preventDefault(); }, { passive: false });

  /* ---- mouse wheel & trackpad scroll month navigation ----
   * Scrolling over the calendar matrix switches months with the same directional slide as mobile touch swiping
   * (down / right = next month, up / left = previous month) while keeping any active date selection completely intact:
   *   - Never intercepts browser/pinch zoom (Ctrl / Meta), an open month picker, or an active pointer press / range drag.
   *   - In stacked single-column layout, an ongoing page scroll is never scroll-trapped if the calendar slides under cursor.
   *   - Coalesces decaying trackpad inertia so one swipe steps one month, while discrete wheel notches step cleanly. */
  const WHEEL_STEP_PX = 36;
  const WHEEL_IDLE_MS = 140;
  const WHEEL_MIN_NOTCH_MS = 85;
  const WHEEL_LOCK_MS = 260;
  let wheelAccum = 0;
  let wheelAxis = "";
  let wheelLastAt = 0;
  let wheelStepAt = 0;
  let wheelLockDir = 0;
  let wheelPrevAbs = 0;
  let lastPageScrollAt = -1e9;

  const onOuterScroll = (e) => {
    const feedEl = root.querySelector(".ax-feed");
    if (e.target !== feedEl && !feedEl?.contains?.(e.target)) lastPageScrollAt = performance.now();
  };
  document.addEventListener("scroll", onOuterScroll, { capture: true, passive: true });

  gridEl.addEventListener("wheel", (e) => {
    if (e.ctrlKey || e.metaKey) return;
    if (!pickerEl.hidden) return;
    if (gesture || e.buttons !== 0) {
      if (gesture?.active) e.preventDefault();
      return;
    }
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 120 : 1;
    let dx = e.deltaX * unit;
    let dy = e.deltaY * unit;
    if (e.shiftKey && !dx && dy) { dx = dy; dy = 0; }
    const horizontal = Math.abs(dx) > Math.abs(dy);
    const delta = horizontal ? dx : dy;
    if (!delta) return;

    const now = performance.now();
    if (!horizontal && isStacked() && now - lastPageScrollAt < 220) return;
    e.preventDefault();

    const axis = horizontal ? "x" : "y";
    const dir = delta > 0 ? 1 : -1;
    const abs = Math.abs(delta);
    const gap = now - wheelLastAt;
    wheelLastAt = now;

    if (gap > WHEEL_IDLE_MS || axis !== wheelAxis || (wheelAccum && Math.sign(wheelAccum) !== dir)) {
      wheelAccum = 0;
      wheelLockDir = 0;
      wheelPrevAbs = 0;
    }
    wheelAxis = axis;

    if (wheelLockDir === dir) {
      const sinceStep = now - wheelStepAt;
      const discreteNotch = e.deltaMode !== 0 || (abs >= 80 && Number.isInteger(e.deltaX) && Number.isInteger(e.deltaY));
      const freshPush = sinceStep >= WHEEL_LOCK_MS && abs > Math.max(24, wheelPrevAbs * 1.55);
      wheelPrevAbs = abs;
      if (discreteNotch ? sinceStep < WHEEL_MIN_NOTCH_MS : !freshPush) return;
      wheelLockDir = 0;
      wheelAccum = 0;
    }
    wheelPrevAbs = abs;
    wheelAccum += delta;
    if (Math.abs(wheelAccum) < WHEEL_STEP_PX) return;

    wheelAccum = 0;
    wheelLockDir = dir;
    wheelStepAt = now;
    stepMonth(dir, { animate: true });
  }, { passive: false });

  gridEl.addEventListener("click", (e) => {
    if (e.detail !== 0) return;                                      // from a pointer: already handled on pointerup
    const iso = dayOf(e.target);
    if (iso) selectDay(iso, { shift: e.shiftKey, ctrl: e.ctrlKey || e.metaKey, scroll: false });   // keyboard: focus stays on the day, so the page must not move away from it
  });

  gridEl.addEventListener("keydown", (e) => {
    const iso = e.target.closest?.("[data-date]")?.dataset.date;
    if (!iso || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "t" || e.key === "T") {
      e.preventDefault();
      goTo(todayLocal());
      return;
    }
    const [y, m, d] = iso.split("-").map(Number);
    const monthShift = (delta) => { const n = M.shiftMonth(y, m, delta); return isoFromParts(n.year, n.month, Math.min(d, daysInMonth(n.year, n.month))); };
    const weekStartOf = () => M.moveDay(iso, -((weekdayOf(iso) - startsOn() + 7) % 7));
    const target = {
      ArrowLeft: () => M.moveDay(iso, -1), ArrowRight: () => M.moveDay(iso, 1), ArrowUp: () => M.moveDay(iso, -7), ArrowDown: () => M.moveDay(iso, 7),
      Home: weekStartOf, End: () => M.moveDay(weekStartOf(), 6),
      PageUp: () => monthShift(e.shiftKey ? -12 : -1), PageDown: () => monthShift(e.shiftKey ? 12 : 1),
    }[e.key];
    if (!target) return;
    e.preventDefault();
    const to = target();
    const ty = Number(to.slice(0, 4));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(to) || ty < M.MIN_YEAR || ty > M.MAX_YEAR) return;
    const extend = e.shiftKey && !e.key.startsWith("Page");          // Shift+Arrow / Home / End extends; Shift+PageUp/Down means a year
    if (!extend) { goTo(to); return; }
    const r = effectiveRange();
    const from = anchor || r.from || r.to || iso;
    const next = M.rangeBetween(from, to);
    showMonthOf(to); focusIso = to; userMoved = true;
    setRange(next.from, next.to, { anchorIso: from });
    focusDay(to);
  });

  /* ------------------------------------------------------------------ month / year picker */
  const pickerEl = $s("picker"), titleBtn = root.querySelector('[data-act="picker"]');
  const yearInput = $s("year-input"), monthsEl = $s("months");
  let pickerYear = year;
  monthsEl.replaceChildren(...MONTH_SHORT.map((label, i) => h("button", { class: "ax-picker__month", type: "button", dataset: { month: String(i + 1) } }, label)));

  function paintPicker() {
    yearInput.value = String(pickerYear);
    const withRecords = M.monthsWithRecords(cur.calCounts, pickerYear);
    const today = todayLocal();
    for (const b of monthsEl.children) {
      const m = +b.dataset.month;
      b.setAttribute("aria-pressed", String(pickerYear === year && m === month));
      if (pickerYear === +today.slice(0, 4) && m === +today.slice(5, 7)) b.setAttribute("aria-current", "date"); else b.removeAttribute("aria-current");
      b.classList.toggle("has-records", withRecords.has(m));
      b.setAttribute("aria-label", `${MONTH_LONG[m - 1]} ${pickerYear}${withRecords.has(m) ? ", has records" : ""}`);
      b.tabIndex = (pickerYear === year ? m === month : m === 1) ? 0 : -1;
    }
  }
  const monthBtn = (m) => monthsEl.querySelector(`[data-month="${m}"]`);
  function openPicker() {
    pickerYear = year; paintPicker();
    pickerEl.hidden = false; titleBtn.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", onOutsidePicker, true);
    (monthsEl.querySelector('[tabindex="0"]') ?? monthBtn(month))?.focus();
  }
  function closePicker({ restoreFocus = false } = {}) {
    if (pickerEl.hidden) return;
    pickerEl.hidden = true; titleBtn.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", onOutsidePicker, true);
    if (restoreFocus) titleBtn.focus();
  }
  function onOutsidePicker(e) { if (!pickerEl.contains(e.target) && !titleBtn.contains(e.target)) closePicker(); }
  function chooseMonth(m) {
    year = M.clampYear(pickerYear); month = m; focusIso = null; userMoved = true;
    closePicker({ restoreFocus: true });
    drawCalendar();
  }
  const stepYear = (n) => { pickerYear = M.clampYear(pickerYear + n); paintPicker(); };

  titleBtn.addEventListener("click", () => (pickerEl.hidden ? openPicker() : closePicker({ restoreFocus: true })));
  yearInput.addEventListener("input", () => {                        // typing a year only changes which year's months are shown; nothing navigates until a month is chosen
    const v = Number(yearInput.value);
    if (Number.isInteger(v) && v >= M.MIN_YEAR && v <= M.MAX_YEAR) { pickerYear = v; paintPicker(); yearInput.value = String(v); }
  });
  yearInput.addEventListener("change", () => { pickerYear = M.clampYear(yearInput.value || pickerYear); paintPicker(); });
  yearInput.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); pickerYear = M.clampYear(yearInput.value || pickerYear); paintPicker(); (monthsEl.querySelector('[tabindex="0"]'))?.focus(); } });
  monthsEl.addEventListener("click", (e) => { const b = e.target.closest("[data-month]"); if (b) chooseMonth(+b.dataset.month); });
  pickerEl.addEventListener("keydown", (e) => {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closePicker({ restoreFocus: true }); return; }
    const b = e.target.closest?.("[data-month]");
    if (!b) return;
    const m = +b.dataset.month;
    const move = { ArrowLeft: m - 1, ArrowRight: m + 1, ArrowUp: m - 4, ArrowDown: m + 4, Home: 1, End: 12 }[e.key];
    if (move != null) {
      e.preventDefault();
      const next = Math.min(12, Math.max(1, move));
      for (const x of monthsEl.children) x.tabIndex = -1;
      const nb = monthBtn(next); nb.tabIndex = 0; nb.focus();
    } else if (e.key === "PageUp" || e.key === "PageDown") {
      e.preventDefault();
      stepYear((e.key === "PageUp" ? -1 : 1) * (e.shiftKey ? 10 : 1));
      for (const x of monthsEl.children) x.tabIndex = -1;
      const nb = monthBtn(m);
      if (nb) { nb.tabIndex = 0; nb.focus(); }
    }
  });
  pickerEl.addEventListener("focusout", (e) => { if (e.relatedTarget && !pickerEl.contains(e.relatedTarget) && !titleBtn.contains(e.relatedTarget)) closePicker(); });

  root.addEventListener("click", (e) => {
    const fmtBtn = e.target.closest("[data-fmt]");
    if (fmtBtn) {
      const f = fmtBtn.dataset.fmt;
      if (excluded.formats.has(f)) excluded.formats.delete(f); else excluded.formats.add(f);
      shownDays = PAGE_DAYS;
      render();
      return;
    }
    const presetBtn = e.target.closest("[data-preset]");
    if (presetBtn) {
      const p = presetBounds(presetBtn.dataset.preset);
      if (!p) return;
      const r = cur.range;
      if (r.from === p.from && r.to === p.to) {
        clearRange();
      } else {
        revealRangeMonth(p);
        setRange(p.from, p.to, { anchorIso: p.from });
        showFeed();
      }
      return;
    }
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act === "prev") stepMonth(-1);
    else if (act === "next") stepMonth(1);
    else if (act === "today") { const t = todayLocal(); showMonthOf(t); focusIso = t; userMoved = true; drawCalendar(); }
    else if (act === "year-prev") stepYear(-1);
    else if (act === "year-next") stepYear(1);
  });

  /* ------------------------------------------------------------------ feed */
  function hl(text) {
    const s = String(text ?? "");
    if (!search.query || !search.compiled?.ok) return [s];
    const rs = search.compiled.ranges(s);
    if (!rs.length) return [s];
    const out = [];
    let pos = 0;
    for (const { from, to } of rs) {
      if (to <= from || from < pos) continue;
      if (from > pos) out.push(s.slice(pos, from));
      out.push(h("mark", { class: "ax-hl" }, s.slice(from, to)));
      pos = to;
    }
    if (pos < s.length) out.push(s.slice(pos));
    return out.length ? out : [s];
  }

  /** Per-format summary ("9 journal · 4 timeclock · 3 timedot"), never mashing formats into one total. */
  function formatCounts(records) {
    const counts = { journal: 0, timeclock: 0, timedot: 0 };
    for (const r of records) if (r.format in counts) counts[r.format]++;
    return M.FORMATS.filter((f) => counts[f] > 0).map((f) => [f, counts[f]]);
  }
  const formatSummary = (records) => formatCounts(records).map(([f, n]) => `${n} ${M.FORMAT_LABEL[f].toLowerCase()}`).join(" · ");

  function drawLiveBanner() {
    const box = $s("live");
    if (!box) return;
    const running = cur.all.filter((r) => r.format === "timeclock" && r.detail?.running && !excluded.formats.has("timeclock") && !excluded.files.has(r.file));
    if (!running.length) { box.hidden = true; box.replaceChildren(); return; }
    box.hidden = false;
    box.replaceChildren(...running.map((r) =>
      h("button", { class: "ax-live__card", type: "button", title: `Open running session in ${r.file}`, onclick: () => openRecord(r) },
        h("span", { class: "ax-live__dot", "aria-hidden": "true" }),
        h("span", { class: "ax-live__title" }, r.title),
        h("span", { class: "ax-live__file" }, r.file),
        h("span", { class: "ax-live__time" },
          h("span", { dataset: { liveWall: r.detail.liveWall } }, "…"),
          h("small", {}, "so far")))));
  }

  function drawChips() {
    const f = cur.range;
    const items = [];
    if (f.from && f.from === f.to) items.push(["Date", formatDateLabel(f.from), "Remove the date filter", () => setRange("", "")]);
    else {
      if (f.from) items.push(["From", formatDateLabel(f.from), "Remove the From date", () => setRange("", f.to)]);
      if (f.to) items.push(["To", formatDateLabel(f.to), "Remove the To date", () => setRange(f.from, "")]);
    }
    if (excluded.formats.size) items.push(["Formats", M.FORMATS.filter((x) => !excluded.formats.has(x)).map((x) => M.FORMAT_LABEL[x]).join(", ") || "none", "Include all formats", () => { excluded.formats.clear(); render(); }]);
    if (excluded.files.size) { const all = dataFiles().length; items.push(["Files", `${all - excluded.files.size} of ${all}`, "Include all files", () => { excluded.files.clear(); render(); }]); }
    if (search.query) items.push(["Search", search.query, "Clear the search", () => { search.clear(); render(); }]);
    if (sort !== "date-desc") items.push(["Sort", SORTS[sort], "Back to newest first", () => { sorter.reset(); sort = "date-desc"; render(); }]);
    paintChips($s("chips"), items, resetAll);
  }

  function drawFeed() {
    drawLiveBanner();
    drawChips();
    const feed = $s("feed"), state = $s("state"), meta = $s("meta"), metaSub = $s("meta-sub");
    const { groups, attention } = cur.feed;
    const total = cur.all.length;
    const shown = groups.reduce((n, g) => n + g.count, 0) + attention.length;
    const anyFiles = dataFiles().length > 0;
    const stillReading = [...cache.values()].some((e) => e.pending);
    const ranged = !!(cur.range.from || cur.range.to);

    meta.textContent = !total ? "" : shown === total ? word(total, "record", "records") : `${shown} of ${word(total, "record", "records")}`;
    const subPairs = shown ? formatCounts(cur.filtered) : [];
    if (metaSub) {
      metaSub.hidden = !subPairs.length;
      metaSub.replaceChildren(...subPairs.map(([f, n]) =>
        h("span", { class: "ax-meta__pill" }, fileIconEl(`x.${f}`, { className: "ax-meta__icon" }), `${n} ${M.FORMAT_LABEL[f].toLowerCase()}`)));
    }
    state.hidden = true; state.replaceChildren();

    if (!shown) {
      feed.replaceChildren();
      state.hidden = false;
      const say = (text, ...actions) => state.replaceChildren(h("p", {}, text), actions.length ? h("div", { class: "empty-state__actions" }, ...actions) : null);
      const btn = (label, fn, primary = false) => h("button", { class: `btn${primary ? " btn--primary" : ""}`, type: "button", onclick: fn }, label);
      const files = dataFiles();
      if (!loaded && stillReading) state.replaceChildren(h("div", { class: "spinner", "aria-hidden": "true" }), h("p", {}, "Reading your files…"));
      else if (!anyFiles) say("No files yet.", btn("Create a file", () => host.actions.newFile(), true), btn("Import a file", () => host.open("wedger:import-file")));
      else if (!total) say(stillReading ? "Reading your files…" : "Your files don't contain any records yet.");
      else if (cur.invalidSearch) say("That search pattern isn't valid.", btn("Clear search", () => { search.clear(); render(); }));
      else if (ranged && cur.calRecords.length) {
        const msg = cur.range.from && cur.range.from === cur.range.to ? `No records on ${formatDateLong(cur.range.from)}.` : "No records in the selected dates.";
        const extra = files.length === 1 ? [btn(`Open ${files[0].name}`, () => host.open(fileUri(files[0].name)))] : [];
        say(msg, btn("Clear dates", clearRange, true), ...extra);
      } else say("No records match the current filters or search.", btn("Reset everything", resetAll, true));
      tick();
      return;
    }

    const today = todayLocal();
    const yesterday = M.moveDay(today, -1);
    const frag = document.createDocumentFragment();
    if (attention.length) {
      frag.append(h("section", { class: "ax-group ax-attn", "aria-label": "Needs attention" },
        h("div", { class: "group-head" }, h("h3", { class: "group-head__title" }, "Needs attention"), h("span", { class: "group-head__meta" }, `${word(attention.length, "record", "records")} with a date that can't be read, so not on the calendar`)),
        h("div", { class: "ax-list" }, ...attention.map(recRow))));
    }
    const lone = cur.range.from && cur.range.from === cur.range.to ? cur.range.from : null;
    for (const g of groups.slice(0, shownDays)) {
      const long = formatDateLong(g.date);
      const dayTag = g.date === today ? "Today" : g.date === yesterday ? "Yesterday" : null;
      const dayRecords = [...g.timed, ...g.untimed];
      const parts = g.timed.map(recRow);
      if (g.untimed.length) {
        if (g.timed.length) parts.push(h("p", { class: "ax-sub" }, "Time not recorded"));
        parts.push(...g.untimed.map(recRow));
      }
      frag.append(h("section", { class: `ax-group${g.date === lone ? " is-selected" : ""}`, "aria-label": long, dataset: { date: g.date } },
        h("div", { class: "group-head" },
          h("h3", { class: "group-head__title" }, long),
          dayTag ? h("span", { class: "ax-group__tag" }, dayTag) : null,
          h("span", { class: "group-head__meta" }, formatSummary(dayRecords) || word(g.count, "record", "records"))),
        h("div", { class: "ax-list" }, ...parts)));
    }
    if (groups.length > shownDays) {
      frag.append(h("button", { class: "btn ax-more", type: "button", onclick: () => { shownDays += PAGE_DAYS; drawFeed(); } }, `Show ${Math.min(PAGE_DAYS, groups.length - shownDays)} more days`));
    }
    feed.replaceChildren(frag);
    tick();
  }

  /** One record. The whole row is one button: it opens the record in the file that owns it. */
  function recRow(r) {
    const d = r.detail, bad = r.status === "problem";
    const status = r.status === "running" ? h("span", { class: "tv-status tv-status--running" }, "Running")
      : bad ? h("span", { class: "tv-status tv-status--error" }, "Problem")
        : r.status === "warn" ? h("span", { class: "tv-status tv-status--warn" }, "Check") : null;

    const lines = [];
    if (r.timed) {
      const gap = r.endDate ? daysFromIso(r.endDate) - daysFromIso(r.date) : 0;
      const spanText = d.running ? `${shortClock(r.startSec)} – running` : r.endSec != null ? `${shortClock(r.startSec)} → ${shortClock(r.endSec)}${gap ? ` +${gap}d` : ""}` : shortClock(r.startSec);
      lines.push(h("span", { class: "ax-rec__time" }, spanText));
    }
    let amount = null;
    if (r.format === "journal") {
      const p = d.postings;
      lines.push(h("span", { class: "ax-posts" },
        ...p.slice(0, MAX_POSTINGS).map((x) => h("span", { class: "ax-post" },
          h("span", { class: "ax-post__acct" }, ...hl(x.account)),
          h("span", { class: `ax-post__amt${isNegativeText(x.amount) ? " is-neg" : ""}` }, x.amount))),
        p.length > MAX_POSTINGS ? h("span", { class: "ax-post ax-post--more" }, `+${word(p.length - MAX_POSTINGS, "more posting", "more postings")}`) : null));
    } else if (r.format === "timeclock") {
      if (d.description) lines.push(h("span", { class: "ax-rec__line", title: d.description }, ...hl(d.description)));
      if (r.endDate) lines.push(h("span", { class: "ax-rec__line" }, `Crosses midnight · ends ${formatDateLabel(r.endDate)}`));
      if (d.comment) lines.push(h("span", { class: "ax-rec__line" }, ...hl(d.comment.split("\n")[0])));
      if (d.orphan) lines.push(h("span", { class: "ax-rec__line" }, ...hl(d.lineText)));
      amount = d.running ? h("span", { class: "ax-rec__amount" }, h("b", { dataset: { liveWall: d.liveWall }, title: "Time so far: an estimate, not a recorded duration" }, "…"), h("small", {}, "so far"))
        : d.seconds != null ? h("span", { class: "ax-rec__amount" }, h("b", {}, formatDuration(d.seconds)))
          : bad ? h("span", { class: "ax-rec__amount" }, h("b", {}, "—")) : null;
    } else {
      if (d.types.length) lines.push(h("span", { class: "tv-types", "aria-label": "Time by type" }, ...d.types.map((t) => h("span", { class: "tv-type" }, h("b", {}, t.type), formatDuration(t.seconds)))));
      if (d.comment) lines.push(h("span", { class: "ax-rec__line" }, ...hl(d.comment.split("\n")[0])));
      if (d.dayDescription) lines.push(h("span", { class: "ax-rec__line", title: "The day's description" }, ...hl(d.dayDescription)));
      const shown = d.seconds == null ? "—" : d.seconds.isZero() ? "0m" : formatDuration(d.seconds);
      amount = h("span", { class: "ax-rec__amount" }, h("b", {}, shown),
        !d.raw ? h("small", {}, "no amount") : d.raw !== shown ? h("small", { title: "As written in the file" }, d.raw) : null);
    }
    if ((bad || r.status === "warn") && r.problems[0]) lines.push(h("span", { class: "ax-rec__problem" }, r.problems[0]));

    return h("button", { class: `ax-rec${amount ? "" : " ax-rec--no-amt"}${bad ? " is-problem" : ""}`, type: "button", dataset: { key: r.key }, "aria-label": `${M.describeRecord(r)}. Opens in ${r.file}.`, title: `Open in ${r.file}` },
      h("span", { class: "ax-rec__main" },
        h("span", { class: `ax-rec__title${r.format === "journal" && !d.hasDescription ? " is-empty" : ""}` }, h("span", { title: r.title }, ...hl(r.title)), status),
        ...lines,
        h("span", { class: "ax-rec__src" }, fileIconEl(r.file), ...hl(r.file))),
      amount);
  }

  $s("feed").addEventListener("click", (e) => {
    const key = e.target.closest("[data-key]")?.dataset.key;
    const rec = key && cur.byKey.get(key);
    if (rec) openRecord(rec);
  });

  /* ------------------------------------------------------------------ exact navigation */
  /**
   * Re-reads the record's file NOW and finds the record again: by id when the text is the one the record was read from,
   * otherwise by what it says — and only if that is unambiguous.
   */
  async function resolveFresh(rec) {
    const entry = await loadOne(rec.file, { force: true });
    if (!entry) return { ok: false, message: `“${rec.file}” no longer exists.` };
    if (entry.error) return { ok: false, message: `“${rec.file}” can't be read right now: ${entry.error.message.split("\n")[0]}` };
    const res = M.resolveLocator(rec.locator, entry.records);
    return res.ok ? { ok: true, locator: res.record.locator } : { ok: false, message: res.message };
  }

  async function openRecord(rec) {
    const fail = (message) => { nav = { message, file: rec.file }; drawNotices(); };
    let loc = rec.locator;
    if (!host.files.exists(rec.file)) { fail(`“${rec.file}” no longer exists.`); refresh(); return; }
    const ownChanged = textRev(host.files.get(rec.file).content) !== loc.rev;
    const includedStale = Boolean(loc.includedFrom && (!host.files.exists(loc.includedFrom) || cache.get(rec.file)?.ctx !== worldRev()));
    if (ownChanged || includedStale) {   // Activity's snapshot is older than the file (or an included file)
      const fresh = await resolveFresh(rec);
      if (!fresh.ok) { fail(fresh.message); refreshSoon(); return; }
      loc = fresh.locator;
    }
    let res = await host.reveal(loc);
    if (!res.ok && !res.dirty && (res.reason === "stale" || loc.includedFrom)) {  // the file or an included file moved on: once more
      const fresh = await resolveFresh(rec);
      if (!fresh.ok) { fail(fresh.message); refreshSoon(); return; }
      res = await host.reveal(fresh.locator);
    }
    if (res.ok) { if (nav) { nav = null; drawNotices(); } return; }
    fail(res.message ?? "That record couldn't be shown.");
  }

  /* ------------------------------------------------------------------ live durations of running sessions */
  function tick() {
    if (!visible) return;
    const now = localNow();
    const live = root.querySelectorAll("[data-live-wall]");
    for (const el of live) {
      const delta = now.wall - Number(el.dataset.liveWall);
      const small = el.nextElementSibling;
      if (delta < 0) {
        el.textContent = formatDuration(-delta);
        if (small) small.textContent = "until start";
      } else {
        el.textContent = formatDuration(liveElapsed({ status: "open", start: { wall: Number(el.dataset.liveWall) } }, now) ?? 0);
        if (small) small.textContent = "so far";
      }
    }
    if (live.length && !ticker) ticker = setInterval(tick, 1000);
    else if (!live.length && ticker) { clearInterval(ticker); ticker = null; }
  }

  /* ------------------------------------------------------------------ wiring */
  const offs = [
    host.files.on("changed", (ev) => { if (ev.kind !== "meta") refreshSoon(); }),
    host.engine.on("status", (s) => { if (s === "ready") refreshSoon(); else render(); }),
    host.engine.on("progress", () => { if ([...cache.values()].some((e) => e.pending)) drawNotices(); }),
    host.settings.on("weekStart", () => drawCalendar()),
    host.settings.on("fontSize", () => requestAnimationFrame(() => { if (!disposed) paintSelectionSvg(); })),
  ];

  const fmtToggles = $s("fmt-toggles");
  if (fmtToggles) {
    fmtToggles.replaceChildren(...M.FORMATS.map((f) =>
      h("li", {},
        h("button", { class: "ax-key__toggle", type: "button", dataset: { fmt: f }, "aria-pressed": "true", title: `Show or hide ${M.FORMAT_LABEL[f]} records` },
          fileIconEl(`x.${f}`, { className: "ax-key__icon" }),
          h("span", {}, M.FORMAT_LABEL[f])))));
  }

  const gridRo = typeof ResizeObserver === "function" ? new ResizeObserver(() => { if (!disposed) paintSelectionSvg(); }) : null;
  gridRo?.observe(gridEl);
  document.fonts?.ready?.then(() => { if (!disposed) paintSelectionSvg(); }).catch(() => { });

  render();
  let resolveEarly = null;
  const earlyDispose = new Promise((r) => { resolveEarly = r; });
  const initialRefresh = Promise.race([
    Promise.resolve(refresh()).catch(() => {}),
    earlyDispose,
  ]);

  const findScroller = () => {
    const feedPane = root.querySelector(".ax-feed");
    if (feedPane && !isStacked()) {
      const o = getComputedStyle(feedPane).overflowY;
      if (o === "auto" || o === "scroll") return feedPane;
    }
    for (let p = root.parentElement; p; p = p.parentElement) {
      const o = getComputedStyle(p).overflowY;
      if (o === "auto" || o === "scroll") return p;
    }
    return null;
  };

  return {
    whenInitialReady: () => initialRefresh,
    canFocusSearch: () => true,
    focusSearch() { menu.open("search", { focusFirst: true }); search.input.focus({ preventScroll: true }); search.input.select(); },
    onShow() {
      visible = true; tick(); paintSelectionSvg();
      if (savedScrollTop != null) { const sc = findScroller(); if (sc) sc.scrollTop = savedScrollTop; }
    },
    onHide() {
      const sc = findScroller(); if (sc) savedScrollTop = sc.scrollTop;
      visible = false; menu.close({ restoreFocus: false }); closePicker(); endGesture(); if (ticker) { clearInterval(ticker); ticker = null; }
    },
    dispose() {
      disposed = true; token++;
      resolveEarly?.();
      gridRo?.disconnect();
      clearTimeout(suppressTimer);
      endGesture(); closePicker();
      window.removeEventListener("blur", abort);
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("scroll", onOuterScroll, true);
      refreshSoon.cancel();
      if (ticker) clearInterval(ticker);
      offs.forEach((off) => off());
      search.dispose(); filter.dispose(); offHints?.(); menu.dispose();
    },
  };
}
