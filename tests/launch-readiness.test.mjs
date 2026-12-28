// Regression & unit tests for public-launch features:
// WASM self-hosting fallback, zip read/write (store & deflate + CRC/security guards),
// import filename normalization, currency-agnostic templates, sample workspace validity,
// transaction status & header comment round-trips, and PWA/launch static hygiene.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import vm from "node:vm";

globalThis.window = globalThis;
globalThis.location = { protocol: "file:", hostname: "localhost" };

const { resolveLibBases, CDN_LIB_BASE } = await import("../assets/js/shell/engine.js");
const { makeZip, readZip, crc32 } = await import("../assets/js/shell/zip.js");
const { normalizeImportFilename, uniqueImportName } = await import("../assets/js/shell/import-utils.js");
const { detectDefaultCurrency, resolveTemplate } = await import("../assets/js/shell/templates.js");
const { buildSampleWorkspace, SAMPLE_MAIN_FILE } = await import("../assets/js/shell/sample-workspace.js");
const { parseTimeclock } = await import("../assets/js/shell/timeclock.js");
const { parseTimedot } = await import("../assets/js/shell/timedot.js");
const { parseTxnText, buildTransactionText, needsRawEditing } = await import("../assets/js/shell/format.js");

const readRepo = (rel) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");

/* ---------------------------------------------------------------- engine WASM loader */
test("resolveLibBases supports LAN/localhost fallback to CDN and explicit overrides", () => {
  // Public HTTPS -> CDN only
  assert.deepEqual(
    resolveLibBases({ loc: { protocol: "https:", hostname: "abelgeorgeantony.github.io", search: "" }, storage: null }),
    { bases: [CDN_LIB_BASE], probeFirst: false },
  );

  // Local HTTP (self-hosted / python http.server / LAN) -> local :5001 with fast probe + CDN fallback
  assert.deepEqual(
    resolveLibBases({ loc: { protocol: "http:", hostname: "192.168.1.42", search: "" }, storage: null }),
    { bases: ["http://192.168.1.42:5001/", CDN_LIB_BASE], probeFirst: true },
  );
  assert.deepEqual(
    resolveLibBases({ loc: { protocol: "http:", hostname: "localhost", search: "" }, storage: null }),
    { bases: ["http://localhost:5001/", CDN_LIB_BASE], probeFirst: true },
  );

  // file: (Node unit tests) -> local :5001 only, no probe
  assert.deepEqual(
    resolveLibBases({ loc: { protocol: "file:", hostname: "localhost", search: "" }, storage: null }),
    { bases: ["http://localhost:5001/"], probeFirst: false },
  );

  // Explicit query overrides
  assert.deepEqual(
    resolveLibBases({ loc: { protocol: "http:", hostname: "localhost", search: "?wasm=cdn" }, storage: null }),
    { bases: [CDN_LIB_BASE], probeFirst: false },
  );
  assert.deepEqual(
    resolveLibBases({ loc: { protocol: "https:", hostname: "example.com", search: "?wasm=local" }, storage: null }),
    { bases: ["http://example.com:5001/"], probeFirst: false },
  );
  assert.deepEqual(
    resolveLibBases({ loc: { protocol: "https:", hostname: "example.com", search: "?wasm=https://files.example.org/wasm" }, storage: null }),
    { bases: ["https://files.example.org/wasm/"], probeFirst: false },
  );

  // localStorage override
  const store = { getItem: (k) => (k === "wedger_wasm_base" ? "https://mirror.example.org/hledger" : null) };
  assert.deepEqual(
    resolveLibBases({ loc: { protocol: "https:", hostname: "example.com", search: "" }, storage: store }),
    { bases: ["https://mirror.example.org/hledger/"], probeFirst: false },
  );
});

/* ---------------------------------------------------------------- zip read/write */
async function deflateBytes(raw) {
  const cs = new CompressionStream("deflate-raw");
  const w = cs.writable.getWriter();
  w.write(raw); w.close();
  const chunks = [];
  const r = cs.readable.getReader();
  for (;;) {
    const { value, done } = await r.read();
    if (done) break;
    chunks.push(value);
  }
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.byteLength; }
  return out;
}

/** Builds a minimal deflated (method 8) zip entry to verify readZip decompression. */
async function makeDeflatedZip(name, text) {
  const enc = new TextEncoder();
  const raw = enc.encode(text);
  const comp = await deflateBytes(raw);
  const nameBytes = enc.encode(name);
  const crc = crc32(raw);

  const local = new DataView(new ArrayBuffer(30));
  local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true);
  local.setUint16(8, 8, true);
  local.setUint32(14, crc, true); local.setUint32(18, comp.length, true); local.setUint32(22, raw.length, true);
  local.setUint16(26, nameBytes.length, true);

  const cdOffset = 30 + nameBytes.length + comp.length;
  const cd = new DataView(new ArrayBuffer(46));
  cd.setUint32(0, 0x02014b50, true); cd.setUint16(4, 20, true); cd.setUint16(6, 20, true); cd.setUint16(8, 0x0800, true);
  cd.setUint16(10, 8, true);
  cd.setUint32(16, crc, true); cd.setUint32(20, comp.length, true); cd.setUint32(24, raw.length, true);
  cd.setUint16(28, nameBytes.length, true); cd.setUint32(42, 0, true);

  const eocd = new DataView(new ArrayBuffer(22));
  eocd.setUint32(0, 0x06054b50, true); eocd.setUint16(8, 1, true); eocd.setUint16(10, 1, true);
  eocd.setUint32(12, 46 + nameBytes.length, true); eocd.setUint32(16, cdOffset, true);

  const parts = [new Uint8Array(local.buffer), nameBytes, comp, new Uint8Array(cd.buffer), nameBytes, new Uint8Array(eocd.buffer)];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

test("makeZip and readZip round-trip stored & deflated entries, skip macOS junk, and reject corruption", async () => {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const archive = makeZip([
    { name: "books/finance-₹.journal", data: enc.encode("2026-01-01 Coffee\n    expenses:food  ₹120\n    assets:cash\n") },
    { name: "__MACOSX/books/._finance.journal", data: enc.encode("junk") },
    { name: ".DS_Store", data: enc.encode("junk") },
    { name: "work.timeclock", data: enc.encode("i 2026-01-01 09:00:00 work\no 2026-01-01 10:00:00\n") },
  ]);
  const out = await readZip(archive);
  assert.equal(out.length, 2);
  assert.equal(out[0].name, "finance-₹.journal");
  assert.match(dec.decode(out[0].data), /₹120/);
  assert.equal(out[1].name, "work.timeclock");

  // Deflate (method 8) round-trip
  const deflated = await makeDeflatedZip("2026/main.journal", "2026-02-01 Rent\n    expenses:rent  $1200\n    assets:bank\n".repeat(10));
  const outDef = await readZip(deflated);
  assert.equal(outDef.length, 1);
  assert.equal(outDef[0].name, "main.journal");
  assert.match(dec.decode(outDef[0].data), /\$1200/);

  // Corrupted payload triggers CRC mismatch
  const bad = archive.slice();
  bad[55] ^= 0xff;
  await assert.rejects(() => readZip(bad), /Checksum mismatch/);

  // Size limit guard
  await assert.rejects(() => readZip(archive, { maxEntryBytes: 10 }), /too large/);

  // Non-zip buffer rejected cleanly
  await assert.rejects(() => readZip(enc.encode("not a zip at all")), /valid \.zip/);
});

