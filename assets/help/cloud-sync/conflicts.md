title: Resolving sync conflicts
summary: Understand GitHub sync conflicts, inspect line-by-line diffs, and choose which version to keep.
keywords: conflict, merge, diff, compare, keep both, overwrite, remote, local, sync error, github
---

A **sync conflict** happens if a file was edited, renamed, or deleted locally in Wedger *and* also modified on the remote GitHub branch since your last sync. Wedger never overwrites either version until you decide.

## How do I resolve a conflict?

1. Open [GitHub sync](wedger:cloud-sync) (Wedger alerts you with a warning badge in the sidebar and next to affected files).
2. Find each conflicted file under **Sync conflicts** and click **Compare** to open the built-in line-by-line diff view (`−` lines are on GitHub, `+` lines are on this device).
3. Choose how to resolve it (either in the diff modal or directly on the conflict card):
   - **For edit or rename-modify conflicts**: choose **Keep local** (or **Keep renamed**), **Use GitHub** (replace your local copy with GitHub's version), or **Keep both** (keeps your local file and saves GitHub's copy alongside it so you can merge lines manually).
   - **For delete-modify conflicts** (deleted locally, edited on GitHub): choose **Restore GitHub version** or **Delete anyway**.

> [!TIP]
> **Keep both** is the safest option whenever both versions contain entries you need—you can compare both tabs side by side, merge the missing lines, and delete the extra copy before committing.
