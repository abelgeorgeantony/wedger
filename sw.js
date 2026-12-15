/* sw.js — full offline Service Worker for Wedger.
 *
 * Strategy:
 *   - Same-origin app shell & ALL runtime assets (CSS, HTML templates, dialogs, special views,
 *     help articles, JS modules, CodeMirror bundle, and every SVG/PNG icon): precached during
 *     install so installing the PWA and going offline immediately works everywhere without
 *     having to open each view or file type first. Served network-first with cache fallback
 *     while online so updates arrive immediately.
 *   - hledger-lib-wasm CDN bundle: cache-first in WASM_CACHE (and warmed right after first load
 *     so even files fetched before the SW claimed the page are available offline).
 *   - Local dev WASM server (:5001): network-first with WASM_CACHE fallback (including HEAD
 *     reachability probes) so local rebuilds stay fresh while online and offline mobile testing
 *     over adb reverse still works when disconnected.
 *   - Google Fonts: cached in FONT_CACHE so offline typography matches online.
 *   - GitHub API (api.github.com): never intercepted.
 *   - Supports explicit client messages:
 *       WARM_EXTERNAL — fills any uncached shell, WASM, and font entries without re-fetching hits.
 *       REFRESH_ALL   — refetches every shell, WASM, and font resource with cache:"reload" while
 *                       preserving existing cached entries if any network request fails.
 */
const SHELL_CACHE = "wedger-shell-v2";
const WASM_CACHE = "wedger-wasm-v1";
const FONT_CACHE = "wedger-fonts-v1";
const ACTIVE_CACHES = new Set([SHELL_CACHE, WASM_CACHE, FONT_CACHE]);
const PRECACHE_CONCURRENCY = 6;