/* ---------------------------------------------------------------- import normalization */
test("normalizeImportFilename handles .hledger, .prices, .ledger, .j, .rules, dotfiles, and illegal chars", () => {
  assert.deepEqual(normalizeImportFilename(".hledger.journal"), {
    name: "hledger.journal", ext: ".journal", originalName: ".hledger.journal", renamed: true,
  });
  assert.equal(normalizeImportFilename("2026.hledger")?.name, "2026.hledger");
  assert.equal(normalizeImportFilename("market.prices")?.name, "market.prices");
  assert.equal(normalizeImportFilename("main.ledger")?.name, "main.journal");
  assert.equal(normalizeImportFilename("books.j")?.name, "books.journal");
  assert.equal(normalizeImportFilename(".hledger")?.name, "hledger.journal");
  assert.equal(normalizeImportFilename("bank.csv.rules")?.name, "bank.csv.rules");
  assert.equal(normalizeImportFilename("notes.txt")?.name, "notes.journal");
  assert.equal(normalizeImportFilename("photo.png"), null);
  assert.equal(normalizeImportFilename("dir/sub/my:bad*file?.journal")?.name, "my_bad_file_.journal");

  const taken = new Set(["a.journal", "a-imported.journal"]);
  assert.equal(uniqueImportName("a.journal", (n) => taken.has(n)), "a-imported-2.journal");
});

/* ---------------------------------------------------------------- templates & currency */
test("detectDefaultCurrency and currency-agnostic templates resolve cleanly with zero leftover placeholders", () => {
  assert.equal(detectDefaultCurrency("en-IN"), "₹");
  assert.equal(detectDefaultCurrency("de-DE"), "€");
  assert.equal(detectDefaultCurrency("en-GB"), "£");
  assert.equal(detectDefaultCurrency("ja-JP"), "¥");
  assert.equal(detectDefaultCurrency("en-US"), "$");
  assert.equal(detectDefaultCurrency(""), "$");

  const templates = JSON.parse(readRepo("assets/special/templates.json"));
  for (const t of templates) {
    for (const cur of ["", "$", "€", "USD", "₹"]) {
      const text = resolveTemplate(t, 2026, cur);
      assert.ok(!text.includes("{{currency}}"), `${t.id} leftover {{currency}}`);
      assert.ok(!text.includes("{{year}}"), `${t.id} leftover {{year}}`);
      if (t.id !== "blank" && cur === "EUR") assert.ok(text.includes("EUR "));
    }
  }
  const freelance = templates.find((t) => t.id === "freelance");
  assert.doesNotMatch(freelance.content, /liabilities:gst/);
  assert.match(freelance.content, /liabilities:tax/);
});

/* ---------------------------------------------------------------- sample workspace */
test("buildSampleWorkspace produces valid journal, timeclock, and timedot files", () => {
  const files = buildSampleWorkspace({ currency: "€", now: new Date(2026, 4, 15) });
  assert.equal(files.length, 3);
  const journal = files.find((f) => f.name === SAMPLE_MAIN_FILE);
  const clock = files.find((f) => f.name.endsWith(".timeclock"));
  const dot = files.find((f) => f.name.endsWith(".timedot"));

  assert.ok(journal && journal.content.includes("€1400.00"));
  assert.ok(journal.content.includes("~ monthly"));
  assert.ok(journal.content.includes("P "));
  assert.ok(journal.content.includes(" * "));
  assert.ok(journal.content.includes(" ! "));

  const clockModel = parseTimeclock(clock.content);
  assert.equal(clockModel.counts.error, 0, "sample timeclock has zero errors");
  assert.equal(clockModel.counts.warning, 0, "sample timeclock has zero warnings");
  assert.ok(clockModel.sessions.length >= 4);

  const dotModel = parseTimedot(dot.content);
  assert.equal(dotModel.counts.error, 0, "sample timedot has zero errors");
  assert.equal(dotModel.counts.warning, 0, "sample timedot has zero warnings");
  assert.ok(dotModel.postings.length >= 5);
});

/* ---------------------------------------------------------------- format status & header comment */
test("format.js round-trips transaction status (* / !) and inline header comments cleanly", () => {
  for (const status of ["", "*", "!"]) {
    const text = buildTransactionText({
      date: "2026-06-10",
      status,
      description: "Groceries",
      comment: "tag:weekly  receipt:42",
      postings: [
        { account: "expenses:food", amountText: "$45.00" },
        { account: "assets:bank", amountText: "" },
      ],
    });
    assert.equal(needsRawEditing(text), false, `status=${status} should stay form-editable`);
    const back = parseTxnText(text);
    assert.equal(back.date, "2026-06-10");
    assert.equal(back.status, status);
    assert.equal(back.description, "Groceries");
    assert.equal(back.comment, "tag:weekly  receipt:42");
    assert.equal(back.postings.length, 2);
  }

  // Raw-only features still require Raw mode
  assert.equal(needsRawEditing("2026-06-10 * (CHK9) Rent\n    expenses:rent  $1000\n    assets:bank"), true);
  assert.equal(needsRawEditing("2026-06-10 Rent\n    ; indented comment\n    expenses:rent  $1000\n    assets:bank"), true);
  assert.equal(needsRawEditing("2026-06-10 Rent\n    expenses:rent  $1000 ; posting comment\n    assets:bank"), true);
});

/* ---------------------------------------------------------------- static launch & PWA checks */
test("launch artifacts, PWA manifest, service worker, v4 menu controls, and subfolders notice are wired", () => {
  assert.ok(existsSync(new URL("../README.md", import.meta.url)));
  assert.ok(existsSync(new URL("../sw.js", import.meta.url)));
  assert.ok(existsSync(new URL("../assets/icons/wedger-icon.svg", import.meta.url)));
  assert.ok(existsSync(new URL("../assets/icons/apple-touch-icon.png", import.meta.url)));

  const manifest = JSON.parse(readRepo("manifest.webmanifest"));
  assert.equal(manifest.id, "./");
  assert.equal(manifest.name, "Wedger");
  assert.equal(manifest.display, "standalone");
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 2);
  for (const icon of manifest.icons) {
    assert.equal(icon.type, "image/png");
    assert.match(icon.sizes, /^\d+x\d+$/);
    const [w, h] = icon.sizes.split("x").map(Number);
    assert.equal(w, h, `icon ${icon.src} must be square`);
    assert.ok(existsSync(new URL(`../${icon.src.replace(/^\.\//, "")}`, import.meta.url)), `missing icon ${icon.src}`);
  }
  assert.ok(manifest.icons.some((i) => i.sizes === "192x192" && i.purpose === "any"));
  assert.ok(manifest.icons.some((i) => i.sizes === "512x512" && i.purpose === "any"));
  assert.ok(manifest.icons.some((i) => i.sizes === "512x512" && i.purpose === "maskable"));

  const indexHtml = readRepo("index.html");
  assert.match(indexHtml, /rel="manifest"/);
  assert.match(indexHtml, /rel="apple-touch-icon"[^>]*apple-touch-icon\.png/);
  assert.match(indexHtml, /name="description"/);
  assert.match(indexHtml, /property="og:title"/);

  const journalMenu = readRepo("assets/views/journal-menu.html");
  assert.match(journalMenu, /name="interval"/);
  assert.match(journalMenu, /name="depth"/);
  assert.match(journalMenu, /data-report="aregister"/);
  assert.match(journalMenu, /data-report="roi"/);
  assert.match(journalMenu, /data-report="chart"/);
  assert.doesNotMatch(journalMenu, /menubar__quick/);

  const timeclockMenu = readRepo("assets/special/timeclock-menu.html");
  const timedotMenu = readRepo("assets/special/timedot-menu.html");
  assert.doesNotMatch(timeclockMenu, /menubar__quick/);
  assert.doesNotMatch(timedotMenu, /menubar__quick/);

  const cloudSyncHtml = readRepo("assets/special/cloud-sync.html");
  assert.doesNotMatch(cloudSyncHtml, /data-slot="subfolders-card"/);

  // Rounded corner ring integrity: revealed/focused rows and segmented action bars inherit corner radii.
  const componentsCss = readRepo("assets/css/components.css");
  assert.match(componentsCss, /\.is-revealed::after[\s\S]*border-radius:\s*inherit[\s\S]*box-shadow:\s*inset/);
  const journalHtml = readRepo("assets/views/journal.html");
  assert.match(journalHtml, /\.ledger\s*>\s*\.day:last-child\s*>\s*\.txn:last-child/);
  const timeCss = readRepo("assets/css/time.css");
  assert.match(timeCss, /\.tv-register\s*>\s*\.tv-day:last-child\s*>\s*\.tv-row:last-child/);
});

