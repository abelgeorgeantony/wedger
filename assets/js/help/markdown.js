/* help/markdown.js — turns one help topic (front matter + a small Markdown subset) into HTML plus the plain-text
 * sections the search index is built from. Pure: no DOM, no fetch, so it is unit tested in node.
 *
 * The supported syntax is documented for authors in docs/help.md. Raw HTML is never passed through: every piece of
 * text is escaped, and links are limited to help:, wedger:, http(s): and mailto: targets.
 */

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ESC[c]);

/** "Add a transaction!" -> "add-a-transaction" (stable heading anchors, also what authors write after help:topic#). */
export function slugify(s) {
  return String(s ?? "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "section";
}

/** DOM id of a topic: "files/creating-files" -> "help-files-creating-files". Heading ids append "--<slug>". */
export const topicAnchor = (topicId) => `help-${slugify(topicId)}`;
export const headingAnchor = (topicId, slug) => `${topicAnchor(topicId)}--${slug}`;

const KNOWN_META_KEYS = new Set(["title", "summary", "keywords"]);
const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Splits metadata + body into { meta, body }. Supports both:
 *   key: value\n...\n---\nbody   (Jekyll-safe: no leading --- so Jekyll copies .md verbatim)
 *   ---\nkey: value\n---\nbody   (standard YAML front matter)
 */
export function parseFrontMatter(raw) {
  const src = String(raw ?? "").replace(/\r\n?/g, "\n").replace(/^\uFEFF/, "");
  const meta = { title: "", summary: "", keywords: [] };
  let header = null;
  let body = src;

  const fenced = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(src);
  if (fenced) {
    header = fenced[1];
    body = src.slice(fenced[0].length);
  } else {
    const plain = /^((?:[A-Za-z][\w-]*\s*:[^\n]*\n)+)---[ \t]*(?:\n|$)/.exec(src);
    if (plain) {
      const candidateLines = plain[1].trim().split("\n");
      const hasKnown = candidateLines.some((l) => {
        const m = /^([A-Za-z][\w-]*)\s*:/.exec(l);
        return m && KNOWN_META_KEYS.has(m[1].toLowerCase());
      });
      if (hasKnown) {
        header = plain[1];
        body = src.slice(plain[0].length);
      }
    }
  }
  if (!header) return { meta, body: src };

  for (const line of header.split("\n")) {
    const kv = /^([A-Za-z][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    if (UNSAFE_KEYS.has(key)) continue;
    const value = kv[2].trim().replace(/^(["'])(.*)\1$/, "$2");
    meta[key] = key === "keywords" ? value.split(",").map((k) => k.trim()).filter(Boolean) : value;
  }
  return { meta, body };
}

/* ------------------------------------------------------------------ inline */

const SAFE_EXTERNAL = /^(https?:\/\/|mailto:)/i;
const INLINE_SOURCE = [
  /\\([\\`*_\[\]])/.source,                                              // 1 escaped char
  /`([^`\n]+)`/.source,                                                  // 2 code
  /\[\[(shortcut|kbd|ui):([^\]\n]+)\]\]/.source,                         // 3,4 directive
  /\[((?:[^\]\n]|\[\[[^\]\n]+\]\])+)\]\(((?:[^()\n]|\([^()\n]*\))+)\)/.source, // 5,6 link (allows [[...]] and balanced parens in URL)
  /\*\*(?!\s)((?:`[^`\n]+`|[^*\n]|\*(?!\*))+?)\*\*/.source,              // 7 bold (preserves inline code spans)
  /\*(?![\s*])((?:`[^`\n]+`|[^*\n])+?)\*/.source,                        // 8 em
  /(?<![\p{L}\p{N}_])_(?![\s_])(.+?)_(?![\p{L}\p{N}_])/.source,          // 9 em (underscore, not inside words)
].join("|");

/** Renders inline Markdown. Returns { html, text } where text is what search sees. */
export function renderInline(src) {
  let html = "", text = "", last = 0;
  const s = String(src ?? "");
  const re = new RegExp(INLINE_SOURCE, "gu");
  for (let m; (m = re.exec(s));) {
    const plain = s.slice(last, m.index);
    html += escapeHtml(plain); text += plain;
    last = m.index + m[0].length;
    if (m[1] !== undefined) { html += escapeHtml(m[1]); text += m[1]; }
    else if (m[2] !== undefined) { html += `<code>${escapeHtml(m[2])}</code>`; text += m[2]; }
    else if (m[3] !== undefined) {
      const v = m[4].trim();
      if (m[3] === "shortcut") {
        html += `<kbd class="help-kbd" data-help-shortcut="${escapeHtml(v)}">${escapeHtml(v)}</kbd>`;
        text += `[[shortcut:${v}]]`;
      } else if (m[3] === "kbd") { html += `<kbd class="help-kbd">${escapeHtml(v)}</kbd>`; text += v; }
      else { html += `<span class="help-ui">${escapeHtml(v)}</span>`; text += v; }
    } else if (m[5] !== undefined) {
      const inner = renderInline(m[5]);
      html += linkHtml(m[6], inner.html); text += inner.text;
    } else {
      const inner = renderInline(m[7] ?? m[8] ?? m[9]);
      html += m[7] !== undefined ? `<strong>${inner.html}</strong>` : `<em>${inner.html}</em>`;
      text += inner.text;
    }
  }
  const tail = s.slice(last);
  return { html: html + escapeHtml(tail), text: text + tail };
}

/** Replaces `[[shortcut:id]]` tokens in plain search text using `resolve(cmdId) -> string`, tidying empty parens/spaces. */
export function resolveShortcutText(text, resolve) {
  return String(text ?? "")
    .replace(/\(\s*\[\[shortcut:([^\]\n]+)\]\]\s*\)/g, (_, id) => {
      const label = resolve?.(id.trim()) ?? "";
      return label ? `(${label})` : "";
    })
    .replace(/\[\[shortcut:([^\]\n]+)\]\]/g, (_, id) => resolve?.(id.trim()) ?? "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/ ([.,;:!?])/g, "$1")
    .trim();
}

/** Parses "help:topic/id#slug" -> { topic, slug }. Rejects empty topic targets like "help:". */
export function parseHelpHref(href) {
  const m = /^help:([^#\s]+)(?:#(.+))?$/.exec(href);
  return m ? { topic: m[1], slug: m[2] ? slugify(m[2]) : "" } : null;
}

function linkHtml(href, inner) {
  const help = parseHelpHref(href);
  if (help) {
    const anchor = help.slug ? headingAnchor(help.topic, help.slug) : topicAnchor(help.topic);
    return `<a class="help-link" href="#${escapeHtml(anchor)}" data-help-topic="${escapeHtml(help.topic)}" data-help-slug="${escapeHtml(help.slug)}">${inner}</a>`;
  }
  if (/^wedger:[a-z0-9-]+$/i.test(href)) {
    // data-open is handled by the special-file renderer: it opens the page in a tab.
    return `<button type="button" class="help-link help-link--app" data-open="${escapeHtml(href)}">${inner}</button>`;
  }
  if (SAFE_EXTERNAL.test(href)) {
    return `<a class="help-link help-link--external" href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${inner}</a>`;
  }
  return inner; // unknown scheme: render the text only
}

/* ------------------------------------------------------------------ figures */

export const FIGURE_SOURCE = /^(app|shell:.+|template:[\w./-]+\.html)$/;
const FIGURE_KEYS = new Set(["source", "caption", "callouts", "width", "height", "maxHeight", "editor", "show", "hide", "fill", "wrap", "fixture"]);

/** Returns a list of problems with a figure spec (empty when it is valid). */
export function validateFigure(spec) {
  const errors = [];
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return ["figure must be a JSON object"];
  for (const k of Object.keys(spec)) if (!FIGURE_KEYS.has(k)) errors.push(`unknown key "${k}"`);
  if (typeof spec.source !== "string" || !FIGURE_SOURCE.test(spec.source)) errors.push(`bad source ${JSON.stringify(spec.source)}`);
  if (typeof spec.source === "string" && spec.source.startsWith("shell:") && !spec.source.slice("shell:".length).trim()) errors.push("shell source needs a CSS selector");
  if (spec.source && /^template:/.test(spec.source) && /\.\./.test(spec.source)) errors.push("template path may not contain ..");
  if (spec.caption !== undefined && typeof spec.caption !== "string") errors.push("caption must be a string");
  if (spec.callouts !== undefined) {
    if (!Array.isArray(spec.callouts)) errors.push("callouts must be an array");
    else spec.callouts.forEach((c, i) => {
      if (!c || typeof c.target !== "string" || !c.target.trim()) errors.push(`callout ${i + 1} needs a target selector`);
      if (!c || typeof c.text !== "string") errors.push(`callout ${i + 1} needs text`);
      if (c && c.fallback !== undefined && (typeof c.fallback !== "string" || !c.fallback.trim())) errors.push(`callout ${i + 1} fallback must be a non-empty selector`);
    });
  }
  for (const k of ["width", "height", "maxHeight"]) if (spec[k] !== undefined && !(Number.isFinite(spec[k]) && spec[k] > 0 && spec[k] <= 4000)) errors.push(`${k} must be a positive number`);
  for (const k of ["show", "hide"]) if (spec[k] !== undefined && !(Array.isArray(spec[k]) && spec[k].every((x) => typeof x === "string" && x.trim()))) errors.push(`${k} must be an array of selectors`);
  if (spec.fill !== undefined) {
    if (!spec.fill || typeof spec.fill !== "object" || Array.isArray(spec.fill)) errors.push("fill must be an object");
    else {
      for (const [sel, val] of Object.entries(spec.fill)) {
        if (!sel.trim()) errors.push("fill selector cannot be empty");
        if (val == null || (typeof val !== "string" && typeof val !== "number" && typeof val !== "boolean")) errors.push(`fill value for "${sel}" must be a string, number, or boolean`);
      }
    }
  }
  if (spec.editor !== undefined) {
    if (spec.source !== "app") errors.push("editor is only supported when source is \"app\"");
    if (typeof spec.editor !== "string" || !/^template:[\w./-]+\.html$/.test(spec.editor)) errors.push("editor must be template:<path>.html");
    else if (/\.\./.test(spec.editor)) errors.push("editor template path may not contain ..");
  }
  if (spec.wrap !== undefined && !["special", "dialog", "menu", "view", "none"].includes(spec.wrap)) errors.push(`bad wrap "${spec.wrap}"`);
  if (spec.fixture !== undefined && (typeof spec.fixture !== "string" || !/^[\w-]+$/.test(spec.fixture))) errors.push(`bad fixture ${JSON.stringify(spec.fixture)}`);
  return errors;
}

/* ------------------------------------------------------------------ blocks */

const RE = {
  fence: /^(\s*)```\s*([\w-]*)\s*$/,
  heading: /^(#{1,6})\s+(.*?)\s*#*\s*$/,
  hr: /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/,
  quote: /^\s*>\s?/,
  item: /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/,
  tableSep: /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/,
};
const CALLOUTS = { TIP: "Tip", NOTE: "Note", WARNING: "Warning", IMPORTANT: "Important", CAUTION: "Caution" };

function splitRow(line) {
  const s = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
  const cells = [];
  let cur = "", inCode = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "\\" && !inCode && s[i + 1] === "|") { cur += "|"; i++; continue; }
    if (ch === "`") inCode = !inCode;
    if (ch === "|" && !inCode) { cells.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}
const indentOf = (s) => s.match(/^\s*/)[0].replace(/\t/g, "  ").length;

const isTableStart = (lines, i) =>
  i + 1 < lines.length && lines[i].includes("|") && RE.tableSep.test(lines[i + 1]) && lines[i + 1].includes("-");

/**
 * Parses a topic. Returns:
 *   { id, meta, html, sections: [{ anchor, slug, title, level, text, hasShortcutsTable? }], anchors: [string], figures: [spec], errors: [string] }
 * sections[0] is the topic itself (title + intro body, without duplicating meta.summary); one more per ## / ### heading.
 */
export function parseTopic(raw, id) {
  const { meta, body } = parseFrontMatter(raw);
  const title = meta.title || id;
  const errors = [];
  if (!meta.title) errors.push(`${id}: missing "title" in front matter`);
  const figures = [];
  const used = new Set();
  const anchors = [topicAnchor(id)];
  const sections = [{ anchor: topicAnchor(id), slug: "", title, level: 1, text: "", hasShortcutsTable: false }];
  const addText = (t) => { if (t) sections[sections.length - 1].text += `${t}\n`; };

  function blocks(lines, inQuote = false) {
    let out = "";
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      if (!line.trim()) { i++; continue; }

      let m = RE.fence.exec(line);
      if (m) {
        const lang = m[2].toLowerCase();
        const buf = [];
        i++;
        let closed = false;
        while (i < lines.length) {
          if (/^\s*```\s*$/.test(lines[i])) { closed = true; i++; break; }
          buf.push(lines[i++]);
        }
        if (!closed) errors.push(`${id}: unclosed code fence${lang ? ` (${lang})` : ""}`);
        out += fenced(lang, buf.join("\n"));
        continue;
      }

      m = RE.heading.exec(line);
      if (m && !inQuote) {
        const mdLevel = Math.max(2, m[1].length);
        // Page title is <h1> and each topic title is <h2>, so in-topic headings start at <h3>.
        const htmlLevel = Math.min(6, mdLevel + 1);
        const r = renderInline(m[2]);
        let slug = slugify(r.text), n = 2;
        while (used.has(slug)) slug = `${slugify(r.text)}-${n++}`;
        used.add(slug);
        const anchor = headingAnchor(id, slug);
        anchors.push(anchor);
        if (mdLevel <= 3) sections.push({ anchor, slug, title: r.text, level: mdLevel, text: "", hasShortcutsTable: false });
        else addText(r.text);
        out += `<h${htmlLevel} id="${anchor}" class="help-h help-h--${mdLevel}">${r.html}</h${htmlLevel}>`;
        i++;
        continue;
      }

      if (RE.hr.test(line)) { out += "<hr>"; i++; continue; }

      if (RE.quote.test(line)) {
        const buf = [];
        while (i < lines.length && RE.quote.test(lines[i])) buf.push(lines[i++].replace(RE.quote, ""));
        const cm = /^\s*\[!(\w+)\]\s*(.*)$/.exec(buf[0] ?? "");
        const validKind = cm && CALLOUTS[cm[1].toUpperCase()] ? cm[1].toUpperCase() : null;
        const kind = validKind ?? "NOTE";
        if (validKind) { if (cm[2]) buf[0] = cm[2]; else buf.shift(); }
        out += `<aside class="help-callout help-callout--${kind.toLowerCase()}"><p class="help-callout__label">${CALLOUTS[kind]}</p>${blocks(buf, true)}</aside>`;
        continue;
      }

      if (isTableStart(lines, i)) {
        const head = splitRow(line);
        const aligns = splitRow(lines[i + 1]).map((c) => (/^:-+:$/.test(c) ? "center" : /-:$/.test(c) ? "right" : ""));
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) rows.push(splitRow(lines[i++]));
        const cell = (tag, c, k) => {
          const r = renderInline(c);
          addText(r.text);
          return `<${tag}${aligns[k] ? ` style="text-align:${aligns[k]}"` : ""}>${r.html}</${tag}>`;
        };
        out += `<div class="help-table-wrap"><table class="help-table"><thead><tr>${head.map((c, k) => cell("th", c, k)).join("")}</tr></thead>`
          + `<tbody>${rows.map((r) => `<tr>${head.map((_, k) => cell("td", r[k] ?? "", k)).join("")}</tr>`).join("")}</tbody></table></div>`;
        continue;
      }

      if (RE.item.test(line)) {
        const items = [];
        while (i < lines.length) {
          const l = lines[i];
          const im = RE.item.exec(l);
          if (im) { items.push({ indent: indentOf(im[1]), ordered: /\d/.test(im[2]), start: parseInt(im[2], 10), text: im[3] }); i++; continue; }
          if (!l.trim()) {
            // a blank line continues the list only if the next line is still part of it
            const next = lines[i + 1];
            if (next !== undefined && (RE.item.test(next) || (indentOf(next) > 0 && next.trim()))) { i++; continue; }
            break;
          }
          if (indentOf(l) > 0 && items.length) { items[items.length - 1].text += ` ${l.trim()}`; i++; continue; }
          break;
        }
        out += list(items);
        continue;
      }

      // paragraph: runs until a blank line or the start of another block (including tables)
      const buf = [];
      while (i < lines.length && lines[i].trim() && !RE.fence.test(lines[i]) && !(RE.heading.test(lines[i]) && !inQuote)
        && !RE.quote.test(lines[i]) && !RE.item.test(lines[i]) && !RE.hr.test(lines[i]) && !isTableStart(lines, i)) {
        buf.push(lines[i++].trim());
      }
      if (!buf.length) { buf.push(lines[i++].trim()); }
      const r = renderInline(buf.join(" "));
      addText(r.text);
      out += `<p>${r.html}</p>`;
    }
    return out;
  }

  function list(items) {
    let pos = 0;
    const build = () => {
      const base = items[pos].indent;
      const ordered = items[pos].ordered;
      const start = items[pos].start;
      let html = "";
      while (pos < items.length && items[pos].indent >= base) {
        if (items[pos].indent === base && items[pos].ordered !== ordered) break;
        if (items[pos].indent > base) { html = html.replace(/<\/li>$/, `${build()}</li>`); continue; }
        const r = renderInline(items[pos].text);
        addText(r.text);
        html += `<li>${r.html}</li>`;
        pos++;
      }
      const tag = ordered ? "ol" : "ul";
      return `<${tag}${ordered && Number.isInteger(start) && start !== 1 ? ` start="${start}"` : ""}>${html}</${tag}>`;
    };
    let html = "";
    while (pos < items.length) html += build();
    return html;
  }

  function fenced(lang, code) {
    if (lang === "figure") {
      let spec;
      try { spec = JSON.parse(code); } catch (err) {
        errors.push(`${id}: figure ${figures.length + 1} is not valid JSON (${err.message})`);
        return `<p class="help-fig-error">This illustration could not be read.</p>`;
      }
      const problems = validateFigure(spec);
      if (problems.length) {
        errors.push(...problems.map((p) => `${id}: figure ${figures.length + 1}: ${p}`));
        return `<p class="help-fig-error">This illustration could not be read.</p>`;
      }
      const n = figures.push(spec) - 1;
      addText([spec.caption, ...(spec.callouts ?? []).map((c) => c.text)].filter(Boolean).join("\n"));
      return `<figure class="help-fig" data-help-figure="${n}"></figure>`;
    }
    if (lang === "shortcuts") {
      sections[sections.length - 1].hasShortcutsTable = true;
      addText("keyboard shortcuts key bindings hotkeys");
      return `<div class="help-shortcuts" data-help-shortcuts></div>`;
    }
    addText(code);
    return `<pre class="help-code"><code${lang ? ` data-lang="${escapeHtml(lang)}"` : ""}>${escapeHtml(code)}</code></pre>`;
  }

  const html = blocks(body.split("\n"));
  for (const s of sections) s.text = s.text.trim();
  return { id, meta: { ...meta, title }, html, sections, anchors, figures, errors };
}

/** Flattens help.json into [{ id, sectionPath: [titles], depth }] in document order, plus the section tree. */
export function flattenToc(manifest) {
  const topics = [];
  const errors = [];
  const seen = new Set();
  const walk = (sections, path, depth) => {
    for (const s of sections ?? []) {
      if (!s || typeof s.title !== "string") { errors.push("a section is missing its title"); continue; }
      const p = [...path, s.title];
      for (const t of s.topics ?? []) {
        if (typeof t !== "string" || !/^[\w-]+(\/[\w-]+)*$/.test(t)) { errors.push(`bad topic id ${JSON.stringify(t)}`); continue; }
        if (seen.has(t)) { errors.push(`topic "${t}" is listed twice`); continue; }
        seen.add(t);
        topics.push({ id: t, sectionPath: p, depth });
      }
      walk(s.sections, p, depth + 1);
    }
  };
  walk(manifest?.sections, [], 0);
  return { topics, errors };
}
