/* record-identity.js — how a record in a journal, timeclock or timedot file is recognised again.
 *
 * Pure: no DOM, no storage, no engine calls. Shared by everything that must find "the same record" after a file's
 * text changed: the three viewers (to highlight a record they were sent to) and the Activity page (which sends them).
 * It depends on nothing Activity-specific, so no viewer has to load the Activity model to use it.
 *
 *   textRev          a short fingerprint of a file's text; a locator carries the one it was read from
 *   journalMatchKey  what a journal transaction says, as one string
 *   sessionMatchKey  what a timeclock session says
 *   postingMatchKey  what a timedot posting (and the day it sits under) says
 */

/**
 * A short fingerprint of a file's text. A locator carries the fingerprint of the text it was read from; a view that
 * holds different text knows the locator is stale (line numbers and ids belong to ONE text). Two independent 32-bit
 * hashes plus the length: collisions are not a practical concern for editing a personal file.
 */
export function textRev(text) {
  const s = String(text ?? "");
  let a = 0x811c9dc5, b = 5381;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = (Math.imul(b, 33) + c) | 0;
  }
  return `${s.length.toString(36)}.${(a >>> 0).toString(36)}.${(b >>> 0).toString(36)}`;
}

/** What a journal transaction says, as one string: how it is recognised again after the file's text changed. */
export const journalMatchKey = (t) => String(t.rawText ?? "").replace(/\s+$/, "")
  || `${t.date ?? ""}|${t.description ?? ""}|${(t.postings ?? []).map((p) => `${p.account ?? ""}=${p.amount == null ? "" : p.amount}`).join("|")}`;

/** How a timeclock session is recognised again after the file's text changed. */
export const sessionMatchKey = (s) => `${s.account}|${s.start.wall}|${s.end ? s.end.wall : ""}|${s.description}|${s.status}`;

/** How a timedot posting is recognised again after the file's text changed. */
export const postingMatchKey = (p, day) => `${day?.date ?? day?.dateText ?? ""}|${p.account}|${p.raw}|${p.comment}`;
