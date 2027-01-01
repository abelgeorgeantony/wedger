/* paths.js — pure POSIX relative workspace paths, `include` directive parsing/rewriting,
 * include-graph traversal, sidebar file-tree building, and tab-label disambiguation.
 * Zero DOM, zero storage, zero engine calls.
 */
import { extOf } from "./core.js";

export const KNOWN_EXTS = [".journal", ".hledger", ".prices", ".timeclock", ".timedot", ".csv", ".rules"];
export const CONFIG_FILE = "wedger.config";
export const isConfigFile = (p) => String(p ?? "").toLowerCase() === CONFIG_FILE;
export const JOURNAL_EXTS = [".journal", ".hledger"];
export const isJournalExt = (extOrPath) => {
  const e = String(extOrPath ?? "").startsWith(".") ? String(extOrPath).toLowerCase() : extOf(String(extOrPath ?? ""));
  return e === ".journal" || e === ".hledger";
};
export const isJournalSyntaxExt = (extOrPath) => {
  const e = String(extOrPath ?? "").startsWith(".") ? String(extOrPath).toLowerCase() : extOf(String(extOrPath ?? ""));
  return e === ".journal" || e === ".hledger" || e === ".prices";
};
export const MAX_SEGMENT_LENGTH = 100;
export const MAX_PATH_LENGTH = 200;
export const IGNORED_FOLDER_NAMES = new Set(["node_modules", "__pycache__"]);

