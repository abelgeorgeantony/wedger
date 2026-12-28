/* row-swipe.js — touch swipe-left interaction for revealing a row's right-edge control center.
 *
 * Shared by Journal (.txn), Timeclock (.tv-row--clock) and Timedot (.tv-row--dot).
 * Swiping left grows the row's right padding (--swipe) so the left side stays anchored while the flexible
 * space between account/info and amount compresses smoothly to reveal the control buttons. Vertical scrolling
 * always wins unless the gesture is clearly horizontal; tapping outside or tapping the row body closes it.
 */

import { isWithinAnchoredMenu, hasAnchoredMenu } from "./overlays.js";

export function bindRowSwipe(container, { rowSelector, drawerSelector, isDisabled = () => false } = {}) {
  if (!container) return { closeAll() {}, dispose() {} };
  let openRow = null;
  let drag = null;
  let suppressClickUntil = 0;

  const isTouchLayout = () => window.matchMedia?.("(hover: none), (pointer: coarse)").matches;

  function measureDrawer(drawer) {
    const rect = drawer.getBoundingClientRect();
    const width = Math.ceil(rect.width) || 96;
    const cs = getComputedStyle(drawer);
    const inner = drawer.firstElementChild;
    const innerH = inner ? inner.getBoundingClientRect().height : 0;
    const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    const height = Math.ceil(Math.max(innerH + padY, 114));
    return { width, height };
  }

  const setMetrics = (row, px, height) => {
    if (px <= 0) {
      row.style.removeProperty("--swipe");
      row.style.removeProperty("--drawer-h");
    } else {
      row.style.setProperty("--swipe", `${px}px`);
      if (height) row.style.setProperty("--drawer-h", `${height}px`);
    }
  };

  function closeRow(row) {
    if (!row) return;
    row.classList.remove("is-swiped", "is-swiping");
    setMetrics(row, 0, 0);
    if (openRow === row) openRow = null;
  }

  function openDrawer(row, { width, height }) {
    if (openRow && openRow !== row) closeRow(openRow);
    row.classList.remove("is-swiping");
    row.classList.add("is-swiped");
    setMetrics(row, width, height);
    openRow = row;
  }

  function closeAll() {
    if (drag) { drag.row.classList.remove("is-swiping"); drag = null; }
    closeRow(openRow);
  }

  function onTouchStart(e) {
    if (isDisabled() || !isTouchLayout() || e.touches.length !== 1) return;
    const target = e.target;
    const row = target?.closest?.(rowSelector);
    if (!row || !container.contains(row)) { closeRow(openRow); return; }
    const drawer = row.querySelector(drawerSelector);
    if (!drawer) return;
    // Tapping inside the already-revealed drawer buttons lets the button click run immediately.
    if (row === openRow && drawer.contains(target)) { suppressClickUntil = 0; return; }
    if (openRow && openRow !== row) closeRow(openRow);
    const t = e.touches[0];
    const { width, height } = measureDrawer(drawer);
    drag = {
      row,
      width,
      height,
      startX: t.clientX,
      startY: t.clientY,
      wasOpen: row.classList.contains("is-swiped"),
      lock: null,
      offset: row.classList.contains("is-swiped") ? width : 0,
    };
  }

  function onTouchMove(e) {
    if (!drag || e.touches.length !== 1) return;
    const t = e.touches[0];
    const dx = t.clientX - drag.startX;
    const dy = t.clientY - drag.startY;
    if (!drag.lock) {
      if (Math.abs(dy) > 8 && Math.abs(dy) >= Math.abs(dx)) {
        drag.lock = "y";
        if (openRow) closeRow(openRow);
        return;
      }
      if (Math.abs(dx) > 10 && Math.abs(dx) > Math.abs(dy) * 1.25) {
        drag.lock = "x";
        drag.row.classList.add("is-swiping");
        drag.row.style.setProperty("--drawer-h", `${drag.height}px`);
      } else {
        return;
      }
    }
    if (drag.lock !== "x") return;
    e.preventDefault();
    const base = drag.wasOpen ? drag.width : 0;
    const next = Math.max(0, Math.min(drag.width, base - dx));
    drag.offset = next;
    setMetrics(drag.row, next, drag.height);
  }

  function finishDrag(cancel) {
    if (!drag) return;
    const d = drag;
    drag = null;
    d.row.classList.remove("is-swiping");
    if (d.lock !== "x") {
      // Plain tap on the row body while its drawer is open closes the drawer cleanly.
      if (!cancel && d.wasOpen && !d.lock) {
        suppressClickUntil = Date.now() + 350;
        closeRow(d.row);
      }
      return;
    }
    suppressClickUntil = Date.now() + 350;
    if (!cancel && d.offset > d.width * 0.34) openDrawer(d.row, d);
    else closeRow(d.row);
  }

  function onDocPointerDown(e) {
    if (!openRow) return;
    if (isWithinAnchoredMenu(e.target, openRow)) return;
    if (!openRow.contains(e.target)) { closeRow(openRow); return; }
    const drawer = openRow.querySelector(drawerSelector);
    if (drawer && !drawer.contains(e.target) && e.pointerType !== "touch") {
      closeRow(openRow);
    }
  }

  // External keyboard Tab into a drawer button on touch devices opens via the same compress layout (never an overlay).
  // Focusing the row itself (e.g. navigating from Activity) does NOT trigger this because focus is outside the drawer.
  function onFocusIn(e) {
    if (isDisabled() || !isTouchLayout()) return;
    const row = e.target?.closest?.(rowSelector);
    if (!row || !container.contains(row)) return;
    const drawer = row.querySelector(drawerSelector);
    if (drawer && drawer.contains(e.target) && !row.classList.contains("is-swiped")) {
      openDrawer(row, measureDrawer(drawer));
    }
  }

  function onFocusOut(e) {
    if (!openRow || !isTouchLayout()) return;
    const next = e.relatedTarget;
    if (isWithinAnchoredMenu(next, openRow) || (!next && hasAnchoredMenu(openRow))) return;
    if (!next || !openRow.contains(next)) closeRow(openRow);
  }

  function onClickCapture(e) {
    if (Date.now() < suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  }

  const onTouchEnd = () => finishDrag(false);
  const onTouchCancel = () => finishDrag(true);

  container.addEventListener("touchstart", onTouchStart, { passive: true });
  container.addEventListener("touchmove", onTouchMove, { passive: false });
  container.addEventListener("touchend", onTouchEnd);
  container.addEventListener("touchcancel", onTouchCancel);
  container.addEventListener("focusin", onFocusIn);
  container.addEventListener("focusout", onFocusOut);
  container.addEventListener("click", onClickCapture, true);
  document.addEventListener("pointerdown", onDocPointerDown, true);

  return {
    closeAll,
    dispose() {
      closeAll();
      container.removeEventListener("touchstart", onTouchStart);
      container.removeEventListener("touchmove", onTouchMove);
      container.removeEventListener("touchend", onTouchEnd);
      container.removeEventListener("touchcancel", onTouchCancel);
      container.removeEventListener("focusin", onFocusIn);
      container.removeEventListener("focusout", onFocusOut);
      container.removeEventListener("click", onClickCapture, true);
      document.removeEventListener("pointerdown", onDocPointerDown, true);
    },
  };
}
