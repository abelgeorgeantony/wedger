title: Syncing with GitHub
summary: Store your accounting files in a private GitHub repository with automatic or manual syncing.
keywords: github, git, repo, repository, branch, folder, commit, push, pat, token, automatic, manual, expire, reconnect
---

Connect a **GitHub repository** from the **GitHub sync** button in the sidebar or on [GitHub sync](wedger:cloud-sync) to keep your plain-text accounting files synced across devices and compatible with desktop `hledger`.

```figure
{
  "source": "template:special/cloud-sync.html",
  "fixture": "cloud-sync",
  "caption": "The GitHub sync page connected to a repository",
  "callouts": [
    { "target": "[data-act='sync-now']", "text": "Check GitHub for newer remote commits (without pushing uncommitted work)" },
    { "target": "[data-slot='gh-commit-box']", "text": "Review staged files, enter an optional note, and click Commit & push" },
    { "target": "[data-slot='files']", "text": "Inspect each file's sync status" },
    { "target": "[data-act='sign-out']", "text": "Sign out (prompts to commit staged changes first)" }
  ]
}
```

## Connecting a repository (Personal Access Token)

Wedger talks directly from your browser to GitHub's API—no Wedger server sees your token or files:

1. Have a **private** repository ready — or [create one on GitHub](https://github.com/new?name=wedger-ledger&visibility=private&description=Plain-text+accounting+files+for+Wedger) (keep it **Private**).
2. [Open GitHub's fine-grained token page (prefilled)](https://github.com/settings/personal-access-tokens/new?name=Wedger+Sync&description=Sync+plain-text+accounting+files+with+Wedger&contents=write), choose **Only select repositories** → your ledger repo, verify **Contents: Read and write**, and click **Generate token**. *(Alternatively, you can [create a classic token with `repo` scope](https://github.com/settings/tokens/new?scopes=repo&description=Wedger+Sync), though a fine-grained token is safer because it is limited to one repository.)*
3. Paste the token in the **GitHub sync** dialog and choose your **repository**. If you need a specific **branch** or **subfolder**, expand **Branch & folder (optional)**. Nested subfolders inside your chosen folder are synced recursively (hidden dotfolders like `.git` and `.github` are skipped), and your workspace's `wedger.config` settings file syncs automatically alongside your journals and time logs (disjoint edits made on different devices auto-merge cleanly). You can change these later via **Change repository** on [GitHub sync](wedger:cloud-sync).

## Automatic vs. Manual sync

Open **Sync options** on [GitHub sync](wedger:cloud-sync) to adjust how changes are committed:

- **Automatic** *(default)*: local edits stay staged and are committed and pushed automatically after your chosen interval (5, 15, 30, or 60 minutes) once you have paused typing for **90 seconds**. Auto-sync pauses while you have unsaved tabs, an open dialog, a syntax error in a staged file, or an unresolved conflict.
- **Manual**: Wedger never commits on a timer. Edits stay staged locally (persisted across reloads) until you click **Commit & push**—with an optional note (auto-generated if left blank)—or press [[shortcut:githubCommit]].
- **Undo-aware staging & close protection**: reverting a file back to its last committed contents unstages it automatically. Keep **Warn before closing tab** enabled to get a reminder before closing the browser with uncommitted changes.

## Token expiry & signing out

- **Expiring or expired tokens**: Wedger warns you in advance when a token is within 7 days of expiry. If a token expires, your local files and staged changes stay safe on this device—click **Reconnect token** on [GitHub sync](wedger:cloud-sync) and paste a fresh token to resume syncing.
- **Signing out**: if you have staged changes, Wedger lets you commit & push before signing out. Signing out removes local file copies and your saved token from this browser only; your GitHub repository stays untouched (revoke the token in GitHub Settings if you no longer need it).
