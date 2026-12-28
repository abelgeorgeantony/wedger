/* audit-2-regressions.test.mjs — targeted unit/DOM/SW regression tests for all 17 comprehensive audit findings. */
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { sanitizeSvg, sanitizeSvgMarkup } from "../assets/js/shell/report-view.js";
import { GitHubSync, gitBlobSha } from "../assets/js/github-sync.js";
import { loadPendingState, savePendingState } from "../assets/js/shell/github-sync-engine.js";
import { StorageManager } from "../assets/js/storage.js";
import { readJournal } from "../assets/js/shell/activity-model.js";
import { normalizeImportFilename, normalizeImportPath, preflightBatchPaths } from "../assets/js/shell/import-utils.js";
import { validatePath, rewriteIncludesForMove, suffixedPath } from "../assets/js/shell/paths.js";
import { makeZip, readZip } from "../assets/js/shell/zip.js";
import { TimeSession } from "../assets/js/shell/time-session.js";
import { journalCommentBlockLines, journalHighlightSpans } from "../assets/js/shell/journal-highlight.js";
import { prepareRawDuplicate } from "../assets/js/shell/format.js";

const ROOT = new URL("../", import.meta.url);
const readRepo = (rel) => readFileSync(new URL(rel, ROOT), "utf8");

function makeMemoryStorage() {
  const map = new Map();
  return {
    get length() { return map.size; },
    key: (i) => [...map.keys()][i] ?? null,
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    clear: () => { map.clear(); },
    _map: map,
  };
}

