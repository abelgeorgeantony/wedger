/* dialogs/new-file.js — compact, folder-aware New file modal dialog controller.
 *
 * params:
 *   host            Host API (files, open, notify)
 *   folder          optional explicit target folder ("" = workspace root; undefined = auto-detect)
 *   selectedFolder  optional currently selected folder in sidebar
 *   activeUri       optional currently active tab URI
 *   expandFolder    optional callback(folderPath) to expand created/target parent folders in sidebar
 */
import { h, extOf, fileUri, parseUri } from "../js/shell/core.js";
import { fileIconEl, fileIconForName } from "../js/shell/file-icons.js";
import {
  KNOWN_EXTS,
  basename,
  dirname,
  parentFolders,
  normalizeFolderPath,
  suffixedPath,
  validateFolderPath,
  validatePath,
} from "../js/shell/paths.js";

export const PRIMARY_EXTS = [".journal", ".timeclock", ".timedot"];

const isCoarsePointer = () => Boolean(globalThis.matchMedia?.("(pointer: coarse)")?.matches);

/**
 * Deterministic folder pre-selection priority:
 *   1. Explicit `folder` passed by caller (including "" for Workspace root)
 *   2. Currently selected folder in sidebar (including an empty folder)
 *   3. Parent folder of currently active open file tab
 *   4. Workspace root ("")
 */
export function resolveInitialFolder({ explicitFolder, selectedFolder = "", activeUri = null, folders = [] } = {}) {
  const valid = new Set(folders ?? []);
  if (explicitFolder !== undefined && explicitFolder !== null) {
    const clean = normalizeFolderPath(explicitFolder);
    return clean && valid.has(clean) ? clean : "";
  }
  const sel = normalizeFolderPath(selectedFolder);
  if (sel && valid.has(sel)) return sel;
  if (activeUri) {
    const parsed = parseUri(activeUri);
    if (parsed.scheme === "file") {
      const dir = dirname(parsed.path);
      if (dir && valid.has(dir)) return dir;
    }
  }
  return "";
}

/**
 * Resolves raw inline new-folder input against `parentFolder` without silently rewriting malformed separators
 * so `validateFolderPath` can report the exact syntax issue.
 */
export function resolveNewFolderInput({ rawFolder = "", parentFolder = "" } = {}) {
  const trimmed = String(rawFolder ?? "").trim();
  const parent = normalizeFolderPath(parentFolder);
  if (!trimmed) return { empty: true, path: "" };
  if (trimmed.includes("\\") || trimmed.startsWith("/") || trimmed.endsWith("/") || trimmed.includes("//")) {
    const rawPath = trimmed.startsWith("/") ? trimmed : (parent ? `${parent}/${trimmed}` : trimmed);
    return { empty: false, path: rawPath };
  }
  return { empty: false, path: parent ? `${parent}/${trimmed}` : trimmed };
}

/** Computes the default non-colliding file path used when File name is left blank (e.g. "untitled.journal", "2026/untitled-2.journal"). */
export function defaultFilePath({ selectedFolder = "", selectedExt = ".journal", existingPaths = [], existingFolders = [] } = {}) {
  const folder = normalizeFolderPath(selectedFolder);
  const ext = PRIMARY_EXTS.includes(selectedExt) ? selectedExt : ".journal";
  const base = `untitled${ext}`;
  const candidate = folder ? `${folder}/${base}` : base;
  const takenLower = new Set([
    ...(existingPaths ?? []).map((p) => String(p).toLowerCase()),
    ...(existingFolders ?? []).map((f) => String(f).toLowerCase()),
  ]);
  if (!takenLower.has(candidate.toLowerCase())) return candidate;
  return suffixedPath(candidate, "", (p) => takenLower.has(p.toLowerCase()));
}

/**
 * Resolves the user's raw File name input against the selected Folder and Type.
 * - When blank, falls back to `defaultFilePath(...)` so placeholder, preview, and blank submit always match.
 * - Preserves raw syntax errors (`\`, leading/trailing `/`, `//`) for `validatePath` to report clearly.
 * - Appends `selectedExt` unless the basename already ends with a supported Wedger extension
 *   (including power-user escape hatches `.hledger`, `.prices`, `.csv`, `.rules`).
 * - Computes any new intermediate folders that will be created.
 */
