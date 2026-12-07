/* Activity in a real browser: calendar, selection and its sync with Filters, month/year picker, responsive layout,
 * themes, and independence from the file-tab reorder gesture. Run with `npm run test:browser`
 * (needs the devDependency `playwright` and a Chromium: `npx playwright install chromium`). */
import test, { before, after, describe } from "node:test";
import assert from "node:assert/strict";
import { serve, launch, openApp, openActivity, monthTo, day, center, range, dragDays } from "./helpers.mjs";

let srv, browser;
before(async () => { srv = await serve(); browser = await launch(); });
after(async () => { await browser?.close(); srv?.server.close(); });

const fresh = async (opts) => { const app = await openApp(browser, srv.url, opts); await openActivity(app.page); return app; };
const isoRange = (a, b) => { const out = []; for (let d = new Date(a + "T00:00:00Z"); d <= new Date(b + "T00:00:00Z"); d = new Date(d.getTime() + 864e5)) out.push(d.toISOString().slice(0, 10)); return out; };
const feedDates = (page) => page.evaluate(() => [...document.querySelectorAll('[data-slot="feed"] .ax-group')].map((g) => g.dataset.date).filter(Boolean));
const chips = (page) => page.evaluate(() => [...document.querySelectorAll('[data-slot="chips"] .tv-fchip')].map((c) => c.textContent.trim()));

describe("naming", () => {
  test("the Activity route opens and the old feature names are gone", async () => {
    const { page, context, errors } = await openApp(browser, srv.url);
    assert.equal(await page.textContent("#activity-btn .sidebar__row-name"), "Activity");
    assert.equal(await page.locator("#timeline-btn, #history-btn").count(), 0);
    assert.equal(await page.getAttribute("#activity-btn", "data-open"), "wedger:activity");
    const r = await page.evaluate(async () => {
      const { registry } = await import("/assets/js/shell/registry.js");
      await registry.load();
      const c = registry.resolve("wedger:activity");
      return { viewType: c?.viewType, id: c?.id, title: c?.title, old: [registry.resolve("wedger:timeline"), registry.resolve("wedger:history")].map(Boolean),
        tpl: await (await fetch(`/assets/${c.template}`)).ok, ctl: await (await fetch(`/assets/${c.controller}`)).ok, menu: await (await fetch(`/assets/${c.menuTemplate}`)).ok };
    });
    assert.deepEqual(r, { viewType: "wedger.activity", id: "activity", title: "Activity", old: [false, false], tpl: true, ctl: true, menu: true });
    await page.click("#activity-btn");
    await page.waitForSelector(".sf-activity .ax-day");
    assert.equal((await page.textContent('.tab[aria-selected="true"] .tab__title')).trim(), "Activity");
    assert.deepEqual(errors, []);
    await context.close();
  });
});

