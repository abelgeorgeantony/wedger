import test from "node:test";
import assert from "node:assert/strict";

import { GitHubSync, gitBlobSha, encodeBase64Utf8 } from "../assets/js/github-sync.js";
import {
  GitHubSyncScheduler,
  loadPendingState,
  savePendingState,
  clearPendingState,
  isContentChanged,
  buildStagedSummary,
  hasStagedSyntaxError,
  buildSmartCommitMessage,
  computeLineDiff,
} from "../assets/js/shell/github-sync-engine.js";
import { COMMANDS, validateBinding } from "../assets/js/shell/keyboard-shortcuts.js";

function makeMemoryStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    _map: m,
  };
}

function makeFakeClock(start = 1_000_000) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    async advance(ms) {
      const target = now + ms;
      while (true) {
        let earliest = null;
        for (const [id, t] of timers) {
          if (t.at <= target && (!earliest || t.at < earliest.t.at)) earliest = { id, t };
        }
        if (!earliest) break;
        timers.delete(earliest.id);
        now = earliest.t.at;
        await earliest.t.fn();
      }
      now = target;
    },
    pendingTimers: () => timers.size,
  };
}

/* ----------------------------------------------------- durable pending store */
test("durable pending state persists deletes, renames (with baseSha), legacy v1 upgrade, firstDirtyAt, refEtag and cleans up when empty", () => {
  const store = makeMemoryStorage();
  const ws = "github_alice/ledger@main";
  savePendingState(ws, {
    deletes: new Map([["old.journal", "sha-old"]]),
    renames: new Map([["new.journal", { from: "orig.journal", baseSha: "sha-orig" }]]),
    firstDirtyAt: 123456,
    refEtag: '"etag-1"',
  }, store);

  const loaded = loadPendingState(ws, store);
  assert.deepEqual(loaded, {
    deletes: [{ name: "old.journal", baseSha: "sha-old" }],
    renames: { "new.journal": { from: "orig.journal", baseSha: "sha-orig" } },
    firstDirtyAt: 123456,
    refEtag: '"etag-1"',
  });

  // Legacy v1 string format upgrades cleanly
  store.setItem(`wedger_gh_pending_${ws}`, JSON.stringify({
    v: 1,
    deletes: ["legacy.journal"],
    renames: { "b.journal": "a.journal" },
    firstDirtyAt: 999,
    refEtag: '"e0"',
  }));
  assert.deepEqual(loadPendingState(ws, store), {
    deletes: [{ name: "legacy.journal", baseSha: null }],
    renames: { "b.journal": { from: "a.journal", baseSha: null } },
    firstDirtyAt: 999,
    refEtag: '"e0"',
  });

  savePendingState(ws, { deletes: [], renames: {}, firstDirtyAt: null, refEtag: null }, store);
  assert.equal(store._map.size, 0, "empty pending state removes storage key");

  store.setItem(`wedger_gh_pending_${ws}`, "{corrupt");
  assert.deepEqual(loadPendingState(ws, store), { deletes: [], renames: {}, firstDirtyAt: null, refEtag: null });
  clearPendingState(ws, store);
  assert.equal(store._map.size, 0);
});

/* ---------------------------------------------- exact SHA undo & staged list */
test("isContentChanged detects edits and clears when undone back to exact remoteSha", () => {
  const orig = "2026-12-09 Coffee\n    expenses:food  $5\n    assets:cash\n";
  const sha = gitBlobSha(orig);
  assert.equal(isContentChanged(orig, sha), false);
  assert.equal(isContentChanged(orig + "\n", sha), true);
  assert.equal(isContentChanged(orig, null), true);
});