/* ---------- #01: Guest file import collision crash ---------- */
test("#01 importGuestFiles uses suffixedPath inside try/catch and resolves root & nested collisions", () => {
  const hostSrc = readRepo("assets/js/shell/host.js");
  assert.doesNotMatch(hostSrc, /\bsuffixedName\b/, "stale suffixedName identifier must not exist in host.js");
  assert.match(hostSrc, /suffixedPath\(name,\s*"-guest"/, "importGuestFiles uses suffixedPath");

  const existing = new Set(["main.journal", "main-guest.journal", "2026/main.journal"]);
  assert.equal(suffixedPath("main.journal", "-guest", (c) => existing.has(c)), "main-guest-2.journal");
  assert.equal(suffixedPath("2026/main.journal", "-guest", (c) => existing.has(c)), "2026/main-guest.journal");
});

/* ---------- #02: SVG <style> / CSS-escape / presentation-attr injection & unsanitized export ---------- */
test("#02 sanitizeSvg & sanitizeSvgMarkup block <style>, CSS escapes, and external paint url() while keeping local refs", async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><body></body>");
  const malicious = `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)">
    <style>@import url("https://evil.example/x.css"); body { display: none !important; }</style>
    <defs><linearGradient id="grad1"><stop offset="0%"/></linearGradient></defs>
    <rect id="bad1" width="10" height="10" style="background: \\75rl(https://evil.example/leak)" fill="url(https://evil.example/p.svg#x)" stroke="url(data:image/svg+xml,#x)" filter="url(//evil.example/f)"/>
    <rect id="bad2" width="10" height="10" style="fill: /*c*/url(https://evil.example/a)"/>
    <rect id="good" width="10" height="10" fill="url(#grad1)" stroke="url(#grad1) none" style="fill: #1a1c20; clip-path: url(#clip-1)"/>
    <script>alert(2)</script>
  </svg>`;

  const doc = new dom.window.DOMParser().parseFromString(malicious, "image/svg+xml");
  const svg = sanitizeSvg(doc.documentElement);
  assert.equal(svg.getAttribute("onload"), null);
  assert.equal(svg.querySelector("style"), null, "<style> tags are stripped");
  assert.equal(svg.querySelector("script"), null, "<script> tags are stripped");

  const bad1 = svg.querySelector("#bad1");
  assert.equal(bad1.getAttribute("style"), null, "CSS-escaped inline style is stripped");
  assert.equal(bad1.getAttribute("fill"), null, "external fill url() is stripped");
  assert.equal(bad1.getAttribute("stroke"), null, "data: stroke url() is stripped");
  assert.equal(bad1.getAttribute("filter"), null, "external filter url() is stripped");

  const bad2 = svg.querySelector("#bad2");
  assert.equal(bad2.getAttribute("style"), null, "comment-obfuscated url() in style is stripped");

  const good = svg.querySelector("#good");
  assert.equal(good.getAttribute("fill"), "url(#grad1)", "local fragment fill url(#id) is preserved");
  assert.equal(good.getAttribute("stroke"), "url(#grad1) none", "local fragment stroke with fallback is preserved");
  assert.equal(good.getAttribute("style"), "fill: #1a1c20; clip-path: url(#clip-1)", "safe inline style with local url(#id) is preserved");

  const exported = sanitizeSvgMarkup(malicious, {
    DOMParserCtor: dom.window.DOMParser,
    XMLSerializerCtor: dom.window.XMLSerializer,
  });
  assert.equal(typeof exported, "string");
  assert.doesNotMatch(exported, /<script|<style|onload|evil\.example/i);
  assert.match(exported, /url\(#grad1\)/);
  assert.equal(sanitizeSvgMarkup("<not-svg>bad</not-svg>", {
    DOMParserCtor: dom.window.DOMParser,
    XMLSerializerCtor: dom.window.XMLSerializer,
  }), null);
});

/* ---------- #03: GitHub sync displaced deletes & persistence ---------- */
test("#03 pending state persists replacedDeletes and GitHubSync.syncAll respects replacedDeletes baseSha", async () => {
  const store = makeMemoryStorage();
  const ws = "github_alice/ledger@main";
  savePendingState(ws, {
    deletes: new Map([["x.journal", "sha-x"]]),
    replacedDeletes: new Map([["b.journal", "sha-b"]]),
    renames: new Map([["b.journal", { from: "a.journal", baseSha: "sha-a" }]]),
    firstDirtyAt: 1000,
    refEtag: '"e1"',
  }, store);

  const loaded = loadPendingState(ws, store);
  assert.deepEqual(loaded.replacedDeletes, [{ name: "b.journal", baseSha: "sha-b" }]);

  // Verify GitHubSync.syncAll checks replacedDeletes baseSha when local `b.journal` was created by renaming `a -> b`.
  const prevLs = globalThis.localStorage;
  const prevSs = globalThis.sessionStorage;
  const prevFetch = globalThis.fetch;
  const prevUser = StorageManager.currentUserEmail;
  const ls = makeMemoryStorage();
  const ss = makeMemoryStorage();
  globalThis.localStorage = ls;
  globalThis.sessionStorage = ss;

  try {
    const contentA = "2026-01-01 From A\n    a  $1\n    b\n";
    const contentB = "2026-01-01 Old B\n    a  $2\n    b\n";
    const contentBRemoteEdit = "2026-01-02 Remote Edit B\n    a  $9\n    b\n";
    const shaA = gitBlobSha(contentA);
    const shaB = gitBlobSha(contentB);
    const shaB2 = gitBlobSha(contentBRemoteEdit);

    GitHubSync.token = "ghp_test";
    GitHubSync.user = { login: "alice", name: "Alice" };
    GitHubSync.repo = { owner: "alice", name: "ledger", fullName: "alice/ledger", branch: "main", defaultBranch: "main", folder: "" };
    GitHubSync.headSha = "head-1";
    StorageManager.setUser(GitHubSync.workspaceId());

    // Local state after: delete b (shaB) -> rename a (shaA) to b
    StorageManager.saveLocalFile("b.journal", contentA, null, {
      remoteId: "a.journal", remoteSha: shaA, dirty: true,
    });

    const mockTree = (bSha) => async (url) => {
      const u = String(url);
      if (u.includes("/git/ref/heads/main")) {
        return new Response(JSON.stringify({ ref: "refs/heads/main", object: { sha: "head-2" } }), { status: 200 });
      }
      if (u.includes("/git/commits/head-2")) {
        return new Response(JSON.stringify({ tree: { sha: "tree-2" } }), { status: 200 });
      }
      if (u.includes("/git/trees/tree-2?recursive=1")) {
        return new Response(JSON.stringify({
          truncated: false,
          tree: [
            { path: "a.journal", type: "blob", mode: "100644", sha: shaA, size: contentA.length },
            { path: "b.journal", type: "blob", mode: "100644", sha: bSha, size: contentB.length },
          ],
        }), { status: 200 });
      }
      if (u.includes(`/git/blobs/${shaB2}`)) {
        return new Response(JSON.stringify({ encoding: "base64", content: Buffer.from(contentBRemoteEdit).toString("base64") }), { status: 200 });
      }
      return new Response("Not found", { status: 404 });
    };

    // Case 1: Remote b.journal unchanged (still shaB) -> NO false conflict!
    globalThis.fetch = mockTree(shaB);
    const resClean = await GitHubSync.syncAll(StorageManager, {
      pendingDeletes: new Map(),
      pendingRenames: new Map([["b.journal", { from: "a.journal", baseSha: shaA }]]),
      replacedDeletes: new Map([["b.journal", shaB]]),
    });
    assert.equal(resClean.conflicts.length, 0, "no false edit conflict when remote b is unchanged");
    assert.equal(resClean.results.find((r) => r.name === "b.journal")?.status, "synced_local_newer");

    // Case 2: Remote b.journal modified by another device (shaB2) -> REAL conflict detected!
    globalThis.fetch = mockTree(shaB2);
    const resConflict = await GitHubSync.syncAll(StorageManager, {
      pendingDeletes: new Map(),
      pendingRenames: new Map([["b.journal", { from: "a.journal", baseSha: shaA }]]),
      replacedDeletes: new Map([["b.journal", shaB]]),
    });
    assert.equal(resConflict.conflicts.length, 1, "detects real conflict when remote b changed independently");
    assert.equal(resConflict.conflicts[0].name, "b.journal");
  } finally {
    GitHubSync.logout();
    StorageManager.setUser(prevUser);
    globalThis.localStorage = prevLs;
    globalThis.sessionStorage = prevSs;
    globalThis.fetch = prevFetch;
  }
});

/* ---------- #04: Activity CSV-included transaction locator & origin scoping ---------- */
test("#04 readJournal attaches locator.includedFrom and scopes match counts separately per origin", () => {
  const rawMain = "include bank.csv\n\n2026-05-01 Coffee Shop\n    expenses:food  $5\n    assets:bank\n";
  const ownTxn = {
    id: 0, date: "2026-05-01", description: "Coffee Shop", source: "main.journal",
    isIncluded: false, isGenerated: false,
    postings: [{ account: "expenses:food", amount: "$5" }, { account: "assets:bank", amount: "$-5" }],
  };
  const csvTxn = {
    id: 1, date: "2026-05-01", description: "Coffee Shop", source: "bank.csv",
    isIncluded: true, isGenerated: false,
    postings: [{ account: "expenses:food", amount: "$5" }, { account: "assets:bank", amount: "$-5" }],
  };
  const { records, skipped } = readJournal("main.journal", rawMain, [ownTxn, csvTxn], undefined, {
    workspaceFiles: new Set(["main.journal", "bank.csv"]),
  });
  assert.equal(skipped, 0);
  assert.equal(records.length, 2);
  const recOwn = records.find((r) => r.locator.id === "0");
  const recCsv = records.find((r) => r.locator.id === "1");
  assert.equal(recOwn.locator.includedFrom, undefined);
  assert.equal(recOwn.locator.match.total, 1, "own transaction match total is scoped to own origin");
  assert.equal(recCsv.locator.includedFrom, "bank.csv", "CSV-included transaction carries includedFrom on locator");
  assert.equal(recCsv.locator.match.total, 1, "CSV transaction match total is scoped to bank.csv origin");
});

/* ---------- #05: GitHub sync skips node_modules and __pycache__ on normal recursive tree ---------- */
test("#05 GitHubSync._listRemoteFilesFor skips node_modules and __pycache__ when tree is not truncated", async () => {
  const prevFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => new Response(JSON.stringify({
      truncated: false,
      tree: [
        { path: "main.journal", type: "blob", mode: "100644", sha: "111", size: 10 },
        { path: "2026/jan.journal", type: "blob", mode: "100644", sha: "222", size: 10 },
        { path: "node_modules/pkg/test/sample.csv", type: "blob", mode: "100644", sha: "333", size: 10 },
        { path: "scripts/node_modules/foo/a.journal", type: "blob", mode: "100644", sha: "444", size: 10 },
        { path: "__pycache__/cached.rules", type: "blob", mode: "100644", sha: "555", size: 10 },
      ],
    }), { status: 200 });

    const out = await GitHubSync._listRemoteFilesFor("tok", "alice", "repo", "rootsha", "");
    assert.deepEqual([...out.keys()].sort(), ["2026/jan.journal", "main.journal"]);
  } finally {
    globalThis.fetch = prevFetch;
  }
});

/* ---------- #06: import-utils 0x7f stripping & preflightBatchPaths ---------- */
test("#06 import-utils strips 0x7f control chars and preflightBatchPaths prevents partial batch writes", () => {
  const f = normalizeImportFilename("ledger\x7f2026.journal");
  assert.ok(f);
  assert.equal(f.name.includes("\x7f"), false);
  assert.equal(validatePath(f.name), null);

  const p = normalizeImportPath("dir\x7f/sub\x7f/ledger\x7f2026.journal");
  assert.ok(p);
  assert.equal(p.name.includes("\x7f"), false);
  assert.equal(validatePath(p.name), null);

  // Workspace file-vs-folder collision caught up front
  const bad1 = preflightBatchPaths(
    [{ name: "ok.journal", overwrite: false }, { name: "foo.journal/nested.journal", overwrite: false }],
    ["foo.journal"],
  );
  assert.equal(bad1.ok, false);
  assert.equal(bad1.errors[0].name, "foo.journal/nested.journal");

  // Intra-batch collision caught up front
  const bad2 = preflightBatchPaths(
    [{ name: "dup.journal", overwrite: false }, { name: "dup.journal/child.journal", overwrite: false }],
    [],
  );
  assert.equal(bad2.ok, false);

  // Valid batch with explicit overwrite succeeds
  const ok = preflightBatchPaths(
    [{ name: "main.journal", overwrite: true }, { name: "2026/jan.journal", overwrite: false }],
    ["main.journal"],
  );
  assert.equal(ok.ok, true);
});

/* ---------- #07: ZIP stored entry compSize vs uncompSize size limit bypass ---------- */
test("#07 readZip rejects stored entries with spoofed uncompSize or compSize mismatch", async () => {
  const payload = new TextEncoder().encode("a".repeat(2000));
  const zip = new Uint8Array(makeZip([{ name: "big.journal", data: payload }]));
  const dv = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);

  // Locate Central Directory header signature (0x02014b50)
  let cd = -1;
  for (let i = 0; i <= zip.byteLength - 46; i++) {
    if (dv.getUint32(i, true) === 0x02014b50) { cd = i; break; }
  }
  assert.ok(cd >= 0, "found Central Directory header");

  // Spoof uncompSize to 10 while keeping compSize=2000 and valid CRC-32
  dv.setUint32(cd + 24, 10, true);
  await assert.rejects(
    () => readZip(zip, { maxEntryBytes: 500, maxTotalBytes: 500 }),
    /Corrupted size header|too large/,
  );

  // Even when within size limits, mismatched compSize !== uncompSize on a stored entry must fail
  await assert.rejects(
    () => readZip(zip, { maxEntryBytes: 10000, maxTotalBytes: 10000 }),
    /Corrupted size header/,
  );
});

