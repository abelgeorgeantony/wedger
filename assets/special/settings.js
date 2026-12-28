/* special/settings.js — binds the Settings page to host.settings and host.shortcuts.
 *
 * Text size is just another setting: host.settings sets --base-font-size on the root, every size in the app (this
 * page included) follows it live, and this controller only repaints the readout, the buttons and the slider.
 * To keep the control under the pointer while the text around it grows or shrinks, the slider block is laid out in
 * fixed pixels (see settings.html) and setSize() cancels any vertical drift by nudging the page's scroll position.
 *
 * Keyboard shortcuts are configured here but owned by assets/js/shell/keyboard-shortcuts.js. This file adds no
 * global listener: capturing a key combination is a mode of that single service.
 */
import { h, formatBytes } from "../js/shell/core.js";
import { makeZip, readZip } from "../js/shell/zip.js";
import {
  normalizeImportPath,
  detectCommonRootFolder,
  stripRootFolder,
  uniqueImportName,
  preflightBatchPaths,
} from "../js/shell/import-utils.js";

export { makeZip };

const STORAGE_WARN_BYTES = 3.5 * 1024 * 1024;
const TYPICAL_QUOTA_BYTES = 5 * 1024 * 1024;

function estimateLocalStorageBytes() {
  try {
    let chars = 0;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k == null) continue;
      chars += k.length + (localStorage.getItem(k)?.length ?? 0);
    }
    return chars * 2;
  } catch { return 0; }
}

