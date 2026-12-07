/* reveal.js — "take me to that record": scroll it into view, focus it, and give it a temporary highlight.
 *
 * One helper for every view that can be navigated to by Activity (journal, timeclock, timedot). The highlight is the
 * .is-revealed class (see components.css). It fades by itself; it also goes away on the next click or key press, so
 * it never lingers when animations are reduced.
 *
 * Centring is verified, not assumed. Record rows use content-visibility:auto, so rows that have never been on screen are
 * laid out at an estimated height; one scrollIntoView() therefore aims at a position that moves as real heights appear
 * (and a smooth scroll makes it worse by sweeping across those rows). So the first jump is instant, and the row is
 * re-centred each frame until its position stops changing.
 */
const HIGHLIGHT_MS = 3200;
const SETTLE_STABLE_FRAMES = 3;
const SETTLE_MAX_FRAMES = 60;                            // safety bound only: normally the position is stable within a few frames
let current = null;
let settling = null;

function scrollParent(el) {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if ((o === "auto" || o === "scroll") && p.scrollHeight > p.clientHeight + 1) return p;
  }
  return null;
}

const center = (el) => el.scrollIntoView?.({ block: "center", inline: "nearest", behavior: "auto" });

function stopSettling() {
  if (!settling) return;
  cancelAnimationFrame(settling.raf);
  for (const t of USER_SCROLL) document.removeEventListener(t, stopSettling, true);
  settling = null;
}
const USER_SCROLL = ["wheel", "touchstart", "pointerdown", "keydown"];

/** Re-centre `el` on each frame until its place in its scroll container has stopped moving, or the user takes over. */
function settle(el) {
  stopSettling();
  const sc = scrollParent(el);
  if (!sc) return;
  const state = (settling = { raf: 0 });
  const key = () => `${sc.scrollTop}|${sc.scrollHeight}|${Math.round(el.getBoundingClientRect().top)}`;
  let last = key(), still = 0, frames = 0;
  for (const t of USER_SCROLL) document.addEventListener(t, stopSettling, { capture: true, passive: true });
  const tick = () => {
    if (settling !== state) return;
    if (!el.isConnected || !el.getClientRects().length || ++frames > SETTLE_MAX_FRAMES) return stopSettling();
    const r = el.getBoundingClientRect(), s = sc.getBoundingClientRect();
    if (Math.abs(r.top + r.height / 2 - (s.top + s.height / 2)) > 1) center(el);
    const now = key();
    still = now === last ? still + 1 : 0;
    last = now;
    if (still >= SETTLE_STABLE_FRAMES) return stopSettling();
    state.raf = requestAnimationFrame(tick);
  };
  state.raf = requestAnimationFrame(tick);
}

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
  center(el);
  settle(el);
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