const PRECACHE_URLS = [
  "./",
  "./index.html",
  "./manifest.webmanifest",

  // Stylesheets
  "./assets/css/base.css",
  "./assets/css/components.css",
  "./assets/css/time.css",

  // Dialogs
  "./assets/dialogs/add-transaction.html",
  "./assets/dialogs/add-transaction.js",
  "./assets/dialogs/cloud-signin.html",
  "./assets/dialogs/cloud-signin.js",
  "./assets/dialogs/timeclock-clock-out.html",
  "./assets/dialogs/timeclock-clock-out.js",
  "./assets/dialogs/timeclock-session.html",
  "./assets/dialogs/timeclock-session.js",
  "./assets/dialogs/timedot-day.html",
  "./assets/dialogs/timedot-day.js",
  "./assets/dialogs/timedot-entry.html",
  "./assets/dialogs/timedot-entry.js",

  // Help documentation
  "./assets/help/help.json",
  "./assets/help/activity-and-reports/activity.md",
  "./assets/help/activity-and-reports/reports.md",
  "./assets/help/cloud-sync/conflicts.md",
  "./assets/help/cloud-sync/github.md",
  "./assets/help/cloud-sync/overview.md",
  "./assets/help/files/creating-files.md",
  "./assets/help/files/importing-files.md",
  "./assets/help/files/managing-files.md",
  "./assets/help/files/tabs-and-navigation.md",
  "./assets/help/getting-started/plain-text-accounting.md",
  "./assets/help/getting-started/what-is-wedger.md",
  "./assets/help/getting-started/workspace-tour.md",
  "./assets/help/journals/checks-and-errors.md",
  "./assets/help/journals/rendered-and-raw.md",
  "./assets/help/journals/search-and-filter.md",
  "./assets/help/journals/transactions.md",
  "./assets/help/settings-and-shortcuts/keyboard-shortcuts.md",
  "./assets/help/settings-and-shortcuts/settings.md",
  "./assets/help/time-tracking/overview.md",
  "./assets/help/time-tracking/timeclock.md",
  "./assets/help/time-tracking/timedot.md",

  // Icons (every UI, filetype, and app icon)
  "./assets/icons/3-vertical-dots.svg",
  "./assets/icons/apple-touch-icon.png",
  "./assets/icons/calendar.svg",
  "./assets/icons/close.svg",
  "./assets/icons/csv.svg",
  "./assets/icons/dropdown.svg",
  "./assets/icons/file.svg",
  "./assets/icons/github.svg",
  "./assets/icons/hide-sidebar.svg",
  "./assets/icons/import-file.svg",
  "./assets/icons/journal.svg",
  "./assets/icons/new-file.svg",
  "./assets/icons/plus.svg",
  "./assets/icons/refresh.svg",
  "./assets/icons/reports.svg",
  "./assets/icons/rules.svg",
  "./assets/icons/settings.svg",
  "./assets/icons/timeclock.svg",
  "./assets/icons/timedot.svg",
  "./assets/icons/wedger-icon-192.png",
  "./assets/icons/wedger-icon-512.png",
  "./assets/icons/wedger-icon-maskable-512.png",
  "./assets/icons/wedger-icon.svg",

  // Scripts & modules
  "./assets/js/codemirror/bundle.js",
  "./assets/js/github-sync.js",
  "./assets/js/help/figures.js",
  "./assets/js/help/markdown.js",
  "./assets/js/help/search.js",
  "./assets/js/shell/activity-model.js",
  "./assets/js/shell/core.js",
  "./assets/js/shell/editor-service.js",
  "./assets/js/shell/engine.js",
  "./assets/js/shell/file-icons.js",
  "./assets/js/shell/find.js",
  "./assets/js/shell/format.js",
  "./assets/js/shell/github-sync-engine.js",
  "./assets/js/shell/host.js",
  "./assets/js/shell/import-utils.js",
  "./assets/js/shell/journal-highlight.js",
  "./assets/js/shell/keyboard-shortcuts.js",
  "./assets/js/shell/main.js",
  "./assets/js/shell/menubar.js",
  "./assets/js/shell/offline.js",
  "./assets/js/shell/overlays.js",
  "./assets/js/shell/record-identity.js",
  "./assets/js/shell/registry.js",
  "./assets/js/shell/renderers/journal.js",
  "./assets/js/shell/renderers/special.js",
  "./assets/js/shell/report-model.js",
  "./assets/js/shell/report-view.js",
  "./assets/js/shell/reveal.js",
  "./assets/js/shell/row-swipe.js",
  "./assets/js/shell/sample-workspace.js",
  "./assets/js/shell/sidebar.js",
  "./assets/js/shell/templates.js",
  "./assets/js/shell/time-controls.js",
  "./assets/js/shell/time-dialog.js",
  "./assets/js/shell/time-format.js",
  "./assets/js/shell/time-highlight.js",
  "./assets/js/shell/time-import.js",
  "./assets/js/shell/time-register.js",
  "./assets/js/shell/time-report-notes.js",
  "./assets/js/shell/time-select.js",
  "./assets/js/shell/time-session.js",
  "./assets/js/shell/time-ui.js",
  "./assets/js/shell/timeclock.js",
  "./assets/js/shell/timedot.js",
  "./assets/js/shell/zip.js",
  "./assets/js/storage.js",
  "./assets/js/ui/helpers.js",

  // Special views & manifests
  "./assets/special/activity-menu.html",
  "./assets/special/activity.html",
  "./assets/special/activity.js",
  "./assets/special/cloud-sync.html",
  "./assets/special/cloud-sync.js",
  "./assets/special/create-file.html",
  "./assets/special/create-file.js",
  "./assets/special/help.html",
  "./assets/special/help.js",
  "./assets/special/import-file.html",
  "./assets/special/import-file.js",
  "./assets/special/manifest.json",
  "./assets/special/reports-output-menu.html",
  "./assets/special/reports-output.html",
  "./assets/special/reports-output.js",
  "./assets/special/settings.html",
  "./assets/special/settings.js",
  "./assets/special/templates.json",
  "./assets/special/timeclock-menu.html",
  "./assets/special/timeclock.html",
  "./assets/special/timeclock.js",
  "./assets/special/timedot-menu.html",
  "./assets/special/timedot.html",
  "./assets/special/timedot.js",
  "./assets/special/welcome.html",
  "./assets/special/welcome.js",

  // Journal views
  "./assets/views/journal-menu.html",
  "./assets/views/journal.html",
];

const customWasmBases = new Set();

function isWasmCdn(url) {
  return url.origin === "https://cdn.jsdelivr.net" && url.pathname.includes("/hledger-lib-wasm");
}