export function resolveNewFileInput({
  rawName = "",
  selectedFolder = "",
  selectedExt = ".journal",
  existingPaths = [],
  existingFolders = [],
} = {}) {
  const trimmed = String(rawName ?? "").trim();
  const folder = normalizeFolderPath(selectedFolder);
  const ext = PRIMARY_EXTS.includes(selectedExt) ? selectedExt : ".journal";
  const fallbackPath = defaultFilePath({ selectedFolder: folder, selectedExt: ext, existingPaths, existingFolders });
  const existingLower = new Set((existingFolders ?? []).map((f) => String(f).toLowerCase()));

  if (!trimmed) {
    const newFolders = parentFolders(fallbackPath).filter((f) => !existingLower.has(f.toLowerCase()));
    return {
      empty: true,
      path: fallbackPath,
      placeholder: basename(fallbackPath),
      customExt: null,
      newFolders,
    };
  }

  // Preserve malformed separators so validatePath reports the exact reason instead of silently rewriting.
  if (trimmed.includes("\\") || trimmed.startsWith("/") || trimmed.endsWith("/") || trimmed.includes("//")) {
    const rawPath = trimmed.startsWith("/") ? trimmed : (folder ? `${folder}/${trimmed}` : trimmed);
    return { empty: false, path: rawPath, placeholder: basename(fallbackPath), customExt: null, newFolders: [] };
  }

  const segs = trimmed.split("/");
  const base = segs[segs.length - 1];
  const typedExt = extOf(base);
  const hasKnownExt = KNOWN_EXTS.includes(typedExt);
  const trailingDot = base.endsWith(".");
  const finalBase = (hasKnownExt || trailingDot) ? base : `${base}${ext}`;
  const rel = [...segs.slice(0, -1), finalBase].join("/");
  const path = folder ? `${folder}/${rel}` : rel;
  const customExt = hasKnownExt && typedExt !== ext ? typedExt : null;
  const newFolders = parentFolders(path).filter((f) => !existingLower.has(f.toLowerCase()));

  return { empty: false, path, placeholder: basename(fallbackPath), customExt, newFolders };
}