/* ---------- #08: Folder move equal-depth outgoing include rewrites ---------- */
test("#08 equal-depth folder move computes outgoing relative include rewrites without false prompts on internal includes", () => {
  const moves = [["a/sub/ledger.journal", "b/sub/ledger.journal"]];
  const oldToNew = new Map(moves);
  const existsAfter = (p) => p === "a/shared.journal" || p === "b/sub/ledger.journal" || p === "b/sub/child.journal";

  const outgoing = rewriteIncludesForMove(
    "include ../shared.journal\n",
    "a/sub/ledger.journal",
    "b/sub/ledger.journal",
    oldToNew,
    existsAfter,
  );
  assert.equal(outgoing.count, 1);
  assert.equal(outgoing.text, "include ../../a/shared.journal\n");

  // Internal sibling include moving together with the folder needs no rewrite
  const movesBoth = [
    ["a/sub/ledger.journal", "deep/b/sub/ledger.journal"],
    ["a/sub/child.journal", "deep/b/sub/child.journal"],
  ];
  const internalOnly = rewriteIncludesForMove(
    "include child.journal\n",
    "a/sub/ledger.journal",
    "deep/b/sub/ledger.journal",
    new Map(movesBoth),
    (p) => p === "deep/b/sub/ledger.journal" || p === "deep/b/sub/child.journal",
  );
  assert.equal(internalOnly.count, 0);
});

