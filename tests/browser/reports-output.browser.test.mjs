/* Reports output in a real browser: independent expand/collapse per report and per tree branch,
 * persistent branch state across mode/setting changes, scoped Expand/Collapse all, stale filter
 * pruning, search-count sync, and disabled actions while running. */
import test, { before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { serve, launch, openApp } from "./helpers.mjs";

let srv, browser;
before(async () => { srv = await serve(); browser = await launch(); });
after(async () => { await browser?.close(); srv?.server.close(); });

const JOURNAL_FILES = {
  "books.journal": `2026-12-08 Salary
  assets:bank:checking   $4200
  income:salary         $-4200

2026-12-08 Groceries
  expenses:food:groceries  $120
  assets:bank:checking    $-120

2026-12-07 Coffee
  expenses:food:coffee      $6
  assets:cash               $-6
`,
};

async function openWithReports(page) {
  await page.evaluate(async () => {
    const { engine } = await import("/assets/js/shell/engine.js");
    const { host } = await import("/assets/js/shell/host.js");
    const amt = (n) => ({
      acommodity: "$",
      aquantity: { decimalMantissa: Math.round(n * 100), decimalPlaces: 2, floatingPoint: n },
      astyle: { ascommodityside: "L", ascommodityspaced: false, asprecision: { tag: "Precision", contents: 2 } },
    });
    engine.report = async (type) => {
      if (type === "balance") {
        return {
          ok: true,
          data: [
            [
              ["assets:bank:checking", "checking", 2, [amt(4080)]],
              ["assets:cash", "cash", 1, [amt(-6)]],
              ["expenses:food:groceries", "groceries", 2, [amt(120)]],
              ["expenses:food:coffee", "coffee", 2, [amt(6)]],
            ],
            [amt(4200)],
          ],
        };
      }
      if (type === "balancesheet") {
        return {
          ok: true,
          data: {
            cbrTitle: "Balance Sheet",
            cbrDates: [[{ contents: "2026-12-01" }, { contents: "2026-12-31" }]],
            cbrSubreports: [
              ["Assets", { prRows: [{ prrName: "assets:bank:checking", prrAmounts: [[amt(4080)]] }, { prrName: "assets:cash", prrAmounts: [[amt(-6)]] }], prTotals: { prrAmounts: [[amt(4074)]] } }, true],
              ["Liabilities", { prRows: [{ prrName: "liabilities:card:visa", prrAmounts: [[amt(50)]] }], prTotals: { prrAmounts: [[amt(50)]] } }, false],
            ],
            cbrTotals: { prrAmounts: [[amt(4024)]] },
          },
        };
      }
      return {
        ok: true,
        data: {
          cbrTitle: "Income Statement",
          cbrDates: [[{ contents: "2026-12-01" }, { contents: "2026-12-31" }]],
          cbrSubreports: [
            ["Revenues", { prRows: [{ prrName: "income:salary", prrAmounts: [[amt(4200)]] }], prTotals: { prrAmounts: [[amt(4200)]] } }, true],
            ["Expenses", { prRows: [{ prrName: "expenses:food:groceries", prrAmounts: [[amt(120)]] }], prTotals: { prrAmounts: [[amt(120)]] } }, false],
          ],
          cbrTotals: { prrAmounts: [[amt(4080)]] },
        },
      };
    };
    await host.reports.run("balance", { file: "books.journal", focus: true });
    await host.reports.run("balancesheet", { file: "books.journal", focus: true });
  });
  await page.waitForFunction(() => document.querySelectorAll(".ro-entry").length === 2 && document.querySelectorAll("details.rv-tree__branch").length >= 2);
}

describe("Reports output", () => {
  test("expanding/collapsing one report never expands or alters another report's cards or tree branches, and preserves focus", async () => {
    const { page, context, errors } = await openApp(browser, srv.url, { files: JOURNAL_FILES });
    try {
      await openWithReports(page);
      const entries = page.locator(".ro-entry");
      assert.equal(await entries.count(), 2);

      // Collapse a tree branch inside the first (newest) report and tag its DOM node
      const firstId = await entries.nth(0).getAttribute("data-id");
      const secondId = await entries.nth(1).getAttribute("data-id");
      const firstBranch = entries.nth(0).locator("details.rv-tree__branch").first();
      await firstBranch.locator("> summary").click();
      assert.equal(await firstBranch.evaluate((d) => d.open), false, "branch collapsed in report 1");

      await page.evaluate((id) => {
        document.querySelector(`.ro-entry[data-id="${id}"]`).__sentinel = "kept";
      }, firstId);

      // Collapse then expand the second (earlier) report
      const secondToggle = entries.nth(1).locator(".ro-entry__toggle");
      await secondToggle.focus();
      await secondToggle.click();
      assert.equal(await entries.nth(1).evaluate((e) => e.classList.contains("is-collapsed")), true, "report 2 collapsed");
      assert.equal(await page.evaluate(() => document.activeElement?.closest(".ro-entry")?.dataset.id), secondId, "focus stays on report 2 toggle");

      // Report 1's DOM node and its collapsed tree branch must be completely untouched
      assert.equal(await page.evaluate((id) => document.querySelector(`.ro-entry[data-id="${id}"]`).__sentinel, firstId), "kept", "report 1 DOM was not destroyed");
      assert.equal(await firstBranch.evaluate((d) => d.open), false, "report 1 collapsed branch stayed collapsed");

      // Expand report 2 again -> report 1's collapsed branch STILL stays collapsed
      await secondToggle.click();
      assert.equal(await entries.nth(1).evaluate((e) => e.classList.contains("is-collapsed")), false, "report 2 expanded");
      assert.equal(await firstBranch.evaluate((d) => d.open), false, "report 1 branch still collapsed after expanding report 2");

      // Collapse report 1's card, then toggle report 2 -> report 1's card must NOT expand
      await entries.nth(0).locator(".ro-entry__toggle").click();
      assert.equal(await entries.nth(0).evaluate((e) => e.classList.contains("is-collapsed")), true);
      await secondToggle.click();
      await secondToggle.click();
      assert.equal(await entries.nth(0).evaluate((e) => e.classList.contains("is-collapsed")), true, "report 1 card stayed collapsed");

      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  });

  test("tree branch collapsed state survives switching Raw <-> Rendered and running a new report", async () => {
    const { page, context } = await openApp(browser, srv.url, { files: JOURNAL_FILES });
    try {
      await openWithReports(page);
      const firstId = await page.locator(".ro-entry").nth(0).getAttribute("data-id");
      const branchSel = `.ro-entry[data-id="${firstId}"] details.rv-tree__branch`;
      await page.locator(`${branchSel} > summary`).first().click();
      assert.equal(await page.locator(branchSel).first().evaluate((d) => d.open), false);

      // Run a 3rd report -> triggers host.reports "changed"
      await page.evaluate(async () => {
        const { host } = await import("/assets/js/shell/host.js");
        await host.reports.run("incomestatement", { file: "books.journal", focus: false });
      });
      await page.waitForFunction(() => document.querySelectorAll(".ro-entry").length === 3 && !document.querySelector(".ro-entry__status"));
      assert.equal(await page.locator(branchSel).first().evaluate((d) => d.open), false, "branch stays collapsed after a new report arrives");

      // Switch to Raw and back to Rendered
      await page.click('[data-menu="view"] .menubar__btn');
      await page.click('[data-menu="view"] input[name="mode"][value="raw"]');
      await page.waitForSelector(".ro-raw");
      await page.click('[data-menu="view"] input[name="mode"][value="rendered"]');
      await page.waitForSelector(branchSel);
      assert.equal(await page.locator(branchSel).first().evaluate((d) => d.open), false, "branch stays collapsed after Raw -> Rendered round-trip");
    } finally { await context.close(); }
  });

  test("Expand all and Collapse all only affect currently filtered/shown reports", async () => {
    const { page, context } = await openApp(browser, srv.url, { files: JOURNAL_FILES });
    try {
      await openWithReports(page);
      const bsId = await page.locator(".ro-entry").nth(0).getAttribute("data-id");
      const balId = await page.locator(".ro-entry").nth(1).getAttribute("data-id");

      // Collapse both reports
      await page.click('[data-menu="view"] .menubar__btn');
      await page.click('[data-act="collapse-all"]');
      assert.equal(await page.locator(`.ro-entry[data-id="${bsId}"]`).evaluate((e) => e.classList.contains("is-collapsed")), true);
      assert.equal(await page.locator(`.ro-entry[data-id="${balId}"]`).evaluate((e) => e.classList.contains("is-collapsed")), true);

      // Filter to only Balance, close filter menu, then click Expand all
      await page.click('[data-menu="filter"] .menubar__btn');
      await page.check('[data-slot="type-filters"] input[value="balance"]');
      await page.keyboard.press("Escape");
      await page.click('[data-menu="view"] .menubar__btn');
      await page.click('[data-act="expand-all"]');

      // Remove the filter -> Balance is expanded, Balance Sheet must STILL be collapsed!
      await page.click('[data-slot="chips"] .jv-chip button');
      assert.equal(await page.locator(`.ro-entry[data-id="${balId}"]`).evaluate((e) => e.classList.contains("is-collapsed")), false, "shown Balance report expanded");
      assert.equal(await page.locator(`.ro-entry[data-id="${bsId}"]`).evaluate((e) => e.classList.contains("is-collapsed")), true, "filtered-out Balance Sheet stayed collapsed");
    } finally { await context.close(); }
  });

  test("removing a filtered report prunes stale filters and keeps search count accurate", async () => {
    const { page, context } = await openApp(browser, srv.url, { files: JOURNAL_FILES });
    try {
      await openWithReports(page);

      // Search for something that matches 1 report -> singular grammar
      await page.click('[data-menu="search"] .menubar__btn');
      await page.fill('[data-menu="search"] input[name="search"]', "Balance sheet");
      assert.equal(await page.textContent('[data-slot="search-count"]'), "1 matching report");
      await page.keyboard.press("Escape");

      // Clear search via chip -> search-count resets cleanly
      await page.click('[data-slot="chips"] .jv-chip button');
      assert.match(await page.textContent('[data-slot="search-count"]'), /Shows only reports/);

      // Filter to Balance, close filter menu, then remove that single Balance report -> stale type filter & badge must prune
      await page.click('[data-menu="filter"] .menubar__btn');
      await page.check('[data-slot="type-filters"] input[value="balance"]');
      assert.equal(await page.textContent('[data-slot="filter-count"]'), "1");
      await page.keyboard.press("Escape");
      await page.click('.ro-entry button[aria-label="Remove"]');
      assert.equal(await page.locator('[data-slot="filter-count"]').isHidden(), true, "stale filter badge cleared");
      assert.equal(await page.locator('[data-slot="chips"]').isHidden(), true, "stale filter chip cleared");
      assert.equal(await page.locator(".ro-entry").count(), 1, "remaining Balance Sheet report is now visible");
    } finally { await context.close(); }
  });
});
