/* Regression tests for: Activity -> record navigation (first reveal centred), the Activity calendar's footprint at large
 * text sizes, "no scroll for a date with nothing to show", and the file-tab ⋯ menu toggling closed.
 * Run: npm run test:browser   (these drive the real app in a real browser) */
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { startApp, openActivity, seedFiles, scrollerHandle } from "./activity-nav-fixture.mjs";

let app;
before(async () => { app = await startApp(); });
after(async () => { await app?.close(); });

/* ------------------------------------------------------------------ A. navigation */
const ROW = { "big.journal": ".txn", "work.timeclock": ".tv-row", "log.timedot": ".tv-row" };

async function clickRecord(page, file, nth) {
  const rec = page.locator(".ax-rec", { hasText: file }).nth(nth);
  await rec.scrollIntoViewIfNeeded();
  const id = (await rec.getAttribute("data-key")).split("\u0000").pop();
  await rec.click();
  return id;
}

/** Waits for the destination's scroll position to stop changing, then reports where the exact record sits in its scrollport. */
function settledPosition(page, file, id) {
  return page.evaluate(async ({ sel, id }) => {
    const find = () => document.querySelector(`${sel}[data-id="${CSS.escape(String(id))}"]`);
    const scrollerOf = (row) => { for (let p = row.parentElement; p; p = p.parentElement) { const o = getComputedStyle(p).overflowY; if ((o === "auto" || o === "scroll") && p.scrollHeight > p.clientHeight + 1) return p; } return document.scrollingElement; };
    const t0 = performance.now();
    while (!find() && performance.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 50));
    let row = find();
    if (!row) return { err: "record row never appeared" };
    let last = "", same = 0, sc = scrollerOf(row);
    for (let i = 0; i < 120 && same < 14; i++) {
      await new Promise((r) => setTimeout(r, 50));
      row = find(); if (!row) return { err: "record row was replaced" };
      sc = scrollerOf(row);
      const key = `${sc.scrollTop}|${sc.scrollHeight}|${Math.round(row.getBoundingClientRect().top)}`;
      same = key === last ? same + 1 : 0; last = key;
    }
    const r = row.getBoundingClientRect(), s = sc.getBoundingClientRect();
    return { offset: Math.round(r.top + r.height / 2 - (s.top + s.height / 2)), visible: r.top >= s.top - 1 && r.bottom <= s.bottom + 1, marked: row.classList.contains("is-revealed") || document.activeElement === row };
  }, { sel: ROW[file], id });
}

function assertCentred(res, what) {
  assert.equal(res.err, undefined, `${what}: ${res.err}`);
  assert.ok(Math.abs(res.offset) <= 2, `${what}: record is ${res.offset}px from the centre of the scrollport`);
  assert.ok(res.visible, `${what}: record is not fully visible`);
  assert.ok(res.marked, `${what}: record lost its highlight/focus (the list was re-rendered after the reveal)`);
}

describe("Activity -> record navigation", () => {
  for (const file of ["big.journal", "work.timeclock", "log.timedot"]) {
    test(`first click into a newly opened ${file} tab centres the record, and so does the next one`, async () => {
      const { page, close } = await app.open(seedFiles());
      try {
        await openActivity(page);
        assertCentred(await settledPosition(page, file, await clickRecord(page, file, 30)), `first ${file} navigation`);
        await openActivity(page);
        assertCentred(await settledPosition(page, file, await clickRecord(page, file, 12)), `second ${file} navigation`);
      } finally { await close(); }
    });

    test(`first click into an already-open, inactive ${file} tab centres the record`, async () => {
      const { page, close } = await app.open(seedFiles());
      try {
        await page.click(`[data-uri="file:${file}"]`);                              // open it from the sidebar, then leave it
        await page.waitForSelector(ROW[file]);
        await openActivity(page);
        assertCentred(await settledPosition(page, file, await clickRecord(page, file, 30)), `inactive ${file} tab`);
        assert.equal(await page.locator("[role=tab]", { hasText: file }).count(), 1, "the existing tab was reused");
      } finally { await close(); }
    });
  }

  test("prefers-reduced-motion: the first navigation is centred too", async () => {
    const { page, close } = await app.open(seedFiles(), { reducedMotion: true });
    try {
      await openActivity(page);
      assertCentred(await settledPosition(page, "big.journal", await clickRecord(page, "big.journal", 30)), "reduced motion");
    } finally { await close(); }
  });
});

