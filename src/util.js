import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { TextDecoder } from 'node:util';

export const TOOL_RESULT_LIMIT = 256 * 1024;

const ZSTD_MAGIC = 0xfd2fb528;

/** Return the structurally complete zstd frame ranges of a (possibly multi-frame) buffer. */
export function scanZstdFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    const start = offset;
    if (buffer.length - offset < 4) break;
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) {
      throw new Error(`invalid zstd frame magic at byte ${offset}`);
    }
    offset += 4;
    if (offset === buffer.length) break;
    const descriptor = buffer.readUInt8(offset);
    offset += 1;
    const contentSizeFlag = descriptor >>> 6;
    const singleSegment = (descriptor & 0x20) !== 0;
    const checksum = (descriptor & 0x04) !== 0;
    const dictionaryFlag = descriptor & 0x03;
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
    offset += (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
    for (;;) {
      if (buffer.length - offset < 3) { offset = buffer.length; break; }
      const blockHeader = buffer.readUIntLE(offset, 3);
      offset += 3;
      const lastBlock = (blockHeader & 1) !== 0;
      const blockType = (blockHeader >>> 1) & 0x03;
      const blockSize = blockHeader >>> 3;
      offset += blockType === 0x01 ? 1 : blockSize;
      if (lastBlock) break;
    }
    if (offset > buffer.length) { offset = buffer.length; break; }
    if (checksum) offset += 4;
    if (offset > buffer.length) break;
    frames.push({ start, end: offset });
  }
  return frames;
}

/** Decompress a zstd artifact (supports concatenated frames as written by dsh). */
export function decompressZstd(buffer) {
  if (buffer.length >= 4 && buffer.readUInt32LE(0) === ZSTD_MAGIC) {
    const frames = scanZstdFrames(buffer);
    if (frames.length <= 1) return zlib.zstdDecompressSync(buffer);
    return Buffer.concat(frames.map((f) => zlib.zstdDecompressSync(buffer.subarray(f.start, f.end))));
  }
  try {
    return zlib.zstdDecompressSync(buffer);
  } catch {
    // Some single zstd payloads begin with a skippable frame / no magic header.
    return Buffer.concat([zlib.zstdDecompressSync(buffer)]);
  }
}

/** Read text from a plain or .zst / zstd-compressed file. */
export function readMaybeZstd(file) {
  const buffer = fs.readFileSync(file);
  if (file.endsWith('.zst') || file.endsWith('.zstd') ||
      (buffer.length >= 4 && buffer.readUInt32LE(0) === ZSTD_MAGIC)) {
    return decompressZstd(buffer).toString('utf8');
  }
  return buffer.toString('utf8');
}

export function readText(file) {
  return fs.readFileSync(file, 'utf8');
}

/**
 * Parse JSONL text tolerantly: blank and torn/corrupt lines are skipped and counted.
 * @returns {{records: object[], badLines: number, totalLines: number}}
 */
export function parseJsonlText(text) {
  const records = [];
  let badLines = 0;
  let totalLines = 0;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    totalLines += 1;
    try {
      records.push(JSON.parse(line));
    } catch {
      badLines += 1;
    }
  }
  return { records, badLines, totalLines };
}

export function parseJsonlFile(file) {
  return parseJsonlText(readMaybeZstd(file));
}

/** Parse a JSON document, throwing a clear error with the file name on failure. */
export function readJson(file) {
  const text = readMaybeZstd(file);
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`invalid JSON in ${path.basename(file)}: ${err.message}`);
  }
}

/** Recursively walk a directory, returning files matching predicate. Missing dirs yield []. */
export function walkFiles(root, predicate, { maxDepth = 12 } = {}) {
  const out = [];
  const visit = (dir, depth) => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full, depth + 1);
      else if (entry.isFile() && predicate(full, entry.name)) out.push(full);
    }
  };
  visit(root, 0);
  return out;
}

export function listDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

export function exists(file) {
  try {
    return fs.existsSync(file);
  } catch {
    return false;
  }
}

export function statSafe(file) {
  try {
    return fs.statSync(file, { bigint: true });
  } catch {
    return null;
  }
}

export function mtimeMs(file) {
  const st = statSafe(file);
  return st ? Number(st.mtimeMs) : Date.now();
}

