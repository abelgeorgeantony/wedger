// DOM-level tests for add-transaction.html + add-transaction.js:
// currency select, journal style preservation, custom "Other..." commodity,
// explicit typed commodity override, inline math, live ghost auto-balance,
// batch keep-open entry, and seamless lossless Form <-> Raw switching.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";

const jsdom = await import("jsdom").catch(() => null);

if (!jsdom) {
  test("add-transaction dialog DOM tests (skipped: jsdom not installed)", { skip: true }, () => {});
} else {
  const REPO = new URL("../", import.meta.url).href;
  const html = readFileSync(new URL("assets/dialogs/add-transaction.html", REPO), "utf8");
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const flush = async (n = 3) => { for (let i = 0; i < n; i++) await tick(); };

  const stub = `export function createBoundEditor(){ return { wrapper: document.createElement("div"), view:{state:{doc:{lines:1}}}, refresh(){}, focus(){}, getCursor(){return {line:1,col:1};}, setSelection(){}, destroy(){} }; }`;
  register("data:text/javascript," + encodeURIComponent(`export async function resolve(s,c,n){ if (s.endsWith("codemirror/bundle.js")) return { url: "data:text/javascript,"+encodeURIComponent(${JSON.stringify(stub)}), shortCircuit: true }; return n(s,c); }`));

  const dom = new jsdom.JSDOM("<!doctype html><html><body></body></html>", { url: "http://localhost/", pretendToBeVisual: true });
  const w = dom.window;
  for (const k of ["document", "window", "Event", "MouseEvent", "KeyboardEvent", "HTMLElement", "Node", "localStorage", "requestAnimationFrame", "cancelAnimationFrame", "getComputedStyle", "DOMParser", "MutationObserver"]) {
    Object.defineProperty(globalThis, k, { value: w[k] ?? w, configurable: true, writable: true });
  }
  const fire = (el, type, init = {}) => el.dispatchEvent(new w.Event(type, { bubbles: true, cancelable: true, ...init }));
  const key = (el, keyName, init = {}) => el.dispatchEvent(new w.KeyboardEvent("keydown", { key: keyName, bubbles: true, cancelable: true, ...init }));

  const { mount } = await import(REPO + "assets/dialogs/add-transaction.js");
  const { extractJournalCommodities } = await import(REPO + "assets/js/shell/format.js");

  function openDialog(params = {}) {
    const root = document.createElement("div");
    root.innerHTML = html;
    document.body.append(root);
    let closedWith = undefined;
    const close = (v) => { closedWith = v; };
    const api = mount({ root, params: { submit: async () => null, ...params }, close });
    return {
      root, api,
      get closedWith() { return closedWith; },
      cleanup() { api?.dispose?.(); root.remove(); },
    };
  }

  test("journal currency default, inline math, live auto-balance hint, and seamless Form <-> Raw round-trip", async () => {
    const commodities = extractJournalCommodities([
      { postings: [{ amount: "50.00 EUR" }, { amount: "-50.00 EUR" }] },
    ]);
    let submitted = null;
    const d = openDialog({
      commodities,
      accounts: ["expenses:food", "assets:bank"],
      descriptions: ["Dinner"],
      submit: async (text) => { submitted = text; return null; },
    });
    await flush();

    const rows = () => [...d.root.querySelectorAll(".atx__posting")];
    assert.equal(rows().length, 2);
    assert.equal(rows()[0].querySelector('select[name="commodity"]').value, "EUR");
    assert.equal(rows()[1].querySelector('select[name="commodity"]').value, "EUR");

    d.root.querySelector("#atx-date").value = "2026-04-10";
    d.root.querySelector("#atx-desc").value = "Dinner";
    rows()[0].querySelector('[name="account"]').value = "expenses:food";
    const amt0 = rows()[0].querySelector('[name="amount"]');
    amt0.focus();
    amt0.value = "12.50 + 7.50";
    fire(amt0, "input");
    assert.equal(d.root.querySelector('[data-slot="hint"]').textContent, "= 20");
    fire(amt0, "focusout");
    assert.equal(amt0.value, "20");

    rows()[1].querySelector('[name="account"]').value = "assets:bank";
    rows()[1].querySelector('[name="account"]').focus();
    fire(rows()[1].querySelector('[name="account"]'), "input");
    assert.match(d.root.querySelector('[data-slot="hint"]').textContent, /-20\.00 EUR/);

    // Form -> Raw -> Form round-trip
    const rawRadio = d.root.querySelector('[name="mode"][value="raw"]');
    const formRadio = d.root.querySelector('[name="mode"][value="form"]');
    rawRadio.checked = true; fire(rawRadio, "change");
    const rawVal = d.root.querySelector('[name="raw"]').value;
    assert.match(rawVal, /^2026-04-10 Dinner/m);
    assert.match(rawVal, /expenses:food\s+20 EUR/);
    assert.match(rawVal, /assets:bank$/m);

    formRadio.checked = true; fire(formRadio, "change");
    assert.equal(d.root.querySelector('[data-slot="pane-form"]').hidden, false);
    assert.equal(rows()[0].querySelector('select[name="commodity"]').value, "EUR");
    assert.equal(rows()[0].querySelector('[name="amount"]').value, "20");

    fire(d.root.querySelector("form"), "submit");
    await flush();
    assert.equal(d.closedWith, true);
    assert.equal(submitted, rawVal);
    d.cleanup();
  });

  test("Other... custom commodity registers cleanly and propagates to untouched empty rows", async () => {
    const d = openDialog({ defaultCommodity: "$" });
    await flush();

    const rows = () => [...d.root.querySelectorAll(".atx__posting")];
    const sel0 = rows()[0].querySelector('select[name="commodity"]');
    sel0.value = "__other__";
    fire(sel0, "change");
    const custom0 = rows()[0].querySelector('[name="commodity-custom"]');
    assert.equal(custom0.hidden, false);
    assert.equal(sel0.hidden, true);

    custom0.value = "INFY";
    key(custom0, "Enter");
    assert.equal(custom0.hidden, true);
    assert.equal(sel0.hidden, false);
    assert.equal(sel0.value, "INFY");
    assert.equal(rows()[1].querySelector('select[name="commodity"]').value, "INFY");
    d.cleanup();
  });

  test("explicit typed commodity/cost is preserved verbatim without double-prefixing and raw-only metadata stays protected", async () => {
    let submitted = null;
    const d = openDialog({ defaultCommodity: "₹", submit: async (t) => { submitted = t; return null; } });
    await flush();

    const rows = () => [...d.root.querySelectorAll(".atx__posting")];
    d.root.querySelector("#atx-date").value = "2026-05-01";
    d.root.querySelector("#atx-desc").value = "USD purchase";
    rows()[0].querySelector('[name="account"]').value = "assets:usd";
    rows()[0].querySelector('[name="amount"]').value = "100 USD @ 83.50 INR";
    fire(rows()[0].querySelector('[name="amount"]'), "input");
    assert.equal(rows()[0].querySelector('select[name="commodity"]').classList.contains("is-overridden"), true);
    rows()[1].querySelector('[name="account"]').value = "assets:bank";

    // Switch Form -> Raw -> Form: cost survives verbatim.
    const rawRadio = d.root.querySelector('[name="mode"][value="raw"]');
    const formRadio = d.root.querySelector('[name="mode"][value="form"]');
    rawRadio.checked = true; fire(rawRadio, "change");
    assert.match(d.root.querySelector('[name="raw"]').value, /100 USD @ 83\.50 INR/);

    formRadio.checked = true; fire(formRadio, "change");
    assert.equal(rows()[0].querySelector('[name="amount"]').value, "100 USD @ 83.50 INR");
    assert.equal(rows()[0].querySelector('select[name="commodity"]').value, "");

    // Transaction-level status (*) and header comment round-trip cleanly between Raw and Form mode.
    rawRadio.checked = true; fire(rawRadio, "change");
    d.root.querySelector('[name="raw"]').value = "2026-05-01 * Cleared ; note\n    assets:usd  100 USD\n    assets:bank";
    formRadio.checked = true; fire(formRadio, "change");
    assert.equal(d.root.querySelector('[data-slot="pane-form"]').hidden, false);
    assert.equal(d.root.querySelector('#atx-status').value, "*");
    assert.equal(d.root.querySelector('#atx-comment').value, "note");

    // Raw-only metadata (code + posting-level comment) refuses switching to Form safely.
    rawRadio.checked = true; fire(rawRadio, "change");
    d.root.querySelector('[name="raw"]').value = "2026-05-01 * (101) Cleared\n    assets:usd  100 USD ; posting note\n    assets:bank";
    formRadio.checked = true; fire(formRadio, "change");
    assert.equal(d.root.querySelector('[data-slot="pane-raw"]').hidden, false);
    assert.equal(d.root.querySelector('[data-slot="error"]').hidden, false);

    fire(d.root.querySelector("form"), "submit");
    await flush();
    assert.match(submitted, /\* \(101\) Cleared/);
    assert.match(submitted, /; posting note/);
    d.cleanup();
  });

  test("duplicate mode prefills description, comment, and postings with today's date and resets cleared status", async () => {
    let submitted = null;
    const orig = {
      id: 7,
      date: "2025-11-10",
      status: "*",
      description: "Internet bill",
      postings: [
        { account: "expenses:utilities", amount: "$60.00" },
        { account: "assets:bank", amount: "" },
      ],
      rawText: "2025-11-10 * Internet bill  ; recurring:true\n    expenses:utilities  $60.00\n    assets:bank",
    };
    const d = openDialog({
      txn: orig,
      duplicate: true,
      defaultCommodity: "$",
      submit: async (t) => { submitted = t; return null; },
    });
    await flush();

    assert.equal(d.root.querySelector('[data-slot="title"]').textContent, "Duplicate transaction");
    assert.equal(d.root.querySelector('[data-slot="submit"]').textContent, "Add transaction");
    assert.equal(d.root.querySelector('[data-slot="again-row"]').hidden, false);
    assert.notEqual(d.root.querySelector("#atx-date").value, "2025-11-10");
    assert.equal(d.root.querySelector("#atx-status").value, "");
    assert.equal(d.root.querySelector("#atx-desc").value, "Internet bill");
    assert.equal(d.root.querySelector("#atx-comment").value, "recurring:true");

    fire(d.root.querySelector("form"), "submit");
    await flush();
    assert.match(submitted, /Internet bill  ; recurring:true/);
    assert.doesNotMatch(submitted, /^\d{4}-\d{2}-\d{2} \*/);
    d.cleanup();
  });

  test("batch keep-open mode preserves date, updates counter, and switches Cancel to Done", async () => {
    const submitted = [];
    const d = openDialog({
      defaultCommodity: "$",
      submit: async (text) => { submitted.push(text); return null; },
    });
    await flush();

    d.root.querySelector("#atx-date").value = "2026-06-15";
    d.root.querySelector("#atx-desc").value = "Coffee";
    const rows = () => [...d.root.querySelectorAll(".atx__posting")];
    rows()[0].querySelector('[name="account"]').value = "expenses:food";
    rows()[0].querySelector('[name="amount"]').value = "5";
    rows()[1].querySelector('[name="account"]').value = "assets:cash";
    d.root.querySelector('[name="again"]').checked = true;

    fire(d.root.querySelector("form"), "submit");
    await flush();

    assert.equal(submitted.length, 1);
    assert.match(submitted[0], /\$5/);
    assert.equal(d.closedWith, undefined);
    assert.equal(d.root.querySelector("#atx-date").value, "2026-06-15");
    assert.equal(d.root.querySelector("#atx-desc").value, "");
    assert.equal(d.root.querySelector('[data-act="cancel"]').textContent, "Done");
    assert.match(d.root.querySelector('[data-slot="batch-status"]').textContent, /Added 1 transaction/);
    d.cleanup();
  });

  test("six-dots drag handle reorders postings via pointer drag and Alt+Arrow keys", async () => {
    const d = openDialog({ defaultCommodity: "$" });
    await flush();
    // Add a 3rd posting so we have 3 distinct rows.
    d.root.querySelector('[data-act="add-posting"]').click();
    const rowsContainer = d.root.querySelector('[data-slot="postings"]');
    const initRows = [...rowsContainer.children];
    assert.equal(initRows.length, 3);
    initRows[0].querySelector('[name="account"]').value = "expenses:a";
    initRows[1].querySelector('[name="account"]').value = "expenses:b";
    initRows[2].querySelector('[name="account"]').value = "assets:bank";

    // Mock bounding rects based on current DOM index (each row 40px tall, 8px gap).
    rowsContainer.getBoundingClientRect = () => ({ top: 0, bottom: 144, height: 144, left: 0, right: 400, width: 400 });
    for (const r of initRows) {
      r.getBoundingClientRect = () => {
        const idx = [...rowsContainer.children].indexOf(r);
        const m = /translateY\((-?[\d.]+)px\)/.exec(r.style.transform || "");
        const offset = m ? Number(m[1]) : 0;
        const top = idx * 48 + offset;
        return { top, bottom: top + 40, height: 40, left: 0, right: 400, width: 400 };
      };
    }

    const order = () => [...rowsContainer.children].map((r) => r.querySelector('[name="account"]').value);
    const pointer = (target, type, clientY) => {
      const ev = new w.Event(type, { bubbles: true, cancelable: true });
      ev.clientY = clientY; ev.button = 0; ev.pointerId = 1; ev.pointerType = "mouse";
      target.dispatchEvent(ev);
    };

    // Drag row 0 ("expenses:a") down past row 1 and row 2.
    const handle0 = initRows[0].querySelector(".atx__drag");
    assert.ok(handle0.querySelector("svg"), "six-dots SVG is rendered");
    assert.equal(handle0.querySelectorAll("circle").length, 6);
    pointer(handle0, "pointerdown", 20);
    assert.equal(initRows[0].classList.contains("is-dragging"), true);
    pointer(w, "pointermove", 72);
    assert.deepEqual(order(), ["expenses:b", "expenses:a", "assets:bank"]);
    pointer(w, "pointermove", 120);
    assert.deepEqual(order(), ["expenses:b", "assets:bank", "expenses:a"]);
    pointer(w, "pointerup", 120);
    assert.equal(initRows[0].classList.contains("is-dragging"), false);
    assert.equal(initRows[0].style.transform, "");

    // Keyboard Alt+ArrowUp moves focused row back up one slot.
    const acctA = initRows[0].querySelector('[name="account"]');
    acctA.focus();
    key(acctA, "ArrowUp", { altKey: true });
    assert.deepEqual(order(), ["expenses:b", "expenses:a", "assets:bank"]);
    assert.equal(document.activeElement, acctA);

    d.cleanup();
  });

  test("2D arrow keyboard navigation moves vertically across all form fields and horizontally at input edges", async () => {
    const d = openDialog({ defaultCommodity: "$" });
    await flush();
    d.root.querySelector('[data-act="add-posting"]').click();
    const rows = () => [...d.root.querySelectorAll(".atx__posting")];
    rows()[0].querySelector('[name="account"]').value = "expenses:food";
    rows()[1].querySelector('[name="account"]').value = "expenses:drink";
    rows()[2].querySelector('[name="account"]').value = "assets:bank";
    rows()[0].querySelector('[name="amount"]').value = "10";
    rows()[1].querySelector('[name="amount"]').value = "20";

    const sendKey = (el, k, init = {}) => {
      const ev = new w.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true, ...init });
      el.dispatchEvent(ev);
      return ev;
    };

    // Vertical: middle amount -> ArrowUp -> row 0 amount -> ArrowUp -> Description
    const amt1 = rows()[1].querySelector('[name="amount"]');
    amt1.focus();
    sendKey(amt1, "ArrowUp");
    assert.equal(document.activeElement, rows()[0].querySelector('[name="amount"]'));
    sendKey(document.activeElement, "ArrowUp");
    assert.equal(document.activeElement, d.root.querySelector("#atx-desc"));

    // Vertical down from Description -> row 0 account -> row 1 account -> row 2 account -> Add posting -> again -> Submit
    sendKey(document.activeElement, "ArrowDown");
    assert.equal(document.activeElement, rows()[0].querySelector('[name="account"]'));
    sendKey(document.activeElement, "ArrowDown");
    assert.equal(document.activeElement, rows()[1].querySelector('[name="account"]'));
    sendKey(document.activeElement, "ArrowDown");
    assert.equal(document.activeElement, rows()[2].querySelector('[name="account"]'));
    sendKey(document.activeElement, "ArrowDown");
    assert.equal(document.activeElement, d.root.querySelector('[data-act="add-posting"]'));
    sendKey(document.activeElement, "ArrowDown");
    assert.equal(document.activeElement, d.root.querySelector('[name="again"]'));
    sendKey(document.activeElement, "ArrowDown");
    assert.equal(document.activeElement, d.root.querySelector('[data-slot="submit"]'));

    // Horizontal edge: account middle caret does NOT jump; right edge DOES jump to corresponding amount.
    const acct1 = rows()[1].querySelector('[name="account"]');
    acct1.focus();
    acct1.setSelectionRange(3, 3);
    const midEv = sendKey(acct1, "ArrowRight");
    assert.equal(midEv.defaultPrevented, false);
    assert.equal(document.activeElement, acct1);

    // Shift+ArrowRight is never intercepted (preserves text selection).
    acct1.setSelectionRange(acct1.value.length, acct1.value.length);
    const shiftEv = sendKey(acct1, "ArrowRight", { shiftKey: true });
    assert.equal(shiftEv.defaultPrevented, false);

    // Plain ArrowRight at right edge of account focuses corresponding amount at caret 0.
    const edgeEv = sendKey(acct1, "ArrowRight");
    assert.equal(edgeEv.defaultPrevented, true);
    assert.equal(document.activeElement, amt1);
    assert.equal(amt1.selectionStart, 0);

    // ArrowLeft at start of amount returns to end of account.
    sendKey(amt1, "ArrowLeft");
    assert.equal(document.activeElement, acct1);
    assert.equal(acct1.selectionStart, acct1.value.length);

    // ArrowRight from end of amount -> currency select. Every arrow key stays native inside the select
    // (it changes the chosen option), so no key is swallowed there.
    amt1.focus();
    amt1.setSelectionRange(amt1.value.length, amt1.value.length);
    sendKey(amt1, "ArrowRight");
    const sel1 = rows()[1].querySelector('select[name="commodity"]');
    assert.equal(document.activeElement, sel1);
    for (const k of ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]) {
      assert.equal(sendKey(sel1, k).defaultPrevented, false, `native select ${k} is preserved`);
    }
    assert.equal(document.activeElement, sel1);

    // Up/Down keep belonging to the datalist while suggestions plausibly show, and navigate once they cannot.
    const acct0 = rows()[0].querySelector('[name="account"]');
    acct0.value = "expenses:fo";
    acct0.focus();
    d.root.querySelector("#atx-accounts"); // datalist exists
    assert.equal(sendKey(acct0, "ArrowDown").defaultPrevented, true, "no known accounts -> navigation proceeds");

    d.cleanup();
  });

  test("arrow keys defer to datalist suggestions while they are plausibly open", async () => {
    const d = openDialog({ defaultCommodity: "$", accounts: ["expenses:food", "assets:bank"] });
    await flush();
    const sendKey = (el, k) => {
      const ev = new w.KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true });
      el.dispatchEvent(ev);
      return ev;
    };
    const acct = d.root.querySelector('.atx__posting [name="account"]');
    acct.focus();
    acct.value = "food";                                   // matches expenses:food -> suggestions showing
    assert.equal(sendKey(acct, "ArrowDown").defaultPrevented, false);
    assert.equal(document.activeElement, acct);
    acct.value = "expenses:food";                          // exact match -> nothing left to pick, navigate
    assert.equal(sendKey(acct, "ArrowDown").defaultPrevented, true);

    d.cleanup();
  });

  test("unsaved work is restored silently after an accidental dismiss, and cleared by Cancel or a successful save", async () => {
    const draftKey = "add:test.journal";
    const store = "wedger_txn_draft:" + draftKey;
    localStorage.removeItem(store);
    let d = openDialog({ draftKey, defaultCommodity: "$" });
    await flush();
    assert.equal(d.root.querySelector('[data-slot="restored"]'), null, "no intrusive restored warning banner");
    d.root.querySelector('[name="description"]').value = "Coffee";
    const rows = d.root.querySelectorAll(".atx__posting");
    rows[0].querySelector('[name="account"]').value = "expenses:coffee";
    rows[0].querySelector('[name="amount"]').value = "4.50";
    fire(d.root.querySelector('[name="description"]'), "input");
    assert.ok(localStorage.getItem(store));
    d.cleanup();                                            // Escape / backdrop: no explicit discard

    d = openDialog({ draftKey, defaultCommodity: "$" });
    await flush();
    assert.equal(d.root.querySelector('[name="description"]').value, "Coffee");
    const r0 = d.root.querySelector(".atx__posting");
    assert.equal(r0.querySelector('[name="account"]').value, "expenses:coffee");
    assert.equal(r0.querySelector('[name="amount"]').value, "4.50");

    // Explicit Cancel clears the draft so the next open starts clean.
    d.root.querySelector('[data-act="cancel"]').click();
    assert.equal(localStorage.getItem(store), null);
    d.cleanup();

    d = openDialog({ draftKey, defaultCommodity: "$" });
    await flush();
    assert.equal(d.root.querySelector('[name="description"]').value, "");
    d.cleanup();
  });

  test("edit dialog never persists drafts on accidental dismiss", async () => {
    const draftKey = "edit:test.journal:0";
    const store = "wedger_txn_draft:" + draftKey;
    localStorage.removeItem(store);
    const txn = {
      id: 0,
      date: "2026-05-01",
      description: "Rent",
      postings: [
        { account: "expenses:rent", amount: "₹25,000.00" },
        { account: "assets:bank", amount: "" },
      ],
      rawText: "2026-05-01 Rent\n    expenses:rent                   ₹25,000.00\n    assets:bank",
    };

    let d = openDialog({ draftKey, txn, defaultCommodity: "₹" });
    await flush();
    d.root.querySelector('[name="description"]').value = "May Rent";
    fire(d.root.querySelector('[name="description"]'), "input");
    d.cleanup();
    assert.equal(localStorage.getItem(store), null, "edit dialog must not store any draft");

    d = openDialog({ draftKey, txn, defaultCommodity: "₹" });
    await flush();
    assert.equal(d.root.querySelector('[name="description"]').value, "Rent");
    d.cleanup();
  });

  test("auto-balance placeholder, hint, and imbalance warning follow numberGrouping settings", async () => {
    const check = async (numberGrouping, defaultCommodity, expectedPlaceholder, expectedHint) => {
      const d = openDialog({ defaultCommodity, numberGrouping });
      await flush();
      const rows = [...d.root.querySelectorAll(".atx__posting")];
      rows[0].querySelector('[name="account"]').value = "expenses:rent";
      rows[0].querySelector('[name="amount"]').value = "100000";
      rows[1].querySelector('[name="account"]').value = "assets:bank";
      fire(rows[0].querySelector('[name="amount"]'), "input");
      const ph = rows[1].querySelector('[name="amount"]').placeholder;
      const hint = d.root.querySelector('[data-slot="hint"]').textContent;
      assert.equal(ph, expectedPlaceholder, `placeholder for grouping=${numberGrouping}, commodity=${defaultCommodity}`);
      assert.equal(rows[1].querySelector('[name="amount"]').classList.contains("is-autobalance"), true);
      assert.ok(hint.includes(expectedHint), `hint "${hint}" should include "${expectedHint}"`);
      d.cleanup();
    };

    await check("auto", "₹", "-1,00,000.00", "-₹1,00,000.00");
    await check("auto", "$", "-100,000.00", "-$100,000.00");
    await check("indian", "$", "-1,00,000.00", "-$1,00,000.00");
    await check("international", "₹", "-100,000.00", "-₹100,000.00");
    await check("none", "₹", "-100000.00", "-₹100000.00");
  });

  test("inline math handles Indian comma-grouped numbers and validation marks invalid fields", async () => {
    const d = openDialog({ defaultCommodity: "₹", numberGrouping: "indian" });
    await flush();
    const rows = [...d.root.querySelectorAll(".atx__posting")];
    const amt0 = rows[0].querySelector('[name="amount"]');
    amt0.focus();
    amt0.value = "1,00,000 + 25,000";
    fire(amt0, "input");
    assert.equal(d.root.querySelector('[data-slot="hint"]').textContent, "= 125000");
    fire(amt0, "focusout");
    assert.equal(amt0.value, "125000");

    // Submit with missing description marks description invalid and clears it on input.
    d.root.querySelector("#atx-desc").value = "";
    fire(d.root.querySelector("form"), "submit");
    await flush();
    assert.equal(d.root.querySelector("#atx-desc").getAttribute("aria-invalid"), "true");
    d.root.querySelector("#atx-desc").value = "Deposit";
    fire(d.root.querySelector("#atx-desc"), "input");
    assert.equal(d.root.querySelector("#atx-desc").getAttribute("aria-invalid"), null);
    d.cleanup();
  });
}
