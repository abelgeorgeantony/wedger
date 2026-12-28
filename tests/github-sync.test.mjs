import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

import {
  GitHubSync,
  GitHubError,
  gitBlobSha,
  encodeBase64Utf8,
  decodeBase64Utf8,
  decodeBase64Utf8Checked,
  normalizeFolder,
} from "../assets/js/github-sync.js";

function nodeGitBlobSha(text) {
  const body = Buffer.from(String(text ?? ""), "utf8");
  const header = Buffer.from(`blob ${body.length}\0`, "utf8");
  return crypto.createHash("sha1").update(Buffer.concat([header, body])).digest("hex");
}

function makeMemoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    key: (i) => [...m.keys()][i] ?? null,
    get length() { return m.size; },
    _map: m,
  };
}

function jsonRes(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    text: async () => (body == null ? "" : JSON.stringify(body)),
  };
}

function withMockEnv(fetchImpl, fn) {
  const prevFetch = globalThis.fetch;
  const prevLS = globalThis.localStorage;
  const prevSS = globalThis.sessionStorage;
  globalThis.fetch = fetchImpl;
  globalThis.localStorage = makeMemoryStorage();
  globalThis.sessionStorage = makeMemoryStorage();
  return Promise.resolve()
    .then(() => fn({ localStorage: globalThis.localStorage, sessionStorage: globalThis.sessionStorage }))
    .finally(() => {
      GitHubSync.logout();
      globalThis.fetch = prevFetch;
      globalThis.localStorage = prevLS;
      globalThis.sessionStorage = prevSS;
    });
}

/* ------------------------------------------- Hashing, Encoding & Paths */
test("gitBlobSha matches exact git hash-object across UTF-8, CRLF, and SHA-1 block boundaries", () => {
  const cases = [
    "",
    "hello\n",
    "2026-12-09 Coffee ☕\r\n    expenses:food  ₹250\r\n    assets:cash\r\n",
    "a".repeat(47), // header "blob 47\0" (8B) + 47B = 55B
    "a".repeat(48), // 56B boundary
    "a".repeat(55), // 63B boundary
    "a".repeat(56), // 64B boundary
    "a".repeat(57), // 65B boundary
  ];
  for (const s of cases) {
    assert.equal(gitBlobSha(s), nodeGitBlobSha(s));
  }
});

test("encodeBase64Utf8 / decodeBase64Utf8 round-trip >64KB UTF-8 and detect Latin-1 (API-8)", () => {
  const big = "2026-12-09 Café ₹1,000 😀\n".repeat(3000);
  assert.ok(Buffer.byteLength(big, "utf8") > 65536);
  const b64 = encodeBase64Utf8(big);
  const decoded = decodeBase64Utf8Checked(b64);
  assert.equal(decoded.nonUtf8, false);
  assert.equal(decoded.text, big);
  assert.equal(decodeBase64Utf8(b64), big);

  // Invalid UTF-8 bytes (Windows-1252 "£100 Café" -> 0xA3, 0xE9)
  const latin1B64 = Buffer.from([0xA3, 0x31, 0x30, 0x30, 0x20, 0x43, 0x61, 0x66, 0xE9]).toString("base64");
  const checked = decodeBase64Utf8Checked(latin1B64);
  assert.equal(checked.nonUtf8, true);
  assert.match(checked.text, /100/);
});

test("normalizeFolder strips slashes, converts backslashes, and rejects dot segments", () => {
  assert.equal(normalizeFolder(""), "");
  assert.equal(normalizeFolder("  /ledger//2026/  "), "ledger/2026");
  assert.equal(normalizeFolder("a\\b\\c"), "a/b/c");
  assert.throws(() => normalizeFolder("../secret"), /cannot contain/);
  assert.throws(() => normalizeFolder("a/./b"), /cannot contain/);
});