/** Convert assorted timestamp representations to epoch milliseconds. */
export function toMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'bigint') return Number(value);
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value === 0) return null;
    return Math.trunc(normalizeEpochNumber(value));
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
      return toMs(Number(trimmed));
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function normalizeEpochNumber(value) {
  const abs = Math.abs(value);
  if (abs < 1e11) return value * 1000; // seconds (incl. float seconds)
  if (abs < 1e14) return value; // milliseconds
  if (abs < 1e17) return value / 1000; // microseconds
  return value / 1e6; // nanoseconds
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: true });

function bytesView(value) {
  if (Buffer.isBuffer(value)) return value;
  if (ArrayBuffer.isView(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (value instanceof ArrayBuffer) return Buffer.from(value);
  return null;
}

function isByteValue(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255;
}

function byteListLength(value) {
  if (!Array.isArray(value)) return null;
  for (const entry of value) {
    if (!isByteValue(entry)) return null;
  }
  return value.length;
}

const JSON_BINARY_TAGS = new Set(['buffer', 'uint8array', 'uint8clampedarray', 'arraybuffer', 'arraybufferview']);

function base64ByteLength(text) {
  if (typeof text !== 'string') return null;
  const compact = text.replace(/\s+/g, '');
  if (!compact) return 0;
  if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(compact)) return null;
  return Buffer.byteLength(compact, 'base64');
}

/** Recognize JSON-deserialized binary shapes: {type:'Buffer', data:[...]}, Uint8Array numeric keys, etc. */
export function jsonBinaryByteLength(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  if (bytesView(value)) return null;
  const tag = typeof value.type === 'string'
    ? value.type
    : (typeof value.dataType === 'string' ? value.dataType : null);
  if (tag !== null && JSON_BINARY_TAGS.has(tag.toLowerCase())) {
    const data = value.data ?? value.bytes ?? value.value ?? value.values;
    if (data !== undefined && data !== null && data !== value) {
      const listLength = byteListLength(data);
      if (listLength !== null) return listLength;
      if (typeof data === 'string') {
        const decodedLength = base64ByteLength(data);
        if (decodedLength !== null) return decodedLength;
      }
      const nested = jsonBinaryByteLength(data);
      if (nested !== null) return nested;
    }
    const declared = value.byteLength ?? value.length;
    if (typeof declared === 'number' && Number.isFinite(declared) && declared >= 0) return Math.trunc(declared);
    return null;
  }
  // JSON.stringify(new Uint8Array([1, 2, 3])) produces {"0":1,"1":2,"2":3}.
  const keys = Object.keys(value);
  if (keys.length === 0) return null;
  let maxIndex = -1;
  let count = 0;
  let declaredLength = null;
  for (const key of keys) {
    const entry = value[key];
    if (key === 'length' && typeof entry === 'number' && Number.isInteger(entry) && entry >= 0) {
      declaredLength = entry;
      continue;
    }
    if (!/^(?:0|[1-9]\d*)$/.test(key)) return null;
    if (!isByteValue(entry)) return null;
    const index = Number(key);
    if (index > maxIndex) maxIndex = index;
    count += 1;
  }
  if (count === 0 || maxIndex + 1 !== count) return null;
  if (declaredLength !== null && declaredLength !== count) return null;
  return count;
}

/** Byte length for real binary values or their JSON-deserialized representations. */
export function binaryByteLength(value) {
  const buf = bytesView(value);
  if (buf) return buf.length;
  return jsonBinaryByteLength(value);
}

/** Decode bytes as UTF-8 text, or return <binary N bytes> when they are not readable text. */
export function textFromBytes(value) {
  const buf = bytesView(value);
  if (buf) {
    if (buf.length === 0) return '';
    try {
      const text = utf8Decoder.decode(buf);
      if (buf.includes(0)) return binaryPlaceholder(buf.length);
      let controls = 0;
      for (let i = 0; i < text.length; i += 1) {
        const code = text.charCodeAt(i);
        if (code < 32 && code !== 9 && code !== 10 && code !== 13) controls += 1;
      }
      if (controls > Math.max(2, text.length * 0.05)) return binaryPlaceholder(buf.length);
      return text;
    } catch {
      return binaryPlaceholder(buf.length);
    }
  }
  const jsonLength = jsonBinaryByteLength(value);
  if (jsonLength !== null) return binaryPlaceholder(jsonLength);
  return null;
}

/** Join text from common content shapes (string, buffer, or content block array). */
export function contentText(content) {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  const decoded = textFromBytes(content);
  if (decoded !== null) return decoded;
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (item === null || item === undefined) continue;
      if (typeof item === 'string') {
        parts.push(item);
        continue;
      }
      const itemDecoded = textFromBytes(item);
      if (itemDecoded !== null) {
        parts.push(itemDecoded);
        continue;
      }
      if (typeof item !== 'object') continue;
      const type = item.type;
      if (type === 'text' || type === 'input_text' || type === 'output_text') {
        if (typeof item.text === 'string') parts.push(item.text);
      } else if (type === 'image' || type === 'input_image' || type === 'image_url' || type === 'imageUrl') {
        parts.push('<image omitted>');
      } else if (type === 'binary' || type === 'file_binary') {
        const data = item.data ?? item.bytes ?? item.buffer ?? item.value;
        const byteCount = binaryByteLength(data);
        if (byteCount !== null) parts.push(binaryPlaceholder(byteCount));
        else if (typeof data === 'string' && data.length > 0) parts.push(binaryPlaceholder(Buffer.byteLength(data, 'base64')));
        else parts.push(binaryPlaceholder(0));
      } else if (typeof item.Text === 'string') {
        parts.push(item.Text);
      } else if (typeof item.text === 'string' && type === undefined) {
        parts.push(item.text);
      } else if (item.content !== undefined) {
        const nested = contentText(item.content);
        if (nested) parts.push(nested);
      }
    }
    return parts.join('\n');
  }
  if (typeof content === 'object') {
    if (content.type === 'image' || content.type === 'input_image' || content.type === 'image_url') return '<image omitted>';
    if (content.type === 'binary' || content.type === 'file_binary') {
      const data = content.data ?? content.bytes ?? content.buffer ?? content.value;
      const byteCount = binaryByteLength(data);
      if (byteCount !== null) return binaryPlaceholder(byteCount);
      if (typeof data === 'string' && data.length > 0) return binaryPlaceholder(Buffer.byteLength(data, 'base64'));
      return binaryPlaceholder(0);
    }
    if (typeof content.text === 'string') return content.text;
    if (typeof content.Text === 'string') return content.Text;
    if ('content' in content) return contentText(content.content);
  }
  return '';
}

