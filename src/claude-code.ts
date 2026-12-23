import { basename } from "node:path";
import {
  equalsAscii,
  findSimpleAsciiStringEnd,
  intEndPos,
  matchAscii,
  parseIsoUtcMs,
  parseNonNegInt,
  skipJsonValue,
} from "./json-bytes.ts";
import { scanFileLines } from "./read-slice.ts";
import type { Source, TokenEvent } from "./types.ts";

export interface ParseClaudeCodeOptions {
  path: string;
  byteOffset: number;
  /** Source tag for emitted events; defaults to "claude_code". Cowork passes
   *  "claude_cowork" since its JSONL is the same format. */
  source?: Source;
}

export interface ParseClaudeCodeResult {
  events: TokenEvent[];
  newOffset: number;
  seenDedupKeys: string[];
  /** Count of records dropped because they exceeded the read window (data
   *  loss — surfaced so the caller can warn). Absent/0 in the common case. */
  oversizeSkipped?: number;
}

interface RawCCRecord {
  type?: string;
  uuid?: string;
  isMeta?: boolean;
  isSidechain?: boolean;
  sessionId?: string;
  agentId?: string;
  requestId?: string | null;
  timestamp?: string;
  message?: {
    id?: string;
    model?: string;
    content?: unknown;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_read_input_tokens?: number;
    };
  };
}

const decoder = new TextDecoder();

const B_USAGE = Buffer.from('"usage"');
const B_USAGE_OBJ = Buffer.from('"usage":{');
const B_TYPE_ASST = Buffer.from(',"type":"assistant"');
const B_TYPE_ASST_PLAIN = Buffer.from('"type":"assistant"');
const B_TYPE_USER = Buffer.from('"type":"user"');
const B_TYPE_ATTACH = Buffer.from('"type":"attachment"');
const B_TOOL_RESULT = Buffer.from('"tool_result"');
const B_REQUEST_ID = Buffer.from(',"requestId":');
const B_TIMESTAMP = Buffer.from(',"timestamp":"');
const B_SESSION_ID = Buffer.from(',"sessionId":"');
const B_UUID = Buffer.from(',"uuid":"');
const B_IS_META_TRUE = Buffer.from(',"isMeta":true');
const B_IS_SIDE_TRUE = Buffer.from(',"isSidechain":true');

function isString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}

function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/** Bounded search for ASCII `needle` inside `buf[start..end)` without `Buffer.subarray()` allocation. */
function indexOfAsciiBounded(buf: Buffer, start: number, end: number, needle: string): number {
  const nLen = needle.length;
  const last = end - nLen;
  if (last < start) return -1;
  const c0 = needle.charCodeAt(0);
  const c1 = needle.charCodeAt(1);
  for (let i = start; i <= last; i++) {
    if (buf[i] === c0 && buf[i + 1] === c1) {
      let ok = true;
      for (let j = 2; j < nLen; j++) {
        if (buf[i + j] !== needle.charCodeAt(j)) {
          ok = false;
          break;
        }
      }
      if (ok) return i;
    }
  }
  return -1;
}

/** Check whether a canonical `{"parentUuid":...}` user line starts with a `tool_result` content block. */
function isFirstContentToolResult(buf: Buffer, contentPos: number, end: number): boolean {
  if (contentPos + 2 >= end || buf[contentPos] !== 0x5b || buf[contentPos + 1] !== 0x7b) return false;
  let pos = contentPos + 2;
  const limit = Math.min(end, contentPos + 320);
  while (pos < limit) {
    if (buf[pos] === 0x7d) return false;
    const kEnd = findSimpleAsciiStringEnd(buf, pos, limit);
    if (kEnd === -1 || kEnd + 1 >= limit || buf[kEnd + 1] !== 0x3a) return false;
    const kStart = pos + 1;
    const kLen = kEnd - kStart;
    const vStart = kEnd + 2;
    if (kLen === 4 && matchAscii(buf, kStart, kEnd, "type")) {
      return matchAscii(buf, vStart, limit, '"tool_result"');
    }
    if (kLen === 7 && matchAscii(buf, kStart, kEnd, "content")) return false;
    pos = skipJsonValue(buf, vStart, limit);
    if (pos === -1) return false;
    if (pos < limit && buf[pos] === 0x2c) pos++;
    else return false;
  }
  return false;
}