/* ------------------------------------------- Error classification (API-2, API-3, Wording) */
test("API error classification: 401 has no raw prefix, 403 secondary rate limit & 429 are ratelimit, 403 forbidden is contextual", async () => {
  await withMockEnv(async (url) => {
    if (url.endsWith("/user")) return jsonRes(401, { message: "Bad credentials" });
    return jsonRes(500, {});
  }, async () => {
    await assert.rejects(
      () => GitHubSync.verifyToken("bad"),
      (err) => err instanceof GitHubError && err.code === "unauthorized" && err.status === 401 && !err.message.startsWith("401:")
    );
  });

  // 403 secondary rate limit with Retry-After header (x-ratelimit-remaining still > 0!)
  await withMockEnv(async () => jsonRes(403, { message: "You have exceeded a secondary rate limit." }, {
    "x-ratelimit-remaining": "4999",
    "retry-after": "120",
  }), async () => {
    await assert.rejects(
      () => GitHubSync.listRepos("tok"),
      (err) => err.code === "ratelimit" && err.status === 403 && err.retryAfterMs === 120_000
    );
  });

  // HTTP 429 Too Many Requests
  await withMockEnv(async () => jsonRes(429, { message: "Too many requests" }, { "retry-after": "45" }), async () => {
    await assert.rejects(
      () => GitHubSync.listRepos("tok"),
      (err) => err.code === "ratelimit" && err.status === 429 && err.retryAfterMs === 45_000
    );
  });

  // 403 permission error on /user/repos does NOT say "to this repository"
  await withMockEnv(async () => jsonRes(403, { message: "Resource not accessible by personal access token" }, { "x-ratelimit-remaining": "4999" }), async () => {
    await assert.rejects(
      () => GitHubSync.listRepos("tok"),
      (err) => err.code === "forbidden" && !err.message.includes("to this repository")
    );
  });
});

test("API-2: PATCH /git/refs 422 distinguishes non-fast-forward from branch protection rules", async () => {
  const baseFetch = (refStatus, refMsg) => async (url, opts) => {
    if (url.endsWith("/git/ref/heads/main")) return jsonRes(200, { ref: "refs/heads/main", object: { sha: "h1" } });
    if (url.endsWith("/git/commits/h1")) return jsonRes(200, { tree: { sha: "t1" } });
    if (url.includes("/git/trees/t1")) return jsonRes(200, { tree: [] });
    if (url.endsWith("/git/blobs")) return jsonRes(201, { sha: gitBlobSha("x") });
    if (url.endsWith("/git/trees") && opts.method === "POST") return jsonRes(201, { sha: "t2" });
    if (url.endsWith("/git/commits") && opts.method === "POST") return jsonRes(201, { sha: "h2" });
    if (url.endsWith("/git/refs/heads/main") && opts.method === "PATCH") return jsonRes(refStatus, { message: refMsg });
    throw new Error(`Unexpected: ${opts?.method} ${url}`);
  };

  // Case 1: true non-fast-forward -> needReconcile
  await withMockEnv(baseFetch(422, "Update is not a fast forward"), async () => {
    GitHubSync.token = "tok";
    GitHubSync.user = { login: "alice" };
    GitHubSync.repo = { owner: "alice", name: "ledger", fullName: "alice/ledger", branch: "main", folder: "", defaultBranch: "main" };
    GitHubSync.headSha = "h1";
    const res = await GitHubSync.pushBatch({ upserts: [{ name: "a.journal", content: "x" }] });
    assert.equal(res.needReconcile, true);
  });

  // Case 2: branch protection ruleset -> throws GitHubError(branch_protected) preserving GitHub's message
  await withMockEnv(baseFetch(422, "Repository rule violations found: Changes must be made through a pull request."), async () => {
    GitHubSync.token = "tok";
    GitHubSync.user = { login: "alice" };
    GitHubSync.repo = { owner: "alice", name: "ledger", fullName: "alice/ledger", branch: "main", folder: "", defaultBranch: "main" };
    GitHubSync.headSha = "h1";
    await assert.rejects(
      () => GitHubSync.pushBatch({ upserts: [{ name: "a.journal", content: "x" }] }),
      (err) => err instanceof GitHubError && err.code === "branch_protected" && err.status === 422 && /pull request/i.test(err.message)
    );
  });
});