/* ---------------------------------------------------------------- DOM integration tests */
const harness = await import("./dom-harness.mjs");
const domEnv = await harness.load();
const skipDom = domEnv ? false : "jsdom is not installed";
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("welcome controller: Try sample workspace shows only for brand-new users and hides once used", { skip: skipDom }, async () => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  try {
    // 1. Fresh user (even after main.js writes only wedger:welcome to wedger_open_tabs) sees the button.
    window.localStorage.setItem("wedger_open_tabs", JSON.stringify({ open: ["wedger:welcome"], active: "wedger:welcome" }));
    const m = await harness.mountSpecial("welcome");
    const btn = m.root.querySelector('[data-act="try-sample"]');
    assert.ok(btn, "Try sample workspace button exists");
    assert.equal(btn.hidden, false, "visible for brand-new user");

    btn.click();
    await wait(20);
    assert.equal(m.raw.files.creates.length, 3);
    assert.deepEqual(m.raw.files.creates.map(([n]) => n), [
      "sample-finance.journal",
      "sample-work.timeclock",
      "sample-week.timedot",
    ]);
    assert.deepEqual(m.raw.opened, ["file:sample-finance.journal"]);
    assert.equal(btn.hidden, true, "hides immediately after sample workspace is installed");
    harness.disposeAll();

    // 2. Returning user with no files left still stays hidden because wedger_seen_user was recorded.
    const mReturning = await harness.mountSpecial("welcome");
    assert.equal(mReturning.root.querySelector('[data-act="try-sample"]').hidden, true, "stays hidden for returning user");
    harness.disposeAll();

    // 3. User with existing files sees it hidden even on clean localStorage.
    window.localStorage.clear();
    const mHasFiles = await harness.mountSpecial("welcome", { files: { "books.journal": "" } });
    assert.equal(mHasFiles.root.querySelector('[data-act="try-sample"]').hidden, true, "hidden when files exist");
    harness.disposeAll();

    // 4. Signed-in user sees it hidden even with zero files.
    window.localStorage.clear();
    const { raw } = harness.fakeHost({});
    raw.auth.user = { login: "alex", name: "Alex" };
    const { isExistingUser } = await import("../assets/special/welcome.js");
    assert.equal(isExistingUser(raw), true, "signed-in user is recognized as existing");

    // 5. User with a saved preference or non-welcome open tab is recognized as existing.
    const { raw: freshHost } = harness.fakeHost({});
    assert.equal(isExistingUser(freshHost), false, "clean host + clean storage is a new user");
    window.localStorage.setItem("wedger_theme", "dark");
    assert.equal(isExistingUser(freshHost), true, "saved theme identifies returning user");
    window.localStorage.clear();
    window.localStorage.setItem("wedger_open_tabs", JSON.stringify({ open: ["wedger:welcome", "wedger:settings"] }));
    assert.equal(isExistingUser(freshHost), true, "non-welcome tab history identifies returning user");
  } finally {
    window.localStorage.clear();
    window.sessionStorage.clear();
    harness.disposeAll();
  }
});

test("timeclock & timedot duplicate dialogs and More row menus work cleanly", { skip: skipDom }, async () => {
  try {
    // 1. Timeclock duplicate dialog prefills account, description, and preserves duration.
    const tcMod = await import("../assets/dialogs/timeclock-session.js");
    const tcRoot = document.createElement("div");
    tcRoot.innerHTML = harness.read("dialogs/timeclock-session.html");
    document.body.replaceChildren(tcRoot);
    let tcSubmitted = null;
    tcMod.mount({
      root: tcRoot,
      close: () => {},
      params: {
        mode: "duplicate",
        session: {
          account: "work:review",
          description: "PR review",
          status: "closed",
          durationSeconds: 1800,
          start: { date: "2026-04-01", secondsOfDay: 32400 },
          end: { date: "2026-04-01", secondsOfDay: 34200 },
          inEvent: {},
        },
        accounts: ["work:review"],
        submit: async (v) => { tcSubmitted = v; return null; },
      },
    });
    assert.equal(tcRoot.querySelector('[data-slot="title"]').textContent, "Duplicate session");
    assert.equal(tcRoot.querySelector('[data-slot="end-group"]').hidden, false);
    const tcForm = tcRoot.querySelector('[data-slot="form"]');
    assert.equal(tcForm.elements.account.value, "work:review");
    assert.equal(tcForm.elements.description.value, "PR review");
    assert.match(tcRoot.querySelector('[data-slot="summary"]').textContent, /30m/);
    tcForm.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    await wait(20);
    assert.equal(tcSubmitted?.account, "work:review");
    assert.equal(tcSubmitted?.description, "PR review");

    // 2. Timedot duplicate dialog preserves exact notation, account, comment, and defaults to today.
    const tdMod = await import("../assets/dialogs/timedot-entry.js");
    const tdRoot = document.createElement("div");
    tdRoot.innerHTML = harness.read("dialogs/timedot-entry.html");
    document.body.replaceChildren(tdRoot);
    let tdSubmitted = null;
    tdMod.mount({
      root: tdRoot,
      close: () => {},
      params: {
        mode: "duplicate",
        date: "2026-06-15",
        posting: { account: "work:coding", raw: ".... ..", comment: "refactor\nsecond line", date: "2026-06-01" },
        accounts: ["work:coding"],
        submit: async (v) => { tdSubmitted = v; return null; },
      },
    });
    assert.equal(tdRoot.querySelector('[data-slot="title"]').textContent, "Duplicate entry");
    const tdForm = tdRoot.querySelector('[data-slot="form"]');
    assert.equal(tdForm.elements.date.value, "2026-06-15");
    assert.equal(tdForm.elements.account.value, "work:coding");
    assert.equal(tdForm.elements.comment.value, "refactor");
    assert.equal(tdForm.elements["amount-mode"].value, "raw");
    assert.equal(tdForm.elements.amount.value, ".... ..");
    assert.equal(tdRoot.querySelector('[data-slot="again-row"]').hidden, false);
    tdForm.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
    await wait(20);
    assert.deepEqual(tdSubmitted, { date: "2026-06-15", account: "work:coding", quantityText: ".... ..", comment: "refactor" });

    // 3. Timedot viewer combines Duplicate and Show in Raw view inside the More button (matching timeclock).
    const tdMenuItems = [];
    const { raw: tdHost } = harness.fakeHost({ "week.timedot": "2026-06-01\nwork:coding  ....\n" });
    tdHost.dialogs.menu = (_anchor, items) => { tdMenuItems.push(...items); };
    const tdRoot2 = document.createElement("div");
    tdRoot2.innerHTML = harness.read("special/timedot.html");
    const tdBar = document.createElement("div");
    tdBar.innerHTML = harness.read("special/timedot-menu.html");
    document.body.replaceChildren(tdBar, tdRoot2);
    const tdViewMod = await import("../assets/special/timedot.js");
    const tdApi = tdViewMod.mount({
      root: tdRoot2,
      menubar: tdBar,
      host: tdHost,
      view: { uri: "file:week.timedot", setDirty() {} },
    });
    try {
      tdApi.onShow();
      await wait(10);
      const rowBtns = [...tdRoot2.querySelectorAll(".tv-row .row-ctl__btn")].map((b) => b.textContent.trim());
      assert.deepEqual(rowBtns, ["Edit", "Delete", "More"]);
      tdRoot2.querySelector('.tv-row .row-ctl__btn[aria-haspopup="menu"]').click();
      assert.deepEqual(tdMenuItems.map((i) => i.label), ["Duplicate entry…", "Show in Raw view"]);
    } finally {
      tdApi?.dispose?.();
    }

    // 4. Timeclock viewer includes Duplicate session… inside its More button menu.
    const tcMenuItems = [];
    const { raw: tcHost } = harness.fakeHost({ "work.timeclock": "i 2026-06-01 09:00:00 work:dev\no 2026-06-01 10:00:00 work:dev\n" });
    tcHost.dialogs.menu = (_anchor, items) => { tcMenuItems.push(...items); };
    const tcRoot2 = document.createElement("div");
    tcRoot2.innerHTML = harness.read("special/timeclock.html");
    const tcBar = document.createElement("div");
    tcBar.innerHTML = harness.read("special/timeclock-menu.html");
    document.body.replaceChildren(tcBar, tcRoot2);
    const tcViewMod = await import("../assets/special/timeclock.js");
    const tcApi = tcViewMod.mount({
      root: tcRoot2,
      menubar: tcBar,
      host: tcHost,
      view: { uri: "file:work.timeclock", setDirty() {} },
    });
    try {
      tcApi.onShow();
      await wait(10);
      const rowBtns = [...tcRoot2.querySelectorAll(".tv-row .row-ctl__btn")].map((b) => b.textContent.trim());
      assert.deepEqual(rowBtns, ["Edit", "Delete", "More"]);
      tcRoot2.querySelector('.tv-row .row-ctl__btn[aria-haspopup="menu"]').click();
      assert.equal(tcMenuItems[0]?.label, "Duplicate session…");
      assert.equal(tcMenuItems[1]?.label, "Show in Raw view");
    } finally {
      tcApi?.dispose?.();
    }
  } finally {
    harness.disposeAll();
  }
});