/* ------------------------------------------------------------------ B. calendar geometry */
async function calendarMetrics(page) {
  return page.evaluate(() => {
    const cal = document.querySelector(".ax-cal"), days = [...document.querySelectorAll(".ax-day")];
    const root = parseFloat(getComputedStyle(document.documentElement).fontSize);
    const d = days[10].getBoundingClientRect();
    let overlap = 0, clipped = 0;
    for (const c of days) {
      const cr = c.getBoundingClientRect(), f = c.querySelector(".ax-day__fmts");
      if (!f?.children.length) continue;
      if (c.querySelector(".ax-day__num > span").getBoundingClientRect().bottom > f.getBoundingClientRect().top + 0.5) overlap++;
      for (const k of f.children) { const kr = k.getBoundingClientRect(); if (kr.left < cr.left - 0.5 || kr.right > cr.right + 0.5) clipped++; }
    }
    return {
      root, cellW: d.width, cellH: d.height, calH: cal.getBoundingClientRect().height, calW: cal.getBoundingClientRect().width,
      rows: new Set(days.map((x) => Math.round(x.getBoundingClientRect().top))).size,
      numPx: parseFloat(getComputedStyle(days[10].querySelector(".ax-day__num")).fontSize),
      titlePx: parseFloat(getComputedStyle(document.querySelector(".ax-cal__title")).fontSize),
      dowPx: parseFloat(getComputedStyle(document.querySelector(".ax-dow")).fontSize),
      stacked: getComputedStyle(document.querySelector(".ax__layout")).gridTemplateColumns.trim().split(/\s+/).length === 1,
      overflowX: document.documentElement.scrollWidth > innerWidth + 1 || cal.scrollWidth > cal.clientWidth + 1,
      overlap, clipped, today: !!document.querySelector(".ax-day.is-today"),
    };
  });
}

describe("Activity calendar footprint", () => {
  for (const [vw, label] of [[390, "narrow / stacked"], [1440, "wide"]]) {
    for (const px of [14, 18, 20, 24]) {
      test(`${label}, ${px}px text: text keeps its scale, cells stay compact`, async () => {
        const { page, close } = await app.open(seedFiles(), { width: vw, height: 900, fontPx: Math.min(px, 20) });
        try {
          if (px > 20) await page.evaluate((px) => document.documentElement.style.setProperty("--base-font-size", `${px}px`), px);   // above the Settings maximum
          await openActivity(page);
          const m = await calendarMetrics(page);
          assert.ok(Math.abs(m.root - px) < 0.1, `root font is ${m.root}`);
          const expectedNum = (m.calW < 440 ? 0.86 : 1.0) * m.root;
          const expectedTitle = (m.calW < 440 ? 1.04 : 1.12) * m.root;
          const expectedDow = (m.calW < 440 ? 0.66 : 0.72) * m.root;
          assert.ok(Math.abs(m.numPx - expectedNum) < 0.8, `date number is ${m.numPx}px, expected ~${expectedNum.toFixed(1)}px`);
          assert.ok(Math.abs(m.titlePx - expectedTitle) < 0.8, `month heading is ${m.titlePx}px, expected ~${expectedTitle.toFixed(1)}px`);
          assert.ok(Math.abs(m.dowPx - expectedDow) < 0.8, `weekday labels are ${m.dowPx}px, expected ~${expectedDow.toFixed(1)}px`);
          assert.equal(m.overlap, 0, "a date number overlaps the count markers");
          assert.equal(m.clipped, 0, "a count marker is clipped by its cell");
          assert.equal(m.overflowX, false, "the calendar or page overflows sideways");
          assert.ok(m.today, "today is marked");
          if (vw === 390) assert.ok(m.stacked, "phone viewport stacks calendar above feed");
          if (vw === 1440) assert.ok(!m.stacked && m.calW >= 490, `wide viewport gives calendar hero width (${m.calW}px)`);
        } finally { await close(); }
      });
    }
  }

  test("a six-week month, the month/year picker and the dark theme", async () => {
    const { page, close } = await app.open(seedFiles(), { width: 390, height: 900, fontPx: 20, theme: "dark" });
    try {
      await openActivity(page);
      for (let i = 0; i < 4; i++) await page.click('[data-act="prev"]');             // December -> August 2026 starts on a Saturday: six rows
      const m = await calendarMetrics(page);
      assert.equal(m.rows, 6);
      assert.equal(m.overlap, 0); assert.equal(m.clipped, 0);
      await page.click('[data-act="picker"]');
      assert.equal(await page.locator("#ax-picker").isVisible(), true);
      assert.equal(await page.locator(".ax-picker__month").count(), 12);
      await page.keyboard.press("Escape");
      assert.equal(await page.locator("#ax-picker").isVisible(), false);
    } finally { await close(); }
  });
});

