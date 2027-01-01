/* special/settings.js — binds the Settings page to `host.settings` (`wedger.config`) and `host.shortcuts`.
 *
 * Organized around the `general` vs `desktop`/`mobile` partition:
 *   - General settings apply on every device.
 *   - Display & editor settings target whichever profile (`desktop` | `mobile`) is selected in the
 *     switcher; switching profiles edits that profile in `wedger.config` without altering the
 *     current device's live display.
 *   - Text size updates the live DOM immediately at 60fps while debouncing writes to `wedger.config`
 *     (~400 ms) so slider dragging never churns storage or GitHub staging.
 *   - Corrupt JSON in `wedger.config` surfaces a non-destructive error banner with "Open wedger.config".
 */
import { h, fileUri, formatBytes } from "../js/shell/core.js";
import { CONFIG_FILE, isConfigFile } from "../js/shell/paths.js";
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

  const deviceProfile = () => S.deviceProfile ?? "desktop";
  let selectedProfile = deviceProfile();
  let userPickedProfile = false;

  const isProfileScoped = (el) => el.dataset.scope === "profile";
  const readVal = (el) => (isProfileScoped(el) ? S.get(el.dataset.setting, { profile: selectedProfile }) : S.get(el.dataset.setting));
  const writeVal = (el, val, extra = {}) => {
    const opts = isProfileScoped(el) ? { profile: selectedProfile, ...extra } : extra;
    const res = S.set(el.dataset.setting, val, opts);
    if (res?.ok === false && res.error) host.notify(res.error, "error");
    return res;
  };

  /* ---- profile switcher ---- */
  const profileSeg = slot("profile-seg");
  const shortcutsBlock = slot("shortcuts-block");

  function paintProfileSwitcher() {
    const activeDev = deviceProfile();
    profileSeg?.querySelectorAll("[data-profile]").forEach((btn) => {
      const p = btn.dataset.profile;
      btn.setAttribute("aria-pressed", String(p === selectedProfile));
      const tag = btn.querySelector("[data-device-tag]");
      if (tag) tag.hidden = p !== activeDev;
    });
    if (shortcutsBlock) {
      const showKeys = selectedProfile === "desktop";
      if (!showKeys) stopCapture();
      shortcutsBlock.hidden = !showKeys;
    }
  }

  profileSeg?.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-profile]");
    if (!btn) return;
    const next = btn.dataset.profile;
    if (next === selectedProfile) return;
    S.flushConfigWrite?.();
    selectedProfile = next;
    userPickedProfile = true;
    repaintAll();
  });

  /* ---- corrupt config banner & control lock ---- */
  const errorBanner = slot("config-error");
  const errorMsg = slot("config-error-msg");
  const settingControls = [...root.querySelectorAll("[data-setting], [data-setting] button")];

  function paintConfigState() {
    const err = S.configError ?? null;
    if (errorBanner) errorBanner.hidden = !err;
    if (errorMsg) errorMsg.textContent = err ?? "";

    const locked = !!err;
    for (const el of settingControls) {
      if ("disabled" in el) el.disabled = locked;
    }
    for (const act of ["font-dec", "font-inc", "font-reset", "shortcuts-reset"]) {
      const b = $(`[data-act="${act}"]`);
      if (b && locked) b.disabled = true;
    }

    const statusEl = slot("config-status");
    if (statusEl) {
      const isSignedIn = !!host.auth?.user;
      statusEl.replaceChildren(
        isSignedIn ? "Stored in " : "Stored locally in ",
        h("code", {}, CONFIG_FILE),
        isSignedIn ? " · Synced with GitHub" : "",
      );
    }
  }

  /* ---- switches, selects, text inputs ---- */
  const plain = [...root.querySelectorAll("[data-setting]")].filter((el) => !el.classList.contains("seg") && el.type !== "range");
  const paintPlain = (el) => {
    const v = readVal(el);
    if (el.type === "checkbox") el.checked = !!v; else el.value = v ?? "";
  };
  plain.forEach((el) => {
    el.addEventListener("change", () => {
      if (el.type === "checkbox") writeVal(el, el.checked);
      else {
        writeVal(el, el.value.trim());
        el.value = readVal(el) ?? "";
      }
    });
  });

  /* ---- segmented choices ---- */
  const segs = [...root.querySelectorAll(".seg[data-setting]")];
  const paintSeg = (seg) => {
    const cur = readVal(seg);
    seg.querySelectorAll("[data-value]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.value === cur)));
  };
  segs.forEach((seg) => {
    seg.addEventListener("click", (e) => {
      const b = e.target.closest("[data-value]");
      if (b && !b.disabled) writeVal(seg, b.dataset.value);
    });
  });

  /* ---- text size ---- */
  const slider = $('[data-setting="fontSize"]');
  const dec = $('[data-act="font-dec"]'), inc = $('[data-act="font-inc"]'), reset = $('[data-act="font-reset"]');
  const preview = slot("font-preview");

  const fontSchema = () => S.schema("fontSize", { profile: selectedProfile }) ?? { min: 11, max: 20, default: selectedProfile === "mobile" ? 15 : 14 };

  function paintMarks() {
    const { min, max, default: def } = fontSchema();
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
  }

  const scroller = root.closest(".view");
  /** Applies a size and, if editing the active device's profile, compensates vertical scroll drift. */
  const setSize = (px, { debounceWrite = false } = {}) => {
    const affectsLive = selectedProfile === deviceProfile();
    const before = affectsLive ? slider.getBoundingClientRect().top : 0;
    const res = S.set("fontSize", px, { profile: selectedProfile, debounceWrite });
    if (res?.ok === false && res.error) { host.notify(res.error, "error"); return; }
    if (affectsLive && scroller) {
      const drift = slider.getBoundingClientRect().top - before;
      if (drift) scroller.scrollTop += drift;
    }
  };

  const showSize = (px) => {
    const { min, max, default: def } = fontSchema();
    const locked = !!S.configError;
    slot("font-value").textContent = `${px} px`;
    slider.value = px;
    slider.setAttribute("aria-valuetext", `${px} pixels${px === def ? ", the default" : ""}`);
    dec.disabled = locked || px <= min;
    inc.disabled = locked || px >= max;
    reset.disabled = locked || px === def;
    if (preview) {
      if (selectedProfile === deviceProfile()) preview.style.removeProperty("font-size");
      else preview.style.fontSize = `${px}px`;
    }
  };
  const paintSize = () => {
    paintMarks();
    showSize(S.get("fontSize", { profile: selectedProfile }));
  };

  // Live 60fps DOM updates while dragging; debounce persistence (~400ms), flushing immediately on commit.
  slider.addEventListener("input", () => setSize(Number(slider.value), { debounceWrite: true }));
  slider.addEventListener("change", () => {
    setSize(Number(slider.value), { debounceWrite: false });
    S.flushConfigWrite?.();
  });
  reset.addEventListener("click", () => setSize(fontSchema().default, { debounceWrite: false }));

  // A− / A+ : press once to step, press and hold to keep going. Keyboard (Enter/Space) arrives as a click with detail 0.
  let delay = null, repeat = null;
  const stop = () => {
    const wasActive = delay != null || repeat != null;
    clearTimeout(delay); clearInterval(repeat); delay = repeat = null;
    window.removeEventListener("pointerup", stop);
    window.removeEventListener("pointercancel", stop);
    if (wasActive) S.flushConfigWrite?.();
  };
  const step = (dir, { debounceWrite = false } = {}) => {
    const { min, max } = fontSchema();
    const cur = S.get("fontSize", { profile: selectedProfile });
    const next = Math.min(max, Math.max(min, cur + dir));
    if (next === cur) { stop(); return; }
    setSize(next, { debounceWrite });
  };
  for (const [btn, dir] of [[dec, -1], [inc, 1]]) {
    btn.addEventListener("pointerdown", (e) => {
      if (e.button !== 0 || btn.disabled) return;
      stop();
      step(dir, { debounceWrite: true });
      if (btn.disabled) { S.flushConfigWrite?.(); return; }
      window.addEventListener("pointerup", stop, { once: true });
      window.addEventListener("pointercancel", stop, { once: true });
      delay = setTimeout(() => { repeat = setInterval(() => step(dir, { debounceWrite: true }), 90); }, 380);
    });
    for (const ev of ["pointerup", "pointerleave", "pointercancel", "blur"]) btn.addEventListener(ev, stop);
    btn.addEventListener("click", (e) => { if (e.detail === 0) step(dir, { debounceWrite: false }); });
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
        warnEl.textContent = `Storage ${pct}% full (${formatBytes(used)}). Back up or remove large files.`;
      }
    }
  }
  backupBtn.addEventListener("click", async () => {
    S.flushConfigWrite?.();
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
      const norm = normalizeImportPath(entry.path || entry.name, { allowConfigFile: true });
      if (!norm) { skipped.push(entry.path || entry.name); continue; }
      rawItems.push({ rawName: norm.name, content: dec.decode(entry.data), size: entry.data.byteLength });
    }
    if (!rawItems.length) {
      host.notify("No supported files (.journal, .hledger, .prices, .timeclock, .timedot, .csv, .rules, wedger.config) were found in that .zip.", "warn");
      return;
    }

    const commonRoot = detectCommonRootFolder(rawItems.map((x) => x.rawName));
    let stripOuter = false;
    const computeItems = () => {
      const seen = new Set();
      const out = [];
      for (const r of rawItems) {
        const base = stripOuter && commonRoot ? stripRootFolder(r.rawName, commonRoot) : r.rawName;
        // Nested `subdir/wedger.config` is not a valid config path; skip unless stripped to workspace root.
        if (base.toLowerCase().endsWith(`/${CONFIG_FILE}`)) continue;
        const name = isConfigFile(base) ? CONFIG_FILE : uniqueImportName(base, (cand) => seen.has(cand));
        if (seen.has(name)) continue;
        seen.add(name);
        out.push({ name, content: r.content, size: r.size, exists: host.files.exists(name) });
      }
      return out;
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
      host.files.folders?.() ?? [],
      { allowConfigFile: true },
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
          if (isConfigFile(item.name)) host.files.create(CONFIG_FILE, item.content, { internal: true, markSeen: false });
          else host.files.create(item.name, item.content);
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
    const locked = !!S.configError;
    if (saveShortcutSlot) {
      const b = K.get("save");
      saveShortcutSlot.textContent = b ? K.label(b) : "Save";
    }
    const resetKeysBtn = $('[data-act="shortcuts-reset"]');
    if (resetKeysBtn) resetKeysBtn.disabled = locked;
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
      r.change.disabled = locked;
      r.clear.hidden = !c.binding;
      r.clear.disabled = locked;
    }
  }

  function stopCapture() {
    if (!capturing) return;
    capturing.end();
    capturing = null;
    paintKeys();
  }

  function startCapture(id) {
    if (S.configError) return;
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
    const res = K.reset();
    if (res?.ok === false && res.error) { host.notify(res.error, "error"); return; }
    for (const r of rows.values()) r.error.hidden = true;
    say("All shortcuts were reset to their defaults.");
  });

  /* ---- config actions & resets ---- */
  root.addEventListener("click", (e) => {
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (!act) return;

    if (act === "open-config") {
      S.flushConfigWrite?.();
      host.open(fileUri(CONFIG_FILE));
      return;
    }

    if (act === "reset-desktop") {
      host.dialogs.confirm({
        title: "Reset Desktop settings?",
        message: "Desktop display, editor, and keyboard shortcuts will return to their defaults in wedger.config. General and Mobile settings stay untouched.",
        confirmLabel: "Reset Desktop",
      }).then((ok) => {
        if (!ok) return;
        stopCapture();
        S.resetProfile?.("desktop");
        for (const r of rows.values()) r.error.hidden = true;
        say("Desktop settings and shortcuts were reset to their defaults.");
      });
      return;
    }

    if (act === "reset-mobile") {
      host.dialogs.confirm({
        title: "Reset Mobile settings?",
        message: "Mobile text size, default view, and line numbers will return to their defaults in wedger.config. General and Desktop settings stay untouched.",
        confirmLabel: "Reset Mobile",
      }).then((ok) => {
        if (!ok) return;
        S.resetProfile?.("mobile");
        say("Mobile settings were reset to their defaults.");
      });
      return;
    }

    if (act === "reset-all") {
      const corruptNote = S.configError ? " This will overwrite your invalid wedger.config with clean defaults." : "";
      host.dialogs.confirm({
        title: "Reset all settings?",
        message: `General, Desktop, Mobile settings, and keyboard shortcuts will return to their defaults in wedger.config.${corruptNote} Your accounting files aren't touched.`,
        confirmLabel: "Reset all",
      }).then((ok) => {
        if (!ok) return;
        stopCapture();
        if (typeof S.resetAll === "function") S.resetAll();
        else {
          const names = [...new Set([...root.querySelectorAll("[data-setting]")].map((el) => el.dataset.setting))];
          S.reset(names);
          K.reset();
        }
        for (const r of rows.values()) r.error.hidden = true;
        say("All settings and shortcuts were reset to their defaults.");
      });
    }
  });

  /* ---- keep everything in step with the store ---- */
  function repaintAll() {
    paintProfileSwitcher();
    paintConfigState();
    plain.forEach(paintPlain);
    segs.forEach(paintSeg);
    paintSize();
    paintKeys();
  }
  repaintAll();

  const offs = [
    S.on("*", repaintAll),
    S.on("profile", () => {
      if (!userPickedProfile) selectedProfile = deviceProfile();
      repaintAll();
    }),
    host.files.on("changed", paintData),
    host.auth?.on?.("changed", paintConfigState),
    K.on("changed", paintKeys),
  ].filter(Boolean);

  return {
    onShow() { repaintAll(); paintData(); },
    onHide() { stop(); stopCapture(); S.flushConfigWrite?.(); },
    dispose() { stop(); stopCapture(); S.flushConfigWrite?.(); clearTimeout(sayTimer); offs.forEach((o) => o()); },
  };
}