/* ---------- #09: Service worker custom WASM survives cold restart offline ---------- */
test("#09 sw.js serves cached custom WASM GET and HEAD requests offline after a cold SW restart", async () => {
  const swSrc = readRepo("sw.js");
  const cacheStore = new Map(); // cacheName -> Map<url, Response>

  const makeCaches = () => ({
    async open(name) {
      if (!cacheStore.has(name)) cacheStore.set(name, new Map());
      const bucket = cacheStore.get(name);
      return {
        async match(req) {
          const key = typeof req === "string" ? req : req.url;
          const hit = bucket.get(key);
          return hit ? hit.clone() : undefined;
        },
        async put(req, res) {
          const key = typeof req === "string" ? req : req.url;
          bucket.set(key, res.clone());
        },
        async keys() {
          return [...bucket.keys()].map((u) => new Request(u));
        },
      };
    },
    async keys() { return [...cacheStore.keys()]; },
    async delete(name) { return cacheStore.delete(name); },
  });

  const bootSw = (fetchImpl) => {
    const listeners = new Map();
    const selfObj = {
      location: new URL("https://wedger.app/sw.js"),
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      skipWaiting: async () => {},
      clients: { claim: async () => {} },
    };
    const ctx = vm.createContext({
      self: selfObj,
      caches: makeCaches(),
      fetch: fetchImpl,
      URL,
      Request,
      Response,
      Headers,
      console,
    });
    vm.runInContext(swSrc, ctx);
    return listeners;
  };

  const customUrl = "https://custom-cdn.example/wasm/hledger.js";

  // Instance 1 (online): warm custom WASM asset
  const l1 = bootSw(async (url) => {
    if (String(url) === customUrl) return new Response("export const ok = true;", { status: 200 });
    return new Response("ok", { status: 200 });
  });
  let waitP = null;
  for (const fn of l1.get("message") || []) {
    fn({
      data: { type: "WARM_EXTERNAL", wasmUrls: [customUrl], wasmBase: "https://custom-cdn.example/wasm/" },
      ports: [],
      waitUntil(p) { waitP = p; },
    });
  }
  await waitP;
  const wasmCacheName = swSrc.match(/const\s+WASM_CACHE\s*=\s*"([^"]+)"/)?.[1];
  assert.ok(wasmCacheName && cacheStore.get(wasmCacheName)?.has(customUrl), "custom WASM URL was warmed into WASM_CACHE");

  // Instance 2 (fresh cold-restarted SW, offline): fetch rejects for everything
  const l2 = bootSw(async () => { throw new TypeError("Failed to fetch (offline)"); });

  const dispatchFetch = async (request) => {
    let responded = null;
    for (const fn of l2.get("fetch") || []) {
      fn({ request, respondWith(p) { responded = p; } });
    }
    return responded ? await responded : null;
  };

  const getRes = await dispatchFetch(new Request(customUrl, { method: "GET" }));
  assert.ok(getRes, "GET custom WASM is intercepted after cold SW restart");
  assert.equal(getRes.status, 200);
  assert.equal(await getRes.text(), "export const ok = true;");

  const headRes = await dispatchFetch(new Request(customUrl, { method: "HEAD" }));
  assert.ok(headRes, "HEAD custom WASM reachability probe succeeds offline after cold SW restart");
  assert.equal(headRes.status, 200);
});

