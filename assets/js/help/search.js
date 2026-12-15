/* help/search.js — the Help page's search engine. Pure (no DOM), unit tested in node.
 *
 * Every help section (a topic intro, or one ## / ### heading with its text) is one document. The index is an
 * in-memory inverted index: term -> [{ doc, weight }], built once when Help opens (a few hundred documents, a few
 * milliseconds). A query is matched term by term with, in order of preference:
 *   exact (after light stemming)  >  prefix (search as you type)  >  fuzzy (one or two typos)
 * Every query term must match (AND). When nothing matches all terms, documents matching some of them are returned
 * as `partial` results. Fields are weighted: heading > keywords > topic title > summary > body.
 */

const STOPWORDS = new Set(("a an and are as at be by can do does for from how i in is it my of on or so the this to "
  + "what when where which who why with you your me we cant dont wont doesnt isnt arent wasnt werent hasnt havent "
  + "hadnt shouldnt wouldnt couldnt its thats youre theyre weve ive im should would will").split(" "));

const FIELD_WEIGHTS = { title: 10, keywords: 8, topicTitle: 4, summary: 3, breadcrumb: 2, text: 1 };
const MATCH_FACTOR = { exact: 1, prefix: 0.7, fuzzy: 0.45 };
const WORD = /[\p{L}\p{N}]+/gu;
const TOKEN_WORD = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;

export const normalize = (s) => String(s ?? "").toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
const stripApostrophes = (s) => s.replace(/['’]/g, "");
const collapseWs = (s) => normalize(s).replace(/\s+/g, " ").trim();

/** Light English stemmer: enough to make "files"/"file", "save"/"saving", "importing"/"imported"/"import" meet. */
export function stem(t) {
  if (t.length <= 3 || /^\d+$/.test(t)) return t;
  if (t === "using" || t === "used") return "use";
  if (t.endsWith("ies") && t.length > 4) return `${t.slice(0, -3)}y`;
  if (/(?:ches|shes|sses|xes|zes)$/.test(t)) return t.slice(0, -2);
  if (t.endsWith("s") && !/(?:ss|us|is)$/.test(t)) t = t.slice(0, -1);
  if (t.endsWith("ing") && t.length > 5) t = t.slice(0, -3);
  else if (t.endsWith("ed") && t.length > 4) t = t.slice(0, -2);
  if (t.endsWith("e") && t.length >= 4 && !/(?:ee|oe|ye)$/.test(t)) t = t.slice(0, -1);
  return t;
}

/** Normalised, stemmed terms of a string, in order (duplicates kept). */
export function terms(s) {
  return (stripApostrophes(normalize(s)).match(WORD) ?? []).map(stem);
}

/** Optimal String Alignment (Damerau–Levenshtein) distance with early exit: adjacent transpositions cost 1. */
export function editDistance(a, b, max = 2) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev2 = null;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  let prevBest = 0;
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let best = i;
    for (let j = 1; j <= b.length; j++) {
      let cost = Math.min(
        prev[j] + 1,
        cur[j - 1] + 1,
        prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        cost = Math.min(cost, prev2[j - 2] + 1);
      }
      cur[j] = cost;
      if (cost < best) best = cost;
    }
    if (best > max && prevBest >= max) return max + 1;
    prev2 = prev;
    prev = cur;
    prevBest = best;
  }
  return prev[b.length];
}

/** Parses a query into the terms to look up. Stopwords are dropped unless the query is nothing but stopwords. */
export function queryTerms(query) {
  const raw = stripApostrophes(normalize(query)).match(WORD) ?? [];
  const kept = raw.filter((w) => !STOPWORDS.has(w));
  const words = kept.length ? kept : raw;
  const out = [];
  words.forEach((w, i) => {
    const t = stem(w);
    if (!out.some((o) => o.term === t)) out.push({ term: t, word: w, last: i === words.length - 1 });
  });
  return out;
}

export class HelpIndex {
  /**
   * @param docs [{ id, topicId, topicTitle, title, breadcrumb, summary, keywords: [], text }]
   */
  constructor(docs) {
    this.docs = docs;
    this.postings = new Map();          // term -> Map(docIndex -> weight)
    docs.forEach((doc, d) => {
      for (const [field, w] of Object.entries(FIELD_WEIGHTS)) {
        const value = field === "keywords" ? (doc.keywords ?? []).join(" ") : doc[field];
        const counts = new Map();
        for (const t of terms(value)) counts.set(t, (counts.get(t) ?? 0) + 1);
        for (const [t, n] of counts) {
          const weight = w * (field === "text" ? Math.min(n, 4) : 1);
          let p = this.postings.get(t);
          if (!p) this.postings.set(t, (p = new Map()));
          p.set(d, (p.get(d) ?? 0) + weight);
        }
      }
      doc._norm = { title: collapseWs(doc.title), text: collapseWs(`${doc.summary ?? ""} ${doc.text ?? ""}`) };
    });
    this.vocab = [...this.postings.keys()].sort();
  }