test("buildStagedSummary labels add/edit/rename/delete accurately and skips conflicted files", () => {
  const files = new Map([
    ["new.journal", { name: "new.journal", remoteSha: null }],
    ["edited.journal", { name: "edited.journal", remoteSha: "aaa" }],
    ["renamed.journal", { name: "renamed.journal", remoteSha: "bbb" }],
    ["conflict.journal", { name: "conflict.journal", remoteSha: "ccc" }],
  ]);
  const summary = buildStagedSummary({
    files,
    queue: new Set(["new.journal", "edited.journal", "renamed.journal", "conflict.journal"]),
    renames: new Map([["renamed.journal", "old-name.journal"]]),
    deletes: new Set(["gone.journal"]),
    conflicts: new Map([["conflict.journal", {}]]),
  });
  assert.deepEqual(summary, [
    { kind: "edit", name: "edited.journal" },
    { kind: "delete", name: "gone.journal" },
    { kind: "add", name: "new.journal" },
    { kind: "rename", name: "renamed.journal", from: "old-name.journal" },
  ]);
});

/* ------------------------------------------- syntax soft-guard & commit msgs */
test("hasStagedSyntaxError detects malformed timeclock/timedot files and passes valid ones", () => {
  assert.equal(hasStagedSyntaxError([{ name: "work.timeclock", content: "i 2026-12-09 09:00 a\no 2026-12-09 10:00 a\n" }]), false);
  assert.equal(hasStagedSyntaxError([{ name: "work.timeclock", content: "o 2026-12-09 08:00 a\n" }]), true);
  assert.equal(hasStagedSyntaxError([{ name: "work.timedot", content: "2026-12-09\nwork:a  ....\n" }]), false);
  assert.equal(hasStagedSyntaxError([{ name: "work.timedot", content: "work:a  ....\n" }]), true);
});

test("buildSmartCommitMessage uses Add/Update/Rename/Delete accurately", () => {
  assert.match(buildSmartCommitMessage({ added: [{ name: "a.journal", content: "2026-12-09 Test\n" }] }), /^Add a\.journal \(1 entry\)$/);
  assert.match(buildSmartCommitMessage({ updated: [{ name: "w.timeclock", content: "i 2026-12-09 09:00 a\no 2026-12-09 10:00 a\n" }] }), /^Update w\.timeclock \(1 session\)$/);
  assert.equal(buildSmartCommitMessage({ renamed: [{ from: "old.journal", to: "new.journal" }] }), "Rename old.journal to new.journal");
  assert.equal(buildSmartCommitMessage({ deleted: ["gone.journal"] }), "Delete gone.journal");
  const multi = buildSmartCommitMessage({
    added: [{ name: "a.journal" }],
    updated: [{ name: "b.journal" }],
    deleted: ["c.journal"],
  });
  assert.match(multi, /Sync 3 files via Wedger \(1 added, 1 updated, 1 deleted\)/);
  assert.match(multi, /- Add a\.journal/);
  assert.match(multi, /- Update b\.journal/);
  assert.match(multi, /- Delete c\.journal/);
});

/* ------------------------------------------- intelligent checkpoint scheduler */
test("Smart scheduler respects 15-min deadline + 90s typing idle gate without starving continuous editors", async () => {
  const clock = makeFakeClock(0);
  const commits = [];
  const sched = new GitHubSyncScheduler({
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    isOnline: () => true, isVisible: () => true, isBusy: () => false, hasSyntaxError: () => false,
    onCommit: async (meta) => { commits.push({ at: clock.now(), ...meta }); },
    idleQuietMs: 90_000,
  });
  sched.configure({ enabled: true, mode: "smart", intervalMin: 15 });

  // Edit at t=0 -> deadline is 15m (900_000ms)
  sched.syncCounts({ pendingCount: 1 });
  assert.equal(sched.state.waitingReason, "deadline");

  // Keep editing at t=5m, t=10m, t=14m30s (deadline MUST NOT reset to 29m30s!)
  await clock.advance(5 * 60_000);
  sched.noteActivity();
  await clock.advance(5 * 60_000);
  sched.noteActivity();
  await clock.advance(4.5 * 60_000); // t = 14m30s
  sched.noteActivity();
  assert.equal(commits.length, 0);

  // At t=15m00s, only 30s since last keystroke -> must wait until 90s quiet (t=16m00s)!
  await clock.advance(30_000); // t = 15m00s
  assert.equal(commits.length, 0, "must not commit while user typed 30s ago");
  assert.equal(sched.state.waitingReason, "idle");

  // Advance remaining 60s of quiet -> commits cleanly at t=16m00s!
  await clock.advance(60_000);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].at, 16 * 60_000);
  assert.equal(commits[0].trigger, "smart-checkpoint");
});

