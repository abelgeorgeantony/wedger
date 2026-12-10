title: Local storage & GitHub sync
summary: Understand how Wedger stores files locally and how to connect a GitHub repository.
keywords: github, sync, storage, offline, backup, sign in, guest, repo, repository
---

Wedger is **local-first**: every file you create or edit is saved immediately in your browser's local storage, so the app works offline and opens instantaneously.

To access your files on multiple devices or back them up with Git history, click **GitHub sync** at the bottom of the left sidebar (which opens the connect dialog when signed out, or opens [GitHub sync](wedger:cloud-sync) once connected).

```figure
{
  "source": "shell:.sidebar__footer",
  "show": ["#cloud-sync-btn"],
  "hide": ["#user-profile-container"],
  "caption": "GitHub sync and Settings in the sidebar footer",
  "callouts": [
    { "target": "#cloud-sync-btn", "fallback": "#user-profile-container", "text": "Connect GitHub sync (or click your account card once connected to manage sync)" },
    { "target": "#settings-btn", "text": "Open Settings" }
  ]
}
```

> [!NOTE]
> When you connect a GitHub repository, Wedger keeps your repository workspace separate from any files you created before connecting. On the [GitHub sync](wedger:cloud-sync) page, a **Files from before you connected** card lets you copy those local files into your GitHub workspace with one click (adding `-guest` if a file with the same name already exists).
