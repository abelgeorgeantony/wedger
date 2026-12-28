/* special/create-file.js — the "Create file" wizard.
 * Creates the file (in root, or in the folder chosen from the sidebar), opens it in the viewer, then closes its own tab. */
import { h, extOf, fileUri } from "../js/shell/core.js";
import { KNOWN_EXTS, joinPath, normalizeFolderPath } from "../js/shell/paths.js";
import { templatesFor, resolveTemplate, previewOf as previewTemplate, detectDefaultCurrency } from "../js/shell/templates.js";

const BLANK_TEMPLATE = { id: "blank", name: "Blank", description: "Start empty", types: ["*"], content: "" };

export async function mount({ root, view, host, assets, params }) {
  const infoEl = root.querySelector('[data-slot="type-info"]');
  const destPill = root.querySelector('[data-slot="dest-pill"]');
  const destFolderEl = root.querySelector('[data-slot="dest-folder"]');
  const clearFolderBtn = root.querySelector('[data-act="clear-folder"]');
  const form = root.querySelector('[data-slot="form"]');
  const grid = root.querySelector('[data-slot="templates"]');
  const errorEl = root.querySelector('[data-slot="error"]');
  const submitBtn = form.querySelector('[type="submit"]');
  const year = String(new Date().getFullYear());
  const currencyField = root.querySelector('[data-slot="currency-field"]');
  const currencyInput = form.elements.currency;
  let targetFolder = normalizeFolderPath(params?.folder ?? "");
  let selected = "blank";
  let templates = [BLANK_TEMPLATE];
  let creating = false;
  let disposed = false;
  let currencyTouched = false;

  const paintDest = () => {
    if (!destPill) return;
    destPill.hidden = !targetFolder;
    if (destFolderEl) destFolderEl.textContent = targetFolder ? `${targetFolder}/` : "";
  };
  clearFolderBtn?.addEventListener("click", () => {
    targetFolder = "";
    paintDest();
    showError(null);
    form.elements.name.focus();
  });

  form.elements.name.placeholder = `household-${year}`;
  const defaultCurrency = () => host.settings.get("defaultCommodity") || detectDefaultCurrency();
  if (currencyInput) currencyInput.value = defaultCurrency();
  const commodity = () => (currencyInput ? currencyInput.value.trim() : "") || defaultCurrency();
  const resolve = (t) => resolveTemplate(t, year, commodity());
  const previewOf = (t) => previewTemplate(t, year, 4, commodity());
  const showError = (msg) => {
    errorEl.textContent = msg ?? ""; errorEl.hidden = !msg;
    form.elements.name.toggleAttribute("aria-invalid", !!msg);
  };
  const paintInfo = () => {
    infoEl.textContent = form.elements.ext.selectedOptions[0]?.dataset.info ?? "";
    if (currencyField) currencyField.hidden = form.elements.ext.value !== ".journal";
  };

  function renderTemplates() {
    // Only templates made for the chosen type are offered: journal templates never appear for .timeclock / .timedot.
    const usable = templatesFor(templates, form.elements.ext.value);
    if (!usable.some((t) => t.id === selected)) selected = "blank";
    grid.replaceChildren(...usable.map((t) =>
      h("label", { class: `template-card${t.id === selected ? " is-selected" : ""}` },
        h("input", { type: "radio", name: "template", value: t.id, checked: t.id === selected }),
        h("pre", { class: "template-card__preview", "aria-hidden": "true" }, previewOf(t)),
        h("span", { class: "template-card__name" }, t.name),
        h("span", { class: "template-card__desc" }, t.description))));
  }

  // Attach listeners BEFORE awaiting templates so pressing Enter immediately never triggers a native GET reload.
  grid.addEventListener("change", (e) => {
    selected = e.target.value;
    for (const card of grid.querySelectorAll(".template-card")) {
      card.classList.toggle("is-selected", card.querySelector("input")?.value === selected);
    }
  });
  form.elements.ext.addEventListener("change", () => { showError(null); paintInfo(); renderTemplates(); });
  form.elements.name.addEventListener("input", () => showError(null));
  currencyInput?.addEventListener("input", () => { currencyTouched = true; renderTemplates(); });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (creating) return;
    const ext = form.elements.ext.value;
    const base = form.elements.name.value.trim();
    if (!base) { showError("Give the file a name."); form.elements.name.focus(); return; }
    if (/[\\/]/.test(base)) {
      showError("File name cannot contain slashes. Create or move files into folders from the sidebar.");
      form.elements.name.focus();
      return;
    }
    const typedExt = extOf(base);
    if (KNOWN_EXTS.includes(typedExt) && typedExt !== ext && !(ext === ".journal" && typedExt === ".hledger")) {
      showError(`“${base}” ends with ${typedExt}, which doesn't match the selected type (${ext}). Change the type or remove the extension.`);
      form.elements.name.focus();
      return;
    }
    const withExt = typedExt && KNOWN_EXTS.includes(typedExt) ? base : `${base}${ext}`;
    const name = host.files.normalize(targetFolder ? joinPath(targetFolder, withExt) : withExt, ext);
    const err = host.files.validateName(name);
    if (err) { showError(err); form.elements.name.focus(); return; }

    creating = true;
    if (submitBtn) submitBtn.disabled = true;
    try {
      const tpl = templatesFor(templates, ext).find((t) => t.id === selected);
      host.files.create(name, tpl ? resolve(tpl) : "");
      await host.open(fileUri(name));
      view.close();
    } catch (failure) {
      creating = false;
      if (submitBtn) submitBtn.disabled = false;
      showError(failure.message);
    }
  });

  paintDest();
  paintInfo();
  form.elements.name.focus();

  const offSetting = host.settings.on("defaultCommodity", () => {
    if (disposed) return;
    if (currencyInput && !currencyTouched) currencyInput.value = defaultCurrency();
    renderTemplates();
  });

  try {
    const loaded = await assets.json("special/templates.json");
    if (!disposed && Array.isArray(loaded) && loaded.length) templates = loaded;
  } catch (err) {
    console.warn("Couldn't load templates; falling back to Blank.", err);
  }
  if (!disposed) renderTemplates();

  return {
    onParams(nextParams) {
      if (nextParams && "folder" in nextParams) {
        targetFolder = normalizeFolderPath(nextParams.folder);
        paintDest();
        showError(null);
        form.elements.name.focus();
      }
    },
    dispose() { disposed = true; offSetting(); },
  };
}