interface CCState {
  source: Source;
  fallbackSessionId: string;
  events: TokenEvent[];
  seenDedupKeys: string[];
  localSeen: Set<string>;
  assistantAt: Map<string, TokenEvent>;
  cachedSessionId: string;
  cachedModel: string;
  cachedAgentId: string;
}

function internSessionId(st: CCState, buf: Buffer, s: number, e: number): string {
  if (equalsAscii(buf, s, e, st.cachedSessionId)) return st.cachedSessionId;
  st.cachedSessionId = buf.toString("latin1", s, e);
  return st.cachedSessionId;
}

function internModel(st: CCState, buf: Buffer, s: number, e: number): string {
  if (equalsAscii(buf, s, e, st.cachedModel)) return st.cachedModel;
  st.cachedModel = buf.toString("latin1", s, e);
  return st.cachedModel;
}

function internAgentId(st: CCState, buf: Buffer, s: number, e: number): string {
  if (equalsAscii(buf, s, e, st.cachedAgentId)) return st.cachedAgentId;
  st.cachedAgentId = buf.toString("latin1", s, e);
  return st.cachedAgentId;
}

function recordAssistant(
  st: CCState,
  msgId: string,
  requestId: string | null,
  model: string,
  sessionId: string,
  agentId: string | null,
  timestamp: number,
  inputTokens: number,
  outputTokens: number,
  cacheCreation: number,
  cacheRead: number,
): void {
  if (inputTokens === 0 && outputTokens === 0 && cacheCreation === 0 && cacheRead === 0) return;
  const dedupKey = `${msgId}:${requestId ?? ""}`;
  const taken = st.assistantAt.get(dedupKey);
  if (taken) {
    taken.inputTokens = inputTokens;
    taken.outputTokens = outputTokens;
    taken.cacheCreationTokens = cacheCreation;
    taken.cacheReadTokens = cacheRead;
    return;
  }
  const event: TokenEvent = {
    source: st.source,
    sessionId,
    agentId,
    messageId: msgId,
    requestId,
    timestamp,
    model,
    messageType: "assistant",
    inputTokens,
    outputTokens,
    cacheCreationTokens: cacheCreation,
    cacheReadTokens: cacheRead,
    reasoningTokens: null,
  };
  st.assistantAt.set(dedupKey, event);
  st.events.push(event);
  st.seenDedupKeys.push(dedupKey);
}

/**
 * Direct-byte extractor for canonical Claude Code assistant lines:
 *   {"parentUuid":...,"message":{"model":"...","id":"...",...,"content":[...],...,"usage":{...},...},...,"requestId":"...",...,"type":"assistant",...}
 * Zero `Buffer.subarray()` calls (uses `buf.lastIndexOf`/`buf.indexOf` directly with bounds checks)
 * and skips both `message.content` and `wireToolInputs` in O(1).
 */
