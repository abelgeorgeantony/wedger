/* overlays.js — toasts, popup menus and dialogs.
 * Dialogs are NOT files (they interrupt rather than open in the viewer),
 * but dialog bodies that are more than a sentence long are still loaded
 * from external templates (see openTemplate).
 */
import { h } from "./core.js";
import { assets } from "./registry.js";

function overlayRoot() {
  let el = document.getElementById("overlay-root");
  if (!el) { el = h("div", { id: "overlay-root" }); document.body.append(el); }
  return el;
}

/* ---------- toasts ---------- */
export function toast(message, type = "info", ms = type === "error" ? 6000 : 3500) {
  const root = overlayRoot();
  let stack = root.querySelector(".toast-stack");
  if (!stack) { stack = h("div", { class: "toast-stack", role: "status" }); root.append(stack); }
  for (const old of [...stack.children]) if (old.textContent === message) old.remove();   // no stacks of duplicates
  const el = h("div", { class: `toast toast--${type}` }, message);
  stack.append(el);
  setTimeout(() => el.remove(), ms);
}

/* ---------- popup menu ---------- */
/** items: [{label, onSelect, danger, disabled, shortcut}] | {separator:true}. `shortcut` is a display label ("⌘K").  anchor: Element or {x, y}. */
let openMenu = null;   // { anchor, el, close } of the one popup menu that may exist at a time
let promptErrSeq = 0;

/** True when `target` lives inside an open popup menu whose trigger sits inside `container`. */
export function isWithinAnchoredMenu(target, container) {
  if (!openMenu || !target || !container) return false;
  return Boolean(openMenu.el?.contains(target) && openMenu.anchor && container.contains(openMenu.anchor));
}

/** True when an open popup menu is currently anchored to an element inside `container`. */
export function hasAnchoredMenu(container) {
  if (!openMenu || !container) return false;
  return Boolean(openMenu.anchor && container.contains(openMenu.anchor));
}

export function menu(anchor, items) {
  const anchorEl = anchor instanceof Element ? anchor : null;
  if (openMenu) {
    const same = anchorEl && openMenu.anchor === anchorEl;
    openMenu.close({ restoreFocus: same });
    if (same) return () => {};         // the trigger was clicked again: that click closes its menu instead of opening a second copy
  }
  const root = overlayRoot();
  const el = h("div", { class: "popup-menu", role: "menu" });
  const opener = document.activeElement;
  let closed = false;

  const close = ({ restoreFocus = true } = {}) => {
    if (closed) return;
    closed = true;
    el.remove();
    document.removeEventListener("pointerdown", onOutside, true);
    document.removeEventListener("keydown", onKey, true);
    if (anchorEl) anchorEl.setAttribute("aria-expanded", "false");
    if (openMenu?.close === close) openMenu = null;
    if (restoreFocus) opener?.focus?.();
  };
  // The trigger sits outside the popup too. Closing on its pointerdown would let the click that follows reopen the menu,
  // so a press on the trigger is left to the caller's click, which lands back in menu() and toggles.
  const onOutside = (e) => { if (!el.contains(e.target) && !anchorEl?.contains(e.target)) close({ restoreFocus: false }); };
  const buttons = [];
  for (const item of items) {
    if (item.separator) { el.append(h("div", { class: "popup-menu__sep", role: "separator" })); continue; }
    const b = h("button", {
      class: `popup-menu__item${item.danger ? " popup-menu__item--danger" : ""}`,
      role: "menuitem", type: "button", disabled: item.disabled,
      onclick: () => { close({ restoreFocus: true }); item.onSelect?.(); },
    }, h("span", { class: "popup-menu__label" }, item.label), item.shortcut && h("span", { class: "kbd" }, item.shortcut));
    buttons.push(b);
    el.append(b);
  }
  const onKey = (e) => {
    if (e.key === "Escape") { e.preventDefault(); close({ restoreFocus: true }); return; }
    if (e.key === "Tab") { close({ restoreFocus: true }); return; }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const enabled = buttons.filter((b) => !b.disabled);
      if (!enabled.length) return;
      const i = enabled.indexOf(document.activeElement);
      const next = e.key === "ArrowDown" ? (i + 1) % enabled.length : (i <= 0 ? enabled.length - 1 : i - 1);
      enabled[next]?.focus();
    }
  };

  root.append(el);
  if (anchorEl) anchorEl.setAttribute("aria-expanded", "true");
  const rect = anchor instanceof Element ? anchor.getBoundingClientRect() : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y };
  const w = el.offsetWidth, hgt = el.offsetHeight;
  el.style.left = `${Math.max(4, Math.min(rect.left, window.innerWidth - w - 4))}px`;
  el.style.top = `${Math.max(4, Math.min(rect.bottom + 2, window.innerHeight - hgt - 4))}px`;

  document.addEventListener("pointerdown", onOutside, true);
  document.addEventListener("keydown", onKey, true);
  openMenu = { anchor: anchorEl, el, close };
  buttons.find((b) => !b.disabled)?.focus();
  return close;
}

