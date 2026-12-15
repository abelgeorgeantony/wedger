/* special/cloud-sync.js — GitHub sync status, staged commits, conflicts, and repository settings. */
import { h, relativeTime } from "../js/shell/core.js";
import { fileLinkEl } from "../js/shell/file-icons.js";
import { computeLineDiff } from "../js/shell/github-sync-engine.js";

const STATUS_LABEL = {
  synced: "Synced",
  pending: "Uncommitted",
  conflict: "Conflict",
  error: "Failed",
  local: "On this device",
};

const STAGED_TAG = {
  add: { sym: "+", cls: "gs-staged__tag--add", label: "Add" },
  edit: { sym: "~", cls: "gs-staged__tag--edit", label: "Modified" },
  rename: { sym: "→", cls: "gs-staged__tag--rename", label: "Renamed" },
  delete: { sym: "−", cls: "gs-staged__tag--delete", label: "Deleted" },
};

const EXPIRY_WARN_DAYS = 7;

function formatCountdown(targetTs, now = Date.now()) {
  if (!targetTs) return "";
  const secs = Math.max(0, Math.round((targetTs - now) / 1000));
  if (secs < 45) return "under a minute";
  const mins = Math.round(secs / 60);
  return mins === 1 ? "about 1 min" : `about ${mins} min`;
}

function formatCommitResultToast(res) {
  if (!res?.ok) return null;
  if (res.created === false) return { text: "Already up to date with GitHub.", tone: "info" };
  const sha = res.commitSha ? ` ${res.commitSha.slice(0, 7)}` : "";
  return { text: `Committed${sha} and pushed to GitHub.`, tone: "ok" };
}

const conflictDescCache = new WeakMap();

function describeConflict(c) {
  if (conflictDescCache.has(c)) return conflictDescCache.get(c);
  let desc;
  if (c.kind === "delete-modify") {
    const rLines = c.remoteContent ? String(c.remoteContent).split(/\r?\n/).length : 0;
    desc = `Deleted on this device, but edited on GitHub (${rLines} ${rLines === 1 ? "line" : "lines"}).`;
  } else {
    const diff = computeLineDiff(c.localContent ?? "", c.remoteContent ?? "");
    desc = c.kind === "rename-modify"
      ? `Renamed from ${c.remoteName} → ${c.name}, while ${c.remoteName} was also edited on GitHub (+${diff.added} / −${diff.removed} lines).`
      : `Local: ${diff.localLines} ${diff.localLines === 1 ? "line" : "lines"} · GitHub: ${diff.remoteLines} ${diff.remoteLines === 1 ? "line" : "lines"} (+${diff.added} / −${diff.removed})`;
  }
  conflictDescCache.set(c, desc);
  return desc;
}