/* -------------------------------------------------------------------- page */
export function mount({ root, host }) {
  const S = host.settings;
  const $ = (sel) => root.querySelector(sel);
  const slot = (n) => root.querySelector(`[data-slot="${n}"]`);

  /* ---- switches, selects, text inputs ---- */
  const plain = [...root.querySelectorAll("[data-setting]")].filter((el) => !el.classList.contains("seg") && el.type !== "range");
  const paintPlain = (el) => {
    const v = S.get(el.dataset.setting);
    if (el.type === "checkbox") el.checked = !!v; else el.value = v;
  };
  plain.forEach((el) => {
    paintPlain(el);
    el.addEventListener("change", () => {
      if (el.type === "checkbox") S.set(el.dataset.setting, el.checked);
      else {
        const trimmed = el.value.trim();
        S.set(el.dataset.setting, trimmed);
        el.value = S.get(el.dataset.setting);
      }
    });
  });

  /* ---- segmented choices ---- */
  const segs = [...root.querySelectorAll(".seg[data-setting]")];
  const paintSeg = (seg) => seg.querySelectorAll("[data-value]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.value === S.get(seg.dataset.setting))));
  segs.forEach((seg) => {
    paintSeg(seg);
    seg.addEventListener("click", (e) => { const b = e.target.closest("[data-value]"); if (b) S.set(seg.dataset.setting, b.dataset.value); });
  });

  /* ---- text size ---- */
  const { min, max, default: def } = S.schema("fontSize");
  const slider = $('[data-setting="fontSize"]');
  const dec = $('[data-act="font-dec"]'), inc = $('[data-act="font-inc"]'), reset = $('[data-act="font-reset"]');
  Object.assign(slider, { min, max, step: 1 });

  const mark = (value, label) => {
    const f = String((value - min) / (max - min));
    const tick = document.createElement("i"); tick.style.setProperty("--f", f);
    if (value === def) tick.className = "is-default";
    const out = [tick];
    if (label) { const b = document.createElement("b"); b.style.setProperty("--f", f); b.textContent = label; out.push(b); }
    return out;
  };
  slot("marks").replaceChildren(...Array.from({ length: max - min + 1 }, (_, i) => {
    const v = min + i;
    return mark(v, v === min ? String(min) : v === max ? String(max) : v === def ? "Default" : "");
  }).flat());

  const scroller = root.closest(".view");
  /** Applies a size and, if the layout above the slider moved because the text rescaled, scrolls by the difference so the control stays put. */
  const setSize = (px) => {
    const before = slider.getBoundingClientRect().top;
    S.set("fontSize", px);
    if (!scroller) return;
    const drift = slider.getBoundingClientRect().top - before;
    if (drift) scroller.scrollTop += drift;
  };

  const showSize = (px) => {
    slot("font-value").textContent = `${px} px`;
    slider.value = px;
    slider.setAttribute("aria-valuetext", `${px} pixels${px === def ? ", the default" : ""}`);
    dec.disabled = px <= min; inc.disabled = px >= max; reset.disabled = px === def;
  };
  const paintSize = () => showSize(S.get("fontSize"));
  paintSize();

  // The whole app rescales as the slider moves (input), and once more on commit (change) for keyboards that only fire that.
  slider.addEventListener("input", () => setSize(Number(slider.value)));
  slider.addEventListener("change", () => setSize(Number(slider.value)));
  reset.addEventListener("click", () => setSize(def));

  // A− / A+ : press once to step, press and hold to keep going. Keyboard (Enter/Space) arrives as a click with detail 0.
  let delay = null, repeat = null;
  const stop = () => {
    clearTimeout(delay); clearInterval(repeat); delay = repeat = null;
    window.removeEventListener("pointerup", stop);
    window.removeEventListener("pointercancel", stop);
  };
  const step = (dir) => {
    const next = Math.min(max, Math.max(min, S.get("fontSize") + dir));
    if (next === S.get("fontSize")) { stop(); return; }
    setSize(next);
  };
  for (const [btn, dir] of [[dec, -1], [inc, 1]]) {
    btn.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || btn.disabled) return;
      stop();
      step(dir);
      if (btn.disabled) return;                       // hit min/max on the first step; don't arm a hold timer
      window.addEventListener("pointerup", stop, { once: true });
      window.addEventListener("pointercancel", stop, { once: true });
      delay = setTimeout(() => { repeat = setInterval(() => step(dir), 90); }, 380);
    });
    for (const ev of ["pointerup", "pointerleave", "pointercancel", "blur"]) btn.addEventListener(ev, stop);
    btn.addEventListener("click", (e) => { if (e.detail === 0) step(dir); });
  }

  /* ---- backup & restore ---- */
  const backupBtn = $('[data-act="backup"]');
  const restoreInput = $('[data-act="restore-input"]');
  function paintData() {
    const list = host.files.list();
    const bytes = list.reduce((n, f) => n + new Blob([host.files.get(f.name).content]).size, 0);
    slot("backup-desc").textContent = list.length
      ? `${list.length} ${list.length === 1 ? "file" : "files"}, ${formatBytes(bytes)} on this device. Download them all as one .zip.`
      : "You don't have any files yet.";
    backupBtn.disabled = !list.length;
    const warnEl = slot("storage-warn");
    if (warnEl) {
      const used = estimateLocalStorageBytes();
      const show = used >= STORAGE_WARN_BYTES;
      warnEl.hidden = !show;
      if (show) {
        const pct = Math.min(100, Math.round((used / TYPICAL_QUOTA_BYTES) * 100));
        warnEl.textContent = `Browser storage is around ${pct}% full (${formatBytes(used)} used). Download a .zip backup or remove large CSV files to avoid save errors.`;
      }
    }
  }
  backupBtn.addEventListener("click", async () => {
    if (host.settings.get("autoSave")) host.flushAutoSavesSync?.();
    const list = host.files.list();
    if (!list.length) return;
    const dirtyFiles = list.map((f) => f.name).filter((n) => host.isFileDirty?.(n));
    if (dirtyFiles.length) {
      const names = dirtyFiles.slice(0, 4).join(", ") + (dirtyFiles.length > 4 ? ` and ${dirtyFiles.length - 4} more` : "");
      let bd;
      const body = h("div", { class: "dialog__body" },
        h("h2", { class: "dialog__title" }, "Save unsaved edits before backing up?"),
        h("p", { class: "dialog__message" },
          `You have unsaved edits in ${dirtyFiles.length === 1 ? "an open tab" : `${dirtyFiles.length} open tabs`} (${names}). Save them first to include those edits in the .zip backup.`));
      const actions = h("div", { class: "dialog__actions" },
        h("button", { class: "btn", type: "button", onclick: () => bd.close(null) }, "Cancel"),
        h("button", { class: "btn", type: "button", onclick: () => bd.close("saved-only") }, "Back up last saved"),
        h("button", { class: "btn btn--primary", type: "button", onclick: () => bd.close("save") }, "Save & back up"));
      bd = host.dialogs.showDialog(h("div", {}, body, actions), { label: "Save unsaved edits before backing up?" });
      const choice = await bd.done;
      if (!choice) return;
      if (choice === "save") {
        const saved = await host.saveAllFiles?.();
        if (saved === false) {
          host.notify("Some tabs couldn't be saved. Backup cancelled.", "error");
          return;
        }
      }
    }
    const enc = new TextEncoder();
    const entries = host.files.list().map((f) => ({ name: f.name, data: enc.encode(host.files.get(f.name).content) }));
    if (!entries.length) return;
    const d = new Date(), pad = (n) => String(n).padStart(2, "0");
    host.download(`wedger-backup-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.zip`, makeZip(entries, d), "application/zip");
    host.notify(`Downloaded ${entries.length} ${entries.length === 1 ? "file" : "files"}`, "ok");
  });

  async function restoreZipFile(file) {
    if (!file) return;
    let rawEntries;
    try {
      rawEntries = await readZip(await file.arrayBuffer());
    } catch (err) {
      host.notify(err?.message ?? "That .zip archive couldn't be read.", "error");
      return;
    }
    const dec = new TextDecoder("utf-8", { fatal: false });
    const rawItems = [];
    const skipped = [];
    for (const entry of rawEntries) {
      const norm = normalizeImportPath(entry.path || entry.name);
      if (!norm) { skipped.push(entry.path || entry.name); continue; }
      rawItems.push({ rawName: norm.name, content: dec.decode(entry.data), size: entry.data.byteLength });
    }
    if (!rawItems.length) {
      host.notify("No supported files (.journal, .hledger, .prices, .timeclock, .timedot, .csv, .rules) were found in that .zip.", "warn");
      return;
    }

    const commonRoot = detectCommonRootFolder(rawItems.map((x) => x.rawName));
    let stripOuter = false;
    const computeItems = () => {
      const seen = new Set();
      return rawItems.map((r) => {
        const base = stripOuter && commonRoot ? stripRootFolder(r.rawName, commonRoot) : r.rawName;
        const name = uniqueImportName(base, (cand) => seen.has(cand));
        seen.add(name);
        return { name, content: r.content, size: r.size, exists: host.files.exists(name) };
      });
    };

    let items = computeItems();
    const msgEl = h("p", { class: "dialog__message" });
    const listEl = h("ul", { style: "margin:.5rem 0 0;padding-left:1.15rem;max-height:11rem;overflow:auto;font-family:var(--font-raw);font-size:.82rem;color:var(--text-muted);" });
    const actionsEl = h("div", { class: "dialog__actions" });
    let d;

    const paintRestore = () => {
      items = computeItems();
      const fresh = items.filter((i) => !i.exists);
      const existing = items.filter((i) => i.exists);
      const summaryParts = [];
      if (fresh.length) summaryParts.push(`${fresh.length} new ${fresh.length === 1 ? "file" : "files"}`);
      if (existing.length) summaryParts.push(`${existing.length} already on this device`);
      if (skipped.length) summaryParts.push(`${skipped.length} unsupported skipped`);
      const dirtyExisting = existing.filter((i) => host.isFileDirty?.(i.name));
      const dirtyNote = dirtyExisting.length
        ? ` Warning: overwriting will discard unsaved edits in ${dirtyExisting.slice(0, 4).map((i) => i.name).join(", ")}${dirtyExisting.length > 4 ? ` and ${dirtyExisting.length - 4} more` : ""}.`
        : "";
      msgEl.textContent = `Found ${summaryParts.join(", ")}.${dirtyNote}`;
      listEl.replaceChildren(...items.map((i) => {
        const dirtyTag = i.exists && host.isFileDirty?.(i.name) ? ", unsaved tab" : "";
        return h("li", {}, `${i.name} (${formatBytes(i.size)}) — ${i.exists ? "exists" : "new"}${dirtyTag}`);
      }));
      const actions = [h("button", { class: "btn", type: "button", onclick: () => d.close(null) }, "Cancel")];
      if (existing.length && fresh.length) {
        actions.push(h("button", { class: "btn", type: "button", onclick: () => d.close("new-only") }, `Add ${fresh.length} new only`));
        actions.push(h("button", { class: "btn btn--danger-solid", type: "button", onclick: () => d.close("overwrite") }, "Restore & overwrite existing"));
      } else if (existing.length) {
        actions.push(h("button", { class: "btn btn--danger-solid", type: "button", onclick: () => d.close("overwrite") }, `Overwrite ${existing.length} ${existing.length === 1 ? "file" : "files"}`));
      } else {
        actions.push(h("button", { class: "btn btn--primary", type: "button", onclick: () => d.close("new-only") }, `Restore ${fresh.length} ${fresh.length === 1 ? "file" : "files"}`));
      }
      actionsEl.replaceChildren(...actions);
    };

    const stripToggle = commonRoot
      ? h("label", { class: "check", style: "margin-top:.55rem" },
        h("input", {
          type: "checkbox",
          onchange: (e) => { stripOuter = !!e.target.checked; paintRestore(); },
        }),
        h("span", {}, `Strip outer folder “${commonRoot}/”`))
      : null;

    paintRestore();
    const body = h("div", { class: "dialog__body" },
      h("h2", { class: "dialog__title" }, `Restore from ${file.name}?`),
      msgEl,
      stripToggle,
      listEl);
    d = host.dialogs.showDialog(h("div", {}, body, actionsEl), { label: "Restore backup", wide: true });
    const choice = await d.done;
    if (!choice) return;

    const planned = items.filter((item) => !item.exists || choice === "overwrite");
    const preflight = preflightBatchPaths(
      planned.map((item) => ({ name: item.name, overwrite: item.exists })),
      host.files.list().map((f) => f.name),
    );
    if (!preflight.ok) {
      host.notify(preflight.errors[0].error, "error");
      return;
    }

    if (choice === "overwrite") {
      const dirtyTargets = planned.filter((item) => item.exists && host.isFileDirty?.(item.name));
      if (dirtyTargets.length) {
        const ok = await host.dialogs.confirm({
          title: `Discard unsaved edits in ${dirtyTargets.length} ${dirtyTargets.length === 1 ? "open tab" : "open tabs"}?`,
          message: `Restoring this backup will replace unsaved edits in ${dirtyTargets.slice(0, 4).map((i) => i.name).join(", ")}${dirtyTargets.length > 4 ? ` and ${dirtyTargets.length - 4} more` : ""}.`,
          confirmLabel: "Discard & restore",
          danger: true,
        });
        if (!ok) return;
      }
    }

    let added = 0, updated = 0;
    try {
      for (const item of planned) {
        if (!item.exists) {
          host.files.create(item.name, item.content);
          added++;
        } else {
          host.files.write(item.name, item.content);
          host.reloadFile?.(item.name);
          updated++;
        }
      }
      const msg = [added ? `${added} added` : null, updated ? `${updated} overwritten` : null].filter(Boolean).join(", ");
      host.notify(msg ? `Restored backup (${msg}).` : "Nothing was changed.", "ok");
    } catch (err) {
      host.notify(err?.message ?? "Couldn't finish restoring the backup.", "error");
    }
  }
  restoreInput?.addEventListener("change", () => {
    const f = restoreInput.files?.[0];
    restoreInput.value = "";
    restoreZipFile(f);
  });
  paintData();

  /* ---- keyboard shortcuts ---- */
  const K = host.shortcuts;
  const keyList = slot("shortcut-list"), keyStatus = slot("shortcut-status");
  const rows = new Map();                          // command id -> { li, kbd, change, clear, error }
  let capturing = null;                            // { id, end }
  let sayTimer = null;
  /** Announces through the polite live region (cleared first so an identical message is still read). */
  const say = (msg) => { keyStatus.textContent = ""; clearTimeout(sayTimer); sayTimer = setTimeout(() => { keyStatus.textContent = msg; }, 30); };

  for (const cmd of K.all()) {
    const kbd = document.createElement("kbd"); kbd.className = "st-key__binding"; kbd.id = `st-key-${cmd.id}`;
    const change = Object.assign(document.createElement("button"), { type: "button", className: "btn btn--small" });
    change.setAttribute("aria-pressed", "false"); change.setAttribute("aria-describedby", kbd.id);
    const clear = Object.assign(document.createElement("button"), { type: "button", className: "btn btn--small btn--ghost", textContent: "Clear" });
    clear.setAttribute("aria-label", `Clear the shortcut for ${cmd.label}`);
    const error = Object.assign(document.createElement("p"), { className: "field__error st-key__error", hidden: true });
    error.setAttribute("role", "alert");
    const text = document.createElement("div"); text.className = "st-row__text";
    const label = Object.assign(document.createElement("div"), { className: "st-row__label", textContent: cmd.label });
    text.append(label);
    if (cmd.hint) text.append(Object.assign(document.createElement("div"), { className: "st-row__desc", textContent: cmd.hint }));
    const controls = document.createElement("div"); controls.className = "st-key__controls";
    controls.append(kbd, change);
    if (cmd.clearable) controls.append(clear);
    const li = document.createElement("li"); li.className = "st-key";
    li.append(text, controls, error);
    keyList.append(li);
    rows.set(cmd.id, { li, kbd, change, clear, error, cmd });

    change.addEventListener("click", () => {
      if (capturing?.id === cmd.id) {
        stopCapture();
        say(`Cancelled changing the shortcut for ${cmd.label}.`);
        return;
      }
      startCapture(cmd.id);
    });
    change.addEventListener("blur", () => { if (capturing?.id === cmd.id) { stopCapture(); say(`Stopped changing the shortcut for ${cmd.label}.`); } });
    clear.addEventListener("click", () => {
      const res = K.clear(cmd.id);
      if (res.ok) { error.hidden = true; say(`The shortcut for ${cmd.label} was cleared.`); change.focus(); }
      else { error.textContent = res.error; error.hidden = false; say(res.error); }
    });
  }

  const saveShortcutSlot = slot("save-shortcut");
  function paintKeys() {
    if (saveShortcutSlot) {
      const b = K.get("save");
      saveShortcutSlot.textContent = b ? K.label(b) : "Save";
    }
    for (const c of K.all()) {
      const r = rows.get(c.id);
      if (!r) continue;
      const on = capturing?.id === c.id;
      r.kbd.textContent = on ? "Press the new keys…" : c.binding ? c.display : "Not set";
      r.kbd.classList.toggle("is-unset", !c.binding && !on);
      r.kbd.classList.toggle("is-capturing", on);
      r.change.textContent = on ? "Press keys (Esc cancels)" : "Change";
      r.change.setAttribute("aria-pressed", String(on));
      r.change.setAttribute("aria-label", on ? `Press the new keys for ${c.label}. Escape cancels.` : `Change the shortcut for ${c.label}`);
      r.clear.hidden = !c.binding;
    }
  }

  function stopCapture() {
    if (!capturing) return;
    capturing.end();
    capturing = null;
    paintKeys();
  }

  function startCapture(id) {
    stopCapture();
    const r = rows.get(id);
    r.error.hidden = true;
    const end = K.beginCapture((ev) => {
      if (ev.kind === "cancel") {
        stopCapture();
        if (ev.reason === "escape") { r.change.focus(); say(`Cancelled. “${r.cmd.label}” keeps ${K.get(id) ? K.label(K.get(id)) : "no shortcut"}.`); }
        return;
      }
      if (ev.kind === "error") { r.error.textContent = ev.message; r.error.hidden = false; say(`${ev.message} Try another combination, or press Escape to cancel.`); return; }
      const res = K.set(id, ev.binding);
      if (!res.ok) { r.error.textContent = res.error; r.error.hidden = false; say(`${res.error} Try another combination, or press Escape to cancel.`); return; }
      stopCapture();
      r.error.hidden = true;
      r.change.focus();
      say(`“${r.cmd.label}” is now ${K.label(ev.binding)}.`);
    });
    capturing = { id, end };
    paintKeys();
    r.change.focus();
    say(`Press the new keys for ${r.cmd.label}. Escape cancels.`);
  }

  $('[data-act="shortcuts-reset"]').addEventListener("click", () => {
    stopCapture();
    K.reset();
    for (const r of rows.values()) r.error.hidden = true;
    say("All shortcuts were reset to their defaults.");
  });
  paintKeys();

  /* ---- reset ---- */
  root.addEventListener("click", (e) => {
    if (!e.target.closest('[data-act="reset-all"]')) return;
    const names = [...new Set([...root.querySelectorAll("[data-setting]")].map((el) => el.dataset.setting))];   // only what this page shows
    host.dialogs.confirm({ title: "Reset these settings?", message: "Every setting on this page, keyboard shortcuts included, goes back to its default. Your files aren't touched.", confirmLabel: "Reset" })
      .then((ok) => {
        if (!ok) return;
        stopCapture();
        S.reset(names);
        K.reset();
        for (const r of rows.values()) r.error.hidden = true;
        say("All settings and shortcuts were reset to their defaults.");
      });
  });

  /* ---- keep everything in step with the store ---- */
  const repaint = () => { plain.forEach(paintPlain); segs.forEach(paintSeg); paintSize(); };
  const offs = [S.on("*", repaint), host.files.on("changed", paintData), K.on("changed", paintKeys)];
  return {
    onShow() { repaint(); paintKeys(); },
    onHide() { stopCapture(); },
    dispose() { stop(); stopCapture(); clearTimeout(sayTimer); offs.forEach((o) => o()); },
  };
}
