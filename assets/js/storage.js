// wedger/storage.js
//
// Per-workspace local file store backed by localStorage.
// The UI never calls this directly: shell/host.js wraps it (host.files, host.auth, host.sync).

/* Safe localStorage accessors for reads/removals so blocked storage never crashes boot. */
function lsGet(key) {
    try { return localStorage.getItem(key); } catch { return null; }
}
function lsSetSilent(key, value) {
    try { localStorage.setItem(key, value); return true; } catch { return false; }
}
function lsRemove(key) {
    try { localStorage.removeItem(key); } catch { /* ignore */ }
}
function lsKeys() {
    try {
        const out = [];
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (k != null) out.push(k);
        }
        return out;
    } catch { return []; }
}

export const StorageManager = {
    // Active workspace key ("guest" or "github_owner/repo@branch[/folder]").
    currentUserEmail: "guest",

    setUser(workspaceId) {
        this.currentUserEmail = workspaceId || "guest";
    },

    _getPrefix(workspaceId = this.currentUserEmail) {
        return `hledger_vfs_${workspaceId}_`;
    },

    cleanupDanglingFiles() {
        const prefix = this._getPrefix();
        const guestPrefix = this._getPrefix("guest");
        const protectedPrefixes = [prefix, guestPrefix];

        // Protect any workspace with durable pending GitHub operations (deletes/renames/dirty queue).
        for (const k of lsKeys()) {
            if (k.startsWith("wedger_gh_pending_")) {
                const ws = k.slice("wedger_gh_pending_".length);
                if (ws) protectedPrefixes.push(this._getPrefix(ws));
            }
        }
        // Protect an expired or active GitHub session workspace (in localStorage or sessionStorage).
        for (const st of [globalThis.localStorage, globalThis.sessionStorage]) {
            try {
                const raw = st?.getItem?.("wedger_github_session");
                if (!raw) continue;
                const s = JSON.parse(raw);
                if (s?.repo?.owner && s?.repo?.name && s?.repo?.branch) {
                    const f = s.repo.folder ? `/${s.repo.folder}` : "";
                    protectedPrefixes.push(this._getPrefix(`github_${s.repo.owner}/${s.repo.name}@${s.repo.branch}${f}`));
                }
            } catch { /* ignore */ }
        }

        for (const k of lsKeys()) {
            if (!k.startsWith("hledger_vfs_")) continue;
            if (protectedPrefixes.some((p) => k.startsWith(p))) continue;
            // Never delete a dangling file that still has unsynced local edits (dirty === true).
            const raw = lsGet(k);
            if (raw) {
                try {
                    const parsed = JSON.parse(raw);
                    if (parsed && typeof parsed === "object" && parsed.dirty === true) continue;
                } catch { /* ignore */ }
            }
            lsRemove(k);
        }
    },

    clearUserFiles(workspaceId) {
        const prefix = this._getPrefix(workspaceId);
        for (const k of lsKeys()) {
            if (k.startsWith(prefix)) lsRemove(k);
        }
    },

    saveLocalFile(filename, content, forcedTime = null, meta = null) {
        const key = this._getPrefix() + filename;
        const prev = meta ? null : this.getLocalFileMetadata(filename);
        const modTime = meta && "modifiedTime" in meta
            ? meta.modifiedTime
            : (forcedTime || new Date().toISOString());
        const data = {
            content: content,
            modifiedTime: modTime,
            remoteId: meta && "remoteId" in meta ? meta.remoteId : (prev?.remoteId ?? null),
            remoteSha: meta && "remoteSha" in meta ? meta.remoteSha : (prev?.remoteSha ?? null),
            syncedModifiedTime: meta && "syncedModifiedTime" in meta ? meta.syncedModifiedTime : (prev?.syncedModifiedTime ?? null),
            dirty: meta && "dirty" in meta ? meta.dirty : true,
            ...(meta && "nonUtf8" in meta ? (meta.nonUtf8 ? { nonUtf8: true } : {}) : (prev?.nonUtf8 ? { nonUtf8: true } : {})),
        };
        localStorage.setItem(key, JSON.stringify(data));
    },

    /** Persists updated remote bookkeeping (e.g. remoteSha after an in-flight push) without clearing dirty or overwriting newer content. */
    updateLocalRemoteMeta(filename, patch = {}) {
        const meta = this.getLocalFileMetadata(filename);
        if (!meta) return;
        const next = {
            content: meta.content,
            modifiedTime: meta.modifiedTime,
            remoteId: "remoteId" in patch ? patch.remoteId : (meta.remoteId ?? null),
            remoteSha: "remoteSha" in patch ? patch.remoteSha : (meta.remoteSha ?? null),
            syncedModifiedTime: "syncedModifiedTime" in patch ? patch.syncedModifiedTime : (meta.syncedModifiedTime ?? null),
            dirty: "dirty" in patch ? patch.dirty : (meta.dirty ?? true),
            ...(meta.nonUtf8 && !("nonUtf8" in patch) ? { nonUtf8: true } : (patch.nonUtf8 ? { nonUtf8: true } : {})),
        };
        lsSetSilent(this._getPrefix() + filename, JSON.stringify(next));
    },

    markLocalSynced(filename, remoteId, remoteModifiedTime = null, extra = null) {
        const meta = this.getLocalFileMetadata(filename);
        if (!meta) return;
        const syncedTime = remoteModifiedTime || meta.modifiedTime;
        const nextRemoteId = extra && "remoteId" in extra ? extra.remoteId : (remoteId ?? meta.remoteId ?? null);
        const nextRemoteSha = extra && "remoteSha" in extra ? extra.remoteSha : (meta.remoteSha ?? null);
        lsSetSilent(this._getPrefix() + filename, JSON.stringify({
            content: meta.content,
            modifiedTime: syncedTime,
            remoteId: nextRemoteId,
            remoteSha: nextRemoteSha,
            syncedModifiedTime: syncedTime,
            dirty: false,
        }));
    },

    getLocalFileMetadata(filename) {
        const key = this._getPrefix() + filename;
        const val = lsGet(key);
        if (!val) return null;
        try {
            const parsed = JSON.parse(val);
            if (parsed && typeof parsed === 'object' && 'content' in parsed) {
                return parsed;
            }
            // Backwards compatibility for plain text entries
            return { content: val, modifiedTime: new Date(0).toISOString(), remoteId: null, remoteSha: null, syncedModifiedTime: null };
        } catch (e) {
            return { content: val, modifiedTime: new Date(0).toISOString(), remoteId: null, remoteSha: null, syncedModifiedTime: null };
        }
    },

    getLocalFile(filename) {
        const meta = this.getLocalFileMetadata(filename);
        return meta ? meta.content : null;
    },

    deleteLocalFile(filename) {
        lsRemove(this._getPrefix() + filename);
    },

    listLocalFiles() {
        const prefix = this._getPrefix();
        const files = [];
        for (const k of lsKeys()) {
            if (k.startsWith(prefix)) files.push(k.substring(prefix.length));
        }
        return files.sort();
    },

    listGuestFiles() {
        const prefix = this._getPrefix("guest");
        const out = [];
        for (const k of lsKeys()) {
            if (!k.startsWith(prefix)) continue;
            const raw = lsGet(k);
            if (raw == null) continue;
            let meta;
            try {
                const p = JSON.parse(raw);
                meta = p && typeof p === "object" && "content" in p ? p : { content: raw };
            } catch { meta = { content: raw }; }
            out.push({ name: k.substring(prefix.length), content: meta.content ?? "" });
        }
        return out.sort((a, b) => a.name.localeCompare(b.name));
    },

    deleteGuestFile(name) {
        lsRemove(this._getPrefix("guest") + name);
    },
};
