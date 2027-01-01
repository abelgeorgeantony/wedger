import test from "node:test";
import assert from "node:assert/strict";

import { load, read } from "./dom-harness.mjs";
import { Emitter } from "../assets/js/shell/core.js";
import { StorageManager } from "../assets/js/storage.js";
import { GitHubSync, gitBlobSha, encodeBase64Utf8 } from "../assets/js/github-sync.js";
import { savePendingState } from "../assets/js/shell/github-sync-engine.js";
import { defaultConfigText } from "../assets/js/shell/config.js";

function jsonRes(status, body, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    text: async () => (body == null ? "" : JSON.stringify(body)),
  };
}

function makeMemoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    key: (i) => [...m.keys()][i] ?? null,
    get length() { return m.size; },
    clear: () => m.clear(),
    _map: m,
  };
}

const env = await load();
if (env) {
  globalThis.location = env.window.location;
  // jsdom does not implement HTMLDialogElement.prototype.showModal/close natively
  const DialogProto = env.window.HTMLDialogElement?.prototype || env.window.HTMLElement.prototype;
  if (!DialogProto.showModal) {
    DialogProto.showModal = function () { this.setAttribute("open", ""); };
  }
  if (!DialogProto.close) {
    DialogProto.close = function (val) {
      this.returnValue = val ?? "";
      this.removeAttribute("open");
      this.dispatchEvent(new env.window.Event("close"));
    };
  }
}

test("BUG-3: StorageManager.cleanupDanglingFiles protects dirty files, pending ops workspaces, and expired GitHub sessions", () => {
  const prevLS = globalThis.localStorage;
  const prevSS = globalThis.sessionStorage;
  globalThis.localStorage = makeMemoryStorage();
  globalThis.sessionStorage = makeMemoryStorage();

  try {
    const ws = "github_alice/my_ledger@main";
    // Save an expired GitHub session + dirty file + clean file in that workspace
    GitHubSync.user = { login: "alice" };
    GitHubSync.repo = { owner: "alice", name: "my_ledger", fullName: "alice/my_ledger", branch: "main", folder: "", defaultBranch: "main" };
    GitHubSync.clearTokenOnly(); // persists expired: true

    StorageManager.setUser(ws);
    StorageManager.saveLocalFile("unsaved.journal", "edited", null, { dirty: true });
    StorageManager.saveLocalFile("clean.journal", "clean", null, { dirty: false });

    // Also create a truly dangling clean file in an abandoned workspace, and a dirty file in another abandoned workspace
    StorageManager.setUser("github_old/abandoned@main");
    StorageManager.saveLocalFile("old-clean.journal", "x", null, { dirty: false });
    StorageManager.saveLocalFile("old-dirty.journal", "y", null, { dirty: true });

    // Also create a workspace protected by wedger_gh_pending_*
    const pendingWs = "github_bob/pending_repo@main";
    StorageManager.setUser(pendingWs);
    StorageManager.saveLocalFile("kept.journal", "z", null, { dirty: false });
    savePendingState(pendingWs, { deletes: [{ name: "gone.journal", baseSha: "abc" }], renames: {} });

    // Now switch to guest and run cleanupDanglingFiles!
    StorageManager.setUser("guest");
    StorageManager.cleanupDanglingFiles();

    assert.ok(globalThis.localStorage.getItem(StorageManager.keyFor("unsaved.journal", ws)), "expired GitHub session dirty file must survive");
    assert.ok(globalThis.localStorage.getItem(StorageManager.keyFor("clean.journal", ws)), "expired GitHub session workspace must survive");
    assert.ok(globalThis.localStorage.getItem(StorageManager.keyFor("kept.journal", pendingWs)), "workspace with durable pending state must survive");
    assert.ok(globalThis.localStorage.getItem(StorageManager.keyFor("old-dirty.journal", "github_old/abandoned@main")), "dirty file must never be wiped");
    assert.equal(globalThis.localStorage.getItem(StorageManager.keyFor("old-clean.journal", "github_old/abandoned@main")), null, "clean abandoned file is cleaned up");
  } finally {
    GitHubSync.logout();
    StorageManager.setUser("guest");
    globalThis.localStorage = prevLS;
    globalThis.sessionStorage = prevSS;
  }
});

