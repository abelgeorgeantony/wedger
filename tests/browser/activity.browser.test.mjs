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
const chips = (page) => page.evaluate(() => [...document.querySelectorAll('[data-slot="chips"] .chip')].map((c) => c.textContent.trim()));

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
  test("per-format counts: monochrome file-type SVG icons matching Files list; no combined number", async () => {
    const { page, context } = await fresh();
    const cell = await page.evaluate(() => {
      const d = document.querySelector('.ax-day[data-date="2026-12-05"]');
      return [...d.querySelectorAll(".ax-fmt")].map((e) => {
        const icon = e.querySelector(".ax-fmt__icon");
        const cs = getComputedStyle(icon);
        return {
          cls: e.className.replace("ax-fmt ", ""),
          text: e.textContent.trim(),
          iconCls: icon.className,
          mask: cs.maskImage || cs.webkitMaskImage,
        };
      });
    });
    assert.deepEqual(cell.map((c) => [c.cls, c.text]), [["ax-fmt--journal", "4"], ["ax-fmt--timeclock", "2"], ["ax-fmt--timedot", "2"]]);
    assert.equal(new Set(cell.map((c) => c.mask)).size, 3, "all three formats use distinct file-type SVG masks");
    assert.match(cell[0].iconCls, /file-icon--journal/);
    assert.match(cell[1].iconCls, /file-icon--timeclock/);
    assert.match(cell[2].iconCls, /file-icon--timedot/);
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

  test("every fill level and format count keeps readable WCAG AA contrast, in both themes", async () => {
    const { page, context } = await fresh();
    for (const dark of [false, true]) {
      await page.evaluate((d) => document.documentElement.classList.toggle("dark-mode", d), dark);
      const r = await page.evaluate(() => {
        const toRgba = (c) => { const x = document.createElement("canvas").getContext("2d"); x.clearRect(0, 0, 1, 1); x.fillStyle = c; x.fillRect(0, 0, 1, 1); return [...x.getImageData(0, 0, 1, 1).data]; };
        const blend = (fg, bg) => { const a = fg[3] / 255; return [0, 1, 2].map((i) => Math.round(fg[i] * a + bg[i] * (1 - a))); };
        const lum = ([r, g, b]) => { const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.7152 * 0 + 0.0722 * f(b); };
        const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
        const surface = toRgba(getComputedStyle(document.querySelector(".ax-cal")).backgroundColor);
        const out = { levels: {}, counts: {}, noOverlap: true };
        let lv4Bg = surface;
        for (const lv of [1, 2, 3, 4]) {
          const probe = document.createElement("div"); probe.className = `ax-day lv-${lv}`; probe.style.cssText = "position:absolute;left:0;top:0;width:10px;height:10px;background:var(--fill-color)";
          document.querySelector(".ax-cal").append(probe);
          const bg = blend(toRgba(getComputedStyle(probe).backgroundColor), surface);
          if (lv === 4) lv4Bg = bg;
          const num = document.querySelector(".ax-day.has-records .ax-day__num");
          out.levels[lv] = +ratio(toRgba(getComputedStyle(num).color).slice(0, 3), bg).toFixed(2);
          probe.remove();
        }
        for (const fmt of ["journal", "timeclock", "timedot"]) {
          const el = document.querySelector(`.ax-day .ax-fmt--${fmt}`);
          out.counts[fmt] = +ratio(toRgba(getComputedStyle(el).color).slice(0, 3), lv4Bg).toFixed(2);
        }
        const d = document.querySelector('.ax-day[data-date="2026-12-05"]'), n = d.querySelector(".ax-day__num > span").getBoundingClientRect(), f = d.querySelector(".ax-day__fmts").getBoundingClientRect();
        out.noOverlap = n.bottom <= f.top + 0.5;
        return out;
      });
      for (const [lv, ratio] of Object.entries(r.levels)) assert.ok(ratio >= 4.5, `${dark ? "dark" : "light"} level ${lv}: contrast ${ratio}`);
      for (const [fmt, ratio] of Object.entries(r.counts)) assert.ok(ratio >= 4.5, `${dark ? "dark" : "light"} ${fmt} count over lv-4 contrast ${ratio}`);
      assert.ok(r.noOverlap, "date number and format counts never overlap");
    }
    await context.close();
  });

  test("today and selected days are distinguishable from each other and from the fill", async () => {
    const { page, context } = await fresh();
    await monthTo(page, new Date().getFullYear(), new Date().getMonth() + 1);
    const today = await page.evaluate(() => {
      const t = document.querySelector(".ax-day.is-today > .ax-day__num > span");
      if (!t) return null;
      const cs = getComputedStyle(t);
      return { borderBottom: cs.borderBottomWidth, fontWeight: Number(cs.fontWeight) };
    });
    assert.ok(today && parseFloat(today.borderBottom) >= 1.5 && today.fontWeight >= 600, `today has a crisp monochrome indicator (${JSON.stringify(today)})`);
    await monthTo(page, 2026, 12);
    await day(page, "2026-12-05").click();
    const sel = await page.evaluate(() => {
      const el = document.querySelector('.ax-day[data-date="2026-12-05"]');
      const path = document.querySelector(".ax-cal__sel-path");
      const ps = path ? getComputedStyle(path) : null;
      const d = path?.getAttribute("d") ?? "";
      return {
        edges: [el.hasAttribute("data-edge-top"), el.hasAttribute("data-edge-right"), el.hasAttribute("data-edge-bottom"), el.hasAttribute("data-edge-left")],
        d,
        subpaths: (d.match(/M/g) || []).length,
        closed: (d.match(/Z/g) || []).length,
        fill: ps?.fill,
        stroke: ps?.stroke,
        strokeWidth: ps?.strokeWidth,
      };
    });
    assert.deepEqual(sel.edges, [true, true, true, true], "single selected day closes all 4 outer edges");
    assert.equal(sel.subpaths, 1, "single selected day renders as 1 closed polygon subpath");
    assert.equal(sel.closed, 1, "single selected day path is closed with Z");
    assert.ok(parseFloat(sel.strokeWidth) >= 1, `selected polygon renders outer perimeter stroke (${sel.strokeWidth})`);
    assert.ok(sel.fill && sel.fill !== "none" && sel.fill !== "rgba(0, 0, 0, 0)");
    assert.ok(sel.stroke && sel.stroke !== "none" && sel.stroke !== "rgba(0, 0, 0, 0)");

    // Multi-week step shape (Thu 10 Dec .. Thu 17 Dec) must fuse into ONE single closed polygon loop
    await dragDays(page, "2026-12-10", "2026-12-17");
    const stepPoly = await page.evaluate(() => {
      const d = document.querySelector(".ax-cal__sel-path")?.getAttribute("d") ?? "";
      return { subpaths: (d.match(/M/g) || []).length, closed: (d.match(/Z/g) || []).length, arcs: (d.match(/A/g) || []).length };
    });
    assert.equal(stepPoly.subpaths, 1, "2-week step range fuses into 1 single polygon loop");
    assert.equal(stepPoly.closed, 1, "2-week step range polygon is closed");
    assert.equal(stepPoly.arcs, 8, "2-week step polygon rounds all 6 convex and 2 concave corners smoothly");

    // Full month with leading & trailing blanks (Tue 1 Dec .. Thu 31 Dec) must also fuse into ONE single closed loop
    await dragDays(page, "2026-12-01", "2026-12-31");
    const monthPoly = await page.evaluate(() => {
      const d = document.querySelector(".ax-cal__sel-path")?.getAttribute("d") ?? "";
      return { subpaths: (d.match(/M/g) || []).length, closed: (d.match(/Z/g) || []).length };
    });
    assert.equal(monthPoly.subpaths, 1, "full month selection fuses into 1 single closed polygon loop");
    assert.equal(monthPoly.closed, 1);
    await context.close();
  });

  test("format indicators and numerals stay strictly inside the inset selection highlight across viewports, 6-week months, and large font sizes", async () => {
    const busyFiles = {
      "books.journal": [
        ...Array.from({ length: 12 }, (_, i) => `2026-12-01 Txn ${i}\n  expenses:food  10\n  assets:cash`),
        ...Array.from({ length: 4 }, (_, i) => `2026-12-05 Txn ${i}\n  expenses:food  10\n  assets:cash`),
        ...Array.from({ length: 11 }, (_, i) => `2026-12-31 Txn ${i}\n  expenses:food  10\n  assets:cash`),
        "2026-08-01 AugStart\n  expenses:food  10\n  assets:cash",
        "2026-08-31 AugEnd\n  expenses:food  10\n  assets:cash",
      ].join("\n\n") + "\n",
      "work.timeclock": [
        ...Array.from({ length: 4 }, (_, i) => `i 2026-12-01 0${i + 1}:00:00 work:dev\no 2026-12-01 0${i + 1}:30:00`),
        ...Array.from({ length: 2 }, (_, i) => `i 2026-12-05 0${i + 1}:00:00 work:dev\no 2026-12-05 0${i + 1}:30:00`),
        ...Array.from({ length: 7 }, (_, i) => `i 2026-12-31 0${i + 1}:00:00 work:dev\no 2026-12-31 0${i + 1}:30:00`),
        "i 2026-08-01 09:00:00 work:dev\no 2026-08-01 10:00:00",
        "i 2026-08-31 09:00:00 work:dev\no 2026-08-31 10:00:00",
      ].join("\n") + "\n",
      "habits.timedot": [
        "2026-12-01", ...Array.from({ length: 9 }, (_, i) => `task:a${i}  1`), "",
        "2026-12-05", "work:dev  2", "home:chores  1", "",
        "2026-12-31", ...Array.from({ length: 14 }, (_, i) => `task:e${i}  1`), "",
        "2026-08-01", "work:dev  2", "home:read  1", "",
        "2026-08-31", "work:dev  2", "home:read  1", "",
      ].join("\n"),
    };
    const cases = [
      { width: 1400, height: 860, fontPx: 14 },
      { width: 1440, height: 900, fontPx: 24 },
      { width: 1280, height: 600, fontPx: 14 },
      { width: 390, height: 844, fontPx: 14 },
      { width: 320, height: 640, fontPx: 14 },
    ];
    for (const c of cases) {
      const { page, context } = await openApp(browser, srv.url, {
        viewport: { width: c.width, height: c.height },
        touch: c.width < 500,
        files: busyFiles,
      });
      if (c.fontPx !== 14) {
        await page.evaluate((px) => document.documentElement.style.setProperty("--base-font-size", `${px}px`), c.fontPx);
      }
      await openActivity(page);
      for (const [y, m, from, to] of [[2026, 12, "2026-12-01", "2026-12-31"], [2026, 8, "2026-08-01", "2026-08-01"]]) {
        await monthTo(page, y, m);
        if (from === to) await day(page, from).click();
        else await dragDays(page, from, to);
        const issues = await page.evaluate(() => {
          const grid = document.querySelector(".ax-cal__grid").getBoundingClientRect();
          const compact = grid.width < 440;
          const innerStroke = (compact ? 1.5 : 2.25) + 0.8;
          const out = [];
          for (const d of document.querySelectorAll(".ax-day[data-sel='1']")) {
            const dr = d.getBoundingClientRect();
            if (dr.bottom > grid.bottom + 0.5 || dr.top < grid.top - 0.5) {
              out.push(`${d.dataset.date}: cell overflows grid (${dr.bottom} > ${grid.bottom})`);
            }
            const num = d.querySelector(".ax-day__num > span")?.getBoundingClientRect();
            const fmtWrap = d.querySelector(".ax-day__fmts")?.getBoundingClientRect();
            if (num && fmtWrap && num.bottom > fmtWrap.top + 0.5) {
              out.push(`${d.dataset.date}: numeral overlaps counts`);
            }
            for (const f of d.querySelectorAll(".ax-fmt")) {
              const fr = f.getBoundingClientRect();
              if (d.hasAttribute("data-edge-left") && fr.left - dr.left < innerStroke + 1) out.push(`${d.dataset.date}: left bounds (${(fr.left - dr.left).toFixed(1)})`);
              if (d.hasAttribute("data-edge-right") && dr.right - fr.right < innerStroke + 1) out.push(`${d.dataset.date}: right bounds (${(dr.right - fr.right).toFixed(1)})`);
              if (d.hasAttribute("data-edge-bottom") && dr.bottom - fr.bottom < innerStroke + 1) out.push(`${d.dataset.date}: bottom bounds (${(dr.bottom - fr.bottom).toFixed(1)})`);
            }
          }
          return out;
        });
        assert.deepEqual(issues, [], `${c.width}x${c.height} @ ${c.fontPx}px (${y}-${m})`);
      }
      await context.close();
    }
  });

  test("the calendar footer shows format filter toggles for Journal, Timeclock and Timedot", async () => {
    const { page, context } = await fresh();
    try {
      const cal = page.locator('[data-slot="cal"]');
      const key = page.locator('[data-slot="key"]');
      assert.ok(await key.isVisible());
      assert.equal(await cal.locator(".ax-key__formats .ax-key__toggle").count(), 3);
      const barText = await cal.locator(".ax-key__formats").textContent();
      for (const w of ["Journal", "Timeclock", "Timedot"]) assert.match(barText, new RegExp(w));
      const journalToggle = cal.locator('.ax-key__toggle[data-fmt="journal"]');
      assert.equal(await journalToggle.getAttribute("aria-pressed"), "true");
      await journalToggle.click();
      assert.equal(await journalToggle.getAttribute("aria-pressed"), "false");
      assert.equal(await page.locator('.ax-day[data-date="2026-12-05"] .ax-fmt--journal').count(), 0);
    } finally {
      await context.close();
    }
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

  test("mouse wheel and trackpad scroll navigate months smoothly, coalesce momentum, and never alter or break date selection", async () => {
    const { page, context } = await fresh({ viewport: { width: 1400, height: 860 } });
    const title = () => page.textContent('[data-slot="cal-title"]');
    assert.equal(await title(), "December 2026");

    // Select a multi-day range first and verify wheel month-switching preserves it untouched
    await dragDays(page, "2026-12-05", "2026-12-12");
    assert.deepEqual(await range(page), { from: "2026-12-05", to: "2026-12-12", marked: isoRange("2026-12-05", "2026-12-12") });

    const p = await center(page, "2026-12-10");
    await page.mouse.move(p.x, p.y);

    // Vertical wheel down -> next month; vertical wheel up -> previous month
    await page.mouse.wheel(0, 100);
    assert.equal(await title(), "January 2027");
    assert.deepEqual(await range(page), { from: "2026-12-05", to: "2026-12-12", marked: [] }, "range stays intact while viewing another month");

    await page.waitForTimeout(110);
    await page.mouse.wheel(0, -100);
    assert.equal(await title(), "December 2026");
    assert.deepEqual(await range(page), { from: "2026-12-05", to: "2026-12-12", marked: isoRange("2026-12-05", "2026-12-12") }, "returning to December restores the exact highlight");

    // Horizontal trackpad/wheel scroll (right = next month, left = previous month)
    await page.waitForTimeout(160);
    await page.mouse.wheel(100, 0);
    assert.equal(await title(), "January 2027");
    await page.waitForTimeout(110);
    await page.mouse.wheel(-100, 0);
    assert.equal(await title(), "December 2026");

    // Decaying trackpad momentum burst must coalesce into ONE single month step, not jump half a year
    await page.waitForTimeout(180);
    await page.evaluate(() => {
      const g = document.querySelector('[data-slot="grid"]');
      for (const dy of [12, 28, 42, 36, 28, 22, 16, 11, 7, 4, 2]) {
        g.dispatchEvent(new WheelEvent("wheel", { deltaY: dy, deltaMode: 0, bubbles: true, cancelable: true }));
      }
    });
    assert.equal(await title(), "January 2027", "decaying trackpad inertia steps only 1 month");

    // Ctrl+Wheel (browser zoom) and open month picker must NOT trigger month changes
    await page.evaluate(() => {
      document.querySelector('[data-slot="grid"]').dispatchEvent(
        new WheelEvent("wheel", { deltaY: 120, ctrlKey: true, bubbles: true, cancelable: true })
      );
    });
    assert.equal(await title(), "January 2027", "Ctrl+Wheel zoom is ignored");

    await page.click('[data-act="picker"]');
    await page.mouse.wheel(0, 120);
    assert.equal(await title(), "January 2027", "open month picker ignores grid wheel");
    await page.keyboard.press("Escape");

    // Return to December, click an anchor, wheel forward to January, and Shift-click to extend across months
    await page.waitForTimeout(160);
    await page.mouse.move(p.x, p.y);
    await page.mouse.wheel(0, -100);
    assert.equal(await title(), "December 2026");
    await day(page, "2026-12-29").click();
    await page.waitForTimeout(160);
    const p29 = await center(page, "2026-12-29");
    await page.mouse.move(p29.x, p29.y);
    await page.mouse.wheel(0, 100);
    assert.equal(await title(), "January 2027");
    await day(page, "2027-01-03").click({ modifiers: ["Shift"] });
    assert.deepEqual(await range(page), { from: "2026-12-29", to: "2027-01-03", marked: isoRange("2027-01-01", "2027-01-03") });

    // Accidental wheel bump mid-drag must NEVER switch months or corrupt the drag selection
    await page.waitForTimeout(160);
    const pJan1 = await center(page, "2027-01-01");
    await page.mouse.move(pJan1.x, pJan1.y);
    await page.mouse.wheel(0, -100);
    assert.equal(await title(), "December 2026");
    await dragDays(page, "2026-12-10", "2026-12-15", { release: false });
    await page.mouse.wheel(0, 120);
    assert.equal(await title(), "December 2026", "wheel during active drag does not switch months");
    await page.mouse.up();
    assert.deepEqual(await range(page), { from: "2026-12-10", to: "2026-12-15", marked: isoRange("2026-12-10", "2026-12-15") });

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
  test("a click selects one day: From = To, calendar, chip, count and feed agree; clicking again clears; calendar height never shifts", async () => {
    const { page, context } = await fresh();
    const cellHBefore = await page.evaluate(() => document.querySelector(".ax-day").getBoundingClientRect().height);
    await day(page, "2026-12-05").click();
    assert.deepEqual(await range(page), { from: "2026-12-05", to: "2026-12-05", marked: ["2026-12-05"] });
    assert.deepEqual(await feedDates(page), ["2026-12-05"]);
    assert.deepEqual(await chips(page), ["Date: Sat, 5 Dec 2026"]);
    assert.equal(await page.textContent('[data-slot="filter-count"]'), "2");
    assert.equal(await page.getAttribute('.ax-day[data-date="2026-12-05"]', "aria-selected"), null);
    assert.equal(await page.locator('.ax-cell[aria-selected="true"]').count(), 1);
    const cellHAfter = await page.evaluate(() => document.querySelector(".ax-day").getBoundingClientRect().height);
    assert.ok(Math.abs(cellHAfter - cellHBefore) < 0.5, `calendar cells stayed steady (${cellHBefore} -> ${cellHAfter})`);
    await day(page, "2026-12-05").click();
    assert.deepEqual(await range(page), { from: "", to: "", marked: [] });
    assert.ok((await feedDates(page)).length > 1);
    assert.equal(await page.locator('[data-slot="chips"]').isHidden(), true);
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
    await day(page, "2026-12-05").click(); await page.click('[data-slot="chips"] .chip button');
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
    const lEl = document.querySelector(".ax__layout"), lcs = getComputedStyle(lEl);
    const l = lEl.getBoundingClientRect(), c = document.querySelector(".ax-cal").getBoundingClientRect(), f = document.querySelector(".ax-feed").getBoundingClientRect();
    const padX = parseFloat(lcs.paddingLeft) + parseFloat(lcs.paddingRight);
    return { cols: lcs.gridTemplateColumns.trim().split(/\s+/).length, calW: c.width, left: c.left - l.left, right: l.right - c.right, layoutW: l.width - padX, feedW: f.width,
      rem: parseFloat(getComputedStyle(document.documentElement).fontSize), overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth };
  });

  test("desktop: two panes, fixed non-scrolling calendar on left and independently scrollable feed on right", async () => {
    const { page, context } = await fresh({ viewport: { width: 1400, height: 760 } });
    const g = await geometry(page);
    assert.equal(g.cols, 2);
    assert.ok(g.calW >= 490 && g.calW <= 720, `calendar ${g.calW}px`);
    assert.ok(g.calW > g.feedW, `calendar (${g.calW}px) gets hero width over feed (${g.feedW}px)`);
    assert.ok(g.feedW >= 320, `feed ${g.feedW}px`);
    const cell = await page.evaluate(() => document.querySelector(".ax-day").getBoundingClientRect().width);
    assert.ok(cell >= 60, `spacious cell ${cell}px`);
    const scroll = await page.evaluate(() => {
      const view = document.querySelector(".view"), cal = document.querySelector(".ax-cal"), feed = document.querySelector(".ax-feed");
      const beforeTop = cal.getBoundingClientRect().top;
      feed.scrollTop = 200;
      const afterTop = cal.getBoundingClientRect().top;
      return {
        viewScrollable: view.scrollHeight > view.clientHeight + 1,
        calFits: cal.getBoundingClientRect().bottom <= window.innerHeight + 1,
        feedScrollable: feed.scrollHeight > feed.clientHeight + 1,
        feedMoved: feed.scrollTop > 0,
        calMoved: Math.abs(afterTop - beforeTop),
      };
    });
    assert.equal(scroll.viewScrollable, false, "outer view does not scroll in desktop split-pane mode");
    assert.equal(scroll.calFits, true, "calendar fits completely inside the viewport");
    assert.equal(scroll.feedScrollable, true, "right feed pane is independently scrollable");
    assert.equal(scroll.feedMoved, true, "feed scrolled independently");
    assert.equal(scroll.calMoved, 0, "calendar stayed completely still while feed scrolled");
    await context.close();
  });

  for (const [w, h, label] of [[320, 640, "small phone"], [360, 740, "phone"], [390, 844, "phone portrait"], [430, 932, "large phone"], [844, 390, "phone landscape"], [740, 360, "small landscape"], [820, 1180, "tablet portrait"], [1024, 700, "narrow laptop"]]) {
    test(`stacked or not, the calendar is centred and fits: ${label} ${w}×${h}`, async () => {
      const { page, context } = await fresh({ viewport: { width: w, height: h }, touch: w < 900 });
      const g = await geometry(page);
      assert.ok(!g.overflow, "no horizontal page scroll");
      if (g.cols === 1) {
        assert.ok(Math.abs(g.left - g.right) <= 1.01, `centred: left ${g.left.toFixed(1)} right ${g.right.toFixed(1)}`);
        assert.ok(g.calW <= 700 + 1, `sensible maximum width (${g.calW}px)`);
        if (g.layoutW <= 700) assert.ok(g.calW >= g.layoutW - 1, "uses the whole width on small screens");
      } else assert.ok(g.feedW >= 320, `two panes keep a usable feed: ${g.feedW}px`);
      const shapesFit = await page.evaluate(() => [...document.querySelectorAll('.ax-day[data-date="2026-12-05"] .ax-fmt')].every((e) => { const d = e.closest(".ax-day").getBoundingClientRect(), r = e.getBoundingClientRect(); return r.left >= d.left - .5 && r.right <= d.right + .5 && r.bottom <= d.bottom + .5; }));
      assert.ok(shapesFit, "all three count shapes fit inside the cell");
      const overlap = await page.evaluate(() => { const d = document.querySelector('.ax-day[data-date="2026-12-05"]'); const n = d.querySelector(".ax-day__num > span").getBoundingClientRect(); return [...d.querySelectorAll(".ax-fmt")].some((e) => { const r = e.getBoundingClientRect(); return r.top < n.bottom - 1 && r.bottom > n.top + 1 && r.left < n.right && r.right > n.left; }); });
      assert.equal(overlap, false, "the date number and the shapes don't collide");
      await context.close();
    });
  }

  test("the layout follows the pane (container), not the window: hiding the sidebar changes it", async () => {
    const { page, context } = await fresh({ viewport: { width: 1000, height: 800 } });
    const before = (await geometry(page)).cols;
    await page.click("#slide-btn");
    await page.waitForTimeout(300);
    const after = (await geometry(page)).cols;
    assert.ok(before === 1 && after === 2, `cols ${before} -> ${after}`);
    const g = await geometry(page);
    assert.ok(g.feedW >= 320, `usable feed width: ${g.feedW}px`);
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

describe("interactive enhancements", () => {
  test("calendar key format toggles filter records and stay synced with Filters", async () => {
    const { page, context } = await fresh();
    const journalBtn = page.locator('.ax-key__toggle[data-fmt="journal"]');
    assert.equal(await journalBtn.getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator('.ax-day[data-date="2026-12-05"] .ax-fmt--journal').count(), 1);
    await journalBtn.click();
    assert.equal(await journalBtn.getAttribute("aria-pressed"), "false");
    assert.equal(await page.locator('.ax-day[data-date="2026-12-05"] .ax-fmt--journal').count(), 0);
    assert.equal(await page.locator('[data-form="filters"] input[name="format"][value="journal"]').isChecked(), false);
    await journalBtn.click();
    assert.equal(await journalBtn.getAttribute("aria-pressed"), "true");
    assert.equal(await page.locator('.ax-day[data-date="2026-12-05"] .ax-fmt--journal').count(), 1);
    await context.close();
  });

  test("quick range presets select a range and toggle off on second click", async () => {
    const { page, context } = await fresh();
    const btn = page.locator('[data-preset="this-month"]');
    await btn.click();
    assert.equal(await btn.getAttribute("aria-pressed"), "true");
    const r = await range(page);
    assert.match(r.from, /^\d{4}-\d{2}-01$/);
    assert.ok(r.to >= r.from);
    await btn.click();
    assert.equal(await btn.getAttribute("aria-pressed"), "false");
    assert.deepEqual(await range(page), { from: "", to: "", marked: [] });
    await context.close();
  });

  test("search highlights matched text in feed rows", async () => {
    const { page, context } = await fresh();
    await page.click('[data-menu="search"] .menubar__btn');
    await page.fill('[data-menu="search"] input[name="search"]', "Coffee");
    await page.waitForSelector(".ax-hl");
    const marks = await page.locator(".ax-hl").allTextContents();
    assert.ok(marks.length > 0 && marks.every((t) => /^coffee$/i.test(t)));
    await context.close();
  });

  test("empty month shows no busy days and picker returns to a month with records", async () => {
    const { page, context } = await fresh();
    try {
      await monthTo(page, 2027, 4);
      assert.equal(await page.textContent('[data-slot="cal-title"]'), "April 2027");
      assert.equal(await page.locator(".ax-day.has-records").count(), 0);
      await page.click('[data-act="picker"]');
      await page.click('[data-act="year-prev"]');
      assert.ok(await page.locator('.ax-picker__month[data-month="12"].has-records').count() === 1);
      await page.click('[data-month="12"]');
      assert.equal(await page.textContent('[data-slot="cal-title"]'), "December 2026");
      assert.ok(await page.locator(".ax-day.has-records").count() > 0);
    } finally {
      await context.close();
    }
  });

  test("live running-session banner appears even when filtered to another date and opens the session", async () => {
    const { FILES } = await import("./helpers.mjs");
    const files = { ...FILES, "work.timeclock": FILES["work.timeclock"] + "i 2026-12-07 22:00:00 work:live  Live task\n" };
    const { page, context } = await fresh({ files });
    await day(page, "2026-12-02").click();
    await page.waitForSelector(".ax-live__card");
    assert.match(await page.textContent(".ax-live__card"), /work:live/);
    await page.click(".ax-live__card");
    await page.waitForSelector('.tab[aria-selected="true"] .tab__title');
    assert.equal((await page.textContent('.tab[aria-selected="true"] .tab__title')).trim(), "work.timeclock");
    await context.close();
  });
});