test("Smart scheduler delays once for syntax error grace window, then commits when fixed or grace expires", async () => {
  const clock = makeFakeClock(0);
  let syntaxBroken = true;
  const commits = [];
  const sched = new GitHubSyncScheduler({
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    isOnline: () => true, isVisible: () => true, isBusy: () => false,
    hasSyntaxError: () => syntaxBroken,
    onCommit: async () => { commits.push(clock.now()); },
    idleQuietMs: 90_000, syntaxGraceMs: 5 * 60_000,
  });
  sched.configure({ enabled: true, mode: "smart", intervalMin: 5 });
  sched.syncCounts({ pendingCount: 1 });

  await clock.advance(5 * 60_000);
  assert.equal(commits.length, 0, "should defer commit due to syntax soft-guard");
  assert.equal(sched.state.waitingReason, "syntax-grace");

  await clock.advance(5 * 60_000);
  assert.equal(commits.length, 1, "commits after 5-minute syntax grace expires");
});

test("Smart scheduler never spams commits on quick Alt-Tab; only flushes on hide if overdue", async () => {
  const clock = makeFakeClock(0);
  const commits = [];
  let busy = false;
  const sched = new GitHubSyncScheduler({
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    isOnline: () => true, isVisible: () => true, isBusy: () => busy,
    onCommit: async (meta) => { commits.push(meta); },
    idleQuietMs: 90_000,
  });
  sched.configure({ enabled: true, mode: "smart", intervalMin: 15 });
  sched.syncCounts({ pendingCount: 1 });

  // Quick Alt-Tab at 30 seconds -> must NOT commit!
  await clock.advance(30_000);
  sched.onVisibilityChange("hidden");
  assert.equal(commits.length, 0, "quick Alt-Tab must never spam a commit");

  // Return to tab, type at 14m30s so at 15m10s deadline is overdue while 90s idle gate holds it
  sched.onVisibilityChange("visible");
  await clock.advance(14 * 60_000); // t = 14m30s
  sched.noteActivity();
  await clock.advance(40_000); // t = 15m10s (overdue, waiting on 90s idle gate)
  assert.equal(commits.length, 0);

  // Now hiding tab while overdue flushes opportunistically!
  sched.onVisibilityChange("hidden");
  assert.equal(commits.length, 1);
  assert.equal(commits[0].trigger, "hidden-overdue");
});

test("Manual mode never auto-commits on timer or tab hide, and ETag focus pull respects 2-min cooldown", async () => {
  const clock = makeFakeClock(0);
  let commits = 0;
  let pullChecks = 0;
  const sched = new GitHubSyncScheduler({
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    isOnline: () => true, isVisible: () => true,
    onCommit: async () => { commits++; },
    onPullCheck: async () => { pullChecks++; },
    pullCooldownMs: 120_000, pullIntervalMs: 600_000,
  });
  sched.configure({ enabled: true, mode: "manual", intervalMin: 5 });
  sched.syncCounts({ pendingCount: 2 });
  assert.equal(sched.state.waitingReason, "manual");

  await clock.advance(30 * 60_000);
  sched.onVisibilityChange("hidden");
  assert.equal(commits, 0, "manual mode must never auto-commit");

  // Focus check respects cooldown
  sched.notePullChecked();
  const before = pullChecks;
  await clock.advance(60_000); // only 1 min elapsed < 2 min cooldown
  sched.onVisibilityChange("visible");
  assert.equal(pullChecks, before);

  await clock.advance(65_000); // now > 2 min elapsed
  sched.onVisibilityChange("visible");
  assert.equal(pullChecks, before + 1);
});

