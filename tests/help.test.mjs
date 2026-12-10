import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { JSDOM } from "jsdom";

import {
  flattenToc,
  headingAnchor,
  parseFrontMatter,
  parseTopic,
  resolveShortcutText,
  topicAnchor,
  validateFigure,
} from "../assets/js/help/markdown.js";
import { HelpIndex, editDistance, matcher, queryTerms, snippet, stem } from "../assets/js/help/search.js";
import { COMMANDS } from "../assets/js/shell/keyboard-shortcuts.js";

const ROOT = process.cwd();

function listMarkdownFiles(dir, base = dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listMarkdownFiles(full, base));
    else if (ent.isFile() && ent.name.endsWith(".md")) {
      out.push(path.relative(base, full).replace(/\\/g, "/").replace(/\.md$/, ""));
    }
  }
  return out.sort();
}

test("markdown: front matter, inline, lists, tables, callouts, anchors, and XSS escaping", () => {
  const raw = [
    "---",
    "title: Sample Topic",
    "summary: Short summary.",
    "keywords: alpha, beta",
    "---",
    "Hello **bold**, *italic*, \\*escaped\\*, `code`, [Open [[ui:Settings]]](wedger:settings), [x](help:a/b#Sub Head), [[shortcut:save]], and <script>alert(1)</script>.",
    "",
    "Intro before table",
    "| Col A | Col B |",
    "|---|---|",
    "| 1 | 2 |",
    "",
    "## Sub Head",
    "#### Deep Note",
    "",
    "- bullet 1",
    "  - nested",
    "1. ordered 1",
    "2. ordered 2",
    "",
    "> [!TIP]",
    "> Helpful tip.",
  ].join("\n");

  const parsed = parseTopic(raw, "a/b");
  assert.equal(parsed.errors.length, 0);
  assert.equal(parsed.meta.title, "Sample Topic");
  assert.deepEqual(parsed.meta.keywords, ["alpha", "beta"]);
  assert.ok(parsed.html.includes("<strong>bold</strong>"));
  assert.ok(parsed.html.includes("<em>italic</em>"));
  assert.ok(parsed.html.includes("*escaped*"));
  assert.ok(parsed.html.includes('<span class="help-ui">Settings</span>'));
  assert.ok(parsed.html.includes(`href="#${headingAnchor("a/b", "sub-head")}"`));
  assert.ok(parsed.html.includes('data-help-topic="a/b"'));
  assert.ok(parsed.html.includes('data-help-slug="sub-head"'));
  assert.ok(!parsed.html.includes("<script>"));
  assert.ok(parsed.html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(parsed.html.includes("<table class=\"help-table\">"));
  assert.ok(parsed.html.includes('<h3 id="help-a-b--sub-head" class="help-h help-h--2">Sub Head</h3>'));
  assert.ok(parsed.html.includes('<h5 id="help-a-b--deep-note" class="help-h help-h--4">Deep Note</h5>'));
  assert.ok(parsed.anchors.includes(headingAnchor("a/b", "deep-note")));
  assert.ok(parsed.html.includes("<ul><li>bullet 1<ul><li>nested</li></ul></li></ul>"));
  assert.ok(parsed.html.includes("<ol><li>ordered 1</li><li>ordered 2</li></ol>"));
  assert.ok(parsed.html.includes("help-callout--tip"));

  // Summary is not duplicated into sections[0].text
  assert.ok(!parsed.sections[0].text.includes("Short summary."));

  // Shortcut resolution tidies empty parens and spaces when unassigned
  assert.equal(resolveShortcutText("Switch to Raw view ([[shortcut:toggleView]]) now.", () => "Ctrl + Alt + V"), "Switch to Raw view (Ctrl + Alt + V) now.");
  assert.equal(resolveShortcutText("Switch to Raw view ([[shortcut:toggleView]]) now.", () => ""), "Switch to Raw view now.");

  // Jekyll-safe metadata header (no leading ---)
  const jekyllSafe = "title: Jekyll Safe\nsummary: Copied verbatim.\nkeywords: one, two\n---\nBody text.\n";
  const parsedSafe = parseTopic(jekyllSafe, "j/safe");
  assert.equal(parsedSafe.meta.title, "Jekyll Safe");
  assert.equal(parsedSafe.meta.summary, "Copied verbatim.");
  assert.deepEqual(parsedSafe.meta.keywords, ["one", "two"]);
  assert.ok(parsedSafe.html.includes("<p>Body text.</p>"));

  // Body starting with "Note: ..." followed by an HR is not misparsed as front matter
  const bodyWithColon = parseFrontMatter("Note: keep backups.\n\n---\n\nSecond paragraph.\n");
  assert.equal(bodyWithColon.meta.title, "");
  assert.ok(bodyWithColon.body.startsWith("Note: keep backups."));

  // Unclosed code fence records a parse error
  const unclosed = parseTopic("title: Broken\n---\n```text\noops", "bad/fence");
  assert.ok(unclosed.errors.some((e) => /unclosed code fence/i.test(e)));
});

test("markdown: validateFigure catches bad specs and path traversal", () => {
  assert.equal(validateFigure({ source: "shell:#sidebar-left" }).length, 0);
  assert.equal(validateFigure({ source: "template:special/settings.html", fixture: "settings", maxHeight: 1400 }).length, 0);
  assert.ok(validateFigure({ source: "template:../secret.html" }).length > 0);
  assert.ok(validateFigure({ source: "app", editor: "template:../secret.html" }).length > 0);
  assert.ok(validateFigure({ source: "shell:#sidebar-left", editor: "template:special/welcome.html" }).length > 0);
  assert.ok(validateFigure({ source: "shell:   " }).length > 0);
  assert.ok(validateFigure({ source: "app", fill: null }).length > 0);
  assert.ok(validateFigure({ source: "unknown:x" }).length > 0);
  assert.ok(validateFigure({ source: "app", callouts: [{ target: "", text: "hi" }] }).length > 0);
});

test("search: exact, prefix, Damerau-Levenshtein transposition, stemmer symmetry, contractions, and snippet clamping", () => {
  assert.equal(editDistance("jounral", "journal", 1), 1);
  assert.equal(editDistance("improt", "import", 1), 1);
  assert.equal(stem("save"), stem("saving"));
  assert.equal(stem("move"), stem("moving"));
  assert.equal(stem("hide"), stem("hiding"));
  assert.equal(stem("use"), stem("using"));
  assert.deepEqual(queryTerms("journal won't balance").map((q) => q.word), ["journal", "balance"]);
  assert.deepEqual(queryTerms("can't save").map((q) => q.word), ["save"]);

  const docs = [
    {
      id: "t1",
      topicId: "files/importing",
      topicTitle: "Importing files",
      title: "Importing bank CSVs",
      breadcrumb: "Files",
      summary: "Bring CSV statements into Wedger.",
      keywords: ["csv", "bank", "rules"],
      text: "Drop a CSV file and generate rules for your journal.",
      level: 1,
      order: 0,
    },
    {
      id: "t2",
      topicId: "cloud/github",
      topicTitle: "Syncing with GitHub",
      title: "Syncing with GitHub",
      breadcrumb: "GitHub sync",
      summary: "Commit and push journals to GitHub.",
      keywords: ["git", "repository"],
      text: "Enter a commit message and push after saving your edits.",
      level: 1,
      order: 1,
    },
  ];
  const index = new HelpIndex(docs);

  assert.equal(index.search("csv").results[0].doc.id, "t1");
  assert.equal(index.search("import").results[0].doc.id, "t1");
  assert.equal(index.search("improt").results[0].doc.id, "t1");    // transposition
  assert.equal(index.search("jounral").results.length, 2);         // transposition
  assert.equal(index.search("reposit").results[0].doc.id, "t2");   // prefix
  assert.equal(index.search("githb").results[0].doc.id, "t2");     // fuzzy
  assert.equal(index.search("save").results[0].doc.id, "t2");      // save <-> saving stem match

  const res = index.search("commit");
  const segs = snippet(res.results[0].doc.text, matcher(res.results[0].matched));
  assert.ok(segs.some((s) => s.hit && s.text.toLowerCase() === "commit"));

  // Snippet clamps matched words that straddle the right boundary
  const clamped = snippet("alpha beta gamma delta epsilon supercalifragilistic", (w) => w === "alpha" || w === "supercalifragilistic", { radius: 22 });
  const joined = clamped.map((s) => s.text).join("");
  assert.ok(joined.length <= 45, `snippet overshot boundary: ${joined}`);
});

test("help content: help.json, all topics, links, shortcuts, orphans, and figure specs/selectors are valid", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "assets/help/help.json"), "utf8"));
  const { topics, errors: tocErrors } = flattenToc(manifest);
  assert.deepEqual(tocErrors, []);
  assert.ok(topics.length >= 15, "expected a rich set of help topics");

  // Detect orphan .md files under assets/help/
  const diskTopics = listMarkdownFiles(path.join(ROOT, "assets/help"));
  const listedIds = new Set(topics.map((t) => t.id));
  const orphans = diskTopics.filter((id) => !listedIds.has(id));
  assert.deepEqual(orphans, [], `orphan help .md files not listed in help.json: ${orphans.join(", ")}`);

  const specialManifest = JSON.parse(fs.readFileSync(path.join(ROOT, "assets/special/manifest.json"), "utf8"));
  const validWedgerUris = new Set(specialManifest.contributions.map((c) => c.selector?.uri).filter(Boolean));
  const validCmdIds = new Set(COMMANDS.map((c) => c.id));
  const indexHtml = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
  const indexDom = new JSDOM(indexHtml).window.document;

  const parsedById = new Map();
  for (const entry of topics) {
    const file = path.join(ROOT, "assets/help", `${entry.id}.md`);
    assert.ok(fs.existsSync(file), `missing topic file ${file}`);
    const raw = fs.readFileSync(file, "utf8");
    assert.ok(!/^---\r?\n/.test(raw), `${entry.id}.md must not start with --- (Jekyll converts front-mattered .md to .html)`);
    const parsed = parseTopic(raw, entry.id);
    assert.deepEqual(parsed.errors, [], `errors in ${entry.id}: ${parsed.errors.join("; ")}`);
    assert.ok(parsed.meta.title, `${entry.id} needs title`);
    assert.ok(parsed.meta.summary, `${entry.id} needs summary`);
    assert.ok(parsed.meta.keywords.length > 0, `${entry.id} needs keywords`);
    parsedById.set(entry.id, parsed);
  }

  for (const [id, parsed] of parsedById) {
    const dom = new JSDOM(parsed.html).window.document;

    // Check internal help: links (including h4 anchors)
    for (const a of dom.querySelectorAll("a[data-help-topic]")) {
      const targetTopic = a.dataset.helpTopic;
      const targetSlug = a.dataset.helpSlug;
      const target = parsedById.get(targetTopic);
      assert.ok(target, `${id}: broken help: link to "${targetTopic}"`);
      if (targetSlug) {
        const expectedAnchor = headingAnchor(targetTopic, targetSlug);
        assert.ok(
          target.anchors.includes(expectedAnchor),
          `${id}: broken heading anchor "#${targetSlug}" in "${targetTopic}"`,
        );
      }
    }

    // Check wedger: links
    for (const btn of dom.querySelectorAll("[data-open]")) {
      assert.ok(validWedgerUris.has(btn.dataset.open), `${id}: unknown app URI "${btn.dataset.open}"`);
    }

    // Check [[shortcut:...]] directives
    for (const kbd of dom.querySelectorAll("[data-help-shortcut]")) {
      assert.ok(validCmdIds.has(kbd.dataset.helpShortcut), `${id}: unknown shortcut "${kbd.dataset.helpShortcut}"`);
    }

    // Check figure templates, editor templates, show/hide/fill selectors, and callout selectors
    for (const fig of parsed.figures) {
      const docsToCheck = [];
      if (fig.source === "app") {
        docsToCheck.push(indexDom);
        if (fig.editor) {
          const edRel = fig.editor.slice("template:".length);
          const edPath = path.join(ROOT, "assets", edRel);
          assert.ok(fs.existsSync(edPath), `${id}: missing editor template "${edRel}"`);
          docsToCheck.push(new JSDOM(fs.readFileSync(edPath, "utf8")).window.document);
        }
      } else if (fig.source.startsWith("shell:")) {
        const sel = fig.source.slice("shell:".length).trim();
        const el = indexDom.querySelector(sel);
        assert.ok(el, `${id}: shell selector "${sel}" not found in index.html`);
        docsToCheck.push(new JSDOM(el.outerHTML).window.document);
      } else if (fig.source.startsWith("template:")) {
        const rel = fig.source.slice("template:".length);
        const tplPath = path.join(ROOT, "assets", rel);
        assert.ok(fs.existsSync(tplPath), `${id}: missing template "${rel}"`);
        docsToCheck.push(new JSDOM(fs.readFileSync(tplPath, "utf8")).window.document);
      }

      const matchesAny = (sel) => docsToCheck.some((d) => !!d.querySelector(sel));

      for (const sel of [...(fig.show ?? []), ...(fig.hide ?? []), ...Object.keys(fig.fill ?? {})]) {
        assert.ok(matchesAny(sel), `${id}: figure mutation selector "${sel}" not found in "${fig.source}"`);
      }

      for (const c of fig.callouts ?? []) {
        assert.ok(matchesAny(c.target), `${id}: callout target "${c.target}" not found in "${fig.source}"`);
        if (c.fallback) {
          assert.ok(matchesAny(c.fallback), `${id}: callout fallback "${c.fallback}" not found in "${fig.source}"`);
        }
      }
    }
  }
});