/* ---------- dialogs ---------- */
/** Shows `content` in a modal <dialog>. Resolves `done` with whatever was passed to close(). */
export function showDialog(content, { label = "Dialog", wide = false } = {}) {
  const dialog = h("dialog", { class: `dialog${wide ? " dialog--wide" : ""}`, "aria-label": label });
  dialog.append(content);
  document.body.append(dialog);
  let result = null;
  const done = new Promise((resolve) =>
    dialog.addEventListener("close", () => { dialog.remove(); resolve(result); }));
  // Close on a backdrop click only when the press STARTED and ENDED outside the dialog box
  // (ignoring clicks/drags on the dialog's own scrollbar and text-selection drags out of fields).
  const isBackdropHit = (e) => {
    if (e.target !== dialog) return false;
    const r = dialog.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return true;
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOnBackdrop = false;
  dialog.addEventListener("pointerdown", (e) => { pressedOnBackdrop = isBackdropHit(e); });
  dialog.addEventListener("click", (e) => {
    if (pressedOnBackdrop && isBackdropHit(e)) dialog.close();
    pressedOnBackdrop = false;
  });
  dialog.showModal();
  return { dialog, close: (value = null) => { result = value; dialog.close(); }, done };
}

export async function confirm({ title, message = "", confirmLabel = "Confirm", danger = false }) {
  const body = h("div", { class: "dialog__body" },
    h("h2", { class: "dialog__title" }, title),
    message && h("p", { class: "dialog__message" }, message));
  let d;
  const actions = h("div", { class: "dialog__actions" },
    h("button", { class: "btn", type: "button", onclick: () => d.close(false) }, "Cancel"),
    h("button", { class: `btn ${danger ? "btn--danger-solid" : "btn--primary"}`, type: "button", onclick: () => d.close(true) }, confirmLabel));
  d = showDialog(h("div", {}, body, actions), { label: title });
  return (await d.done) === true;
}

/** Resolves with the entered string, or null if cancelled. validate(value) returns an error message or null. */
export async function prompt({ title, label, value = "", placeholder = "", confirmLabel = "OK", validate }) {
  const errId = `prompt-err-${++promptErrSeq}`;
  const input = h("input", {
    class: "input",
    type: "text",
    value,
    ...(placeholder ? { placeholder } : {}),
    autocomplete: "off",
    spellcheck: "false",
    "aria-label": label,
  });
  const error = h("p", { class: "field__error", id: errId, role: "alert", hidden: true });
  const clearError = () => {
    if (error.hidden && !input.hasAttribute("aria-invalid")) return;
    error.textContent = "";
    error.hidden = true;
    input.removeAttribute("aria-invalid");
    input.removeAttribute("aria-describedby");
  };
  input.addEventListener("input", clearError);
  const submit = () => {
    const msg = validate?.(input.value) ?? null;
    if (msg) {
      error.textContent = msg;
      error.hidden = false;
      input.setAttribute("aria-invalid", "true");
      input.setAttribute("aria-describedby", errId);
      return;
    }
    d.close(input.value);
  };
  const form = h("form", { onsubmit: (e) => { e.preventDefault(); submit(); } },
    h("div", { class: "dialog__body" },
      h("h2", { class: "dialog__title" }, title),
      h("label", { class: "field" }, h("span", { class: "field__label" }, label), input, error)),
    h("div", { class: "dialog__actions" },
      h("button", { class: "btn", type: "button", onclick: () => d.close(null) }, "Cancel"),
      h("button", { class: "btn btn--primary", type: "submit" }, confirmLabel)));
  const d = showDialog(form, { label: title });
  input.focus(); input.select();
  return d.done;
}

/**
 * Opens a dialog whose body lives in an external template (assets/<template>),
 * optionally driven by a controller module exporting mount({ root, params, close, assets }).
 */
export async function openTemplate(template, { controller, params = {}, label = "Dialog", wide = false } = {}) {
  const [html, mod] = await Promise.all([
    assets.text(template),
    controller ? assets.module(controller) : Promise.resolve(null),
  ]);
  const root = h("div", { class: "dialog__surface" });
  root.innerHTML = html;
  const d = showDialog(root, { label, wide });
  let closedEarly = false;
  d.done.then(() => { closedEarly = true; });
  let api;
  try {
    if (mod) {
      api = await mod.mount?.({ root, params, close: d.close, assets });
      if (closedEarly || !d.dialog.isConnected) {
        api?.dispose?.();
        return d.done;
      }
    }
  } catch (err) {
    d.close(null);
    throw err;
  }
  const result = await d.done;
  api?.dispose?.();
  return result;
}