/* ---------- #11: TimeSession.applyAndSave persistence & rollback ---------- */
test("#11 TimeSession.applyAndSave saves immediately with autoSave off and rolls back on storage failure", () => {
  const store = new Map([["a.timeclock", { content: "i 2026-01-01 09:00:00 work\n" }]]);
  let failWrites = false;
  const writes = [];
  const files = {
    get: (n) => store.get(n),
    exists: (n) => store.has(n),
    write: (n, c) => {
      if (failWrites) throw new Error("QuotaExceededError");
      writes.push([n, c]);
      store.set(n, { content: c });
    },
    on: () => () => {},
  };
  const settings = { get: (k) => (k === "autoSave" ? false : null), on: () => () => {} };
  const dirtyHistory = [];
  const session = new TimeSession({ files, settings, name: () => "a.timeclock", setDirty: (d) => dirtyHistory.push(d) });

  const okRes = session.applyAndSave((t) => ({ ok: true, text: `${t}o 2026-01-01 10:00:00\n` }));
  assert.equal(okRes.ok, true);
  assert.equal(writes.length, 1);
  assert.equal(session.isDirty, false);
  assert.equal(dirtyHistory.at(-1), false);

  // Simulate quota error -> mutation rolls back cleanly so view matches storage
  const beforeFail = session.text;
  failWrites = true;
  const failRes = session.applyAndSave((t) => ({ ok: true, text: `${t}i 2026-01-01 11:00:00 break\n` }));
  assert.equal(failRes.ok, false);
  assert.equal(failRes.saveFailed, true);
  assert.equal(session.text, beforeFail, "in-memory text rolled back on save failure");
  assert.equal(session.isDirty, false);
  session.dispose();
});

