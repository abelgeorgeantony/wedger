import test from "node:test";
import assert from "node:assert/strict";
import { launch, openApp, serve } from "./helpers.mjs";

let srv, browser;
test.before(async () => { srv = await serve(); browser = await launch(); });
test.after(async () => { await browser?.close(); srv?.server?.close(); });

test("wedger.config: default creation, sidebar protection, welcome visibility, Settings profiles, live raw edits & corrupt safety", async () => {
  const { context, page, errors } = await openApp(browser, srv.url, { files: {} });
  try {
    // 1. Fresh visitor: wedger.config exists in sidebar Files AND Welcome still offers "Try sample workspace".
    await page.waitForSelector('#files-list .sidebar__file[data-name="wedger.config"]');
    await page.waitForSelector('.sf-welcome [data-act="try-sample"]:not([hidden])');

    // 2. Sidebar protection: not draggable, F2 ignored, context menu has only Open & Download.
    const cfgLi = page.locator('#files-list .sidebar__file[data-name="wedger.config"]');
    assert.equal(await cfgLi.getAttribute("draggable"), "false");
    await cfgLi.locator(".sidebar__file-menu").click();
    const menuItems = await page.locator(".popup-menu .popup-menu__item").allInnerTexts();
    assert.deepEqual(menuItems, ["Open", "Download"]);
    await page.keyboard.press("Escape");

    // 3. Open Settings: Desktop auto-selected with (this device), Keyboard shortcuts visible on Desktop, hidden on Mobile.
    await page.click("#settings-btn");
    await page.waitForSelector(".sf-settings #st-display");
    assert.equal(await page.getAttribute('[data-profile="desktop"]', "aria-pressed"), "true");
    assert.equal(await page.locator('[data-device-tag="desktop"]').isVisible(), true);
    assert.equal(await page.locator('[data-device-tag="mobile"]').isVisible(), false);
    assert.equal(await page.locator("#st-shortcuts").isVisible(), true);

    // Change General theme -> Dark applies live immediately and persists into wedger.config.
    await page.click('[data-setting="theme"] [data-value="dark"]');
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains("dark-mode")), true);

    // Switch to Mobile profile -> Keyboard shortcuts hidden; changing Mobile fontSize updates wedger.config WITHOUT changing Desktop's live --base-font-size.
    await page.click('[data-profile="mobile"]');
    assert.equal(await page.locator("#st-shortcuts").isVisible(), false);
    assert.equal(await page.locator('[data-slot="font-value"]').innerText(), "15 px");
    await page.click('[data-act="font-inc"]');
    await page.click('[data-act="font-inc"]');
    assert.equal(await page.locator('[data-slot="font-value"]').innerText(), "17 px");
    const liveDesktopFs = await page.evaluate(() => document.documentElement.style.getPropertyValue("--base-font-size"));
    assert.equal(liveDesktopFs, "14px", "editing Mobile profile must not alter Desktop live font size");

    // Switch back to Desktop -> bump fontSize to 16px, verify live DOM updates immediately.
    await page.click('[data-profile="desktop"]');
    assert.equal(await page.locator("#st-shortcuts").isVisible(), true);
    await page.click('[data-act="font-inc"]');
    await page.click('[data-act="font-inc"]');
    assert.equal(await page.locator('[data-slot="font-value"]').innerText(), "16 px");
    assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--base-font-size")), "16px");

    // Wait for debounced config write and verify zero-FOUC reload applies dark-mode + 16px immediately!
    await page.waitForTimeout(500);
    await page.reload({ waitUntil: "domcontentloaded" });
    const bootState = await page.evaluate(() => ({
      dark: document.documentElement.classList.contains("dark-mode"),
      fs: document.documentElement.style.getPropertyValue("--base-font-size"),
    }));
    assert.equal(bootState.dark, true, "zero-FOUC boot applies dark mode from wedger.config");
    assert.equal(bootState.fs, "16px", "zero-FOUC boot applies desktop fontSize from wedger.config");
    await page.waitForSelector("#loading-overlay", { state: "hidden" });

    // 4. Open wedger.config in Raw view: verify its dedicated menu bar (Config + Search only, no journal menus) and actions.
    await page.click('.st-footer [data-act="open-config"]');
    await page.waitForSelector('.tab[aria-selected="true"]');
    assert.match(await page.locator('.tab[aria-selected="true"]').innerText(), /wedger\.config/);

    const cfgMenuBtns = await page.locator('#file-menu-bar .view-menu:not([hidden]) .menubar__btn').allInnerTexts();
    assert.deepEqual(cfgMenuBtns, ["Config", "Search"], "wedger.config menu bar only has Config and Search");

    // Format JSON formats ugly valid JSON and updates the file cleanly.
    await page.evaluate(async () => {
      const { host } = await import("/assets/js/shell/host.js");
      host.files.write("wedger.config", '{"mobile":{"fontSize":15},"version":1,"general":{"theme":"dark"},"desktop":{"fontSize":16}}');
    });
    await page.click('#file-menu-bar .view-menu:not([hidden]) [data-menu="config"] > .menubar__btn');
    await page.click('#file-menu-bar .view-menu:not([hidden]) [data-act="format-config"]');
    await page.waitForTimeout(800);
    const formattedText = await page.evaluate(async () => {
      const { host } = await import("/assets/js/shell/host.js");
      return host.files.get("wedger.config")?.content;
    });
    assert.match(formattedText, /^\{\n  "version": 1,\n  "general": \{/);

    // Validate JSON reports valid config, and Open Settings navigates to Settings.
    await page.click('#file-menu-bar .view-menu:not([hidden]) [data-menu="config"] > .menubar__btn');
    await page.click('#file-menu-bar .view-menu:not([hidden]) [data-act="validate-config"]');
    await page.waitForFunction(() => (document.querySelector(".toast")?.textContent || "").includes("wedger.config is valid"));

    await page.click('#file-menu-bar .view-menu:not([hidden]) [data-menu="config"] > .menubar__btn');
    await page.click('#file-menu-bar .view-menu:not([hidden]) [data-act="open-settings"]');
    await page.waitForSelector('.tab[aria-selected="true"]');
    assert.match(await page.locator('.tab[aria-selected="true"]').innerText(), /Settings/);

    // Corrupt wedger.config -> Settings shows error banner without overwriting the file!
    await page.evaluate(async () => {
      const { host } = await import("/assets/js/shell/host.js");
      host.files.write("wedger.config", "{ invalid json");
    });

    await page.waitForSelector('[data-slot="config-error"]:not([hidden])');
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains("dark-mode")), false, "falls back to default theme on corrupt JSON");
    const stillCorrupt = await page.evaluate(async () => {
      const { host } = await import("/assets/js/shell/host.js");
      return host.files.get("wedger.config")?.content;
    });
    assert.equal(stillCorrupt, "{ invalid json", "corrupt wedger.config is never overwritten");

    // Reset to defaults from wedger.config's Config menu recovers cleanly from corrupt JSON!
    await page.click('[data-slot="config-error"] [data-act="open-config"]');
    await page.click('#file-menu-bar .view-menu:not([hidden]) [data-menu="config"] > .menubar__btn');
    await page.click('#file-menu-bar .view-menu:not([hidden]) [data-act="reset-config"]');
    await page.click('dialog.dialog[open] .btn--danger-solid');
    await page.waitForSelector("dialog.dialog[open]", { state: "detached" });
    const resetText = await page.evaluate(async () => {
      const { host } = await import("/assets/js/shell/host.js");
      return host.files.get("wedger.config")?.content;
    });
    assert.match(resetText, /"theme": "system"/);

    // 5. Fix wedger.config -> error banner clears and new theme applies live immediately!
    await page.click("#settings-btn");
    await page.waitForSelector('[data-slot="config-error"][hidden]', { state: "attached" });
    await page.evaluate(async () => {
      const { host } = await import("/assets/js/shell/host.js");
      const { defaultConfigObject, serializeConfig } = await import("/assets/js/shell/config.js");
      const cfg = defaultConfigObject();
      cfg.general.theme = "dark";
      cfg.desktop.fontSize = 15;
      host.files.write("wedger.config", serializeConfig(cfg));
    });
    assert.equal(await page.evaluate(() => document.documentElement.classList.contains("dark-mode")), true);
    assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue("--base-font-size")), "15px");

    // 6. No file menu bar (.csv or .journal) contains a file download button (export reports stay).
    await page.evaluate(async () => {
      const { host } = await import("/assets/js/shell/host.js");
      host.files.create("bank.csv", "date,amount\n2026-01-01,10\n");
      await host.open("file:bank.csv");
    });
    const menuDownloads = await page.locator('#file-menu-bar .view-menu:not([hidden]) [data-file-action="download"]').count();
    assert.equal(menuDownloads, 0, "file menu bar must not contain a Download file button");

    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
});
