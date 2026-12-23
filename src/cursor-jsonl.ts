import { basename, dirname } from "node:path";
import { CURSOR_LOCAL_FALLBACK_MODEL } from "./cursor-local.ts";
import { findSimpleAsciiStringEnd, matchAscii, skipJsonValue } from "./json-bytes.ts";
import { scanFileLines } from "./read-slice.ts";
import type { MessageType, TokenEvent } from "./types.ts";

export interface ParseCursorTranscriptOptions {
  path: string;
  byteOffset: number;
  /** File mtime used as event timestamp for newly read lines. */
  fileMtimeMs: number;
  /** Absolute 0-based line index already ingested from this file. */
  startingLineIndex?: number;
}

export interface ParseCursorTranscriptResult {
  events: TokenEvent[];
  newOffset: number;
  seenDedupKeys: string[];
  /** Next absolute line index after this parse (persist in FileState). */
  nextLineIndex: number;
  oversizeSkipped?: number;
}

interface TranscriptContentPart {
  type?: string;
  text?: string;
}

interface TranscriptLine {
  role?: string;
  message?: {
    content?: TranscriptContentPart[];
  };
}

const decoder = new TextDecoder();

function isString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function messageTypeForRole(role: unknown): MessageType | null {
  if (!isString(role)) return null;
  const r = role.toLowerCase();
  if (r === "user" || r === "human") return "user";
  if (r === "assistant" || r === "agent" || r === "ai") return "assistant";
  return null;
}

/** Sum text-part lengths only — never ingest transcript body content. */
export function estimateTranscriptTextLength(line: TranscriptLine): number {
  const parts = line.message?.content;
  if (!Array.isArray(parts)) return 0;
  let total = 0;
  for (const part of parts) {
    if (part?.type === "text" && typeof part.text === "string") {
      total += part.text.length;
    }
  }
  return total;
}

function sessionIdFromPath(path: string): string {
  const file = basename(path, ".jsonl");
  const parent = basename(dirname(path));
  return parent.length > 0 ? parent : file;
}

/** Stable per-line id that survives incremental byte-offset reads. */
export function stableTranscriptMessageId(filePath: string, lineIndex: number): string {
  const hasher = new Bun.CryptoHasher("sha256");
  hasher.update(`${filePath}:${lineIndex}`);
  return hasher.digest("hex").slice(0, 24);
}

/**
 * Count the exact JS UTF-16 `string.length` of a JSON string literal starting at `quotePos`
 * (`buf[quotePos] === '"'`), updating `strEndPos` to the byte index after the closing `"`.
 * Returns `-1` on invalid syntax or invalid UTF-8 so the caller falls back to `JSON.parse`.
 */
let strEndPos = 0;
function measureJsonStringUtf16Len(buf: Buffer, quotePos: number, end: number): number {
  if (quotePos >= end || buf[quotePos] !== 0x22) return -1;
  let len = 0;
  let i = quotePos + 1;
  while (i < end) {
    const b = buf[i]!;
    if (b === 0x22) {
      strEndPos = i + 1;
      return len;
    }
    if (b < 0x80) {
      if (b === 0x5c /* '\' */) {
        i++;
        if (i >= end) return -1;
        const esc = buf[i]!;
        if (esc === 0x75 /* 'u' */) {
          // \uXXXX always decodes to 1 UTF-16 code unit (surrogate pairs are two \uXXXX escapes).
          if (i + 4 >= end) return -1;
          i += 5;
          len++;
        } else if (
          esc === 0x22 ||
          esc === 0x5c ||
          esc === 0x2f ||
          esc === 0x62 ||
          esc === 0x66 ||
          esc === 0x6e ||
          esc === 0x72 ||
          esc === 0x74
        ) {
          i++;
          len++;
        } else {
          return -1;
        }
      } else if (b < 0x20) {
        return -1;
      } else {
        i++;
        len++;
      }
    } else if ((b & 0xe0) === 0xc0) {
      if (i + 1 >= end) return -1;
      i += 2;
      len++;
    } else if ((b & 0xf0) === 0xe0) {
      if (i + 2 >= end) return -1;
      i += 3;
      len++;
    } else if ((b & 0xf8) === 0xf0) {
      if (i + 3 >= end) return -1;
      i += 4;
      len += 2; // 4-byte UTF-8 = UTF-16 surrogate pair (2 code units)
    } else {
      return -1;
    }
  }
  return -1;
}

