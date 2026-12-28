/* Browser E2E tests for startup loading overlay (implement_this.md) and Audit #3 fixes. */
import test, { describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { serve, launch } from "./helpers.mjs";

let server, url, browser;
before(async () => { ({ server, url } = await serve()); browser = await launch(); });
after(async () => { await browser?.close(); server?.close(); });

function makeStubHledger({ initDelayMs = 0, emitProgress = false, hangInit = false, failInit = false } = {}) {
  return `
function parse(text, fsFiles) {
  const lines = String(text).replace(/\\r\\n?/g, "\\n").split("\\n");
  const out = [];
  let buf = [];
  const flush = () => {
    const clean = buf.filter((l) => l.trim() !== "");
    buf = [];
    if (!clean.length) return;
    const m = /^(\\d{4}-\\d{2}-\\d{2})(?:\\s+(?:[*!]\\s*)?(?:\\([^)]*\\)\\s*)?(.*))?$/.exec(clean[0]);
    if (!m) return;
    const postings = clean.slice(1).filter((l) => /^\\s+\\S/.test(l) && !/^\\s*;/.test(l)).map((l) => {
      const mm = /^\\s+(\\S(?:.*?\\S)?)(?:\\s{2,}(.+))?$/.exec(l);
      return { account: mm[1], amount: mm[2] ?? null };
    });
    out.push({ id: out.length, date: m[1], description: (m[2] ?? "").trim(), postings, rawText: clean.join("\\n"), editable: true });
  };
  for (const line of lines) {
    const inc = /^!?include[ \\t]+(.+)$/.exec(line);
    if (inc) {
      flush();
      const target = inc[1].trim();
      const body = fsFiles.get(target);
      if (target.endsWith(".csv") && body != null) {
        const rules = fsFiles.get(target + ".rules") ?? "";
        const acct = /account1\\s+(\\S+)/.exec(rules)?.[1] ?? "assets:bank";
        for (const row of body.split(/\\r?\\n/).slice(1)) {
          if (!row.trim()) continue;
          const [date, desc, amt] = row.split(",");
          out.push({
            id: out.length, date: date.trim(), description: (desc ?? "").trim(), source: target, editable: false,
            postings: [{ account: acct, amount: (amt ?? "").trim() }, { account: "expenses:misc", amount: "" }],
            rawText: date + " " + desc,
          });
        }
      }
      continue;
    }
    if (!line.trim()) flush();
    else buf.push(line);
  }
  flush();
  return out;
}
window.__stubLoadedJournals = [];
export class HledgerSession {
  static async init({ onProgress } = {}) {
    if (${emitProgress}) {
      onProgress?.({ loaded: 1048576, total: 4194304, url: "http://localhost:5001/hledger.wasm" });
      await new Promise((r) => setTimeout(r, 80));
      onProgress?.({ loaded: 4194304, total: 4194304, url: "http://localhost:5001/hledger.wasm" });
    }
    if (${hangInit}) {
      await new Promise(() => {});
    }
    if (${initDelayMs} > 0) {
      await new Promise((r) => setTimeout(r, ${initDelayMs}));
    }
    if (${failInit}) {
      throw new Error("Simulated WASM load failure");
    }
    return new HledgerSession();
  }
  constructor() {
    this.files = new Map();
    this.fs = {
      setFile: (n, c) => { this.files.set(n, c); },
      deleteFile: (n) => { this.files.delete(n); },
    };
    this.text = "";
  }
  async engineInfo() {
    return {
      bridgeVersion: 4, hledgerLib: "stub",
      features: ["statements-cli-semantics", "parse-file", "timeclock-reader", "timedot-reader", "batch-delete", "mutation-source-guard", "rich-transaction-json", "report-options", "vfs-paths"],
    };
  }
  async loadJournal(text, opts) {
    this.text = text;
    window.__stubLoadedJournals.push(typeof opts === "object" ? (opts.filePath ?? "") : "");
    return { ok: true };
  }
  async loadFile(text) { this.text = text; return { ok: true }; }
  async getJournalJSON() { return { ok: true, data: parse(this.text, this.files) }; }
  async accounts() { return { ok: true, data: ["assets:bank", "expenses:food"] }; }
}`;
}

async function openWithStub({ files = {}, localStorageExtra = {}, stubOpts = {}, reducedMotion = false } = {}) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 840 },
    reducedMotion: reducedMotion ? "reduce" : "no-preference",
  });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  if (stubOpts.abortWasm) {
    await context.route(/^http:\/\/(?:localhost|127\.0\.0\.1):5001\//, (r) => r.abort());
    await context.route(/cdn\.jsdelivr\.net/, (r) => r.abort());
  } else {
    const body = makeStubHledger(stubOpts);
    await context.route(/^http:\/\/(?:localhost|127\.0\.0\.1):5001\//, (r) => {
      if (r.request().method() === "HEAD") {
        return r.fulfill({ status: 200, headers: { "access-control-allow-origin": "*" }, body: "" });
      }
      return r.fulfill({ status: 200, contentType: "text/javascript", headers: { "access-control-allow-origin": "*" }, body });
    });
    await context.route(/cdn\.jsdelivr\.net/, (r) => r.abort());
  }

  await context.addInitScript(({ files, extra }) => {
    if (sessionStorage.getItem("__boot_seeded")) return;
    sessionStorage.setItem("__boot_seeded", "1");
    localStorage.clear();
    for (const [name, content] of Object.entries(files)) {
      localStorage.setItem(`hledger_vfs_v2_guest:${name}`, JSON.stringify({ content, modifiedTime: new Date().toISOString() }));
    }
    for (const [k, v] of Object.entries(extra)) localStorage.setItem(k, v);
  }, { files, extra: localStorageExtra });

  return { context, page, errors };
}