test("Offline pauses checkpoint, onOnline resumes, and fatal errors pause auto-retry", async () => {
  const clock = makeFakeClock(0);
  let online = false;
  let commits = 0;
  let pulls = 0;
  const sched = new GitHubSyncScheduler({
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    isOnline: () => online, isVisible: () => true,
    onCommit: async () => { commits++; },
    onPullCheck: async () => { pulls++; },
    idleQuietMs: 90_000,
  });
  sched.configure({ enabled: true, mode: "smart", intervalMin: 5 });
  sched.syncCounts({ pendingCount: 1 });
  assert.equal(sched.state.waitingReason, "offline");

  await clock.advance(10 * 60_000);
  assert.equal(commits, 0, "must not attempt push while offline");

  // Come back online -> triggers pull check and commits immediately since deadline & idle passed
  online = true;
  sched.onOnline();
  assert.equal(pulls, 1);
  await clock.advance(0);
  assert.equal(commits, 1);

  // Fatal permission error stops automatic retries
  sched.recordPushResult({ ok: false, fatal: true, reason: "403 Forbidden" });
  assert.equal(sched.state.waitingReason, "fatal-error");
  await clock.advance(30 * 60_000);
  assert.equal(commits, 1, "fatal error must not retry automatically");
});

/* ----------------------------------- GitHubSync ETag 304 & durable reconcile */
test("GitHubSync.checkRemoteHead sends If-None-Match and treats 304 as unchanged at zero cost", async () => {
  const prevFetch = globalThis.fetch;
  const seenHeaders = [];
  GitHubSync.token = "github_pat_test";
  GitHubSync.repo = { owner: "alice", name: "ledger", fullName: "alice/ledger", branch: "main", folder: "" };
  GitHubSync.headSha = "head111";

  globalThis.fetch = async (_url, opts) => {
    seenHeaders.push(opts.headers);
    return {
      ok: false, status: 304,
      headers: new Headers({ etag: '"etag-abc"' }),
      text: async () => "",
    };
  };
  try {
    const res = await GitHubSync.checkRemoteHead({ etag: '"etag-abc"' });
    assert.equal(res.unchanged, true);
    assert.equal(res.headSha, "head111");
    assert.equal(res.etag, '"etag-abc"');
    assert.equal(seenHeaders[0]["If-None-Match"], '"etag-abc"');
  } finally {
    globalThis.fetch = prevFetch;
    GitHubSync.logout();
  }
});

test("GitHubSync.syncAll respects pending deletes and renames instead of resurrecting/deleting them", async () => {
  const prevFetch = globalThis.fetch;
  const contentA = "2026-12-09 A\n";
  const shaA = gitBlobSha(contentA);
  const contentDel = "2026-12-09 Del\n";
  const shaDel = gitBlobSha(contentDel);

  // Local workspace has renamed a.journal -> b.journal and deleted gone.journal
  const vfs = new Map([
    ["b.journal", { content: contentA, modifiedTime: "2026-12-09T00:00:00Z", remoteSha: shaA, dirty: true }],
  ]);
  const store = {
    currentUserEmail: "github_alice/ledger@main",
    getLocalFileMetadata: (n) => vfs.get(n) ?? null,
    saveLocalFile: (n, c, t, m) => vfs.set(n, { content: c, modifiedTime: t, ...m }),
    deleteLocalFile: (n) => vfs.delete(n),
    listLocalFiles: () => [...vfs.keys()],
  };

  GitHubSync.token = "github_pat_test";
  GitHubSync.user = { login: "alice" };
  GitHubSync.repo = { owner: "alice", name: "ledger", fullName: "alice/ledger", branch: "main", folder: "" };
  GitHubSync.headSha = "oldhead";

  globalThis.fetch = async (url) => {
    if (url.endsWith("/git/ref/heads/main")) {
      return { ok: true, status: 200, headers: new Headers({ etag: '"e2"' }), text: async () => JSON.stringify({ object: { sha: "newhead" } }) };
    }
    if (url.endsWith("/git/commits/newhead")) {
      return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ tree: { sha: "tree2" } }) };
    }
    if (url.endsWith("/git/trees/tree2")) {
      return {
        ok: true, status: 200, headers: new Headers(),
        text: async () => JSON.stringify({
          tree: [
            { path: "a.journal", type: "blob", sha: shaA },
            { path: "gone.journal", type: "blob", sha: shaDel },
          ],
        }),
      };
    }
    if (url.includes("/git/blobs/")) {
      return { ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify({ encoding: "base64", content: encodeBase64Utf8("unexpected") }) };
    }
    throw new Error(`Unexpected fetch: ${url}`);
  };

  try {
    const out = await GitHubSync.syncAll(store, {
      pendingDeletes: new Set(["gone.journal"]),
      pendingRenames: new Map([["b.journal", "a.journal"]]),
    });
    assert.equal(out.headSha, "newhead");
    assert.equal(out.etag, '"e2"');
    assert.equal(vfs.has("b.journal"), true, "renamed target b.journal must NOT be deleted locally");
    assert.equal(vfs.has("a.journal"), false, "rename origin a.journal must NOT be resurrected");
    assert.equal(vfs.has("gone.journal"), false, "staged deleted file gone.journal must NOT be resurrected");
  } finally {
    globalThis.fetch = prevFetch;
    GitHubSync.logout();
  }
});