/**
 * Direct-byte estimator for canonical Cursor assistant lines:
 *   {"role":"assistant","message":{"content":[...]}}
 * Returns summed text length (>= 0) when strictly verified through `end`, or `-1` to fall back.
 */
function tryFastAssistantTextLen(buf: Buffer, pos: number, end: number): number {
  if (pos >= end || buf[pos] !== 0x5b /* '[' */) return -1;
  let p = pos + 1;
  let total = 0;
  if (p < end && buf[p] === 0x5d /* ']' */) {
    p++;
  } else {
    while (p < end) {
      if (buf[p] === 0x7b /* '{' */) {
        p++;
        let isText = false;
        let textLen = 0;
        if (p < end && buf[p] === 0x7d) {
          p++;
        } else {
          while (p < end) {
            const ke = findSimpleAsciiStringEnd(buf, p, end);
            if (ke === -1 || ke + 1 >= end || buf[ke + 1] !== 0x3a) return -1;
            const ks = p + 1;
            const kl = ke - ks;
            const vs = ke + 2;
            if (kl === 4 && matchAscii(buf, ks, ke, "type")) {
              if (matchAscii(buf, vs, end, '"text"')) {
                isText = true;
                p = vs + 6;
              } else {
                p = skipJsonValue(buf, vs, end);
                if (p === -1) return -1;
              }
            } else if (kl === 4 && matchAscii(buf, ks, ke, "text")) {
              if (buf[vs] === 0x22) {
                const measured = measureJsonStringUtf16Len(buf, vs, end);
                if (measured === -1) return -1;
                textLen = measured;
                p = strEndPos;
              } else {
                p = skipJsonValue(buf, vs, end);
                if (p === -1) return -1;
              }
            } else {
              p = skipJsonValue(buf, vs, end);
              if (p === -1) return -1;
            }
            if (p >= end) return -1;
            const sep = buf[p]!;
            if (sep === 0x2c) p++;
            else if (sep === 0x7d) {
              p++;
              break;
            } else return -1;
          }
        }
        if (isText) total += textLen;
      } else {
        p = skipJsonValue(buf, p, end);
        if (p === -1) return -1;
      }
      if (p >= end) return -1;
      const sep = buf[p]!;
      if (sep === 0x2c) p++;
      else if (sep === 0x5d) {
        p++;
        break;
      } else return -1;
    }
  }
  // Finish `message` object (`}`) and root object (`}`).
  while (p < end) {
    const b = buf[p]!;
    if (b === 0x7d) {
      p++;
      break;
    }
    if (b !== 0x2c) return -1;
    p++;
    const ke = findSimpleAsciiStringEnd(buf, p, end);
    if (ke === -1 || ke + 1 >= end || buf[ke + 1] !== 0x3a) return -1;
    p = skipJsonValue(buf, ke + 2, end);
    if (p === -1) return -1;
  }
  while (p < end) {
    const b = buf[p]!;
    if (b === 0x7d) {
      p++;
      break;
    }
    if (b !== 0x2c) return -1;
    p++;
    const ke = findSimpleAsciiStringEnd(buf, p, end);
    if (ke === -1 || ke + 1 >= end || buf[ke + 1] !== 0x3a) return -1;
    p = skipJsonValue(buf, ke + 2, end);
    if (p === -1) return -1;
  }
  return p === end ? total : -1;
}

/**
 * Parse Cursor agent transcript JSONL files under
 * ~/.cursor/projects/.../agent-transcripts/. These survive SQLite pruning.
 */
