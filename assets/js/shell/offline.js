/* offline.js — Service Worker lifecycle, automatic offline warming, and in-place resource reload.
 *
 * Keeps the installed PWA 100% usable offline right after first launch (even if the user
 * installs immediately without opening every view, dialog, help topic, or filetype icon),
 * and powers the "Reload resources" command in the tab-bar menu without reloading the page.
 */
import { resolveLibBases } from "./engine.js";

const SW_MESSAGE_TIMEOUT_MS = 60_000;
const SW_ACTIVATE_TIMEOUT_MS = 20_000;

export function canUseServiceWorker(loc = globalThis.location, nav = globalThis.navigator) {
  if (!nav || !("serviceWorker" in nav) || !loc) return false;
  return loc.protocol === "https:"
    || loc.hostname === "localhost"
    || loc.hostname === "127.0.0.1"
    || loc.hostname === "::1"
    || loc.hostname === "[::1]";
}

/**
 * Collects external runtime URLs (WASM engine + Google Fonts) observed on this page so the
 * Service Worker can cache them even if they were fetched on first load before clients.claim().
 */
export function collectExternalResources({ engine = null, perf = globalThis.performance, doc = globalThis.document, loc = globalThis.location, storage = globalThis.localStorage } = {}) {
  let wasmBase = engine?.baseUrl ?? null;
  if (!wasmBase) {
    try {
      const { bases, probeFirst } = resolveLibBases({ loc, storage });
      if (!probeFirst && bases[0]) wasmBase = bases[0];
    } catch { /* ignore */ }
  }

  const wasmSet = new Set();
  const fontSet = new Set();

  const addWasm = (u) => {
    if (typeof u !== "string" || !u) return;
    if (u.startsWith("http://") || u.startsWith("https://")) wasmSet.add(u);
  };
  const addFont = (u) => {
    if (typeof u !== "string" || !u) return;
    try {
      const parsed = new URL(u);
      if (parsed.origin === "https://fonts.googleapis.com" || parsed.origin === "https://fonts.gstatic.com") {
        fontSet.add(parsed.href);
      }
    } catch { /* ignore */ }
  };

  if (wasmBase) addWasm(`${wasmBase}js/hledger.js`);
  for (const u of engine?.resourceUrls ?? []) addWasm(u);

  try {
    const entries = perf?.getEntriesByType?.("resource") ?? [];
    for (const entry of entries) {
      const name = entry?.name;
      if (typeof name !== "string" || !name) continue;
      if (name.startsWith("https://fonts.googleapis.com/") || name.startsWith("https://fonts.gstatic.com/")) {
        addFont(name);
        continue;
      }
      if (
        (wasmBase && name.startsWith(wasmBase))
        || (name.startsWith("https://cdn.jsdelivr.net/") && name.includes("/hledger-lib-wasm"))
      ) {
        addWasm(name);
        continue;
      }
      try {
        const parsed = new URL(name);
        if (parsed.port === "5001") addWasm(parsed.href);
      } catch { /* ignore */ }
    }
  } catch { /* ignore Performance API errors */ }

  try {
    const links = doc?.querySelectorAll?.('link[rel="stylesheet"][href]') ?? [];
    for (const link of links) addFont(link.href || link.getAttribute?.("href"));
  } catch { /* ignore */ }

  return {
    wasmBase,
    wasmUrls: [...wasmSet],
    fontUrls: [...fontSet],
  };
}

function waitForActivated(worker, timeoutMs = SW_ACTIVATE_TIMEOUT_MS) {
  if (!worker || worker.state === "activated") return Promise.resolve();
  if (worker.state === "redundant") return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.removeEventListener?.("statechange", onChange);
      resolve();
    };
    const onChange = () => {
      if (worker.state === "activated" || worker.state === "redundant") done();
    };
    const timer = setTimeout(done, timeoutMs);
    worker.addEventListener?.("statechange", onChange);
  });
}

function postSwMessage(worker, payload, timeoutMs = SW_MESSAGE_TIMEOUT_MS) {
  if (!worker || typeof worker.postMessage !== "function") {
    return Promise.resolve(null);
  }
  return new Promise((resolve, reject) => {
    if (typeof MessageChannel !== "function") {
      worker.postMessage(payload);
      resolve(null);
      return;
    }
    const channel = new MessageChannel();
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      channel.port1.close?.();
      reject(new Error("Timed out while refreshing offline cache."));
    }, timeoutMs);
    channel.port1.onmessage = (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      channel.port1.close?.();
      resolve(e.data ?? null);
    };
    try {
      worker.postMessage(payload, [channel.port2]);
    } catch (err) {
      settled = true;
      clearTimeout(timer);
      channel.port1.close?.();
      channel.port2.close?.();
      reject(err);
    }
  });
}

export class OfflineManager {
  #refreshing = false;
  #regPromise = null;
  #engine = null;
  #inited = false;

