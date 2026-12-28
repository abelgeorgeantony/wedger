/* zip.js — minimal, zero-dependency PKZIP writer and reader (Store & Deflate).
 *
 * Used by Settings (backup download & restore) and Import file (.zip drop).
 * Pure ES module: works in browsers and Node 20+.
 */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(bytes) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

/** Creates an uncompressed (method 0) UTF-8 PKZIP archive. entries: [{ name, data: Uint8Array }] */
export function makeZip(entries, now = new Date()) {
  const enc = new TextEncoder();
  const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
  const date = ((Math.max(1980, now.getFullYear()) - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
  const parts = [], central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const nameBytes = enc.encode(name), crc = crc32(data);
    const local = new DataView(new ArrayBuffer(30));
    local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true);   // 0x0800: UTF-8 names
    local.setUint16(10, time, true); local.setUint16(12, date, true);
    local.setUint32(14, crc, true); local.setUint32(18, data.length, true); local.setUint32(22, data.length, true);
    local.setUint16(26, nameBytes.length, true);
    parts.push(new Uint8Array(local.buffer), nameBytes, data);

    const entry = new DataView(new ArrayBuffer(46));
    entry.setUint32(0, 0x02014b50, true); entry.setUint16(4, 20, true); entry.setUint16(6, 20, true); entry.setUint16(8, 0x0800, true);
    entry.setUint16(12, time, true); entry.setUint16(14, date, true);
    entry.setUint32(16, crc, true); entry.setUint32(20, data.length, true); entry.setUint32(24, data.length, true);
    entry.setUint16(28, nameBytes.length, true); entry.setUint32(42, offset, true);
    central.push(new Uint8Array(entry.buffer), nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
  end.setUint32(12, centralSize, true); end.setUint32(16, offset, true);
  const all = [...parts, ...central, new Uint8Array(end.buffer)];
  const out = new Uint8Array(all.reduce((n, c) => n + c.length, 0));
  let at = 0;
  for (const c of all) { out.set(c, at); at += c.length; }
  return out;
}

async function inflateRaw(compressed, maxBytes) {
  if (typeof DecompressionStream !== "function") {
    throw new Error("This browser cannot decompress deflated .zip entries.");
  }
  const ds = new DecompressionStream("deflate-raw");
  const writer = ds.writable.getWriter();
  const writePromise = writer.write(compressed).then(() => writer.close());
  const reader = ds.readable.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("A file inside this .zip archive is too large to import.");
      }
      chunks.push(value);
    }
    await writePromise;
  } catch (err) {
    writePromise.catch(() => {});
    throw err;
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) { out.set(c, pos); pos += c.byteLength; }
  return out;
}

function isJunkEntry(path) {
  const norm = path.replaceAll("\\", "/");
  if (!norm || norm.endsWith("/")) return true;
  if (norm.startsWith("__MACOSX/") || norm.includes("/__MACOSX/")) return true;
  const base = norm.split("/").pop();
  return !base || base === ".DS_Store" || base.toLowerCase() === "thumbs.db" || base.startsWith("._");
}

function findEocd(bytes, dv) {
  const minPos = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minPos; i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      const commentLen = dv.getUint16(i + 20, true);
      if (i + 22 + commentLen === bytes.length) return i;
    }
  }
  return -1;
}

/**
 * Reads files from a PKZIP archive (supports stored method 0 and deflated method 8).
 * Skips directories and macOS/Windows metadata files, verifies CRC-32, and enforces size limits.
 * Returns [{ path, name, data: Uint8Array }].
 */
