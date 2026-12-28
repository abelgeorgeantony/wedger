// assets/js/codemirror/entry.js
//
// Wedger CodeMirror 6 bridge.
//
// This creates CodeMirror editors for Wedger textareas while keeping the
// original textarea elements as hidden value bridges. Existing Wedger code
// can continue reading/writing textarea.value and textarea.disabled.
//
// Application code imports the BUILT bundle (assets/js/codemirror/bundle.js,
// produced by `npm run build:codemirror`), never this file: the browser cannot
// resolve the bare "@codemirror/..." specifiers below.

import {
  EditorView,
  keymap,
  placeholder,
  drawSelection,
  lineNumbers,
  highlightActiveLineGutter,
  Decoration,
  ViewPlugin,
  WidgetType,
} from "@codemirror/view";
import { EditorState, EditorSelection, Compartment, RangeSetBuilder, StateEffect } from "@codemirror/state";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { search, searchKeymap } from "@codemirror/search";
import { highlightSpans, firstDateLine } from "../shell/time-highlight.js";
import { journalHighlightSpans, journalCommentBlockLines } from "../shell/journal-highlight.js";

const refreshIncludeEffect = StateEffect.define();
const RAW_INCLUDE_RE = /^(!?include)([ \t]+)(.*)$/;

let valueDescriptor = null;
let disabledDescriptor = null;

function ensureDescriptors() {
  if (!valueDescriptor) {
    valueDescriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
    disabledDescriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "disabled");
  }
}

function getNativeValue(textarea) {
  ensureDescriptors();
  return valueDescriptor.get.call(textarea);
}

function setNativeValue(textarea, value) {
  ensureDescriptors();
  valueDescriptor.set.call(textarea, value);
}

function getNativeDisabled(textarea) {
  ensureDescriptors();
  return disabledDescriptor.get.call(textarea);
}

function setNativeDisabled(textarea, disabled) {
  ensureDescriptors();
  disabledDescriptor.set.call(textarea, disabled);
}