export function mount({ root, params = {}, close }) {
  const { host, folder, selectedFolder = "", activeUri = null, expandFolder = null } = params;
  const slot = (n) => root.querySelector(`[data-slot="${n}"]`);
  const form = slot("form");
  const folderSelect = root.querySelector("#nf-folder");
  const nameInput = root.querySelector("#nf-name");
  const nameBox = slot("name-box");
  const nameIconEl = slot("name-icon");
  const namePrefixEl = slot("name-prefix");
  const typeGroup = slot("type");
  const typeBtns = [...typeGroup.querySelectorAll("[data-ext]")];
  const previewChipEl = slot("preview-chip");
  const previewIconEl = slot("preview-icon");
  const previewPathEl = slot("preview-path");
  const previewNoteEl = slot("preview-note");
  const errEl = slot("error");
  const submitBtn = slot("submit");

  for (const btn of typeBtns) {
    btn.querySelector('[data-slot="type-icon"]')?.replaceChildren(fileIconEl(`x${btn.dataset.ext}`));
  }

  const toggleFolderBtn = root.querySelector('[data-act="toggle-new-folder"]');
  const folderPanel = slot("new-folder-panel");
  const folderBox = slot("folder-box");
  const folderPrefixEl = slot("folder-prefix");
  const folderInput = root.querySelector("#nf-new-folder-name");
  const folderErrEl = slot("folder-error");
  const createFolderBtn = root.querySelector('[data-act="create-folder"]');
  const cancelFolderBtn = root.querySelector('[data-act="cancel-folder"]');

  let selectedExt = ".journal";
  let shownError = false;
  let shownFolderError = false;
  let newFolderOpen = false;
  let lastIconKey = null;
  let busy = false;

  const localCreatedFolders = new Set();
  const getExistingPaths = () => host?.files?.list?.().map((f) => f.name) ?? [];
  const getFolders = () => {
    const out = new Set(host?.files?.folders?.() ?? []);
    for (const f of localCreatedFolders) {
      out.add(f);
      for (const anc of parentFolders(f)) out.add(anc);
    }
    return [...out].sort((a, b) => a.localeCompare(b));
  };

  function renderFolderOptions(selectedValue) {
    const list = getFolders();
    folderSelect.replaceChildren(
      h("option", { value: "" }, "Workspace root"),
      ...list.map((f) => h("option", { value: f }, `${f}/`)),
    );
    folderSelect.value = list.includes(selectedValue) ? selectedValue : "";
  }

  const initialFolder = resolveInitialFolder({
    explicitFolder: folder,
    selectedFolder,
    activeUri,
    folders: getFolders(),
  });
  renderFolderOptions(initialFolder);

  function validateNewFolderPath(folderPath) {
    if (host?.files?.validateFolder) {
      return host.files.validateFolder(folderPath, { allowEmpty: false, checkCollision: true });
    }
    return validateFolderPath(folderPath, {
      allowEmpty: false,
      existingPaths: getExistingPaths(),
      existingFolders: getFolders(),
    });
  }

  function validateResolved(res) {
    if (host?.files?.validateName) return host.files.validateName(res.path);
    return validatePath(res.path, { existingPaths: getExistingPaths(), existingFolders: getFolders() });
  }

  function showError(msg) {
    shownError = !!msg;
    errEl.textContent = msg ?? "";
    errEl.hidden = !msg;
    nameBox?.classList.toggle("is-invalid", !!msg);
    if (msg) {
      nameInput.setAttribute("aria-invalid", "true");
      nameInput.setAttribute("aria-describedby", errEl.id);
    } else {
      nameInput.removeAttribute("aria-invalid");
      nameInput.removeAttribute("aria-describedby");
    }
  }

  function showFolderError(msg) {
    shownFolderError = !!msg;
    folderErrEl.textContent = msg ?? "";
    folderErrEl.hidden = !msg;
    folderBox?.classList.toggle("is-invalid", !!msg);
    if (msg) {
      folderInput.setAttribute("aria-invalid", "true");
      folderInput.setAttribute("aria-describedby", folderErrEl.id);
    } else {
      folderInput.removeAttribute("aria-invalid");
      folderInput.removeAttribute("aria-describedby");
    }
  }

  function paintPrefix(el, folderPath) {
    if (!el) return;
    if (folderPath) {
      el.textContent = `${folderPath}/`;
      el.title = `${folderPath}/`;
      el.hidden = false;
    } else {
      el.textContent = "";
      el.removeAttribute("title");
      el.hidden = true;
    }
  }

  function pendingFolderState() {
    if (!newFolderOpen) return { empty: true, path: "", error: null };
    const fRes = resolveNewFolderInput({ rawFolder: folderInput.value, parentFolder: folderSelect.value });
    if (fRes.empty) return { empty: true, path: "", error: null };
    return { empty: false, path: fRes.path, error: validateNewFolderPath(fRes.path) };
  }

  function effectiveFolder() {
    const pending = pendingFolderState();
    if (!pending.empty && !pending.error) return pending.path;
    return folderSelect.value;
  }

  function currentResolved() {
    return resolveNewFileInput({
      rawName: nameInput.value,
      selectedFolder: effectiveFolder(),
      selectedExt,
      existingPaths: getExistingPaths(),
      existingFolders: getFolders(),
    });
  }

  function paintPreview() {
    const pending = pendingFolderState();
    paintPrefix(folderPrefixEl, folderSelect.value);

    const targetFolder = effectiveFolder();
    paintPrefix(namePrefixEl, targetFolder);

    const res = currentResolved();
    nameInput.placeholder = res.placeholder;
    nameInput.setAttribute("placeholder", res.placeholder);

    previewPathEl.textContent = res.path;
    previewChipEl?.classList.toggle("is-placeholder", res.empty);

    const iconKey = fileIconForName(res.path).path ?? "__fallback__";
    if (iconKey !== lastIconKey) {
      lastIconKey = iconKey;
      previewIconEl?.replaceChildren(fileIconEl(res.path));
      nameIconEl?.replaceChildren(fileIconEl(res.path));
    }

    if (!pending.error && res.newFolders.length && !validateResolved(res)) {
      previewNoteEl.textContent = res.newFolders.length === 1
        ? `Creates folder ${res.newFolders[0]}/`
        : `Creates ${res.newFolders.length} folders`;
      previewNoteEl.hidden = false;
    } else {
      previewNoteEl.hidden = true;
      previewNoteEl.textContent = "";
    }

    if (shownFolderError) {
      showFolderError(pending.empty ? null : pending.error);
    }
    if (shownError) {
      showError(res.empty ? null : validateResolved(res));
    }
  }

  function openNewFolder() {
    newFolderOpen = true;
    folderPanel.hidden = false;
    toggleFolderBtn?.setAttribute("aria-expanded", "true");
    showFolderError(null);
    paintPreview();
    folderInput.focus();
  }

  function closeNewFolder({ restoreFocus = false } = {}) {
    newFolderOpen = false;
    folderPanel.hidden = true;
    toggleFolderBtn?.setAttribute("aria-expanded", "false");
    folderInput.value = "";
    showFolderError(null);
    paintPreview();
    if (restoreFocus) toggleFolderBtn?.focus();
  }

  function commitNewFolder() {
    const fRes = resolveNewFolderInput({ rawFolder: folderInput.value, parentFolder: folderSelect.value });
    const err = fRes.empty ? "Folder name cannot be empty." : validateNewFolderPath(fRes.path);
    if (err) {
      showFolderError(err);
      folderInput.focus();
      return false;
    }
    try {
      const created = host?.files?.createFolder
        ? host.files.createFolder(fRes.path)
        : normalizeFolderPath(fRes.path);
      localCreatedFolders.add(created);
      renderFolderOptions(created);
      expandFolder?.(created);
      closeNewFolder({ restoreFocus: false });
      if (!isCoarsePointer()) nameInput.focus();
      return true;
    } catch (createErr) {
      showFolderError(createErr?.message ?? "Couldn't create folder.");
      folderInput.focus();
      return false;
    }
  }

  function setExt(next) {
    if (!PRIMARY_EXTS.includes(next)) return;
    selectedExt = next;
    for (const b of typeBtns) b.setAttribute("aria-pressed", String(b.dataset.ext === next));
    paintPreview();
  }

  typeGroup.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-ext]");
    if (btn) setExt(btn.dataset.ext);
  });

  folderSelect.addEventListener("change", paintPreview);
  nameInput.addEventListener("input", paintPreview);
  folderInput.addEventListener("input", paintPreview);

  // Clicking the non-editable folder prefix inside either input box focuses its input naturally.
  nameBox?.addEventListener("mousedown", (e) => {
    if (e.target !== nameInput) { e.preventDefault(); nameInput.focus(); }
  });
  folderBox?.addEventListener("mousedown", (e) => {
    if (e.target !== folderInput) { e.preventDefault(); folderInput.focus(); }
  });

  toggleFolderBtn?.addEventListener("click", () => {
    if (newFolderOpen) closeNewFolder({ restoreFocus: true });
    else openNewFolder();
  });
  createFolderBtn?.addEventListener("click", () => commitNewFolder());
  cancelFolderBtn?.addEventListener("click", () => closeNewFolder({ restoreFocus: true }));

  folderInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      commitNewFolder();
    }
  });
  folderPanel.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeNewFolder({ restoreFocus: true });
    }
  });

  const dialog = root.closest?.("dialog") ?? null;
  const onDialogCancel = (e) => {
    if (!newFolderOpen) return;
    e.preventDefault();
    closeNewFolder({ restoreFocus: true });
  };
  dialog?.addEventListener("cancel", onDialogCancel);

  root.querySelector('[data-act="cancel"]')?.addEventListener("click", () => close(null));

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (busy) return;
    const pending = pendingFolderState();
    if (!pending.empty && pending.error) {
      showFolderError(pending.error);
      folderInput.focus();
      return;
    }
    const res = currentResolved();
    const err = validateResolved(res);
    if (err) {
      showError(err);
      nameInput.focus();
      return;
    }
    busy = true;
    submitBtn.disabled = true;
    try {
      host.files.create(res.path, "");
      const parent = dirname(res.path);
      if (parent) expandFolder?.(parent);
      await host.open(fileUri(res.path));
      close(res.path);
    } catch (createErr) {
      busy = false;
      submitBtn.disabled = false;
      showError(createErr?.message ?? "Couldn't create file.");
      nameInput.focus();
    }
  });

  paintPreview();
  if (!isCoarsePointer()) {
    queueMicrotask(() => nameInput.focus());
  }

  return {
    dispose() {
      dialog?.removeEventListener("cancel", onDialogCancel);
    },
  };
}
