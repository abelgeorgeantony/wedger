import test from "node:test";
import assert from "node:assert/strict";
import { launch, openApp, serve } from "./helpers.mjs";

let srv, browser;
test.before(async () => { srv = await serve(); browser = await launch(); });
test.after(async () => { await browser?.close(); srv?.server?.close(); });

test("Help special file: layout, single h1, search quality, unclipped populated figures, Show me, and live shortcuts", async () => {
  const { context, page, errors } = await openApp(browser, srv.url);
  try {
    // Welcome page exposes Help button
    await page.waitForSelector('.sf-welcome [data-open="wedger:help"]');
    await page.click("#help-btn");
    await page.waitForSelector(".sf-help #help-topics .help-topic");

    // Sidebar button is marked active, single <h1> on page, every topic loaded without errors
    assert.equal(await page.getAttribute("#help-btn", "aria-current"), "true");
    assert.equal(await page.locator(".sf-help h1").count(), 1, "Help page should have a single <h1>");
    assert.equal(await page.locator(".sf-help .help-fig-error").count(), 0);
    assert.ok((await page.locator(".sf-help .help-topic").count()) >= 15);
    assert.ok((await page.locator(".sf-help .help-toc__link").count()) >= 15);
    assert.equal(await page.getAttribute("#help-search-status", "aria-live"), "polite");

    // Right-side TOC is to the right of the main content and fills the full pane height
    const beforeScroll = await page.evaluate(() => {
      const shell = document.querySelector(".help-shell").getBoundingClientRect();
      const main = document.querySelector(".help-main-wrap").getBoundingClientRect();
      const toc = document.querySelector("#help-toc").getBoundingClientRect();
      return { shell, main, toc };
    });
    assert.ok(beforeScroll.toc.left >= beforeScroll.main.right - 2, "TOC should be on the right");
    assert.ok(Math.abs(beforeScroll.toc.top - beforeScroll.shell.top) <= 2);
    assert.ok(Math.abs(beforeScroll.toc.bottom - beforeScroll.shell.bottom) <= 2);

    // Scrolling main content leaves right-side TOC pinned with zero gap
    await page.evaluate(() => { document.querySelector("#help-scroll").scrollTop = 1200; });
    const afterScroll = await page.evaluate(() => ({
      scrollTop: document.querySelector("#help-scroll").scrollTop,
      shell: document.querySelector(".help-shell").getBoundingClientRect(),
      toc: document.querySelector("#help-toc").getBoundingClientRect(),
    }));
    assert.ok(afterScroll.scrollTop >= 1000);
    assert.ok(Math.abs(afterScroll.toc.top - afterScroll.shell.top) <= 2);
    assert.ok(Math.abs(afterScroll.toc.bottom - afterScroll.shell.bottom) <= 2);

    // Search works with non-duplicated snippets, clean shortcut text, transposition tolerance, and indexed shortcuts
    await page.fill("#help-search-input", "bank csv");
    await page.waitForSelector(".sf-help .help-result");
    const firstResult = page.locator(".sf-help .help-result").first();
    assert.match(await firstResult.innerText(), /Importing/i);
    const csvSnippet = await firstResult.locator(".help-result__snippet").innerText();
    assert.ok(!csvSnippet.includes("Bring existing journals, time logs, or bank CSV statements into Wedger. Bring existing"), "summary must not repeat in snippet");

    await page.fill("#help-search-input", "raw view");
    await page.waitForSelector(".sf-help .help-result");
    const rawSnippets = await page.locator(".sf-help .help-result__snippet").allInnerTexts();
    for (const s of rawSnippets) {
      assert.ok(!s.includes("()"), `snippet has empty parens from unresolved shortcut: ${s}`);
      assert.ok(!/\bPress\s+or\b/i.test(s), `snippet has missing shortcut word: ${s}`);
    }

    await page.fill("#help-search-input", "jounral");
    await page.waitForSelector(".sf-help .help-result");
    assert.ok((await page.locator(".sf-help .help-result").count()) > 0, "transposition typo 'jounral' should match");

    await page.fill("#help-search-input", "Ctrl+S");
    await page.waitForSelector(".sf-help .help-result");
    const ctrlStatus = await page.locator("#help-search-status").innerText();
    assert.ok(!/partial match/i.test(ctrlStatus), `Ctrl+S should match shortcuts exactly, got: ${ctrlStatus}`);

    // Pressing Enter jumps to the result and restores the document
    await page.press("#help-search-input", "Enter");
    await page.waitForSelector("#help-doc:not([hidden])");

    // Trigger all figures across the document and verify none have missing/clipped callouts or broken placeholders
    const figCount = await page.locator(".sf-help figure.help-fig").count();
    assert.ok(figCount >= 6);
    for (let i = 0; i < figCount; i++) {
      const fig = page.locator(".sf-help figure.help-fig").nth(i);
      await fig.scrollIntoViewIfNeeded();
      await fig.locator("iframe.help-fig__frame").waitFor({ state: "attached" });
    }
    await page.waitForFunction((n) => document.querySelectorAll(".sf-help .help-fig__legend").length === n, figCount);
    assert.equal(await page.locator(".sf-help .help-fig__legend-item.is-missing").count(), 0, "no figure callouts may be missing or clipped");

    const figHealth = await page.evaluate(() =>
      [...document.querySelectorAll(".sf-help figure.help-fig")].map((fig) => {
        const topic = fig.closest(".help-topic")?.dataset.topicId;
        const frame = fig.querySelector("iframe");
        const fdoc = frame?.contentDocument;
        const frameH = parseFloat(frame?.style.height || "0");
        const scrollH = fdoc?.body?.scrollHeight || 0;
        const pins = fig.querySelectorAll(".help-fig__pin").length;
        const legend = fig.querySelectorAll(".help-fig__legend-item").length;
        const hasLoading = (fdoc?.body?.textContent || "").includes("Loading templates");
        const postings = fdoc?.querySelector('[data-slot="postings"]');
        const postingsH = postings ? postings.getBoundingClientRect().height : null;
        return { topic, frameH, scrollH, pins, legend, hasLoading, postingsH };
      }),
    );
    for (const f of figHealth) {
      assert.equal(f.pins, f.legend, `${f.topic}: every legend entry must have a visible pin`);
      assert.equal(f.hasLoading, false, `${f.topic}: figure must not show "Loading templates…"`);
      assert.ok(f.scrollH <= f.frameH + 4, `${f.topic}: figure content clipped (scrollH=${f.scrollH}, frameH=${f.frameH})`);
      if (f.postingsH !== null) assert.ok(f.postingsH > 20, `${f.topic}: postings slot should render sample rows`);
    }

    // Show me works even when sidebar is hidden, and keeps #show-sidebar-btn synced
    await page.click("#slide-btn");
    await page.click('[data-toc-topic="getting-started/workspace-tour"]');
    await page.waitForSelector('[data-topic-id="getting-started/workspace-tour"] .help-fig__pin');
    await page.locator('[data-topic-id="getting-started/workspace-tour"] .help-fig__showme').first().click();
    assert.equal(await page.locator(".help-spotlight").count(), 1);
    const sidebarState = await page.evaluate(() => ({
      hiddenClass: document.body.classList.contains("sidebar-hidden"),
      showBtnHidden: document.getElementById("show-sidebar-btn").hidden,
    }));
    assert.equal(sidebarState.hiddenClass, false);
    assert.equal(sidebarState.showBtnHidden, true, "#show-sidebar-btn must be hidden once sidebar opens");

    // Signed-in footer Show me falls back cleanly to #user-profile-container when #cloud-sync-btn is hidden
    await page.evaluate(() => {
      document.getElementById("cloud-sync-btn").hidden = true;
      document.getElementById("user-profile-container").hidden = false;
      document.getElementById("user-name").textContent = "Alex";
    });
    await page.click('[data-toc-topic="cloud-sync/overview"]');
    await page.waitForSelector('[data-topic-id="cloud-sync/overview"] .help-fig__showme');
    await page.locator('[data-topic-id="cloud-sync/overview"] .help-fig__showme').first().click();
    const spotlightId = await page.evaluate(() => document.querySelector(".help-spotlight")?.id ?? null);
    assert.equal(spotlightId, "user-profile-container");

    // Unassigned focusSearch shortcut does not show an empty kbd box after clearing search
    await page.click("#settings-btn");
    await page.waitForSelector(".sf-settings #st-shortcuts");
    await page.click('[aria-label="Clear the shortcut for Search the file"]');
    await page.click("#help-btn");
    await page.fill("#help-search-input", "sync");
    await page.click("#help-search-clear");
    assert.equal(await page.evaluate(() => document.getElementById("help-search-kbd").hidden), true);

    // Contextual Help deep-link works when Help is ALREADY open
    await page.click("#import-file-btn");
    await page.waitForSelector(".sf-import-file");
    await page.evaluate(() => {
      const link = document.querySelector('.sf-import-file [data-open="wedger:help"]');
      link.closest("section").hidden = false;
      link.click();
    });
    await page.waitForSelector(".sf-help #help-topics");
    assert.equal(await page.getAttribute("#help-btn", "aria-current"), "true");

    // Live shortcuts table is populated
    await page.click('[data-toc-topic="settings-and-shortcuts/keyboard-shortcuts"]');
    await page.waitForSelector(".sf-help .help-shortcuts table tbody tr");
    assert.ok((await page.locator(".sf-help .help-shortcuts table tbody tr").count()) >= 10);

    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("Help mobile layout (<= 820px): Topics drawer opens inside visible viewport without losing scroll", async () => {
  const context = await browser.newContext({ viewport: { width: 500, height: 700 } });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  try {
    await page.goto(srv.url, { waitUntil: "domcontentloaded" });
    await page.waitForSelector("#loading-overlay", { state: "hidden" });
    await page.click("#show-sidebar-btn");
    await page.click("#help-btn");
    await page.waitForSelector(".sf-help #help-topics .help-topic");

    // Scroll deep into the document, then open Topics drawer
    await page.evaluate(() => { document.querySelector("#help-scroll").scrollTop = 1800; });
    await page.click("#help-toc-toggle");

    const state = await page.evaluate(() => {
      const toc = document.getElementById("help-toc");
      const r = toc.getBoundingClientRect();
      return {
        collapsed: toc.dataset.collapsed,
        top: Math.round(r.top),
        bottom: Math.round(r.bottom),
        height: Math.round(r.height),
        viewportH: window.innerHeight,
        scrollTop: Math.round(document.querySelector("#help-scroll").scrollTop),
      };
    });
    assert.equal(state.collapsed, "false");
    assert.ok(state.top >= 0 && state.top < state.viewportH, `TOC top (${state.top}) should be inside viewport`);
    assert.ok(state.height > 200, `TOC should be visible, got height ${state.height}`);
    assert.ok(Math.abs(state.scrollTop - 1800) <= 5, `scroll position should not jump (got ${state.scrollTop})`);

    // Clicking a topic closes the drawer
    await page.click('[data-toc-topic="files/creating-files"]');
    assert.equal(await page.getAttribute("#help-toc", "data-collapsed"), "true");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});

test("Help teardown: closing Help immediately while figures are mounting produces no errors or leaked DOM", async () => {
  const { context, page, errors } = await openApp(browser, srv.url);
  try {
    await page.click("#help-btn");
    await page.waitForSelector(".sf-help #help-topics .help-topic");
    // Trigger rapid scroll to queue async figure mounts, then close Help tab immediately mid-mount
    await page.evaluate(() => { document.querySelector("#help-scroll").scrollTop = 3000; });
    await page.click('.tab[aria-selected="true"] .tab__close');
    await page.waitForTimeout(300);
    // Toggle theme & font size to ensure no leaked MutationObserver throws on detached figures
    await page.evaluate(() => {
      document.documentElement.classList.toggle("dark-mode");
      document.documentElement.style.setProperty("--base-font-size", "16px");
    });
    await page.waitForTimeout(100);
    assert.equal(await page.locator(".sf-help").count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});