export function mount({ root, host }) {
  let lastStagedKey = "";
  const slot = (n) => root.querySelector(`[data-slot="${n}"]`);
  const intervalSelect = root.querySelector('[data-act="gh-interval"]');
  const warnCloseSwitch = root.querySelector('[data-act="gh-warn-close"]');
  const commitForm = slot("gh-commit-form");
  const commitInput = slot("gh-commit-msg");

  function openConflictDiffModal(c) {
    const diff = computeLineDiff(c.localContent ?? "", c.remoteContent ?? "");
    const rows = [];
    if (c.kind === "delete-modify") {
      const remoteLines = c.remoteContent ? String(c.remoteContent).replace(/\r\n/g, "\n").split("\n") : [];
      remoteLines.slice(0, 400).forEach((line, i) => {
        rows.push(h("tr", { class: "gs-diff-row--del" },
          h("td", { class: "gs-diff-ln" }, String(i + 1)),
          h("td", { class: "gs-diff-ln" }, ""),
          h("td", { class: "gs-diff-sig" }, "−"),
          h("td", {}, line)));
      });
    } else if (!diff.hunks.length) {
      rows.push(h("tr", { class: "gs-diff-sep" }, h("td", { colspan: "4" }, "No line differences found.")));
    } else {
      diff.hunks.forEach((hunk, idx) => {
        if (idx > 0) rows.push(h("tr", { class: "gs-diff-sep" }, h("td", { colspan: "4" }, "···")));
        for (const r of hunk.rows) {
          const cls = r.type === "add" ? "gs-diff-row--add" : r.type === "del" ? "gs-diff-row--del" : "";
          const sig = r.type === "add" ? "+" : r.type === "del" ? "−" : " ";
          rows.push(h("tr", { class: cls },
            h("td", { class: "gs-diff-ln" }, r.remoteLine != null ? String(r.remoteLine) : ""),
            h("td", { class: "gs-diff-ln" }, r.localLine != null ? String(r.localLine) : ""),
            h("td", { class: "gs-diff-sig" }, sig),
            h("td", {}, r.text)));
        }
      });
    }

    let d;
    const choose = async (choice) => {
      d.close(choice);
      await host.sync.resolveConflict(c.name, choice);
    };

    const subtitle = c.kind === "delete-modify"
      ? `Showing GitHub's version of ${c.name} (deleted locally).`
      : `Lines marked − are on GitHub; lines marked + are on this device (+${diff.added} / −${diff.removed}).${diff.truncated ? " Showing first 250 divergent lines." : ""}`;

    const body = h("div", { class: "dialog__body" },
      h("h2", { class: "dialog__title" }, `Compare ${c.name}`),
      h("p", { class: "dialog__message" }, subtitle),
      h("div", { class: "gs-diff-box", style: "margin-top:.75rem;" },
        h("table", { class: "gs-diff-table" }, h("tbody", {}, ...rows))));

    const actionBtns = c.kind === "delete-modify"
      ? [
          h("button", { class: "btn", type: "button", onclick: () => d.close(null) }, "Close"),
          h("button", { class: "btn btn--danger-solid", type: "button", onclick: () => choose("local") }, "Delete anyway"),
          h("button", { class: "btn btn--primary", type: "button", onclick: () => choose("remote") }, "Restore GitHub version"),
        ]
      : [
          h("button", { class: "btn", type: "button", onclick: () => d.close(null) }, "Close"),
          h("button", { class: "btn", type: "button", onclick: () => choose("local") }, c.kind === "rename-modify" ? "Keep renamed" : "Keep local"),
          h("button", { class: "btn", type: "button", onclick: () => choose("remote") }, "Use GitHub"),
          h("button", { class: "btn btn--primary", type: "button", onclick: () => choose("both") }, "Keep both"),
        ];

    const actions = h("div", { class: "dialog__actions" }, ...actionBtns);
    d = host.dialogs.showDialog(h("div", {}, body, actions), { label: `Compare ${c.name}`, wide: true });
  }

  function paintAccount() {
    const user = host.auth.user;
    if (!user) return;
    const name = user.name || user.login || user.email;

    slot("avatar").replaceChildren(user.picture
      ? h("img", { src: user.picture, alt: "", referrerpolicy: "no-referrer" })
      : document.createTextNode(name.charAt(0).toUpperCase()));
    slot("name").textContent = name;
    slot("email").textContent = `@${user.login}`;

    const repoBar = slot("gh-repo-bar");
    const repo = host.auth.repo;
    repoBar.hidden = !repo;
    if (repo) {
      const link = slot("gh-repo-link");
      link.href = repo.htmlUrl;
      link.textContent = `${repo.fullName}${repo.private ? "" : " (public)"}`;
      slot("gh-branch-pill").textContent = repo.branch;
      const folderPill = slot("gh-folder-pill");
      folderPill.hidden = !repo.folder;
      if (repo.folder) folderPill.textContent = `/${repo.folder}`;

      const commitLink = slot("gh-commit-link");
      const sha = host.sync.headSha;
      commitLink.hidden = !sha;
      if (sha) {
        commitLink.href = `${repo.htmlUrl}/commit/${sha}`;
        commitLink.textContent = "Latest commit ↗";
        commitLink.title = `Commit ${sha.slice(0, 7)}`;
      }
    }

    // Expired token & expiring-soon banners
    const expiredCard = slot("expired-card");
    const expiringCard = slot("expiring-card");
    const isExpired = !!host.auth.expired;
    expiredCard.hidden = !isExpired;
    if (!isExpired && host.auth.tokenExpiresAt) {
      const msLeft = Date.parse(host.auth.tokenExpiresAt) - Date.now();
      const daysLeft = Math.ceil(msLeft / 86_400_000);
      if (daysLeft <= EXPIRY_WARN_DAYS) {
        expiringCard.hidden = false;
        slot("expiring-main").textContent = msLeft <= 0
          ? "Your GitHub token has expired"
          : daysLeft <= 1 && msLeft < 86_400_000
            ? "Your GitHub token expires today"
            : `Your GitHub token expires in ${daysLeft} ${daysLeft === 1 ? "day" : "days"}`;
      } else {
        expiringCard.hidden = true;
      }
    } else {
      expiringCard.hidden = true;
    }

    // Privacy note with honest PAT revocation link
    const noteEl = slot("privacy-note");
    noteEl.replaceChildren(
      "Wedger talks directly from your browser to GitHub using your personal access token. Signing out removes the token and local file copies from this device (your repository stays untouched; ",
      h("a", { href: "https://github.com/settings/personal-access-tokens", target: "_blank", rel: "noopener noreferrer" }, "revoke the token in GitHub Settings ↗"),
      " if you no longer need it)."
    );
  }

  function paintRestored() {
    const card = slot("restored-card");
    const n = host.auth.user ? host.sync.restoredPendingCount : 0;
    card.hidden = n <= 0 || host.sync.pending <= 0;
    if (!card.hidden) {
      slot("restored-main").textContent = `${n} uncommitted ${n === 1 ? "file" : "files"} from your last session`;
      const btn = slot("restored-commit-btn");
      if (btn) {
        btn.disabled = host.sync.syncing || !!host.auth.expired;
        btn.textContent = host.sync.syncing ? "Committing…" : "Commit & push now";
      }
    }
    const subCard = slot("subfolders-card");
    if (subCard) subCard.hidden = !(host.auth.user && host.sync.hasSubfolders);
  }

  function paintConflicts() {
    const card = slot("conflicts-card");
    const conflicts = host.auth.user ? host.sync.conflicts : [];
    card.hidden = conflicts.length === 0;
    if (!conflicts.length) return;
    slot("conflicts-list").replaceChildren(...conflicts.map((c) => {
      const actions = c.kind === "delete-modify"
        ? [
            h("button", { class: "btn btn--small", type: "button", onclick: () => openConflictDiffModal(c) }, "Compare"),
            h("button", { class: "btn btn--small", type: "button", onclick: () => host.sync.resolveConflict(c.name, "local") }, "Delete anyway"),
            h("button", { class: "btn btn--small btn--primary", type: "button", onclick: () => host.sync.resolveConflict(c.name, "remote") }, "Restore GitHub version"),
          ]
        : [
            h("button", { class: "btn btn--small", type: "button", onclick: () => openConflictDiffModal(c) }, "Compare"),
            h("button", { class: "btn btn--small", type: "button", onclick: () => host.sync.resolveConflict(c.name, "local") }, c.kind === "rename-modify" ? "Keep renamed" : "Keep local"),
            h("button", { class: "btn btn--small", type: "button", onclick: () => host.sync.resolveConflict(c.name, "remote") }, "Use GitHub"),
            h("button", { class: "btn btn--small btn--primary", type: "button", onclick: () => host.sync.resolveConflict(c.name, "both") }, "Keep both"),
          ];
      return h("div", { class: "gs-conflict" },
        h("div", {},
          h("div", { class: "gs-conflict__name" }, fileLinkEl(c.name, host, { showIcon: true })),
          h("div", { class: "gs-conflict__sub" }, describeConflict(c))),
        h("div", { class: "gs-conflict__actions" }, ...actions));
    }));
  }

  function describePendingSub(sched) {
    if (host.auth.expired) return "Reconnect your expired GitHub token above before committing.";
    if (!sched) return "Ready to push below.";
    if (sched.mode === "manual") return "Manual mode — push whenever you're ready below.";
    if (sched.waitingReason === "offline") return "You're offline. Changes are saved on this device and will sync when back online.";
    if (sched.waitingReason === "fatal-error") return `Auto-sync paused (${sched.fatalReason || "check settings"}). Fix the issue or push manually.`;
    if (sched.waitingReason === "unsaved-tabs") {
      const saveKey = host.shortcuts?.get?.("save");
      const label = saveKey ? host.shortcuts.label(saveKey).replace(/\s*\+\s*/g, "+") : "Ctrl+S";
      return `Auto-sync paused — save open tabs (${label}) first, or push staged files below.`;
    }
    if (sched.waitingReason === "modal-open") return "Waiting for the open dialog to close before auto-syncing.";
    if (sched.waitingReason === "backoff") {
      return `Previous push failed — retrying in ${formatCountdown(sched.backoffUntil)}, or push now below.`;
    }
    if (sched.waitingReason === "syntax-grace") {
      return `Paused briefly due to a syntax error in a staged file (re-checking in ${formatCountdown(sched.nextCheckpointAt)}), or push now below.`;
    }
    if (sched.waitingReason === "idle") {
      return "Waiting for a short pause in typing before auto-syncing, or push now below.";
    }
    if (sched.nextCheckpointAt) {
      return `Auto-sync in ${formatCountdown(sched.nextCheckpointAt)} (when not typing), or push now below.`;
    }
    return "Ready to push below.";
  }

  function paintSync() {
    if (!host.auth.user) return;
    const { sync } = host;
    const isExpired = !!host.auth.expired;
    const failed = host.files.list().filter((f) => sync.statusOf(f.name) === "error").length;
    const conflicts = sync.conflicts.length;
    const main = slot("sync-main"), sub = slot("sync-sub"), btn = root.querySelector('[data-act="sync-now"]');
    const sched = sync.schedulerState;

    if (isExpired) {
      main.textContent = "GitHub token expired";
      sub.textContent = sync.pending
        ? `${sync.pending} uncommitted ${sync.pending === 1 ? "file is" : "files are"} safe on this device. Reconnect above to push.`
        : "Reconnect your GitHub token above to continue syncing.";
    } else if (sync.syncing) {
      main.textContent = "Syncing with GitHub…";
      sub.textContent = "Talking to GitHub.";
    } else if (sync.checkingRemote) {
      main.textContent = "Checking GitHub…";
      sub.textContent = "Checking for newer commits on the remote branch.";
    } else if (conflicts) {
      main.textContent = `${conflicts} ${conflicts === 1 ? "file has" : "files have"} a sync conflict`;
      sub.textContent = "Compare and resolve the conflicts above before committing those files.";
    } else if (failed) {
      main.textContent = `${failed} ${failed === 1 ? "file" : "files"} couldn't sync`;
      sub.textContent = "Details are listed below. Commit & push to retry.";
    } else if (sync.pending) {
      main.textContent = `${sync.pending} uncommitted ${sync.pending === 1 ? "file" : "files"}`;
      sub.textContent = describePendingSub(sched);
    } else {
      main.textContent = "Everything is up to date";
      sub.textContent = sync.lastSync ? `Last checked ${relativeTime(sync.lastSync)}.` : "Not checked yet in this session.";
    }

    btn.disabled = isExpired || sync.syncing || !!sync.checkingRemote;
    slot("sync-btn-label").textContent = sync.syncing
      ? "Syncing…"
      : (sync.checkingRemote ? "Checking…" : "Check GitHub");

    // Staged files + Commit & push box
    const commitBox = slot("gh-commit-box");
    const staged = sync.stagedSummary();
    commitBox.hidden = staged.length === 0;
    if (!commitBox.hidden) {
      const stagedKey = staged.map((i) => `${i.kind}:${i.from ?? ""}:${i.name}`).join("|");
      if (stagedKey !== lastStagedKey) {
        lastStagedKey = stagedKey;
        slot("gh-staged-list").replaceChildren(...staged.map((item) => {
          const meta = STAGED_TAG[item.kind] ?? STAGED_TAG.edit;
          const text = item.kind === "rename" ? `${item.from} → ${item.name}` : item.name;
          const content = item.kind === "delete"
            ? [item.name]
            : item.kind === "rename"
              ? [`${item.from} → `, fileLinkEl(item.name, host)]
              : [fileLinkEl(item.name, host)];
          return h("li", { class: "gs-staged__chip", title: `${meta.label}: ${text}` },
            h("span", { class: `gs-staged__tag ${meta.cls}`, "aria-hidden": "true" }, meta.sym),
            ...content);
        }));
      }
      const commitBtn = slot("gh-commit-btn");
      commitBtn.disabled = isExpired || sync.syncing || staged.length === 0;
      const shortcut = host.shortcuts?.get("githubCommit");
      const kbdLabel = shortcut ? ` (${host.shortcuts.label(shortcut)})` : "";
      commitBtn.textContent = sync.syncing ? "Committing…" : `Commit & push (${staged.length})`;
      commitBtn.title = `Commit and push staged changes to GitHub${kbdLabel}`;
    }

    // Sync options (collapsible)
    const mode = host.settings.get("githubSyncMode");
    const interval = host.settings.get("githubCommitIntervalMin");
    const summaryEl = slot("gh-options-summary");
    if (summaryEl) {
      summaryEl.textContent = mode === "smart" ? `Automatic · every ${interval} min` : "Manual only";
    }
    slot("gh-mode-seg").querySelectorAll("[data-gh-mode]").forEach((b) => {
      b.setAttribute("aria-pressed", String(b.dataset.ghMode === mode));
    });
    slot("gh-mode-desc").textContent = mode === "smart"
      ? "Commits automatically after the interval when you aren't typing, or anytime manually."
      : "Never auto-commits on a timer. Changes stay staged locally until you commit or sign out.";
    slot("gh-interval-row").hidden = mode !== "smart";
    intervalSelect.value = String(interval);
    warnCloseSwitch.checked = !!host.settings.get("githubWarnOnClose");
  }

  function paintFiles() {
    const box = slot("files");
    if (!host.auth.user) return;
    const files = host.files.list();
    if (!files.length) { box.replaceChildren(h("p", { class: "gs-note", style: "margin:0" }, "No files yet.")); return; }
    box.replaceChildren(h("table", { class: "gs-files" },
      h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "File"), h("th", { scope: "col" }, "Edited"), h("th", { scope: "col" }, "Status"))),
      h("tbody", {}, ...files.map((f) => {
        const st = host.sync.statusOf(f.name);
        const err = host.sync.errorOf(f.name);
        const statusText = STATUS_LABEL[st] ?? st;
        const editedCell = !f.modified
          ? h("span", { class: "gs-files__muted", title: "Not edited locally since last pull" }, "Synced from GitHub")
          : relativeTime(f.modified);
        return h("tr", {},
          h("td", { class: "gs-files__name", title: f.remoteSha ? `Git blob ${f.remoteSha.slice(0, 7)}` : "" },
            fileLinkEl(f.name, host, { showIcon: true }),
            err && h("div", { class: "gs-files__err" }, err)),
          h("td", {}, editedCell),
          h("td", {}, h("span", { class: `pill${st === "synced" ? " pill--ok" : (st === "error" || st === "conflict") ? " pill--error" : ""}` }, statusText)));
      }))));
  }

  function paintGuest() {
    const card = slot("guest-card");
    const guest = host.auth.user ? host.auth.guestFiles() : [];
    card.hidden = guest.length === 0;
    if (!guest.length) return;
    slot("guest-main").textContent = `${guest.length} ${guest.length === 1 ? "file" : "files"} saved before you connected`;
    slot("guest-names").textContent = guest.map((f) => f.name).join(", ");
    slot("import-guest-btn").textContent = "Add to GitHub";
    slot("guest-note").textContent = "These are saved on this device only. They aren't in GitHub unless you add them.";
  }

  const paint = () => { paintAccount(); paintRestored(); paintConflicts(); paintSync(); paintFiles(); paintGuest(); };

  commitForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = commitInput.value.trim();
    const res = await host.sync.commitAndPush({ message: msg });
    const feedback = formatCommitResultToast(res);
    if (feedback) {
      commitInput.value = "";
      host.dialogs.toast(feedback.text, feedback.tone);
    }
  });

  slot("gh-mode-seg").addEventListener("click", (e) => {
    const btn = e.target.closest("[data-gh-mode]");
    if (btn) host.settings.set("githubSyncMode", btn.dataset.ghMode);
  });
  intervalSelect.addEventListener("change", () => host.settings.set("githubCommitIntervalMin", Number(intervalSelect.value)));
  warnCloseSwitch.addEventListener("change", () => host.settings.set("githubWarnOnClose", warnCloseSwitch.checked));

  root.addEventListener("click", async (e) => {
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act === "sync-now") {
      // Pull / check GitHub only — never discards typed commit message or pushes unexpectedly.
      await host.sync.checkRemoteUpdates({ force: true });
    }
    if (act === "restored-commit") {
      const res = await host.sync.commitAndPush({ message: commitInput.value.trim() });
      const feedback = formatCommitResultToast(res);
      if (feedback) {
        commitInput.value = "";
        host.dialogs.toast(feedback.text, feedback.tone);
      }
    }
    if (act === "restored-dismiss") {
      host.sync.dismissRestoredNotice();
    }
    if (act === "reconfigure-gh") {
      host.auth.signIn({ initialMode: "github-reconfigure" });
    }
    if (act === "reconnect-gh") {
      host.auth.signIn({ initialMode: "github-reconnect" });
    }
    if (act === "import-guest") {
      const names = host.auth.guestFiles().map((f) => f.name);
      const targetDesc = host.auth.repo ? host.auth.repo.fullName : "GitHub";
      const ok = await host.dialogs.confirm({
        title: "Add these files to GitHub?",
        message: `${names.length} ${names.length === 1 ? "file" : "files"} will be copied into your local ${targetDesc} workspace and staged for your next GitHub commit. If a file with the same name exists, the copy gets "-guest" added to its name.`,
        confirmLabel: "Add to GitHub",
      });
      if (!ok) return;
      const done = host.auth.importGuestFiles(names);
      paintGuest();
      if (done.length) host.dialogs.toast(`Added ${done.length} ${done.length === 1 ? "file" : "files"} to your workspace`, "ok");
    }
    if (act === "sign-out") {
      const signOutBtn = slot("sign-out-btn");
      signOutBtn.disabled = true;
      try { await host.auth.signOut(); }
      finally { signOutBtn.disabled = false; }
    }
  });

  paint();
  const ticker = setInterval(() => { paintSync(); paintFiles(); }, 15000);
  const offs = [
    host.auth.on("changed", paint),
    host.sync.on("changed", () => { paintAccount(); paintRestored(); paintConflicts(); paintSync(); paintFiles(); }),
    host.files.on("changed", paintFiles),
    host.settings.on("githubSyncMode", paintSync),
    host.settings.on("githubCommitIntervalMin", paintSync),
    host.settings.on("githubWarnOnClose", paintSync),
    host.shortcuts?.on?.("changed", paintSync),
  ].filter(Boolean);
  return { dispose() { clearInterval(ticker); offs.forEach((o) => o()); } };
}
