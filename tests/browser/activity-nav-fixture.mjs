/* Shared fixture for the Activity navigation / calendar / menu browser tests.
 *
 * Serves this checkout over http://localhost and replaces the hledger WASM bundle with a tiny stand-in session (it only
 * parses journal transactions), so the tests drive the REAL app: real Activity, real tab strip, real renderers.
 * WEDGER_CHROMIUM_PATH / WEDGER_CHROMIUM_ARGS optionally point Playwright at a specific browser binary. */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

const ROOT = path.resolve(import.meta.dirname, "../..");
const MIME = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".csv": "text/csv" };

const STUB_HLEDGER = `
function parse(text) {
  const out = [];
  for (const b of String(text).replace(/\\r\\n?/g, "\\n").split(/\\n{2,}/)) {
    const lines = b.split("\\n").filter((l) => l.trim() !== "");
    const m = lines.length && /^(\\d{4}-\\d{2}-\\d{2})(?:\\s+(?:[*!]\\s+)?(.*))?$/.exec(lines[0]);
    if (!m) continue;
    const postings = lines.slice(1).filter((l) => /^\\s+\\S/.test(l) && !/^\\s*;/.test(l)).map((l) => {
      const mm = /^\\s+(\\S(?:.*?\\S)?)(?:\\s{2,}(.+))?$/.exec(l);
      return { account: mm[1], amount: mm[2] ?? null };
    });
    out.push({ id: out.length, date: m[1], description: (m[2] ?? "").trim(), postings, rawText: lines.join("\\n"), editable: true });
  }
  return out;
}
export class HledgerSession {
  static async init() { return new HledgerSession(); }
  constructor() { this.fs = { setFile() {}, deleteFile() {} }; this.text = ""; }
  async engineInfo() { return { bridgeVersion: 4, hledgerLib: "stub", features: ["statements-cli-semantics", "parse-file", "timeclock-reader", "timedot-reader", "batch-delete", "mutation-source-guard", "rich-transaction-json", "report-options"] }; }
  async loadJournal(text) { this.text = text; return { ok: true }; }
  async loadFile(text) { this.text = text; return { ok: true }; }
  async getJournalJSON() { return { ok: true, data: parse(this.text) }; }
  async accounts() { return { ok: true, data: [] }; }
}`;

export async function startApp() {
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
    if (p.endsWith("/")) p += "index.html";
    const f = path.join(ROOT, p);
    if (!f.startsWith(ROOT) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); res.end("not found"); return; }
    res.writeHead(200, { "content-type": MIME[path.extname(f)] ?? "application/octet-stream", "cache-control": "no-store" });
    fs.createReadStream(f).pipe(res);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://localhost:${server.address().port}`;
  let browser;
  try {
    browser = await chromium.launch({
      executablePath: process.env.WEDGER_CHROMIUM_PATH || undefined,
      args: (process.env.WEDGER_CHROMIUM_ARGS ?? "").split(" ").filter(Boolean),
    });
  } catch (err) {
    server.close();
    throw err;
  }

  /** files: { name: text }.  opts: { width, height, fontPx, theme, reducedMotion }. Resolves { page, close }. */
  async function open(files, opts = {}) {
    const ctx = await browser.newContext({ viewport: { width: opts.width ?? 1280, height: opts.height ?? 800 }, reducedMotion: opts.reducedMotion ? "reduce" : "no-preference" });
    await ctx.route(/fonts\.(googleapis|gstatic)\.com/, (r) => r.abort());
    await ctx.route("http://localhost:5001/**", (r) => r.fulfill({ contentType: "text/javascript", headers: { "access-control-allow-origin": "*" }, body: STUB_HLEDGER }));
    await ctx.addInitScript(({ files, opts }) => {
      if (sessionStorage.getItem("seeded")) return;
      sessionStorage.setItem("seeded", "1");
      localStorage.clear();
      for (const [name, content] of Object.entries(files)) localStorage.setItem(`hledger_vfs_guest_${name}`, JSON.stringify({ content, modifiedTime: new Date().toISOString() }));
      if (opts.fontPx) localStorage.setItem("wedger_font_size", String(opts.fontPx));
      if (opts.theme) localStorage.setItem("wedger_theme", opts.theme);
    }, { files, opts });
    const page = await ctx.newPage();
    await page.clock.setFixedTime(new Date("2026-12-03T10:00:00"));        // "today" is fixed, so the calendar lands on December 2026
    await page.goto(`${base}/index.html`);
    await page.waitForFunction(() => document.getElementById("loading-overlay")?.hidden === true, null, { timeout: 20000 });
    return { page, close: () => ctx.close() };
  }
  return { base, open, close: async () => { await browser.close(); server.close(); } };
}

/** Opens the Activity page (works at phone widths too, where the sidebar is collapsed). */
export async function openActivity(page) {
  await page.evaluate(() => document.getElementById("activity-btn").click());
  await page.waitForSelector(".ax-day");
  await page.waitForSelector(".ax-rec");
}

const pad = (n) => String(n).padStart(2, "0");
const isoOf = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

/** One journal, one timeclock and one timedot file with a record or more per day for `days`+1 days up to 2026-12-02.
 *  Journal transactions have 2-5 postings, so rows are much taller than the 4.4rem content-visibility estimate. */
export function seedFiles({ days = 60, perDay = 2 } = {}) {
  let journal = "", clock = "", dot = "", tid = 0;
  for (let i = days; i >= 0; i--) {
    const d = new Date("2026-12-02T00:00:00Z"); d.setUTCDate(d.getUTCDate() - i);
    const date = isoOf(d), slash = date.replace(/-/g, "/");
    for (let k = 0; k < perDay; k++) {
      let t = `${date} Shop ${++tid} with a reasonably long description number ${tid}\n`;
      for (let p = 0; p < 1 + ((i + k) % 4); p++) t += `    expenses:cat${p}:item${tid}   $${(p + 1) * 3}.00\n`;
      journal += `${t}    assets:bank\n\n`;
    }
    clock += `i ${slash} 0${8 + (i % 2)}:00:00 proj:alpha task ${i}\no ${slash} 1${1 + (i % 3)}:30:00\n`;
    dot += `${date} day note ${i}\nproj:alpha  ${".".repeat(4 + (i % 4))}\nproj:beta  ${2 + (i % 3)}\nproj:gamma  ..\n\n`;
  }
  return { "big.journal": journal, "work.timeclock": clock, "log.timedot": dot };
}

/** The scrollable ancestor that actually scrolls `el` (null when nothing does). */
export const scrollerHandle = (page, selector) => page.evaluateHandle((sel) => {
  for (let p = document.querySelector(sel)?.parentElement; p; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY;
    if ((o === "auto" || o === "scroll") && p.scrollHeight > p.clientHeight + 1) return p;
  }
  return document.scrollingElement;
}, selector);