test("reports-output and cloud-sync render workspace filenames as clickable links", { skip: skipDom }, async () => {
  try {
    // 1. Reports output: card header file link + `files` report table + `stats` Main file.
    const { Emitter } = await import("../assets/js/shell/core.js");
    const { raw } = harness.fakeHost({ "finances.journal": "2026-01-01 Test\n  a  $1\n  b\n", "prices.journal": "" });
    raw.settings.set("numberGrouping", "auto");
    raw.engine = Object.assign(new Emitter(), { ready: true, status: "ready" });
    raw.reports = Object.assign(new Emitter(), {
      entries: [
        {
          id: 1, type: "files", label: "Files", file: "finances.journal", query: "", forecast: false,
          status: "ok", format: "journal", ms: 4, at: Date.now(),
          result: { data: { files: [{ path: "./finances.journal", depth: 0, lines: 3 }, { path: "prices.journal", depth: 1, lines: 1 }] } },
        },
        {
          id: 2, type: "stats", label: "Journal stats", file: "deleted.journal", query: "", forecast: false,
          status: "ok", format: "journal", ms: 2, at: Date.now(),
          result: { data: { mainFile: "finances.journal", fileCount: 1, transactionCount: 1 } },
        },
      ],
      rerun() {},
      remove() {},
      clear() {},
    });
    const root = document.createElement("div");
    root.innerHTML = harness.read("special/reports-output.html");
    const menubar = document.createElement("div");
    menubar.innerHTML = harness.read("special/reports-output-menu.html");
    document.body.replaceChildren(menubar, root);
    const mod = await import("../assets/special/reports-output.js");
    const api = mod.mount({ root, host: raw, menubar });
    try {
      const headerLink = root.querySelector('.ro-entry[data-id="1"] button.ro-entry__file');
      assert.ok(headerLink, "existing report file is a clickable button");
      headerLink.click();
      assert.deepEqual(raw.opened, ["file:finances.journal"]);

      // Deleted file degrades to a non-button span (no dead link).
      assert.equal(root.querySelector('.ro-entry[data-id="2"] button.ro-entry__file'), null);
      assert.ok(root.querySelector('.ro-entry[data-id="2"] span.ro-entry__file'));

      // Table cells in `files` and `stats` reports link to workspace files.
      const tableLinks = [...root.querySelectorAll(".rv-table button.file-link")];
      assert.deepEqual(tableLinks.map((b) => b.dataset.fileLink), ["finances.journal", "prices.journal", "finances.journal"]);
      tableLinks[1].click();
      assert.deepEqual(raw.opened, ["file:finances.journal", "file:prices.journal"]);
    } finally {
      api?.dispose?.();
    }
  } finally {
    harness.disposeAll();
  }
});

test("import-file: direct .rules import and batch .zip import work cleanly", { skip: skipDom }, async () => {
  try {
    // 1. Direct .rules single-file import (paste mode)
    const m1 = await harness.mountSpecial("import-file");
    const ev = (t) => new window.Event(t, { bubbles: true, cancelable: true });
    m1.root.querySelector("[data-src=paste]").dispatchEvent(ev("click"));
    m1.form.elements.pasteType.value = ".rules";
    m1.form.elements.pasteType.dispatchEvent(ev("change"));
    m1.form.elements.pasteText.value = "skip 1\nfields date, description, amount\n";
    m1.form.elements.pasteText.dispatchEvent(ev("input"));
    await wait(200);
    assert.equal(m1.root.querySelector('[data-slot="pill"]').textContent, "Ready");
    assert.equal(m1.root.querySelector('[data-slot="submit"]').disabled, false);
    m1.form.dispatchEvent(ev("submit"));
    await wait(20);
    assert.deepEqual(m1.raw.files.creates, [["imported.rules", "skip 1\nfields date, description, amount\n"]]);
    harness.disposeAll();

    // 2. Batch .zip import with existing file skip policy
    const enc = new TextEncoder();
    const zipBytes = makeZip([
      { name: "existing.journal", data: enc.encode("2026-01-01 Old\n    a  $1\n    b\n") },
      { name: "new-ledger.hledger", data: enc.encode("2026-01-02 New\n    a  $2\n    b\n") },
      { name: "bank.csv.rules", data: enc.encode("skip 1\n") },
      { name: "ignore-me.png", data: enc.encode("png") },
    ]);
    const m2 = await harness.mountSpecial("import-file", { files: { "existing.journal": "keep me" } });
    const fakeZipFile = {
      name: "backup.zip",
      size: zipBytes.byteLength,
      arrayBuffer: async () => zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength),
    };
    const dropEv = new window.Event("drop", { bubbles: true, cancelable: true });
    dropEv.dataTransfer = { files: [fakeZipFile] };
    m2.root.querySelector('[data-slot="dropzone"]').dispatchEvent(dropEv);
    await wait(40);
    assert.equal(m2.root.querySelector('[data-slot="batch-step"]').hidden, false);
    assert.equal(m2.root.querySelector('[data-slot="dest-step"]').hidden, true);
    assert.equal(m2.root.querySelector('[data-slot="submit"]').disabled, false);
    m2.form.dispatchEvent(ev("submit"));
    await wait(30);
    // Default batch policy is "skip" -> existing.journal untouched, new-ledger.hledger + bank.csv.rules created!
    assert.deepEqual(m2.raw.files.creates.map(([n]) => n), ["new-ledger.hledger", "bank.csv.rules"]);
    assert.equal(m2.raw.files.writes.length, 0);
    assert.deepEqual(m2.raw.opened, ["file:new-ledger.hledger"]);
  } finally {
    harness.disposeAll();
  }
});