export function contentBlocks(content) {
  if (Array.isArray(content)) return content.filter((b) => b && typeof b === 'object');
  return [];
}

const IMAGE_ARG_KEY = /^(image|images|screenshot|screenshots|image_?data|image_?base64|data_?url|image_?url|photo|picture|screen)$/i;
const RAW_BASE64 = /^[A-Za-z0-9+/=\s]+$/;

function normalizeJsonValue(value, seen, key = '') {
  if (typeof value === 'string' && key && IMAGE_ARG_KEY.test(key) && value.length >= 64
      && !value.startsWith('data:') && RAW_BASE64.test(value)) {
    return '<image omitted>';
  }
  const decoded = textFromBytes(value);
  if (decoded !== null) return decoded;
  if (value === null || typeof value !== 'object') return value;
  if (seen.has(value)) return '[Circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) return value.map((entry) => normalizeJsonValue(entry, seen, ''));
    const out = {};
    for (const [entryKey, entry] of Object.entries(value)) out[entryKey] = normalizeJsonValue(entry, seen, entryKey);
    return out;
  } finally {
    seen.delete(value);
  }
}

/** Normalize tool arguments to stored text: strings stay verbatim, objects pretty-printed; binary becomes a placeholder. */
export function argsToText(args) {
  if (args === null || args === undefined) return '';
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(normalizeJsonValue(args, new Set()), null, 2);
  } catch {
    return String(args);
  }
}