/* ------------------------------------------- Branch prefix array, symlinks, truncation, Latin-1 (API-4, API-7, API-8) */
test("API-4: getBranchHead treats prefix-match array response as branch_missing", async () => {
  await withMockEnv(async (url) => {
    if (url.endsWith("/git/ref/heads/main")) {
      return jsonRes(200, [{ ref: "refs/heads/main/archive", object: { sha: "abc" } }]);
    }
    if (url.includes("/branches")) return jsonRes(200, [{ name: "main/archive" }, { name: "master" }]);
    throw new Error(`Unexpected: ${url}`);
  }, async () => {
    GitHubSync.token = "tok";
    GitHubSync.repo = { owner: "alice", name: "ledger", fullName: "alice/ledger", branch: "main", folder: "" };
    await assert.rejects(
      () => GitHubSync.getBranchHead(),
      (err) => err.code === "branch_missing" && /Available: main\/archive, master/.test(err.message)
    );
  });
});

test("API-7 & API-8: listRemoteFiles syncs nested subfolders recursively, skips dotfolders/symlinks/submodules, handles truncation, and Latin-1 CSVs don't loop", async () => {
  const latin1B64 = Buffer.from([0xA3, 0x35, 0x30]).toString("base64");
  const nestedContent = "2025-01-01 Jan\n  a  $1\n  b\n";
  const nestedSha = gitBlobSha(nestedContent);
  const nestedB64 = Buffer.from(nestedContent, "utf8").toString("base64");
  let blobFetchCount = 0;

  await withMockEnv(async (url) => {
    if (url.endsWith("/git/ref/heads/main")) return jsonRes(200, { ref: "refs/heads/main", object: { sha: "h1" } });
    if (url.endsWith("/git/commits/h1")) return jsonRes(200, { tree: { sha: "t1" } });
    if (url.endsWith("/git/trees/t1?recursive=1")) {
      return jsonRes(200, {
        truncated: false,
        tree: [
          { path: "2025", type: "tree", mode: "040000", sha: "sub1" },
          { path: "2025/jan.journal", type: "blob", mode: "100644", sha: nestedSha },
          { path: ".github/workflows.journal", type: "blob", mode: "100644", sha: "dotsha" },
          { path: "link.journal", type: "blob", mode: "120000", sha: "sym1" },
          { path: "submod.journal", type: "blob", mode: "160000", sha: "mod1" },
          { path: "bank.csv", type: "blob", mode: "100644", sha: "latin1sha" },
        ],
      });
    }
    if (url.endsWith("/git/blobs/latin1sha")) {
      blobFetchCount++;
      return jsonRes(200, { encoding: "base64", content: latin1B64 });
    }
    if (url.endsWith(`/git/blobs/${nestedSha}`)) {
      blobFetchCount++;
      return jsonRes(200, { encoding: "base64", content: nestedB64 });
    }
    throw new Error(`Unexpected: ${url}`);
  }, async () => {
    GitHubSync.token = "tok";
    GitHubSync.user = { login: "alice" };
    GitHubSync.repo = { owner: "alice", name: "ledger", fullName: "alice/ledger", branch: "main", folder: "" };

    const vfs = new Map();
    const store = {
      currentUserEmail: "github_alice/ledger@main",
      getLocalFileMetadata: (n) => vfs.get(n) ?? null,
      saveLocalFile: (n, c, t, m) => vfs.set(n, { content: c, modifiedTime: m?.modifiedTime ?? t, ...m }),
      deleteLocalFile: (n) => vfs.delete(n),
      listLocalFiles: () => [...vfs.keys()],
    };

    const out1 = await GitHubSync.syncAll(store);
    assert.equal(out1.hasSubfolders, false);
    assert.equal(vfs.has("2025/jan.journal"), true, "nested subfolder file is synced recursively");
    assert.equal(vfs.has(".github/workflows.journal"), false, "dotfolder files must be skipped");
    assert.equal(vfs.has("link.journal"), false, "symlink must be skipped");
    assert.equal(vfs.has("submod.journal"), false, "submodule must be skipped");
    assert.equal(vfs.get("bank.csv").nonUtf8, true);
    assert.equal(vfs.get("bank.csv").modifiedTime, null, "downloaded file must not fake modifiedTime = now");
    assert.equal(blobFetchCount, 2);

    // Second syncAll MUST NOT re-download the unchanged Latin-1 CSV or nested journal!
    const out2 = await GitHubSync.syncAll(store);
    assert.equal(blobFetchCount, 2, "unchanged non-UTF-8 file must not enter infinite re-download loop");
    assert.equal(out2.results.find((r) => r.name === "bank.csv").status, "synced");
    assert.equal(out2.results.find((r) => r.name === "2025/jan.journal").status, "synced");
  });

  // Truncated tree must NEVER delete local files!
  await withMockEnv(async (url) => {
    if (url.endsWith("/git/ref/heads/main")) return jsonRes(200, { ref: "refs/heads/main", object: { sha: "h1" } });
    if (url.endsWith("/git/commits/h1")) return jsonRes(200, { tree: { sha: "t1" } });
    if (url.includes("/git/trees/t1")) return jsonRes(200, { truncated: true, tree: [] });
    throw new Error(`Unexpected: ${url}`);
  }, async () => {
    GitHubSync.token = "tok";
    GitHubSync.user = { login: "alice" };
    GitHubSync.repo = { owner: "alice", name: "ledger", fullName: "alice/ledger", branch: "main", folder: "" };

    const vfs = new Map([["keep.journal", { content: "x", remoteSha: "abc", dirty: false }]]);
    const store = {
      currentUserEmail: "github_alice/ledger@main",
      getLocalFileMetadata: (n) => vfs.get(n) ?? null,
      saveLocalFile: (n, c, t, m) => vfs.set(n, { content: c, modifiedTime: t, ...m }),
      deleteLocalFile: (n) => vfs.delete(n),
      listLocalFiles: () => [...vfs.keys()],
    };
    const out = await GitHubSync.syncAll(store);
    assert.equal(out.truncated, true);
    assert.equal(vfs.has("keep.journal"), true, "truncated tree must not delete local files");
  });
});