function tryCanonicalAssistant(
  st: CCState,
  buf: Buffer,
  end: number,
  msgBodyStart: number,
  isSidechain: boolean,
  headAgentStart: number,
  headAgentEnd: number,
): boolean {
  // 1. Fast specialized check for canonical `message` prefix:
  //    `"model":"...","id":"...","type":"message","role":"assistant","content":`
  let modelS = -1;
  let modelE = -1;
  let idS = -1;
  let idE = -1;
  let pos = msgBodyStart;
  let contentStart = -1;

  if (matchAscii(buf, pos, end, '"model":"')) {
    const me = findSimpleAsciiStringEnd(buf, pos + 8, end);
    if (me !== -1 && matchAscii(buf, me + 1, end, ',"id":"')) {
      const ie = findSimpleAsciiStringEnd(buf, me + 7, end);
      if (ie !== -1) {
        if (me > pos + 9) {
          modelS = pos + 9;
          modelE = me;
        }
        if (ie > me + 8) {
          idS = me + 8;
          idE = ie;
        }
        if (matchAscii(buf, ie + 1, end, ',"type":"message","role":"assistant","content":')) {
          contentStart = ie + 48;
        } else {
          pos = ie + 1;
          if (pos < end && buf[pos] === 0x2c) pos++;
        }
      }
    }
  }

  // General `message` prefix walk if keys appeared in a different order.
  while (contentStart === -1 && pos < end) {
    if (buf[pos] === 0x7d /* '}' */) return false;
    const kEnd = findSimpleAsciiStringEnd(buf, pos, end);
    if (kEnd === -1 || kEnd + 1 >= end || buf[kEnd + 1] !== 0x3a /* ':' */) return false;
    const kStart = pos + 1;
    const kLen = kEnd - kStart;
    const vStart = kEnd + 2;
    if (kLen === 7 && matchAscii(buf, kStart, kEnd, "content")) {
      contentStart = vStart;
      break;
    }
    if (kLen === 5 && matchAscii(buf, kStart, kEnd, "model")) {
      if (buf[vStart] === 0x22) {
        const vEnd = findSimpleAsciiStringEnd(buf, vStart, end);
        if (vEnd === -1) return false;
        if (vEnd > vStart + 1) {
          modelS = vStart + 1;
          modelE = vEnd;
        }
        pos = vEnd + 1;
      } else {
        pos = skipJsonValue(buf, vStart, end);
        if (pos === -1) return false;
      }
    } else if (kLen === 2 && buf[kStart] === 0x69 && buf[kStart + 1] === 0x64 /* "id" */) {
      if (buf[vStart] === 0x22) {
        const vEnd = findSimpleAsciiStringEnd(buf, vStart, end);
        if (vEnd === -1) return false;
        if (vEnd > vStart + 1) {
          idS = vStart + 1;
          idE = vEnd;
        }
        pos = vEnd + 1;
      } else {
        pos = skipJsonValue(buf, vStart, end);
        if (pos === -1) return false;
      }
    } else {
      pos = skipJsonValue(buf, vStart, end);
      if (pos === -1) return false;
    }
    if (pos < end && buf[pos] === 0x2c /* ',' */) {
      pos++;
    } else {
      return false;
    }
  }
  if (contentStart === -1) return false;

  // 2. Anchor `,"type":"assistant"` searching backwards from `end`.
  const typePos = buf.lastIndexOf(B_TYPE_ASST, end - B_TYPE_ASST.length);
  if (typePos < contentStart) return false;
  const afterType = typePos + B_TYPE_ASST.length;
  if (afterType >= end || (buf[afterType] !== 0x2c && buf[afterType] !== 0x7d)) return false;

  // 3. Locate `"usage":{` searching backwards from `typePos`.
  const usagePos = buf.lastIndexOf(B_USAGE_OBJ, typePos - B_USAGE_OBJ.length);
  if (usagePos < contentStart) return false;
  pos = usagePos + B_USAGE_OBJ.length;

  // 4. Parse `"usage":{...}` strictly.
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheCreation = 0;
  let cacheRead = 0;
  if (pos < typePos && buf[pos] === 0x7d) {
    pos++;
  } else {
    while (pos < typePos) {
      const kEnd = findSimpleAsciiStringEnd(buf, pos, typePos);
      if (kEnd === -1 || kEnd + 1 >= typePos || buf[kEnd + 1] !== 0x3a) return false;
      const kStart = pos + 1;
      const kLen = kEnd - kStart;
      const vStart = kEnd + 2;
      if (kLen === 12 && matchAscii(buf, kStart, kEnd, "input_tokens")) {
        const v = parseNonNegInt(buf, vStart, typePos);
        if (v === -1) return false;
        inputTokens = v;
        pos = intEndPos;
      } else if (kLen === 13 && matchAscii(buf, kStart, kEnd, "output_tokens")) {
        const v = parseNonNegInt(buf, vStart, typePos);
        if (v === -1) return false;
        outputTokens = v;
        pos = intEndPos;
      } else if (kLen === 27 && matchAscii(buf, kStart, kEnd, "cache_creation_input_tokens")) {
        const v = parseNonNegInt(buf, vStart, typePos);
        if (v === -1) return false;
        cacheCreation = v;
        pos = intEndPos;
      } else if (kLen === 23 && matchAscii(buf, kStart, kEnd, "cache_read_input_tokens")) {
        const v = parseNonNegInt(buf, vStart, typePos);
        if (v === -1) return false;
        cacheRead = v;
        pos = intEndPos;
      } else {
        pos = skipJsonValue(buf, vStart, typePos);
        if (pos === -1) return false;
      }
      if (pos >= typePos) return false;
      const sep = buf[pos]!;
      if (sep === 0x2c) {
        pos++;
      } else if (sep === 0x7d) {
        pos++;
        break;
      } else {
        return false;
      }
    }
  }
  const usageClosePos = pos;

  if (idS === -1) return true;
  if (inputTokens === 0 && outputTokens === 0 && cacheCreation === 0 && cacheRead === 0) return true;

  // 5. Grab `,"requestId":` searching backwards from `typePos`.
  let requestId: string | null = null;
  const reqPos = buf.lastIndexOf(B_REQUEST_ID, typePos - B_REQUEST_ID.length);
  if (reqPos >= usageClosePos) {
    const rpos = reqPos + B_REQUEST_ID.length;
    if (buf[rpos] === 0x22) {
      const vEnd = findSimpleAsciiStringEnd(buf, rpos, typePos);
      if (vEnd === -1) return false;
      if (vEnd > rpos + 1) requestId = buf.toString("latin1", rpos + 1, vEnd);
    } else if (!matchAscii(buf, rpos, typePos, "null")) {
      return false;
    }
  }

  // 6. Fast dedup update path! Over half of all assistant lines are content-block updates
  // for an already-seen `msgId:requestId`: update token counts in place with zero extra scans.
  const msgId = buf.toString("latin1", idS, idE);
  const dedupKey = `${msgId}:${requestId ?? ""}`;
  const existing = st.assistantAt.get(dedupKey);
  if (existing !== undefined) {
    existing.inputTokens = inputTokens;
    existing.outputTokens = outputTokens;
    existing.cacheCreationTokens = cacheCreation;
    existing.cacheReadTokens = cacheRead;
    return true;
  }

  // 7. New assistant event: jump directly to `timestamp`, `sessionId`, and optional `agentId`
  // in the short tail after `,"type":"assistant"` via SIMD `buf.indexOf`.
  let timestamp = Number.NaN;
  const tsPos = buf.indexOf(B_TIMESTAMP, afterType);
  if (tsPos !== -1 && tsPos < end) {
    const vs = tsPos + B_TIMESTAMP.length - 1; // opening `"`
    const ve = findSimpleAsciiStringEnd(buf, vs, end);
    if (ve === -1) return false;
    if (ve > vs + 1) {
      const parsed = parseIsoUtcMs(buf, vs + 1, ve);
      timestamp = Number.isFinite(parsed) ? parsed : Date.parse(buf.toString("latin1", vs + 1, ve));
    }
  }

  let sessionId = st.fallbackSessionId;
  const sessPos = buf.indexOf(B_SESSION_ID, afterType);
  if (sessPos !== -1 && sessPos < end) {
    const vs = sessPos + B_SESSION_ID.length - 1;
    const ve = findSimpleAsciiStringEnd(buf, vs, end);
    if (ve === -1) return false;
    if (ve > vs + 1) sessionId = internSessionId(st, buf, vs + 1, ve);
  }

  let agentId: string | null =
    headAgentStart !== -1 ? internAgentId(st, buf, headAgentStart, headAgentEnd) : null;
  if (agentId === null && isSidechain) {
    const agPos = indexOfAsciiBounded(buf, afterType, end, ',"agentId":"');
    if (agPos !== -1) {
      const vs = agPos + 11; // opening `"`
      const ve = findSimpleAsciiStringEnd(buf, vs, end);
      if (ve === -1) return false;
      if (ve > vs + 1) agentId = internAgentId(st, buf, vs + 1, ve);
    }
  }

  const event: TokenEvent = {
    source: st.source,
    sessionId,
    agentId,
    messageId: msgId,
    requestId,
    timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
    model: modelS !== -1 ? internModel(st, buf, modelS, modelE) : "unknown",
    messageType: "assistant",
    inputTokens,
    outputTokens,
    cacheCreationTokens: cacheCreation,
    cacheReadTokens: cacheRead,
    reasoningTokens: null,
  };
  st.assistantAt.set(dedupKey, event);
  st.events.push(event);
  st.seenDedupKeys.push(dedupKey);
  return true;
}