test("cloud-sync renders clickable workspace file links including nested paths", { skip: skipDom }, async () => {
  const { raw } = harness.fakeHost({ "2026/books.journal": "2026-01-01 A\n  x  $1\n  y\n" });
  Object.assign(raw.auth, {
    user: { login: "alex", name: "Alex" },
    repo: { fullName: "alex/books", htmlUrl: "https://github.com/alex/books", branch: "main", folder: "", private: true },
    expired: false,
    tokenExpiresAt: null,
    guestFiles: () => [],
  });
  Object.assign(raw.sync, {
    syncing: false,
    checkingRemote: false,
    pending: 1,
    conflicts: [],
    restoredPendingCount: 0,
    hasSubfolders: false,
    headSha: "abcdef1234567",
    lastSync: Date.now(),
    schedulerState: null,
    stagedSummary: () => [{ kind: "edit", name: "2026/books.journal" }, { kind: "delete", name: "gone.journal" }],
    statusOf: () => "pending",
    errorOf: () => null,
  });
  raw.settings.set("githubSyncMode", "smart");
  raw.settings.set("githubCommitIntervalMin", 15);
  raw.settings.set("githubWarnOnClose", true);

  const root = document.createElement("div");
  root.innerHTML = harness.read("special/cloud-sync.html");
  document.body.replaceChildren(root);
  const mod = await import("../assets/special/cloud-sync.js");
  const api = mod.mount({ root, host: raw });
  try {
    const fileBtn = root.querySelector('.gs-files__name button.file-link[data-file-link="2026/books.journal"]');
    assert.ok(fileBtn, "Files table renders clickable nested link");
    fileBtn.click();
    assert.deepEqual(raw.opened, ["file:2026/books.journal"]);

    const stagedBtn = root.querySelector('[data-slot="gh-staged-list"] .chip button.file-link[data-file-link="2026/books.journal"]');
    assert.ok(stagedBtn, "Edited staged nested file is clickable");
    assert.equal(root.querySelector('[data-slot="gh-staged-list"] .chip button[data-file-link="gone.journal"]'), null, "Deleted staged file is not a dead link");
  } finally {
    api?.dispose?.();
  }
});

/* ---------------------------------------------------------------- offline PWA & Reload resources */
function listRuntimeAssets(dirUrl, prefix = "assets") {
  const out = [];
  for (const name of readdirSync(dirUrl)) {
    const childUrl = new URL(`${name}`, dirUrl);
    const rel = `${prefix}/${name}`;
    if (statSync(childUrl).isDirectory()) {
      out.push(...listRuntimeAssets(new URL(`${name}/`, dirUrl), rel));
    } else if (rel !== "assets/js/codemirror/entry.js") {
      out.push(`./${rel}`);
    }
  }
  return out.sort();
}