/* ------------------------------------------- Empty repo, headSha null, concurrency & NEW-1 / NEW-6 / NEW-8 */
test("BUG-6: pushBatch requires reconcile when remote is non-empty and local headSha is null", async () => {
  await withMockEnv(async (url) => {
    if (url.endsWith("/git/ref/heads/main")) return jsonRes(200, { ref: "refs/heads/main", object: { sha: "remoteHead1" } });
    if (url.endsWith("/git/commits/remoteHead1")) return jsonRes(200, { tree: { sha: "t1" } });
    throw new Error(`Unexpected: ${url}`);
  }, async () => {
    GitHubSync.token = "tok";
    GitHubSync.user = { login: "alice" };
    GitHubSync.repo = { owner: "alice", name: "ledger", fullName: "alice/ledger", branch: "main", folder: "", defaultBranch: "main" };
    GitHubSync.headSha = null;

    const res = await GitHubSync.pushBatch({ upserts: [{ name: "a.journal", content: "local" }] });
    assert.equal(res.needReconcile, true);
    assert.equal(res.remoteHeadSha, "remoteHead1");
  });
});

test("API-1 & BUG-7: empty repo omits branch on PUT /contents, creates custom branch ref, and reports partial bootstrap on step-2 error", async () => {
  const seenPutBodies = [];
  const createdRefs = [];
  let refGets = 0;

  await withMockEnv(async (url, opts) => {
    if (url.endsWith("/git/ref/heads/ledger") && (opts?.method || "GET") === "GET") {
      refGets++;
      if (refGets === 1) return jsonRes(409, { message: "Git Repository is empty." });
      return jsonRes(500, { message: "Simulated step-2 outage" });
    }
    if (url.includes("/contents/a.journal") && opts?.method === "PUT") {
      seenPutBodies.push(JSON.parse(opts.body));
      return jsonRes(201, { content: { sha: gitBlobSha("A") }, commit: { sha: "rootCommit1" } });
    }
    if (url.endsWith("/git/refs") && opts?.method === "POST") {
      createdRefs.push(JSON.parse(opts.body));
      return jsonRes(201, { ref: "refs/heads/ledger", object: { sha: "rootCommit1" } });
    }
    throw new Error(`Unexpected: ${opts?.method} ${url}`);
  }, async () => {
    GitHubSync.token = "tok";
    GitHubSync.user = { login: "alice" };
    GitHubSync.repo = { owner: "alice", name: "ledger", fullName: "alice/ledger", branch: "ledger", folder: "", defaultBranch: "main" };
    GitHubSync.headSha = null;

    await assert.rejects(
      () => GitHubSync.pushBatch({ upserts: [{ name: "a.journal", content: "A" }, { name: "b.journal", content: "B" }] }),
      (err) => err.partialCommittedNames?.includes("a.journal") && err.partialBlobShas?.get("a.journal") === gitBlobSha("A")
    );
    assert.equal("branch" in seenPutBodies[0], false, "PUT /contents on unborn repo MUST omit branch");
    assert.deepEqual(createdRefs, [{ ref: "refs/heads/ledger", sha: "rootCommit1" }]);
  });
});

