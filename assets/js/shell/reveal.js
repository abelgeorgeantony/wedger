/* reveal.js — "take me to that record": scroll it into view, focus it, and give it a temporary highlight.
 *
 * One helper for every view that can be navigated to by Activity (journal, timeclock, timedot). The highlight is the
 * .is-revealed class (see components.css). It fades by itself; it also goes away on the next click or key press, so
 * it never lingers when animations are reduced.
 */
const HIGHLIGHT_MS = 3200;
let current = null;

function clear() {
  if (!current) return;
  current.el.classList.remove("is-revealed");
  clearTimeout(current.timer);
  document.removeEventListener("pointerdown", clear, true);
  document.removeEventListener("keydown", clear, true);
  current = null;
}

/** @param el the record's row. Returns false when there is nothing to reveal. */
export function revealElement(el) {
  if (!el?.isConnected) return false;
  clear();
  const reduce = globalThis.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  el.scrollIntoView?.({ block: "center", inline: "nearest", behavior: reduce ? "auto" : "smooth" });
  if (!el.hasAttribute("tabindex")) el.setAttribute("tabindex", "-1");
  el.focus?.({ preventScroll: true });
  el.classList.remove("is-revealed");
  void el.offsetWidth;                                   // restart the animation if the same row is revealed twice
  el.classList.add("is-revealed");
  current = { el, timer: setTimeout(clear, HIGHLIGHT_MS) };
  document.addEventListener("pointerdown", clear, true);
  document.addEventListener("keydown", clear, true);
  return true;
}

export const clearReveal = clear;