// Colours come from Wedger's design tokens, so light and dark mode just work (no second palette here).
const wedgerTheme = EditorView.theme({
  "&": {
    height: "100%",
    color: "var(--text)",
    backgroundColor: "var(--surface)",
    fontFamily: "var(--font-raw)",
    fontSize: ".92rem",
  },
  "&.cm-focused": { outline: "none" },
  ".cm-scroller": { fontFamily: "var(--font-raw)", lineHeight: "1.55", overflow: "auto", height: "100%" },
  ".cm-content": { caretColor: "var(--text)", padding: ".75rem 0", fontVariantNumeric: "tabular-nums" },
  ".cm-line": { padding: "0 .75rem" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--text)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: "color-mix(in srgb, var(--text) 16%, transparent)",
  },
  ".cm-gutters": {
    backgroundColor: "var(--surface-2)",
    color: "var(--text-faint)",
    border: "none",
    borderRight: "1px solid var(--border)",
  },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 .65rem 0 .5rem", minWidth: "2.6rem" },
  ".cm-activeLineGutter": { backgroundColor: "var(--hover)", color: "var(--text)" },
  ".cm-placeholder": { color: "var(--text-faint)" },
  ".cm-panels": { backgroundColor: "var(--surface-2)", color: "var(--text)", borderColor: "var(--border)" },
  ".cm-panel.cm-search": { padding: "0.4rem 0.55rem" },
  /* Text fields only. Checkboxes must not pick up the text-field background. */
  ".cm-panel input.cm-textfield": {
    fontFamily: "var(--font-ui)",
    fontSize: "0.85rem",
    color: "var(--text)",
    backgroundColor: "var(--surface)",
    backgroundImage: "none",
    border: "1px solid var(--border-strong)",
    borderRadius: "var(--radius-sm)",
    padding: "0.28rem 0.5rem",
  },
  ".cm-panel input.cm-textfield::placeholder": { color: "var(--text-faint)", opacity: "1" },
  ".cm-panel input.cm-textfield:focus": {
    outline: "2px solid var(--text)",
    outlineOffset: "1px",
    borderColor: "var(--text)",
  },
  /* backgroundImage:none kills CodeMirror's light-mode gradient, which otherwise stays on top of backgroundColor. */
  ".cm-panel button.cm-button": {
    fontFamily: "var(--font-ui)",
    fontSize: "0.8rem",
    color: "var(--text)",
    backgroundColor: "var(--surface)",
    backgroundImage: "none",
    border: "1px solid var(--border-strong)",
    borderRadius: "var(--radius-sm)",
    padding: "0.28rem 0.6rem",
  },
  ".cm-panel button.cm-button:hover": { backgroundImage: "none", backgroundColor: "var(--hover)", color: "var(--text)" },
  ".cm-panel button.cm-button:active": { backgroundImage: "none", backgroundColor: "var(--selected)" },
  ".cm-panel button.cm-button:disabled": {
    color: "var(--text-muted)",
    backgroundColor: "var(--surface-2)",
    backgroundImage: "none",
    opacity: "1",
  },
  ".cm-panel label": { fontFamily: "var(--font-ui)", color: "var(--text-muted)", fontSize: "0.8rem" },
  ".cm-searchMatch": { backgroundColor: "var(--warn-soft)", outline: "1px solid var(--warn)" },
  // .timeclock / .timedot token colours (see timeLanguage below); only design tokens, so both themes work.
  ".cm-wt-in": { color: "var(--ok)", fontWeight: "700" },
  ".cm-wt-out": { color: "var(--warn)", fontWeight: "700" },
  ".cm-wt-ignored": { color: "var(--text-faint)" },
  ".cm-wt-date": { color: "var(--info)" },
  ".cm-wt-daydate": { color: "var(--info)", fontWeight: "700" },
  ".cm-wt-time": { color: "var(--info)" },
  ".cm-wt-tz": { color: "var(--text-faint)" },
  ".cm-wt-account": { color: "var(--text)", fontWeight: "600" },
  ".cm-wt-desc": { color: "var(--text-muted)" },
  ".cm-wt-comment": { color: "var(--text-faint)", fontStyle: "italic" },
  ".cm-wt-org": { color: "var(--text-faint)" },
  ".cm-wt-dots": { color: "var(--text)", fontWeight: "700", letterSpacing: ".06em" },
  ".cm-wt-letters": { color: "var(--text)", fontWeight: "700" },
  ".cm-wt-number": { color: "var(--text)", fontWeight: "600" },
  ".cm-wt-unit": { color: "var(--text-muted)" },
  ".cm-wt-invalid": { color: "var(--danger)", textDecoration: "underline wavy", textDecorationColor: "var(--danger)" },
  ".cm-wt-include-path": { color: "var(--text)", textDecoration: "underline", textDecorationStyle: "dotted", textDecorationColor: "var(--border-strong)", textUnderlineOffset: "2px", cursor: "pointer" },
  ".cm-wt-include-missing": { color: "var(--warn)", textDecoration: "underline wavy", textDecorationColor: "var(--warn)", cursor: "pointer" },
  ".cm-wt-include-btn": {
    marginLeft: ".45rem",
    padding: "0 .4rem",
    border: "1px solid var(--border)",
    borderRadius: "var(--radius-xs)",
    backgroundColor: "var(--surface-2)",
    color: "var(--text-muted)",
    fontFamily: "var(--font-ui)",
    fontSize: ".72rem",
    lineHeight: "1.45",
    cursor: "pointer",
    verticalAlign: "baseline",
  },
  ".cm-wt-include-btn:hover": { color: "var(--text)", borderColor: "var(--text)", backgroundColor: "var(--hover)" },
  ".cm-wt-include-btn--missing": { color: "var(--warn)", borderColor: "var(--warn)" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "var(--selected)", outline: "1.5px solid var(--text)" },
});

