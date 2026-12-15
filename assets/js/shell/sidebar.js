/* sidebar.js — the left sidebar: file list, Activity / Reports output entries,
 * account area, settings gear, hide/show. It never renders anything itself:
 * every click is host.open(uri). */
import { h, icon, fileUri } from "./core.js";
import { bindShortcutHints } from "./keyboard-shortcuts.js";
import { fileIconEl } from "./file-icons.js";

export function initSidebar({ host, editors }) {
  const $ = (id) => document.getElementById(id);
  const list = $("files-list");
  const toggle = $("files-dropdown-btn");
  const isMobile = () => window.matchMedia("(max-width: 720px)").matches;
  const hideOnMobile = () => { if (isMobile()) setHidden(true); };

  /* ---------- file list ---------- */
  function fileItem({ name }) {
    const uri = fileUri(name);
    const st = host.sync.statusOf(name);
    const failed = st === "error" || st === "conflict";
    return h("li", { class: "sidebar__file", dataset: { name }, oncontextmenu: (e) => { e.preventDefault(); openMenu(name, { x: e.clientX, y: e.clientY }); } },
      h("button", { class: "sidebar__row", type: "button", dataset: { uri }, title: name, onclick: () => { host.open(uri); hideOnMobile(); } },
        fileIconEl(name),
        h("span", { class: "sidebar__row-name" }, name)),
      // Only problems get a marker. A healthy file shows nothing.
      failed && h("span", { class: "sidebar__flag", role: "img", title: host.sync.errorOf(name) ?? "Sync issue", "aria-label": st === "conflict" ? "Sync conflict" : "Sync failed" }, icon("warning")),
      h("button", {
        class: "icon-btn sidebar__file-menu", type: "button", "aria-label": `Actions for ${name}`, "aria-haspopup": "menu",
        onclick: (e) => openMenu(name, e.currentTarget)
      }, icon("dots")));
  }

  function openMenu(name, anchor) {
    host.dialogs.menu(anchor, [
      { label: "Open", onSelect: () => { host.open(fileUri(name)); hideOnMobile(); } },
      { label: "Rename", onSelect: () => host.actions.rename(name) },
      { label: "Duplicate", onSelect: () => { if (host.actions.duplicate(name)) hideOnMobile(); } },
      { label: "Download", onSelect: () => host.actions.export(name) },
      { separator: true },
      { label: "Delete", danger: true, onSelect: () => host.actions.remove(name) },
    ]);
  }

  function statusRow(hasFiles) {
    const { loading, loadError } = host.sync;
    if (loading) {
      return h("li", { class: "sidebar__files-status", role: "status" },
        h("span", { class: "spinner spinner--inline", "aria-hidden": "true" }),
        hasFiles ? "Syncing with GitHub…" : "Loading your files from GitHub…");
    }
    if (loadError) {
      return h("li", { class: "sidebar__files-status sidebar__files-status--error", role: "alert" },
        icon("warning"),
        h("span", {}, loadError),
        h("button", { class: "btn btn--small btn--ghost", type: "button", onclick: () => host.sync.syncAll() }, "Retry"));
    }
    return null;
  }

  function renderList() {
    const files = host.files.list();
    const status = statusRow(files.length > 0);
    const rows = files.length
      ? files.map(fileItem)
      : status ? [] : [h("li", { class: "sidebar__files-empty" }, "No files yet. Create a file, or import one (a journal, time log or bank CSV).")];
    list.replaceChildren(...[status, ...rows].filter(Boolean));
    markActive();
  }

  function markActive() {
    const uri = editors.active?.uri;
    document.querySelectorAll("#sidebar-left .sidebar__row[data-uri]").forEach((b) => {
      const on = b.dataset.uri === uri;
      b.classList.toggle("is-active", on);
      if (on) b.setAttribute("aria-current", "true"); else b.removeAttribute("aria-current");
    });
  }

  const sectionHead = toggle.closest(".sidebar__section-head");
  function toggleFiles() {
    const open = toggle.getAttribute("aria-expanded") !== "false";
    toggle.setAttribute("aria-expanded", String(!open));
    list.hidden = open;
  }
  // Clicking the Files button toggles normally.
  toggle.addEventListener("click", toggleFiles);
  // Clicking anywhere else on the header row also toggles,
  // except when the click originates inside an action button.
  sectionHead.addEventListener("click", (e) => {
    if (e.target.closest("button")) return;
    toggleFiles();
  });

  /* ---------- entries that open special files ---------- */
  document.querySelectorAll("#sidebar-left [data-open]").forEach((b) =>
    b.addEventListener("click", () => { host.open(b.dataset.open); hideOnMobile(); }));

  /* ---------- footer: account + settings ---------- */
  function renderFooter() {
    const user = host.auth.user;
    $("cloud-sync-btn").hidden = !!user;
    $("user-profile-container").hidden = !user;
    const badge = $("user-sync-badge");
    if (!user) {
      if (badge) badge.hidden = true;
      return;
    }
    const name = user.name || user.email;
    const sub = user.subtitle || user.email;
    $("user-avatar").replaceChildren(user.picture
      ? h("img", { src: user.picture, alt: "", referrerpolicy: "no-referrer" })
      : document.createTextNode(name.charAt(0).toUpperCase()));
    $("user-name").textContent = name;
    $("user-email").textContent = sub;

    const isGh = host.auth.provider === "github";
    const isExpired = isGh && !!host.auth.expired;
    const conflicts = host.sync.conflicts?.length ?? 0;
    const failed = host.files.list().filter((f) => host.sync.statusOf(f.name) === "error").length;
    const pending = host.sync.pending ?? 0;

    let statusHint = "";
    if (badge) {
      badge.classList.remove("sidebar__sync-badge--warn");
      if (isExpired || conflicts > 0 || failed > 0) {
        badge.hidden = false;
        badge.classList.add("sidebar__sync-badge--warn");
        badge.textContent = "!";
        statusHint = isExpired
          ? " · Token expired — click to reconnect"
          : conflicts > 0
            ? ` · ${conflicts} ${conflicts === 1 ? "conflict" : "conflicts"}`
            : ` · ${failed} sync ${failed === 1 ? "error" : "errors"}`;
      } else if (isGh && pending > 0) {
        badge.hidden = false;
        badge.textContent = String(pending);
        statusHint = ` · ${pending} uncommitted ${pending === 1 ? "file" : "files"}`;
      } else {
        badge.hidden = true;
      }
    }
    const accountLabel = `${name} (${sub}, GitHub${statusHint}) — GitHub sync`;
    $("user-avatar-btn").title = accountLabel;
    $("user-avatar-btn").setAttribute("aria-label", accountLabel);
  }
  $("cloud-sync-btn").addEventListener("click", () => { hideOnMobile(); host.auth.signIn(); });
  $("user-avatar-btn").addEventListener("click", () => { host.open("wedger:cloud-sync"); hideOnMobile(); });
  $("settings-btn").addEventListener("click", () => { host.open("wedger:settings"); hideOnMobile(); });

  /* ---------- show / hide ---------- */
  function setHidden(hidden, { moveFocus = false } = {}) {
    document.body.classList.toggle("sidebar-hidden", hidden);
    $("show-sidebar-btn").hidden = !hidden;
    if (moveFocus) {
      (hidden ? $("show-sidebar-btn") : $("slide-btn"))?.focus();
    }
  }
  $("slide-btn").addEventListener("click", () => setHidden(true, { moveFocus: true }));
  $("show-sidebar-btn").addEventListener("click", () => setHidden(false, { moveFocus: true }));
  // tapping the dimmed area on phones closes the slide-over
  $("workbench").addEventListener("click", (e) => {
    if (isMobile() && !document.body.classList.contains("sidebar-hidden") && e.target === $("workbench")) setHidden(true);
  });
  if (isMobile()) setHidden(true);

  /* ---------- wiring ---------- */
  // The list only needs repainting when names or sync problems change, not on every keystroke-save.
  let lastKey = "";
  const keyOf = () =>
    host.files.list().map((f) => `${f.name}:${host.sync.statusOf(f.name)}:${host.sync.errorOf(f.name) ?? ""}`).join("|")
    + `#${host.sync.loading}|${host.sync.loadError ?? ""}`;
  const repaintIfNeeded = () => { const k = keyOf(); if (k !== lastKey) { lastKey = k; renderList(); } };
  host.files.on("changed", repaintIfNeeded);
  host.sync.on("changed", () => { repaintIfNeeded(); renderFooter(); });
  host.auth.on("changed", () => { lastKey = ""; repaintIfNeeded(); renderFooter(); });
  editors.on("activechange", markActive);
  lastKey = keyOf();
  renderList();
  renderFooter();
  bindShortcutHints($("sidebar-left"));        // New file / Settings tooltips and aria-keyshortcuts follow the live bindings
}