test("Tier 3 DOM: cloud-signin.js opens straight to token step, enforces classic scopes, surfaces 403 branches, avoids PAT prefill on reconfigure, collapses optional branch/folder, and guards async cancel", { skip: !env }, async () => {
  const prevFetch = globalThis.fetch;
  const prevLS = globalThis.localStorage;
  const prevSS = globalThis.sessionStorage;
  globalThis.localStorage = makeMemoryStorage();
  globalThis.sessionStorage = makeMemoryStorage();

  const html = read("dialogs/cloud-signin.html");
  const { mount } = await import("../assets/dialogs/cloud-signin.js");

  // 1) Classic token without repo scope is rejected inline on Step 1
  try {
    globalThis.fetch = async (url) => {
      if (url.endsWith("/user")) return jsonRes(200, { login: "alice" }, { "x-oauth-scopes": "read:user" });
      throw new Error(`Unexpected: ${url}`);
    };
    const root = document.createElement("div");
    root.innerHTML = html;
    document.body.replaceChildren(root);

    const fakeHost = { auth: { connectGitHub: async () => ({}) } };
    const api = await mount({ root, params: { host: fakeHost }, close: () => {} });

    const form = root.querySelector('[data-step="gh-token"]');
    assert.equal(form.hidden, false, "must open directly to token step without provider chooser");
    form.elements.token.value = "ghp_noscope";
    form.dispatchEvent(new Event("submit", { cancelable: true }));
    await new Promise((r) => setTimeout(r, 20));

    assert.equal(form.hidden, false, "must stay on Step 1 when classic token lacks repo scope");
    assert.match(root.querySelector('[data-slot="gh-token-err"]').textContent, /missing the "repo" scope/i);
    api.dispose();
  } finally {
    GitHubSync.logout();
  }

  // 2) Reconfigure mode: shows loading immediately (NO Step-0 flash), hides back-choose, NEVER puts PAT into input, and surfaces 403 from listBranches!
  try {
    let resolveVerify;
    globalThis.fetch = async (url) => {
      if (url.endsWith("/user")) {
        return new Promise((r) => {
          resolveVerify = () => r(jsonRes(200, { login: "alice", name: "Alice" }));
        });
      }
      if (url.includes("/user/repos")) {
        return jsonRes(200, [{
          owner: { login: "alice" }, name: "ledger", full_name: "alice/ledger",
          private: true, default_branch: "main", html_url: "https://github.com/alice/ledger",
          permissions: { push: true },
        }]);
      }
      if (url.includes("/branches")) {
        return jsonRes(403, { message: "Resource not accessible by personal access token" }, { "x-ratelimit-remaining": "4999" });
      }
      throw new Error(`Unexpected: ${url}`);
    };

    GitHubSync.token = "github_pat_secret_12345";
    GitHubSync.user = { login: "alice" };
    GitHubSync.repo = { owner: "alice", name: "ledger", fullName: "alice/ledger", branch: "main", folder: "" };

    const root = document.createElement("div");
    root.innerHTML = html;
    document.body.replaceChildren(root);

    const fakeHost = { auth: { connectGitHub: async () => ({}) } };
    const api = await mount({ root, params: { host: fakeHost, initialMode: "github-reconfigure" }, close: () => {} });

    // Immediately while verifyToken is pending: loading step visible, token input BLANK!
    assert.equal(root.querySelector('[data-step="loading"]').hidden, false, "loading step must show immediately");
    assert.equal(root.querySelector('[data-step="gh-token"]').elements.token.value, "", "saved PAT must NEVER be pre-populated into DOM input");

    // Resolve verifyToken -> loads repo -> listBranches throws 403 -> must surface error & disable Connect!
    resolveVerify();
    await new Promise((r) => setTimeout(r, 30));

    assert.equal(root.querySelector('[data-step="gh-repo"]').hidden, false);
    assert.equal(root.querySelector('[data-slot="repo-advanced"]').open, false, "Branch & folder options start collapsed by default");
    const repoErr = root.querySelector('[data-slot="gh-repo-err"]');
    assert.equal(repoErr.hidden, false, "403 from listBranches must NOT be swallowed");
    assert.match(repoErr.textContent, /Contents permission/i);
    assert.equal(root.querySelector('[data-slot="gh-connect-btn"]').disabled, true, "Connect button must disable when Contents permission is missing");

    // Check private repo URL prefill in dialog and token prefill link in Help guide
    const links = [...root.querySelectorAll("a")].map((a) => a.getAttribute("href"));
    assert.ok(links.some((u) => u?.includes("github.com/new") && u.includes("visibility=private")), "New repo links must prefill visibility=private");
    assert.ok(!links.includes("https://github.com/new"), "No bare https://github.com/new link may remain");
    assert.ok(root.querySelector('[data-act="open-token-help"]'), "Dialog must link to Help token creation guide");
    const ghHelpMd = read("help/cloud-sync/github.md");
    assert.ok(ghHelpMd.includes("personal-access-tokens/new") && ghHelpMd.includes("contents=write"), "Help guide token link must prefill &contents=write");

    api.dispose();
  } finally {
    GitHubSync.logout();
  }

  // 3) RACE-5: Cancelling dialog mid-request does NOT call close or mutate state after dispose
  try {
    let resolveVerify;
    let closeCount = 0;
    globalThis.fetch = async () => new Promise((r) => {
      resolveVerify = () => r(jsonRes(200, { login: "alice" }));
    });
    const root = document.createElement("div");
    root.innerHTML = html;
    document.body.replaceChildren(root);
    const fakeHost = { auth: { connectGitHub: async () => ({}) } };
    const api = await mount({ root, params: { host: fakeHost }, close: () => { closeCount++; } });

    const form = root.querySelector('[data-step="gh-token"]');
    form.elements.token.value = "github_pat_abc";
    form.dispatchEvent(new Event("submit", { cancelable: true }));

    // Dispose (user pressed Escape / clicked backdrop) BEFORE fetch finishes
    api.dispose();
    resolveVerify();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(closeCount, 0);
  } finally {
    GitHubSync.logout();
    globalThis.fetch = prevFetch;
    globalThis.localStorage = prevLS;
    globalThis.sessionStorage = prevSS;
  }
});

