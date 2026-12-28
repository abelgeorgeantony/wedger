/* journal-highlight.js — pure line tokenizer for .journal syntax highlighting in CodeMirror.
 * Returns non-overlapping sorted spans [{ from, to, cls }] using the same .cm-wt-* design token classes
 * as time-highlight.js so light and dark themes stay consistent.
 */

const COMMENT_LINE_RE = /^(?:\s*[;#]|\*)/;
const COMMENT_BLOCK_START_RE = /^comment(?:\s|$)/;
const COMMENT_BLOCK_END_RE = /^end[ \t]+comment(?:\s|$)/;
const DIRECTIVE_BLOCK_RE = /^(comment|end[ \t]+aliases|end[ \t]+apply[ \t]+account|end[ \t]+apply[ \t]+tag|end[ \t]+apply[ \t]+fixed|end[ \t]+comment|end[ \t]+tag)(?=[ \t]|$)/;
const DIRECTIVE_ARG_RE = /^(account|alias|apply[ \t]+account|apply[ \t]+tag|apply[ \t]+fixed|bucket|commodity|decimal-mark|default[ \t]+commodity|!include|include|payee|tag|year|Y|D|P|N|C)(?=[ \t])/;
const AUTO_OR_PERIODIC_RE = /^[~=]/;
const TXN_LINE_RE = /^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:=\d{4}[-/.]\d{1,2}[-/.]\d{1,2})?)(?:([ \t]+)(?:([*!])(?=[ \t]|\([^)]*\)|;|$)([ \t]*))?(\([^)]*\))?)?/;

/**
 * Returns the set of 1-based line numbers up to `maxLine` that lie strictly inside a
 * `comment ... end comment` block (matching hledger and `paths.js:parseIncludeDirectives`).
 * The `comment` and `end comment` delimiter lines themselves remain outside the set so they
 * continue highlighting as directives.
 */
export function journalCommentBlockLines(maxLine, lineAt) {
  const inside = new Set();
  let inComment = false;
  for (let n = 1; n <= maxLine; n++) {
    const line = lineAt(n);
    if (inComment) {
      if (COMMENT_BLOCK_END_RE.test(line)) inComment = false;
      else inside.add(n);
    } else if (COMMENT_BLOCK_START_RE.test(line)) {
      inComment = true;
    }
  }
  return inside;
}

function commentOffset(text) {
  if (text.startsWith(";")) return 0;
  const idx = text.search(/\s;/);
  return idx < 0 ? -1 : idx + text.slice(idx).indexOf(";");
}

/** Returns sorted, non-overlapping [{ from, to, cls }] for a single .journal line. */
export function journalHighlightSpans(text, { inCommentBlock = false } = {}) {
  if (!text || !text.trim()) return [];
  if (inCommentBlock) return [{ from: 0, to: text.length, cls: "comment" }];
  if (COMMENT_LINE_RE.test(text)) return [{ from: 0, to: text.length, cls: "comment" }];

  const spans = [];
  const cIdx = commentOffset(text);
  const body = cIdx >= 0 ? text.slice(0, cIdx) : text;
  if (cIdx >= 0) spans.push({ from: cIdx, to: text.length, cls: "comment" });

  // Indented posting line (or directive sub-line)
  if (/^\s+\S/.test(body)) {
    let lead = body.match(/^\s+/)[0].length;
    const trimmedRight = body.trimEnd();
    let rest = trimmedRight.slice(lead);
    const statusMatch = /^([*!])(\s+)/.exec(rest);
    if (statusMatch) {
      spans.push({ from: lead, to: lead + 1, cls: statusMatch[1] === "*" ? "in" : "out" });
      lead += statusMatch[0].length;
      rest = trimmedRight.slice(lead);
    }
    const sep = /^(.*?)(\s{2,}|\t+)(.+)$/.exec(rest);
    if (sep) {
      const acctEnd = lead + sep[1].length;
      const amtStart = acctEnd + sep[2].length;
      if (acctEnd > lead) spans.push({ from: lead, to: acctEnd, cls: "account" });
      spans.push({ from: amtStart, to: trimmedRight.length, cls: "number" });
    } else if (trimmedRight.length > lead) {
      spans.push({ from: lead, to: trimmedRight.length, cls: "account" });
    }
    return spans.sort((a, b) => a.from - b.from);
  }

  // Transaction header line
  const tm = TXN_LINE_RE.exec(body);
  if (tm) {
    let cursor = tm[1].length;
    spans.push({ from: 0, to: cursor, cls: "daydate" });
    if (tm[3]) {
      const stStart = cursor + (tm[2]?.length ?? 0);
      spans.push({ from: stStart, to: stStart + 1, cls: tm[3] === "*" ? "in" : "out" });
      cursor = stStart + 1;
      if (tm[5]) {
        const codeStart = cursor + (tm[4]?.length ?? 0);
        spans.push({ from: codeStart, to: codeStart + tm[5].length, cls: "org" });
        cursor = codeStart + tm[5].length;
      }
    } else if (tm[5]) {
      const codeStart = cursor + (tm[2]?.length ?? 0);
      spans.push({ from: codeStart, to: codeStart + tm[5].length, cls: "org" });
      cursor = codeStart + tm[5].length;
    }
    const descRaw = body.slice(cursor);
    const descLead = descRaw.match(/^\s*/)[0].length;
    const descTrim = descRaw.trimEnd();
    if (descTrim.length > descLead) {
      spans.push({ from: cursor + descLead, to: cursor + descTrim.length, cls: "desc" });
    }
    return spans.sort((a, b) => a.from - b.from);
  }

  // Directives & periodic/auto rules
  const dm = DIRECTIVE_BLOCK_RE.exec(body) ?? DIRECTIVE_ARG_RE.exec(body);
  if (dm) {
    spans.push({ from: 0, to: dm[1].length, cls: "org" });
    if (dm[1] === "include" || dm[1] === "!include") {
      const rest = body.slice(dm[1].length);
      const lead = rest.match(/^[ \t]*/)[0].length;
      const target = rest.slice(lead).replace(/[ \t]+$/, "");
      if (target) {
        const from = dm[1].length + lead;
        spans.push({ from, to: from + target.length, cls: "include-path" });
      }
    }
    return spans.sort((a, b) => a.from - b.from);
  }
  if (AUTO_OR_PERIODIC_RE.test(body)) {
    spans.push({ from: 0, to: 1, cls: "org" });
    return spans.sort((a, b) => a.from - b.from);
  }

  return spans.sort((a, b) => a.from - b.from);
}
