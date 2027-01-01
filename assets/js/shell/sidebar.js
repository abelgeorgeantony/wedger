/* sidebar.js — VS Code Explorer-style file tree:
 *   - Header controls: New file (in selected folder or root), New folder (inline), Import, Collapse all folders
 *   - Inline folder creation and inline rename (with F2 support and automatic include-reference updates)
 *   - Drag-and-drop files & folders across folders and back to root (with spring-open hover)
 *   - Tactile "Move to…" folder picker in every file & folder menu (for touch/mobile & keyboard users)
 *   - Folder hover quick-actions (+ file, + subfolder, ⋮ menu) and right-click context menus everywhere
 */
import { h, icon, fileUri, parseUri, extOf } from "./core.js";
import { bindShortcutHints } from "./keyboard-shortcuts.js";
import { fileIconEl } from "./file-icons.js";
import {
  buildFileTree,
  parentFolders,
  dirname,
  basename,
  joinPath,
  isConfigFile,
  validateSegmentName,
  validateFolderPath,
} from "./paths.js";

const COLLAPSED_KEY_PREFIX = "wedger_collapsed_folders_";

export function initSidebar({ host, editors }) {
  const $ = (id) => document.getElementById(id);
  const list = $("files-list");
  const toggle = $("files-dropdown-btn");
  const newFileBtn = $("new-file-btn");
  const newFolderBtn = $("new-folder-btn");
  const collapseAllBtn = $("collapse-folders-btn");
  const isMobile = () => window.matchMedia("(max-width: 720px)").matches;
  const hideOnMobile = () => { if (isMobile()) setHidden(true); };

  /* ---------- collapsed folder state & active folder selection ---------- */
  const workspaceKey = () => {
    const r = host.auth.repo;
    return r ? `gh_${r.fullName}@${r.branch}${r.folder ? `/${r.folder}` : ""}` : "guest";
  };
  let collapsedKey = "";
  let collapsedFolders = new Set();
  let selectedFolder = "";       // "" = workspace root; non-empty = last focused folder in the sidebar
  let lastActiveUri = null;      // tracks tab changes so switching files syncs selectedFolder without overriding folder clicks
  // Inline input state:
  //   { kind: "new-folder", parent: string }
  //   | { kind: "rename-file", path: string }
  //   | { kind: "rename-folder", path: string }
  let inlineEdit = null;

  /* ---------- drag & drop state ---------- */
  let drag = null;               // { kind: "file" | "folder", path: string }
  let springTimer = null;
  let springFolder = null;

  const clearSpring = () => {
    if (springTimer) { clearTimeout(springTimer); springTimer = null; }
    springFolder = null;
  };
  const clearDropClasses = () => {
    list.classList.remove("is-drop-root");
    list.querySelectorAll(".is-drop-target").forEach((el) => el.classList.remove("is-drop-target"));
  };
  const endDrag = () => {
    drag = null;
    clearSpring();
    clearDropClasses();
    list.querySelectorAll(".is-dragging").forEach((el) => el.classList.remove("is-dragging"));
  };

  function canDropInto(dragItem, targetFolder) {
    if (!dragItem) return false;
    if (dragItem.kind === "file") {
      return dirname(dragItem.path) !== targetFolder;
    }
    if (dragItem.kind === "folder") {
      if (dirname(dragItem.path) === targetFolder) return false;
      if (targetFolder === dragItem.path || targetFolder.startsWith(`${dragItem.path}/`)) return false;
      return true;
    }
    return false;
  }

  async function executeDrop(dragItem, targetFolder) {
    if (!canDropInto(dragItem, targetFolder)) return;
    if (targetFolder) {
      collapsedFolders.delete(targetFolder);
      saveCollapsed();
    }
    if (dragItem.kind === "file") {
      await host.actions.moveFile?.(dragItem.path, targetFolder);
    } else {
      await host.actions.moveFolder?.(dragItem.path, targetFolder);
    }
  }

  function loadCollapsed() {
    const k = `${COLLAPSED_KEY_PREFIX}${workspaceKey()}`;
    if (k === collapsedKey) return;
    collapsedKey = k;
    try {
      const raw = localStorage.getItem(k);
      const parsed = raw ? JSON.parse(raw) : [];
      collapsedFolders = new Set(Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : []);
    } catch {
      collapsedFolders = new Set();
    }
  }
  function saveCollapsed() {
    if (!collapsedKey) return;
    try {
      if (collapsedFolders.size) localStorage.setItem(collapsedKey, JSON.stringify([...collapsedFolders]));
      else localStorage.removeItem(collapsedKey);
    } catch { /* ignore */ }
  }

  function ensureFilesListVisible() {
    if (list.hidden) {
      toggle.setAttribute("aria-expanded", "true");
      list.hidden = false;
    }
  }

  /* ---------- inline new folder / inline rename ---------- */
  function startNewFolder(parent = "") {
    ensureFilesListVisible();
    if (parent) {
      for (const anc of [...parentFolders(parent), parent]) collapsedFolders.delete(anc);
      saveCollapsed();
    }
    selectedFolder = parent;
    inlineEdit = { kind: "new-folder", parent };
    renderList();
  }

  function startInlineRename(kind, path) {
    ensureFilesListVisible();
    inlineEdit = { kind, path };
    renderList();
  }

  function buildInlineRow(spec, depth, { tag = "li" } = {}) {
    const isFile = spec.kind === "rename-file";
    const isNewFolder = spec.kind === "new-folder";
    const initial = isNewFolder ? "" : basename(spec.path);
    const parent = isNewFolder ? spec.parent : dirname(spec.path);
    const existingExt = isFile ? extOf(spec.path) : "";

    const input = h("input", {
      type: "text",
      class: "sidebar__inline-input",
      value: initial,
      placeholder: isNewFolder ? "Folder name" : "Name",
      autocomplete: "off",
      spellcheck: "false",
      "aria-label": isNewFolder ? "New folder name" : isFile ? "Rename file" : "Rename folder",
    });
    const errEl = h("div", { class: "sidebar__inline-err", role: "alert", hidden: true });

    const validate = (raw) => {
      const trimmed = String(raw ?? "").trim();
      if (!trimmed) return isNewFolder ? "Folder name cannot be empty." : "Name cannot be empty.";
      if (isFile) {
        if (/[\\/]/.test(trimmed)) return "Filename cannot contain slashes.";
        const base = host.files.normalize(trimmed, existingExt);
        const segErr = validateSegmentName(base, "Filename");
        if (segErr) return segErr;
        return host.files.validateName(joinPath(parent, base), { ignore: spec.path });
      }
      const segErr = validateSegmentName(trimmed, "Folder name", { isFolder: true });
      if (segErr) return segErr;
      const target = joinPath(parent, trimmed);
      if (spec.kind === "rename-folder" && target === spec.path) return null;
      const existingPaths = host.files.list().map((f) => f.name);
      const existingFolders = host.files.folders?.() ?? [];
      return validateFolderPath(target, {
        allowEmpty: false,
        ignore: spec.kind === "rename-folder" ? spec.path : null,
        existingPaths,
        existingFolders,
      });
    };

    const showErr = (msg) => {
      errEl.textContent = msg ?? "";
      errEl.hidden = !msg;
      input.toggleAttribute("aria-invalid", !!msg);
    };

    let finished = false;
    const cancel = () => {
      if (finished) return;
      finished = true;
      inlineEdit = null;
      deferredRepaint = false;
      lastKey = keyOf();
      renderList();
    };

    const commit = async () => {
      if (finished) return;
      const trimmed = input.value.trim();
      if (!trimmed) { cancel(); return; }
      const err = validate(trimmed);
      if (err) { showErr(err); input.focus(); return; }
      finished = true;
      inlineEdit = null;
      deferredRepaint = false;

      if (isNewFolder) {
        const target = joinPath(parent, trimmed);
        try {
          host.files.createFolder(target);
          selectedFolder = target;
          collapsedFolders.delete(target);
          saveCollapsed();
        } catch (e) {
          host.notify(e?.message ?? "Couldn't create folder.", "error");
        }
        lastKey = keyOf();
        renderList();
        return;
      }
      if (isFile) {
        const base = host.files.normalize(trimmed, existingExt);
        const dest = joinPath(parent, base);
        lastKey = keyOf();
        renderList();
        if (dest !== spec.path) await host.actions.renameTo?.(spec.path, dest);
        return;
      }
      // rename-folder
      const dest = joinPath(parent, trimmed);
      lastKey = keyOf();
      renderList();
      if (dest !== spec.path) {
        const moved = await host.actions.renameFolderTo?.(spec.path, dest);
        if (moved && selectedFolder === spec.path) selectedFolder = moved;
      }
    };

    input.addEventListener("input", () => {
      const v = input.value.trim();
      showErr(v ? validate(v) : null);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") { e.preventDefault(); e.stopPropagation(); commit(); }
      else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancel(); }
    });
    input.addEventListener("blur", () => {
      if (finished || !input.isConnected || !inlineEdit) return;
      // On blur: commit if changed & valid, otherwise cancel quietly (VS Code Explorer behavior).
      const trimmed = input.value.trim();
      if (!trimmed || trimmed === initial) { cancel(); return; }
      if (!validate(trimmed)) commit();
      else cancel();
    });

    queueMicrotask(() => {
      input.focus();
      if (isFile && existingExt && initial.endsWith(existingExt)) {
        input.setSelectionRange(0, initial.length - existingExt.length);
      } else {
        input.select();
      }
    });

    const iconNode = isFile ? fileIconEl(spec.path) : icon("folder");
    return h(tag, { class: "sidebar__inline-row", style: depth ? `--depth:${depth}` : null },
      h("div", { class: "sidebar__inline-box" }, iconNode, input),
      errEl);
  }

  /* ---------- file tree ---------- */
  function folderHasProblem(node) {
    for (const c of node.children) {
      if (c.type === "folder") {
        if (folderHasProblem(c)) return true;
      } else {
        const st = host.sync.statusOf(c.path);
        if (st === "error" || st === "conflict") return true;
      }
    }
    return false;
  }

  function fileItem(node, depth = 0) {
    const name = node.path;
    const isProtected = isConfigFile(name);
    if (!isProtected && inlineEdit?.kind === "rename-file" && inlineEdit.path === name) {
      return buildInlineRow(inlineEdit, depth);
    }
    const display = node.name;
    const uri = fileUri(name);
    const st = host.sync.statusOf(name);
    const failed = st === "error" || st === "conflict";
    const li = h("li", {
      class: "sidebar__file",
      dataset: { name },
      draggable: isProtected ? "false" : "true",
      style: depth ? `--depth:${depth}` : null,
      oncontextmenu: (e) => { e.preventDefault(); e.stopPropagation(); openMenu(name, { x: e.clientX, y: e.clientY }); },
      ondragstart: (e) => {
        if (isProtected) { e.preventDefault(); return; }
        e.stopPropagation();
        drag = { kind: "file", path: name };
        li.classList.add("is-dragging");
        e.dataTransfer?.setData("text/plain", name);
        if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
      },
      ondragend: () => endDrag(),
    },
      h("button", {
        class: "sidebar__row",
        type: "button",
        dataset: { uri },
        title: name,
        onclick: () => {
          selectedFolder = dirname(name);
          paintSelectedFolder();
          host.open(uri);
          hideOnMobile();
        },
        onkeydown: (e) => {
          if (e.key === "F2" && !isProtected) { e.preventDefault(); startInlineRename("rename-file", name); }
        },
      },
        fileIconEl(name),
        h("span", { class: "sidebar__row-name" }, display)),
      // Only problems get a marker. A healthy file shows nothing.
      failed && h("span", { class: "sidebar__flag", role: "img", title: host.sync.errorOf(name) ?? "Sync issue", "aria-label": st === "conflict" ? "Sync conflict" : "Sync failed" }, icon("warning")),
      h("button", {
        class: "icon-btn sidebar__file-menu", type: "button", "aria-label": `Actions for ${name}`, "aria-haspopup": "menu",
        onclick: (e) => { e.stopPropagation(); openMenu(name, e.currentTarget); },
      }, icon("dots")));
    return li;
  }

  function folderItem(node, depth = 0) {
    const isCollapsed = collapsedFolders.has(node.path);
    const failed = isCollapsed && folderHasProblem(node);
    const isRenaming = inlineEdit?.kind === "rename-folder" && inlineEdit.path === node.path;
    const creatingHere = inlineEdit?.kind === "new-folder" && inlineEdit.parent === node.path;

    const childEls = [];
    if (creatingHere) childEls.push(buildInlineRow(inlineEdit, depth + 1));
    for (const child of node.children) {
      childEls.push(child.type === "folder" ? folderItem(child, depth + 1) : fileItem(child, depth + 1));
    }
    const childrenList = h("ul", {
      class: "sidebar__tree",
      style: `--guide-depth:${depth}`,
      hidden: isCollapsed && !creatingHere,
    }, ...childEls);

    let head;
    if (isRenaming) {
      head = h("div", { class: "sidebar__folder-head" }, buildInlineRow(inlineEdit, depth, { tag: "div" }));
    } else {
      const rowBtn = h("button", {
        class: `sidebar__row sidebar__folder-row${selectedFolder === node.path ? " is-selected-folder" : ""}`,
        type: "button",
        dataset: { folder: node.path },
        "aria-expanded": String(!isCollapsed),
        title: `${node.path}/`,
        onclick: () => {
          selectedFolder = node.path;
          if (collapsedFolders.has(node.path)) collapsedFolders.delete(node.path);
          else collapsedFolders.add(node.path);
          saveCollapsed();
          renderList();
        },
        onkeydown: (e) => {
          if (e.key === "F2") { e.preventDefault(); startInlineRename("rename-folder", node.path); }
        },
      },
        h("span", { class: "icon icon--chevron sidebar__folder-chev", "aria-hidden": "true" }),
        icon("folder"),
        h("span", { class: "sidebar__row-name" }, node.name));

      const quickActions = h("div", { class: "sidebar__folder-actions" },
        h("button", {
          class: "icon-btn sidebar__folder-quick", type: "button",
          title: `New file in ${node.name}/`, "aria-label": `New file in ${node.path}`,
          onclick: (e) => { e.stopPropagation(); host.actions.newFile({ folder: node.path }); hideOnMobile(); },
        }, icon("new-file")),
        h("button", {
          class: "icon-btn sidebar__folder-quick", type: "button",
          title: `New subfolder in ${node.name}/`, "aria-label": `New subfolder in ${node.path}`,
          onclick: (e) => { e.stopPropagation(); startNewFolder(node.path); },
        }, icon("new-folder")),
        h("button", {
          class: "icon-btn", type: "button",
          "aria-label": `Actions for folder ${node.path}`, "aria-haspopup": "menu",
          onclick: (e) => { e.stopPropagation(); openFolderMenu(node.path, e.currentTarget); },
        }, icon("dots")));

      head = h("div", {
        class: "sidebar__folder-head",
        draggable: "true",
        style: depth ? `--depth:${depth}` : null,
        oncontextmenu: (e) => { e.preventDefault(); e.stopPropagation(); openFolderMenu(node.path, { x: e.clientX, y: e.clientY }); },
        ondragstart: (e) => {
          e.stopPropagation();
          drag = { kind: "folder", path: node.path };
          head.classList.add("is-dragging");
          e.dataTransfer?.setData("text/plain", node.path);
          if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
        },
        ondragend: () => endDrag(),
      },
        rowBtn,
        failed && h("span", { class: "sidebar__flag", role: "img", title: "Contains a file with a sync issue", "aria-label": "Contains sync issue" }, icon("warning")),
        quickActions);
    }

    const folderLi = h("li", {
      class: "sidebar__folder",
      dataset: { folder: node.path },
      ondragover: (e) => {
        if (!canDropInto(drag, node.path)) return;
        e.preventDefault();
        e.stopPropagation();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
        clearDropClasses();
        folderLi.classList.add("is-drop-target");
        if (collapsedFolders.has(node.path) && springFolder !== node.path) {
          clearSpring();
          springFolder = node.path;
          springTimer = setTimeout(() => {
            collapsedFolders.delete(node.path);
            saveCollapsed();
            renderList();
          }, 500);
        }
      },
      ondragleave: (e) => {
        if (!folderLi.contains(e.relatedTarget)) {
          folderLi.classList.remove("is-drop-target");
          if (springFolder === node.path) clearSpring();
        }
      },
      ondrop: (e) => {
        if (!canDropInto(drag, node.path)) return;
        e.preventDefault();
        e.stopPropagation();
        const item = drag;
        endDrag();
        executeDrop(item, node.path);
      },
    }, head, childrenList);

    return folderLi;
  }

  function openMenu(name, anchor) {
    if (isConfigFile(name)) {
      host.dialogs.menu(anchor, [
        { label: "Open", onSelect: () => { host.open(fileUri(name)); hideOnMobile(); } },
        { label: "Download", onSelect: () => host.actions.export(name) },
      ]);
      return;
    }
    host.dialogs.menu(anchor, [
      { label: "Open", onSelect: () => { host.open(fileUri(name)); hideOnMobile(); } },
      { label: "Rename", onSelect: () => startInlineRename("rename-file", name) },
      { label: "Move to…", onSelect: () => host.actions.moveFileDialog?.(name) },
      { label: "Duplicate", onSelect: () => { if (host.actions.duplicate(name)) hideOnMobile(); } },
      { label: "Download", onSelect: () => host.actions.export(name) },
      { separator: true },
      { label: "Delete", danger: true, onSelect: () => host.actions.remove(name) },
    ]);
  }

  function openFolderMenu(folderPath, anchor) {
    host.dialogs.menu(anchor, [
      { label: "New file…", onSelect: () => { host.actions.newFile({ folder: folderPath }); hideOnMobile(); } },
      { label: "New subfolder…", onSelect: () => startNewFolder(folderPath) },
      { separator: true },
      { label: "Rename", onSelect: () => startInlineRename("rename-folder", folderPath) },
      { label: "Move to…", onSelect: () => host.actions.moveFolderDialog?.(folderPath) },
      { separator: true },
      { label: "Delete folder…", danger: true, onSelect: () => host.actions.removeFolder(folderPath) },
    ]);
  }

  function statusRow(hasEntries) {
    const { loading, loadError } = host.sync;
    if (loading) {
      return h("li", { class: "sidebar__files-status", role: "status" },
        h("span", { class: "spinner spinner--inline", "aria-hidden": "true" }),
        hasEntries ? "Syncing with GitHub…" : "Loading your files from GitHub…");
    }
    if (loadError) {
      return h("li", { class: "sidebar__files-status sidebar__files-status--error", role: "alert" },
        icon("warning"),
        h("span", {}, loadError),
        h("button", { class: "btn btn--small btn--ghost", type: "button", onclick: () => host.sync.syncAll() }, "Retry"));
    }
    return null;
  }

  function paintSelectedFolder() {
    list.querySelectorAll(".sidebar__folder-row").forEach((b) => {
      b.classList.toggle("is-selected-folder", b.dataset.folder === selectedFolder);
    });
  }

  function renderList() {
    loadCollapsed();
    const files = host.files.list();
    const folders = host.files.folders?.() ?? [];
    if (selectedFolder && !folders.includes(selectedFolder)) selectedFolder = "";
    if (collapseAllBtn) collapseAllBtn.hidden = folders.length === 0;

    const status = statusRow(files.length > 0 || folders.length > 0);
    const tree = buildFileTree(files, folders);
    const rows = [];
    if (inlineEdit?.kind === "new-folder" && inlineEdit.parent === "") {
      rows.push(buildInlineRow(inlineEdit, 0));
    }
    if (tree.length) {
      for (const node of tree) {
        rows.push(node.type === "folder" ? folderItem(node, 0) : fileItem(node, 0));
      }
    } else if (!rows.length && !status) {
      rows.push(h("li", { class: "sidebar__files-empty" }, "No files yet."));
    }
    list.replaceChildren(...[status, ...rows].filter(Boolean));
    markActive();
  }

  function markActive() {
    const uri = editors.active?.uri ?? null;
    if (uri !== lastActiveUri) {
      lastActiveUri = uri;
      if (uri) {
        const parsed = parseUri(uri);
        selectedFolder = parsed.scheme === "file" ? dirname(parsed.path) : "";
      } else {
        selectedFolder = "";
      }
      paintSelectedFolder();
    }
    // Auto-expand ancestor folders if the active file is nested inside a collapsed folder.
    if (uri) {
      const parsed = parseUri(uri);
      if (parsed.scheme === "file" && parsed.path.includes("/")) {
        let expandedAny = false;
        for (const ancestor of parentFolders(parsed.path)) {
          if (collapsedFolders.delete(ancestor)) expandedAny = true;
        }
        if (expandedAny) {
          saveCollapsed();
          renderList();
          return;
        }
      }
    }
    document.querySelectorAll("#sidebar-left .sidebar__row[data-uri]").forEach((b) => {
      const on = b.dataset.uri === uri;
      b.classList.toggle("is-active", on);
      if (on) b.setAttribute("aria-current", "true"); else b.removeAttribute("aria-current");
    });
  }

  /* ---------- header controls & root drop zone ---------- */
  const sectionHead = toggle.closest(".sidebar__section-head");
  function toggleFiles() {
    const open = toggle.getAttribute("aria-expanded") !== "false";
    toggle.setAttribute("aria-expanded", String(!open));
    list.hidden = open;
  }
  toggle.addEventListener("click", toggleFiles);
  sectionHead.addEventListener("click", (e) => {
    if (e.target.closest("button")) return;
    selectedFolder = "";
    paintSelectedFolder();
    toggleFiles();
  });

  // New file creates inside the selected folder (if any), active file's folder, or root.
  newFileBtn?.addEventListener("click", () => {
    host.actions.newFile();
    hideOnMobile();
  });
  newFolderBtn?.addEventListener("click", () => startNewFolder(selectedFolder));
  collapseAllBtn?.addEventListener("click", () => {
    const folders = host.files.folders?.() ?? [];
    for (const f of folders) collapsedFolders.add(f);
    selectedFolder = "";
    saveCollapsed();
    renderList();
  });

  // Clicking empty background of #files-list (or the sidebar nav) selects workspace root; right-click opens root menu.
  const nav = list.closest(".sidebar__nav");
  const clearSelectionIfEmpty = (e) => {
    if (e.target === list || e.target === nav) {
      selectedFolder = "";
      paintSelectedFolder();
    }
  };
  list.addEventListener("click", clearSelectionIfEmpty);
  nav?.addEventListener("click", clearSelectionIfEmpty);
  list.addEventListener("contextmenu", (e) => {
    if (e.target !== list) return;
    e.preventDefault();
    selectedFolder = "";
    paintSelectedFolder();
    host.dialogs.menu({ x: e.clientX, y: e.clientY }, [
      { label: "New file…", onSelect: () => { host.actions.newFile({ folder: "" }); hideOnMobile(); } },
      { label: "New folder…", onSelect: () => startNewFolder("") },
    ]);
  });

  // Root drop zone: drop onto #files-list background or the Files header to move a nested item back to root.
  const bindRootDrop = (el) => {
    if (!el) return;
    el.addEventListener("dragover", (e) => {
      if (!canDropInto(drag, "")) return;
      // Ignore if hovering over a specific folder (folder's own dragover stops propagation).
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
      clearDropClasses();
      clearSpring();
      list.classList.add("is-drop-root");
    });
    el.addEventListener("dragleave", (e) => {
      if (!el.contains(e.relatedTarget)) list.classList.remove("is-drop-root");
    });
    el.addEventListener("drop", (e) => {
      if (!canDropInto(drag, "")) return;
      e.preventDefault();
      const item = drag;
      endDrag();
      executeDrop(item, "");
    });
  };
  bindRootDrop(list);
  bindRootDrop(sectionHead);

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
  // The list only needs repainting when names, folders, or sync problems change, not on every keystroke-save.
  let lastKey = "";
  let deferredRepaint = false;
  const keyOf = () =>
    host.files.list().map((f) => `${f.name}:${host.sync.statusOf(f.name)}:${host.sync.errorOf(f.name) ?? ""}`).join("|")
    + `@${(host.files.folders?.() ?? []).join(",")}`
    + `#${host.sync.loading}|${host.sync.loadError ?? ""}`;
  const isInlineEditTargetValid = () => {
    if (!inlineEdit) return false;
    if (inlineEdit.kind === "rename-file") return host.files.exists(inlineEdit.path);
    if (inlineEdit.kind === "rename-folder") return host.files.folderExists?.(inlineEdit.path) ?? false;
    if (inlineEdit.kind === "new-folder") return !inlineEdit.parent || (host.files.folderExists?.(inlineEdit.parent) ?? false);
    return false;
  };
  const repaintIfNeeded = () => {
    const k = keyOf();
    if (k === lastKey) return;
    if (inlineEdit) {
      if (isInlineEditTargetValid()) {
        deferredRepaint = true;
        return;
      }
      // Target vanished externally (e.g. deleted by remote sync): exit inline edit without committing.
      inlineEdit = null;
      deferredRepaint = false;
    }
    lastKey = k;
    renderList();
  };
  host.files.on("changed", repaintIfNeeded);
  host.sync.on("changed", () => { repaintIfNeeded(); renderFooter(); });
  host.auth.on("changed", () => { lastKey = ""; selectedFolder = ""; inlineEdit = null; deferredRepaint = false; repaintIfNeeded(); renderFooter(); });
  editors.on("activechange", markActive);
  host.bindSidebar?.({
    getSelectedFolder: () => selectedFolder,
    expandFolder: (folder) => {
      if (!folder) return;
      let changed = false;
      for (const anc of [...parentFolders(folder), folder]) {
        if (collapsedFolders.delete(anc)) changed = true;
      }
      if (changed) {
        saveCollapsed();
        renderList();
      }
    },
  });
  lastKey = keyOf();
  renderList();
  renderFooter();
  bindShortcutHints($("sidebar-left"));        // New file / Settings tooltips and aria-keyshortcuts follow the live bindings
}