const gutterExtensions = (on) => (on ? [lineNumbers(), highlightActiveLineGutter()] : []);

// Token colouring for .timeclock / .timedot. The line analysis lives in shell/time-highlight.js (shared with the
// parsers); this only turns its spans into decorations for the visible lines.
const MARKS = new Map();
const markFor = (cls) => MARKS.get(cls) ?? MARKS.set(cls, Decoration.mark({ class: `cm-wt-${cls}` })).get(cls);

class IncludeActionWidget extends WidgetType {
  constructor(rawTarget, lineNo, status, onIncludeClick) {
    super();
    this.rawTarget = rawTarget;
    this.lineNo = lineNo;
    this.status = status; // "exists" | "creatable" | "invalid"
    this.onIncludeClick = onIncludeClick;
  }
  eq(other) {
    return other.rawTarget === this.rawTarget && other.lineNo === this.lineNo && other.status === this.status;
  }
  toDOM() {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `cm-wt-include-btn${this.status !== "exists" ? " cm-wt-include-btn--missing" : ""}`;
    btn.textContent = this.status === "exists" ? "Open" : this.status === "creatable" ? "Create" : "Missing";
    btn.title = this.status === "exists"
      ? `Open ${this.rawTarget}`
      : this.status === "creatable"
        ? `Create ${this.rawTarget}`
        : `Cannot resolve ${this.rawTarget}`;
    btn.setAttribute("aria-label", btn.title);
    btn.addEventListener("mousedown", (e) => e.preventDefault());
    btn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      this.onIncludeClick?.(this.rawTarget, this.lineNo);
    });
    return btn;
  }
  ignoreEvent() { return true; }
}

function parseRawIncludeLine(text) {
  const m = RAW_INCLUDE_RE.exec(text);
  if (!m) return null;
  const [, directive, sep, rest] = m;
  const cIdx = rest.search(/\s;/);
  const body = cIdx >= 0 ? rest.slice(0, cIdx) : rest;
  const lead = body.match(/^[ \t]*/)[0].length;
  const target = body.slice(lead).replace(/[ \t]+$/, "");
  if (!target) return null;
  const from = directive.length + sep.length + lead;
  return { rawTarget: target, from, to: from + target.length };
}