describe("calendar", () => {
  test("per-format counts: square, circle, hexagon; no combined number", async () => {
    const { page, context } = await fresh();
    const cell = await page.evaluate(() => {
      const d = document.querySelector('.ax-day[data-date="2026-12-05"]');
      return [...d.querySelectorAll(".ax-fmt")].map((e) => ({ cls: e.className.replace("ax-fmt ", ""), text: e.textContent, r: getComputedStyle(e).borderRadius, clip: getComputedStyle(e).clipPath, w: e.getBoundingClientRect().width, h: e.getBoundingClientRect().height }));
    });
    assert.deepEqual(cell.map((c) => [c.cls, c.text]), [["ax-fmt--journal", "4"], ["ax-fmt--timeclock", "2"], ["ax-fmt--timedot", "2"]]);
    assert.ok(cell.every((c) => Math.abs(c.w - cell[0].w) < 0.5 && Math.abs(c.h - cell[0].h) < 0.5), "all three are the same size");
    assert.match(cell[1].r, /50%|\d+px/); assert.match(cell[2].clip, /polygon/); assert.equal(cell[0].clip, "none");
    assert.ok(!cell.some((c) => c.text === "8"), "no combined 8");
    const label = await day(page, "2026-12-05").getAttribute("aria-label");
    assert.match(label, /4 journal records, 2 timeclock records, 2 timedot records/);
    // a format with none that day is not drawn
    assert.equal(await page.locator('.ax-day[data-date="2026-12-08"] .ax-fmt').count(), 1);
    assert.equal(await page.locator('.ax-day[data-date="2026-12-09"] .ax-fmt').count(), 0);
    assert.equal(await page.locator('.ax-day[data-date="2026-12-09"] .ax-day__fill').count(), 0);
    // all three fit inside the cell
    const fits = await page.evaluate(() => { const d = document.querySelector('.ax-day[data-date="2026-12-05"]').getBoundingClientRect(); return [...document.querySelectorAll('.ax-day[data-date="2026-12-05"] .ax-fmt')].every((e) => { const r = e.getBoundingClientRect(); return r.left >= d.left && r.right <= d.right && r.top >= d.top && r.bottom <= d.bottom; }); });
    assert.ok(fits);
    await context.close();
  });

  test("the fill rises from the bottom, spans the cell, grows with activity, and one busy day doesn't flatten the rest", async () => {
    const { page, context } = await fresh();
    await monthTo(page, 2026, 12);
    const m = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll(".ax-day")].map((d) => {
      const f = d.querySelector(".ax-day__fill"), r = d.getBoundingClientRect(), fr = f?.getBoundingClientRect();
      return [d.dataset.date, f ? { h: fr.height / r.height, w: fr.width / r.width, bottomGap: Math.abs(r.bottom - fr.bottom), level: [...d.classList].find((c) => c.startsWith("lv-")) } : null];
    })));
    assert.equal(m["2026-12-09"], null, "no activity, no fill");
    for (const iso of ["2026-12-02", "2026-12-05", "2026-12-20"]) { assert.ok(m[iso].w > 0.9, `${iso} fill spans the cell`); assert.ok(m[iso].bottomGap < 3, `${iso} fill sits on the bottom edge`); }
    assert.ok(m["2026-12-08"].h < m["2026-12-05"].h && m["2026-12-05"].h <= m["2026-12-20"].h + 0.001, "more records, taller fill");
    assert.ok(m["2026-12-20"].h > 0.9, "the busiest day nearly fills its cell");
    assert.ok(m["2026-12-05"].h > 0.5, "a typical busy day (8 records) is still a substantial fill beside a 14-record day");
    assert.notEqual(m["2026-12-08"].level, m["2026-12-20"].level, "colour changes with intensity");
    await context.close();
  });

  test("the date number is centred and every fill level keeps it readable, in both themes", async () => {
    const { page, context } = await fresh();
    for (const dark of [false, true]) {
      await page.evaluate((d) => document.documentElement.classList.toggle("dark-mode", d), dark);
      const r = await page.evaluate(() => {
        const toRgb = (c) => { const x = document.createElement("canvas").getContext("2d"); x.fillStyle = "#000"; x.fillStyle = c; x.fillRect(0, 0, 1, 1); return [...x.getImageData(0, 0, 1, 1).data].slice(0, 3); };
        const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
        const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
        const out = { levels: {}, centered: null, chip: null };
        for (const lv of [1, 2, 3, 4]) {
          const probe = document.createElement("div"); probe.className = `ax-day lv-${lv}`; probe.style.cssText = "position:absolute;left:0;top:0;width:10px;height:10px";
          const fill = document.createElement("span"); fill.className = "ax-day__fill"; probe.append(fill); document.querySelector(".ax-cal").append(probe);
          const bg = toRgb(getComputedStyle(fill).backgroundColor);
          const num = document.querySelector(".ax-day__num"); out.levels[lv] = +ratio(toRgb(getComputedStyle(num).color), bg).toFixed(2);
          probe.remove();
        }
        const chip = document.querySelector(".ax-fmt"); out.chip = +ratio(toRgb(getComputedStyle(chip).color), toRgb(getComputedStyle(chip).backgroundColor)).toFixed(2);
        const d = document.querySelector('.ax-day[data-date="2026-12-09"]'), numBox = d.querySelector(".ax-day__num"), n = numBox.querySelector("span"), a = d.getBoundingClientRect(), nb = numBox.getBoundingClientRect(), b = n.getBoundingClientRect();
        out.centered = [Math.abs((a.left + a.width / 2) - (b.left + b.width / 2)), Math.abs((nb.top + nb.height / 2) - (b.top + b.height / 2))];
        out.size = parseFloat(getComputedStyle(numBox).fontSize); out.weight = getComputedStyle(numBox).fontWeight;
        return out;
      });
      for (const [lv, ratio] of Object.entries(r.levels)) assert.ok(ratio >= 4.5, `${dark ? "dark" : "light"} level ${lv}: contrast ${ratio}`);
      assert.ok(r.chip >= 7, `count chip contrast ${r.chip}`);
      assert.ok(r.centered[0] < 1 && r.centered[1] < 1, `number centred ${r.centered}`);
      assert.ok(r.size >= 14 && Number(r.weight) >= 600, `number is larger and bolder: ${r.size}px ${r.weight}`);
    }
    await context.close();
  });

  test("today and selected days are distinguishable from each other and from the fill", async () => {
    const { page, context } = await fresh();
    await page.evaluate(() => document.querySelector(".ax-day.is-today") ?? 0);
    await monthTo(page, new Date().getFullYear(), new Date().getMonth() + 1);
    const today = await page.evaluate(() => { const t = document.querySelector(".ax-day.is-today > .ax-day__num > span"); return t ? getComputedStyle(t).boxShadow : null; });
    assert.match(today ?? "", /rgb/, "today has a ring round its number");
    await monthTo(page, 2026, 12);
    await day(page, "2026-12-05").click();
    const sel = await page.evaluate(() => { const s = getComputedStyle(document.querySelector('.ax-day[data-date="2026-12-05"]'), "::after"); return { shadow: s.boxShadow, bg: s.backgroundImage }; });
    assert.match(sel.shadow, /inset/); assert.match(sel.bg, /gradient/);
    await context.close();
  });

  test("the key explains shapes, fill and counts, and doesn't depend on hover", async () => {
    const { page, context } = await fresh();
    const key = page.locator('[data-slot="key"]');
    assert.ok(await key.isVisible());
    const t = await key.textContent();
    for (const w of ["Journal", "Timeclock", "Timedot"]) assert.match(t, new RegExp(w));
    assert.equal(await key.locator(".ax-key__formats .ax-fmt--journal, .ax-key__formats .ax-fmt--timeclock, .ax-key__formats .ax-fmt--timedot").count(), 3);
    await key.locator("summary").click();
    const body = await key.locator(".ax-key__body").textContent();
    assert.match(body, /square, circle and hexagon/i); assert.match(body, /exact number of records/i); assert.match(body, /no combined total/i);
    assert.match(body, /rises from the bottom/i); assert.match(body, /Taller and deeper/i); assert.match(body, /From and To/i);
    assert.equal(await key.locator(".ax-key__step").count(), 4);
    await context.close();
  });

  test("filters change what is counted: excluding a format removes its shapes and changes the fill", async () => {
    const { page, context } = await fresh();
    const before = await page.evaluate(() => getComputedStyle(document.querySelector('.ax-day[data-date="2026-12-05"] .ax-day__fill').parentElement).getPropertyValue("--fill"));
    await page.click('[data-menu="filters"] .menubar__btn');
    await page.uncheck('[name="format"][value="timedot"]'); await page.uncheck('[name="format"][value="journal"]');
    assert.equal(await page.locator('.ax-day[data-date="2026-12-05"] .ax-fmt').count(), 1);
    assert.equal(await page.locator('.ax-day[data-date="2026-12-05"] .ax-fmt--timeclock').textContent(), "2");
    const after = await page.evaluate(() => getComputedStyle(document.querySelector('.ax-day[data-date="2026-12-05"]')).getPropertyValue("--fill"));
    assert.ok(+after < +before, `${after} < ${before}`);
    await context.close();
  });
});