const ILLEGAL_CHARS_RE = /['":<>|?*[\]]/;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]/;
/** Characters disallowed inside a single path segment (shared with import sanitizers; preserves `&`). */
export const SANITIZE_SEGMENT_RE = /[<>:"/\\|?*[\]'\x00-\x1f\x7f]/g;
const COMMENT_START_RE = /^comment(?:\s|$)/;
const COMMENT_END_RE = /^end[ \t]+comment(?:\s|$)/;
const INCLUDE_LINE_RE = /^(!?include)([ \t]+)(.*)$/;
const GLOB_CHARS_RE = /[*?[\]]/;

/* ------------------------------------------------------------------- path basics */
export function dirname(path) {
  const s = String(path ?? "");
  const i = s.lastIndexOf("/");
  return i < 0 ? "" : s.slice(0, i);
}

export function basename(path) {
  const s = String(path ?? "");
  const i = s.lastIndexOf("/");
  return i < 0 ? s : s.slice(i + 1);
}

export function joinPath(...parts) {
  return parts.map((p) => String(p ?? "").replace(/^\/+|\/+$/g, "")).filter(Boolean).join("/");
}

/** Ancestor folder paths from outermost to innermost: "a/b/c.journal" -> ["a", "a/b"]. */
export function parentFolders(path) {
  const dir = dirname(path);
  if (!dir) return [];
  const segs = dir.split("/").filter(Boolean);
  const out = [];
  for (let i = 0; i < segs.length; i++) out.push(segs.slice(0, i + 1).join("/"));
  return out;
}

/** Normalizes a folder path (trims, converts '\' to '/', strips leading/trailing '/', collapses '//'). */
export function normalizeFolderPath(raw) {
  return String(raw ?? "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\/{2,}/g, "/");
}

/** Normalizes a file path and appends `fallbackExt` when no known extension is present. */
export function normalizePath(raw, fallbackExt = ".journal") {
  const clean = String(raw ?? "")
    .trim()
    .replaceAll("\\", "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\/{2,}/g, "/");
  if (!clean) return "";
  if (!fallbackExt) return clean;
  const base = basename(clean);
  return KNOWN_EXTS.some((e) => base.toLowerCase().endsWith(e)) ? clean : `${clean}${fallbackExt}`;
}

export function validateSegmentName(seg, kind = "Name", { isFolder = false } = {}) {
  const s = String(seg ?? "");
  if (!s) return `${kind} cannot be empty.`;
  if (s.includes("/") || s.includes("\\")) return `${kind} cannot contain slashes.`;
  if (s === "." || s === "..") return `${kind} cannot be "." or "..".`;
  if (s.startsWith(".")) return `${kind} cannot start with a dot.`;
  if (/[ .]$/.test(s)) return `${kind} cannot end with a space or dot.`;
  if ((isFolder || kind === "Folder name") && IGNORED_FOLDER_NAMES.has(s.toLowerCase())) {
    return `${kind} "${s}" is reserved and skipped by sync.`;
  }
  if (ILLEGAL_CHARS_RE.test(s)) return `${kind} cannot contain quotes, colons, brackets, or any of < > | ? *.`;
  if (CONTROL_CHARS_RE.test(s)) return `${kind} contains control characters.`;
  if (s.length > MAX_SEGMENT_LENGTH) return `${kind} is too long.`;
  return null;
}

function validateSegment(seg, kind = "Segment", opts) {
  return validateSegmentName(seg, kind, opts);
}

/** Validates a folder path (empty string is allowed unless `allowEmpty: false`). */
export function validateFolderPath(folder, { allowEmpty = true, ignore = null, existingPaths = null, existingFolders = null } = {}) {
  const raw = String(folder ?? "");
  if (!raw) return allowEmpty ? null : "Folder path cannot be empty.";
  if (raw.includes("\\")) return "Folder path cannot contain backslashes.";
  if (raw.startsWith("/") || raw.endsWith("/")) return "Folder path cannot start or end with a slash.";
  if (raw.length > MAX_PATH_LENGTH) return "Folder path is too long.";
  const segs = raw.split("/");
  for (const seg of segs) {
    const err = validateSegment(seg, "Folder name", { isFolder: true });
    if (err) return err;
  }
  if (isConfigFile(segs[0])) {
    return `Cannot use folder "${CONFIG_FILE}" because it is reserved for Wedger settings.`;
  }
  if (existingPaths) {
    const fileByLower = new Map();
    for (const p of existingPaths) {
      if (p) fileByLower.set(String(p).toLowerCase(), String(p));
    }
    let prefix = "";
    for (const seg of segs) {
      prefix = prefix ? `${prefix}/${seg}` : seg;
      const hit = fileByLower.get(prefix.toLowerCase());
      if (hit) return `Cannot use folder "${prefix}" because a file with that name already exists.`;
    }
  }
  if (existingFolders) {
    const ignorePrefix = ignore ? `${ignore}/` : null;
    const folderByLower = new Map();
    for (const f of existingFolders) {
      if (!f) continue;
      if (ignore && (f === ignore || f.startsWith(ignorePrefix))) continue;
      folderByLower.set(String(f).toLowerCase(), String(f));
      for (const anc of parentFolders(f)) {
        if (ignore && (anc === ignore || anc.startsWith(ignorePrefix))) continue;
        if (!folderByLower.has(anc.toLowerCase())) folderByLower.set(anc.toLowerCase(), anc);
      }
    }
    const exactHit = folderByLower.get(raw.toLowerCase());
    if (exactHit) return `A folder named "${exactHit}" already exists.`;
    let prefix = "";
    for (let i = 0; i < segs.length - 1; i++) {
      prefix = prefix ? `${prefix}/${segs[i]}` : segs[i];
      const hit = folderByLower.get(prefix.toLowerCase());
      if (hit && hit !== prefix) {
        return `A folder named "${hit}" already exists (names differ only in case).`;
      }
    }
  }
  return null;
}

/**
 * Validates a workspace relative file path. Returns an error message string, or null when valid.
 * Checks segment rules, extension allowlist, case-insensitive collisions, and file-vs-folder prefix collisions.
 */
export function validatePath(path, { ignore = null, ignoreFolder = null, existingPaths = null, existingFolders = null, exists = null, allowConfigFile = false } = {}) {
  const raw = String(path ?? "");
  if (!raw) return "Filename cannot be empty.";
  if (raw.includes("\\")) return "Filename cannot contain backslashes.";
  if (raw.startsWith("/") || raw.endsWith("/")) return "Path cannot start or end with a slash.";
  if (raw.length > MAX_PATH_LENGTH) return "Path is too long.";
  const segs = raw.split("/");
  for (let i = 0; i < segs.length; i++) {
    const isLast = i === segs.length - 1;
    const err = validateSegment(segs[i], isLast ? "Filename" : "Folder name", { isFolder: !isLast });
    if (err) return err;
  }
  if (isConfigFile(raw)) {
    if (!allowConfigFile) return `"${CONFIG_FILE}" is a reserved settings file.`;
    if (raw !== CONFIG_FILE) return `Settings file must be named "${CONFIG_FILE}".`;
  } else {
    if (segs.length > 1 && isConfigFile(segs[0])) {
      return `Cannot place a file inside "${CONFIG_FILE}" because it is reserved for Wedger settings.`;
    }
    const base = segs[segs.length - 1];
    if (!KNOWN_EXTS.includes(extOf(base))) return `Use one of: ${KNOWN_EXTS.join(", ")}`;
  }

  const rawLower = raw.toLowerCase();
  const ignoreFolderPrefix = ignoreFolder ? `${ignoreFolder}/` : null;
  const isIgnoredFolder = (f) => Boolean(ignoreFolder && (f === ignoreFolder || f.startsWith(ignoreFolderPrefix)));
  const fileByLower = existingPaths ? new Map() : null;
  const folderByLower = (existingPaths || existingFolders) ? new Map() : null;

  if (existingPaths) {
    for (const p of existingPaths) {
      if (!p || p === ignore) continue;
      const s = String(p);
      fileByLower.set(s.toLowerCase(), s);
      for (const anc of parentFolders(s)) {
        if (isIgnoredFolder(anc)) continue;
        const al = anc.toLowerCase();
        if (!folderByLower.has(al)) folderByLower.set(al, anc);
      }
    }
  }
  if (existingFolders) {
    for (const f of existingFolders) {
      if (!f || isIgnoredFolder(String(f))) continue;
      const s = String(f);
      const sl = s.toLowerCase();
      if (!folderByLower.has(sl)) folderByLower.set(sl, s);
      for (const anc of parentFolders(s)) {
        if (isIgnoredFolder(anc)) continue;
        const al = anc.toLowerCase();
        if (!folderByLower.has(al)) folderByLower.set(al, anc);
      }
    }
  }

  if (fileByLower) {
    const fileHit = fileByLower.get(rawLower);
    if (fileHit) return `A file named "${fileHit}" already exists.`;
    for (const ancestor of parentFolders(raw)) {
      const ancFile = fileByLower.get(ancestor.toLowerCase());
      if (ancFile) {
        return `Cannot place a file inside "${ancFile}" because a file with that name already exists.`;
      }
    }
  } else if (raw !== ignore && exists?.(raw)) {
    return `A file named "${raw}" already exists.`;
  }

  if (folderByLower) {
    if (folderByLower.has(rawLower)) {
      return `Cannot name a file "${raw}" because a folder with that name already exists.`;
    }
    for (const ancestor of parentFolders(raw)) {
      const existingFolder = folderByLower.get(ancestor.toLowerCase());
      if (existingFolder && existingFolder !== ancestor) {
        return `A folder named "${existingFolder}" already exists (names differ only in case).`;
      }
    }
  }
  return null;
}

/** Builds `<dir>/<stem><suffix><ext>` preserving directory prefix and length limits. */
export function suffixedPath(path, suffix, exists) {
  const dir = dirname(path);
  const base = basename(path);
  const ext = extOf(base);
  const rawStem = base.slice(0, base.length - ext.length);
  const dirPrefix = dir ? `${dir}/` : "";
  const fit = (tag) => {
    const maxBySeg = MAX_SEGMENT_LENGTH - ext.length - tag.length;
    const maxByTotal = MAX_PATH_LENGTH - dirPrefix.length - ext.length - tag.length;
    const maxStem = Math.max(1, Math.min(maxBySeg, maxByTotal));
    return `${dirPrefix}${rawStem.slice(0, maxStem)}${tag}${ext}`;
  };
  let candidate = fit(suffix), n = 2;
  while (exists(candidate)) candidate = fit(`${suffix}-${n++}`);
  return candidate;
}

/* --------------------------------------------------------------- include resolution */
export const isGlobPattern = (target) => GLOB_CHARS_RE.test(String(target ?? ""));

/**
 * Resolves an `include` target relative to `fromFile`.
 * Returns { ok: true, path } or { ok: false, reason: "empty"|"absolute"|"escapes-root"|"invalid" }.
 */
export function resolveIncludePath(fromFile, rawTarget) {
  const cleaned = String(rawTarget ?? "").trim().replaceAll("\\", "/");
  if (!cleaned) return { ok: false, reason: "empty" };
  if (cleaned.startsWith("/") || /^[A-Za-z]:\//.test(cleaned)) {
    return { ok: false, reason: "absolute" };
  }
  const baseDir = dirname(fromFile);
  const stack = baseDir ? baseDir.split("/").filter(Boolean) : [];
  for (const seg of cleaned.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      if (!stack.length) return { ok: false, reason: "escapes-root" };
      stack.pop();
      continue;
    }
    stack.push(seg);
  }
  if (!stack.length) return { ok: false, reason: "invalid" };
  return { ok: true, path: stack.join("/") };
}

/** Computes the cleanest POSIX relative path from `fromFile`'s folder to `targetFile`. */
export function relativeIncludePath(fromFile, targetFile) {
  const fromDir = dirname(fromFile);
  const fromSegs = fromDir ? fromDir.split("/").filter(Boolean) : [];
  const toSegs = String(targetFile ?? "").split("/").filter(Boolean);
  let common = 0;
  while (common < fromSegs.length && common < toSegs.length - 1 && fromSegs[common] === toSegs[common]) {
    common++;
  }
  const ups = fromSegs.length - common;
  return [...Array(ups).fill(".."), ...toSegs.slice(common)].join("/");
}

/**
 * Scans journal text for `include` and `!include` directives, skipping `comment ... end comment` blocks.
 * Returns [{ line (1-based), directive, rawTarget, fromCol, toCol, isGlob }].
 */
export function parseIncludeDirectives(text) {
  const lines = String(text ?? "").split(/\r\n|\n|\r/);
  const out = [];
  let inComment = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (inComment) {
      if (COMMENT_END_RE.test(line)) inComment = false;
      continue;
    }
    if (COMMENT_START_RE.test(line)) {
      inComment = true;
      continue;
    }
    const m = INCLUDE_LINE_RE.exec(line);
    if (!m) continue;
    const [, directive, sep, rest] = m;
    const prefixLen = directive.length + sep.length;
    // Strip trailing inline comment (` ; ...`) if preceded by whitespace (matches journal-highlight.js).
    const cIdx = rest.search(/\s;/);
    const body = cIdx >= 0 ? rest.slice(0, cIdx) : rest;
    const leadWs = body.match(/^[ \t]*/)[0].length;
    const trimmed = body.slice(leadWs).replace(/[ \t]+$/, "");
    if (!trimmed) continue;
    const fromCol = prefixLen + leadWs;
    const toCol = fromCol + trimmed.length;
    out.push({
      line: i + 1,
      directive,
      rawTarget: trimmed,
      fromCol,
      toCol,
      isGlob: isGlobPattern(trimmed),
    });
  }
  return out;
}

/**
 * Surgically rewrites `include` lines in `text` (belonging to `fromFile`) that resolve to `oldTarget`
 * so they point to `newTarget`, preserving comments, indentation, `!include`, and line endings.
 */
export function rewriteIncludeReferences(text, fromFile, oldTarget, newTarget) {
  const src = String(text ?? "");
  const directives = parseIncludeDirectives(src);
  const byLine = new Map();
  for (const d of directives) {
    if (d.isGlob) continue;
    const res = resolveIncludePath(fromFile, d.rawTarget);
    if (res.ok && res.path === oldTarget) byLine.set(d.line, d);
  }
  if (!byLine.size) return { text: src, count: 0 };

  const nextRel = relativeIncludePath(fromFile, newTarget);
  const parts = src.split(/(\r\n|\n|\r)/);
  let lineNo = 1;
  let count = 0;
  for (let i = 0; i < parts.length; i += 2) {
    const d = byLine.get(lineNo);
    if (d) {
      const line = parts[i];
      parts[i] = `${line.slice(0, d.fromCol)}${nextRel}${line.slice(d.toCol)}`;
      count++;
    }
    lineNo++;
  }
  return { text: parts.join(""), count };
}

/**
 * Single-pass rewrite of `include` directives in `text` after a batch of file moves (`oldToNew`: Map<oldPath, newPath>).
 * Handles both:
 *  - incoming references to moved targets (e.g. `2025.journal` -> `archive/2025.journal`)
 *  - relative references inside a journal that itself moved to a different folder (`oldFromFile` -> `newFromFile`).
 */
export function rewriteIncludesForMove(text, oldFromFile, newFromFile, oldToNew, existsAfterMove) {
  const src = String(text ?? "");
  const directives = parseIncludeDirectives(src);
  if (!directives.length) return { text: src, count: 0 };

  const folderChanged = dirname(oldFromFile) !== dirname(newFromFile);
  const replacements = new Map(); // line -> { fromCol, toCol, nextRel }

  for (const d of directives) {
    if (d.isGlob) continue;
    const resolvedOld = resolveIncludePath(oldFromFile, d.rawTarget);
    if (!resolvedOld.ok) continue;
    const targetOld = resolvedOld.path;
    const targetNew = oldToNew.get(targetOld) ?? targetOld;
    const targetMoved = oldToNew.has(targetOld);
    if (!targetMoved && (!folderChanged || !existsAfterMove?.(targetNew))) continue;
    const nextRel = relativeIncludePath(newFromFile, targetNew);
    if (nextRel !== d.rawTarget) {
      replacements.set(d.line, { fromCol: d.fromCol, toCol: d.toCol, nextRel });
    }
  }
  if (!replacements.size) return { text: src, count: 0 };

  const parts = src.split(/(\r\n|\n|\r)/);
  let lineNo = 1;
  let count = 0;
  for (let i = 0; i < parts.length; i += 2) {
    const r = replacements.get(lineNo);
    if (r) {
      const line = parts[i];
      parts[i] = `${line.slice(0, r.fromCol)}${r.nextRel}${line.slice(r.toCol)}`;
      count++;
    }
    lineNo++;
  }
  return { text: parts.join(""), count };
}

/**
 * Transitively walks `include` directives starting from `rootFile`.
 * `readFile(path)` returns string content or null/undefined if the file does not exist.
 */
export function collectIncludeGraph(rootFile, readFile, { rootText = null } = {}) {
  const resolved = new Set();
  const missing = [];
  let hasGlob = false;
  let selfInclude = false;
  const visited = new Set([rootFile]);
  const queue = [{ file: rootFile, text: rootText ?? readFile(rootFile) }];

  while (queue.length) {
    const { file, text } = queue.shift();
    if (typeof text !== "string") continue;
    for (const d of parseIncludeDirectives(text)) {
      if (d.isGlob) { hasGlob = true; continue; }
      const res = resolveIncludePath(file, d.rawTarget);
      if (!res.ok) {
        missing.push({ fromFile: file, line: d.line, rawTarget: d.rawTarget, resolvedPath: null, reason: res.reason });
        continue;
      }
      if (res.path === rootFile) {
        selfInclude = true;
        continue;
      }
      const targetText = readFile(res.path);
      if (typeof targetText === "string") {
        resolved.add(res.path);
        if (!visited.has(res.path)) {
          visited.add(res.path);
          // Only journal files can transitively include further files directly.
          if (isJournalSyntaxExt(res.path)) queue.push({ file: res.path, text: targetText });
        }
        // hledger reads `<file>.csv.rules` implicitly alongside an included `.csv` file.
        if (extOf(res.path) === ".csv") {
          const rulesPath = `${res.path}.rules`;
          if (rulesPath.length <= MAX_PATH_LENGTH) {
            const rulesText = readFile(rulesPath);
            if (typeof rulesText === "string") {
              resolved.add(rulesPath);
              if (!visited.has(rulesPath)) {
                visited.add(rulesPath);
                queue.push({ file: rulesPath, text: rulesText });
              }
            } else {
              missing.push({ fromFile: file, line: d.line, rawTarget: rulesPath, resolvedPath: rulesPath, reason: "not-found" });
            }
          }
        }
      } else {
        missing.push({ fromFile: file, line: d.line, rawTarget: d.rawTarget, resolvedPath: res.path, reason: "not-found" });
      }
    }
  }
  return { resolved, missing, hasGlob, selfInclude };
}

/* ------------------------------------------------------------------- UI tree & tabs */
/**
 * Builds a deterministic nested folder/file tree from flat `{ name, ... }` records
 * plus optional explicit `folders` (so empty folders appear in the Explorer tree).
 * Folders sort alphabetically before files at each level.
 */
export function buildFileTree(files, folders = []) {
  const root = { children: [], _folders: new Map() };
  const ensureFolder = (folderPath) => {
    const segs = String(folderPath ?? "").split("/").filter(Boolean);
    let cur = root;
    let acc = "";
    for (const seg of segs) {
      acc = acc ? `${acc}/${seg}` : seg;
      let node = cur._folders.get(seg);
      if (!node) {
        node = { type: "folder", name: seg, path: acc, children: [], _folders: new Map() };
        cur._folders.set(seg, node);
        cur.children.push(node);
      }
      cur = node;
    }
    return cur;
  };

  for (const folder of folders ?? []) {
    if (folder) ensureFolder(folder);
  }
  for (const f of files ?? []) {
    const path = String(f?.name ?? "");
    if (!path) continue;
    const segs = path.split("/");
    const parent = segs.length > 1 ? ensureFolder(segs.slice(0, -1).join("/")) : root;
    parent.children.push({ type: "file", name: segs[segs.length - 1], path, file: f });
  }
  const finalize = (node) => {
    node.children.sort((a, b) => {
      if (a.type !== b.type) return a.type === "folder" ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
    for (const c of node.children) {
      if (c.type === "folder") finalize(c);
    }
    delete node._folders;
    return node.children;
  };
  return finalize(root);
}

/**
 * Computes minimal disambiguated display labels for open file paths.
 * Unique basenames show just the filename; colliding basenames add parent folder segments.
 */
export function disambiguateTabLabels(paths) {
  const unique = [...new Set((paths ?? []).filter(Boolean))];
  const groups = new Map();
  for (const p of unique) {
    const b = basename(p);
    if (!groups.has(b)) groups.set(b, []);
    groups.get(b).push(p);
  }
  const out = new Map();
  for (const [base, list] of groups) {
    if (list.length === 1) {
      out.set(list[0], base);
      continue;
    }
    const split = list.map((p) => ({ path: p, segs: p.split("/") }));
    for (const item of split) {
      let depth = 2;
      while (depth < item.segs.length) {
        const cand = item.segs.slice(-depth).join("/");
        const collision = split.some((other) => other.path !== item.path && other.segs.slice(-depth).join("/") === cand);
        if (!collision) break;
        depth++;
      }
      out.set(item.path, item.segs.slice(-Math.min(depth, item.segs.length)).join("/"));
    }
  }
  return out;
}
