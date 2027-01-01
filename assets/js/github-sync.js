// wedger/github-sync.js
//
// Production-grade GitHub REST API (Git Data + Contents API) sync client.
// Talks directly from the browser to https://api.github.com (native CORS, zero backend).
// Supports Fine-Grained Personal Access Tokens (Contents: Read & Write on a single repo)
// and classic `repo` PATs, exact Git blob SHA-1 diffing, atomic multi-file commits,
// unborn/empty repository bootstrapping, subfolder scoping, and two-way conflict detection.

import {
  CONFIG_FILE,
  MAX_PATH_LENGTH,
  validatePath,
  validateSegmentName,
} from "./shell/paths.js";
import { mergeConfigTexts } from "./shell/config.js";

const API_BASE = "https://api.github.com";
const API_VERSION = "2022-11-28";
const SESSION_KEY = "wedger_github_session";

function storageGet(storage, key) {
  try { return storage?.getItem(key) ?? null; } catch { return null; }
}
function storageSet(storage, key, value) {
  try { storage?.setItem(key, value); return true; } catch { return false; }
}
function storageRemove(storage, key) {
  try { storage?.removeItem(key); } catch { /* ignore */ }
}

/* ---------- UTF-8 safe Base64 helpers ---------- */
const utf8Enc = new TextEncoder();
const utf8StrictDec = new TextDecoder("utf-8", { fatal: true });
const utf8LooseDec = new TextDecoder("utf-8", { fatal: false });
let latin1Dec = null;
try { latin1Dec = new TextDecoder("windows-1252"); } catch { latin1Dec = null; }

export function encodeBase64Utf8(text) {
  const bytes = utf8Enc.encode(String(text ?? ""));
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/**
 * Decodes Base64 bytes as UTF-8, detecting non-UTF-8 encodings (e.g. Latin-1 / Windows-1252 CSVs)
 * so sync never enters an infinite re-download loop or silently corrupts bank exports.
 */
export function decodeBase64Utf8Checked(b64) {
  const clean = String(b64 ?? "").replace(/\s+/g, "");
  if (!clean) return { text: "", nonUtf8: false };
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  try {
    return { text: utf8StrictDec.decode(bytes), nonUtf8: false };
  } catch {
    const text = latin1Dec ? latin1Dec.decode(bytes) : utf8LooseDec.decode(bytes);
    return { text, nonUtf8: true };
  }
}

export function decodeBase64Utf8(b64) {
  return decodeBase64Utf8Checked(b64).text;
}

/* ---------- Concurrency pool helper ---------- */
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let idx = 0;
  const count = Math.min(Math.max(1, limit), items.length);
  const runners = Array.from({ length: count }, async () => {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await worker(items[i], i);
    }
  });
  await Promise.all(runners);
  return results;
}

