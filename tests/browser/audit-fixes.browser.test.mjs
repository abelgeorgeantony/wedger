/* Browser E2E regression tests for the comprehensive engineering audit fixes. */
import test, { describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { serve, launch } from "./helpers.mjs";

let server, url, browser;
before(async () => { ({ server, url } = await serve()); browser = await launch(); });
after(async () => { await browser?.close(); server?.close(); });

async function openSeeded(files, extraInit = null) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 840 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.route(/cdn\.jsdelivr\.net/, (r) => r.abort());
  await page.addInitScript(({ entries, extra }) => {
    if (localStorage.getItem("__seeded")) return;
    for (const [n, c] of Object.entries(entries)) {
      localStorage.setItem(`hledger_vfs_v2_guest:${n}`, JSON.stringify({ content: c, modifiedTime: new Date().toISOString() }));
    }
    if (extra) {
      for (const [k, v] of Object.entries(extra)) localStorage.setItem(k, v);
    }
    localStorage.setItem("__seeded", "1");
  }, { entries: files, extra: extraInit });
  await page.goto(`${url}/index.html`);
  await page.waitForSelector("#files-list", { state: "attached" });
  return { context, page, errors };
}

describe("Audit fixes (Browser E2E)", () => {
  test("#08 & #17: equal-depth folder move rewrites outgoing includes and folder picker prompt shows placeholder", async () => {
    const { context, page, errors } = await openSeeded({
      "a/shared.journal": "2026-01-01 Shared\n  assets:bank  $10\n  equity:open\n",
      "a/sub/ledger.journal": "include ../shared.journal\n\n2026-01-02 Coffee\n  expenses:food  $5\n  assets:bank\n",
      "b/keep.journal": "2026-01-03 Keep\n  assets:cash  $1\n  equity:open\n",
    });
    try {
      // Open Move to… dialog for folder a/sub and check #17 placeholder on "+ New folder"
      const subHead = page.locator('.sidebar__folder[data-folder="a/sub"] > .sidebar__folder-head');
      await subHead.waitFor({ state: "visible" });
      await subHead.hover();
      await subHead.locator('button[aria-label="Actions for folder a/sub"]').click({ force: true });
      await page.getByRole("menuitem", { name: "Move to…" }).click();
      await page.waitForSelector(".folder-picker__list");

      // Click "+ New folder" to verify placeholder="e.g. 2026"
      await page.getByRole("button", { name: "+ New folder" }).click();
      const promptInput = page.locator("dialog[open] input.input").last();
      await promptInput.waitFor({ state: "visible" });
      assert.equal(await promptInput.getAttribute("placeholder"), "e.g. 2026");
      await page.locator("dialog[open]").last().getByRole("button", { name: "Cancel" }).click();

      // Move a/sub -> b/sub (same depth = 2!)
      await page.locator('.folder-picker__item[title="b/"]').click();
      await page.getByRole("button", { name: "Move here" }).click();

      // Prompt to update outgoing include MUST appear
      const updateBtn = page.getByRole("button", { name: "Update includes" });
      await updateBtn.waitFor({ state: "visible" });
      await updateBtn.click();

      await page.waitForSelector('#files-list button.sidebar__row[data-uri="file:b/sub/ledger.journal"]');
      const updated = await page.evaluate(() => {
        const raw = localStorage.getItem("hledger_vfs_v2_guest:b/sub/ledger.journal");
        return JSON.parse(raw).content;
      });
      assert.match(updated, /^include \.\.\/\.\.\/a\/shared\.journal/m, "equal-depth move rewrote ../shared.journal -> ../../a/shared.journal");
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  test("#14: CodeMirror skips include widgets and highlighting inside comment ... end comment blocks", async () => {
    const { context, page, errors } = await openSeeded({
      "main.journal": [
        "comment",
        "include commented-out.journal",
        "2026-01-01 Commented",
        "end comment",
        "include live-missing.journal",
      ].join("\n"),
    }, { wedger_default_view: "raw" });
    try {
      await page.locator('#files-list button.sidebar__row[data-uri="file:main.journal"]').click();
      await page.waitForSelector(".cm-content");
      // Only live-missing.journal should receive an IncludeActionWidget button (1 total, not 2)
      await page.waitForSelector(".cm-wt-include-btn");
      const btns = await page.locator(".cm-wt-include-btn").all();
      assert.equal(btns.length, 1, "only the active include outside comment..end comment gets a widget button");
      const line2Classes = await page.locator(".cm-line").nth(1).evaluate((el) => [...el.querySelectorAll("span")].map((s) => s.className));
      assert.ok(line2Classes.some((c) => c.includes("cm-wt-comment")), "commented-out include line is highlighted as comment");
      assert.ok(!line2Classes.some((c) => c.includes("cm-wt-include")), "commented-out include line is not highlighted as include-path");
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  test("#10 & #11: timeclock structured clock-in persists immediately with autoSave off and supports revealLine", async () => {
    const { context, page, errors } = await openSeeded({
      "work.timeclock": "i 2026-11-23 09:00:00 work:code  morning\no 2026-11-23 11:00:00\n",
    }, { wedger_auto_save: "0" });
    try {
      await page.locator('#files-list button.sidebar__row[data-uri="file:work.timeclock"]').click();
      await page.waitForSelector(".tv-row");

      // Click Clock in via the live Sessions menu with autoSave OFF
      await page.locator('.view-menu:not([hidden]) [data-menu="sessions"] > .menubar__btn').click();
      await page.locator('.view-menu:not([hidden]) button[data-act="clock-in"]').click();
      await page.waitForSelector('dialog[open] input[name="account"]');
      await page.locator('dialog[open] input[name="account"]').fill("work:review");
      await page.locator('dialog[open] button[type="submit"]').click();
      await page.waitForFunction(() => !document.querySelector("dialog[open]"));

      // Must be persisted immediately to localStorage and tab must NOT stay dirty
      const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("hledger_vfs_v2_guest:work.timeclock")).content);
      assert.match(saved, /work:review/, "clock-in saved immediately despite autoSave off");
      const hasDirtyDot = await page.locator('#file-tabs .tab[aria-selected="true"] .tab__dirty').count();
      assert.equal(hasDirtyDot, 0, "tab is clean after structured clock-in");

      // Verify revealLine works for both Raw and Rendered via live host
      const res = await page.evaluate(async () => {
        const { host } = await import("/assets/js/shell/host.js");
        const rRaw = await host.revealLine("work.timeclock", 1, 2, { raw: true });
        const rawVisible = !document.querySelector(".view:not([hidden]) [data-pane=raw]").hidden;
        const rRen = await host.revealLine("work.timeclock", 1, 2, { raw: false });
        const renVisible = !document.querySelector(".view:not([hidden]) [data-pane=rendered]").hidden;
        return { rRaw, rawVisible, rRen, renVisible };
      });
      assert.equal(res.rRaw.ok, true);
      assert.equal(res.rawVisible, true);
      assert.equal(res.rRen.ok, true);
      assert.equal(res.renVisible, true);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  test("#01 & #03: guest import collision succeeds and GitHub sync retains remote deletes across delete/recreate/rename sequences", async () => {
    const { context, page, errors } = await openSeeded({
      "main.journal": "2026-01-01 Guest Main\n  a  $1\n  b\n",
      "extra.journal": "2026-01-02 Guest Extra\n  a  $2\n  b\n",
    });
    try {
      // Mock GitHub API endpoints so we can connect a workspace in-browser and exercise real host.auth & host.sync
      const out = await page.evaluate(async () => {
        const { host } = await import("/assets/js/shell/host.js");
        const { GitHubSync, gitBlobSha } = await import("/assets/js/github-sync.js");
        const { StorageManager } = await import("/assets/js/storage.js");

        // Configure a connected GitHub session directly with synced files a.journal, b.journal, main.journal
        const aText = "2026-01-01 A\n  a  $1\n  b\n";
        const bText = "2026-01-01 B\n  a  $2\n  b\n";
        const mText = "2026-01-01 Remote Main\n  a  $3\n  b\n";
        const shaA = gitBlobSha(aText);
        const shaB = gitBlobSha(bText);
        const shaM = gitBlobSha(mText);

        GitHubSync.token = "ghp_test";
        GitHubSync.user = { login: "alice", name: "Alice", email: "alice@example.com" };
        GitHubSync.repo = { owner: "alice", name: "ledger", fullName: "alice/ledger", branch: "main", defaultBranch: "main", folder: "" };
        GitHubSync.headSha = "head1";
        GitHubSync.saveSession();

        const ws = GitHubSync.workspaceId();
        StorageManager.setUser(ws);
        StorageManager.saveLocalFile("a.journal", aText, null, { remoteId: "a.journal", remoteSha: shaA, dirty: false });
        StorageManager.saveLocalFile("b.journal", bText, null, { remoteId: "b.journal", remoteSha: shaB, dirty: false });
        StorageManager.saveLocalFile("main.journal", mText, null, { remoteId: "main.journal", remoteSha: shaM, dirty: false });

        // Adopt GitHub session via auth.init()
        host.auth.init();

        // #01: Import guest files where main.journal collides with existing main.journal
        const imported = host.auth.importGuestFiles(["main.journal", "extra.journal"]);

        // #03 Scenario A: delete b -> create b (different content) -> delete b
        host.files.remove("b.journal");
        host.files.create("b.journal", "2026-01-09 New B\n  a  $9\n  b\n");
        host.files.remove("b.journal");
        const summaryAfterA = host.sync.stagedSummary();

        // #03 Scenario A2: recreate b with exact original content -> unstaged, then delete again -> back to delete!
        host.files.create("b.journal", bText);
        const hasBInSummaryAfterIdentical = host.sync.stagedSummary().some((s) => s.name === "b.journal");
        host.files.remove("b.journal");

        // #03 Scenario B1: delete b (already deleted) -> rename a to b -> rename b to c
        host.files.rename("a.journal", "b.journal");
        host.files.rename("b.journal", "c.journal");
        const summaryAfterB1 = host.sync.stagedSummary();

        // #03 Scenario B2: rename c back to b -> rename b back to a -> b MUST remain deleted, a MUST be clean!
        host.files.rename("c.journal", "b.journal");
        host.files.rename("b.journal", "a.journal");
        const summaryAfterB2 = host.sync.stagedSummary();

        return { imported, summaryAfterA, hasBInSummaryAfterIdentical, summaryAfterB1, summaryAfterB2 };
      });

      // #01 assertions
      assert.deepEqual(out.imported, ["main-guest.journal", "extra.journal"]);

      // #03 assertions
      assert.ok(out.summaryAfterA.some((s) => s.kind === "delete" && s.name === "b.journal"), "Scenario A: b.journal stays staged for delete after delete->recreate->delete");
      assert.equal(out.hasBInSummaryAfterIdentical, false, "Scenario A2: recreating deleted file with identical bytes unstaged cleanly");
      assert.ok(out.summaryAfterB1.some((s) => s.kind === "delete" && s.name === "b.journal"), "Scenario B1: b.journal stays staged for delete after delete b -> rename a->b -> rename b->c");
      assert.ok(out.summaryAfterB1.some((s) => s.kind === "rename" && s.name === "c.journal" && s.from === "a.journal"), "Scenario B1: a->c rename tracked");
      assert.ok(out.summaryAfterB2.some((s) => s.kind === "delete" && s.name === "b.journal"), "Scenario B2: b.journal stays staged for delete after undo rename a->b->a");
      assert.ok(!out.summaryAfterB2.some((s) => s.name === "a.journal"), "Scenario B2: a.journal is clean after rename back to origin");
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });
});