function createSwHarness({ origin = "https://example.com", basePath = "/wedger/", fetchImpl }) {
  const store = new Map(); // cacheName -> Map<urlString, Response>
  const openCache = (name) => {
    if (!store.has(name)) store.set(name, new Map());
    const map = store.get(name);
    const keyOf = (req) => new URL(typeof req === "string" ? req : req.url, `${origin}${basePath}`).href;
    return {
      async match(req, opts = {}) {
        const target = new URL(keyOf(req));
        if (opts.ignoreSearch) {
          target.search = "";
          for (const [k, v] of map) {
            const ku = new URL(k);
            ku.search = "";
            if (ku.href === target.href) return v.clone();
          }
          return undefined;
        }
        const hit = map.get(target.href);
        return hit ? hit.clone() : undefined;
      },
      async put(req, res) { map.set(keyOf(req), res.clone()); },
      async keys() { return [...map.keys()].map((u) => new Request(u)); },
      async delete(req) { return map.delete(keyOf(req)); },
    };
  };
  const caches = {
    async open(name) { return openCache(name); },
    async keys() { return [...store.keys()]; },
    async delete(name) { return store.delete(name); },
    _store: store,
  };

  const listeners = new Map();
  let skipWaitingCalled = false;
  let claimed = false;
  const selfObj = {
    location: new URL(`${origin}${basePath}sw.js`),
    registration: { scope: `${origin}${basePath}` },
    caches,
    clients: { async claim() { claimed = true; } },
    async skipWaiting() { skipWaitingCalled = true; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    fetch: (input, init) => {
      const url = new URL(typeof input === "string" ? input : input.url, `${origin}${basePath}`).href;
      const req = typeof input === "string" ? new Request(url, init) : input;
      return fetchImpl(url, init ?? {}, req);
    },
    Request, Response, Headers, URL, Set, Map, Promise, Array, Object, Error, RegExp, Math,
  };
  selfObj.self = selfObj;
  selfObj.globalThis = selfObj;

  vm.runInNewContext(readRepo("sw.js"), selfObj, { filename: "sw.js" });

  async function fireLifecycle(type) {
    const waits = [];
    for (const fn of listeners.get(type) ?? []) {
      fn({ waitUntil(p) { waits.push(Promise.resolve(p)); } });
    }
    await Promise.all(waits);
  }

  async function fireMessage(data) {
    let reply = null;
    const waits = [];
    const port = { postMessage(msg) { reply = msg; } };
    for (const fn of listeners.get("message") ?? []) {
      fn({ data, ports: [port], waitUntil(p) { waits.push(Promise.resolve(p)); } });
    }
    await Promise.all(waits);
    return reply;
  }

  async function fireFetch(url, { method = "GET", mode = "cors" } = {}) {
    let responded = null;
    const req = new Request(url, { method });
    Object.defineProperty(req, "mode", { value: mode, configurable: true });
    for (const fn of listeners.get("fetch") ?? []) {
      fn({ request: req, respondWith(p) { responded = Promise.resolve(p); } });
    }
    return responded ? await responded : null;
  }

  return {
    caches,
    fireLifecycle,
    fireMessage,
    fireFetch,
    get skipWaitingCalled() { return skipWaitingCalled; },
    get claimed() { return claimed; },
  };
}

test("sw.js precaches every runtime asset in assets/ (including all icons, dialogs, views, help, and JS) with no broken or duplicate paths", () => {
  const swSource = readRepo("sw.js");
  const match = swSource.match(/const PRECACHE_URLS = \[([\s\S]*?)\];/);
  assert.ok(match, "PRECACHE_URLS declaration exists in sw.js");
  const urls = [...match[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(urls).size, urls.length, "PRECACHE_URLS must not contain duplicate entries");

  // Every entry in PRECACHE_URLS must exist on disk (except "./").
  for (const url of urls) {
    if (url === "./") continue;
    assert.ok(existsSync(new URL(`../${url.replace(/^\.\//, "")}`, import.meta.url)), `PRECACHE_URLS entry missing on disk: ${url}`);
  }

  // Every runtime file under assets/ (excluding build-only codemirror/entry.js) must be precached.
  const runtimeAssets = listRuntimeAssets(new URL("../assets/", import.meta.url));
  const precacheSet = new Set(urls);
  const missing = runtimeAssets.filter((rel) => !precacheSet.has(rel));
  assert.deepEqual(missing, [], `Missing assets from sw.js PRECACHE_URLS: ${missing.join(", ")}`);
  assert.ok(precacheSet.has("./") && precacheSet.has("./index.html") && precacheSet.has("./manifest.webmanifest"));
});

test("self-hosted fonts: zero Google Fonts CDN reliance and every @font-face references a valid local WOFF2", () => {
  for (const rel of [
    "index.html",
    "404.html",
    "sw.js",
    "assets/js/shell/offline.js",
    "assets/js/help/figures.js",
  ]) {
    const src = readRepo(rel);
    assert.doesNotMatch(src, /fonts\.googleapis\.com|fonts\.gstatic\.com/, `${rel} must not reference Google Fonts CDN`);
  }

  assert.match(readRepo("index.html"), /href="\.\/assets\/css\/fonts\.css"/);
  assert.match(readRepo("404.html"), /assets\/css\/fonts\.css/);
  assert.match(readRepo("assets/js/help/figures.js"), /"css\/fonts\.css"/);

  const fontsCss = readRepo("assets/css/fonts.css");
  const urls = [...fontsCss.matchAll(/url\(["']([^"']+)["']\)/g)].map((m) => m[1]);
  assert.equal(urls.length, 9, "expected 9 self-hosted @font-face WOFF2 declarations");
  for (const rel of urls) {
    const resolved = new URL(rel, new URL("../assets/css/fonts.css", import.meta.url));
    assert.ok(existsSync(resolved), `missing font file referenced by fonts.css: ${rel}`);
    const header = readFileSync(resolved).subarray(0, 4).toString("ascii");
    assert.equal(header, "wOF2", `${rel} must be a valid WOFF2 binary`);
  }
});

test("sw.js serves untouched assets and self-hosted fonts offline right after install, warms WASM, handles :5001 offline, and preserves cache on partial refresh", async () => {
  let online = true;
  let failUrl = null;
  let version = 1;
  const seenFetchOpts = [];

  const sw = createSwHarness({
    fetchImpl: async (url, init) => {
      seenFetchOpts.push({ url, cache: init?.cache ?? "default", method: init?.method ?? "GET" });
      if (!online || url === failUrl) throw new TypeError("Network offline");
      if (url.endsWith("/js/hledger.js")) {
        return new Response(
          `import "./worker.js"; const w = new URL("../hledger-wasm-final.wasm.gz", import.meta.url); export const v = ${version};`,
          { status: 200, headers: { "Content-Type": "application/javascript" } },
        );
      }
      if (url.endsWith("/js/worker.js")) {
        return new Response(`export const workerV = ${version};`, { status: 200 });
      }
      return new Response(`body:${url}:v${version}`, { status: 200 });
    },
  });

  // Seed outdated caches (including legacy Google Fonts cache) to verify activate cleans them up.
  await sw.caches.open("wedger-shell-v1");
  await sw.caches.open("wedger-fonts-v1");
  await sw.fireLifecycle("install");
  assert.equal(sw.skipWaitingCalled, true);
  await sw.fireLifecycle("activate");
  assert.equal(sw.claimed, true);
  assert.equal((await sw.caches.keys()).includes("wedger-shell-v1"), false, "old shell cache deleted");
  assert.equal((await sw.caches.keys()).includes("wedger-fonts-v1"), false, "legacy Google Fonts cache deleted");

  // Warm external WASM (including relative worker + wasm.gz discovery).
  const wasmBase = "https://cdn.jsdelivr.net/gh/abelgeorgeantony/hledger-lib-wasm@main/";
  const warmRes = await sw.fireMessage({
    type: "WARM_EXTERNAL",
    wasmBase,
    wasmUrls: [`${wasmBase}js/hledger.js`],
  });
  assert.equal(warmRes.ok, true);
  assert.equal(warmRes.wasm.cached, 3, "hledger.js + relative worker.js + hledger-wasm-final.wasm.gz all cached");

  // Also fetch a local dev WASM (:5001) while online so it enters WASM_CACHE.
  const localRes = await sw.fireFetch("http://localhost:5001/js/hledger.js");
  assert.equal(localRes.status, 200);
  await wait(5); // allow async cache.put to settle

  // Cut the connection immediately — untouched icons, dialogs, views, help docs, self-hosted fonts, and WASM must all load!
  online = false;
  for (const offlineUrl of [
    "https://example.com/wedger/?demo=1",
    "https://example.com/wedger/assets/css/fonts.css",
    "https://example.com/wedger/assets/fonts/archivo-400.woff2",
    "https://example.com/wedger/assets/fonts/pirata-one-400.woff2",
    "https://example.com/wedger/assets/fonts/work-sans-600.woff2",
    "https://example.com/wedger/assets/icons/timeclock.svg",
    "https://example.com/wedger/assets/icons/csv.svg",
    "https://example.com/wedger/assets/dialogs/timedot-entry.html",
    "https://example.com/wedger/assets/special/activity.js",
    "https://example.com/wedger/assets/help/time-tracking/timeclock.md",
    `${wasmBase}js/hledger.js`,
    `${wasmBase}js/worker.js`,
    `${wasmBase}hledger-wasm-final.wasm.gz`,
  ]) {
    const res = await sw.fireFetch(offlineUrl, { mode: offlineUrl.includes("?demo=1") ? "navigate" : "cors" });
    assert.ok(res && res.status === 200, `Expected offline hit for ${offlineUrl}`);
  }

  // Local :5001 HEAD reachability probe + GET also work offline once cached.
  const headOffline = await sw.fireFetch("http://localhost:5001/js/hledger.js", { method: "HEAD" });
  assert.equal(headOffline?.status, 200, "HEAD probe for cached :5001 WASM succeeds offline");
  const getLocalOffline = await sw.fireFetch("http://localhost:5001/js/hledger.js");
  assert.equal(getLocalOffline?.status, 200);

  // GitHub API is never intercepted.
  assert.equal(await sw.fireFetch("https://api.github.com/user"), null);

  // Reconnect and trigger REFRESH_ALL with one failing URL: everything else updates to v2, failing URL keeps v1!
  online = true;
  version = 2;
  failUrl = "https://example.com/wedger/assets/icons/csv.svg";
  seenFetchOpts.length = 0;
  const refreshRes = await sw.fireMessage({
    type: "REFRESH_ALL",
    wasmBase,
    wasmUrls: [`${wasmBase}js/hledger.js`],
  });
  assert.equal(refreshRes.ok, false);
  assert.equal(refreshRes.failed, 1);
  assert.ok(seenFetchOpts.every((f) => f.cache === "reload"), "REFRESH_ALL bypasses HTTP cache with cache:'reload'");

  // Go offline again: refreshed resources serve v2, failed resource still serves preserved v1!
  online = false;
  const refreshedIcon = await (await sw.fireFetch("https://example.com/wedger/assets/icons/timeclock.svg")).text();
  assert.match(refreshedIcon, /:v2$/);
  const preservedIcon = await (await sw.fireFetch("https://example.com/wedger/assets/icons/csv.svg")).text();
  assert.match(preservedIcon, /:v1$/, "existing cached copy preserved when refetch fails");
  const refreshedWasm = await (await sw.fireFetch(`${wasmBase}js/worker.js`)).text();
  assert.match(refreshedWasm, /workerV = 2/);
});

test("offline.js collects external resources, reloads all caches in place without page reload, and wires Reload resources into tab options", async () => {
  const { canUseServiceWorker, collectExternalResources, OfflineManager } = await import("../assets/js/shell/offline.js");

  assert.equal(canUseServiceWorker({ protocol: "https:", hostname: "wedger.app" }, { serviceWorker: {} }), true);
  assert.equal(canUseServiceWorker({ protocol: "http:", hostname: "localhost" }, { serviceWorker: {} }), true);
  assert.equal(canUseServiceWorker({ protocol: "http:", hostname: "192.168.1.10" }, { serviceWorker: {} }), false);

  const collected = collectExternalResources({
    engine: {
      baseUrl: "https://cdn.jsdelivr.net/gh/abelgeorgeantony/hledger-lib-wasm@main/",
      resourceUrls: [
        "https://cdn.jsdelivr.net/gh/abelgeorgeantony/hledger-lib-wasm@main/js/hledger.js",
        "https://cdn.jsdelivr.net/gh/abelgeorgeantony/hledger-lib-wasm@main/hledger-wasm-final.wasm.gz",
      ],
    },
    perf: {
      getEntriesByType: () => [
        { name: "https://cdn.jsdelivr.net/gh/abelgeorgeantony/hledger-lib-wasm@main/js/worker.js" },
        { name: "https://api.github.com/user" },
      ],
    },
  });
  assert.deepEqual(collected.wasmUrls, [
    "https://cdn.jsdelivr.net/gh/abelgeorgeantony/hledger-lib-wasm@main/js/hledger.js",
    "https://cdn.jsdelivr.net/gh/abelgeorgeantony/hledger-lib-wasm@main/hledger-wasm-final.wasm.gz",
    "https://cdn.jsdelivr.net/gh/abelgeorgeantony/hledger-lib-wasm@main/js/worker.js",
  ]);
  assert.equal("fontUrls" in collected, false, "self-hosted fonts are precached in shell, not collected as external URLs");

  // Offline guard: refuses without clearing caches or calling SW.
  const mgr = new OfflineManager();
  const notices = [];
  const fakeHost = { notify: (msg, type) => notices.push({ msg, type }) };
  let cleared = 0;
  let loaded = 0;
  let retriedEngine = 0;
  let retriedTabs = 0;
  const offlineRes = await mgr.reloadAll({
    host: fakeHost,
    nav: { onLine: false, serviceWorker: {} },
    loc: { protocol: "https:", hostname: "wedger.app" },
    assets: { clearCache: () => { cleared++; } },
    registry: { load: async () => { loaded++; } },
    editors: { retryFailed: async () => { retriedTabs++; } },
  });
  assert.equal(offlineRes.offline, true);
  assert.equal(cleared, 0);
  assert.match(notices.at(-1).msg, /offline/i);

  // Online reloadAll: updates SW, sends REFRESH_ALL, clears assets cache, reloads manifest, retries failed engine & tabs.
  let updated = 0;
  let postedMsg = null;
  const worker = {
    state: "activated",
    postMessage(msg, ports) {
      postedMsg = msg;
      ports?.[0]?.postMessage({ ok: true, cached: 142, failed: 0, total: 142 });
      ports?.[0]?.close?.();
    },
  };
  const fakeReg = {
    active: worker,
    async update() { updated++; },
  };
  const onlineNav = {
    onLine: true,
    serviceWorker: {
      controller: worker,
      async register() { return fakeReg; },
      ready: Promise.resolve(fakeReg),
    },
  };
  const onlineRes = await mgr.reloadAll({
    engine: {
      status: "error",
      baseUrl: "https://cdn.jsdelivr.net/gh/abelgeorgeantony/hledger-lib-wasm@main/",
      resourceUrls: ["https://cdn.jsdelivr.net/gh/abelgeorgeantony/hledger-lib-wasm@main/js/hledger.js"],
      async retry() { retriedEngine++; },
    },
    host: fakeHost,
    nav: onlineNav,
    loc: { protocol: "https:", hostname: "wedger.app" },
    perf: { getEntriesByType: () => [] },
    doc: { querySelectorAll: () => [] },
    assets: { clearCache: () => { cleared++; } },
    registry: { load: async () => { loaded++; } },
    editors: { retryFailed: async () => { retriedTabs++; } },
  });
  assert.equal(onlineRes.ok, true);
  assert.equal(onlineRes.cached, 142);
  assert.equal(updated, 1);
  assert.equal(postedMsg?.type, "REFRESH_ALL");
  assert.equal(cleared, 1);
  assert.equal(loaded, 1);
  assert.equal(retriedEngine, 1);
  assert.equal(retriedTabs, 1);
  assert.equal(notices.at(-1).type, "ok");
  assert.match(notices.at(-1).msg, /Reloaded all 142 resources/);

  // Verify main.js wires Reload resources in the file-tab-bar 3-dots menu and boots offline.init early.
  const mainJs = readRepo("assets/js/shell/main.js");
  assert.match(mainJs, /Reload resources/);
  assert.match(mainJs, /offline\.reloadAll/);
  assert.match(mainJs, /offline\.init\(\{\s*engine\s*\}\)/);
});

/* ---------------------------------------------------------------- mobile swipe + More menu, PWA chrome bars, mini-Monopoly */
test("mobile swipe drawer stays open when More popup menu opens and closes cleanly on outside press", { skip: skipDom }, async () => {
  const { JSDOM } = await import("jsdom");
  const dom = new JSDOM("<!doctype html><html><body><div id='list'><div class='txn'><div class='txn__body'>Coffee</div><div class='txn__actions'><div class='row-ctl'><button class='more-btn' type='button'>More</button></div></div></div></div><div id='overlay-root'></div></body></html>", { url: "http://localhost:4000/" });
  const prevWin = globalThis.window;
  const prevDoc = globalThis.document;
  const prevEl = globalThis.Element;
  const prevNode = globalThis.Node;
  const prevGCS = globalThis.getComputedStyle;
  globalThis.window = dom.window;
  globalThis.document = dom.window.document;
  globalThis.Element = dom.window.Element;
  globalThis.Node = dom.window.Node;
  globalThis.getComputedStyle = dom.window.getComputedStyle.bind(dom.window);
  dom.window.matchMedia = () => ({ matches: true });
  try {
    const { bindRowSwipe } = await import("../assets/js/shell/row-swipe.js");
    const { menu } = await import("../assets/js/shell/overlays.js");
    const list = dom.window.document.getElementById("list");
    const row = list.querySelector(".txn");
    const moreBtn = list.querySelector(".more-btn");

    const swipe = bindRowSwipe(list, { rowSelector: ".txn", drawerSelector: ".txn__actions" });

    // Open drawer by focusing the More button (touch keyboard/reveal path).
    moreBtn.focus();
    assert.equal(row.classList.contains("is-swiped"), true, "drawer opens when revealed");

    // Pressing More opens the popup menu and moves focus into .popup-menu (outside row).
    let selected = 0;
    const closeMenu = menu(moreBtn, [
      { label: "Duplicate transaction…", onSelect: () => { selected++; } },
      { label: "Show in Raw view", onSelect: () => {} },
    ]);
    const popup = dom.window.document.querySelector(".popup-menu");
    assert.ok(popup, "popup menu mounted");
    assert.equal(row.classList.contains("is-swiped"), true, "drawer MUST stay open while More menu is open");

    // Pointerdown on a menu item inside the popup menu must not prematurely collapse the drawer.
    const menuItem = popup.querySelector(".popup-menu__item");
    menuItem.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true }));
    assert.equal(row.classList.contains("is-swiped"), true, "drawer stays open during tap on menu item");

    // Closing menu via toggle keeps drawer smoothly open (no flicker/bounce).
    closeMenu({ restoreFocus: true });
    assert.equal(row.classList.contains("is-swiped"), true);

    // Opening again and tapping outside both popup and row closes BOTH and does NOT pop drawer back open.
    menu(moreBtn, [{ label: "Duplicate transaction…", onSelect: () => { selected++; } }]);
    assert.equal(row.classList.contains("is-swiped"), true);
    dom.window.document.body.dispatchEvent(new dom.window.Event("pointerdown", { bubbles: true }));
    assert.equal(dom.window.document.querySelector(".popup-menu"), null, "popup closes on outside pointerdown");
    assert.equal(row.classList.contains("is-swiped"), false, "drawer closes cleanly on outside pointerdown and stays closed");

    swipe.dispose();
  } finally {
    globalThis.window = prevWin;
    globalThis.document = prevDoc;
    globalThis.Element = prevEl;
    globalThis.Node = prevNode;
    globalThis.getComputedStyle = prevGCS;
  }
});