/* ---------- #12: Single-file append validation supports .hledger and passes filePath ---------- */
test("#12 import-file.js validates both .journal and .hledger and passes filePath to inspectJournal", () => {
  const importSrc = readRepo("assets/special/import-file.js");
  assert.match(importSrc, /if\s*\(isJournalExt\(name\)\s*&&\s*host\.engine\.ready\)/);
  assert.match(importSrc, /inspectJournal\(current,\s*\{\s*filePath:\s*name\s*\}\)/);
  assert.match(importSrc, /inspectJournal\(merged,\s*\{\s*filePath:\s*name\s*\}\)/);

  const engineSrc = readRepo("assets/js/shell/engine.js");
  assert.match(engineSrc, /inspectJournal\(text,\s*\{\s*filePath\s*=\s*""\s*\}\s*=\s*\{\}\)/);
  assert.match(engineSrc, /this\.#use\(s,\s*text,\s*"journal",\s*false,\s*filePath\)/);
});

/* ---------- #14: CodeMirror comment ... end comment block ---------- */
test("#14 journalCommentBlockLines & journalHighlightSpans treat lines inside comment..end comment as comments", () => {
  const lines = [
    "include top.journal",
    "comment",
    "include fake.journal",
    "2026-01-01 Commented Txn",
    "    expenses:food  $10",
    "end comment",
    "include bottom.journal",
  ];
  const inside = journalCommentBlockLines(lines.length, (n) => lines[n - 1]);
  assert.deepEqual([...inside], [3, 4, 5]);

  // Inside block -> single comment span, never include-path or org
  const insideSpans = journalHighlightSpans(lines[2], { inCommentBlock: inside.has(3) });
  assert.deepEqual(insideSpans, [{ from: 0, to: lines[2].length, cls: "comment" }]);

  // Outside block -> normal directive + include-path highlighting
  const afterSpans = journalHighlightSpans(lines[6], { inCommentBlock: inside.has(7) });
  assert.deepEqual(afterSpans.map((s) => s.cls), ["org", "include-path"]);
});

/* ---------- #15: prepareRawDuplicate with leading comments, secondary date, and status ---------- */
test("#15 prepareRawDuplicate replaces date past leading comments, clears */! status, and drops secondary date", () => {
  const withLeading = "; rent receipt #12\n2025-01-01 * (CHK1) Rent ; tag:home\n    expenses:rent  $1000\n    assets:bank\n";
  assert.equal(
    prepareRawDuplicate(withLeading, "2026-12-28"),
    "; rent receipt #12\n2026-12-28 (CHK1) Rent ; tag:home\n    expenses:rent  $1000\n    assets:bank\n",
  );

  const withSecondaryAndPending = "2025-01-01=2025-01-03 ! Coffee\r\n    expenses:food  $5 ; note\r\n    assets:cash\r\n";
  assert.equal(
    prepareRawDuplicate(withSecondaryAndPending, "2026-12-28"),
    "2026-12-28 Coffee\r\n    expenses:food  $5 ; note\r\n    assets:cash\r\n",
  );

  const descStartingWithStar = "2025-01-01 *special-vendor\n    a  $1\n    b\n";
  assert.equal(
    prepareRawDuplicate(descStartingWithStar, "2026-12-28"),
    "2026-12-28 *special-vendor\n    a  $1\n    b\n",
  );
});

/* ---------- #16: Download basenames ---------- */
test("#16 in-view download call sites and host.download strip folder prefixes", () => {
  assert.match(readRepo("assets/js/shell/renderers/journal.js"), /host\.download\(basename\(name\(\)\),\s*text\)/);
  assert.match(readRepo("assets/js/shell/time-controls.js"), /host\.download\(basename\(getName\(\)\),\s*getText\(\)\)/);
  assert.match(readRepo("assets/special/reports-output.js"), /basename\(e\.file\)\.replace/);
  assert.match(readRepo("assets/js/shell/host.js"), /const safeName = basename\(/);
});

/* ---------- #17: overlays.prompt forwards placeholder ---------- */
test("#17 overlays.prompt forwards placeholder option to the input element", async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><body><div id='modal-host'></div></body>");
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevHtmlEl = globalThis.HTMLElement;
  const prevNode = globalThis.Node;
  globalThis.document = dom.window.document;
  globalThis.window = dom.window;
  globalThis.HTMLElement = dom.window.HTMLElement;
  globalThis.Node = dom.window.Node;
  // Polyfill HTMLDialogElement showModal/close for jsdom
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
  dom.window.HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); this.dispatchEvent(new dom.window.Event("close")); };

  try {
    const overlays = await import("../assets/js/shell/overlays.js");
    const p1 = overlays.prompt({ title: "New folder", label: "Folder name", placeholder: "e.g. 2026" });
    const input1 = dom.window.document.querySelector("dialog input.input");
    assert.ok(input1);
    assert.equal(input1.getAttribute("placeholder"), "e.g. 2026");
    dom.window.document.querySelector("dialog button[type='button']").click();
    assert.equal(await p1, null);

    const p2 = overlays.prompt({ title: "Plain", label: "Name" });
    const input2 = dom.window.document.querySelector("dialog input.input");
    assert.equal(input2.hasAttribute("placeholder"), false);
    dom.window.document.querySelector("dialog button[type='button']").click();
    assert.equal(await p2, null);
  } finally {
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
    globalThis.HTMLElement = prevHtmlEl;
    globalThis.Node = prevNode;
  }
});