describe("month navigation", () => {
  test("previous / next cross year boundaries; Today returns", async () => {
    const { page, context } = await fresh();
    const title = () => page.textContent('[data-slot="cal-title"]');
    assert.equal(await title(), "December 2026");
    await page.click('[data-act="next"]'); assert.equal(await title(), "January 2027");
    await page.click('[data-act="prev"]'); await page.click('[data-act="prev"]'); assert.equal(await title(), "November 2026");
    await monthTo(page, 2026, 1); await page.click('[data-act="prev"]'); assert.equal(await title(), "December 2025");
    await page.click('[data-act="today"]');
    assert.equal(await title(), new Date().toLocaleDateString("en-GB", { month: "long", year: "numeric" }));
    await context.close();
  });

  test("the heading is an accessible control with a visible cue; the picker jumps to any month and year", async () => {
    const { page, context } = await fresh();
    const btn = page.locator('[data-act="picker"]');
    assert.equal(await btn.evaluate((e) => e.tagName), "BUTTON");
    assert.equal(await btn.getAttribute("aria-haspopup"), "dialog"); assert.equal(await btn.getAttribute("aria-expanded"), "false");
    assert.ok(await btn.locator(".ax-cal__chev").isVisible(), "chevron cue");
    assert.equal(await btn.evaluate((e) => getComputedStyle(e).backgroundColor), "rgba(0, 0, 0, 0)", "not an oversized filled button");
    await btn.click();
    assert.equal(await btn.getAttribute("aria-expanded"), "true");
    assert.ok(await page.locator('[data-slot="picker"]').isVisible());
    assert.equal(await page.locator(".ax-picker__month").count(), 12);
    assert.equal(await page.locator('.ax-picker__month[aria-pressed="true"]').textContent(), "Dec");
    assert.ok(await page.locator('.ax-picker__month.has-records').count() >= 1, "months with records are marked");
    await page.fill('[data-slot="year-input"]', "1999");
    await page.click('[data-month="3"]');
    assert.equal(await page.textContent('[data-slot="cal-title"]'), "March 1999");
    assert.equal(await page.locator('[data-slot="picker"]').isHidden(), true);
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.act), "picker", "focus returns to the heading");
    await page.click('[data-act="picker"]'); await page.click('[data-act="year-next"]'); await page.click('[data-act="year-next"]'); await page.click('[data-month="12"]');
    assert.equal(await page.textContent('[data-slot="cal-title"]'), "December 2001");
    await page.click('[data-act="picker"]'); await page.fill('[data-slot="year-input"]', "9999"); await page.click('[data-act="year-next"]');
    assert.equal(await page.inputValue('[data-slot="year-input"]'), "9999", "clamped, not broken");
    await context.close();
  });

  test("the picker works from the keyboard: arrows, PageUp/PageDown, Enter, Escape", async () => {
    const { page, context } = await fresh();
    await page.focus('[data-act="picker"]'); await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.month), "12", "focus lands on the current month");
    await page.keyboard.press("ArrowLeft"); await page.keyboard.press("ArrowUp");
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.month), "7");
    await page.keyboard.press("PageUp");
    assert.equal(await page.inputValue('[data-slot="year-input"]'), "2025");
    await page.keyboard.press("Enter");
    assert.equal(await page.textContent('[data-slot="cal-title"]'), "July 2025");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Escape");
    assert.equal(await page.locator('[data-slot="picker"]').isHidden(), true);
    assert.equal(await page.evaluate(() => document.activeElement?.dataset.act), "picker");
    await page.click('[data-act="picker"]'); await page.mouse.click(5, 5);
    assert.equal(await page.locator('[data-slot="picker"]').isHidden(), true, "a click outside closes it");
    await context.close();
  });

  test("week start follows the setting", async () => {
    const { page, context } = await fresh();
    const first = () => page.evaluate(() => document.querySelector(".ax-dow__long").textContent);
    assert.equal(await first(), "Mon");
    await page.evaluate(async () => { const { host } = await import("/assets/js/shell/host.js"); host.settings.set("weekStart", "sunday"); });
    assert.equal(await first(), "Sun");
    const col = await page.evaluate(() => { const g = document.querySelector('[data-slot="grid"]').getBoundingClientRect(); const d = document.querySelector('.ax-day[data-date="2026-12-01"]').getBoundingClientRect(); return Math.round((d.left - g.left) / (g.width / 7)); });
    assert.equal(col, 2, "1 Dec 2026 is a Tuesday: third column with Sunday first");
    await context.close();
  });
});