test("PWA manifest & theme-color stay synchronized with active app theme (no mismatched top/bottom bars)", () => {
  const manifest = JSON.parse(readRepo("manifest.webmanifest"));
  assert.equal(manifest.background_color, "#f6f6f7");
  assert.equal(manifest.theme_color, "#f0f0f2", "manifest theme_color aligns with light shell surface");

  const indexHtml = readRepo("index.html");
  assert.match(indexHtml, /viewport-fit=cover/);
  assert.match(indexHtml, /<meta name="theme-color" content="#f0f0f2"/);
  assert.doesNotMatch(indexHtml, /<meta name="theme-color"[^>]*media=/, "static media theme-color tags must not override app Light/Dark choice");
  assert.match(indexHtml, /apple-mobile-web-app-status-bar-style/);

  const hostJs = readRepo("assets/js/shell/host.js");
  assert.match(hostJs, /meta\[name="theme-color"\]/);
  assert.match(hostJs, /#1e2128/);
  assert.match(hostJs, /#f0f0f2/);
});

test("empty workspace hosts only full-bleed Conway's Game of Life with verified repeating patterns and cell toggling", async () => {
  const indexHtml = readRepo("index.html");
  assert.doesNotMatch(indexHtml, /mini-monopoly/);
  const emptyBlock = indexHtml.slice(indexHtml.indexOf('id="editor-empty"'), indexHtml.indexOf("</main>"));
  assert.doesNotMatch(emptyBlock, /Nothing is open/i, "empty state text must be removed");
  assert.doesNotMatch(emptyBlock, /<button/i, "empty state buttons must be removed");
  assert.doesNotMatch(emptyBlock, /data-open=/, "empty state must not contain action triggers");

  const life = await import("../assets/js/shell/game-of-life.js");
  assert.ok(life.PATTERNS.length >= 6, "includes a varied catalog of repeating patterns");

  // Every repeating pattern in PATTERNS must return to its exact initial state after `period` steps
  // and never earlier — both on a spacious desktop grid and on a portrait mobile grid (with rotation).
  const grids = [
    { label: "desktop", cols: 40, rows: 34 },
    { label: "portrait-mobile", cols: 24, rows: 42 },
  ];
  for (const { label, cols, rows } of grids) {
    for (const p of life.PATTERNS) {
      const w = p.rows[0].length;
      const h = p.rows.length;
      if (!((w + 6 <= cols && h + 6 <= rows) || (h + 6 <= cols && w + 6 <= rows))) continue;
      const g0 = life.createGrid(cols, rows);
      life.stampPattern(g0, cols, rows, p);
      let g = g0;
      let periodFound = -1;
      for (let i = 1; i <= p.period + 2; i++) {
        g = life.stepGrid(g, cols, rows);
        if (g.every((v, idx) => v === g0[idx])) {
          periodFound = i;
          break;
        }
      }
      assert.equal(periodFound, p.period, `${p.id} must repeat with period ${p.period} on ${label} (${cols}x${rows})`);
    }
  }

  // Random pattern selection respects rng & dimensions.
  const pickedA = life.pickRepeatingPattern(50, 40, () => 0);
  const pickedB = life.pickRepeatingPattern(50, 40, () => 0.99);
  assert.notEqual(pickedA.id, pickedB.id);

  // Resize preserves existing cells centered.
  const small = life.createGrid(10, 10);
  small[5 * 10 + 5] = 1;
  const bigger = life.resizeGrid(small, 10, 10, 20, 20);
  assert.equal(bigger[10 * 20 + 10], 1);

  // Continuous line painting covers every cell between endpoints without gaps.
  const lineGrid = life.createGrid(10, 10);
  life.paintLine(lineGrid, 10, 10, 1, 1, 5, 5, 1);
  for (let i = 1; i <= 5; i++) assert.equal(lineGrid[i * 10 + i], 1);
  life.paintLine(lineGrid, 10, 10, 1, 1, 5, 5, 0);
  for (let i = 1; i <= 5; i++) assert.equal(lineGrid[i * 10 + i], 0);

  // DOM mount & pointer toggle smoke test inside JSDOM (when installed).
  if (domEnv) {
    const { JSDOM } = await import("jsdom");
    const dom = new JSDOM("<!doctype html><html><body><div id='empty'></div></body></html>");
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    globalThis.document = dom.window.document;
    globalThis.window = dom.window;
    try {
      const hostEl = dom.window.document.getElementById("empty");
      Object.defineProperty(hostEl, "clientWidth", { value: 360, configurable: true });
      Object.defineProperty(hostEl, "clientHeight", { value: 360, configurable: true });
      const api = life.mountGameOfLife(hostEl, { rng: () => 0 });
      const canvas = hostEl.querySelector("canvas.life-canvas");
      assert.ok(canvas, "mounts full-bleed canvas");
      assert.equal(hostEl.querySelectorAll("button").length, 0, "no buttons inside empty workspace");
      assert.equal(hostEl.textContent.trim(), "", "no text inside empty workspace");

      const st = api.getState();
      assert.equal(st.seeded, true);
      assert.ok(st.grid.some((v) => v === 1), "starts with a live repeating pattern");

      // Find one dead cell and one alive cell and verify pointerdown toggles each.
      canvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 360, height: 360 });
      const deadIdx = st.grid.findIndex((v) => v === 0);
      const aliveIdx = st.grid.findIndex((v) => v === 1);
      assert.ok(deadIdx >= 0 && aliveIdx >= 0);

      const cellPoint = (idx) => ({
        clientX: ((idx % st.cols) + 0.5) * (360 / st.cols),
        clientY: (Math.floor(idx / st.cols) + 0.5) * (360 / st.rows),
      });
      const dispatchPointer = (type, pt) => {
        const ev = new dom.window.Event(type, { bubbles: true, cancelable: true });
        ev.pointerId = 1;
        ev.pointerType = "mouse";
        ev.button = 0;
        ev.clientX = pt.clientX;
        ev.clientY = pt.clientY;
        canvas.dispatchEvent(ev);
      };

      const deadPt = cellPoint(deadIdx);
      dispatchPointer("pointerdown", deadPt);
      dispatchPointer("pointerup", deadPt);
      assert.equal(api.getState().grid[deadIdx], 1, "clicking a dead cell makes it alive");

      const alivePt = cellPoint(aliveIdx);
      dispatchPointer("pointerdown", alivePt);
      dispatchPointer("pointerup", alivePt);
      assert.equal(api.getState().grid[aliveIdx], 0, "clicking an alive cell makes it dead");

      api.dispose();
      assert.equal(hostEl.querySelector("canvas"), null);
    } finally {
      globalThis.document = prevDoc;
      globalThis.window = prevWin;
    }
  }
});