function isLocalWasm(url) {
  return url.port === "5001";
}

function isFontCdn(url) {
  return url.origin === "https://fonts.googleapis.com" || url.origin === "https://fonts.gstatic.com";
}

function isCustomWasm(url) {
  for (const base of customWasmBases) {
    if (url.href.startsWith(base)) return true;
  }
  return false;
}

function isSwScript(url) {
  return url.origin === self.location.origin && url.pathname.endsWith("/sw.js");
}

function normalizeBasePrefix(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const u = new URL(raw);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    return u.href.endsWith("/") ? u.href : `${u.href}/`;
  } catch {
    return null;
  }
}

async function cleanResponse(res) {
  if (!res.redirected) return res.clone();
  const body = await res.clone().arrayBuffer();
  return new Response(body, {
    status: res.status,
    statusText: res.statusText,
    headers: new Headers(res.headers),
  });
}

async function runPool(items, concurrency, worker) {
  const results = new Array(items.length);
  let next = 0;
  const count = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: count }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await worker(items[idx], idx);
    }
  }));
  return results;
}

/**
 * Fetches `url` and writes it to `cache` only on HTTP 200.
 * Never removes an existing cached copy when a fetch fails.
 */
async function cacheUrl(cache, url, { cacheMode = "default", onlyIfMissing = false, mode = undefined } = {}) {
  try {
    if (onlyIfMissing) {
      const existing = await cache.match(url, { ignoreVary: true });
      if (existing) return { ok: true, skipped: true, response: existing };
    }
    const init = { cache: cacheMode };
    if (mode) init.mode = mode;
    const res = await fetch(url, init);
    if (!res.ok || res.status !== 200) return { ok: false, skipped: false, response: null };
    const toStore = await cleanResponse(res);
    await cache.put(url, toStore);
    return { ok: true, skipped: false, response: res };
  } catch {
    return { ok: false, skipped: false, response: null };
  }
}

async function cacheShell({ cacheMode = "default", onlyIfMissing = false } = {}) {
  const cache = await caches.open(SHELL_CACHE);
  const outcomes = await runPool(PRECACHE_URLS, PRECACHE_CONCURRENCY, (url) =>
    cacheUrl(cache, url, { cacheMode, onlyIfMissing })
  );
  let cached = 0;
  let failed = 0;
  for (const r of outcomes) {
    if (r?.ok) cached++;
    else failed++;
  }
  return { cached, failed, total: PRECACHE_URLS.length };
}

/** Discovers relative ES module / Worker / WASM URLs inside a cached WASM JS file. */
function discoverJsDeps(jsText, sourceUrl, basePrefix) {
  const out = [];
  if (typeof jsText !== "string" || !jsText) return out;
  const patterns = [
    /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["'](\.\.?\/[^"']+?\.(?:mjs|js))["']/g,
    /import\s*\(\s*["'](\.\.?\/[^"']+?\.(?:mjs|js))["']\s*\)/g,
    /new\s+URL\s*\(\s*["'](\.\.?\/[^"']+?\.(?:mjs|js|wasm(?:\.gz)?|json))["']\s*,\s*import\.meta\.url\s*\)/g,
    /["'](\.\.?\/[^"']+?\.wasm(?:\.gz)?)["']/g,
  ];
  let sourceOrigin = "";
  try { sourceOrigin = new URL(sourceUrl).origin; } catch { return out; }
  for (const re of patterns) {
    let m;
    while ((m = re.exec(jsText)) !== null) {
      try {
        const resolved = new URL(m[1], sourceUrl).href;
        if (basePrefix ? resolved.startsWith(basePrefix) : new URL(resolved).origin === sourceOrigin) {
          out.push(resolved);
        }
      } catch { /* ignore malformed relative literal */ }
    }
  }
  return out;
}

function isJsPath(urlStr) {
  try {
    const p = new URL(urlStr).pathname.toLowerCase();
    return p.endsWith(".js") || p.endsWith(".mjs");
  } catch {
    return false;
  }
}