describe("Startup overlay (implement_this.md) & Audit #3 Browser E2E", () => {
  test("active .journal (Rendered) streams progress into #loading-overlay and fades directly into rendered txns", async () => {
    const { context, page, errors } = await openWithStub({
      files: { "main.journal": "2026-03-01 Coffee\n    expenses:food  $5.00\n    assets:bank\n" },
      localStorageExtra: {
        wedger_open_tabs: JSON.stringify({ open: ["file:main.journal"], active: "file:main.journal" }),
      },
      stubOpts: { initDelayMs: 120, emitProgress: true },
    });
    try {
      await page.goto(`${url}/index.html`);
      // Progress text appears while overlay is visible
      await page.waitForFunction(() => /Downloading hledger\.wasm/.test(document.getElementById("loading-details")?.textContent || ""), null, { timeout: 5000 });
      assert.equal(await page.evaluate(() => document.getElementById("loading-overlay").hidden), false);
      // Overlay dismisses only once transactions are already rendered (no second spinner flash)
      await page.waitForFunction(() => document.getElementById("loading-overlay")?.hidden === true, null, { timeout: 10000 });
      const state = await page.evaluate(() => ({
        isError: document.getElementById("loading-overlay").classList.contains("is-error"),
        txnCount: document.querySelectorAll(".view:not([hidden]) .txn").length,
        spinnerVisible: !!document.querySelector(".view:not([hidden]) [data-slot='state']:not([hidden]) .spinner"),
      }));
      assert.equal(state.isError, false);
      assert.equal(state.txnCount, 1);
      assert.equal(state.spinnerVisible, false);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  test("non-WASM active tabs (.journal Raw, .timeclock, wedger:welcome) dismiss overlay immediately even if WASM hangs", async () => {
    for (const [label, extra] of [
      ["welcome", {}],
      ["timeclock", { wedger_open_tabs: JSON.stringify({ open: ["file:work.timeclock"], active: "file:work.timeclock" }) }],
      ["journal-raw", { wedger_default_view: "raw", wedger_open_tabs: JSON.stringify({ open: ["file:main.journal"], active: "file:main.journal" }) }],
    ]) {
      const { context, page, errors } = await openWithStub({
        files: {
          "main.journal": "2026-03-01 Coffee\n    expenses:food  $5\n    assets:bank\n",
          "work.timeclock": "i 2026-03-01 09:00:00 work\no 2026-03-01 10:00:00\n",
        },
        localStorageExtra: extra,
        stubOpts: { hangInit: true },
        reducedMotion: true,
      });
      try {
        const t0 = Date.now();
        await page.goto(`${url}/index.html`);
        await page.waitForFunction(() => document.getElementById("loading-overlay")?.hidden === true, null, { timeout: 3000 });
        assert.ok(Date.now() - t0 < 3000, `${label}: overlay dismissed promptly without waiting for hung WASM`);
        assert.deepEqual(errors, []);
      } finally {
        await context.close();
      }
    }
  });

  test("3 restored .journal tabs with last tab active parse active tab first and keep tabs 1-2 lazy in saved order", async () => {
    const { context, page, errors } = await openWithStub({
      files: {
        "a.journal": "2026-03-01 A\n    expenses:a  $1\n    assets:bank\n",
        "b.journal": "2026-03-02 B\n    expenses:b  $2\n    assets:bank\n",
        "c.journal": "2026-03-03 C\n    expenses:c  $3\n    assets:bank\n",
      },
      localStorageExtra: {
        wedger_open_tabs: JSON.stringify({
          open: ["file:a.journal", "file:b.journal", "file:c.journal"],
          active: "file:c.journal",
        }),
      },
      stubOpts: { initDelayMs: 50 },
      reducedMotion: true,
    });
    try {
      await page.goto(`${url}/index.html`);
      await page.waitForFunction(() => document.getElementById("loading-overlay")?.hidden === true, null, { timeout: 10000 });
      const info = await page.evaluate(() => ({
        tabs: [...document.querySelectorAll("#file-tabs .tab .tab__title")].map((e) => e.textContent),
        activeTitle: document.querySelector('#file-tabs .tab[aria-selected="true"] .tab__title')?.textContent,
        loaded: window.__stubLoadedJournals,
      }));
      assert.deepEqual(info.tabs, ["a.journal", "b.journal", "c.journal"], "saved tab strip order preserved");
      assert.equal(info.activeTitle, "c.journal", "last tab is active");
      assert.deepEqual(info.loaded, ["c.journal"], "only the active tab was parsed on boot; background tabs stayed lazy");

      // Switching to tab 1 parses it on demand
      await page.locator("#file-tabs .tab").first().click();
      await page.waitForFunction(() => window.__stubLoadedJournals.includes("a.journal"));
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  test("blocked/failing WASM dismisses overlay cleanly (no .is-error) into journal's inline Retry banner", async () => {
    const { context, page, errors } = await openWithStub({
      files: { "main.journal": "2026-03-01 Coffee\n    expenses:food  $5\n    assets:bank\n" },
      localStorageExtra: {
        wedger_open_tabs: JSON.stringify({ open: ["file:main.journal"], active: "file:main.journal" }),
      },
      stubOpts: { failInit: true },
      reducedMotion: true,
    });
    try {
      await page.goto(`${url}/index.html`);
      await page.waitForFunction(() => document.getElementById("loading-overlay")?.hidden === true, null, { timeout: 10000 });
      const state = await page.evaluate(() => ({
        overlayError: document.getElementById("loading-overlay").classList.contains("is-error"),
        bannerText: document.querySelector(".view:not([hidden]) [data-slot='state']")?.textContent || "",
      }));
      assert.equal(state.overlayError, false, "WASM failure must not activate #loading-overlay.is-error");
      assert.match(state.bannerText, /accounting engine isn't available/i);
      assert.match(state.bannerText, /Retry/);
      assert.match(state.bannerText, /Edit raw text/);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  test("hung WASM dismisses #loading-overlay after soft 8s timeout without entering .is-error", async () => {
    const { context, page, errors } = await openWithStub({
      files: { "main.journal": "2026-03-01 Coffee\n    expenses:food  $5\n    assets:bank\n" },
      localStorageExtra: {
        wedger_open_tabs: JSON.stringify({ open: ["file:main.journal"], active: "file:main.journal" }),
      },
      stubOpts: { hangInit: true },
      reducedMotion: true,
    });
    try {
      await page.clock.install();
      await page.goto(`${url}/index.html`);
      // Wait for boot() to reach the WASM wait state
      await page.waitForFunction(() => /Loading the accounting engine/.test(document.getElementById("loading-details")?.textContent || ""), null, { timeout: 5000 });
      assert.equal(await page.evaluate(() => document.getElementById("loading-overlay").hidden), false);
      await page.clock.fastForward(8100);
      await page.waitForFunction(() => document.getElementById("loading-overlay")?.hidden === true, null, { timeout: 5000 });
      assert.equal(await page.evaluate(() => document.getElementById("loading-overlay").classList.contains("is-error")), false);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  test("#06, #07, #08 & #10 E2E: indented include posting, live .csv.rules refresh, Activity included CSV edit, and .csv -> .prices rename", async () => {
    const { context, page, errors } = await openWithStub({
      files: {
        "main.journal": "include bank.csv\n\n2026-03-01 Consulting\n    include fees.journal  $50\n    assets:bank  -$50\n",
        "bank.csv": "date,desc,amount\n2026-03-02,Grocery,$25\n",
        "bank.csv.rules": "skip 1\nfields date, description, amount\naccount1 assets:checking\n",
        "rates.csv": "P 2026-03-01 EUR $1.08\n",
      },
      localStorageExtra: {
        wedger_open_tabs: JSON.stringify({ open: ["file:main.journal"], active: "file:main.journal" }),
      },
      reducedMotion: true,
    });
    try {
      await page.goto(`${url}/index.html`);
      await page.waitForFunction(() => document.getElementById("loading-overlay")?.hidden === true, null, { timeout: 10000 });

      // #07: Editing bank.csv.rules refreshes open main.journal automatically!
      await page.waitForSelector(".view:not([hidden]) .txn");
      assert.match(await page.locator(".view:not([hidden])").innerText(), /assets:checking/);
      await page.evaluate(async () => {
        const { host } = await import("/assets/js/shell/host.js");
        host.files.write("bank.csv.rules", "skip 1\nfields date, description, amount\naccount1 assets:updated-bank\n");
      });
      await page.waitForFunction(() => (document.querySelector(".view:not([hidden])")?.innerText || "").includes("assets:updated-bank"), null, { timeout: 5000 });

      // #06: Switching main.journal to Raw view shows 1 include button (for bank.csv), NOT for indented `    include fees.journal  $50`
      await page.evaluate(async () => {
        const { editors } = await import("/assets/js/shell/editor-service.js");
        editors.active.instance.toggleView();
      });
      await page.waitForSelector(".cm-wt-include-btn");
      assert.equal(await page.locator(".view:not([hidden]) .cm-wt-include-btn").count(), 1, "indented posting must not receive an IncludeActionWidget");

      // #08: Open Activity, prepend a row to bank.csv shifting IDs, click Grocery record -> still resolves cleanly!
      await page.click("#activity-btn");
      await page.waitForSelector(".ax-rec");
      await page.evaluate(async () => {
        const { host } = await import("/assets/js/shell/host.js");
        host.files.write("bank.csv", "date,desc,amount\n2026-03-01,Prepend,$10\n2026-03-02,Grocery,$25\n");
      });
      // Click immediately before Activity's debounced refresh settles
      await page.locator(".ax-rec", { hasText: "Grocery" }).click();
      await page.waitForSelector(".view:not([hidden]) .txn");
      assert.match(await page.locator(".view:not([hidden])").innerText(), /Grocery/);

      // #10: Rename open rates.csv -> rates.prices remounts CodeMirror with journal syntax highlighting
      await page.evaluate(async () => {
        const { host } = await import("/assets/js/shell/host.js");
        await host.open("file:rates.csv");
      });
      await page.waitForSelector(".view:not([hidden]) .cm-content");
      assert.equal(await page.locator(".view:not([hidden]) .cm-wt-org").count(), 0, ".csv has plain-text mode");
      await page.evaluate(async () => {
        const { host } = await import("/assets/js/shell/host.js");
        host.files.rename("rates.csv", "rates.prices");
      });
      await page.waitForSelector(".view:not([hidden]) .cm-wt-org", { timeout: 5000 });
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });

  test("#01, #03 & #10 E2E: live autoSave buffer visibility, workspace switch isolation, and removeFolder dirty referrer warning", async () => {
    const { context, page, errors } = await openWithStub({
      files: {
        "finance.journal": "2026-03-01 Guest Original\n    expenses:food  $5\n    assets:bank\n",
        "sub/a.journal": "2026-03-01 Sub\n    expenses:food  $1\n    assets:bank\n",
      },
      localStorageExtra: {
        wedger_default_view: "raw",
        wedger_auto_save: "1",
        wedger_open_tabs: JSON.stringify({ open: ["file:finance.journal"], active: "file:finance.journal" }),
      },
      reducedMotion: true,
    });
    try {
      await page.goto(`${url}/index.html`);
      await page.waitForFunction(() => document.getElementById("loading-overlay")?.hidden === true, null, { timeout: 10000 });
      await page.waitForSelector(".view:not([hidden]) .cm-content");

      // #01 & #10: Type unsaved `include sub/a.journal` with autoSave ON; BEFORE 700ms debounce,
      // isFileDirty & getUnsavedContent see it, AND removeFolder warns about finance.journal!
      const liveCheck = await page.evaluate(async () => {
        const { editors } = await import("/assets/js/shell/editor-service.js");
        const { host } = await import("/assets/js/shell/host.js");
        const ta = document.querySelector(".view:not([hidden]) [data-slot='text']");
        const nextText = "include sub/a.journal\n\n2026-03-01 Guest Live Typing\n    expenses:food  $9\n    assets:bank\n";
        ta.value = nextText;
        ta.dispatchEvent(new Event("input", { bubbles: true }));
        const tabDirty = editors.active.dirty;
        const isFileDirty = editors.isFileDirty("finance.journal");
        const unsaved = editors.getUnsavedContent("finance.journal");

        // Trigger removeFolder("sub") while still unsaved and capture the confirm dialog message
        const p = host.actions.removeFolder("sub");
        await new Promise((r) => setTimeout(r, 20));
        const dlg = document.querySelector("dialog[open]");
        const msg = dlg?.textContent || "";
        dlg?.querySelector("button")?.click(); // Cancel
        await p;
        return { tabDirty, isFileDirty, unsaved, msg };
      });
      assert.equal(liveCheck.tabDirty, false, "tab visual dot stays off during pending autoSave");
      assert.equal(liveCheck.isFileDirty, true, "editors.isFileDirty reports live unsaved buffer during autoSave debounce");
      assert.match(liveCheck.unsaved, /Guest Live Typing/, "editors.getUnsavedContent returns live buffer text");
      assert.match(liveCheck.msg, /finance\.journal.*includes files in this folder/i, "#10 removeFolder detects unsaved include referrer");

      // #03: Workspace-changed reload closes open file tabs with discard:true (never keeping stale dirty buffer over same-named Guest file)
      const wsResult = await page.evaluate(async () => {
        const { editors } = await import("/assets/js/shell/editor-service.js");
        const { host } = await import("/assets/js/shell/host.js");
        const { StorageManager } = await import("/assets/js/storage.js");
        host.settings.set("autoSave", false);
        const ta = document.querySelector(".view:not([hidden]) [data-slot='text']");
        ta.value = "2026-03-01 Unsaved Discarded Edit\n    a  $1\n    b\n";
        ta.dispatchEvent(new Event("input", { bubbles: true }));
        // Simulate workspace change reload back to Guest's persisted finance.journal
        StorageManager.saveLocalFile("finance.journal", "2026-03-01 Clean Guest File\n    a  $2\n    b\n");
        host.files.load({ workspaceChanged: true });
        await new Promise((r) => setTimeout(r, 30));
        return {
          openFileTabs: editors.tabs.filter((t) => t.uri.startsWith("file:")).length,
          guestStored: host.files.get("finance.journal")?.content || "",
        };
      });
      assert.equal(wsResult.openFileTabs, 0, "workspace change cleanly closes previous workspace file tabs");
      assert.match(wsResult.guestStored, /Clean Guest File/, "discarded buffer from prior workspace did not overwrite Guest file");
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  });
});