function timeLanguage(kind, { resolveInclude = null, onIncludeClick = null } = {}) {
  if (kind !== "timeclock" && kind !== "timedot" && kind !== "journal") return [];
  const build = (view) => {
    const builder = new RangeSetBuilder();
    const doc = view.state.doc;
    let firstDate = 0;
    if (kind === "timedot") firstDate = firstDateLine(doc.lines, (n) => doc.line(n).text);
    let commentBlockLines = null;
    if (kind === "journal") {
      let maxVisibleLine = 0;
      for (const { to } of view.visibleRanges) {
        const endLine = doc.lineAt(Math.min(to, doc.length)).number;
        if (endLine > maxVisibleLine) maxVisibleLine = endLine;
      }
      if (maxVisibleLine > 0) {
        commentBlockLines = journalCommentBlockLines(maxVisibleLine, (n) => doc.line(n).text);
      }
    }
    const done = new Set();
    for (const { from, to } of view.visibleRanges) {
      for (let pos = from; pos <= to;) {
        const line = doc.lineAt(pos);
        if (!done.has(line.number)) {
          done.add(line.number);
          const inCommentBlock = !!commentBlockLines?.has(line.number);
          const spans = kind === "journal"
            ? journalHighlightSpans(line.text, { inCommentBlock })
            : highlightSpans(kind, line.text, { seenDate: line.number >= firstDate });
          let includeInfo = null;
          if (kind === "journal" && !inCommentBlock && (resolveInclude || onIncludeClick)) {
            const parsed = parseRawIncludeLine(line.text);
            if (parsed) {
              const resolved = resolveInclude ? resolveInclude(parsed.rawTarget) : { status: "exists" };
              includeInfo = { ...parsed, status: resolved?.status ?? "exists" };
            }
          }
          const lineDecos = [];
          for (const sp of spans) {
            if (sp.to <= sp.from) continue;
            const cls = sp.cls === "include-path" && includeInfo && includeInfo.status !== "exists"
              ? "include-missing"
              : sp.cls;
            lineDecos.push({ from: line.from + sp.from, to: line.from + sp.to, deco: markFor(cls), order: 0 });
          }
          if (includeInfo && onIncludeClick && !/[*?[\]]/.test(includeInfo.rawTarget)) {
            const at = line.from + includeInfo.to;
            lineDecos.push({
              from: at,
              to: at,
              deco: Decoration.widget({
                widget: new IncludeActionWidget(includeInfo.rawTarget, line.number, includeInfo.status, onIncludeClick),
                side: 1,
              }),
              order: 1,
            });
          }
          lineDecos.sort((a, b) => a.from - b.from || a.order - b.order);
          for (const d of lineDecos) builder.add(d.from, d.to, d.deco);
        }
        pos = line.to + 1;
      }
    }
    return builder.finish();
  };
  const plugin = ViewPlugin.fromClass(class {
    constructor(view) { this.decorations = build(view); }
    update(u) {
      if (u.docChanged || u.viewportChanged || u.transactions.some((tr) => tr.effects.some((e) => e.is(refreshIncludeEffect)))) {
        this.decorations = build(u.view);
      }
    }
  }, { decorations: (v) => v.decorations });

  if (kind === "journal" && onIncludeClick) {
    const clickHandler = EditorView.domEventHandlers({
      click(event, view) {
        if (!(event.ctrlKey || event.metaKey)) return false;
        const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
        if (pos == null) return false;
        const line = view.state.doc.lineAt(pos);
        const inCommentBlock = journalCommentBlockLines(line.number, (n) => view.state.doc.line(n).text).has(line.number);
        if (inCommentBlock) return false;
        const parsed = parseRawIncludeLine(line.text);
        if (!parsed) return false;
        const col = pos - line.from;
        if (col >= parsed.from && col <= parsed.to) {
          event.preventDefault();
          onIncludeClick(parsed.rawTarget, line.number);
          return true;
        }
        return false;
      },
    });
    return [plugin, clickHandler];
  }
  return plugin;
}

