// wedger/storage.js
//
// Google sign-in (Google Identity Services), Drive file calls and the
// per-user local file store. The UI never calls this directly: shell/host.js
// wraps it (host.auth, host.files, host.sync).

// File types Wedger keeps in Drive and on this device.
const SYNCED_EXTENSIONS = [".journal", ".timeclock", ".timedot", ".csv", ".rules"];

const CLIENT_ID = "711223624758-9vp7unh4huct33aq38rpi5sbiov78a6f.apps.googleusercontent.com";
const SCOPES = "https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/userinfo.email";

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

function makeBoundary(content) {
    let boundary;
    do {
        const rand = (globalThis.crypto?.randomUUID?.() ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
        boundary = `wedger-boundary-${rand}`;
    } while (content.includes(boundary));
    return boundary;
}

export const StorageManager = {
    // --- Google Auth State ---
    accessToken: null,
    user: null,
    tokenClient: null,
    refreshTimer: null,
    SESSION_KEY: "wedger_google_session",
    _refreshPromise: null,
    _refreshResolve: null,
    _refreshReject: null,
    _refreshTimer: null,

    // Set by the host so the UI can react to sign-in problems.
    onError: null,

    // --- Local Storage State ---
    currentUserEmail: "guest",

    _settleRefresh(fn, arg) {
        clearTimeout(this._refreshTimer);
        this._refreshTimer = null;
        const resolve = this._refreshResolve;
        const reject = this._refreshReject;
        this._refreshResolve = null;
        this._refreshReject = null;
        this._refreshPromise = null;
        if (fn === "resolve" && resolve) resolve(arg);
        if (fn === "reject" && reject) reject(arg);
    },

    init(onSuccess) {
        this.restoreSession(onSuccess);

        this.loadScript(() => {
            this.tokenClient = google.accounts.oauth2.initTokenClient({
                client_id: CLIENT_ID,
                scope: SCOPES,
                // Fired when the popup is blocked or closed before finishing.
                error_callback: (err) => {
                    if (this._refreshReject) {
                        this._settleRefresh("reject", new Error(err?.type || "Token acquisition failed"));
                    } else if (this.onError) {
                        this.onError(err);
                    }
                },
                callback: async (tokenResponse) => {
                    const isBackgroundRefresh = !!this._refreshResolve;
                    if (tokenResponse && tokenResponse.access_token) {
                        const prevEmail = this.currentUserEmail;
                        const prevUser = this.user;
                        const prevToken = this.accessToken;
                        this.accessToken = tokenResponse.access_token;

                        try {
                            await this.fetchUserProfile();
                        } catch (e) {
                            console.warn("Could not fetch user profile details:", e);
                            if (isBackgroundRefresh) {
                                this.accessToken = prevToken;
                                this.user = prevUser;
                                this._settleRefresh("reject", e);
                                return;
                            }
                            this.user = null;
                        }

                        // Without a profile there is no email to key the local store by.
                        if (!this.user || !this.user.email) {
                            this.accessToken = isBackgroundRefresh ? prevToken : null;
                            if (isBackgroundRefresh) {
                                this.user = prevUser;
                                this._settleRefresh("reject", new Error("Could not read the Google profile"));
                            } else if (this.onError) {
                                this.onError({ type: "profile_unavailable" });
                            }
                            return;
                        }

                        // Never silently switch accounts during a background token refresh (would wipe the active user's files).
                        if (isBackgroundRefresh && prevEmail !== "guest" && this.user.email !== prevEmail) {
                            this.accessToken = null;
                            this.user = prevUser;
                            this._settleRefresh("reject", new Error("Active Google account changed"));
                            return;
                        }

                        const expiresIn = tokenResponse.expires_in || 3600;
                        const expiryTime = Date.now() + (expiresIn * 1000);

                        lsSetSilent(this.SESSION_KEY, JSON.stringify({
                            accessToken: this.accessToken,
                            user: this.user,
                            expiryTime: expiryTime
                        }));

                        this.setUser(this.user.email);
                        this.cleanupDanglingFiles();

                        // Setup the live background reset timer
                        this.scheduleRefresh(expiresIn);

                        if (isBackgroundRefresh) {
                            this._settleRefresh("resolve", this.accessToken);
                        } else if (onSuccess) {
                            onSuccess(this.user);
                        }
                    } else if (isBackgroundRefresh) {
                        this._settleRefresh("reject", new Error("Token acquisition failed"));
                    }
                }
            });
        });
    },

    restoreSession(onSuccess) {
        const stored = lsGet(this.SESSION_KEY);
        if (stored) {
            try {
                const session = JSON.parse(stored);
                if (session?.expiryTime && Date.now() < session.expiryTime && session?.user?.email) {
                    this.accessToken = session.accessToken;
                    this.user = session.user;
                    this.setUser(this.user.email);
                    this.cleanupDanglingFiles();

                    const expiresIn = (session.expiryTime - Date.now()) / 1000;
                    this.scheduleRefresh(expiresIn);

                    if (onSuccess) onSuccess(this.user);
                } else {
                    lsRemove(this.SESSION_KEY);
                    this.setUser("guest");
                    this.cleanupDanglingFiles();
                }
            } catch (e) {
                lsRemove(this.SESSION_KEY);
                this.setUser("guest");
                this.cleanupDanglingFiles();
            }
        } else {
            this.setUser("guest");
            this.cleanupDanglingFiles();
        }
    },

    loadScript(onReady) {
        if (typeof google !== 'undefined' && google.accounts) {
            onReady();
            return;
        }
        const script = document.createElement("script");
        script.src = "https://accounts.google.com/gsi/client";
        script.async = true;
        script.defer = true;
        script.onload = onReady;
        document.head.appendChild(script);
    },

    get isReady() { return !!this.tokenClient; },

    /** Returns false when Google's script hasn't loaded yet (slow network or blocked). */
    promptLogin() {
        if (!this.tokenClient) return false;
        this.tokenClient.requestAccessToken();
        return true;
    },

    refreshToken() {
        if (this._refreshPromise) return this._refreshPromise;
        this._refreshPromise = new Promise((resolve, reject) => {
            if (!this.tokenClient) {
                this._refreshPromise = null;
                return reject(new Error("Token client not initialized"));
            }

            this._refreshResolve = resolve;
            this._refreshReject = reject;

            // Trigger invisible refresh (works natively with GIS if valid browser session)
            this.tokenClient.requestAccessToken({ prompt: 'none' });

            // Safety timeout fallback (cleared on settle so it can never abort a later refresh)
            this._refreshTimer = setTimeout(() => {
                if (this._refreshReject) {
                    this._settleRefresh("reject", new Error("Refresh timeout"));
                }
            }, 10000);
        });
        return this._refreshPromise;
    },

    scheduleRefresh(expiresInSeconds) {
        if (this.refreshTimer) clearTimeout(this.refreshTimer);
        // Refresh proactively 5 minutes before expiry; if under 5 minutes remain, refresh immediately.
        const refreshTimeMs = Math.max((expiresInSeconds - 300) * 1000, 0);

        this.refreshTimer = setTimeout(() => {
            if (this.accessToken) {
                this.refreshToken().catch(err => console.warn("Background auto-refresh failed:", err));
            }
        }, refreshTimeMs);
    },

    clearTokenOnly() {
        if (this.refreshTimer) clearTimeout(this.refreshTimer);
        this.refreshTimer = null;
        this.accessToken = null;
        lsRemove(this.SESSION_KEY);
    },

    logout() {
        if (this.accessToken && typeof google !== 'undefined' && google.accounts) {
            google.accounts.oauth2.revoke(this.accessToken, () => { });
        }
        if (this.refreshTimer) clearTimeout(this.refreshTimer);
        this.refreshTimer = null;
        if (this._refreshReject) this._settleRefresh("reject", new Error("Signed out"));

        const email = this.currentUserEmail;
        lsRemove(this.SESSION_KEY);
        this.clearUserFiles(email);

        this.accessToken = null;
        this.user = null;
        this.setUser("guest");
        this.cleanupDanglingFiles();
    },

    async fetchUserProfile() {
        const res = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', {
            headers: { 'Authorization': `Bearer ${this.accessToken}` }
        });
        if (!res.ok) {
            if (res.status === 401) throw new Error("401");
            throw new Error(`Profile API error: ${res.status}`);
        }
        this.user = await res.json();
    },

    async listDriveFiles() {
        if (!this.accessToken) throw new Error("Not authorized for Google Drive.");
        const clause = SYNCED_EXTENSIONS.map(ext => `name contains '${ext}'`).join(" or ");
        const query = encodeURIComponent(`trashed=false and (${clause})`);
        const files = [];
        let pageToken = "";
        do {
            const url = `https://www.googleapis.com/drive/v3/files?q=${query}&pageSize=1000&fields=nextPageToken,files(id,name,modifiedTime)`
                + (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "");
            const response = await fetch(url, { method: 'GET', headers: { 'Authorization': `Bearer ${this.accessToken}` } });
            if (!response.ok) {
                if (response.status === 401) throw new Error("401");
                throw new Error(`Drive API error: ${response.status}`);
            }
            const data = await response.json();
            files.push(...(data.files || []));
            pageToken = data.nextPageToken || "";
        } while (pageToken);
        // "name contains" also matches e.g. "x.journal.bak"; keep real extensions only.
        return files.filter(f => SYNCED_EXTENSIONS.some(ext => f.name.toLowerCase().endsWith(ext)));
    },

    async getFileFromDrive(fileId) {
        if (!this.accessToken) throw new Error("Not authorized for Google Drive.");
        const response = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`, {
            method: 'GET',
            headers: { 'Authorization': `Bearer ${this.accessToken}` }
        });

        if (!response.ok) {
            if (response.status === 401) throw new Error("401");
            throw new Error(`Drive API error: ${response.status}`);
        }
        return await response.text();
    },

    /**
     * Batch Sync: Fetches metadata and resolves cloud vs local changes without resurrecting
     * remotely deleted files, re-downloading unchanged files, or leaking across sign-out.
     */
    async syncAllDriveFiles() {
        if (!this.accessToken) throw new Error("Not authorized for Google Drive.");
        const syncEmail = this.currentUserEmail;
        const rawDriveFiles = await this.listDriveFiles();
        if (this.currentUserEmail !== syncEmail) return null;

        // Deduplicate duplicate Drive filenames deterministically: keep the newest modifiedTime.
        const byName = new Map();
        for (const f of rawDriveFiles) {
            const prev = byName.get(f.name);
            const t = Date.parse(f.modifiedTime) || 0;
            const pt = prev ? (Date.parse(prev.file.modifiedTime) || 0) : -1;
            if (!prev) byName.set(f.name, { file: f, duplicates: 0 });
            else if (t > pt) byName.set(f.name, { file: f, duplicates: prev.duplicates + 1 });
            else prev.duplicates++;
        }
        const driveFiles = [...byName.values()];
        const driveNames = new Set(byName.keys());

        const syncPromises = driveFiles.map(async ({ file, duplicates }) => {
            try {
                const localMeta = this.getLocalFileMetadata(file.name);
                const driveTime = new Date(file.modifiedTime).getTime();
                const localTime = localMeta ? new Date(localMeta.modifiedTime).getTime() : 0;

                // Protect unsynced local edits (or legacy local copies newer than Drive).
                const localIsNewer = localMeta && (localMeta.dirty === true || (localMeta.dirty === undefined && localTime > driveTime));
                if (localIsNewer) {
                    return {
                        id: file.id,
                        name: file.name,
                        modifiedTime: localMeta.modifiedTime,
                        size: localMeta.content.length,
                        status: "synced_local_newer",
                        content: localMeta.content,
                        duplicates,
                    };
                }

                // Skip re-downloading completely unchanged files.
                const unchanged = localMeta && localMeta.dirty !== true
                    && ((localMeta.syncedModifiedTime && localMeta.syncedModifiedTime === file.modifiedTime)
                        || localMeta.modifiedTime === file.modifiedTime);
                if (unchanged) {
                    if (localMeta.driveId !== file.id || localMeta.syncedModifiedTime !== file.modifiedTime) {
                        this.saveLocalFile(file.name, localMeta.content, file.modifiedTime, {
                            driveId: file.id, syncedModifiedTime: file.modifiedTime, dirty: false
                        });
                    }
                    return {
                        id: file.id,
                        name: file.name,
                        modifiedTime: file.modifiedTime,
                        size: localMeta.content.length,
                        status: "synced",
                        content: localMeta.content,
                        duplicates,
                    };
                }

                // Cloud is newer (or file doesn't exist locally yet): download.
                const content = await this.getFileFromDrive(file.id);
                if (this.currentUserEmail !== syncEmail) return null;
                this.saveLocalFile(file.name, content, file.modifiedTime, {
                    driveId: file.id, syncedModifiedTime: file.modifiedTime, dirty: false
                });
                return {
                    id: file.id,
                    name: file.name,
                    modifiedTime: file.modifiedTime,
                    size: content.length,
                    status: "synced",
                    content: content,
                    duplicates,
                };
            } catch (err) {
                // Re-throw 401 so host.js's #withAuth can refresh the token and retry cleanly.
                if (err?.message === "401") throw err;
                console.error(`Failed to sync file ${file.name}:`, err);
                return {
                    id: file.id,
                    name: file.name,
                    modifiedTime: file.modifiedTime,
                    status: "error",
                    error: err.message
                };
            }
        });

        const results = (await Promise.all(syncPromises)).filter(Boolean);
        if (this.currentUserEmail !== syncEmail) return null;

        // Handle local files absent from Drive: distinguish offline-created files from remotely deleted ones.
        const localNames = this.listLocalFiles();
        for (const name of localNames) {
            if (driveNames.has(name)) continue;
            const localMeta = this.getLocalFileMetadata(name);
            if (!localMeta) continue;
            if (localMeta.driveId && localMeta.dirty !== true) {
                // Previously synced to Drive and unmodified locally -> deleted on another device.
                this.deleteLocalFile(name);
                continue;
            }
            // Created offline (no driveId), or has unsaved local edits after remote delete -> upload as new.
            if (localMeta.driveId) {
                this.saveLocalFile(name, localMeta.content, localMeta.modifiedTime, {
                    driveId: null, syncedModifiedTime: null, dirty: true
                });
            }
            results.push({
                id: null,
                name: name,
                modifiedTime: localMeta.modifiedTime,
                size: localMeta.content.length,
                status: "synced_local_newer",
                content: localMeta.content
            });
        }

        return results;
    },

    async saveToDrive(filename, content, existingFileId = null) {
        if (!this.accessToken) throw new Error("Not authorized for Google Drive.");

        const boundary = makeBoundary(content);
        const metadata = {
            'name': filename,
            'mimeType': 'text/plain'
        };

        const multipartRequestBody =
            `--${boundary}\r\n` +
            `Content-Type: application/json; charset=UTF-8\r\n\r\n` +
            `${JSON.stringify(metadata)}\r\n` +
            `--${boundary}\r\n` +
            `Content-Type: text/plain; charset=UTF-8\r\n\r\n` +
            `${content}\r\n` +
            `--${boundary}--`;

        const url = existingFileId
            ? `https://www.googleapis.com/upload/drive/v3/files/${existingFileId}?uploadType=multipart&fields=id,modifiedTime`
            : `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,modifiedTime`;

        const method = existingFileId ? 'PATCH' : 'POST';

        const response = await fetch(url, {
            method: method,
            headers: {
                'Authorization': `Bearer ${this.accessToken}`,
                'Content-Type': `multipart/related; boundary=${boundary}`
            },
            body: multipartRequestBody
        });

        if (!response.ok) {
            if (response.status === 401) throw new Error("401");
            throw new Error(`Drive API error: ${response.status}`);
        }
        return await response.json();
    },

    async deleteFromDrive(fileId) {
        if (!this.accessToken) throw new Error("Not authorized for Google Drive.");
        const response = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}`, {
            method: 'DELETE',
            headers: { 'Authorization': `Bearer ${this.accessToken}` }
        });

        if (!response.ok && response.status !== 204 && response.status !== 404) {
            if (response.status === 401) throw new Error("401");
            throw new Error(`Drive API delete error: ${response.status}`);
        }
    },

    async renameInDrive(fileId, newName) {
        if (!this.accessToken) throw new Error("Not authorized for Google Drive.");
        const response = await fetch(`https://www.googleapis.com/drive/v3/files/${fileId}?fields=id,modifiedTime`, {
            method: 'PATCH',
            headers: {
                'Authorization': `Bearer ${this.accessToken}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({ name: newName }) // Updates just the metadata name natively
        });

        if (!response.ok) {
            if (response.status === 401) throw new Error("401");
            throw new Error(`Drive API rename error: ${response.status}`);
        }
        return await response.json();
    },

    // --- Local File / State Management ---
    setUser(email) {
        this.currentUserEmail = email || "guest";
    },

    _getPrefix(email = this.currentUserEmail) {
        return `hledger_vfs_${email}_`;
    },

    cleanupDanglingFiles() {
        const prefix = this._getPrefix();
        const guestPrefix = this._getPrefix("guest");
        for (const k of lsKeys()) {
            if (k.startsWith("hledger_vfs_") && !k.startsWith(prefix) && !k.startsWith(guestPrefix)) {
                lsRemove(k);
            }
        }
    },

    clearUserFiles(email) {
        const prefix = this._getPrefix(email);
        for (const k of lsKeys()) {
            if (k.startsWith(prefix)) lsRemove(k);
        }
    },

    saveLocalFile(filename, content, forcedTime = null, meta = null) {
        const key = this._getPrefix() + filename;
        const prev = meta ? null : this.getLocalFileMetadata(filename);
        const data = {
            content: content,
            modifiedTime: forcedTime || new Date().toISOString(),
            driveId: meta && "driveId" in meta ? meta.driveId : (prev?.driveId ?? null),
            syncedModifiedTime: meta && "syncedModifiedTime" in meta ? meta.syncedModifiedTime : (prev?.syncedModifiedTime ?? null),
            dirty: meta && "dirty" in meta ? meta.dirty : true,
        };
        localStorage.setItem(key, JSON.stringify(data));
    },

    markLocalSynced(filename, driveId, driveModifiedTime = null) {
        const meta = this.getLocalFileMetadata(filename);
        if (!meta) return;
        const syncedTime = driveModifiedTime || meta.modifiedTime;
        lsSetSilent(this._getPrefix() + filename, JSON.stringify({
            content: meta.content,
            modifiedTime: syncedTime,
            driveId: driveId ?? meta.driveId ?? null,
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
            return { content: val, modifiedTime: new Date(0).toISOString(), driveId: null, syncedModifiedTime: null };
        } catch (e) {
            return { content: val, modifiedTime: new Date(0).toISOString(), driveId: null, syncedModifiedTime: null };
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