test("NEW-1: syncAll raises delete-modify and rename-modify conflicts when remote SHA changed after local delete/rename", async () => {
  await withMockEnv(async (url) => {
    if (url.endsWith("/git/ref/heads/main")) return jsonRes(200, { ref: "refs/heads/main", object: { sha: "h2" } });
    if (url.endsWith("/git/commits/h2")) return jsonRes(200, { tree: { sha: "t2" } });
    if (url.includes("/git/trees/t2")) {
      return jsonRes(200, {
        tree: [
          { path: "del.journal", type: "blob", mode: "100644", sha: "remote-del-v2" },
          { path: "orig.journal", type: "blob", mode: "100644", sha: "remote-orig-v2" },
        ],
      });
    }
    if (url.endsWith("/git/blobs/remote-del-v2")) return jsonRes(200, { encoding: "base64", content: encodeBase64Utf8("Device B edited del") });
    if (url.endsWith("/git/blobs/remote-orig-v2")) return jsonRes(200, { encoding: "base64", content: encodeBase64Utf8("Device B edited orig") });
    throw new Error(`Unexpected: ${url}`);
  }, async () => {
    GitHubSync.token = "tok";
    GitHubSync.user = { login: "alice" };
    GitHubSync.repo = { owner: "alice", name: "ledger", fullName: "alice/ledger", branch: "main", folder: "" };

    const vfs = new Map([
      ["renamed.journal", { content: "Device A content", remoteSha: "orig-v1", dirty: true }],
    ]);
    const store = {
      currentUserEmail: "github_alice/ledger@main",
      getLocalFileMetadata: (n) => vfs.get(n) ?? null,
      saveLocalFile: (n, c, t, m) => vfs.set(n, { content: c, modifiedTime: t, ...m }),
      deleteLocalFile: (n) => vfs.delete(n),
      listLocalFiles: () => [...vfs.keys()],
    };

    const out = await GitHubSync.syncAll(store, {
      pendingDeletes: new Map([["del.journal", "del-v1"]]),
      pendingRenames: new Map([["renamed.journal", { from: "orig.journal", baseSha: "orig-v1" }]]),
    });

    assert.equal(out.conflicts.length, 2);
    const delC = out.conflicts.find((c) => c.name === "del.journal");
    const renC = out.conflicts.find((c) => c.name === "renamed.journal");
    assert.equal(delC.kind, "delete-modify");
    assert.equal(delC.remoteContent, "Device B edited del");
    assert.equal(renC.kind, "rename-modify");
    assert.equal(renC.remoteName, "orig.journal");
    assert.equal(renC.remoteContent, "Device B edited orig");
  });
});