test("githubCommit keyboard shortcut is registered and valid (non-reserved)", () => {
  const cmd = COMMANDS.find((c) => c.id === "githubCommit");
  assert.ok(cmd, "githubCommit command exists");
  assert.equal(validateBinding(cmd.default), null, "default binding must not be reserved");
  assert.equal(cmd.inEditable, true);
});

test("NEW-3: unsaved editor tabs pause auto-commit cleanly without 30s polling and resume reactively when saved", async () => {
  const clock = makeFakeClock(0);
  let unsaved = true;
  let commits = 0;
  let stateEmissions = 0;
  const sched = new GitHubSyncScheduler({
    now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer,
    isOnline: () => true, isVisible: () => true,
    hasUnsavedTabs: () => unsaved,
    hasOpenModal: () => false,
    onCommit: async () => { commits++; },
    onStateChange: () => { stateEmissions++; },
    idleQuietMs: 90_000,
    pullIntervalMs: 60 * 60_000, // keep pull timer out of the way
  });
  sched.configure({ enabled: true, mode: "smart", intervalMin: 5 });
  sched.syncCounts({ pendingCount: 1 });

  await clock.advance(5 * 60_000);
  assert.equal(commits, 0);
  assert.equal(sched.state.waitingReason, "unsaved-tabs");
  const emissionsAtPause = stateEmissions;

  // Advancing 10 more minutes must NOT poll every 30s or emit state changes!
  await clock.advance(10 * 60_000);
  assert.equal(stateEmissions, emissionsAtPause, "must not poll every 30s while waiting for unsaved tabs");
  assert.equal(commits, 0);

  // User hits Ctrl+S -> reactive resume commits immediately since deadline & idle elapsed!
  unsaved = false;
  sched.noteEditorStateChanged();
  await clock.advance(0);
  assert.equal(commits, 1);
});

test("NEW-4: hasStagedSyntaxError invokes externalHasError for .journal files", () => {
  assert.equal(
    hasStagedSyntaxError([{ name: "main.journal", content: "2026-12-09 Broken\n" }], (n) => n === "main.journal"),
    true
  );
  assert.equal(
    hasStagedSyntaxError([{ name: "main.journal", content: "2026-12-09 Good\n" }], () => false),
    false
  );
});

test("UX-1: computeLineDiff computes exact additions, deletions, and context-collapsed hunks", () => {
  const remote = ["line1", "line2", "line3", "line4", "line5", "line6", "line7", "line8", "line9", "line10"].join("\n");
  const local = ["line1", "line2-edited", "line3", "line4", "line5", "line6", "line7", "line8", "line9", "line10", "line11-added"].join("\n");
  const diff = computeLineDiff(local, remote, { contextLines: 1 });
  assert.equal(diff.localLines, 11);
  assert.equal(diff.remoteLines, 10);
  assert.equal(diff.added, 2);
  assert.equal(diff.removed, 1);
  assert.equal(diff.hunks.length, 2, "two distant edits collapse into two hunks");
  assert.equal(diff.truncated, false);
});