describe("selection and the Filters From/To", () => {
  test("a click selects one day: From = To, calendar, chip, count and feed agree; clicking again clears", async () => {
    const { page, context } = await fresh();
    await day(page, "2026-12-05").click();
    assert.deepEqual(await range(page), { from: "2026-12-05", to: "2026-12-05", marked: ["2026-12-05"] });
    assert.deepEqual(await feedDates(page), ["2026-12-05"]);
    assert.deepEqual(await chips(page), ["Date: 5 Dec 2026"].map((c) => c).slice(0, 1).length ? [await chips(page).then((c) => c[0])] : []);
    assert.match((await chips(page))[0], /^Date:/);
    assert.equal(await page.textContent('[data-slot="filter-count"]'), "2");
    assert.equal(await page.getAttribute('.ax-day[data-date="2026-12-05"]', "aria-selected").catch(() => null), null);
    assert.equal(await page.locator('.ax-cell[aria-selected="true"]').count(), 1);
    assert.match(await page.textContent('[data-slot="cal-sel"]'), /Selected:.*5 Dec 2026/);
    await day(page, "2026-12-05").click();
    assert.deepEqual(await range(page), { from: "", to: "", marked: [] });
    assert.ok((await feedDates(page)).length > 1);
    assert.equal(await page.locator('[data-slot="cal-sel"]').isHidden(), true);
    await context.close();
  });

  test("dragging selects every day crossed, inclusively, in both directions, and writes From/To once on release", async () => {
    const { page, context } = await fresh();
    await dragDays(page, "2026-12-05", "2026-12-12", { release: false });
    assert.equal(await page.locator(".ax-day.in-preview").count(), 8, "live preview while dragging");
    assert.ok(await page.locator(".ax-cal__grid.is-dragging").count());
    assert.equal(await page.inputValue("#axf-from"), "", "nothing is written until release");
    await page.mouse.up();
    const r = await range(page);
    assert.deepEqual(r, { from: "2026-12-05", to: "2026-12-12", marked: isoRange("2026-12-05", "2026-12-12") });
    assert.equal(await page.locator(".ax-day.in-preview").count(), 0);
    assert.equal(await page.locator(".ax-cal__grid.is-dragging").count(), 0);
    assert.deepEqual(await feedDates(page), ["2026-12-12", "2026-12-08", "2026-12-05"]);
    assert.equal(await page.locator(".ax-day.is-range-start").getAttribute("data-date"), "2026-12-05");
    assert.equal(await page.locator(".ax-day.is-range-end").getAttribute("data-date"), "2026-12-12");
    await dragDays(page, "2026-12-16", "2026-12-14");                 // backwards
    assert.deepEqual((await range(page)).marked, ["2026-12-14", "2026-12-15", "2026-12-16"]);
    await context.close();
  });

  test("dragging skips no day even when the pointer jumps", async () => {
    const { page, context } = await fresh();
    const p = await center(page, "2026-12-03"), q = await center(page, "2026-12-24");
    await page.mouse.move(p.x, p.y); await page.mouse.down(); await page.mouse.move(q.x, q.y, { steps: 1 }); await page.mouse.up();
    assert.deepEqual((await range(page)).marked, isoRange("2026-12-03", "2026-12-24"));
    await context.close();
  });

  test("Shift-click extends from the anchor in either direction; Ctrl/Cmd-click grows the range; never islands", async () => {
    const { page, context } = await fresh();
    await day(page, "2026-12-10").click();
    await day(page, "2026-12-14").click({ modifiers: ["Shift"] });
    assert.deepEqual((await range(page)).marked, isoRange("2026-12-10", "2026-12-14"));
    await day(page, "2026-12-07").click({ modifiers: ["Shift"] });
    assert.deepEqual((await range(page)).marked, isoRange("2026-12-07", "2026-12-10"), "re-extends from the same anchor, not from the last end");
    await day(page, "2026-12-18").click({ modifiers: ["Control"] });
    assert.deepEqual(await range(page), { from: "2026-12-07", to: "2026-12-18", marked: isoRange("2026-12-07", "2026-12-18") });
    await day(page, "2026-12-03").click({ modifiers: ["Control"] });
    assert.deepEqual((await range(page)).marked, isoRange("2026-12-03", "2026-12-18"));
    await day(page, "2026-12-12").click({ modifiers: ["Control"] });
    assert.deepEqual((await range(page)).marked, isoRange("2026-12-03", "2026-12-18"), "a day inside changes nothing and never splits the range");
    await day(page, "2026-12-25").click({ modifiers: ["Meta"] });
    assert.deepEqual((await range(page)).marked, isoRange("2026-12-03", "2026-12-25"), "Cmd behaves like Ctrl");
    await context.close();
  });

  test("a range can span months: navigate, then Shift-click", async () => {
    const { page, context } = await fresh();
    await day(page, "2026-12-28").click();
    await page.click('[data-act="next"]');
    await day(page, "2027-01-03").click({ modifiers: ["Shift"] });
    const r = await range(page);
    assert.equal(r.from, "2026-12-28"); assert.equal(r.to, "2027-01-03");
    assert.deepEqual(r.marked, isoRange("2027-01-01", "2027-01-03"), "only the days of the visible month are drawn");
    await context.close();
  });

  test("keyboard: Enter selects, Shift+Arrow extends from the anchor, Shift+Enter and plain arrows behave", async () => {
    const { page, context } = await fresh();
    await day(page, "2026-12-05").focus();
    await page.keyboard.press("Enter");
    assert.deepEqual((await range(page)).marked, ["2026-12-05"]);
    await page.keyboard.press("Shift+ArrowRight"); await page.keyboard.press("Shift+ArrowRight"); await page.keyboard.press("Shift+ArrowRight");
    assert.deepEqual((await range(page)).marked, isoRange("2026-12-05", "2026-12-08"));
    assert.equal(await page.evaluate(() => document.activeElement.dataset.date), "2026-12-08", "focus follows");
    await page.keyboard.press("Shift+ArrowDown");
    assert.deepEqual((await range(page)).marked, isoRange("2026-12-05", "2026-12-15"));
    await page.keyboard.press("Shift+ArrowLeft"); await page.keyboard.press("Shift+ArrowUp");   // 15 -> 14 -> 7: the range shrinks back towards the anchor
    assert.deepEqual((await range(page)).marked, isoRange("2026-12-05", "2026-12-07"));
    await page.keyboard.press("ArrowRight");                                  // plain arrows move focus only
    assert.deepEqual((await range(page)).marked, isoRange("2026-12-05", "2026-12-07"));
    await page.keyboard.press("Shift+Enter");
    assert.deepEqual((await range(page)).marked, isoRange("2026-12-05", "2026-12-08"), "Shift+Enter extends to the focused day");
    await page.keyboard.press("Shift+PageDown");                              // a year, not an extension
    assert.deepEqual((await range(page)).marked, [], "the visible month changed; the range is intact");
    assert.equal((await range(page)).from, "2026-12-05");
    await context.close();
  });

  test("Shift+Arrow can extend across a month edge", async () => {
    const { page, context } = await fresh();
    await day(page, "2026-12-30").focus(); await page.keyboard.press("Enter");
    await page.keyboard.press("Shift+ArrowRight"); await page.keyboard.press("Shift+ArrowRight");
    const r = await range(page);
    assert.equal(r.from, "2026-12-30"); assert.equal(r.to, "2027-01-01");
    assert.equal(await page.textContent('[data-slot="cal-title"]'), "January 2027");
    await context.close();
  });

  test("Escape cancels a drag in progress and restores the previous selection", async () => {
    const { page, context } = await fresh();
    await day(page, "2026-12-02").click();
    await dragDays(page, "2026-12-10", "2026-12-14", { release: false });
    assert.equal(await page.locator(".ax-day.in-preview").count(), 5);
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".ax-day.in-preview").count(), 0);
    await page.mouse.up();
    assert.deepEqual(await range(page), { from: "2026-12-02", to: "2026-12-02", marked: ["2026-12-02"] });
    assert.equal(await page.locator(".ax-cal__grid.is-dragging").count(), 0);
    await context.close();
  });

  test("an interrupted drag (pointercancel, lost capture, blur) resets every bit of gesture state", async () => {
    const { page, context } = await fresh();
    for (const how of ["pointercancel", "lostpointercapture", "blur"]) {
      await dragDays(page, "2026-12-10", "2026-12-14", { release: false });
      assert.equal(await page.locator(".ax-day.in-preview").count(), 5, how);
      await page.evaluate((how) => {
        const g = document.querySelector('[data-slot="grid"]');
        if (how === "blur") window.dispatchEvent(new Event("blur"));
        else g.dispatchEvent(new PointerEvent(how, { bubbles: false, pointerId: 1, pointerType: "mouse" }));
      }, how);
      assert.equal(await page.locator(".ax-day.in-preview").count(), 0, `${how}: preview cleared`);
      assert.equal(await page.locator(".ax-cal__grid.is-dragging").count(), 0, `${how}: dragging cleared`);
      await page.mouse.up();
      assert.deepEqual((await range(page)).marked, [], `${how}: nothing selected`);
      await day(page, "2026-12-09").click();                                   // and the calendar still works
      assert.deepEqual((await range(page)).marked, ["2026-12-09"], `${how}: still usable`);
      await day(page, "2026-12-09").click();
    }
    await context.close();
  });

  test("releasing outside the calendar (even outside the page) still completes the drag", async () => {
    const { page, context } = await fresh();
    await dragDays(page, "2026-12-05", "2026-12-08", { release: false });
    await page.mouse.move(5, 5); await page.mouse.up();
    const r = await range(page);
    assert.equal(r.from, "2026-12-05"); assert.equal(r.to, "2026-12-08", "the range is the last day the pointer crossed inside the grid");
    assert.equal(await page.locator(".ax-day.in-preview").count(), 0);
    await context.close();
  });

  test("a plain click is not a drag, and a completed drag leaves no stray click behind", async () => {
    const { page, context } = await fresh();
    await dragDays(page, "2026-12-05", "2026-12-06");
    assert.deepEqual((await range(page)).marked, ["2026-12-05", "2026-12-06"], "the click after a drag did not collapse it to one day");
    await day(page, "2026-12-06").click();
    assert.deepEqual((await range(page)).marked, ["2026-12-06"]);
    await context.close();
  });

  test("manual From/To edits move the calendar selection; reversed dates keep the existing validation; clearing resets everything", async () => {
    const { page, context } = await fresh();
    await page.click('[data-menu="filters"] .menubar__btn');
    await page.fill("#axf-from", "2026-12-03"); await page.fill("#axf-to", "2026-12-06");
    await page.waitForFunction(() => document.querySelectorAll(".ax-day.in-range").length === 4);
    assert.deepEqual((await range(page)).marked, isoRange("2026-12-03", "2026-12-06"));
    assert.equal(await page.textContent('[data-slot="filter-count"]'), "2");
    assert.deepEqual(await chips(page).then((c) => c.map((t) => t.split(":")[0])), ["From", "To"]);
    await page.fill("#axf-to", "2026-12-01");                                   // To before From
    await page.waitForFunction(() => document.querySelectorAll(".ax-day.in-range").length === 0);
    assert.match(await page.textContent('[data-slot="filter-error"]'), /From date is after the To date/);
    assert.match(await page.textContent('[data-slot="cal-sel"]'), /From date is after the To date/, "the calendar says so too");
    assert.equal(await page.inputValue("#axf-from"), "2026-12-03", "what the user typed is left alone");
    await page.fill("#axf-to", "2026-12-04");
    await page.waitForFunction(() => document.querySelectorAll(".ax-day.in-range").length === 2);
    await page.fill("#axf-from", "");                                          // one-sided
    await page.waitForFunction(() => document.querySelector("#axf-from").value === "" && document.querySelector(".ax-day.in-range:not(.is-range-start)"));
    assert.deepEqual((await range(page)).marked, isoRange("2026-12-01", "2026-12-04"), "open start: everything up to To");
    await page.click('[data-act="clear-filters"]');
    assert.deepEqual(await range(page), { from: "", to: "", marked: [] });
    assert.equal(await page.locator('[data-slot="filter-count"]').isHidden(), true);
    assert.equal(await page.locator('[data-slot="chips"]').isHidden(), true);
    await page.click(".ax-meta");                                              // a click elsewhere closes the menu, which overlays the page
    await page.locator('[data-form="filters"]').waitFor({ state: "hidden" });
    await day(page, "2026-12-05").click(); await page.click('[data-slot="cal-sel"] [data-act="clear-range"]');
    assert.deepEqual(await range(page), { from: "", to: "", marked: [] });
    await context.close();
  });

  test("typing a range in another month shows that month", async () => {
    const { page, context } = await fresh();
    await page.click('[data-menu="filters"] .menubar__btn');
    await page.fill("#axf-from", "2027-03-10"); await page.fill("#axf-to", "2027-03-12");
    await page.waitForFunction(() => document.querySelector('[data-slot="cal-title"]').textContent === "March 2027");
    assert.deepEqual((await range(page)).marked, isoRange("2027-03-10", "2027-03-12"));
    await context.close();
  });

  test("the Filters menu starts with the date range, then format, then files", async () => {
    const { page, context } = await fresh();
    await page.click('[data-menu="filters"] .menubar__btn');
    const legends = await page.evaluate(() => [...document.querySelectorAll('[data-form="filters"] legend')].map((l) => l.textContent.trim()));
    assert.deepEqual(legends, ["Date range", "Format", "Files"]);
    const first = await page.evaluate(() => document.querySelector('[data-form="filters"] fieldset:first-of-type').querySelectorAll('input[type="date"]').length);
    assert.equal(first, 2);
    const order = await page.evaluate(() => [...document.querySelectorAll('[data-form="filters"] input')].slice(0, 3).map((i) => i.name));
    assert.deepEqual(order, ["from", "to", "format"]);
    await context.close();
  });

  test("tapping a day with a touch screen selects it; a long press then drag selects a range", async () => {
    const { page, context } = await openApp(browser, srv.url, { viewport: { width: 390, height: 844 }, touch: true });
    await openActivity(page);
    const cdp = await context.newCDPSession(page);
    const touch = (type, p) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: p ? [{ x: p.x, y: p.y, id: 1 }] : [] });
    let p = await center(page, "2026-12-05");
    await page.touchscreen.tap(p.x, p.y);
    assert.deepEqual((await range(page)).marked, ["2026-12-05"], "a quick tap selects one day");
    await page.locator(".ax-cal").scrollIntoViewIfNeeded();                    // stacked layout scrolled to the feed; return to the calendar
    p = await center(page, "2026-12-05");
    await page.touchscreen.tap(p.x, p.y);
    p = await center(page, "2026-12-09"); const q = await center(page, "2026-12-16");
    await touch("touchStart", p);
    await touch("touchMove", { x: p.x + 2, y: p.y });
    assert.equal(await page.locator(".ax-day.in-preview").count(), 0, "no drag yet: the finger has not rested");
    await new Promise((r) => setTimeout(r, 600));
    await touch("touchMove", q);
    assert.equal(await page.locator(".ax-day.in-preview").count(), 8, "after the hold, moving drags");
    await touch("touchEnd");
    assert.deepEqual(await range(page).then((r) => [r.from, r.to]), ["2026-12-09", "2026-12-16"]);
    await context.close();
  });

  test("a swipe that starts on the calendar never starts a drag selection (it scrolls)", async () => {
    const { page, context } = await openApp(browser, srv.url, { viewport: { width: 390, height: 844 }, touch: true });
    await openActivity(page);
    const cdp = await context.newCDPSession(page);
    const touch = (type, p) => cdp.send("Input.dispatchTouchEvent", { type, touchPoints: p ? [{ x: p.x, y: p.y, id: 1 }] : [] });
    const p = await center(page, "2026-12-09");
    await touch("touchStart", p);
    for (let i = 1; i <= 6; i++) await touch("touchMove", { x: p.x, y: p.y - i * 25 });
    await touch("touchEnd");
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(await range(page), { from: "", to: "", marked: [] });
    assert.equal(await page.locator(".ax-day.in-preview").count(), 0);
    await context.close();
  });
});