test("NEW-6 & NEW-8: prefetchedHead skips duplicate ref fetch, and no-op pushBatch reports created: false", async () => {
  let refFetches = 0;
  const shaA = gitBlobSha("same");
  await withMockEnv(async (url) => {
    if (url.endsWith("/git/ref/heads/main")) {
      refFetches++;
      return jsonRes(200, { ref: "refs/heads/main", object: { sha: "h1" } });
    }
    if (url.endsWith("/git/commits/h1")) return jsonRes(200, { tree: { sha: "t1" } });
    if (url.includes("/git/trees/t1")) return jsonRes(200, { tree: [{ path: "a.journal", type: "blob", mode: "100644", sha: shaA }] });
    throw new Error(`Unexpected: ${url}`);
  }, async () => {
    GitHubSync.token = "tok";
    GitHubSync.user = { login: "alice" };
    GitHubSync.repo = { owner: "alice", name: "ledger", fullName: "alice/ledger", branch: "main", folder: "" };
    GitHubSync.headSha = "h1";

    const vfs = new Map([["a.journal", { content: "same", remoteSha: shaA, dirty: false }]]);
    const store = {
      currentUserEmail: "github_alice/ledger@main",
      getLocalFileMetadata: (n) => vfs.get(n) ?? null,
      saveLocalFile: () => {},
      deleteLocalFile: () => {},
      listLocalFiles: () => [...vfs.keys()],
    };

    await GitHubSync.syncAll(store, { prefetchedHead: { headSha: "h1", etag: '"e1"', emptyRepo: false } });
    assert.equal(refFetches, 0, "prefetchedHead must skip redundant GET /git/ref/heads/{branch}");

    const pushRes = await GitHubSync.pushBatch({ upserts: [{ name: "a.journal", content: "same" }] });
    assert.equal(pushRes.created, false);
    assert.equal(pushRes.commitSha, "h1");
  });
});

test("API-5: syncAll and pushBatch enforce bounded concurrency caps", async () => {
  let active = 0;
  let maxActive = 0;
  const tree = Array.from({ length: 14 }, (_, i) => ({
    path: `f${i}.journal`, type: "blob", mode: "100644", sha: `sha${i}`,
  }));

  await withMockEnv(async (url) => {
    if (url.endsWith("/git/ref/heads/main")) return jsonRes(200, { ref: "refs/heads/main", object: { sha: "h1" } });
    if (url.endsWith("/git/commits/h1")) return jsonRes(200, { tree: { sha: "t1" } });
    if (url.includes("/git/trees/t1")) return jsonRes(200, { tree });
    if (url.includes("/git/blobs/")) {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      return jsonRes(200, { encoding: "base64", content: encodeBase64Utf8("content") });
    }
    throw new Error(`Unexpected: ${url}`);
  }, async () => {
    GitHubSync.token = "tok";
    GitHubSync.user = { login: "alice" };
    GitHubSync.repo = { owner: "alice", name: "ledger", fullName: "alice/ledger", branch: "main", folder: "" };
    const vfs = new Map();
    const store = {
      currentUserEmail: "github_alice/ledger@main",
      getLocalFileMetadata: (n) => vfs.get(n) ?? null,
      saveLocalFile: (n, c, t, m) => vfs.set(n, { content: c, ...m }),
      deleteLocalFile: () => {},
      listLocalFiles: () => [...vfs.keys()],
    };
    await GitHubSync.syncAll(store);
    assert.ok(maxActive <= 5, `GET blob concurrency must be <= 5, got ${maxActive}`);
    assert.equal(vfs.size, 14);
  });
});