/* ------------------------------------------------------------------ C. no forced scroll for an empty date */
describe("Activity: selecting dates in the stacked layout", () => {
  const phone = { width: 390, height: 560, fontPx: 18 };      // big text + a short screen: the page has room to scroll, so a forced scroll is visible
  const scrolled = async (page) => (await scrollerHandle(page, ".ax-cal")).evaluate((s) => s.scrollTop);
  const settle = (page) => page.waitForTimeout(900);                                    // longer than the smooth scroll
  const centre = async (page, iso) => { const b = await page.locator(`.ax-day[data-date="${iso}"]`).boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; };

  // Counts the calls that ask for the feed to be scrolled into view. Whether a smooth scroll visibly happens can depend on timing
  // (a later focus() may cancel it), so the call itself is asserted as well as the page position.
  const spyFeedScroll = (page) => page.evaluate(() => {
    window.__feedScrolls = 0;
    const orig = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = function (...a) { if (this.dataset?.slot === "meta") window.__feedScrolls++; return orig.apply(this, a); };
  });
  const feedScrolls = (page) => page.evaluate(() => window.__feedScrolls);

  async function stacked() {
    const s = await app.open(seedFiles(), phone);
    await openActivity(s.page);
    await spyFeedScroll(s.page);
    assert.ok(await s.page.evaluate(() => getComputedStyle(document.querySelector(".ax__layout")).gridTemplateColumns.trim().split(/\s+/).length === 1), "layout is stacked");
    return s;
  }

  test("clicking a date with no records selects it but leaves the page where it is", async () => {
    const { page, close } = await stacked();
    try {
      await page.click('.ax-day[data-date="2026-12-03"]');                                     // the seeded data ends on the 2nd
      await settle(page);
      assert.equal(await scrolled(page), 0);
      assert.equal(await feedScrolls(page), 0, "the feed was asked to scroll into view for an empty selection");
      assert.ok(await page.locator('.ax-day[data-date="2026-12-03"].in-range').count(), "the day is selected");
      assert.equal(await page.locator('[data-slot="chips"] .tv-fchip').count(), 1, "active date chip appears in the feed");
    } finally { await close(); }
  });

  test("clicking a date with records still scrolls the feed into view", async () => {
    const { page, close } = await stacked();
    try {
      await page.click('.ax-day[data-date="2026-12-01"]');
      assert.equal(await feedScrolls(page), 1, "the feed should be scrolled into view for a selection that has records");
      await page.waitForFunction(async () => { const el = document.querySelector(".ax-cal"); for (let p = el.parentElement; p; p = p.parentElement) if (p.scrollTop > 50) return true; return false; }, null, { timeout: 3000 });
    } finally { await close(); }
  });

  test("dragging over dates with no records does not scroll; dragging over dates with records does", async () => {
    for (const [from, to, expectScroll] of [["2026-12-03", "2026-12-05", false], ["2026-12-01", "2026-12-02", true]]) {
      const { page, close } = await stacked();
      try {
        const a = await centre(page, from), b = await centre(page, to);
        await page.mouse.move(a.x, a.y); await page.mouse.down(); await page.mouse.move(b.x, b.y, { steps: 6 }); await page.mouse.up();
        await settle(page);
        assert.ok(await page.locator(".ax-day.in-range").count() >= 2, "a range was selected");
        const y = await scrolled(page);
        assert.equal(await feedScrolls(page), expectScroll ? 1 : 0, "feed scroll requests");
        if (expectScroll) assert.ok(y > 50, `drag over records should scroll the feed in (scrollTop ${y})`);
        else assert.equal(y, 0, "drag over an empty range must not scroll");
      } finally { await close(); }
    }
  });

  test("keyboard activation selects without moving the page, and focus stays on the day", async () => {
    const { page, close } = await stacked();
    try {
      for (const iso of ["2026-12-04", "2026-12-02"]) {
        await page.focus(`.ax-day[data-date="${iso}"]`);
        await page.keyboard.press("Enter");
        await settle(page);
        assert.equal(await scrolled(page), 0, `Enter on ${iso} moved the page`);
        assert.equal(await feedScrolls(page), 0, `Enter on ${iso} asked the page to scroll`);
        assert.equal(await page.evaluate(() => document.activeElement?.dataset?.date), iso);
      }
    } finally { await close(); }
  });
});