/**
 * Direct-byte extractor for canonical `{"parentUuid":...,"type":"user","message":...}` human prompts
 * so multi-MB pasted text/images in `message.content` never need `TextDecoder` or `JSON.parse`.
 */
function tryCanonicalUser(
  st: CCState,
  buf: Buffer,
  start: number,
  end: number,
  msgStart: number,
  headAgentStart: number,
  headAgentEnd: number,
): boolean {
  const line = buf.subarray(start, end);
  // If any exclusion marker appears anywhere on the line, let fallback verify accurately.
  if (
    line.indexOf(B_TOOL_RESULT) !== -1 ||
    line.indexOf(B_IS_META_TRUE) !== -1 ||
    line.indexOf(B_IS_SIDE_TRUE) !== -1
  ) {
    return false;
  }

  // Tail metadata after `"message":{...}` starts with `,"uuid":"..."`.
  const uuidPos = buf.lastIndexOf(B_UUID, end - B_UUID.length);
  if (uuidPos < msgStart) return false;

  const uvs = uuidPos + B_UUID.length - 1;
  const uve = findSimpleAsciiStringEnd(buf, uvs, end);
  if (uve === -1 || uve <= uvs + 1) return false;
  const uuid = buf.toString("latin1", uvs + 1, uve);
  const dedupKey = `${uuid}:`;
  if (st.localSeen.has(dedupKey)) return true;

  let timestamp = Number.NaN;
  const tsPos = buf.indexOf(B_TIMESTAMP, uve);
  if (tsPos !== -1 && tsPos < end) {
    const vs = tsPos + B_TIMESTAMP.length - 1;
    const ve = findSimpleAsciiStringEnd(buf, vs, end);
    if (ve === -1) return false;
    if (ve > vs + 1) {
      const parsed = parseIsoUtcMs(buf, vs + 1, ve);
      timestamp = Number.isFinite(parsed) ? parsed : Date.parse(buf.toString("latin1", vs + 1, ve));
    }
  } else {
    return false;
  }

  let sessionId = st.fallbackSessionId;
  const sessPos = buf.indexOf(B_SESSION_ID, uve);
  if (sessPos !== -1 && sessPos < end) {
    const vs = sessPos + B_SESSION_ID.length - 1;
    const ve = findSimpleAsciiStringEnd(buf, vs, end);
    if (ve === -1) return false;
    if (ve > vs + 1) sessionId = internSessionId(st, buf, vs + 1, ve);
  }

  let agentId: string | null =
    headAgentStart !== -1 ? internAgentId(st, buf, headAgentStart, headAgentEnd) : null;
  if (agentId === null) {
    const agPos = indexOfAsciiBounded(buf, uve, end, ',"agentId":"');
    if (agPos !== -1) {
      const vs = agPos + 11;
      const ve = findSimpleAsciiStringEnd(buf, vs, end);
      if (ve === -1) return false;
      if (ve > vs + 1) agentId = internAgentId(st, buf, vs + 1, ve);
    }
  }

  st.localSeen.add(dedupKey);
  st.events.push({
    source: st.source,
    sessionId,
    agentId,
    messageId: uuid,
    requestId: null,
    timestamp: Number.isFinite(timestamp) ? timestamp : Date.now(),
    model: "",
    messageType: "user",
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    reasoningTokens: null,
  });
  st.seenDedupKeys.push(dedupKey);
  return true;
}