/* ---------- Exact Git blob SHA-1 ("blob <byteLen>\0<utf8>") ---------- */
function sha1Bytes(data) {
  const len = data.length;
  const bitLen = len * 8;
  const paddedLen = ((len + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(paddedLen);
  buf.set(data);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  let h0 = 0x67452301, h1 = 0xefcdab89, h2 = 0x98badcfe, h3 = 0x10325476, h4 = 0xc3d2e1f0;
  const w = new Int32Array(80);

  for (let i = 0; i < paddedLen; i += 64) {
    for (let j = 0; j < 16; j++) w[j] = view.getInt32(i + j * 4, false);
    for (let j = 16; j < 80; j++) {
      const n = w[j - 3] ^ w[j - 8] ^ w[j - 14] ^ w[j - 16];
      w[j] = (n << 1) | (n >>> 31);
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4;
    for (let j = 0; j < 80; j++) {
      let f, k;
      if (j < 20) { f = (b & c) | (~b & d); k = 0x5a827999; }
      else if (j < 40) { f = b ^ c ^ d; k = 0x6ed9eba1; }
      else if (j < 60) { f = (b & c) | (b & d) | (c & d); k = 0x8f1bbcdc; }
      else { f = b ^ c ^ d; k = 0xca62c1d6; }
      const temp = (((a << 5) | (a >>> 27)) + f + e + k + w[j]) | 0;
      e = d; d = c; c = (b << 30) | (b >>> 2); b = a; a = temp;
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
  }
  return [h0, h1, h2, h3, h4].map((x) => (x >>> 0).toString(16).padStart(8, "0")).join("");
}

export function gitBlobSha(text) {
  const body = utf8Enc.encode(String(text ?? ""));
  const header = utf8Enc.encode(`blob ${body.length}\0`);
  const full = new Uint8Array(header.length + body.length);
  full.set(header, 0);
  full.set(body, header.length);
  return sha1Bytes(full);
}

/* ---------- Path & header helpers ---------- */
export function normalizeFolder(raw) {
  const clean = String(raw ?? "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").replace(/\/{2,}/g, "/");
  if (!clean) return "";
  if (clean.split("/").some((seg) => !seg || seg === "." || seg === "..")) {
    throw new Error("Folder path cannot contain '.' or '..' segments.");
  }
  return clean;
}

export function toRepoPath(filename, folder = "") {
  return folder ? `${folder}/${filename}` : filename;
}

function isSyncedRemotePath(relPath) {
  if (relPath === CONFIG_FILE) return true;
  return validatePath(relPath) === null;
}

function encodePathSegments(path) {
  return path.split("/").map(encodeURIComponent).join("/");
}

function parseTokenExpiration(raw) {
  if (!raw) return null;
  // GitHub sends e.g. "2026-12-31 00:00:00 UTC" or ISO-8601.
  const normalized = String(raw).trim().replace(/\s+UTC$/i, "Z").replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/, "$1T$2");
  const ts = Date.parse(normalized);
  return Number.isFinite(ts) ? new Date(ts).toISOString() : null;
}

function parseRetryAfterMs(headers) {
  const retryAfter = headers.get("retry-after");
  if (retryAfter) {
    const secs = Number(retryAfter);
    if (Number.isFinite(secs) && secs >= 0) return Math.max(5_000, Math.round(secs * 1000));
    const dateMs = Date.parse(retryAfter);
    if (Number.isFinite(dateMs)) return Math.max(5_000, dateMs - Date.now());
  }
  const reset = headers.get("x-ratelimit-reset");
  if (reset) {
    const ms = Number(reset) * 1000 - Date.now();
    if (Number.isFinite(ms) && ms > 0) return Math.max(5_000, Math.round(ms));
  }
  return 60_000;
}

function parseNextLinkPath(linkHeader) {
  if (!linkHeader) return null;
  const match = /<([^>]+)>;\s*rel="next"/i.exec(linkHeader);
  if (!match) return null;
  try {
    const u = new URL(match[1]);
    return `${u.pathname}${u.search}`;
  } catch {
    return null;
  }
}

function normalizePendingDeletesMap(pendingDeletes) {
  const out = new Map();
  if (!pendingDeletes) return out;
  if (pendingDeletes instanceof Map) {
    for (const [name, val] of pendingDeletes.entries()) {
      if (typeof name === "string" && name) {
        out.set(name, typeof val === "string" ? val : (val?.baseSha ?? null));
      }
    }
    return out;
  }
  if (Array.isArray(pendingDeletes) || pendingDeletes instanceof Set) {
    for (const item of pendingDeletes) {
      if (typeof item === "string" && item) out.set(item, null);
      else if (item && typeof item.name === "string" && item.name) out.set(item.name, item.baseSha ?? null);
    }
    return out;
  }
  if (typeof pendingDeletes === "object") {
    for (const [name, val] of Object.entries(pendingDeletes)) {
      if (name) out.set(name, typeof val === "string" ? val : (val?.baseSha ?? null));
    }
  }
  return out;
}

function normalizePendingRenamesMaps(pendingRenames) {
  const originToInfo = new Map(); // from -> { to, baseSha }
  const targets = new Set();
  if (!pendingRenames) return { originToInfo, targets };
  const entries = pendingRenames instanceof Map ? pendingRenames.entries() : Object.entries(pendingRenames);
  for (const [to, val] of entries) {
    if (!to || !val) continue;
    const from = typeof val === "string" ? val : val.from;
    const baseSha = typeof val === "object" ? (val.baseSha ?? null) : null;
    if (from && from !== to) {
      originToInfo.set(from, { to, baseSha });
      targets.add(to);
    }
  }
  return { originToInfo, targets };
}

/* ---------- Error formatting ---------- */
export class GitHubError extends Error {
  constructor(message, { status = 0, code = "api", details = null, retryAfterMs = null } = {}) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
    this.code = code;
    this.details = details;
    this.retryAfterMs = retryAfterMs;
  }
}

async function apiRequest(token, path, { method = "GET", body = null, allowStatuses = [], extraHeaders = null, signal = null } = {}) {
  const headers = {
    "Accept": "application/vnd.github+json",
    "X-GitHub-Api-Version": API_VERSION,
  };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  if (body != null) headers["Content-Type"] = "application/json";
  if (extraHeaders) Object.assign(headers, extraHeaders);

  let res;
  try {
    res = await fetch(`${API_BASE}${path}`, {
      method,
      headers,
      body: body != null ? JSON.stringify(body) : undefined,
      cache: "no-store",
      signal: signal ?? undefined,
    });
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new GitHubError("GitHub request was cancelled.", { status: 0, code: "aborted", details: err });
    }
    throw new GitHubError("Could not reach GitHub. Check your internet connection.", { status: 0, code: "network", details: err });
  }

  const tokenExpiresAt = parseTokenExpiration(res.headers.get("github-authentication-token-expiration"));
  if (tokenExpiresAt && token && token === GitHubSync.token && tokenExpiresAt !== GitHubSync.tokenExpiresAt) {
    GitHubSync.tokenExpiresAt = tokenExpiresAt;
    GitHubSync.saveSession();
  }

  let data = null;
  const text = await res.text();
  if (text) {
    try { data = JSON.parse(text); } catch { data = { message: text }; }
  }

  if (res.ok || allowStatuses.includes(res.status)) {
    return { status: res.status, data, headers: res.headers, tokenExpiresAt };
  }

  const msg = data?.message || `GitHub API error (${res.status})`;
  if (res.status === 401) {
    throw new GitHubError("Your GitHub token is invalid, expired, or has been revoked. Generate a new token to reconnect.", { status: 401, code: "unauthorized", details: data });
  }
  const remaining = res.headers.get("x-ratelimit-remaining");
  const hasRetryAfter = !!res.headers.get("retry-after");
  const isRateLimit = res.status === 429 || (res.status === 403 && (remaining === "0" || hasRetryAfter || /rate limit|abuse/i.test(msg)));
  if (isRateLimit) {
    const retryAfterMs = parseRetryAfterMs(res.headers);
    const mins = Math.max(1, Math.ceil(retryAfterMs / 60_000));
    throw new GitHubError(`GitHub API rate limit reached. Try again in about ${mins} min.`, {
      status: res.status, code: "ratelimit", details: data, retryAfterMs,
    });
  }
  if (res.status === 403) {
    const isRepoScoped = path.startsWith("/repos/");
    const hint = isRepoScoped
      ? `GitHub denied permission (${msg}). Make sure your token has "Contents: Read and write" access to this repository (and organization approval, if applicable).`
      : `GitHub denied permission (${msg}). Make sure your token grants access to your repositories (select "Only select repositories" or "All repositories", not "Public Repositories (read-only)").`;
    throw new GitHubError(hint, { status: 403, code: "forbidden", details: data });
  }
  if (res.status === 404) {
    throw new GitHubError(`Not found on GitHub (${msg}). GitHub returns "Not Found" for private repositories your token isn't allowed to access — verify the repository name, branch, and your token's Repository access.`, { status: 404, code: "not_found", details: data });
  }
  if (res.status === 409) {
    throw new GitHubError(msg, { status: 409, code: "conflict", details: data });
  }
  if (res.status === 422) {
    throw new GitHubError(msg, { status: 422, code: "unprocessable", details: data });
  }
  throw new GitHubError(msg, { status: res.status, code: "api", details: data });
}

/* ---------- Public GitHub Sync Manager ---------- */
export const GitHubSync = {
  SESSION_KEY,
  token: null,
  user: null,           // { login, name, email, avatarUrl, htmlUrl }
  repo: null,           // { owner, name, fullName, branch, folder, private, htmlUrl, defaultBranch }
  headSha: null,        // latest known branch HEAD commit SHA
  expired: false,       // true when token expired with unsynced local changes preserved
  tokenExpiresAt: null, // ISO timestamp from github-authentication-token-expiration header (if any)
  remember: true,       // true -> localStorage, false -> sessionStorage

  workspaceId() {
    if (!this.repo) return null;
    const f = this.repo.folder ? `/${this.repo.folder}` : "";
    return `github_${this.repo.owner}/${this.repo.name}@${this.repo.branch}${f}`;
  },

  restoreSession() {
    const lsRaw = storageGet(globalThis.localStorage, SESSION_KEY);
    const ssRaw = lsRaw ? null : storageGet(globalThis.sessionStorage, SESSION_KEY);
    const raw = lsRaw || ssRaw;
    const fromSessionStorage = !lsRaw && !!ssRaw;
    if (!raw) return null;
    try {
      const s = JSON.parse(raw);
      const validIdentity = s?.user?.login && s?.repo?.owner && s?.repo?.name && s?.repo?.branch;
      if (validIdentity && (s?.token || s?.expired === true)) {
        this.token = s.token || null;
        this.expired = !s.token && s.expired === true;
        this.user = s.user;
        this.repo = {
          owner: s.repo.owner,
          name: s.repo.name,
          fullName: `${s.repo.owner}/${s.repo.name}`,
          branch: s.repo.branch,
          folder: s.repo.folder || "",
          private: !!s.repo.private,
          htmlUrl: s.repo.htmlUrl || `https://github.com/${s.repo.owner}/${s.repo.name}`,
          defaultBranch: s.repo.defaultBranch || s.repo.branch,
        };
        this.headSha = s.headSha || null;
        this.tokenExpiresAt = s.tokenExpiresAt || null;
        this.remember = s.remember !== undefined ? !!s.remember : !fromSessionStorage;
        return {
          user: this.user,
          repo: this.repo,
          headSha: this.headSha,
          expired: this.expired,
          tokenExpiresAt: this.tokenExpiresAt,
          remember: this.remember,
        };
      }
    } catch { /* corrupt session */ }
    storageRemove(globalThis.localStorage, "wedger_github_session_moved");
    storageRemove(globalThis.localStorage, SESSION_KEY);
    storageRemove(globalThis.sessionStorage, SESSION_KEY);
    return null;
  },

  saveSession() {
    if ((!this.token && !this.expired) || !this.user || !this.repo) return;
    const payload = JSON.stringify({
      token: this.token,
      expired: !!this.expired,
      user: this.user,
      repo: this.repo,
      headSha: this.headSha,
      tokenExpiresAt: this.tokenExpiresAt,
      remember: this.remember !== false,
    });
    if (this.remember === false) {
      storageSet(globalThis.sessionStorage, SESSION_KEY, payload);
      if (storageGet(globalThis.localStorage, SESSION_KEY) != null) {
        // Distinguish moving the session to sessionStorage from an explicit sign-out for sibling tabs.
        storageSet(globalThis.localStorage, "wedger_github_session_moved", String(Date.now()));
        storageRemove(globalThis.localStorage, SESSION_KEY);
      }
    } else {
      storageRemove(globalThis.localStorage, "wedger_github_session_moved");
      storageSet(globalThis.localStorage, SESSION_KEY, payload);
      storageRemove(globalThis.sessionStorage, SESSION_KEY);
    }
  },

  /**
   * Clears the secret token while preserving workspace metadata (`expired: true`) so reloading
   * before reconnecting NEVER falls back to guest or wipes unsynced local edits!
   */
  clearTokenOnly() {
    this.token = null;
    this.expired = true;
    if (this.user && this.repo) {
      this.saveSession();
    } else {
      storageRemove(globalThis.localStorage, SESSION_KEY);
      storageRemove(globalThis.sessionStorage, SESSION_KEY);
    }
  },

  logout() {
    this.token = null;
    this.user = null;
    this.repo = null;
    this.headSha = null;
    this.expired = false;
    this.tokenExpiresAt = null;
    this.remember = true;
    storageRemove(globalThis.localStorage, "wedger_github_session_moved");
    storageRemove(globalThis.localStorage, SESSION_KEY);
    storageRemove(globalThis.sessionStorage, SESSION_KEY);
  },

  /* ---------- Interactive setup helpers ---------- */
  async verifyToken(rawToken, { signal = null } = {}) {
    const token = String(rawToken ?? "").trim();
    if (!token) throw new GitHubError("Please paste a GitHub personal access token.", { code: "validation" });
    const { data, headers, tokenExpiresAt } = await apiRequest(token, "/user", { signal });
    const hasScopesHeader = headers.has("x-oauth-scopes");
    const scopes = (headers.get("x-oauth-scopes") || "").split(",").map((s) => s.trim()).filter(Boolean);
    const isFineGrained = token.startsWith("github_pat_");
    const isClassic = token.startsWith("ghp_") || (!isFineGrained && hasScopesHeader);
    return {
      token,
      isFineGrained,
      isClassic,
      scopes,
      tokenExpiresAt,
      user: {
        login: data.login,
        name: data.name || data.login,
        email: data.email || `${data.login}@users.noreply.github.com`,
        avatarUrl: data.avatar_url || null,
        htmlUrl: data.html_url || `https://github.com/${data.login}`,
      },
    };
  },

  async listRepos(token, { maxPages = 5, signal = null } = {}) {
    const out = [];
    let nextPath = "/user/repos?affiliation=owner,collaborator,organization_member&sort=updated&per_page=100";
    let page = 0;
    let truncated = false;
    while (nextPath && page < maxPages) {
      page++;
      const { data, headers } = await apiRequest(token, nextPath, { signal });
      if (!Array.isArray(data)) break;
      for (const r of data) {
        out.push({
          owner: r.owner?.login || "",
          name: r.name,
          fullName: r.full_name,
          private: !!r.private,
          defaultBranch: r.default_branch || "main",
          htmlUrl: r.html_url,
          updatedAt: r.updated_at,
          canPush: r.permissions ? r.permissions.push !== false : true,
        });
      }
      const next = parseNextLinkPath(headers.get("link"));
      if (next && page >= maxPages) {
        truncated = true;
        break;
      }
      nextPath = next;
    }
    out.truncated = truncated;
    return out;
  },

  async getRepo(token, owner, name, { signal = null } = {}) {
    const { data } = await apiRequest(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`, { signal });
    return {
      owner: data.owner?.login || owner,
      name: data.name || name,
      fullName: data.full_name || `${owner}/${name}`,
      private: !!data.private,
      defaultBranch: data.default_branch || "main",
      htmlUrl: data.html_url || `https://github.com/${owner}/${name}`,
      canPush: data.permissions ? data.permissions.push !== false : true,
    };
  },

  async listBranches(token, owner, name, { maxPages = 5, signal = null } = {}) {
    const out = [];
    let nextPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/branches?per_page=100`;
    let page = 0;
    while (nextPath && page < maxPages) {
      page++;
      const { status, data, headers } = await apiRequest(token, nextPath, { allowStatuses: [409], signal });
      if (status === 409 || !Array.isArray(data)) return out;
      for (const b of data) if (b?.name) out.push(b.name);
      nextPath = parseNextLinkPath(headers.get("link"));
    }
    return out;
  },

  /**
   * Validates repository access, branch existence, and folder structure BEFORE mutating active session state,
   * then connects and persists the GitHub repository session.
   */
  async connect({ token, user, owner, repoName, branch, folder = "", remember = true, tokenExpiresAt = null, signal = null, preserveHeadIfSame = false }) {
    const cleanFolder = normalizeFolder(folder);
    const cleanBranch = String(branch ?? "").trim();
    if (!cleanBranch) throw new GitHubError("Branch name cannot be empty.", { code: "validation" });

    const repoInfo = await this.getRepo(token, owner, repoName, { signal });
    if (!repoInfo.canPush) {
      throw new GitHubError(`Your token only has read access to ${repoInfo.fullName}. Grant "Contents: Read and write" permission to sync edits.`, { code: "forbidden" });
    }

    // Pre-flight validate branch existence (or confirm empty repository) BEFORE committing session state!
    const head = await this._getBranchHeadFor(token, repoInfo.owner, repoInfo.name, cleanBranch, repoInfo.fullName, { signal });

    let folderExists = !cleanFolder;
    let hasSubfolders = false;
    if (!head.emptyRepo && head.treeSha) {
      const inspected = await this._listRemoteFilesFor(token, repoInfo.owner, repoInfo.name, head.treeSha, cleanFolder, { signal });
      folderExists = !!inspected.folderExists;
      hasSubfolders = !!inspected.hasSubfolders;
    }

    const prevWs = this.workspaceId();
    const nextWs = `github_${repoInfo.owner}/${repoInfo.name}@${cleanBranch}${cleanFolder ? `/${cleanFolder}` : ""}`;
    const keepHead = preserveHeadIfSame && prevWs === nextWs ? this.headSha : null;
    const sameToken = token && token === this.token;

    this.token = token;
    this.user = user;
    this.expired = false;
    this.remember = remember !== false;
    this.tokenExpiresAt = tokenExpiresAt ?? (sameToken ? this.tokenExpiresAt : null) ?? null;
    this.repo = {
      owner: repoInfo.owner,
      name: repoInfo.name,
      fullName: repoInfo.fullName,
      branch: cleanBranch,
      folder: cleanFolder,
      private: repoInfo.private,
      htmlUrl: repoInfo.htmlUrl,
      defaultBranch: repoInfo.defaultBranch,
    };
    this.headSha = keepHead;
    this.saveSession();
    return {
      user: this.user,
      repo: this.repo,
      emptyRepo: head.emptyRepo,
      folderExists,
      hasSubfolders,
    };
  },

  /* ---------- Low-level Git Data API helpers ---------- */
  _repoBase() {
    if (!this.token || !this.repo) throw new GitHubError("Not connected to GitHub.", { code: "unauthorized" });
    return `/repos/${encodeURIComponent(this.repo.owner)}/${encodeURIComponent(this.repo.name)}`;
  },

  async _getBranchHeadFor(token, owner, name, branch, fullName = `${owner}/${name}`, { prefetchedHead = null, signal = null } = {}) {
    const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
    let headSha = null;
    let etag = null;

    if (prefetchedHead) {
      if (prefetchedHead.emptyRepo) {
        return { emptyRepo: true, headSha: null, treeSha: null, etag: null };
      }
      if (prefetchedHead.headSha) {
        headSha = prefetchedHead.headSha;
        etag = prefetchedHead.etag ?? null;
      }
    }

    if (!headSha) {
      const refPath = encodePathSegments(branch);
      const refRes = await apiRequest(token, `${base}/git/ref/heads/${refPath}`, { allowStatuses: [404, 409], signal });
      if (refRes.status === 409) {
        return { emptyRepo: true, headSha: null, treeSha: null, etag: null };
      }
      const expectedRef = `refs/heads/${branch}`;
      const isPrefixArrayOrMismatch = Array.isArray(refRes.data) || (refRes.data?.ref && refRes.data.ref !== expectedRef);
      if (refRes.status === 404 || isPrefixArrayOrMismatch) {
        const branches = await this.listBranches(token, owner, name, { signal });
        if (branches.length === 0) return { emptyRepo: true, headSha: null, treeSha: null, etag: null };
        throw new GitHubError(`Branch "${branch}" does not exist in ${fullName}. Available: ${branches.slice(0, 5).join(", ")}.`, { status: 404, code: "branch_missing" });
      }
      headSha = refRes.data?.object?.sha;
      if (!headSha) throw new GitHubError("Could not read branch HEAD from GitHub.");
      etag = refRes.headers.get("etag") || null;
    }

    const commitRes = await apiRequest(token, `${base}/git/commits/${headSha}`, { signal });
    const treeSha = commitRes.data?.tree?.sha;
    if (!treeSha) throw new GitHubError("Could not read root tree from GitHub.");
    return { emptyRepo: false, headSha, treeSha, etag };
  },

  async _listRemoteFilesFor(token, owner, name, rootTreeSha, folder = "", { signal = null } = {}) {
    const empty = new Map();
    empty.truncated = false;
    empty.hasSubfolders = false;
    empty.folderExists = !folder;
    if (!rootTreeSha) return empty;

    const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
    let curTreeSha = rootTreeSha;
    const segments = folder ? folder.split("/") : [];

    for (const seg of segments) {
      const { data } = await apiRequest(token, `${base}/git/trees/${curTreeSha}`, { signal });
      const sub = (data?.tree || []).find((e) => e.type === "tree" && e.path === seg);
      if (!sub) {
        empty.folderExists = false;
        return empty; // folder doesn't exist yet in repo -> no remote files yet
      }
      curTreeSha = sub.sha;
    }

    const { data } = await apiRequest(token, `${base}/git/trees/${curTreeSha}?recursive=1`, { signal });
    const out = new Map();
    const recordBlob = (relPath, entry) => {
      if (entry.type !== "blob" || entry.mode === "120000" || entry.mode === "160000") return;
      if (!isSyncedRemotePath(relPath)) return;
      out.set(relPath, {
        name: relPath,
        path: toRepoPath(relPath, folder),
        sha: entry.sha,
        size: entry.size ?? 0,
      });
    };

    if (!data?.truncated) {
      for (const entry of data?.tree || []) {
        recordBlob(entry.path, entry);
      }
      out.truncated = false;
      out.hasSubfolders = false;
      out.folderExists = true;
      return out;
    }

    // Fallback when ?recursive=1 hits GitHub's 100k-entry cap: bounded BFS skipping dotfolders & node_modules.
    const queue = [{ sha: curTreeSha, prefix: "" }];
    const MAX_TREE_FETCHES = 40;
    let fetches = 0;
    let hitCap = false;
    while (queue.length) {
      if (fetches >= MAX_TREE_FETCHES) { hitCap = true; break; }
      const { sha, prefix } = queue.shift();
      fetches++;
      const res = await apiRequest(token, `${base}/git/trees/${sha}`, { signal });
      if (res.data?.truncated) hitCap = true;
      for (const entry of res.data?.tree || []) {
        const seg = String(entry.path ?? "");
        const rel = prefix ? `${prefix}/${seg}` : seg;
        if (entry.type === "tree") {
          if (rel.length <= MAX_PATH_LENGTH - 4 && validateSegmentName(seg, "Folder name", { isFolder: true }) === null) {
            queue.push({ sha: entry.sha, prefix: rel });
          }
        } else {
          recordBlob(rel, entry);
        }
      }
    }
    out.truncated = hitCap;
    out.hasSubfolders = false;
    out.folderExists = true;
    return out;
  },

  /**
   * Lightweight remote freshness check using HTTP ETag (If-None-Match).
   * GitHub returns 304 Not Modified at zero rate-limit cost when the branch hasn't moved.
   */
  async checkRemoteHead({ etag = null } = {}) {
    const base = this._repoBase();
    const refPath = encodePathSegments(this.repo.branch);
    const refRes = await apiRequest(this.token, `${base}/git/ref/heads/${refPath}`, {
      allowStatuses: [304, 404, 409],
      extraHeaders: etag ? { "If-None-Match": etag } : null,
    });
    if (refRes.status === 304) {
      return { unchanged: true, headSha: this.headSha, etag: refRes.headers.get("etag") || etag, emptyRepo: false };
    }
    if (refRes.status === 409) {
      return { unchanged: this.headSha === null, headSha: null, etag: null, emptyRepo: true };
    }
    const expectedRef = `refs/heads/${this.repo.branch}`;
    const isMissing = refRes.status === 404 || Array.isArray(refRes.data) || (refRes.data?.ref && refRes.data.ref !== expectedRef);
    if (isMissing) {
      const branches = await this.listBranches(this.token, this.repo.owner, this.repo.name);
      if (branches.length === 0) return { unchanged: this.headSha === null, headSha: null, etag: null, emptyRepo: true };
      throw new GitHubError(`Branch "${this.repo.branch}" does not exist in ${this.repo.fullName}. Available: ${branches.slice(0, 5).join(", ")}.`, { status: 404, code: "branch_missing" });
    }
    const headSha = refRes.data?.object?.sha;
    if (!headSha) throw new GitHubError("Could not read branch HEAD from GitHub.");
    const nextEtag = refRes.headers.get("etag") || null;
    return { unchanged: headSha === this.headSha, headSha, etag: nextEtag, emptyRepo: false };
  },

  /** Returns { emptyRepo, headSha, treeSha, etag } for the configured branch. */
  async getBranchHead({ prefetchedHead = null } = {}) {
    this._repoBase();
    return this._getBranchHeadFor(this.token, this.repo.owner, this.repo.name, this.repo.branch, this.repo.fullName, { prefetchedHead });
  },

  /** Lists synced files (name -> { sha, size, path }) in the target folder without hitting recursive truncation. */
  async listRemoteFiles(rootTreeSha) {
    this._repoBase();
    return this._listRemoteFilesFor(this.token, this.repo.owner, this.repo.name, rootTreeSha, this.repo.folder);
  },

  async fetchBlobChecked(blobSha) {
    const base = this._repoBase();
    const { data } = await apiRequest(this.token, `${base}/git/blobs/${blobSha}`);
    if (data?.encoding === "base64") return decodeBase64Utf8Checked(data.content);
    return { text: String(data?.content ?? ""), nonUtf8: false };
  },

  async fetchBlobText(blobSha) {
    return (await this.fetchBlobChecked(blobSha)).text;
  },

  /**
   * Two-way reconcile against GitHub HEAD using exact Git blob SHAs.
   * Respects staged local deletes & renames — and detects delete/modify or rename/modify
   * conflicts when another device modified the remote file since it was deleted/renamed.
   */
  async syncAll(store, { pendingDeletes = null, pendingRenames = null, replacedDeletes = null, prefetchedHead = null, isDirtyFile = null, getUnsavedContent = null, configBase = null } = {}) {
    const syncWorkspace = store.currentUserEmail;
    const head = await this.getBranchHead({ prefetchedHead });
    if (store.currentUserEmail !== syncWorkspace) return null;

    const remoteMap = head.emptyRepo ? new Map() : await this.listRemoteFiles(head.treeSha);
    if (store.currentUserEmail !== syncWorkspace) return null;
    const truncated = !!remoteMap.truncated;
    const hasSubfolders = !!remoteMap.hasSubfolders;

    const delMap = normalizePendingDeletesMap(pendingDeletes);
    const replacedDelMap = normalizePendingDeletesMap(replacedDeletes);
    const { originToInfo: renameOriginMap, targets: renameTargets } = normalizePendingRenamesMaps(pendingRenames);

    const results = [];
    const conflicts = [];
    const resolvedDeletes = [];
    if (!truncated) {
      for (const delName of delMap.keys()) {
        if (!remoteMap.has(delName)) resolvedDeletes.push(delName);
      }
      for (const delName of replacedDelMap.keys()) {
        if (!remoteMap.has(delName) && !delMap.has(delName)) resolvedDeletes.push(delName);
      }
    }

    // 1. Reconcile remote files against local copies (bounded concurrency = 5)
    const entries = [...remoteMap.values()];
    const settled = await mapWithConcurrency(entries, 5, async (remote) => {
      try {
        const local = store.getLocalFileMetadata(remote.name);

        // Check staged local delete against remote changes
        if (delMap.has(remote.name) && !local) {
          const baseSha = delMap.get(remote.name);
          if (baseSha && baseSha !== remote.sha) {
            const { text: remoteContent } = await this.fetchBlobChecked(remote.sha);
            if (store.currentUserEmail !== syncWorkspace) return null;
            conflicts.push({
              kind: "delete-modify",
              name: remote.name,
              remoteName: remote.name,
              remotePath: remote.path,
              remoteSha: remote.sha,
              baseSha,
              remoteContent,
              localContent: null,
            });
            return {
              id: remote.path,
              sha: remote.sha,
              name: remote.name,
              status: "conflict",
              error: "Deleted locally, but edited on GitHub. Open GitHub sync to resolve.",
            };
          }
          return null;
        }

        // Check staged local rename origin against remote changes
        if (renameOriginMap.has(remote.name) && !local) {
          const { to, baseSha } = renameOriginMap.get(remote.name);
          if (baseSha && baseSha !== remote.sha) {
            const { text: remoteContent } = await this.fetchBlobChecked(remote.sha);
            if (store.currentUserEmail !== syncWorkspace) return null;
            const localTarget = store.getLocalFileMetadata(to);
            conflicts.push({
              kind: "rename-modify",
              name: to,
              remoteName: remote.name,
              remotePath: remote.path,
              remoteSha: remote.sha,
              baseSha,
              remoteContent,
              localContent: localTarget?.content ?? "",
            });
            return {
              id: remote.path,
              sha: remote.sha,
              name: to,
              status: "conflict",
              error: `Renamed from ${remote.name}, which was also edited on GitHub. Open GitHub sync to resolve.`,
            };
          }
          return null;
        }

        if (local) {
          const isOpenDirty = !!isDirtyFile?.(remote.name);
          const unsavedText = isOpenDirty ? getUnsavedContent?.(remote.name) : null;
          const effectiveLocal = unsavedText != null ? unsavedText : local.content;

          // Non-UTF-8 remote file (e.g. Latin-1 bank CSV) whose remote SHA is unchanged and wasn't edited locally
          if (local.nonUtf8 && local.remoteSha === remote.sha && local.dirty !== true && !isOpenDirty) {
            return { id: remote.path, sha: remote.sha, name: remote.name, status: "synced", content: local.content, nonUtf8: true };
          }

          const localSha = gitBlobSha(effectiveLocal);
          // Exact byte-for-byte match: nothing to download or upload.
          if (localSha === remote.sha) {
            if (!isOpenDirty && (local.dirty || local.remoteSha !== remote.sha || local.remoteId !== remote.path)) {
              store.saveLocalFile(remote.name, local.content, local.modifiedTime, {
                modifiedTime: local.modifiedTime ?? null,
                remoteId: remote.path,
                remoteSha: remote.sha,
                syncedModifiedTime: local.modifiedTime ?? null,
                dirty: false,
                nonUtf8: false,
              });
            }
            return { id: remote.path, sha: remote.sha, name: remote.name, status: "synced", content: effectiveLocal };
          }

          if (local.dirty === true || isOpenDirty) {
            // Did remote change since we last synced this file?
            // If this local path replaced a staged delete (e.g. delete b -> rename a to b), check remote b against b's base SHA.
            const baseSha = replacedDelMap.has(remote.name) ? replacedDelMap.get(remote.name) : (local.remoteSha ?? null);
            if (baseSha && baseSha === remote.sha) {
              // Remote untouched since our last sync -> safe local edit to push.
              return { id: remote.path, sha: remote.sha, name: remote.name, status: "synced_local_newer", content: effectiveLocal };
            }
            // True conflict: both local and remote changed independently!
            const { text: remoteContent } = await this.fetchBlobChecked(remote.sha);
            if (store.currentUserEmail !== syncWorkspace) return null;

            // Deterministic 3-way field-level JSON merge for `wedger.config`.
            if (remote.name === CONFIG_FILE) {
              const merged = mergeConfigTexts(configBase, effectiveLocal, remoteContent);
              if (merged.ok) {
                store.saveLocalFile(CONFIG_FILE, merged.text, new Date().toISOString(), {
                  modifiedTime: new Date().toISOString(),
                  remoteId: remote.path,
                  remoteSha: remote.sha,
                  syncedModifiedTime: null,
                  dirty: true,
                  nonUtf8: false,
                });
                return {
                  id: remote.path,
                  sha: remote.sha,
                  name: CONFIG_FILE,
                  status: "synced_local_newer",
                  content: merged.text,
                  merged: true,
                  remoteBaseContent: remoteContent,
                };
              }
            }

            conflicts.push({
              kind: "edit",
              name: remote.name,
              remoteName: remote.name,
              remotePath: remote.path,
              remoteSha: remote.sha,
              baseSha,
              remoteContent,
              localContent: effectiveLocal,
            });
            return {
              id: remote.path,
              sha: remote.sha,
              name: remote.name,
              status: "conflict",
              error: "Changed both here and on GitHub. Open GitHub sync to resolve.",
            };
          }
        }

        // Local missing or clean with older SHA -> download remote version.
        const { text: content, nonUtf8 } = await this.fetchBlobChecked(remote.sha);
        if (store.currentUserEmail !== syncWorkspace) return null;
        store.saveLocalFile(remote.name, content, null, {
          modifiedTime: null,
          remoteId: remote.path,
          remoteSha: remote.sha,
          syncedModifiedTime: null,
          dirty: false,
          nonUtf8,
        });
        return { id: remote.path, sha: remote.sha, name: remote.name, status: "synced", content, nonUtf8 };
      } catch (err) {
        if (err?.status === 401) throw err;
        console.error(`GitHub sync failed for ${remote.name}:`, err);
        return { id: remote.path, sha: remote.sha, name: remote.name, status: "error", error: err.message };
      }
    });

    results.push(...settled.filter(Boolean));
    if (store.currentUserEmail !== syncWorkspace) return null;

    // 2. Local files absent from remote tree (skip remote-deletion cleanup if remote tree was truncated!)
    if (!truncated) {
      for (const name of store.listLocalFiles()) {
        if (remoteMap.has(name)) continue;
        const local = store.getLocalFileMetadata(name);
        if (!local) continue;
        if (renameTargets.has(name)) {
          // Staged rename target: never delete locally during pull.
          results.push({ id: local.remoteId ?? null, sha: local.remoteSha ?? null, name, status: "synced_local_newer", content: local.content });
          continue;
        }
        if (local.remoteSha && local.dirty !== true && !isDirtyFile?.(name)) {
          // Previously synced and unmodified locally -> deleted remotely on another device.
          store.deleteLocalFile(name);
          continue;
        }
        // Created offline (no remoteSha) or edited locally after remote delete -> keep & push.
        const isOpenDirty = !!isDirtyFile?.(name);
        const unsavedText = isOpenDirty ? getUnsavedContent?.(name) : null;
        const effectiveLocal = unsavedText != null ? unsavedText : local.content;
        if (local.remoteSha) {
          store.saveLocalFile(name, effectiveLocal, local.modifiedTime, {
            modifiedTime: local.modifiedTime ?? null,
            remoteId: null, remoteSha: null, syncedModifiedTime: null, dirty: true,
          });
        }
        results.push({ id: null, sha: null, name, status: "synced_local_newer", content: effectiveLocal });
      }
    }

    const hasErrors = results.some((r) => r.status === "error");
    if (!hasErrors) {
      this.headSha = head.headSha;
      this.saveSession();
    }

    return {
      results,
      conflicts,
      resolvedDeletes,
      headSha: this.headSha,
      etag: head.etag ?? null,
      emptyRepo: head.emptyRepo,
      truncated,
      hasSubfolders,
    };
  },

  /**
   * Commits creates, updates, renames, and deletes atomically in ONE Git commit.
   *
   * @param {{ upserts: Array<{ name: string, content: string }>, deletes: Array<string>, renames?: Array<{ from: string, to: string }>, message?: string }} batch
   * @returns {Promise<{ commitSha: string | null, created: boolean, blobShas: Map<string, string>, needReconcile?: boolean }>}
   */
  async pushBatch({ upserts = [], deletes = [], renames = [], message = "" }) {
    const base = this._repoBase();
    const token = this.token;
    const repo = { ...this.repo };
    const folder = repo.folder;
    const expectedWs = this.workspaceId();
    const expectedHead = this.headSha;
    const explicitMessage = String(message ?? "").trim();
    const stillSameSession = () => this.workspaceId() === expectedWs && this.token === token;

    let head = await this._getBranchHeadFor(token, repo.owner, repo.name, repo.branch, repo.fullName);
    if (!stillSameSession()) return { aborted: true, commitSha: null, created: false, blobShas: new Map() };

    // If the branch has commits and differs from our last reconciled headSha (including headSha === null),
    // refuse blind overwrite and ask caller to reconcile first.
    if (!head.emptyRepo && head.headSha !== expectedHead) {
      return { needReconcile: true, remoteHeadSha: head.headSha };
    }

    const blobShas = new Map();
    let bootstrappedName = null;

    try {
      // Unborn / empty repository: bootstrap initial commit via Contents API (Git Data API cannot create the root commit).
      if (head.emptyRepo) {
        if (!upserts.length) {
          return { commitSha: null, created: false, blobShas };
        }
        const first = upserts[0];
        const firstPath = toRepoPath(first.name, folder);
        const initMsg = upserts.length === 1
          ? (explicitMessage || buildCommitMessage({ added: [first] }))
          : `Initialize repository with ${first.name}`;
        // Omit `branch` on an unborn repo so GitHub cleanly initializes the repository's default branch!
        const putRes = await apiRequest(token, `${base}/contents/${encodePathSegments(firstPath)}`, {
          method: "PUT",
          body: {
            message: initMsg,
            content: encodeBase64Utf8(first.content),
          },
        });
        const firstBlobSha = putRes.data?.content?.sha || gitBlobSha(first.content);
        const firstCommitSha = putRes.data?.commit?.sha || null;

        // If the user configured a custom branch name different from defaultBranch, create that branch ref pointing to the root commit.
        if (firstCommitSha && repo.branch && repo.defaultBranch && repo.branch !== repo.defaultBranch) {
          const refCreateRes = await apiRequest(token, `${base}/git/refs`, {
            method: "POST",
            body: { ref: `refs/heads/${repo.branch}`, sha: firstCommitSha },
            allowStatuses: [422],
          });
          if (refCreateRes.status === 422 && !/already exists/i.test(refCreateRes.data?.message || "")) {
            throw new GitHubError(
              `Could not create branch "${repo.branch}" (${refCreateRes.data?.message || "422 Unprocessable Entity"}).`,
              { status: 422, code: "branch_protected", details: refCreateRes.data }
            );
          }
        }

        blobShas.set(first.name, firstBlobSha);
        bootstrappedName = first.name;

        if (!stillSameSession()) return { aborted: true, commitSha: firstCommitSha, created: true, blobShas };
        this.headSha = firstCommitSha;
        this.saveSession();

        if (upserts.length === 1 && !deletes.length) {
          return { commitSha: firstCommitSha, created: true, blobShas };
        }
        // Continue with remaining files via atomic Git Data commit on top of the brand-new HEAD!
        upserts = upserts.slice(1);
      }

      if (bootstrappedName) {
        head = await this._getBranchHeadFor(token, repo.owner, repo.name, repo.branch, repo.fullName);
        if (!stillSameSession()) return { aborted: true, commitSha: null, created: true, blobShas };
      }

      // Read current target folder entries so we never try to delete a path that doesn't exist remotely.
      const existingRemote = await this._listRemoteFilesFor(token, repo.owner, repo.name, head.treeSha, folder);
      if (!stillSameSession()) return { aborted: true, commitSha: null, created: !!bootstrappedName, blobShas };

      const treeEntries = [];
      const upsertNames = new Set(upserts.map((u) => u.name));
      const renameByTo = new Map(renames.map((r) => [r.to, r.from]));
      const actualAdded = [];
      const actualUpdated = [];
      const actualRenamed = [];
      const actualDeleted = [];

      // Create blobs for upserts with bounded concurrency (max 3 POSTs at once to respect secondary rate limits).
      await mapWithConcurrency(upserts, 3, async ({ name, content }) => {
        if (!stillSameSession()) return;
        const localSha = gitBlobSha(content);
        const remote = existingRemote.get(name);
        if (remote && remote.sha === localSha) {
          blobShas.set(name, remote.sha);
          return; // identical content already on branch
        }
        const { data } = await apiRequest(token, `${base}/git/blobs`, {
          method: "POST",
          body: { content: encodeBase64Utf8(content), encoding: "base64" },
        });
        const sha = data.sha;
        blobShas.set(name, sha);
        treeEntries.push({
          path: toRepoPath(name, folder),
          mode: "100644",
          type: "blob",
          sha,
        });
        const from = renameByTo.get(name);
        if (from && existingRemote.has(from)) actualRenamed.push({ from, to: name });
        else if (remote) actualUpdated.push({ name, content });
        else actualAdded.push({ name, content });
      });

      if (!stillSameSession()) return { aborted: true, commitSha: null, created: !!bootstrappedName, blobShas };

      const renameFromSet = new Set(actualRenamed.map((r) => r.from));

      // Deletions (including old names from renames that aren't also being upserted).
      for (const delName of deletes) {
        if (upsertNames.has(delName)) continue;
        if (!existingRemote.has(delName)) continue;
        treeEntries.push({
          path: toRepoPath(delName, folder),
          mode: "100644",
          type: "blob",
          sha: null,
        });
        if (!renameFromSet.has(delName)) actualDeleted.push(delName);
      }

      if (!treeEntries.length) {
        return { commitSha: head.headSha, created: !!bootstrappedName, blobShas };
      }

      const commitMessage = explicitMessage || buildCommitMessage({
        added: actualAdded,
        updated: actualUpdated,
        renamed: actualRenamed,
        deleted: actualDeleted,
      });

      // Create tree -> commit -> non-force ref update
      const { data: newTree } = await apiRequest(token, `${base}/git/trees`, {
        method: "POST",
        body: { base_tree: head.treeSha, tree: treeEntries },
      });

      const { data: newCommit } = await apiRequest(token, `${base}/git/commits`, {
        method: "POST",
        body: {
          message: commitMessage,
          tree: newTree.sha,
          parents: [head.headSha],
        },
      });

      if (!stillSameSession()) return { aborted: true, commitSha: null, created: !!bootstrappedName, blobShas };

      const refRes = await apiRequest(token, `${base}/git/refs/heads/${encodePathSegments(repo.branch)}`, {
        method: "PATCH",
        body: { sha: newCommit.sha, force: false },
        allowStatuses: [422],
      });

      if (refRes.status === 422) {
        const refMsg = refRes.data?.message || "";
        if (/not a fast forward/i.test(refMsg)) {
          // Another device pushed during this commit flight -> tell caller to reconcile cleanly.
          return { needReconcile: true };
        }
        throw new GitHubError(
          `GitHub rejected the push (${refMsg || "422 Unprocessable Entity"}). Check branch protection rules or repository rulesets on "${repo.branch}".`,
          { status: 422, code: "branch_protected", details: refRes.data }
        );
      }

      if (!stillSameSession()) return { aborted: true, commitSha: newCommit.sha, created: true, blobShas };
      this.headSha = newCommit.sha;
      this.saveSession();
      return { commitSha: newCommit.sha, created: true, blobShas };
    } catch (err) {
      if (bootstrappedName && err && typeof err === "object") {
        err.partialBlobShas = new Map(blobShas);
        err.partialCommittedNames = [bootstrappedName];
      }
      throw err;
    }
  },
};

function fileHint(name, content) {
  if (content == null) return "";
  const lower = String(name ?? "").toLowerCase();
  if (lower.endsWith(".journal")) {
    const entries = (String(content).match(/^\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b/gm) || []).length;
    if (entries > 0) return ` (${entries} ${entries === 1 ? "entry" : "entries"})`;
  }
  const lines = content ? String(content).split(/\r?\n/).length : 0;
  return ` (${lines} ${lines === 1 ? "line" : "lines"})`;
}

function buildCommitMessage({ added = [], updated = [], renamed = [], deleted = [] }) {
  const total = added.length + updated.length + renamed.length + deleted.length;
  if (total === 0) return "Sync via Wedger";

  if (total === 1) {
    if (renamed.length === 1) return `Rename ${renamed[0].from} to ${renamed[0].to}`;
    if (deleted.length === 1) return `Delete ${deleted[0]}`;
    if (added.length === 1) return `Add ${added[0].name}${fileHint(added[0].name, added[0].content)}`;
    if (updated.length === 1) return `Update ${updated[0].name}${fileHint(updated[0].name, updated[0].content)}`;
  }

  const parts = [];
  if (added.length) parts.push(`${added.length} added`);
  if (updated.length) parts.push(`${updated.length} updated`);
  if (renamed.length) parts.push(`${renamed.length} renamed`);
  if (deleted.length) parts.push(`${deleted.length} deleted`);

  const lines = [];
  for (const r of renamed) lines.push(`- Rename ${r.from} -> ${r.to}`);
  for (const a of added) lines.push(`- Add ${a.name}`);
  for (const u of updated) lines.push(`- Update ${u.name}`);
  for (const d of deleted) lines.push(`- Delete ${d}`);
  const summary = parts.length ? ` (${parts.join(", ")})` : "";
  return `Sync ${total} files via Wedger${summary}${lines.length ? `\n\n${lines.join("\n")}` : ""}`;
}