export function createBoundEditor(textarea, options = {}) {
  if (!textarea) {
    throw new Error("createBoundEditor requires a textarea element");
  }

  const dispatchInput = options.dispatchInput ?? false;
  const resetHistoryOnSet = options.resetHistoryOnSet ?? false;
  const lineWrapping = options.lineWrapping ?? false;            // hledger text is columnar: wrapping lies about columns
  const forcedEditable = options.editable;
  let showLineNumbers = options.lineNumbers ?? true;
  const onSelection = options.onSelection;                       // (update) => void, on cursor moves and edits
  const resolveInclude = options.resolveInclude ?? null;
  const onIncludeClick = options.onIncludeClick ?? null;
  let language = options.language ?? null;                       // "journal" | "timeclock" | "timedot" | null: token colouring

  function computeEditable() {
    if (typeof forcedEditable === "boolean") {
      return forcedEditable && !textarea.disabled;
    }
    return !textarea.disabled && !textarea.readOnly;
  }

  let currentEditable = computeEditable();

  const editableCompartment = new Compartment();
  const readOnlyCompartment = new Compartment();
  const lineNumbersCompartment = new Compartment();
  const languageCompartment = new Compartment();

  let programmaticChange = false;

  // The wrapper makes it easier to style CodeMirror as a flex child and to
  // mirror visibility changes from the original textarea.
  const wrapper = document.createElement("div");
  wrapper.className = "cm-wrapper";

  if (textarea.disabled) {
    wrapper.classList.add("cm-disabled");
  }

  textarea.insertAdjacentElement("beforebegin", wrapper);

  // Hide the textarea visually but keep it in the DOM for JS compatibility.
  const hadTabIndex = textarea.hasAttribute("tabindex");
  const prevTabIndex = hadTabIndex ? textarea.getAttribute("tabindex") : null;
  textarea.classList.add("cm-textarea-proxy");
  textarea.setAttribute("aria-hidden", "true");
  textarea.tabIndex = -1;

  function buildExtensions() {
    return [
      lineNumbersCompartment.of(gutterExtensions(showLineNumbers)),
      languageCompartment.of(timeLanguage(language, { resolveInclude, onIncludeClick })),
      wedgerTheme,
      drawSelection(),                      // the selection stays visible while focus is in the search field
      EditorState.tabSize.of(4),

      history(),
      keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap]),
      search(),
      lineWrapping ? EditorView.lineWrapping : [],
      textarea.placeholder ? placeholder(textarea.placeholder) : [],
      EditorView.contentAttributes.of({
        spellcheck: textarea.spellcheck ? "true" : "false",
      }),
      editableCompartment.of(EditorView.editable.of(currentEditable)),
      readOnlyCompartment.of(EditorState.readOnly.of(!currentEditable)),
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !programmaticChange) {
          const value = update.state.doc.toString();
          setNativeValue(textarea, value);

          if (dispatchInput) {
            textarea.dispatchEvent(new Event("input", { bubbles: true }));
          }
        }
        if ((update.selectionSet || update.docChanged) && onSelection) onSelection(update);
      }),
    ];
  }

  function createState(doc) {
    return EditorState.create({
      doc,
      extensions: buildExtensions(),
    });
  }

  const view = new EditorView({
    state: createState(getNativeValue(textarea) || ""),
    parent: wrapper,
  });

  let hasAccessibleName = false;
  if (textarea.getAttribute("aria-label")) {
    view.contentDOM.setAttribute("aria-label", textarea.getAttribute("aria-label"));
    hasAccessibleName = true;
  }

  // If a visible <label for="..."> points at the hidden textarea, make it
  // focus the CodeMirror editor instead.
  let boundLabel = null;
  let onLabelClick = null;
  if (textarea.id) {
    const label = document.querySelector(
      `label[for="${CSS.escape(textarea.id)}"]`
    );

    if (label) {
      view.contentDOM.setAttribute("aria-label", label.textContent.trim());
      hasAccessibleName = true;
      boundLabel = label;
      onLabelClick = (event) => {
        event.preventDefault();
        view.focus();
      };
      label.addEventListener("click", onLabelClick);
    }
  }
  if (!hasAccessibleName && textarea.placeholder) {
    view.contentDOM.setAttribute("aria-label", textarea.placeholder);
  }

  function syncWrapperVisibility() {
    const hidden =
      textarea.hidden ||
      textarea.style.display === "none";

    wrapper.style.display = hidden ? "none" : "";
  }

  const displayObserver = new MutationObserver(syncWrapperVisibility);

  displayObserver.observe(textarea, {
    attributes: true,
    attributeFilter: ["style", "hidden"],
  });

  syncWrapperVisibility();

  const controller = {
    view,
    textarea,
    wrapper,

    get value() {
      return view.state.doc.toString();
    },

    setValue(value, opts = {}) {
      const nextValue = String(value ?? "");
      const shouldResetHistory = opts.resetHistory ?? resetHistoryOnSet;

      if (nextValue === controller.value) {
        setNativeValue(textarea, nextValue);
        return;
      }

      programmaticChange = true;

      try {
        if (shouldResetHistory) {
          view.setState(createState(nextValue));
          if (onSelection) onSelection({ state: view.state, view, docChanged: true, selectionSet: true });
        } else {
          view.dispatch({
            changes: {
              from: 0,
              to: view.state.doc.length,
              insert: nextValue,
            },
          });
        }

        setNativeValue(textarea, nextValue);
      } finally {
        programmaticChange = false;
      }
    },

    setEditable(nextEditable) {
      currentEditable = Boolean(nextEditable);

      view.dispatch({
        effects: [
          editableCompartment.reconfigure(
            EditorView.editable.of(currentEditable)
          ),
          readOnlyCompartment.reconfigure(
            EditorState.readOnly.of(!currentEditable)
          ),
        ],
      });
    },

    setLineNumbers(on) {
      showLineNumbers = Boolean(on);
      view.dispatch({ effects: lineNumbersCompartment.reconfigure(gutterExtensions(showLineNumbers)) });
    },

    /** Switches token colouring: "journal", "timeclock", "timedot" or null (plain text). */
    setLanguage(name) {
      language = name ?? null;
      view.dispatch({ effects: languageCompartment.reconfigure(timeLanguage(language, { resolveInclude, onIncludeClick })) });
    },

    /** Re-evaluates dynamic decorations (e.g. resolved vs. missing include links after workspace file changes). */
    refreshDecorations() {
      view.dispatch({ effects: refreshIncludeEffect.of(null) });
    },

    /** Document offsets of the main selection: { from, to } (from <= to). */
    getSelection() {
      const { from, to } = view.state.selection.main;
      return { from, to };
    },

    /** 1-based { line, col } of the cursor (the selection head). */
    getCursor() {
      const head = view.state.selection.main.head;
      const line = view.state.doc.lineAt(head);
      return { line: line.number, col: head - line.from + 1 };
    },

    /** Selects [from, to] (document offsets) and scrolls it into view. Does not move focus. */
    setSelection(from, to = from, { scroll = true } = {}) {
      const len = view.state.doc.length;
      const clamp = (n) => Math.max(0, Math.min(len, Number.isFinite(n) ? n : 0));
      const a = clamp(from), b = clamp(to);
      view.dispatch({
        selection: EditorSelection.range(a, b),
        effects: scroll ? EditorView.scrollIntoView(EditorSelection.range(a, b), { y: "center" }) : [],
      });
    },

    refresh() {
      view.requestMeasure();
    },

    focus() {
      view.focus();
    },

    destroy() {
      displayObserver.disconnect();
      if (boundLabel && onLabelClick) {
        boundLabel.removeEventListener("click", onLabelClick);
        boundLabel = null;
        onLabelClick = null;
      }
      const last = view.state.doc.toString();
      view.destroy();
      wrapper.remove();

      // Give the textarea back its native behaviour (value, disabled, focus) and its last text.
      delete textarea.value;
      delete textarea.disabled;
      delete textarea.focus;
      setNativeValue(textarea, last);
      textarea.classList.remove("cm-textarea-proxy");
      textarea.removeAttribute("aria-hidden");
      if (hadTabIndex) textarea.setAttribute("tabindex", prevTabIndex);
      else textarea.removeAttribute("tabindex");
    },
  };

  // textarea.focus() moves focus into the editor.
  textarea.focus = () => view.focus();

  // Preserve textarea.value semantics for existing Wedger code.
  Object.defineProperty(textarea, "value", {
    get() {
      return controller.value;
    },
    set(value) {
      controller.setValue(value, {
        resetHistory: resetHistoryOnSet,
      });
    },
    configurable: true,
  });

  // Preserve textarea.disabled semantics for existing Wedger code.
  Object.defineProperty(textarea, "disabled", {
    get() {
      return getNativeDisabled(textarea);
    },
    set(value) {
      const disabled = Boolean(value);

      setNativeDisabled(textarea, disabled);
      wrapper.classList.toggle("cm-disabled", disabled);
      controller.setEditable(computeEditable());
    },
    configurable: true,
  });

  return controller;
}