async function cacheWasmUrls(urls = [], { wasmBase = null, cacheMode = "default", onlyIfMissing = false, includeExisting = false } = {}) {
  const cache = await caches.open(WASM_CACHE);
  const basePrefix = normalizeBasePrefix(wasmBase);
  if (basePrefix) {
    try {
      const u = new URL(basePrefix);
      if (!isWasmCdn(u) && !isLocalWasm(u) && u.origin !== self.location.origin) {
        customWasmBases.add(basePrefix);
      }
    } catch { /* ignore */ }
  }

  const queue = [];
  const seen = new Set();
  const enqueue = (raw) => {
    if (typeof raw !== "string" || !raw.trim()) return;
    try {
      const u = new URL(raw);
      if (u.protocol !== "http:" && u.protocol !== "https:") return;
      if (u.hostname === "api.github.com" || u.hostname === "github.com") return;
      if (seen.has(u.href)) return;
      seen.add(u.href);
      queue.push(u.href);
    } catch { /* ignore */ }
  };

  if (includeExisting) {
    const keys = await cache.keys();
    for (const req of keys) enqueue(req.url);
  }
  for (const u of urls) enqueue(u);

  let cached = 0;
  let failed = 0;
  for (let i = 0; i < queue.length; i++) {
    const url = queue[i];
    const r = await cacheUrl(cache, url, { cacheMode, onlyIfMissing, mode: "cors" });
    if (r.ok) {
      cached++;
      if (r.response && isJsPath(url)) {
        try {
          const text = await r.response.clone().text();
          for (const dep of discoverJsDeps(text, url, basePrefix)) enqueue(dep);
        } catch { /* ignore unreadable JS body */ }
      }
    } else {
      failed++;
    }
  }
  return { cached, failed, total: queue.length };
}

async function cacheFontUrls(urls = [], { cacheMode = "default", onlyIfMissing = false, includeExisting = false } = {}) {
  const cache = await caches.open(FONT_CACHE);
  const seen = new Set();
  const list = [];
  const enqueue = (raw) => {
    if (typeof raw !== "string" || !raw.trim()) return;
    try {
      const u = new URL(raw);
      if (!isFontCdn(u) || seen.has(u.href)) return;
      seen.add(u.href);
      list.push(u.href);
    } catch { /* ignore */ }
  };
  if (includeExisting) {
    const keys = await cache.keys();
    for (const req of keys) enqueue(req.url);
  }
  for (const u of urls) enqueue(u);

  const outcomes = await runPool(list, PRECACHE_CONCURRENCY, (url) =>
    cacheUrl(cache, url, { cacheMode, onlyIfMissing, mode: "cors" })
  );
  let cached = 0;
  let failed = 0;
  for (const r of outcomes) {
    if (r?.ok) cached++;
    else failed++;
  }
  return { cached, failed, total: list.length };
}