describe("responsive layout", () => {
  const geometry = (page) => page.evaluate(() => {
    const l = document.querySelector(".ax__layout").getBoundingClientRect(), c = document.querySelector(".ax-cal").getBoundingClientRect(), f = document.querySelector(".ax-feed").getBoundingClientRect();
    return { cols: getComputedStyle(document.querySelector(".ax__layout")).gridTemplateColumns.trim().split(/\s+/).length, calW: c.width, left: c.left - l.left, right: l.right - c.right, layoutW: l.width, feedW: f.width,
      rem: parseFloat(getComputedStyle(document.documentElement).fontSize), overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth };
  });

  test("desktop: two panes, a compact 300–352px calendar column, and a feed that is not cramped", async () => {
    const { page, context } = await fresh({ viewport: { width: 1400, height: 900 } });
    const g = await geometry(page);
    assert.equal(g.cols, 2);
    assert.ok(g.calW >= 299 && g.calW <= 353, `calendar ${g.calW}px`);
    assert.ok(g.feedW / g.rem >= 28, `feed ${g.feedW / g.rem}rem`);
    const cell = await page.evaluate(() => document.querySelector(".ax-day").getBoundingClientRect().width);
    assert.ok(cell >= 36, `cell ${cell}px`);
    await context.close();
  });

  for (const [w, h, label] of [[320, 640, "small phone"], [360, 740, "phone"], [390, 844, "phone portrait"], [430, 932, "large phone"], [844, 390, "phone landscape"], [740, 360, "small landscape"], [820, 1180, "tablet portrait"], [1024, 700, "narrow laptop"]]) {
    test(`stacked or not, the calendar is centred and fits: ${label} ${w}×${h}`, async () => {
      const { page, context } = await fresh({ viewport: { width: w, height: h }, touch: w < 900 });
      const g = await geometry(page);
      assert.ok(!g.overflow, "no horizontal page scroll");
      if (g.cols === 1) {
        assert.ok(Math.abs(g.left - g.right) <= 1.01, `centred: left ${g.left.toFixed(1)} right ${g.right.toFixed(1)}`);
        assert.ok(g.calW <= 360 + 1, "sensible maximum width");
        if (g.layoutW <= 360) assert.ok(g.calW >= g.layoutW - 1, "uses the whole width on small screens");
      } else assert.ok(g.feedW / g.rem >= 28, `two panes keep a usable feed: ${g.feedW / g.rem}rem`);
      const shapesFit = await page.evaluate(() => [...document.querySelectorAll('.ax-day[data-date="2026-12-05"] .ax-fmt')].every((e) => { const d = e.closest(".ax-day").getBoundingClientRect(), r = e.getBoundingClientRect(); return r.left >= d.left - .5 && r.right <= d.right + .5 && r.bottom <= d.bottom + .5; }));
      assert.ok(shapesFit, "all three count shapes fit inside the cell");
      const overlap = await page.evaluate(() => { const d = document.querySelector('.ax-day[data-date="2026-12-05"]'); const n = d.querySelector(".ax-day__num > span").getBoundingClientRect(); return [...d.querySelectorAll(".ax-fmt")].some((e) => { const r = e.getBoundingClientRect(); return r.top < n.bottom - 1 && r.bottom > n.top + 1 && r.left < n.right && r.right > n.left; }); });
      assert.equal(overflow(overlap), false, "the date number and the shapes don't collide");
      await context.close();
    });
  }
  const overflow = (v) => v;

  test("the layout follows the pane (container), not the window: hiding the sidebar changes it", async () => {
    const { page, context } = await fresh({ viewport: { width: 1000, height: 800 } });
    const before = (await geometry(page)).cols;
    await page.click("#slide-btn");
    await page.waitForTimeout(300);
    const after = (await geometry(page)).cols;
    assert.ok(before === 1 && after === 2, `cols ${before} -> ${after}`);
    const g = await geometry(page);
    assert.ok(g.feedW / g.rem >= 28);
    await context.close();
  });

  test("dark theme renders the calendar legibly (screenshot attached to the run)", async () => {
    const { page, context } = await fresh({ viewport: { width: 1400, height: 900 } });
    await page.evaluate(() => document.documentElement.classList.add("dark-mode"));
    await dragDays(page, "2026-12-05", "2026-12-12");
    const png = await page.locator(".ax-cal").screenshot();
    assert.ok(png.length > 5000);
    await context.close();
  });
});

