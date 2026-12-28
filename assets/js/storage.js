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

const VFS_LEGACY_PREFIX = "hledger_vfs_";
const VFS_V2_PREFIX = "hledger_vfs_v2_";
const FOLDERS_V1_PREFIX = "wedger_folders_v1_";

function parseV2Key(key) {
    if (!key.startsWith(VFS_V2_PREFIX)) return null;
    const rest = key.slice(VFS_V2_PREFIX.length);
    const sep = rest.indexOf(":");
    if (sep < 0) return null;
    try {
        return { workspaceId: decodeURIComponent(rest.slice(0, sep)), filename: rest.slice(sep + 1) };
    } catch {
        return null;
    }
}

export const StorageManager = {
    // Active workspace key ("guest" or "github_owner/repo@branch[/folder]").
    currentUserEmail: "guest",

    setUser(workspaceId) {
        this.currentUserEmail = workspaceId || "guest";
    },

    _getPrefix(workspaceId = this.currentUserEmail) {
        return `${VFS_V2_PREFIX}${encodeURIComponent(workspaceId)}:`;
    },

    _getLegacyPrefix(workspaceId = this.currentUserEmail) {
        return `${VFS_LEGACY_PREFIX}${workspaceId}_`;
    },

    keyFor(filename, workspaceId = this.currentUserEmail) {
        return this._getPrefix(workspaceId) + filename;
    },

    /** Exact workspace membership test for both v2 collision-free keys and legacy keys. */
    belongsToWorkspace(key, workspaceId = this.currentUserEmail) {
        if (typeof key !== "string") return false;
        const v2 = parseV2Key(key);
        if (v2) return v2.workspaceId === workspaceId;
        if (!key.startsWith(VFS_LEGACY_PREFIX) || key.startsWith(VFS_V2_PREFIX)) return false;
        const legacyPrefix = this._getLegacyPrefix(workspaceId);
        if (!key.startsWith(legacyPrefix)) return false;
        const tail = key.slice(legacyPrefix.length);
        // Valid Wedger filenames never contain '/' or '@', which rules out collisions with deeper branches/folders.
        return !!tail && !tail.includes("/") && !tail.includes("@");
    },

    cleanupDanglingFiles() {
        const protectedWorkspaces = new Set([this.currentUserEmail, "guest"]);

        // Protect any workspace with durable pending GitHub operations (deletes/renames/dirty queue).
        for (const k of lsKeys()) {
            if (k.startsWith("wedger_gh_pending_")) {
                const ws = k.slice("wedger_gh_pending_".length);
                if (ws) protectedWorkspaces.add(ws);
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
                    protectedWorkspaces.add(`github_${s.repo.owner}/${s.repo.name}@${s.repo.branch}${f}`);
                }
            } catch { /* ignore */ }
        }

        for (const k of lsKeys()) {
            if (!k.startsWith(VFS_LEGACY_PREFIX)) continue;
            const v2 = parseV2Key(k);
            if (v2) {
                if (protectedWorkspaces.has(v2.workspaceId)) continue;
            } else {
                let isProtected = false;
                for (const ws of protectedWorkspaces) {
                    if (this.belongsToWorkspace(k, ws)) { isProtected = true; break; }
                }
                if (isProtected) continue;
            }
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
        for (const k of lsKeys()) {
            if (this.belongsToWorkspace(k, workspaceId)) lsRemove(k);
        }
        lsRemove(`${FOLDERS_V1_PREFIX}${encodeURIComponent(workspaceId)}`);
    },

    listLocalFolders(workspaceId = this.currentUserEmail) {
        const raw = lsGet(`${FOLDERS_V1_PREFIX}${encodeURIComponent(workspaceId)}`);
        if (!raw) return [];
        try {
            const parsed = JSON.parse(raw);
            return Array.isArray(parsed) ? [...new Set(parsed.filter((x) => typeof x === "string" && x.trim()))].sort() : [];
        } catch {
            return [];
        }
    },

    saveLocalFolders(folders, workspaceId = this.currentUserEmail) {
        const key = `${FOLDERS_V1_PREFIX}${encodeURIComponent(workspaceId)}`;
        const clean = [...new Set((folders ?? []).filter((x) => typeof x === "string" && x.trim()))].sort();
        if (!clean.length) lsRemove(key);
        else lsSetSilent(key, JSON.stringify(clean));
    },

    saveLocalFile(filename, content, forcedTime = null, meta = null) {
        const key = this._getPrefix() + filename;
        const legacyKey = filename.includes("/") ? null : this._getLegacyPrefix() + filename;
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
        if (legacyKey && legacyKey !== key && lsGet(legacyKey) != null) lsRemove(legacyKey);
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
        const key = this._getPrefix() + filename;
        if (lsSetSilent(key, JSON.stringify(next))) {
            const legacyKey = filename.includes("/") ? null : this._getLegacyPrefix() + filename;
            if (legacyKey && legacyKey !== key && lsGet(legacyKey) != null) lsRemove(legacyKey);
        }
    },

    markLocalSynced(filename, remoteId, remoteModifiedTime = null, extra = null) {
        const meta = this.getLocalFileMetadata(filename);
        if (!meta) return;
        const syncedTime = remoteModifiedTime || meta.modifiedTime;
        const nextRemoteId = extra && "remoteId" in extra ? extra.remoteId : (remoteId ?? meta.remoteId ?? null);
        const nextRemoteSha = extra && "remoteSha" in extra ? extra.remoteSha : (meta.remoteSha ?? null);
        const key = this._getPrefix() + filename;
        if (lsSetSilent(key, JSON.stringify({
            content: meta.content,
            modifiedTime: syncedTime,
            remoteId: nextRemoteId,
            remoteSha: nextRemoteSha,
            syncedModifiedTime: syncedTime,
            dirty: false,
        }))) {
            const legacyKey = filename.includes("/") ? null : this._getLegacyPrefix() + filename;
            if (legacyKey && legacyKey !== key && lsGet(legacyKey) != null) lsRemove(legacyKey);
        }
    },

    getLocalFileMetadata(filename, workspaceId = this.currentUserEmail) {
        const v2Val = lsGet(this._getPrefix(workspaceId) + filename);
        const val = v2Val ?? (filename.includes("/") ? null : lsGet(this._getLegacyPrefix(workspaceId) + filename));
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
        if (!filename.includes("/")) lsRemove(this._getLegacyPrefix() + filename);
    },

    listLocalFiles(workspaceId = this.currentUserEmail) {
        const prefix = this._getPrefix(workspaceId);
        const legacyPrefix = this._getLegacyPrefix(workspaceId);
        const names = new Set();
        for (const k of lsKeys()) {
            if (k.startsWith(prefix)) {
                names.add(k.substring(prefix.length));
            } else if (!k.startsWith(VFS_V2_PREFIX) && k.startsWith(legacyPrefix)) {
                const tail = k.substring(legacyPrefix.length);
                if (tail && !tail.includes("/") && !tail.includes("@")) names.add(tail);
            }
        }
        return [...names].sort();
    },

    listGuestFiles() {
        const out = [];
        for (const name of this.listLocalFiles("guest")) {
            const meta = this.getLocalFileMetadata(name, "guest");
            if (!meta) continue;
            out.push({ name, content: meta.content ?? "" });
        }
        return out.sort((a, b) => a.name.localeCompare(b.name));
    },

    deleteGuestFile(name) {
        lsRemove(this._getPrefix("guest") + name);
        if (!name.includes("/")) lsRemove(this._getLegacyPrefix("guest") + name);
    },
};