const DATA_URI_RE = /data:[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+(?:;[a-zA-Z0-9=.+-]+)*;base64,[A-Za-z0-9+/=_-]+|data:;base64,[A-Za-z0-9+/=_-]+/g;
const BARE_BASE64_IMAGE_RE = /(?:iVBORw0KGgo|\/9j\/|R0lGODlh|R0lGOD|UklGR)[A-Za-z0-9+/=]{40,}/g;
const JSON_BINARY_ARRAY_RE = /\{\s*"type"\s*:\s*"(?:Buffer|Uint8Array|Uint8ClampedArray|ArrayBuffer)"\s*,\s*"data"\s*:\s*\[([0-9\s,]*)\]\s*\}|\{\s*"data"\s*:\s*\[([0-9\s,]*)\]\s*,\s*"type"\s*:\s*"(?:Buffer|Uint8Array|Uint8ClampedArray|ArrayBuffer)"\s*\}/gi;
const JSON_BINARY_BASE64_RE = /\{\s*"type"\s*:\s*"(?:Buffer|Uint8Array|Uint8ClampedArray|ArrayBuffer)"\s*,\s*"data"\s*:\s*"([A-Za-z0-9+/=_-]*)"\s*\}/gi;

/** Replace inline base64 / data-URI images and JSON-serialized byte arrays with placeholders. */
export function sanitizeContent(text) {
  if (typeof text !== 'string' || !text) return '';
  let clean = text.replace(DATA_URI_RE, '<image omitted>').replace(BARE_BASE64_IMAGE_RE, '<image omitted>');
  clean = clean.replace(JSON_BINARY_ARRAY_RE, (match, typeFirst, dataFirst) => {
    const inner = (typeFirst !== undefined ? typeFirst : dataFirst).trim();
    if (!inner) return binaryPlaceholder(0);
    const parts = inner.split(',').map((part) => part.trim());
    for (const part of parts) {
      if (!/^\d{1,3}$/.test(part)) return match;
      if (Number(part) > 255) return match;
    }
    return binaryPlaceholder(parts.length);
  });
  clean = clean.replace(JSON_BINARY_BASE64_RE, (match, data) => {
    const length = base64ByteLength(data);
    if (length === null || data === '') return match;
    return binaryPlaceholder(length);
  });
  return clean;
}

/** Sanitize tool arguments exactly like tool result/message text (roles: data URI/base64 + binary). */
export function sanitizeToolArgs(args) {
  const text = typeof args === 'string' ? args : argsToText(args);
  return sanitizeContent(text);
}

/** Sanitize and cap a tool result at 256 KB per plan §4.1. */
export function sanitizeToolResult(text) {
  const clean = sanitizeContent(text);
  if (clean.length <= TOOL_RESULT_LIMIT) return clean;
  const original = clean.length;
  return `${clean.slice(0, TOOL_RESULT_LIMIT)}\n[truncated: original ${original} chars]`;
}

export function binaryPlaceholder(bytes) {
  return `<binary ${bytes} bytes>`;
}

export function pad2(n) {
  return String(n).padStart(2, '0');
}

/** Local date as YYYY-MM-DD. */
export function localDate(ts) {
  const d = new Date(Number(ts) || 0);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function localMonth(ts) {
  const d = new Date(Number(ts) || 0);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

/** Local datetime as YYYY-MM-DD HH:mm:ss. */
export function localTimestamp(ts) {
  const d = new Date(Number(ts) || 0);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** Local ISO-8601 string with numeric offset, e.g. 2026-12-19T15:30:00+08:00. */
export function isoLocal(ts) {
  const d = new Date(Number(ts) || 0);
  const offsetMin = -d.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  return `${localTimestamp(ts).replace(' ', 'T')}${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
}

/** Parse a YYYY-MM-DD local date string into start/end epoch ms. */
export function localDateBounds(dateStr, endOfDay = false) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || '').trim());
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  return endOfDay
    ? new Date(y, mo - 1, d, 23, 59, 59, 999).getTime()
    : new Date(y, mo - 1, d, 0, 0, 0, 0).getTime();
}

/** Filesystem-safe file stem for a native session id (adds a stable hash when truncated/rewritten). */
export function safeFileName(id, fallback = 'session') {
  const raw = String(id ?? '').trim();
  if (!raw) return fallback;
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_');
  const limited = cleaned.slice(0, 160);
  if (limited === raw) return limited;
  return `${limited || fallback}-${shortHash(raw)}`;
}

export function shortHash(text) {
  let h = 5381;
  for (let i = 0; i < text.length; i += 1) {
    h = ((h << 5) + h + text.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(16).padStart(8, '0');
}

export function toInt(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

export function nonNeg(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}
