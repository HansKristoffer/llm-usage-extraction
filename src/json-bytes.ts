/**
 * Zero-allocation byte-level JSON helpers for the high-throughput JSONL parsers.
 *
 * Every function is strict: any escape sequence, non-ASCII character in an extracted
 * identifier, non-integer number, or unexpected syntax returns a sentinel (`-1` or `NaN`)
 * so the caller falls back to `TextDecoder` + `JSON.parse`.
 */

const DAYS_IN_MONTH = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Check whether `buf[pos .. pos + text.length)` equals ASCII `text`. */
export function matchAscii(buf: Buffer, pos: number, end: number, text: string): boolean {
  const len = text.length;
  if (pos + len > end) return false;
  for (let i = 0; i < len; i++) {
    if (buf[pos + i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

/** Check whether ASCII `buf[start..end)` equals `str` without allocating a string. */
export function equalsAscii(buf: Buffer, start: number, end: number, str: string): boolean {
  const len = end - start;
  if (len !== str.length) return false;
  for (let i = 0; i < len; i++) {
    if (buf[start + i] !== str.charCodeAt(i)) return false;
  }
  return true;
}

/** Updated by `parseNonNegInt` to the byte index immediately following the parsed integer. */
export let intEndPos = 0;

/**
 * Parse a non-negative JSON integer starting at `pos`, updating `intEndPos`.
 * Returns `-1` on floats, negative numbers, scientific notation, or invalid syntax so
 * the caller can fall back to `JSON.parse`.
 */
export function parseNonNegInt(buf: Buffer, pos: number, end: number): number {
  if (pos >= end) return -1;
  const b0 = buf[pos]!;
  if (b0 < 0x30 || b0 > 0x39) return -1;
  if (b0 === 0x30) {
    const next = pos + 1;
    if (next < end) {
      const c = buf[next]!;
      if (c === 0x2e || c === 0x65 || c === 0x45 || (c >= 0x30 && c <= 0x39)) return -1;
    }
    intEndPos = next;
    return 0;
  }
  let val = b0 - 0x30;
  let i = pos + 1;
  while (i < end) {
    const c = buf[i]!;
    if (c >= 0x30 && c <= 0x39) {
      val = val * 10 + (c - 0x30);
      i++;
    } else if (c === 0x2e || c === 0x65 || c === 0x45) {
      return -1;
    } else {
      break;
    }
  }
  if (!Number.isSafeInteger(val)) return -1;
  intEndPos = i;
  return val;
}

/**
 * Given `buf[quotePos] === '"'`, return the index of the closing `"` if the string is pure
 * unescaped ASCII (`0x20..0x7e`, no `\` or control chars). Returns `-1` otherwise so the
 * caller can fall back to `JSON.parse`.
 */
export function findSimpleAsciiStringEnd(buf: Buffer, quotePos: number, end: number): number {
  if (quotePos >= end || buf[quotePos] !== 0x22) return -1;
  for (let i = quotePos + 1; i < end; i++) {
    const b = buf[i]!;
    if (b === 0x22) return i;
    if (b === 0x5c || b < 0x20 || b >= 0x80) return -1;
  }
  return -1;
}

/**
 * Given `buf[quotePos] === '"'`, return the index right AFTER the closing `"`, handling
 * backslash escapes. Uses SIMD `Buffer.indexOf(0x22)` so skipping multi-KB ignored string
 * values runs at memory bandwidth instead of a byte-by-byte JS loop.
 */
export function skipJsonString(buf: Buffer, quotePos: number, end: number): number {
  if (quotePos >= end || buf[quotePos] !== 0x22) return -1;
  const contentStart = quotePos + 1;
  let i = contentStart;
  while (i < end) {
    const q = buf.indexOf(0x22, i);
    if (q === -1 || q >= end) return -1;
    let bs = 0;
    for (let k = q - 1; k >= contentStart && buf[k] === 0x5c; k--) bs++;
    if ((bs & 1) === 0) return q + 1;
    i = q + 1;
  }
  return -1;
}

/**
 * Skip one JSON value starting at `pos` (assuming compact JSON with no leading whitespace).
 * Returns the index immediately after the value, or `-1` on invalid syntax.
 */
export function skipJsonValue(buf: Buffer, pos: number, end: number): number {
  if (pos >= end) return -1;
  const b = buf[pos]!;
  if (b === 0x22) return skipJsonString(buf, pos, end);
  if (b === 0x7b || b === 0x5b) {
    let depth = 1;
    for (let i = pos + 1; i < end; i++) {
      const c = buf[i]!;
      if (c === 0x22) {
        const after = skipJsonString(buf, i, end);
        if (after === -1) return -1;
        i = after - 1;
      } else if (c === 0x7b || c === 0x5b) {
        depth++;
      } else if (c === 0x7d || c === 0x5d) {
        depth--;
        if (depth === 0) return i + 1;
      }
    }
    return -1;
  }
  if (b === 0x74) return matchAscii(buf, pos, end, "true") ? pos + 4 : -1;
  if (b === 0x66) return matchAscii(buf, pos, end, "false") ? pos + 5 : -1;
  if (b === 0x6e) return matchAscii(buf, pos, end, "null") ? pos + 4 : -1;
  if (b === 0x2d || (b >= 0x30 && b <= 0x39)) {
    let i = pos + 1;
    while (i < end) {
      const c = buf[i]!;
      if ((c >= 0x30 && c <= 0x39) || c === 0x2e || c === 0x65 || c === 0x45 || c === 0x2b || c === 0x2d) {
        i++;
      } else {
        break;
      }
    }
    return i;
  }
  return -1;
}

/**
 * Fast pure-integer parser for UTC ISO-8601 timestamps `YYYY-MM-DDTHH:MM:SS(.frac)?Z`
 * directly from raw bytes, with zero allocations. Returns `NaN` for any other format so
 * the caller can fall back to `Date.parse`.
 */
export function parseIsoUtcMs(buf: Buffer, start: number, end: number): number {
  const len = end - start;
  if (len < 20 || buf[end - 1] !== 0x5a /* 'Z' */) return Number.NaN;
  if (
    buf[start + 4] !== 0x2d ||
    buf[start + 7] !== 0x2d ||
    buf[start + 10] !== 0x54 ||
    buf[start + 13] !== 0x3a ||
    buf[start + 16] !== 0x3a
  ) {
    return Number.NaN;
  }
  const d0 = buf[start]! - 0x30;
  const d1 = buf[start + 1]! - 0x30;
  const d2 = buf[start + 2]! - 0x30;
  const d3 = buf[start + 3]! - 0x30;
  const m0 = buf[start + 5]! - 0x30;
  const m1 = buf[start + 6]! - 0x30;
  const dy0 = buf[start + 8]! - 0x30;
  const dy1 = buf[start + 9]! - 0x30;
  const h0 = buf[start + 11]! - 0x30;
  const h1 = buf[start + 12]! - 0x30;
  const mn0 = buf[start + 14]! - 0x30;
  const mn1 = buf[start + 15]! - 0x30;
  const s0 = buf[start + 17]! - 0x30;
  const s1 = buf[start + 18]! - 0x30;
  if (
    (d0 | d1 | d2 | d3 | m0 | m1 | dy0 | dy1 | h0 | h1 | mn0 | mn1 | s0 | s1) < 0 ||
    d0 > 9 ||
    d1 > 9 ||
    d2 > 9 ||
    d3 > 9 ||
    m0 > 9 ||
    m1 > 9 ||
    dy0 > 9 ||
    dy1 > 9 ||
    h0 > 9 ||
    h1 > 9 ||
    mn0 > 9 ||
    mn1 > 9 ||
    s0 > 9 ||
    s1 > 9
  ) {
    return Number.NaN;
  }

  const year = d0 * 1000 + d1 * 100 + d2 * 10 + d3;
  const month = m0 * 10 + m1;
  const day = dy0 * 10 + dy1;
  const hour = h0 * 10 + h1;
  const minute = mn0 * 10 + mn1;
  const second = s0 * 10 + s1;

  if (month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) return Number.NaN;
  const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 && isLeap ? 29 : DAYS_IN_MONTH[month]!;
  if (day < 1 || day > maxDay) return Number.NaN;

  let ms = 0;
  if (len > 20) {
    if (buf[start + 19] !== 0x2e /* '.' */) return Number.NaN;
    const fracLen = len - 21;
    if (fracLen < 1) return Number.NaN;
    let mult = 100;
    for (let i = 0; i < fracLen; i++) {
      const f = buf[start + 20 + i]! - 0x30;
      if (f < 0 || f > 9) return Number.NaN;
      if (mult >= 1) {
        ms += f * mult;
        mult = Math.trunc(mult / 10);
      }
    }
  }

  // Howard Hinnant's exact civil-to-days algorithm (days since 1970-01-01).
  const y0 = month <= 2 ? year - 1 : year;
  const era = Math.floor(y0 / 400);
  const yoe = y0 - era * 400;
  const doy = Math.floor((153 * (month + (month > 2 ? -3 : 9)) + 2) / 5) + day - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  const days = era * 146097 + doe - 719468;
  return (((days * 24 + hour) * 60 + minute) * 60 + second) * 1000 + ms;
}