/* ------------------------------------------------------------------ D. popup menus */
describe("popup menus toggle on their own trigger", () => {
  const count = (page) => page.locator(".popup-menu").count();

  test("file-tab ⋯: open, close, reopen; outside click; Escape; selection runs once", async () => {
    const { page, close } = await app.open(seedFiles());
    try {
      const btn = page.locator("#file-tab-options-btn");
      await btn.click(); assert.equal(await count(page), 1, "first click opens");
      await btn.click(); assert.equal(await count(page), 0, "second click closes (and does not reopen)");
      await btn.click(); assert.equal(await count(page), 1, "third click opens again");

      await page.mouse.click(700, 500); assert.equal(await count(page), 0, "outside click closes");
      await btn.click(); assert.equal(await count(page), 1, "one click after an outside dismissal opens");

      await page.keyboard.press("Escape");
      assert.equal(await count(page), 0, "Escape closes");
      assert.equal(await page.evaluate(() => document.activeElement?.id), "file-tab-options-btn", "focus returns to the trigger");

      await openActivity(page);                                                         // two tabs: Welcome + Activity (active)
      const tabs = () => page.locator("[role=tab]").count();
      assert.equal(await tabs(), 2);
      await btn.click();
      await page.getByRole("menuitem", { name: "Close tab" }).click();
      assert.equal(await count(page), 0, "selecting closes the menu");
      assert.equal(await tabs(), 1, "the item ran exactly once");
    } finally { await close(); }
  });

  test("opening another popup leaves no duplicates; sidebar file menu toggles too", async () => {
    const { page, close } = await app.open(seedFiles());
    try {
      await page.click("#file-tab-options-btn"); assert.equal(await count(page), 1);
      const dots = page.locator(".sidebar__file-menu").first();
      await dots.click({ force: true }); assert.equal(await count(page), 1, "the earlier popup was replaced, not stacked");
      await dots.click({ force: true }); assert.equal(await count(page), 0, "same trigger again closes");
      await dots.click({ force: true }); assert.equal(await count(page), 1);
      await page.keyboard.press("Escape"); assert.equal(await count(page), 0);
    } finally { await close(); }
  });

  test("time-file row menu toggles", async () => {
    const { page, close } = await app.open(seedFiles());
    try {
      await page.click('[data-uri="file:work.timeclock"]');
      const dots = page.locator('button[aria-haspopup="menu"][aria-label^="More actions"]').first();
      await dots.waitFor();
      await dots.click(); assert.equal(await count(page), 1);
      await dots.click(); assert.equal(await count(page), 0);
      await dots.click(); assert.equal(await count(page), 1);
      await page.mouse.click(700, 120); assert.equal(await count(page), 0);
    } finally { await close(); }
  });
});