self.addEventListener("install", (event) => {
  event.waitUntil((async () => {
    await cacheShell({ cacheMode: "default", onlyIfMissing: false });
    await self.skipWaiting();
  })());
});

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => !ACTIVE_CACHES.has(k)).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;
  const replyPort = event.ports?.[0] ?? null;

  if (data.type === "WARM_EXTERNAL") {
    event.waitUntil((async () => {
      const [shell, wasm, fonts] = await Promise.all([
        cacheShell({ cacheMode: "default", onlyIfMissing: true }),
        cacheWasmUrls(data.wasmUrls ?? [], { wasmBase: data.wasmBase ?? null, cacheMode: "default", onlyIfMissing: true }),
        cacheFontUrls(data.fontUrls ?? [], { cacheMode: "default", onlyIfMissing: true }),
      ]);
      const summary = {
        ok: shell.failed === 0 && wasm.failed === 0 && fonts.failed === 0,
        cached: shell.cached + wasm.cached + fonts.cached,
        failed: shell.failed + wasm.failed + fonts.failed,
        total: shell.total + wasm.total + fonts.total,
        shell,
        wasm,
        fonts,
      };
      replyPort?.postMessage(summary);
      replyPort?.close?.();
    })());
    return;
  }

  if (data.type === "REFRESH_ALL") {
    event.waitUntil((async () => {
      const [shell, wasm, fonts] = await Promise.all([
        cacheShell({ cacheMode: "reload", onlyIfMissing: false }),
        cacheWasmUrls(data.wasmUrls ?? [], {
          wasmBase: data.wasmBase ?? null,
          cacheMode: "reload",
          onlyIfMissing: false,
          includeExisting: true,
        }),
        cacheFontUrls(data.fontUrls ?? [], {
          cacheMode: "reload",
          onlyIfMissing: false,
          includeExisting: true,
        }),
      ]);
      const summary = {
        ok: shell.failed === 0 && wasm.failed === 0 && fonts.failed === 0,
        cached: shell.cached + wasm.cached + fonts.cached,
        failed: shell.failed + wasm.failed + fonts.failed,
        total: shell.total + wasm.total + fonts.total,
        shell,
        wasm,
        fonts,
      };
      replyPort?.postMessage(summary);
      replyPort?.close?.();
    })());
  }
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  const url = new URL(request.url);

  // Never intercept GitHub API / website or the service worker script itself.
  if (url.hostname === "api.github.com" || url.hostname === "github.com" || isSwScript(url)) return;

  // Support local dev WASM (:5001) HEAD reachability probes when offline if the entry is cached.
  if (request.method === "HEAD") {
    if (!isLocalWasm(url) && !isCustomWasm(url)) return;
    event.respondWith((async () => {
      try {
        return await fetch(request);
      } catch {
        const cache = await caches.open(WASM_CACHE);
        const cached = await cache.match(url.href, { ignoreVary: true });
        if (cached) return new Response(null, { status: 200, statusText: "OK" });
        throw new Error("Offline and not cached");
      }
    })());
    return;
  }

  if (request.method !== "GET") return;

  // Production / custom WASM CDN: cache-first for fast offline-ready startup.
  if (isWasmCdn(url) || isCustomWasm(url)) {
    event.respondWith((async () => {
      const cache = await caches.open(WASM_CACHE);
      const cached = await cache.match(request, { ignoreVary: true });
      if (cached) return cached;
      const res = await fetch(request);
      if (res.ok && res.status === 200) {
        cleanResponse(res).then((copy) => cache.put(request, copy)).catch(() => {});
      }
      return res;
    })());
    return;
  }

  // Local dev WASM (:5001): network-first so local rebuilds stay live, with offline cache fallback.
  if (isLocalWasm(url)) {
    event.respondWith((async () => {
      const cache = await caches.open(WASM_CACHE);
      try {
        const res = await fetch(request);
        if (res.ok && res.status === 200) {
          cleanResponse(res).then((copy) => cache.put(request, copy)).catch(() => {});
        }
        return res;
      } catch {
        const cached = await cache.match(request, { ignoreVary: true });
        if (cached) return cached;
        throw new Error("Offline and not cached");
      }
    })());
    return;
  }

  // Google Fonts: cache-first for immutable font binaries, network-first for stylesheet CSS.
  if (isFontCdn(url)) {
    event.respondWith((async () => {
      const cache = await caches.open(FONT_CACHE);
      if (url.origin === "https://fonts.gstatic.com") {
        const cached = await cache.match(request, { ignoreVary: true });
        if (cached) return cached;
        const res = await fetch(request);
        if (res.ok && res.status === 200) {
          cleanResponse(res).then((copy) => cache.put(request, copy)).catch(() => {});
        }
        return res;
      }
      try {
        const res = await fetch(request);
        if (res.ok && res.status === 200) {
          cleanResponse(res).then((copy) => cache.put(request, copy)).catch(() => {});
        }
        return res;
      } catch {
        const cached = await cache.match(request, { ignoreVary: true });
        if (cached) return cached;
        throw new Error("Offline and not cached");
      }
    })());
    return;
  }

  if (url.origin !== self.location.origin) return;

  event.respondWith((async () => {
    const cache = await caches.open(SHELL_CACHE);
    try {
      const res = await fetch(request);
      if (res.ok && res.status === 200) {
        cleanResponse(res).then((copy) => cache.put(request, copy)).catch(() => {});
      }
      return res;
    } catch {
      const cached = await cache.match(request, {
        ignoreVary: true,
        ignoreSearch: request.mode === "navigate",
      });
      if (cached) return cached;
      if (request.mode === "navigate") {
        const indexFallback = await cache.match("./index.html", { ignoreVary: true });
        if (indexFallback) return indexFallback;
      }
      throw new Error("Offline and not cached");
    }
  })());
});