test("Tier 3 DOM: cloud-sync.js shows conflict line diff & Compare modal, disables restored-commit while syncing, shows Synced from GitHub, and renders expired/expiring banners", { skip: !env }, async () => {
  const html = read("special/cloud-sync.html");
  const { mount } = await import("../assets/special/cloud-sync.js");

  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.replaceChildren(root);

  const auth = Object.assign(new Emitter(), {
    provider: "github",
    providerLabel: "GitHub",
    user: { name: "Alice", login: "alice", email: "alice@example.com" },
    repo: { fullName: "alice/ledger", branch: "main", folder: "", private: true, htmlUrl: "https://github.com/alice/ledger" },
    expired: true,
    tokenExpiresAt: new Date(Date.now() + 3 * 86_400_000).toISOString(),
    guestFiles: () => [],
    signIn: () => {},
  });

  const conflicts = [{
    kind: "edit",
    name: "main.journal",
    remoteName: "main.journal",
    remotePath: "main.journal",
    remoteSha: "abcdef1234567",
    localContent: "2026-12-09 Coffee\n    expenses:food  $5\n    assets:cash\n",
    remoteContent: "2026-12-09 Coffee\n    expenses:food  $6\n    assets:cash\n",
  }];

  const sync = Object.assign(new Emitter(), {
    syncing: true,
    checkingRemote: false,
    providerName: "GitHub",
    headSha: "1234567890",
    pending: 1,
    restoredPendingCount: 1,
    conflicts,
    lastSync: null,
    schedulerState: { mode: "smart", waitingReason: "unsaved-tabs" },
    stagedSummary: () => [{ kind: "edit", name: "other.journal" }],
    statusOf: (n) => (n === "main.journal" ? "conflict" : "synced"),
    errorOf: (n) => (n === "main.journal" ? "Conflict" : null),
    resolveConflict: async () => true,
    commitAndPush: async () => ({ ok: true, created: true, commitSha: "deadbeef123" }),
  });

  const files = Object.assign(new Emitter(), {
    list: () => [
      { name: "main.journal", modified: 0, remoteSha: "abcdef1234567" },
    ],
  });

  const settings = Object.assign(new Emitter(), {
    get: (k) => ({ githubSyncMode: "smart", githubCommitIntervalMin: 15, githubWarnOnClose: true }[k]),
    set() {},
  });

  const shownModals = [];
  const host = {
    auth, sync, files, settings,
    shortcuts: { get: () => null, label: () => "" },
    dialogs: {
      showDialog(content, opts) {
        const d = { content, opts, close() {} };
        shownModals.push(d);
        return d;
      },
      toast() {},
      confirm: async () => true,
    },
  };

  const api = mount({ root, host });
  try {
    // Signed-out button uses "Connect GitHub" and Sync options start collapsed
    assert.match(root.querySelector('[data-action="sign-in"]').textContent, /Connect GitHub/);
    assert.equal(root.querySelector('[data-slot="gh-policy"]').open, false, "Sync options must start collapsed");

    // BUG-3 expired banner shown
    assert.equal(root.querySelector('[data-slot="expired-card"]').hidden, false);

    // NEW-7 restored-commit button disabled while syncing / expired
    assert.equal(root.querySelector('[data-slot="restored-commit-btn"]').disabled, true);

    // Conflict row has human-readable line diff summary (NO "Remote blob" jargon) and a Compare button!
    const conflictSub = root.querySelector(".gs-conflict__sub").textContent;
    assert.doesNotMatch(conflictSub, /Remote blob/i);
    assert.match(conflictSub, /\+1 \/ −1/);

    const compareBtn = [...root.querySelectorAll(".gs-conflict__actions button")].find((b) => b.textContent === "Compare");
    assert.ok(compareBtn, "Compare button must be rendered on conflicts");
    compareBtn.click();
    assert.equal(shownModals.length, 1);
    assert.match(shownModals[0].content.textContent, /expenses:food\s+\$5/);
    assert.match(shownModals[0].content.textContent, /expenses:food\s+\$6/);

    // Downloaded GitHub file with modified === 0 shows "Synced from GitHub", NOT "just now" or "never"
    const fileTableText = root.querySelector('[data-slot="files"]').textContent;
    assert.match(fileTableText, /Synced from GitHub/);
    assert.doesNotMatch(fileTableText, /just now|never/i);

    // SEC-3 revocation link present in privacy note
    const revokeLink = root.querySelector('[data-slot="privacy-note"] a');
    assert.ok(revokeLink?.getAttribute("href")?.includes("github.com/settings/personal-access-tokens"));

    // SEC-4 expiring-soon warning appears when not expired and within 7 days
    auth.expired = false;
    sync.syncing = false;
    sync.conflicts = [];
    auth.emit("changed", auth.user);
    assert.equal(root.querySelector('[data-slot="expired-card"]').hidden, true);
    assert.equal(root.querySelector('[data-slot="expiring-card"]').hidden, false);
    assert.match(root.querySelector('[data-slot="expiring-main"]').textContent, /expires in 3 days/);

    // NEW-3 unsaved-tabs honest waiting message
    assert.match(root.querySelector('[data-slot="sync-sub"]').textContent, /save open tabs \(Ctrl\+S\)/i);
  } finally {
    api.dispose();
  }
});