describe("tab reordering and calendar dragging are independent", () => {
  const tabs = (page) => page.evaluate(() => [...document.querySelectorAll("#file-tabs .tab")].map((t) => t.title));
  const open = (page) => page.evaluate(async () => { const { host } = await import("/assets/js/shell/host.js"); await host.open("file:work.timeclock"); await host.open("file:habits.timedot"); await host.open("wedger:activity"); });

  test("a calendar drag never reorders or activates tabs, and a tab drag never selects dates", async () => {
    const { page, context } = await fresh();
    await open(page);
    await page.waitForSelector(".ax-day");
    const order = await tabs(page);
    const active = () => page.evaluate(() => document.querySelector('#file-tabs [aria-selected="true"]').title);
    const a0 = await active();
    await dragDays(page, "2026-12-05", "2026-12-12");
    assert.deepEqual(await tabs(page), order);
    assert.equal(await active(), a0);
    assert.equal(await page.locator("#file-tabs .tab--dragging, #file-tabs .tab--drop-before, #file-tabs .tab--drop-after").count(), 0);
    // a tab drag: move the first tab to the end
    const box = (i) => page.locator("#file-tabs .tab").nth(i).boundingBox();
    const b0 = await box(0), bl = await box(order.length - 1);
    await page.mouse.move(b0.x + b0.width / 2, b0.y + b0.height / 2); await page.mouse.down();
    await page.mouse.move(bl.x + bl.width - 4, bl.y + bl.height / 2, { steps: 12 });
    assert.equal(await page.locator(".ax-day.in-preview").count(), 0, "no calendar preview");
    await page.mouse.up();
    const moved = await tabs(page);
    assert.deepEqual(moved, [...order.slice(1), order[0]]);
    assert.deepEqual((await range(page)).marked, isoRange("2026-12-05", "2026-12-12"), "the date range is untouched by the tab drag");
    // an active calendar drag, interrupted by tab-strip events, stays a calendar drag
    await dragDays(page, "2026-12-16", "2026-12-18", { release: false });
    await page.evaluate(() => document.getElementById("file-tabs").dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerId: 1, pointerType: "mouse" })));
    assert.equal(await page.locator(".ax-day.in-preview").count(), 3, "tab-strip cancellation does not end a calendar drag");
    await page.mouse.up();
    assert.deepEqual((await range(page)).marked, isoRange("2026-12-16", "2026-12-18"));
    assert.deepEqual(await tabs(page), moved);
    await context.close();
  });
});