  /** Vocabulary terms starting with `p` (binary search into the sorted vocabulary). */
  #withPrefix(p) {
    let lo = 0, hi = this.vocab.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (this.vocab[mid] < p) lo = mid + 1; else hi = mid; }
    const out = [];
    for (let i = lo; i < this.vocab.length && this.vocab[i].startsWith(p); i++) out.push(this.vocab[i]);
    return out;
  }

  /** Expands one query term into [{ term, kind }] that exist in the index. */
  expand(q) {
    const out = [];
    if (this.postings.has(q.term)) out.push({ term: q.term, kind: "exact" });
    // Prefix: always for the word being typed, otherwise for words long enough not to explode ("reconcil" -> "reconciliation").
    const prefixFrom = [q.term, q.word].filter((v, i, a) => a.indexOf(v) === i);
    if (q.last ? q.word.length >= 1 : q.word.length >= 3) {
      for (const p of prefixFrom) for (const t of this.#withPrefix(p)) if (!out.some((o) => o.term === t)) out.push({ term: t, kind: "prefix" });
    }
    if (!out.length && q.word.length >= 4) {
      const max = q.word.length >= 8 ? 2 : 1;
      for (const t of this.vocab) {
        if (Math.abs(t.length - q.term.length) > max) continue;
        if (editDistance(q.term, t, max) <= max) out.push({ term: t, kind: "fuzzy" });
      }
    }
    return out;
  }

  /**
   * @returns {{ results: [{ doc, score, partial, matched: Set<string> }], terms: [{term, expansions}] }}
   * `matched` holds the index terms that matched; pass it to matcher() to highlight.
   */
  search(query, { limit = 30 } = {}) {
    const qs = queryTerms(query);
    if (!qs.length) return { results: [], terms: [] };
    const expanded = qs.map((q) => ({ ...q, expansions: this.expand(q) }));
    const perDoc = new Map();          // doc -> { score, hits, matched }
    expanded.forEach((q, qi) => {
      const best = new Map();          // doc -> [score, term]
      for (const e of q.expansions) {
        const f = MATCH_FACTOR[e.kind];
        for (const [d, w] of this.postings.get(e.term)) {
          const s = w * f;
          const cur = best.get(d);
          if (!cur || s > cur[0]) best.set(d, [s, e.term, cur ? cur[2].add(e.term) : new Set([e.term])]);
          else cur[2].add(e.term);
        }
      }
      for (const [d, [s, , matchedTerms]] of best) {
        let r = perDoc.get(d);
        if (!r) perDoc.set(d, (r = { score: 0, hits: new Set(), matched: new Set() }));
        r.score += s;
        r.hits.add(qi);
        for (const t of matchedTerms) r.matched.add(t);
      }
    });

    const phrase = collapseWs(query);
    const score = ([d, r]) => {
      const doc = this.docs[d];
      let s = r.score;
      if (phrase.length > 2 && doc._norm.title.includes(phrase)) s += 15;
      else if (phrase.length > 2 && phrase.includes(" ") && doc._norm.text.includes(phrase)) s += 6;
      if (doc.level === 1) s *= 1.1;   // a whole topic is a slightly better answer than one of its sections
      return s;
    };
    let entries = [...perDoc].filter(([, r]) => r.hits.size === expanded.length);
    let partial = false;
    if (!entries.length && expanded.length > 1) {
      partial = true;
      entries = [...perDoc].map(([d, r]) => [d, { ...r, score: r.score * (r.hits.size / expanded.length) }]);
    }
    const results = entries
      .map((e) => ({ doc: this.docs[e[0]], score: score(e), partial, matched: e[1].matched }))
      .sort((a, b) => b.score - a.score || a.doc.order - b.doc.order)
      .slice(0, limit);
    return { results, terms: expanded };
  }
}

/** A predicate telling whether a word (as written in the text) is one of the matched terms. */
export function matcher(matched) {
  return (word) => matched.has(stem(stripApostrophes(normalize(word))));
}

/** [[start, end], ...] character ranges of matched words in `text`. */
export function hitRanges(text, isHit) {
  const out = [];
  TOKEN_WORD.lastIndex = 0;
  for (let m; (m = TOKEN_WORD.exec(text));) if (isHit(m[0])) out.push([m.index, m.index + m[0].length]);
  return out;
}

/**
 * A short excerpt of `text` around the first hit, as [{ text, hit }] segments (render with textContent, never HTML).
 */
export function snippet(text, isHit, { radius = 70 } = {}) {
  const src = String(text ?? "").replace(/\s+/g, " ").trim();
  if (!src) return [];
  const ranges = hitRanges(src, isHit);
  let from = 0, to = Math.min(src.length, radius * 2);
  if (ranges.length) {
    from = Math.max(0, ranges[0][0] - radius);
    to = Math.min(src.length, ranges[0][1] + radius);
    if (from > 0) { const sp = src.indexOf(" ", from); if (sp > 0 && sp < ranges[0][0]) from = sp + 1; }
    if (to < src.length) { const sp = src.lastIndexOf(" ", to); if (sp > ranges[0][1]) to = sp; }
  } else if (to < src.length) {
    const sp = src.lastIndexOf(" ", to);
    if (sp > 0) to = sp;
  }
  const segs = [];
  if (from > 0) segs.push({ text: "…", hit: false });
  let pos = from;
  for (const [a, b] of ranges) {
    if (b <= from || a >= to) continue;
    if (a > pos) segs.push({ text: src.slice(pos, a), hit: false });
    const start = Math.max(a, pos);
    const end = Math.min(b, to);
    if (end > start) segs.push({ text: src.slice(start, end), hit: true });
    pos = end;
  }
  if (pos < to) segs.push({ text: src.slice(pos, to), hit: false });
  if (to < src.length) segs.push({ text: "…", hit: false });
  return segs;
}
