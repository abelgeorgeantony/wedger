/* Browser E2E tests for nested folders, sidebar tree, disambiguated tabs,
 * missing-include quick-fix, direct multi-file editing, and clickable Raw include links. */
import test, { describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { serve, launch } from "./helpers.mjs";

let server, url, browser;
before(async () => { ({ server, url } = await serve()); browser = await launch(); });
after(async () => { await browser?.close(); server?.close(); });

async function openSeeded(files) {
  const context = await browser.newContext({ viewport: { width: 1280, height: 840 }, reducedMotion: "reduce" });
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.route(/cdn\.jsdelivr\.net/, (r) => r.abort());
  await page.addInitScript((entries) => {
    if (localStorage.getItem("__seeded")) return;
    for (const [n, c] of Object.entries(entries)) {
      localStorage.setItem(`hledger_vfs_v2_guest:${n}`, JSON.stringify({ content: c, modifiedTime: new Date().toISOString() }));
    }
    localStorage.setItem("__seeded", "1");
  }, files);
  await page.goto(`${url}/index.html`);
  await page.waitForSelector("#files-list", { state: "attached" });
  return { context, page, errors };
}

describe("Nested folders & include workflows (Browser E2E)", () => {
  test("VS Code sidebar UX: inline folder creation, no folder input in Create file, Move to dialog, inline rename, drag-and-drop, and disambiguated tabs", async () => {
    const { context, page, errors } = await openSeeded({
      "main.journal": "2025-01-01 Start\n  assets:bank  $100\n  equity:open\n",
      "2024/jan.journal": "2024-01-05 Old coffee\n  expenses:food  $4\n  assets:cash\n",
      "2025/jan.journal": "2025-01-05 New coffee\n  expenses:food  $5\n  assets:cash\n",
    });
    try {
      // 1. Both folders render and can collapse/expand + Collapse all button works
      const folder2025 = page.locator('#files-list button.sidebar__folder-row[data-folder="2025"]');
      await folder2025.waitFor({ state: "visible" });
      assert.equal(await folder2025.getAttribute("aria-expanded"), "true");
      await page.locator("#collapse-folders-btn").click();
      assert.equal(await folder2025.getAttribute("aria-expanded"), "false");
      await folder2025.click();
      assert.equal(await folder2025.getAttribute("aria-expanded"), "true");

      // 2. Open both 2024/jan.journal and 2025/jan.journal -> tabs disambiguate cleanly
      await page.locator('#files-list button.sidebar__folder-row[data-folder="2024"]').click();
      await page.locator('#files-list button.sidebar__row[data-uri="file:2024/jan.journal"]').click();
      await page.locator('#files-list button.sidebar__row[data-uri="file:2025/jan.journal"]').click();
      const tabTitles = await page.locator("#file-tabs .tab__title").allTextContents();
      assert.ok(tabTitles.includes("2024/jan.journal"), `expected 2024/jan.journal in ${JSON.stringify(tabTitles)}`);
      assert.ok(tabTitles.includes("2025/jan.journal"), `expected 2025/jan.journal in ${JSON.stringify(tabTitles)}`);

      // 3. Create a new empty folder inline right in the sidebar via #new-folder-btn (at workspace root)
      await page.locator('#files-list button.sidebar__row[data-uri="file:main.journal"]').click();
      await page.locator("#new-folder-btn").click();
      const inlineInput = page.locator("#files-list .sidebar__inline-input");
      await inlineInput.waitFor({ state: "visible" });
      await inlineInput.fill("2026");
      await inlineInput.press("Enter");
      const folder2026 = page.locator('#files-list button.sidebar__folder-row[data-folder="2026"]');
      await folder2026.waitFor({ state: "visible" });

      // 3b. Selecting the empty folder 2026 and pressing Ctrl+Alt+N pre-selects 2026; Cancel leaves storage untouched
      await page.keyboard.press("Control+Alt+N");
      await page.waitForSelector("dialog.dialog[open] #nf-name");
      assert.equal(await page.locator("#nf-folder").inputValue(), "2026");
      await page.locator('dialog.dialog[open] [data-act="cancel"]').click();
      await page.waitForSelector("dialog.dialog[open]", { state: "detached" });

      // 4. Create file inside 2026 via folder quick action: preview sits right next to title,
      //    prefix + placeholder matches preview, inline New folder works, and invalid chars are rejected
      await page.locator('.sidebar__folder[data-folder="2026"] > .sidebar__folder-head').hover();
      await page.locator('.sidebar__folder[data-folder="2026"] button[aria-label="New file in 2026"]').click();
      await page.waitForSelector("dialog.dialog[open] #nf-name");
      assert.equal(await page.locator("#nf-folder").inputValue(), "2026");
      const headGap = await page.evaluate(() => {
        const t = document.querySelector("dialog.dialog[open] .nf__head .dialog__title").getBoundingClientRect();
        const p = document.querySelector("dialog.dialog[open] .nf__head [data-slot='preview']").getBoundingClientRect();
        return Math.round(p.left - t.right);
      });
      assert.ok(headGap >= 0 && headGap <= 24, `expected preview right next to New file title, got gap=${headGap}px`);
      assert.equal(await page.locator('dialog.dialog[open] [data-slot="name-prefix"]').textContent(), "2026/");
      assert.equal(await page.locator("#nf-name").getAttribute("placeholder"), "untitled.journal");
      assert.equal(await page.locator('dialog.dialog[open] [data-slot="preview-path"]').textContent(), "2026/untitled.journal");

      // Inline New folder inside the modal: Escape closes only the inline panel, Add creates & selects folder
      await page.locator('dialog.dialog[open] [data-act="toggle-new-folder"]').click();
      await page.locator("#nf-new-folder-name").waitFor({ state: "visible" });
      await page.locator("#nf-new-folder-name").fill("drafts");
      await page.locator("#nf-new-folder-name").press("Escape");
      await page.locator("#nf-new-folder-name").waitFor({ state: "hidden" });
      assert.equal(await page.locator("dialog.dialog[open]").count(), 1, "Escape inside inline folder bar must keep New file dialog open");

      await page.locator('dialog.dialog[open] [data-act="toggle-new-folder"]').click();
      await page.locator("#nf-new-folder-name").fill("q0");
      await page.locator("#nf-new-folder-name").press("Enter");
      await page.locator("#nf-new-folder-name").waitFor({ state: "hidden" });
      assert.equal(await page.locator("#nf-folder").inputValue(), "2026/q0");
      assert.equal(await page.locator('dialog.dialog[open] [data-slot="name-prefix"]').textContent(), "2026/q0/");
      assert.equal(await page.locator('dialog.dialog[open] [data-slot="preview-path"]').textContent(), "2026/q0/untitled.journal");
      await page.locator("#nf-folder").selectOption("2026");

      await page.locator("#nf-name").fill("bad*glob");
      await page.locator('dialog.dialog[open] [data-slot="submit"]').click();
      assert.match(await page.locator('dialog.dialog[open] [data-slot="error"]').textContent(), /brackets|cannot contain/i);
      await page.locator("#nf-name").fill("feb");
      await page.locator('dialog.dialog[open] [data-slot="submit"]').click();
      await page.waitForSelector("dialog.dialog[open]", { state: "detached" });
      await page.waitForSelector('#files-list button.sidebar__row[data-uri="file:2026/feb.journal"]');

      // 4b. Nested shorthand via Ctrl+N: active tab is 2026/feb.journal, so Folder pre-selects 2026; typing q1/mar creates 2026/q1/mar.journal
      await page.keyboard.press("Control+Alt+N");
      await page.waitForSelector("dialog.dialog[open] #nf-name");
      assert.equal(await page.locator("#nf-folder").inputValue(), "2026");
      await page.locator("#nf-name").fill("q1/mar");
      assert.equal(await page.locator('dialog.dialog[open] [data-slot="preview-path"]').textContent(), "2026/q1/mar.journal");
      assert.match(await page.locator('dialog.dialog[open] [data-slot="preview-note"]').textContent(), /Creates folder 2026\/q1\//);
      await page.locator("#nf-name").press("Enter");
      await page.waitForSelector("dialog.dialog[open]", { state: "detached" });
      await page.waitForSelector('#files-list button.sidebar__row[data-uri="file:2026/q1/mar.journal"]');

      // 4c. Welcome page "New file" button and sidebar header "+" button both open the New file modal
      await page.locator("#file-tab-options-btn").click();
      await page.getByRole("menuitem", { name: "Open Welcome" }).click();
      await page.waitForSelector('.sf-welcome [data-action="new-file"]');
      await page.locator('.sf-welcome [data-action="new-file"]').click();
      await page.waitForSelector("dialog.dialog[open] #nf-name");
      await page.locator("#nf-folder").selectOption("");
      await page.locator("#nf-name").fill("notes/budget");
      await page.locator("#nf-name").press("Enter");
      await page.waitForSelector("dialog.dialog[open]", { state: "detached" });
      await page.waitForSelector('#files-list button.sidebar__row[data-uri="file:notes/budget.journal"]');

      // Sidebar header "+" opens modal pre-selected to active file's parent folder (notes)
      await page.locator("#new-file-btn").click();
      await page.waitForSelector("dialog.dialog[open] #nf-name");
      assert.equal(await page.locator("#nf-folder").inputValue(), "notes");
      await page.locator('dialog.dialog[open] [data-ext=".timeclock"]').click();
      await page.locator("#nf-name").fill("work");
      await page.locator("#nf-name").press("Enter");
      await page.waitForSelector("dialog.dialog[open]", { state: "detached" });
      await page.waitForSelector('#files-list button.sidebar__row[data-uri="file:notes/work.timeclock"]');

      // 5. Move main.journal into 2026 via the file's ⋮ -> Move to… folder picker
      const mainMenuBtn = page.locator('#files-list .sidebar__file[data-name="main.journal"] .sidebar__file-menu');
      await mainMenuBtn.click({ force: true });
      await page.getByRole("menuitem", { name: "Move to…" }).click();
      await page.waitForSelector(".folder-picker__list");
      await page.locator('.folder-picker__item', { hasText: "2026" }).click();
      await page.getByRole("button", { name: "Move here" }).click();
      await page.waitForSelector('#files-list button.sidebar__row[data-uri="file:2026/main.journal"]');

      // 6. Inline rename 2026/feb.journal -> 2026/march.journal via ⋮ -> Rename
      const febMenuBtn = page.locator('#files-list .sidebar__file[data-name="2026/feb.journal"] .sidebar__file-menu');
      await febMenuBtn.click({ force: true });
      await page.getByRole("menuitem", { name: "Rename" }).click();
      const renameInput = page.locator("#files-list .sidebar__inline-input");
      await renameInput.waitFor({ state: "visible" });
      await renameInput.fill("march");
      await renameInput.press("Enter");
      await page.waitForSelector('#files-list button.sidebar__row[data-uri="file:2026/march.journal"]');

      // 7. Drag 2026/main.journal onto folder 2025 -> moves to 2025/main.journal
      await page.locator('#files-list .sidebar__file[data-name="2026/main.journal"]').dragTo(
        page.locator('#files-list .sidebar__folder[data-folder="2025"] > .sidebar__folder-head'),
      );
      await page.waitForSelector('#files-list button.sidebar__row[data-uri="file:2025/main.journal"]');

      assert.deepEqual(errors, [], `unexpected page errors: ${errors.join("; ")}`);
    } finally {
      await context.close();
    }
  });

  test("missing-include quick-fix, direct included edit, From jump-to-source, and clickable Raw include link", async () => {
    const { context, page, errors } = await openSeeded({
      "main.journal": "include 2025/jan.journal\n",
    });
    try {
      // Install a lightweight multi-file mock on engine so the browser test works offline
      await page.evaluate(async () => {
        const { engine } = await import("/assets/js/shell/engine.js");
        const { host } = await import("/assets/js/shell/host.js");
        engine.whenReady = async () => {};
        engine.supports = (f) => f === "multi-file-mutations" || f === "mutation-source-guard";
        engine.accounts = async () => ["expenses:food", "assets:cash"];
        engine.transactions = async (_name, text) => {
          const m = /^include\s+(\S+)/m.exec(text);
          if (m) {
            const inc = host.files.get(m[1]);
            if (!inc) return { ok: false, error: `${m[1]}: openFile: does not exist` };
            const rows = inc.content.trim()
              ? [{
                  id: 0,
                  date: "2025-01-10",
                  description: inc.content.split("\n")[0].replace(/^\S+\s+/, ""),
                  postings: [{ account: "expenses:food", amount: "$5" }, { account: "assets:cash", amount: "-$5" }],
                  rawText: inc.content.trim(),
                  source: m[1],
                  sourceSpan: { startLine: 1, endLine: 3 },
                  editable: false,
                }]
              : [];
            return { ok: true, data: rows };
          }
          const rows = text.trim()
            ? [{
                id: 0,
                date: "2025-01-10",
                description: text.split("\n")[0].replace(/^\S+\s+/, ""),
                postings: [{ account: "expenses:food", amount: "$5" }, { account: "assets:cash", amount: "-$5" }],
                rawText: text.trim(),
                source: "input",
                sourceSpan: { startLine: 1, endLine: 3 },
                editable: true,
              }]
            : [];
          return { ok: true, data: rows };
        };
        engine.updateTransactionInFile = async (_text, _id, txnText) => ({
          ok: true,
          file: "2025/jan.journal",
          text: `${txnText.trim()}\n`,
        });
      });

      await page.locator('#files-list button.sidebar__row[data-uri="file:main.journal"]').click();
      // 1. Missing-include quick-fix button renders and creates 2025/jan.journal
      const createBtn = page.getByRole("button", { name: "Create 2025/jan.journal" });
      await createBtn.waitFor({ state: "visible" });
      await createBtn.click();
      await page.waitForSelector('#files-list button.sidebar__row[data-uri="file:2025/jan.journal"]');

      // 2. Write a transaction to 2025/jan.journal -> main.journal refreshes and displays it with From 2025/jan.journal
      await page.evaluate(async () => {
        const { host } = await import("/assets/js/shell/host.js");
        host.files.write("2025/jan.journal", "2025-01-10 Morning coffee\n    expenses:food  $5\n    assets:cash\n");
      });
      const txnRow = page.locator('.txn[data-id="0"]');
      await txnRow.waitFor({ state: "visible" });
      assert.ok((await txnRow.textContent()).includes("Morning coffee"));
      const srcLink = txnRow.locator("button.txn__source-link");
      await srcLink.waitFor({ state: "visible" });

      // 3. Edit the included transaction directly from main.journal
      await txnRow.locator(".row-ctl__btn--edit").click();
      await page.waitForSelector("dialog.dialog[open]");
      const subText = await page.locator('dialog.dialog[open] [data-slot="subtitle"]').textContent();
      assert.match(subText, /Editing in 2025\/jan\.journal/);
      await page.locator('dialog.dialog[open] input[name="description"]').fill("Afternoon espresso");
      await page.locator('dialog.dialog[open] [data-slot="submit"]').click();
      await page.waitForSelector("dialog.dialog[open]", { state: "detached" });

      const updatedContent = await page.evaluate(async () => {
        const { host } = await import("/assets/js/shell/host.js");
        return host.files.get("2025/jan.journal")?.content;
      });
      assert.match(updatedContent, /Afternoon espresso/);

      // 4. Switch main.journal to Raw view and click the inline Open button on `include 2025/jan.journal`
      await page.locator('[data-menu="view"] > .menubar__btn').click();
      await page.locator('[data-menu="view"] input[name="view"][value="raw"]').check({ force: true });
      const openIncludeBtn = page.locator(".cm-wt-include-btn", { hasText: "Open" });
      await openIncludeBtn.waitFor({ state: "visible" });
      await openIncludeBtn.click();
      await page.waitForFunction(() => document.title.includes("2025/jan.journal"));

      assert.deepEqual(errors, [], `unexpected page errors: ${errors.join("; ")}`);
    } finally {
      await context.close();
    }
  });
});