/** General `JSON.parse` fallback for non-canonical lines, synthetic tests, and edge cases. */
function parseLineFallback(st: CCState, buf: Buffer, start: number, end: number): void {
  const line = buf.subarray(start, end);
  const hasUsage = line.indexOf(B_USAGE) !== -1;
  const wanted = hasUsage
    ? line.indexOf(B_TYPE_ASST_PLAIN) !== -1 || line.indexOf(B_TYPE_USER) !== -1
    : line.indexOf(B_TYPE_USER) !== -1 && line.indexOf(B_TOOL_RESULT) === -1;
  if (!wanted) return;

  let raw: RawCCRecord;
  try {
    raw = JSON.parse(decoder.decode(line)) as RawCCRecord;
  } catch {
    return;
  }
  if (raw.type !== "assistant" && raw.type !== "user") return;
  const msg = raw.message;
  if (!msg) return;

  const requestId = isString(raw.requestId) ? raw.requestId : null;
  const tsMs = isString(raw.timestamp) ? Date.parse(raw.timestamp) : Number.NaN;
  const timestamp = Number.isFinite(tsMs) ? tsMs : Date.now();
  const sessionId = isString(raw.sessionId) ? raw.sessionId : st.fallbackSessionId;
  const agentId = isString(raw.agentId) ? raw.agentId : null;

  if (raw.type === "user") {
    if (!isString(raw.uuid)) return;
    if (raw.isMeta === true || raw.isSidechain === true) return;
    const content = msg.content;
    if (
      Array.isArray(content) &&
      content.some((b) => b && typeof b === "object" && (b as { type?: string }).type === "tool_result")
    ) {
      return;
    }
    const dedupKey = `${raw.uuid}:`;
    if (st.localSeen.has(dedupKey)) return;
    st.localSeen.add(dedupKey);
    st.events.push({
      source: st.source,
      sessionId,
      agentId,
      messageId: raw.uuid,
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
    st.seenDedupKeys.push(dedupKey);
    return;
  }

  if (!isString(msg.id)) return;
  if (!msg.usage) return;
  const usage = msg.usage;
  recordAssistant(
    st,
    msg.id,
    requestId,
    isString(msg.model) ? msg.model : "unknown",
    sessionId,
    agentId,
    timestamp,
    isNum(usage.input_tokens) ? usage.input_tokens : 0,
    isNum(usage.output_tokens) ? usage.output_tokens : 0,
    isNum(usage.cache_creation_input_tokens) ? usage.cache_creation_input_tokens : 0,
    isNum(usage.cache_read_input_tokens) ? usage.cache_read_input_tokens : 0,
  );
}

function processCCLine(st: CCState, buf: Buffer, start: number, rawEnd: number): void {
  let end = rawEnd;
  if (end > start && buf[end - 1] === 0x0d) end--;
  if (end - start < 20 || buf[start] !== 0x7b || buf[end - 1] !== 0x7d) return;

  // Fast path 1: lines starting with `{"type":"..."` (api-request-blob, progress, system, etc.).
  if (matchAscii(buf, start, end, '{"type":"')) {
    const tStart = start + 9;
    if (matchAscii(buf, tStart, end, 'assistant"') || matchAscii(buf, tStart, end, 'user"')) {
      parseLineFallback(st, buf, start, end);
      return;
    }
    const tEnd = findSimpleAsciiStringEnd(buf, start + 8, Math.min(end, start + 80));
    if (tEnd !== -1) return;
    parseLineFallback(st, buf, start, end);
    return;
  }

  // Fast path 2: canonical Claude Code lines starting with `{"parentUuid":`.
  if (matchAscii(buf, start, end, '{"parentUuid":')) {
    let pos = start + 14;
    let isSidechain = false;
    let isMeta = false;
    let isUser = false;
    let agentS = -1;
    let agentE = -1;
    const headLimit = Math.min(end, start + 512);

    // Fast skip `parentUuid` value (`null` or `"<uuid>"`) and `,"isSidechain":(false|true),`.
    const pv = buf[pos];
    if (pv === 0x6e && matchAscii(buf, pos, headLimit, "null,")) {
      pos += 5;
    } else if (pv === 0x22) {
      const pe = findSimpleAsciiStringEnd(buf, pos, headLimit);
      if (pe !== -1 && pe + 1 < headLimit && buf[pe + 1] === 0x2c) pos = pe + 2;
      else pos = start + 1;
    } else {
      pos = start + 1;
    }

    if (pos > start + 1) {
      if (matchAscii(buf, pos, headLimit, '"isSidechain":false,')) {
        pos += 20;
      } else if (matchAscii(buf, pos, headLimit, '"isSidechain":true,')) {
        isSidechain = true;
        pos += 19;
      }
      // Immediate dispatch on the most common next keys (`"message":{`, `"agentId":"`, `"attachment":`).
      if (matchAscii(buf, pos, headLimit, '"message":{')) {
        if (tryCanonicalAssistant(st, buf, end, pos + 11, isSidechain, -1, -1)) return;
        parseLineFallback(st, buf, start, end);
        return;
      }
      if (matchAscii(buf, pos, headLimit, '"agentId":"')) {
        const ae = findSimpleAsciiStringEnd(buf, pos + 10, headLimit);
        if (ae !== -1 && ae + 1 < headLimit && buf[ae + 1] === 0x2c) {
          if (ae > pos + 11) {
            agentS = pos + 11;
            agentE = ae;
          }
          pos = ae + 2;
          if (matchAscii(buf, pos, headLimit, '"message":{')) {
            if (tryCanonicalAssistant(st, buf, end, pos + 11, isSidechain, agentS, agentE)) return;
            parseLineFallback(st, buf, start, end);
            return;
          }
        }
      }
    }

    while (pos < headLimit) {
      if (buf[pos] === 0x7d) return;
      const kEnd = findSimpleAsciiStringEnd(buf, pos, headLimit);
      if (kEnd === -1 || kEnd + 1 >= headLimit || buf[kEnd + 1] !== 0x3a) break;
      const kStart = pos + 1;
      const kLen = kEnd - kStart;
      const vStart = kEnd + 2;

      if (kLen === 11 && matchAscii(buf, kStart, kEnd, "isSidechain")) {
        if (matchAscii(buf, vStart, headLimit, "true")) {
          isSidechain = true;
          pos = vStart + 4;
        } else if (matchAscii(buf, vStart, headLimit, "false")) {
          pos = vStart + 5;
        } else {
          break;
        }
      } else if (kLen === 6 && matchAscii(buf, kStart, kEnd, "isMeta")) {
        if (matchAscii(buf, vStart, headLimit, "true")) {
          isMeta = true;
          pos = vStart + 4;
        } else if (matchAscii(buf, vStart, headLimit, "false")) {
          pos = vStart + 5;
        } else {
          break;
        }
      } else if (kLen === 7 && matchAscii(buf, kStart, kEnd, "agentId")) {
        if (buf[vStart] === 0x22) {
          const vEnd = findSimpleAsciiStringEnd(buf, vStart, headLimit);
          if (vEnd === -1) break;
          if (vEnd > vStart + 1) {
            agentS = vStart + 1;
            agentE = vEnd;
          }
          pos = vEnd + 1;
        } else {
          pos = skipJsonValue(buf, vStart, headLimit);
          if (pos === -1) break;
        }
      } else if (kLen === 10 && matchAscii(buf, kStart, kEnd, "attachment")) {
        const tailMin = Math.max(start, end - 1500);
        const attPos = buf.lastIndexOf(B_TYPE_ATTACH, end - B_TYPE_ATTACH.length);
        if (attPos >= tailMin) return;
        break;
      } else if (kLen === 4 && matchAscii(buf, kStart, kEnd, "type")) {
        if (matchAscii(buf, vStart, headLimit, '"user"')) {
          if (isSidechain || isMeta) return;
          isUser = true;
          pos = vStart + 6;
        } else if (matchAscii(buf, vStart, headLimit, '"assistant"')) {
          break;
        } else {
          const tEnd = findSimpleAsciiStringEnd(buf, vStart, headLimit);
          if (tEnd !== -1) return;
          break;
        }
      } else if (kLen === 7 && matchAscii(buf, kStart, kEnd, "message")) {
        if (vStart >= end || buf[vStart] !== 0x7b) break;
        if (isUser) {
          if (matchAscii(buf, vStart, end, '{"role":"user","content":')) {
            if (isFirstContentToolResult(buf, vStart + 25, end)) return;
            if (tryCanonicalUser(st, buf, start, end, vStart, agentS, agentE)) return;
          }
          break;
        }
        if (tryCanonicalAssistant(st, buf, end, vStart + 1, isSidechain, agentS, agentE)) return;
        break;
      } else {
        pos = skipJsonValue(buf, vStart, headLimit);
        if (pos === -1) break;
      }

      if (pos < headLimit && buf[pos] === 0x2c) pos++;
      else break;
    }
  }

  parseLineFallback(st, buf, start, end);
}

/**
 * Tail-read a Claude Code session jsonl file from `byteOffset`.
 *
 * Returns parsed events plus a new byte offset that points at the start of
 * any partial trailing line, so the next read re-reads it fully. Emits one
 * event per assistant line with a `message.usage` block (token-bearing), and
 * one zero-token messageType='user' event per HUMAN prompt line.
 *
 * User lines carry no `message.id` (only API responses do), so they are
 * keyed on the line `uuid`. Tool results, meta lines, and sidechain
 * (subagent) prompts also arrive as type='user' — excluded, or "user
 * messages" would mostly count tool outputs.
 */
export async function parseClaudeCodeFile(opts: ParseClaudeCodeOptions): Promise<ParseClaudeCodeResult> {
  const { path, byteOffset } = opts;
  const fallbackSessionId = basename(path, ".jsonl") || "unknown";
  const st: CCState = {
    source: opts.source ?? "claude_code",
    fallbackSessionId,
    events: [],
    seenDedupKeys: [],
    localSeen: new Set<string>(),
    assistantAt: new Map<string, TokenEvent>(),
    cachedSessionId: fallbackSessionId,
    cachedModel: "",
    cachedAgentId: "",
  };

  const scan = scanFileLines(path, byteOffset, (buf, start, end) => processCCLine(st, buf, start, end));
  if (scan.eofAtStart) {
    return { events: [], newOffset: scan.newOffset, seenDedupKeys: [] };
  }
  return {
    events: st.events,
    newOffset: scan.newOffset,
    seenDedupKeys: st.seenDedupKeys,
    oversizeSkipped: scan.oversizeSkipped,
  };
}