test("Host lifecycle regressions: BUG-1 rename+advance, BUG-2 offline reload, BUG-8 conflict choices, RACE-3 mid-flight delete/edit, NEW-5 ETag recovery, UX-7 tab normalization", { skip: !env }, async () => {
  const prevFetch = globalThis.fetch;
  const prevLS = globalThis.localStorage;
  const prevSS = globalThis.sessionStorage;
  globalThis.localStorage = makeMemoryStorage();
  globalThis.sessionStorage = makeMemoryStorage();

  const { host } = await import("../assets/js/shell/host.js");
  const { editors } = await import("../assets/js/shell/editor-service.js");

  const reloadedFiles = [];
  let dirtyFiles = new Set();
  const fakeEditors = Object.assign(new Emitter(), {
    tabs: [],
    saveAllFiles: async () => true,
    flushAutoSavesSync() {},
    isFileDirty: (n) => dirtyFiles.has(n),
    hasParseError: () => false,
    reloadFile: (n) => reloadedFiles.push(n),
  });

  // Set up a mock GitHub repo server (already synced with wedger.config)
  let remoteHead = "h1";
  const initialCfg = defaultConfigText();
  let remoteTree = new Map([
    ["a.journal", { sha: gitBlobSha("2026-12-09 A\n"), content: "2026-12-09 A\n" }],
    ["wedger.config", { sha: gitBlobSha(initialCfg), content: initialCfg }],
  ]);
  let checkHeadHeaders = [];
  let pushDelay = null;
  let commitCounter = 1;

  globalThis.fetch = async (url, opts = {}) => {
    const method = opts.method || "GET";
    if (url.endsWith("/repos/alice/ledger")) {
      return jsonRes(200, { owner: { login: "alice" }, name: "ledger", full_name: "alice/ledger", private: true, default_branch: "main", html_url: "https://github.com/alice/ledger", permissions: { push: true } });
    }
    if (url.endsWith("/git/ref/heads/main") && method === "GET") {
      checkHeadHeaders.push(opts.headers || {});
      if (opts.headers?.["If-None-Match"] === `"etag-${remoteHead}"`) {
        return jsonRes(304, null, { etag: `"etag-${remoteHead}"` });
      }
      return jsonRes(200, { ref: "refs/heads/main", object: { sha: remoteHead } }, { etag: `"etag-${remoteHead}"` });
    }
    if (url.includes("/git/commits/") && method === "GET") {
      return jsonRes(200, { tree: { sha: `tree-${remoteHead}` } });
    }
    if (url.includes("/git/trees/") && method === "GET") {
      const tree = [...remoteTree.entries()].map(([path, v]) => ({ path, type: "blob", mode: "100644", sha: v.sha }));
      return jsonRes(200, { tree });
    }
    if (url.includes("/git/blobs/") && method === "GET") {
      const sha = url.split("/").pop();
      for (const v of remoteTree.values()) {
        if (v.sha === sha) return jsonRes(200, { encoding: "base64", content: encodeBase64Utf8(v.content) });
      }
      return jsonRes(404, { message: "Blob not found" });
    }
    if (url.endsWith("/git/blobs") && method === "POST") {
      if (pushDelay) await pushDelay();
      const body = JSON.parse(opts.body);
      const text = Buffer.from(body.content, "base64").toString("utf8");
      const sha = gitBlobSha(text);
      return jsonRes(201, { sha });
    }
    if (url.endsWith("/git/trees") && method === "POST") {
      const body = JSON.parse(opts.body);
      for (const entry of body.tree) {
        if (entry.sha === null) remoteTree.delete(entry.path);
        else remoteTree.set(entry.path, { sha: entry.sha, content: "" });
      }
      return jsonRes(201, { sha: `tree-next-${++commitCounter}` });
    }
    if (url.endsWith("/git/commits") && method === "POST") {
      return jsonRes(201, { sha: `h${commitCounter}` });
    }
    if (url.endsWith("/git/refs/heads/main") && method === "PATCH") {
      const body = JSON.parse(opts.body);
      remoteHead = body.sha;
      return jsonRes(200, { object: { sha: remoteHead } });
    }
    throw new Error(`Unexpected fetch: ${method} ${url}`);
  };

  try {
    host.settings.init();
    host.bind(fakeEditors);
    host.init();

    await host.auth.connectGitHub({
      token: "github_pat_test",
      user: { login: "alice", name: "Alice" },
      owner: "alice",
      repoName: "ledger",
      branch: "main",
      folder: "",
    });
    // Wait for initial syncAll triggered by connectGitHub
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(host.files.exists("a.journal"), true);
    assert.equal(host.sync.pending, 0);

    // --- BUG-1: Rename a.journal -> b.journal (unedited), advance remote HEAD, then flush ---
    host.files.rename("a.journal", "b.journal");
    assert.equal(host.sync.pending, 1);
    remoteHead = "h-remote-advance";
    remoteTree.set("other.journal", { sha: gitBlobSha("remote other\n"), content: "remote other\n" });

    const bug1Res = await host.sync.flush();
    assert.equal(bug1Res.ok, true);
    assert.equal(host.files.exists("b.journal"), true, "BUG-1: b.journal must survive locally");
    assert.equal(host.files.exists("a.journal"), false, "BUG-1: a.journal must not resurrect locally");
    assert.equal(remoteTree.has("b.journal"), true, "BUG-1: b.journal must exist on GitHub");
    assert.equal(remoteTree.has("a.journal"), false, "BUG-1: a.journal must be deleted on GitHub");
    assert.equal(host.files.exists("other.journal"), true, "remote file pulled cleanly");

    // --- BUG-2: Edit + rename + delete, then re-hydrate (simulating offline reload) ---
    host.files.write("b.journal", "2026-12-09 B edited\n");
    host.files.rename("other.journal", "other2.journal");
    host.files.create("temp.journal", "tmp");
    host.files.remove("temp.journal"); // never synced -> shouldn't add delete
    assert.equal(host.sync.pending, 2);

    // Simulate page reload offline by resetting in-memory queues and running hydrateGitHub!
    host.files.load({ silent: true });
    host.sync.hydrateGitHub({ fromRestore: true });
    assert.equal(host.sync.pending, 2, "BUG-2: offline reload must preserve all pending edits & renames");
    assert.equal(host.sync.restoredPendingCount, 2);

    await host.sync.flush();
    assert.equal(host.sync.pending, 0);

    // --- RACE-3: Mid-flight delete of new file + mid-flight edit persists V1 remoteSha with dirty: true ---
    let releaseGate;
    const gate = new Promise((r) => { releaseGate = r; });
    let pushStartedResolve;
    const pushStarted = new Promise((r) => { pushStartedResolve = r; });
    pushDelay = () => { pushStartedResolve(); return gate; };

    host.files.create("ephemeral.journal", "v1-ephemeral");
    host.files.write("b.journal", "v1-b");
    const flushPromise = host.sync.flush();
    await pushStarted;

    // While push is in flight: delete ephemeral.journal AND edit b.journal to v2!
    host.files.remove("ephemeral.journal");
    host.files.write("b.journal", "v2-b");
    pushDelay = null;
    releaseGate();
    await flushPromise;

    // ephemeral.journal MUST now be queued for remote deletion!
    assert.equal(host.sync.stagedSummary().some((s) => s.kind === "delete" && s.name === "ephemeral.journal"), true, "RACE-3: mid-flight deleted new file must queue remote delete");
    // b.journal MUST have V1 remoteSha persisted in localStorage while keeping dirty: true!
    const bMeta = StorageManager.getLocalFileMetadata("b.journal");
    assert.equal(bMeta.content, "v2-b");
    assert.equal(bMeta.dirty, true);
    assert.equal(bMeta.remoteSha, gitBlobSha("v1-b"), "RACE-3: V1 remoteSha must persist to localStorage while dirty stays true");

    await host.sync.flush();
    assert.equal(host.sync.pending, 0);

    // --- NEW-5: Manual checkRemoteUpdates({ force: true }) sends If-None-Match (free 304) ---
    checkHeadHeaders = [];
    // Seed an ETag first via checkRemoteUpdates
    await host.sync.checkRemoteUpdates({ force: false, silent: true });
    await host.sync.checkRemoteUpdates({ force: true, silent: true });
    assert.ok(checkHeadHeaders.at(-1)["If-None-Match"], "NEW-5: manual Check GitHub must still send If-None-Match for free 304");

    // --- BUG-8: Conflict resolution ("Keep both" does NOT auto-push; "Use GitHub" calls reloadFile even if dirty) ---
    host.files.write("b.journal", "local conflict text");
    remoteHead = "h-conflict";
    remoteTree.set("b.journal", { sha: gitBlobSha("remote conflict text"), content: "remote conflict text" });
    await host.sync.syncAll({ autoFlush: false });
    assert.equal(host.sync.conflicts.length, 1);

    // Keep both -> saves b-github.journal locally and does NOT push automatically!
    const headBeforeKeepBoth = remoteHead;
    await host.sync.resolveConflict("b.journal", "both");
    assert.equal(host.files.exists("b-github.journal"), true);
    assert.equal(remoteHead, headBeforeKeepBoth, "BUG-8: Keep both must NOT auto-push duplicate to GitHub");
    assert.equal(remoteTree.has("b-github.journal"), false);

    // Re-trigger conflict on b.journal and test "Use GitHub" while tab is dirty
    remoteHead = "h-conflict-2";
    remoteTree.set("b.journal", { sha: gitBlobSha("remote v3"), content: "remote v3" });
    await host.sync.syncAll({ autoFlush: false });
    assert.equal(host.sync.conflicts.length, 1);
    dirtyFiles.add("b.journal");
    // Auto-confirm the confirm dialog in overlays by stubbing dialog.close via DOM click
    const resolvePromise = host.sync.resolveConflict("b.journal", "remote");
    await new Promise((r) => setTimeout(r, 10));
    const confirmBtn = document.querySelector("dialog .btn--danger-solid");
    assert.ok(confirmBtn, "BUG-8: Use GitHub on dirty tab must prompt confirmation");
    confirmBtn.click();
    await resolvePromise;
    assert.ok(reloadedFiles.includes("b.journal"), "BUG-8: Use GitHub must call editors.reloadFile to update dirty open tab");
    assert.equal(host.files.get("b.journal").content, "remote v3");
    dirtyFiles.clear();

    // --- BUG-4: Switching repository with uncommitted changes guards and cancelling preserves old workspace ---
    host.files.write("b.journal", "unsaved before switch");
    // Both b-github.journal (from Keep both) and b.journal are staged -> 2 pending files
    assert.equal(host.sync.pending, 2);
    const switchPromise = host.auth.connectGitHub({
      token: "github_pat_test",
      user: { login: "alice", name: "Alice" },
      owner: "alice",
      repoName: "other-repo",
      branch: "main",
      folder: "",
    });
    await new Promise((r) => setTimeout(r, 15));
    const cancelSwitchBtn = [...document.querySelectorAll("dialog .dialog__actions button")].find((b) => b.textContent === "Cancel");
    assert.ok(cancelSwitchBtn, "BUG-4: switching repo with uncommitted changes must prompt confirmation modal");
    cancelSwitchBtn.click();
    const switchResult = await switchPromise;
    assert.equal(switchResult, null, "BUG-4: cancelling switch must abort connectGitHub");
    assert.equal(host.auth.repo.fullName, "alice/ledger", "BUG-4: original repo remains connected");
    assert.equal(host.files.get("b.journal").content, "unsaved before switch", "BUG-4: uncommitted edits remain intact");

    // --- BUG-3: auth.expire() with pending changes preserves workspace & expired flag, and reconnect keeps edits ---
    host.auth.expire();
    assert.equal(host.auth.expired, true);
    assert.equal(host.files.get("b.journal").content, "unsaved before switch");
    assert.equal(host.sync.pending, 2);
    // Reconnect same workspace with a fresh token -> clears expired while preserving unsynced edits!
    await host.auth.connectGitHub({
      token: "github_pat_fresh",
      user: { login: "alice", name: "Alice" },
      owner: "alice",
      repoName: "ledger",
      branch: "main",
      folder: "",
    });
    assert.equal(host.auth.expired, false);
    assert.equal(host.files.get("b.journal").content, "unsaved before switch", "BUG-3: reconnecting preserves uncommitted local file");
    assert.equal(host.sync.pending, 2);

    // --- Hardening: flush, then test rename-back unstage, syncAll queue/delete cleanup, dirty-tab pull protection, and clean-workspace expire ---
    await host.sync.flush();
    assert.equal(host.sync.pending, 0);

    // 1) Rename b.journal -> b-tmp.journal -> b.journal unstages cleanly
    host.files.rename("b.journal", "b-tmp.journal");
    assert.equal(host.sync.pending, 1);
    host.files.rename("b-tmp.journal", "b.journal");
    assert.equal(host.sync.pending, 0, "renaming back to original name with unchanged content must unstage");

    // 2) syncAll clears #queue when remote matches local content byte-for-byte
    host.files.write("b.journal", "converged text");
    assert.equal(host.sync.pending, 1);
    remoteHead = "h-converged";
    remoteTree.set("b.journal", { sha: gitBlobSha("converged text"), content: "converged text" });
    await host.sync.syncAll();
    assert.equal(host.sync.pending, 0, "syncAll must remove byte-identical file from #queue");
    assert.equal(host.sync.statusOf("b.journal"), "synced");

    // 3) syncAll clears #ghDeletes when file was already deleted remotely
    host.files.remove("b-github.journal");
    assert.equal(host.sync.pending, 1);
    remoteHead = "h-both-deleted";
    remoteTree.delete("b-github.journal");
    await host.sync.syncAll();
    assert.equal(host.sync.pending, 0, "syncAll must clear #ghDeletes for files already deleted remotely");

    // 4) syncAll protects open dirty editor tab from silent remote overwrite or delete
    dirtyFiles.add("b.journal");
    remoteHead = "h-remote-while-dirty";
    remoteTree.set("b.journal", { sha: gitBlobSha("remote changed while tab dirty"), content: "remote changed while tab dirty" });
    await host.sync.syncAll();
    assert.equal(host.sync.conflicts.length, 1, "syncAll must detect conflict instead of silently clobbering remoteSha when open tab is dirty");
    dirtyFiles.clear();
    await host.sync.resolveConflict("b.journal", "remote");
    assert.equal(host.sync.conflicts.length, 0);
    assert.equal(host.sync.pending, 0);

    // 5) auth.expire() with pending === 0 still keeps workspace & repo config intact (expired: true)
    host.auth.expire();
    assert.equal(host.auth.expired, true, "expire() on clean workspace must keep workspace intact for 1-step reconnect");
    assert.equal(host.auth.repo.fullName, "alice/ledger");
    assert.equal(host.files.exists("b.journal"), true);
  } finally {
    host.sync.reset();
    GitHubSync.logout();
    StorageManager.setUser("guest");
    globalThis.fetch = prevFetch;
    globalThis.localStorage = prevLS;
    globalThis.sessionStorage = prevSS;
  }
});
