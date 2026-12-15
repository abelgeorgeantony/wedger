/* Browser test helpers: a static server for the repo, seeded files, and the one stand-in the tests need.
 *
 * The real journal reader is hledger-lib-wasm, loaded from a CDN (or localhost:5001 in development). These tests must
 * not depend on the network, so they replace engine.transactions() with a tiny stand-in that returns the same shape
 * (id, date, description, postings, rawText). Timeclock and timedot are read by Wedger's own parsers and are NOT stubbed. */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const TYPES = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon" };

export function serve() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://x");
    let p = path.join(ROOT, decodeURIComponent(url.pathname));
    if (!p.startsWith(ROOT)) { res.writeHead(403).end(); return; }
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) p = path.join(p, "index.html");
    if (!fs.existsSync(p)) { res.writeHead(404).end("not found"); return; }
    res.writeHead(200, { "content-type": TYPES[path.extname(p)] ?? "application/octet-stream", "cache-control": "no-store" });
    fs.createReadStream(p).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` })));
}

export const launch = () => chromium.launch();

/* 2026-12-05 holds 4 journal + 2 timeclock + 2 timedot records: the example from the feature request. */
export const FILES = {
  "books.journal": [
    "2026-12-02 Groceries\n  expenses:food  10\n  assets:cash",
    "2026-12-05 Coffee\n  expenses:coffee  3\n  assets:cash",
    "2026-12-05 Lunch\n  expenses:food  8\n  assets:cash",
    "2026-12-05 Bus\n  expenses:travel  2\n  assets:cash",
    "2026-12-05 Books\n  expenses:books  15\n  assets:cash",
    "2026-12-20 Rent\n  expenses:rent  500\n  assets:bank",
  ].join("\n\n") + "\n",
  "work.timeclock": [
    "i 2026-12-01 09:00:00 work:dev  Standup", "o 2026-12-01 10:30:00",
    "i 2026-12-01 13:00:00 work:review", "o 2026-12-01 14:00:00",
    "i 2026-12-02 09:15:00 work:dev", "o 2026-12-02 12:00:00",
    "i 2026-12-05 08:00:00 home:chores", "o 2026-12-05 08:45:00",
    "i 2026-12-05 10:00:00 work:dev", "o 2026-12-05 11:00:00",
    "i 2026-12-08 09:00:00 work:dev", "o 2026-12-08 10:00:00",
    "i 2026-12-12 09:00:00 work:dev", "o 2026-12-12 17:00:00", "",
  ].join("\n"),
  "habits.timedot": [
    "2026-12-02", "work:dev  4", "home:reading  2", "",
    "2026-12-05", "work:dev  2", "home:chores  1", "",
    "2026-12-12", "work:dev  8", "",
    "2026-12-20", ...Array.from({ length: 14 }, (_, i) => `task:t${i}  1`), "",
  ].join("\n"),
};

/** A new page with the files seeded into guest storage, the journal stand-in installed, and the app loaded. */
export async function openApp(browser, url, { viewport = { width: 1400, height: 900 }, touch = false, files = FILES } = {}) {
  const context = await browser.newContext({ viewport, hasTouch: touch, isMobile: touch, reducedMotion: "reduce" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.route(/fonts\.(googleapis|gstatic)\.com|cdn\.jsdelivr\.net/, (r) => r.abort());
  await page.addInitScript((files) => {
    if (localStorage.getItem("__seeded")) return;
    for (const [n, c] of Object.entries(files)) localStorage.setItem(`hledger_vfs_guest_${n}`, JSON.stringify({ content: c, modifiedTime: new Date().toISOString() }));
    localStorage.setItem("__seeded", "1");
  }, files);
  await page.goto(`${url}/index.html`);
  await page.waitForSelector("#activity-btn", { state: "attached" });   // off-canvas (hidden) on a phone
  await page.evaluate(async () => {
    const { engine } = await import("/assets/js/shell/engine.js");
    engine.whenReady = async () => { };
    engine.transactions = async (_name, text) => ({
      ok: true,
      data: String(text).trim().split(/\n\s*\n/).filter(Boolean).map((block, id) => {
        const lines = block.split("\n");
        const m = /^(\d{4}-\d{2}-\d{2})\s*(.*)$/.exec(lines[0]);
        if (!m) return null;
        return { id, date: m[1], description: m[2], rawText: block, postings: lines.slice(1).map((l) => { const [account, amount] = l.trim().split(/\s{2,}/); return { account, amount: amount ?? "" }; }) };
      }).filter(Boolean),
    });
  });
  return { context, page, errors };
}

export async function openActivity(page) {
  // The sidebar is off-canvas on a phone, so open the view the way the sidebar button does: host.open(uri).
  await page.evaluate(() => import("/assets/js/shell/host.js").then((m) => m.host.open("wedger:activity")));
  await page.waitForSelector(".ax-day");
  await page.waitForFunction(() => document.querySelector(".ax-day.has-records"));
  await monthTo(page, 2026, 12);
}

/** Shows a month by typing it into the picker's own controls, so tests don't depend on today's date. */
export async function monthTo(page, y, m) {
  const title = await page.textContent('[data-slot="cal-title"]');
  if (/^\w+ (\d{4})$/.test(title) && title === new Date(Date.UTC(y, m - 1, 1)).toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" })) return;
  await page.click('[data-act="picker"]');
  await page.fill('[data-slot="year-input"]', String(y));
  await page.click(`[data-month="${m}"]`);
}

export const day = (page, iso) => page.locator(`.ax-day[data-date="${iso}"]`);
export async function center(page, iso) { const b = await day(page, iso).boundingBox(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; }
export const range = (page) => page.evaluate(() => ({
  from: document.querySelector("#axf-from").value, to: document.querySelector("#axf-to").value,
  marked: [...document.querySelectorAll(".ax-day.in-range")].map((e) => e.dataset.date),
}));

/** Real mouse drag from one day to another. */
export async function dragDays(page, a, b, { release = true, steps = 12 } = {}) {
  const p = await center(page, a), q = await center(page, b);
  await page.mouse.move(p.x, p.y); await page.mouse.down();
  await page.mouse.move(q.x, q.y, { steps });
  if (release) await page.mouse.up();
}
