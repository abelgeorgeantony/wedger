/* journal-highlight.js — pure line tokenizer for .journal syntax highlighting in CodeMirror.
 * Returns non-overlapping sorted spans [{ from, to, cls }] using the same .cm-wt-* design token classes
 * as time-highlight.js so light and dark themes stay consistent.
 */

const COMMENT_LINE_RE = /^(?:\s*[;#]|\*)/;
const DIRECTIVE_RE = /^(account|alias|apply\s+account|apply\s+tag|apply\s+fixed|bucket|comment|commodity|decimal-mark|default\s+commodity|end\s+aliases|end\s+apply\s+account|end\s+apply\s+tag|end\s+apply\s+fixed|end\s+comment|end\s+tag|!include|include|payee|tag|year|Y|D|P|N|C)\b/;
const AUTO_OR_PERIODIC_RE = /^[~=]/;
const TXN_LINE_RE = /^(\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:=\d{4}[-/.]\d{1,2}[-/.]\d{1,2})?)(?:(\s+)([*!])(?=\s|$))?(?:(\s+)(\([^)]*\)))?/;

function commentOffset(text) {
  if (text.startsWith(";")) return 0;
  const idx = text.search(/\s;/);
  return idx < 0 ? -1 : idx + text.slice(idx).indexOf(";");
}

/** Returns sorted, non-overlapping [{ from, to, cls }] for a single .journal line. */
export function journalHighlightSpans(text) {
  if (!text || !text.trim()) return [];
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
    let cursor = 0;
    spans.push({ from: 0, to: tm[1].length, cls: "daydate" });
    cursor = tm[1].length;
    if (tm[3]) {
      const stStart = cursor + (tm[2]?.length ?? 0);
      spans.push({ from: stStart, to: stStart + 1, cls: tm[3] === "*" ? "in" : "out" });
      cursor = stStart + 1;
    }
    if (tm[5]) {
      const codeStart = cursor + (tm[4]?.length ?? 0);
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
  const dm = DIRECTIVE_RE.exec(body);
  if (dm) {
    spans.push({ from: 0, to: dm[1].length, cls: "org" });
    return spans.sort((a, b) => a.from - b.from);
  }
  if (AUTO_OR_PERIODIC_RE.test(body)) {
    spans.push({ from: 0, to: 1, cls: "org" });
    return spans.sort((a, b) => a.from - b.from);
  }

  return spans.sort((a, b) => a.from - b.from);
}