test("SEC-1, SEC-4, API-6, Trap 5, BUG-3: verifyToken expiry/scopes, listRepos pagination, connect branch validation, sessionStorage & expired session persistence", async () => {
  await withMockEnv(async (url) => {
    if (url.endsWith("/user")) {
      return jsonRes(200, { login: "alice", name: "Alice" }, {
        "x-oauth-scopes": "read:user",
        "github-authentication-token-expiration": "2027-01-15 12:00:00 UTC",
      });
    }
    if (url.includes("/user/repos") && !url.includes("page=2")) {
      return jsonRes(200, [{ owner: { login: "alice" }, name: "r1", full_name: "alice/r1", private: true, default_branch: "main", html_url: "https://github.com/alice/r1" }], {
        link: '<https://api.github.com/user/repos?page=2>; rel="next"',
      });
    }
    if (url.includes("page=2")) {
      return jsonRes(200, [{ owner: { login: "alice" }, name: "r2", full_name: "alice/r2", private: false, default_branch: "main", html_url: "https://github.com/alice/r2" }]);
    }
    if (url.endsWith("/repos/alice/r1")) {
      return jsonRes(200, { owner: { login: "alice" }, name: "r1", full_name: "alice/r1", private: true, default_branch: "main", html_url: "https://github.com/alice/r1", permissions: { push: true } });
    }
    if (url.endsWith("/git/ref/heads/typo")) return jsonRes(404, { message: "Not Found" });
    if (url.includes("/repos/alice/r1/branches")) return jsonRes(200, [{ name: "main" }]);
    if (url.endsWith("/git/ref/heads/main")) return jsonRes(200, { ref: "refs/heads/main", object: { sha: "h1" } });
    if (url.endsWith("/git/commits/h1")) return jsonRes(200, { tree: { sha: "t1" } });
    if (url.includes("/git/trees/t1")) return jsonRes(200, { tree: [] });
    throw new Error(`Unexpected: ${url}`);
  }, async ({ localStorage, sessionStorage }) => {
    const info = await GitHubSync.verifyToken("ghp_classic123");
    assert.equal(info.isClassic, true);
    assert.deepEqual(info.scopes, ["read:user"]);
    assert.equal(info.tokenExpiresAt, "2027-01-15T12:00:00.000Z");

    const repos = await GitHubSync.listRepos("tok");
    assert.equal(repos.length, 2);
    assert.equal(repos.truncated, false);

    // Trap 5: invalid branch fails BEFORE mutating GitHubSync.repo / storage!
    await assert.rejects(
      () => GitHubSync.connect({ token: "tok", user: info.user, owner: "alice", repoName: "r1", branch: "typo", remember: false }),
      (err) => err.code === "branch_missing"
    );
    assert.equal(GitHubSync.repo, null, "failed connect must not mutate GitHubSync.repo");

    // SEC-1: remember: false stores in sessionStorage (NOT localStorage)
    await GitHubSync.connect({ token: "tok", user: info.user, owner: "alice", repoName: "r1", branch: "main", remember: false, tokenExpiresAt: info.tokenExpiresAt });
    assert.equal(localStorage.getItem(GitHubSync.SESSION_KEY), null);
    assert.ok(sessionStorage.getItem(GitHubSync.SESSION_KEY));

    // BUG-3: clearTokenOnly preserves expired session metadata so reload doesn't fall back to guest!
    GitHubSync.clearTokenOnly();
    assert.equal(GitHubSync.token, null);
    assert.equal(GitHubSync.expired, true);

    // Simulate reload
    GitHubSync.token = null; GitHubSync.user = null; GitHubSync.repo = null; GitHubSync.expired = false;
    const restored = GitHubSync.restoreSession();
    assert.ok(restored);
    assert.equal(restored.expired, true);
    assert.equal(restored.repo.fullName, "alice/r1");
  });
});