export async function readZip(input, { maxEntryBytes = 5 * 1024 * 1024, maxTotalBytes = 15 * 1024 * 1024 } = {}) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 22) throw new Error("This file doesn't look like a valid .zip archive.");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findEocd(bytes, dv);
  if (eocd < 0) throw new Error("This file doesn't look like a valid .zip archive.");

  const entryCount = dv.getUint16(eocd + 10, true);
  const cdSize = dv.getUint32(eocd + 12, true);
  const cdOffset = dv.getUint32(eocd + 16, true);
  if (entryCount === 0xFFFF || cdSize === 0xFFFFFFFF || cdOffset === 0xFFFFFFFF) {
    throw new Error("ZIP64 archives aren't supported.");
  }
  if (cdOffset + cdSize > bytes.byteLength) {
    throw new Error("This .zip archive is truncated or corrupted.");
  }

  const dec = new TextDecoder("utf-8", { fatal: false });
  const entries = [];
  let cursor = cdOffset;
  let totalOut = 0;

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > cdOffset + cdSize || dv.getUint32(cursor, true) !== 0x02014b50) {
      throw new Error("This .zip archive has a corrupted directory header.");
    }
    const flags = dv.getUint16(cursor + 8, true);
    const method = dv.getUint16(cursor + 10, true);
    const expectedCrc = dv.getUint32(cursor + 16, true);
    const compSize = dv.getUint32(cursor + 20, true);
    const uncompSize = dv.getUint32(cursor + 24, true);
    const nameLen = dv.getUint16(cursor + 28, true);
    const extraLen = dv.getUint16(cursor + 30, true);
    const commentLen = dv.getUint16(cursor + 32, true);
    const localOffset = dv.getUint32(cursor + 42, true);

    const pathStart = cursor + 46;
    const pathEnd = pathStart + nameLen;
    if (pathEnd + extraLen + commentLen > cdOffset + cdSize) {
      throw new Error("This .zip archive is truncated.");
    }
    const rawPath = dec.decode(bytes.subarray(pathStart, pathEnd));
    cursor = pathEnd + extraLen + commentLen;

    if (isJunkEntry(rawPath)) continue;
    if (flags & 1) throw new Error(`“${rawPath}” is password-protected; encrypted .zip files aren't supported.`);
    if (method === 0 && compSize !== uncompSize) {
      throw new Error(`Corrupted size header for “${rawPath}”.`);
    }
    if (uncompSize > maxEntryBytes || totalOut + uncompSize > maxTotalBytes) {
      throw new Error(`“${rawPath}” is too large for browser storage.`);
    }
    if (method === 0 && (compSize > maxEntryBytes || totalOut + compSize > maxTotalBytes)) {
      throw new Error(`“${rawPath}” is too large for browser storage.`);
    }
    if (localOffset + 30 > bytes.byteLength || dv.getUint32(localOffset, true) !== 0x04034b50) {
      throw new Error(`Corrupted header for “${rawPath}”.`);
    }
    const lNameLen = dv.getUint16(localOffset + 26, true);
    const lExtraLen = dv.getUint16(localOffset + 28, true);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > bytes.byteLength) {
      throw new Error(`Truncated data for “${rawPath}”.`);
    }

    const compressed = bytes.subarray(dataStart, dataEnd);
    let data;
    if (method === 0) {
      data = compressed.slice();
    } else if (method === 8) {
      data = await inflateRaw(compressed, Math.min(maxEntryBytes, maxTotalBytes - totalOut));
    } else {
      throw new Error(`Unsupported .zip compression method (${method}) for “${rawPath}”.`);
    }

    if (data.byteLength > maxEntryBytes || totalOut + data.byteLength > maxTotalBytes) {
      throw new Error(`“${rawPath}” is too large for browser storage.`);
    }
    if (data.byteLength !== uncompSize) {
      throw new Error(`Corrupted size header for “${rawPath}”.`);
    }
    if (crc32(data) !== expectedCrc) {
      throw new Error(`Checksum mismatch for “${rawPath}” — the archive may be damaged.`);
    }
    totalOut += data.byteLength;
    const normPath = rawPath.replaceAll("\\", "/");
    const baseName = normPath.split("/").pop();
    entries.push({ path: normPath, name: baseName, data });
  }

  return entries;
}