  get refreshing() { return this.#refreshing; }

  /** Registers sw.js early and automatically warms external WASM & font caches once ready. */
  init({ engine, loc = globalThis.location, nav = globalThis.navigator, win = globalThis.window } = {}) {
    this.#engine = engine ?? this.#engine;
    if (this.#inited) return;
    this.#inited = true;

    if (!canUseServiceWorker(loc, nav)) return;

    this.#ensureRegistration(nav).then(() => this.warm({ engine: this.#engine, loc, nav })).catch(() => {});

    if (this.#engine?.on) {
      this.#engine.on("status", (status) => {
        if (status === "ready") this.warm({ engine: this.#engine, loc, nav }).catch(() => {});
      });
    }
    if (this.#engine?.ready) {
      this.warm({ engine: this.#engine, loc, nav }).catch(() => {});
    }
    if (win?.addEventListener) {
      if (typeof document !== "undefined" && document.readyState === "complete") {
        this.warm({ engine: this.#engine, loc, nav }).catch(() => {});
      } else {
        win.addEventListener("load", () => {
          this.warm({ engine: this.#engine, loc, nav }).catch(() => {});
        }, { once: true });
      }
    }
  }

  async #ensureRegistration(nav = globalThis.navigator) {
    if (!nav?.serviceWorker) return null;
    if (!this.#regPromise) {
      this.#regPromise = nav.serviceWorker.register("./sw.js").catch((err) => {
        this.#regPromise = null;
        throw err;
      });
    }
    const reg = await this.#regPromise;
    if (reg?.installing) await waitForActivated(reg.installing);
    else if (reg?.waiting) await waitForActivated(reg.waiting);
    const readyReg = await nav.serviceWorker.ready;
    return readyReg ?? reg;
  }

  /** Fills any uncached shell, WASM, and font entries in the background without re-fetching hits. */
  async warm({ engine = this.#engine, loc = globalThis.location, nav = globalThis.navigator, perf = globalThis.performance, doc = globalThis.document, storage = globalThis.localStorage } = {}) {
    if (!canUseServiceWorker(loc, nav)) return null;
    try {
      const reg = await this.#ensureRegistration(nav);
      const worker = reg?.active ?? nav.serviceWorker.controller;
      if (!worker) return null;
      const ext = collectExternalResources({ engine, perf, doc, loc, storage });
      return await postSwMessage(worker, { type: "WARM_EXTERNAL", ...ext });
    } catch {
      return null;
    }
  }

  /**
   * Refetches all app assets, icons, templates, help docs, WASM engine files, and fonts
   * cleanly in place without reloading the page or disrupting open tabs / unsaved edits.
   */
  async reloadAll({
    engine = this.#engine,
    registry,
    assets,
    editors,
    host,
    loc = globalThis.location,
    nav = globalThis.navigator,
    perf = globalThis.performance,
    doc = globalThis.document,
    storage = globalThis.localStorage,
  } = {}) {
    if (this.#refreshing) return { ok: false, busy: true };
    if (nav && nav.onLine === false) {
      host?.notify?.("You're offline. Connect to the internet to reload resources.", "error");
      return { ok: false, offline: true };
    }

    this.#refreshing = true;
    host?.notify?.("Reloading resources…", "info", 3000);
    try {
      // If the accounting engine previously failed (e.g. started offline), recover it first so its
      // active WASM base and asset URLs are included in the cache refresh.
      if (engine?.status === "error" && typeof engine.retry === "function") {
        await engine.retry().catch(() => {});
      }

      const swSupported = canUseServiceWorker(loc, nav);
      let swResult = null;
      if (swSupported) {
        const reg = await this.#ensureRegistration(nav);
        if (reg) {
          try { await reg.update(); } catch { /* keep going with active worker */ }
          if (reg.installing) await waitForActivated(reg.installing);
          else if (reg.waiting) await waitForActivated(reg.waiting);
          const worker = reg.active ?? nav.serviceWorker.controller;
          if (worker) {
            const ext = collectExternalResources({ engine, perf, doc, loc, storage });
            swResult = await postSwMessage(worker, { type: "REFRESH_ALL", ...ext });
          }
        }
      }

      // Clear in-memory template/manifest/help caches and reload the contribution manifest in place.
      assets?.clearCache?.();
      if (registry?.load) {
        await registry.load().catch(() => {});
      }
      // Recover any open tabs currently stuck on a load error without touching healthy open tabs.
      if (editors?.retryFailed) {
        await editors.retryFailed().catch(() => {});
      }

      if (!swSupported) {
        host?.notify?.("Reloaded app templates and engine. Full offline caching requires HTTPS or localhost.", "info", 5500);
        return { ok: true, swSupported: false, cached: 0, failed: 0, total: 0 };
      }
      if (!swResult) {
        host?.notify?.("Reloaded app templates, but the offline service worker isn't active yet.", "info", 5000);
        return { ok: false, swSupported: true, cached: 0, failed: 0, total: 0 };
      }
      if (swResult.failed === 0) {
        host?.notify?.(`Reloaded all ${swResult.cached} resources for offline use.`, "ok", 4500);
        return { ok: true, swSupported: true, ...swResult };
      }
      host?.notify?.(
        `Reloaded ${swResult.cached} of ${swResult.total} resources (${swResult.failed} failed; existing cached copies were kept).`,
        "error",
        6500,
      );
      return { ok: false, swSupported: true, ...swResult };
    } catch (err) {
      host?.notify?.(`Couldn't reload resources: ${err?.message ?? err}`, "error", 6000);
      return { ok: false, error: err?.message ?? String(err) };
    } finally {
      this.#refreshing = false;
    }
  }
}

export const offline = new OfflineManager();
