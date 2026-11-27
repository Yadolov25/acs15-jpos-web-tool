/**
 * Byte / hex helpers. Everything here must be dependency free and browser+node compatible,
 * because the same modules are used by the UI and by the protocol test-suite.
 */

/** Uint8Array -> "AA 01 20 CB 2F" (uppercase, optional separator). */
export function toHex(bytes, sep = ' ') {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    if (i && sep) out += sep;
    out += (bytes[i] & 0xff).toString(16).padStart(2, '0').toUpperCase();
  }
  return out;
}

/** "AA0120CB2F" / "AA 01 20" -> Uint8Array */
export function fromHex(str) {
  const clean = String(str).replace(/[^0-9a-fA-F]/g, '');
  if (clean.length % 2) throw new Error('odd hex length');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
  return out;
}

/** ASCII/UTF-8 encode (Java used the platform charset; ASCII passwords behave identically). */
export function asciiBytes(str) {
  const bytes = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) bytes[i] = str.charCodeAt(i) & 0xff;
  return bytes;
}

/** Printable ASCII view, non printables replaced with '.'. */
export function toAscii(bytes) {
  let out = '';
  for (const b of bytes) out += b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.';
  return out;
}

export function concatBytes(...parts) {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** 32-bit big endian (same as IntegerToByteUtil.intToByteArray2). */
export function u32be(value) {
  const v = value >>> 0;
  return new Uint8Array([(v >>> 24) & 0xff, (v >>> 16) & 0xff, (v >>> 8) & 0xff, v & 0xff]);
}

export function u32beFrom(bytes, offset) {
  return ((bytes[offset] & 0xff) << 24) |
    ((bytes[offset + 1] & 0xff) << 16) |
    ((bytes[offset + 2] & 0xff) << 8) |
    (bytes[offset + 3] & 0xff);
}

/** Absolute file size formatter (mirrors NumberUtils.formatFileSize). */
export function formatFileSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${Math.round(bytes / (1024 * 1024))} MB`;
  return `${Math.round(bytes / (1024 * 1024 * 1024))} GB`;
}

/** Trim useless trailing zeros: 100.10 -> "100.1", 25.00 -> "25". */
export function trimZeros(text) {
  if (!text.includes('.')) return text;
  return text.replace(/0+$/, '').replace(/\.$/, '');
}
