/* dialogs/cloud-signin.js — 2-step GitHub repository connect dialog. */
import { h } from "../js/shell/core.js";
import { GitHubSync } from "../js/github-sync.js";

export async function mount({ root, params, close }) {
  const { host, initialMode } = params;
  const isReconfigure = initialMode === "github-reconfigure";
  const isReconnect = initialMode === "github-reconnect";

  const $s = (n) => root.querySelector(`[data-slot="${n}"]`);
  const steps = {
    loading: root.querySelector('[data-step="loading"]'),
    token: root.querySelector('[data-step="gh-token"]'),
    repo: root.querySelector('[data-step="gh-repo"]'),
  };

  let disposed = false;
  const abortCtrl = new AbortController();

  let ghToken = "";
  let ghUser = null;
  let ghIsFineGrained = false;
  let ghIsClassic = false;
  let ghScopes = [];
  let ghTokenExpiresAt = null;
  let repos = [];
  let selectedRepo = null;   // { owner, name, fullName, defaultBranch, private, canPush }
  let selectedRepoIsEmpty = false;
  let selectedRepoBlocked = false;
  let branchesReqId = 0;
  let lookupReqId = 0;

  const safeClose = (val) => {
    disposed = true;
    abortCtrl.abort();
    close(val);
  };

  function showStep(name) {
    if (disposed) return;
    for (const [k, el] of Object.entries(steps)) el.hidden = k !== name;
    clearErrors();
    if (name === "token") {
      const inp = steps.token.elements.token;
      if (isReconfigure) {
        inp.placeholder = "Paste a new token to replace the current one";
      } else if (isReconnect) {
        inp.placeholder = "Paste your new github_pat_… or ghp_… token";
      }
      setTimeout(() => { if (!disposed) inp?.focus(); }, 0);
    } else if (name === "repo") {
      setTimeout(() => { if (!disposed) $s("repo-filter")?.focus(); }, 0);
    }
  }

  function showErr(slotName, msg) {
    const el = $s(slotName);
    if (!el) return;
    el.textContent = msg || "";
    el.hidden = !msg;
  }

  function clearErrors() {
    showErr("gh-token-err", "");
    showErr("gh-repo-err", "");
  }

  function updateConnectBtnState() {
    const btn = $s("gh-connect-btn");
    if (!btn) return;
    btn.disabled = selectedRepoBlocked || (selectedRepo && !selectedRepo.canPush);
  }

  /* ---------- Step 1: Token verification ---------- */
  const tokenInput = steps.token.elements.token;
  const rememberInput = steps.token.elements.remember;
  if (rememberInput) rememberInput.checked = GitHubSync.remember !== false;

  const toggleVisBtn = root.querySelector('[data-act="toggle-token-vis"]');
  toggleVisBtn.addEventListener("click", () => {
    const showing = tokenInput.type === "text";
    tokenInput.type = showing ? "password" : "text";
    toggleVisBtn.textContent = showing ? "Show" : "Hide";
    toggleVisBtn.setAttribute("aria-pressed", String(!showing));
    toggleVisBtn.setAttribute("aria-label", showing ? "Show token" : "Hide token");
  });

  function formatTokenBadge() {
    if (ghIsFineGrained) return "Fine-grained PAT";
    if (ghIsClassic) {
      if (!ghScopes.includes("repo") && ghScopes.includes("public_repo")) return "Classic PAT (public repos only)";
      return "Classic PAT";
    }
    return "GitHub token";
  }

  async function verifyAndLoadRepos(rawToken, { preselectFullName = null, preselectBranch = null, preselectFolder = "", autoReconnectRepo = null } = {}) {
    clearErrors();
    const verifyBtn = $s("gh-verify-btn");
    verifyBtn.disabled = true;
    verifyBtn.textContent = "Verifying…";
    try {
      const res = await GitHubSync.verifyToken(rawToken, { signal: abortCtrl.signal });
      if (disposed) return;

      // Classic PAT created without `repo` or `public_repo` scope cannot sync private repos or push.
      if (res.isClassic && !res.scopes.includes("repo") && !res.scopes.includes("public_repo")) {
        showStep("token");
        showErr("gh-token-err", "This classic token is missing the \"repo\" scope and cannot sync private repositories or push changes. Generate a token with the \"repo\" scope, or use a Fine-Grained token.");
        return;
      }

      ghToken = res.token;
      ghUser = res.user;
      ghIsFineGrained = res.isFineGrained;
      ghIsClassic = res.isClassic;
      ghScopes = res.scopes;
      ghTokenExpiresAt = res.tokenExpiresAt;

      // In reconnect mode (expired token on an existing workspace), reconnect directly to the same repo in one step.
      if (autoReconnectRepo) {
        try {
          const connected = await host.auth.connectGitHub({
            token: ghToken,
            user: ghUser,
            owner: autoReconnectRepo.owner,
            repoName: autoReconnectRepo.name,
            branch: autoReconnectRepo.branch,
            folder: autoReconnectRepo.folder || "",
            remember: rememberInput ? rememberInput.checked : true,
            tokenExpiresAt: ghTokenExpiresAt,
            signal: abortCtrl.signal,
            isCancelled: () => disposed,
          });
          if (!disposed && connected) {
            safeClose({ provider: "github", reconnected: true });
            return;
          }
        } catch (err) {
          if (disposed) return;
          paintWho();
          showStep("repo");
          steps.repo.elements.folder.value = autoReconnectRepo.folder || "";
          updateAdvancedSummary();
          await loadRepoList({ preselectFullName: autoReconnectRepo.fullName, preselectBranch: autoReconnectRepo.branch });
          if (!disposed) showErr("gh-repo-err", err?.message || "Could not reconnect with that token.");
          return;
        }
      }

      paintWho();
      showStep("repo");
      steps.repo.elements.folder.value = preselectFolder || "";
      const adv = $s("repo-advanced");
      if (adv) adv.open = !!preselectFolder;
      updateAdvancedSummary();
      await loadRepoList({ preselectFullName, preselectBranch });
    } catch (err) {
      if (disposed || err?.code === "aborted") return;
      showStep("token");
      showErr("gh-token-err", err?.message || "Could not verify that GitHub token.");
    } finally {
      if (!disposed) {
        verifyBtn.disabled = false;
        verifyBtn.textContent = isReconnect ? "Reconnect" : "Continue";
      }
    }
  }

  steps.token.addEventListener("submit", (e) => {
    e.preventDefault();
    verifyAndLoadRepos(tokenInput.value, {
      preselectFullName: GitHubSync.repo?.fullName ?? null,
      preselectBranch: GitHubSync.repo?.branch ?? null,
      preselectFolder: GitHubSync.repo?.folder ?? "",
      autoReconnectRepo: isReconnect && GitHubSync.repo ? GitHubSync.repo : null,
    });
  });

  /* ---------- Step 2: Repository, branch & folder ---------- */
  function paintWho() {
    if (!ghUser) return;
    $s("gh-avatar").replaceChildren(
      ghUser.avatarUrl
        ? h("img", { src: ghUser.avatarUrl, alt: "", referrerpolicy: "no-referrer" })
        : document.createTextNode((ghUser.name || ghUser.login).charAt(0).toUpperCase())
    );
    $s("gh-name").textContent = ghUser.name || ghUser.login;
    const expPart = ghTokenExpiresAt
      ? ` · expires ${new Date(ghTokenExpiresAt).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}`
      : "";
    $s("gh-sub").textContent = `@${ghUser.login} · ${formatTokenBadge()}${expPart}`;
  }

  const filterInput = $s("repo-filter");
  const lookupBtn = $s("lookup-repo-btn");
  const repoListEl = $s("repo-list");
  const repoStatusEl = $s("repo-status");
  const repoTruncatedEl = $s("repo-truncated");
  const branchInput = steps.repo.elements.branch;
  const folderInput = steps.repo.elements.folder;
  const branchListEl = $s("branch-list");

  function updateAdvancedSummary() {
    const summaryEl = $s("repo-advanced-summary");
    if (!summaryEl) return;
    const br = branchInput.value.trim() || selectedRepo?.defaultBranch || "main";
    const folder = folderInput.value.trim().replace(/^\/+|\/+$/g, "");
    summaryEl.textContent = `${br} · ${folder ? `/${folder}` : "root"}`;
  }

  function updateEmptyRepoBranchHint() {
    updateAdvancedSummary();
    if (!selectedRepo || !selectedRepoIsEmpty) return;
    const def = selectedRepo.defaultBranch || "main";
    const typed = branchInput.value.trim();
    if (!typed || typed === def) {
      $s("branch-hint").textContent = `Empty repository — first commit will initialize “${def}”.`;
    } else {
      $s("branch-hint").textContent = `Empty repository — first commit will initialize “${def}” and create branch “${typed}”.`;
    }
  }
  branchInput.addEventListener("input", updateEmptyRepoBranchHint);
  folderInput.addEventListener("input", updateAdvancedSummary);

  function setRepoStatus(...nodes) {
    repoListEl.replaceChildren();
    repoListEl.hidden = true;
    repoTruncatedEl.hidden = true;
    repoStatusEl.replaceChildren(...nodes);
    repoStatusEl.hidden = false;
  }

  async function loadRepoList({ preselectFullName = null, preselectBranch = null } = {}) {
    setRepoStatus("Loading repositories…");
    showErr("gh-repo-err", "");
    try {
      repos = await GitHubSync.listRepos(ghToken, { signal: abortCtrl.signal });
      if (disposed) return;
      const match = preselectFullName
        ? repos.find((r) => r.fullName.toLowerCase() === preselectFullName.toLowerCase())
        : (repos.length === 1 ? repos[0] : null);
      if (match) {
        await selectRepo(match, { forceBranch: preselectBranch });
      } else if (preselectFullName) {
        const parsed = parseOwnerRepo(preselectFullName);
        if (parsed) {
          filterInput.value = preselectFullName;
          await lookUpManualRepo(parsed.owner, parsed.name, { forceBranch: preselectBranch });
        }
      }
      if (!disposed) paintRepoList();
    } catch (err) {
      if (disposed || err?.code === "aborted") return;
      repos = [];
      setRepoStatus("Couldn't list repositories. You can type owner/repo above and click Look up.");
      showErr("gh-repo-err", err?.message || "Couldn't load repositories.");
    }
  }

  function paintRepoList() {
    const q = filterInput.value.trim().toLowerCase();
    const filtered = q ? repos.filter((r) => r.fullName.toLowerCase().includes(q)) : repos;
    const manual = parseOwnerRepo(filterInput.value);
    const manualAlreadyInList = manual && filtered.some((r) => r.fullName.toLowerCase() === `${manual.owner}/${manual.name}`.toLowerCase());
    if (lookupBtn) lookupBtn.hidden = !manual || manualAlreadyInList;

    if (!filtered.length) {
      if (manual) {
        setRepoStatus(
          h("span", {}, `Repository “${manual.owner}/${manual.name}” isn't in the list above.`),
          h("button", { class: "btn btn--small", type: "button", onclick: () => lookUpManualRepo(manual.owner, manual.name) }, `Look up ${manual.owner}/${manual.name}`)
        );
      } else {
        const msg = repos.length
          ? "No matching repositories. Clear the filter or type owner/repo and click Look up."
          : "No repositories are visible to this token. Make sure you selected your repository under Repository access (and approved organization access if applicable), then click Refresh.";
        setRepoStatus(msg);
      }
      return;
    }

    const rows = filtered.map((r) =>
      h("button", {
        type: "button",
        class: "cs-repo",
        role: "option",
        "aria-selected": String(selectedRepo?.fullName.toLowerCase() === r.fullName.toLowerCase()),
        onclick: () => selectRepo(r),
      },
        h("span", { class: "cs-repo__name" }, r.fullName),
        r.private
          ? h("span", { class: "cs-repo__tag" }, "Private")
          : h("span", { class: "cs-repo__tag cs-repo__tag--public", title: "Public repository — anyone on the internet can read files committed here" }, "Public"),
        !r.canPush ? h("span", { class: "cs-repo__tag cs-repo__tag--warn" }, "Read-only") : null));

    repoStatusEl.hidden = true;
    repoListEl.hidden = false;
    repoListEl.replaceChildren(...rows);
    if (repos.truncated) {
      repoTruncatedEl.textContent = "Showing the 500 most recently updated repositories — type owner/repo and click Look up for others.";
      repoTruncatedEl.hidden = false;
    } else {
      repoTruncatedEl.hidden = true;
    }
  }

  async function lookUpManualRepo(owner, name, { forceBranch = null } = {}) {
    const reqId = ++lookupReqId;
    showErr("gh-repo-err", "");
    selectedRepoBlocked = false;
    updateConnectBtnState();
    $s("selected-repo-hint").textContent = `Looking up ${owner}/${name}…`;
    try {
      const info = await GitHubSync.getRepo(ghToken, owner, name, { signal: abortCtrl.signal });
      if (disposed || reqId !== lookupReqId) return;
      if (!repos.some((r) => r.fullName.toLowerCase() === info.fullName.toLowerCase())) {
        repos = [info, ...repos];
      }
      await selectRepo(info, { forceBranch });
      if (!disposed && reqId === lookupReqId) paintRepoList();
    } catch (err) {
      if (disposed || reqId !== lookupReqId || err?.code === "aborted") return;
      selectedRepo = null;
      selectedRepoIsEmpty = false;
      $s("selected-repo-hint").textContent = "Select a repository above or type owner/repo and click Look up.";
      showErr("gh-repo-err", err?.message || `Could not access ${owner}/${name}.`);
    }
  }

  async function selectRepo(r, { forceBranch = null } = {}) {
    ++lookupReqId; // cancel any in-flight manual lookup so it can't overwrite this selection
    selectedRepo = r;
    selectedRepoIsEmpty = false;
    selectedRepoBlocked = !r.canPush;
    $s("selected-repo-hint").textContent = r.private
      ? `Selected: ${r.fullName} (private)`
      : `Selected: ${r.fullName} (Public — anyone can view files committed here)`;
    paintRepoList();
    showErr("gh-repo-err", r.canPush ? "" : `${r.fullName} is read-only for this token. Grant "Contents: Read and write" access.`);
    updateConnectBtnState();

    const reqId = ++branchesReqId;
    $s("branch-hint").textContent = "Loading branches…";
    branchInput.value = forceBranch || r.defaultBranch || "main";
    if (forceBranch && forceBranch !== r.defaultBranch) {
      const adv = $s("repo-advanced");
      if (adv) adv.open = true;
    }
    updateAdvancedSummary();
    try {
      const branches = await GitHubSync.listBranches(ghToken, r.owner, r.name, { signal: abortCtrl.signal });
      if (disposed || reqId !== branchesReqId) return;
      branchListEl.replaceChildren(...branches.map((b) => h("option", { value: b })));
      if (!branches.length) {
        selectedRepoIsEmpty = true;
        if (!forceBranch) branchInput.value = r.defaultBranch || "main";
        updateEmptyRepoBranchHint();
      } else {
        selectedRepoIsEmpty = false;
        if (!forceBranch) branchInput.value = branches.includes(r.defaultBranch) ? r.defaultBranch : branches[0];
        $s("branch-hint").textContent = `${branches.length} ${branches.length === 1 ? "branch" : "branches"} available.`;
        updateAdvancedSummary();
      }
    } catch (err) {
      if (disposed || reqId !== branchesReqId || err?.code === "aborted") return;
      branchListEl.replaceChildren();
      // Never swallow 403 — surface missing Contents permission immediately.
      if (err?.status === 403 || err?.code === "forbidden") {
        selectedRepoBlocked = true;
        updateConnectBtnState();
        $s("branch-hint").textContent = "Cannot read branches — token lacks Contents permission.";
        showErr("gh-repo-err", `Your token can see ${r.fullName}'s metadata, but does not have Contents permission. Edit your token on GitHub and set Repository permissions → Contents to Read and write.`);
      } else {
        $s("branch-hint").textContent = "Could not load branches.";
        showErr("gh-repo-err", err?.message || "Could not read branches from GitHub.");
      }
    }
  }

  function parseOwnerRepo(raw) {
    const clean = String(raw ?? "").trim().replace(/^https?:\/\/github\.com\//i, "").replace(/\.git$/i, "").replace(/^\/+|\/+$/g, "");
    const parts = clean.split("/");
    if (parts.length === 2 && parts[0] && parts[1] && !/\s/.test(clean)) {
      return { owner: parts[0], name: parts[1] };
    }
    return null;
  }

  filterInput.addEventListener("input", () => {
    const q = filterInput.value.trim().toLowerCase();
    if (selectedRepo && q && !selectedRepo.fullName.toLowerCase().includes(q)) {
      selectedRepo = null;
      selectedRepoIsEmpty = false;
      selectedRepoBlocked = false;
      updateConnectBtnState();
      $s("selected-repo-hint").textContent = "Select a repository above or type owner/repo and click Look up.";
    }
    paintRepoList();
  });

  filterInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      const manual = parseOwnerRepo(filterInput.value);
      if (manual && (!selectedRepo || selectedRepo.fullName.toLowerCase() !== `${manual.owner}/${manual.name}`.toLowerCase())) {
        e.preventDefault();
        lookUpManualRepo(manual.owner, manual.name);
      }
    }
  });

  steps.repo.addEventListener("submit", async (e) => {
    e.preventDefault();
    showErr("gh-repo-err", "");
    let target = selectedRepo;
    if (!target) {
      const manual = parseOwnerRepo(filterInput.value);
      if (manual) {
        await lookUpManualRepo(manual.owner, manual.name, { forceBranch: branchInput.value.trim() || null });
        if (disposed) return;
        target = selectedRepo;
      }
    }
    if (!target) {
      showErr("gh-repo-err", "Select a repository from the list or enter owner/repo and click Look up.");
      return;
    }
    if (selectedRepoBlocked || !target.canPush) {
      showErr("gh-repo-err", `${target.fullName} does not have write access for this token. Grant "Contents: Read and write" access.`);
      return;
    }
    const cleanBranch = branchInput.value.trim();
    if (!cleanBranch) {
      const adv = $s("repo-advanced");
      if (adv) adv.open = true;
      showErr("gh-repo-err", "Branch name cannot be empty.");
      branchInput.focus();
      return;
    }
    const connectBtn = $s("gh-connect-btn");
    connectBtn.disabled = true;
    connectBtn.textContent = "Connecting…";
    try {
      const connected = await host.auth.connectGitHub({
        token: ghToken,
        user: ghUser,
        owner: target.owner,
        repoName: target.name,
        branch: cleanBranch,
        folder: folderInput.value.trim(),
        remember: rememberInput ? rememberInput.checked : true,
        tokenExpiresAt: ghTokenExpiresAt,
        signal: abortCtrl.signal,
        isCancelled: () => disposed,
      });
      if (!disposed && connected) safeClose({ provider: "github" });
    } catch (err) {
      if (!disposed && err?.code !== "aborted") {
        if (err?.code === "branch_missing" || /folder/i.test(err?.message || "")) {
          const adv = $s("repo-advanced");
          if (adv) adv.open = true;
        }
        showErr("gh-repo-err", err?.message || "Could not connect to that repository.");
      }
    } finally {
      if (!disposed) {
        connectBtn.textContent = "Connect & sync";
        updateConnectBtnState();
      }
    }
  });

  /* ---------- Navigation buttons ---------- */
  root.addEventListener("click", (e) => {
    const act = e.target.closest("[data-act]")?.dataset.act;
    if (act === "cancel") safeClose(null);
    else if (act === "back-token") showStep("token");
    else if (act === "refresh-repos") loadRepoList({ preselectFullName: selectedRepo?.fullName, preselectBranch: branchInput.value.trim() || null });
    else if (act === "lookup-repo") {
      const manual = parseOwnerRepo(filterInput.value);
      if (manual) lookUpManualRepo(manual.owner, manual.name);
    }
  });

  /* ---------- Initial mode (fresh connect vs reconfigure vs expired reconnect) ---------- */
  if (isReconnect) {
    $s("gh-token-title").textContent = "Reconnect GitHub token";
    $s("gh-verify-btn").textContent = "Reconnect";
    const info = $s("gh-reconnect-info");
    if (info && GitHubSync.repo) {
      info.textContent = `Your token expired for ${GitHubSync.repo.fullName}. Paste a new token below — all local files and uncommitted changes on this device are preserved.`;
      info.hidden = false;
    }
    const guide = $s("gh-guide");
    if (guide) guide.open = false;
    showStep("token");
  } else if (isReconfigure && GitHubSync.token && GitHubSync.repo) {
    showStep("loading");
    verifyAndLoadRepos(GitHubSync.token, {
      preselectFullName: GitHubSync.repo.fullName,
      preselectBranch: GitHubSync.repo.branch,
      preselectFolder: GitHubSync.repo.folder,
    });
  } else {
    showStep("token");
  }

  return {
    dispose() {
      disposed = true;
      abortCtrl.abort();
    },
  };
}