export async function parseCursorTranscriptFile(
  opts: ParseCursorTranscriptOptions,
): Promise<ParseCursorTranscriptResult> {
  const { path, byteOffset, fileMtimeMs } = opts;
  const sessionId = sessionIdFromPath(path);
  const timestamp = Math.round(fileMtimeMs > 0 ? fileMtimeMs : Date.now());

  const events: TokenEvent[] = [];
  const seenDedupKeys: string[] = [];
  const localSeen = new Set<string>();
  let lineIndex = opts.startingLineIndex ?? 0;

  const scan = scanFileLines(path, byteOffset, (buf, start, rawEnd) => {
    lineIndex++;
    let end = rawEnd;
    if (end > start && buf[end - 1] === 0x0d) end--;
    if (end - start < 10 || buf[start] !== 0x7b || buf[end - 1] !== 0x7d) return;

    // Fast path 1: canonical user transcript line (`{"role":"user","message":...}`).
    if (matchAscii(buf, start, end, '{"role":"user","message":')) {
      const messageId = stableTranscriptMessageId(path, lineIndex);
      const dedupKey = `${messageId}:`;
      if (localSeen.has(dedupKey)) return;
      localSeen.add(dedupKey);
      events.push({
        source: "cursor_local",
        sessionId,
        agentId: null,
        messageId,
        requestId: null,
        timestamp,
        model: "",
        messageType: "user",
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        reasoningTokens: null,
      });
      seenDedupKeys.push(dedupKey);
      return;
    }

    // Fast path 2: canonical assistant transcript line (`{"role":"assistant","message":{"content":[...]}}`).
    if (matchAscii(buf, start, end, '{"role":"assistant","message":{"content":')) {
      const textLen = tryFastAssistantTextLen(buf, start + 41, end);
      if (textLen !== -1) {
        const outputTokens = Math.ceil(textLen / 4);
        if (outputTokens === 0) return;
        const messageId = stableTranscriptMessageId(path, lineIndex);
        const dedupKey = `${messageId}:`;
        if (localSeen.has(dedupKey)) return;
        localSeen.add(dedupKey);
        events.push({
          source: "cursor_local",
          sessionId,
          agentId: null,
          messageId,
          requestId: null,
          timestamp,
          model: CURSOR_LOCAL_FALLBACK_MODEL,
          messageType: "assistant",
          inputTokens: 0,
          outputTokens,
          cacheCreationTokens: 0,
          cacheReadTokens: 0,
          reasoningTokens: null,
        });
        seenDedupKeys.push(dedupKey);
        return;
      }
    }

    let raw: TranscriptLine;
    try {
      raw = JSON.parse(decoder.decode(buf.subarray(start, end))) as TranscriptLine;
    } catch {
      return;
    }

    const messageType = messageTypeForRole(raw.role);
    if (!messageType) return;

    const messageId = stableTranscriptMessageId(path, lineIndex);
    const dedupKey = `${messageId}:`;
    if (localSeen.has(dedupKey)) return;
    localSeen.add(dedupKey);

    const textLen = estimateTranscriptTextLength(raw);
    const inputTokens = 0;
    const outputTokens = messageType === "assistant" ? Math.ceil(textLen / 4) : 0;

    if (messageType === "assistant" && outputTokens === 0) {
      return;
    }

    events.push({
      source: "cursor_local",
      sessionId,
      agentId: null,
      messageId,
      requestId: null,
      timestamp,
      model: messageType === "assistant" ? CURSOR_LOCAL_FALLBACK_MODEL : "",
      messageType,
      inputTokens,
      outputTokens,
      cacheCreationTokens: 0,
      cacheReadTokens: 0,
      reasoningTokens: null,
    });
    seenDedupKeys.push(dedupKey);
  });

  if (scan.eofAtStart) {
    return { events: [], newOffset: scan.newOffset, seenDedupKeys: [], nextLineIndex: lineIndex };
  }

  return {
    events,
    newOffset: scan.newOffset,
    seenDedupKeys,
    nextLineIndex: lineIndex,
    ...(scan.oversizeSkipped > 0 ? { oversizeSkipped: scan.oversizeSkipped } : {}),
  };
}
