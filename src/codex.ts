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
import type { TokenEvent } from "./types.ts";

/**
 * Cumulative running totals for one Codex session, kept across reads so we
 * can compute deltas correctly when a file is parsed in multiple passes.
 */
export interface SessionTotals {
  sessionId: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  /** Cumulative `cache_write_input_tokens`. Needed for the same reason as
   *  cachedInputTokens: on the total-only fallback path the per-event
   *  cache-write is a DELTA of this running sum, and without it the written
   *  portion silently lands in plain input (billed at the full input rate).
   *  Inert while the source reports the field as a literal 0, which every
   *  rollout seen so far does — this exists so it stays correct the day it
   *  isn't. A FileState saved before this field existed lacks it; the parser
   *  reads a missing value as 0. */
  cacheWriteInputTokens: number;
  reasoningTokens: number;
}

export interface ParseCodexOptions {
  path: string;
  byteOffset: number;
  prevSessionTotals?: SessionTotals;
  /** Model in effect at the end of the PREVIOUS read of this same file.
   *  `turn_context` appears once per turn, not once per token_count line, so
   *  an incremental read that starts mid-turn sees usage with no model in
   *  its window. Without this the turn falls back to FALLBACK_MODEL. Persist
   *  it in FileState.lastModel, like lastSessionTotals. */
  prevModel?: string;
  /** Override for the byte-0 look-ahead cap (see LOOKAHEAD_MAX_BYTES).
   *  A test seam: it lets the give-up path (and the pre-fix fallback
   *  behaviour) be exercised without a 16 MiB fixture. Production never
   *  sets it. */
  lookAheadMaxBytes?: number;
}

export interface ParseCodexResult {
  events: TokenEvent[];
  newOffset: number;
  sessionTotals: SessionTotals;
  /** Model in effect at the end of this read, to carry into the next one.
   *  Undefined only when no turn_context has EVER been seen for this file
   *  (pre-2025-11 rollouts predate the field entirely — those genuinely
   *  have no recoverable model and keep the fallback). */
  lastModel?: string;
  /** Count of records dropped because they exceeded the read window (data
   *  loss — surfaced so the caller can warn). Absent/0 in the common case. */
  oversizeSkipped?: number;
  /** Replayed token_count records skipped — the same request logged twice
   *  with an unmoved cumulative total. NOT data loss: billing them is the
   *  bug. Surfaced so a noisy CLI version is visible rather than silent. */
  replayedSkipped?: number;
}

interface CodexUsage {
  input_tokens?: number;
  cached_input_tokens?: number;
  cache_read_input_tokens?: number;
  cache_write_input_tokens?: number;
  output_tokens?: number;
  reasoning_output_tokens?: number;
  total_tokens?: number;
}

interface CodexLine {
  timestamp?: string;
  type?: string;
  payload?: {
    type?: string;
    model?: string;
    role?: string;
    /** session_meta only: this rollout was seeded with a verbatim copy of
     *  that thread's history (subagent spawn / fork / resume --fork). */
    forked_from_id?: string;
    info?: {
      model?: string;
      model_name?: string;
      metadata?: { model?: string };
      last_token_usage?: CodexUsage;
      total_token_usage?: CodexUsage;
    } | null;
    output?: { model?: string };
    metadata?: { model?: string };
  };
}

/** Label for usage whose rollout never names its model (rollouts before 2025-11
 *  have no turn_context). Matches the Claude parser; any real model name here
 *  would be a guess, and would be priced as that model. */
const FALLBACK_MODEL = "unknown";

/**
 * Fork-seed suppression (see docs on SEED_GAP_MS).
 */
const SEED_GAP_MS = 1500;

/** Byte-0 model look-ahead cap (see docs on LOOKAHEAD_MAX_BYTES). */
const LOOKAHEAD_MAX_BYTES = 32 * 1024 * 1024;
const LOOKAHEAD_WINDOW_BYTES = 1024 * 1024;

const decoder = new TextDecoder();

const B_TOKEN_COUNT = Buffer.from('"token_count"');
const B_USER = Buffer.from('"user"');
const B_TURN_CONTEXT = Buffer.from('"turn_context"');
const B_SESSION_META = Buffer.from('"session_meta"');
const B_FORKED_FROM_ID = Buffer.from('"forked_from_id"');

function isString(v: unknown): v is string {
  return typeof v === "string" && v.length > 0;
}
function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function extractModel(line: CodexLine): string | null {
  const p = line.payload;
  if (!p) return null;
  const info = p.info;
  if (info) {
    if (isString(info.model)) return info.model;
    if (isString(info.model_name)) return info.model_name;
    if (info.metadata && isString(info.metadata.model)) return info.metadata.model;
  }
  if (isString(p.model)) return p.model;
  if (p.output && isString(p.output.model)) return p.output.model;
  if (p.metadata && isString(p.metadata.model)) return p.metadata.model;
  return null;
}

interface ParsedUsage {
  input: number;
  output: number;
  cached: number;
  cacheWrite: number;
  reasoning: number;
}

function usageNums(u: CodexUsage): ParsedUsage {
  return {
    input: readNum(u.input_tokens),
    output: readNum(u.output_tokens),
    cached: readNum(u.cached_input_tokens, u.cache_read_input_tokens),
    cacheWrite: readNum(u.cache_write_input_tokens),
    reasoning: readNum(u.reasoning_output_tokens),
  };
}

function readNum(...vals: Array<number | undefined>): number {
  for (const v of vals) if (isNum(v)) return v;
  return 0;
}

function buildMessageId(sessionId: string, timestamp: string, ixForTimestamp: number): string {
  return `${sessionId}:${timestamp}:${ixForTimestamp}`;
}

/**
 * Synchronous scan from byte 0 for the model on the file's first `turn_context`, giving up
 * after `maxBytes`. Matches `lookAheadFirstTurnModel` semantics identically.
 */
function lookAheadFirstTurnModelSync(path: string, maxBytes: number = LOOKAHEAD_MAX_BYTES): string | null {
  if (!(maxBytes > 0)) return null;
  let found: string | null = null;
  scanFileLines(
    path,
    0,
    (buf, start, rawEnd) => {
      let end = rawEnd;
      if (end > start && buf[end - 1] === 0x0d) end--;
      if (end - start < 20) return;
      // Fast O(1) prefix check when canonical Codex timestamp+type layout is present.
      if (matchAscii(buf, start, end, '{"timestamp":"')) {
        const tsEnd = findSimpleAsciiStringEnd(buf, start + 13, Math.min(end, start + 64));
        if (tsEnd !== -1) {
          let p = tsEnd + 1;
          if (p < end && buf[p] === 0x2c) p++;
          if (matchAscii(buf, p, end, '"ordinal":')) {
            p = skipJsonValue(buf, p + 10, Math.min(end, p + 32));
            if (p !== -1 && p < end && buf[p] === 0x2c) p++;
          }
          if (matchAscii(buf, p, end, '"type":"')) {
            if (!matchAscii(buf, p + 8, end, 'turn_context"')) return;
          }
        }
      } else {
        if (buf.subarray(start, end).indexOf(B_TURN_CONTEXT) === -1) return;
      }

      let raw: CodexLine;
      try {
        raw = JSON.parse(decoder.decode(buf.subarray(start, end))) as CodexLine;
      } catch {
        return;
      }
      if (raw.type !== "turn_context") return;
      found = extractModel(raw);
      return false;
    },
    LOOKAHEAD_WINDOW_BYTES,
    maxBytes,
  );
  return found;
}

/**
 * Parse a compact Codex usage object `{...}` starting at `{`, populating `out`.
 * Returns the index immediately after `}`, or `-1` to fall back to `JSON.parse`.
 */
function parseUsageObject(buf: Buffer, pos: number, end: number, out: ParsedUsage): number {
  if (pos >= end || buf[pos] !== 0x7b) return -1;
  out.input = 0;
  out.output = 0;
  out.cached = 0;
  out.cacheWrite = 0;
  out.reasoning = 0;
  let hasCachedPrimary = false;
  let p = pos + 1;
  if (p < end && buf[p] === 0x7d) return p + 1;
  while (p < end) {
    const kEnd = findSimpleAsciiStringEnd(buf, p, end);
    if (kEnd === -1 || kEnd + 1 >= end || buf[kEnd + 1] !== 0x3a) return -1;
    const kStart = p + 1;
    const kLen = kEnd - kStart;
    const vStart = kEnd + 2;

    if (kLen === 12 && matchAscii(buf, kStart, kEnd, "input_tokens")) {
      const v = parseNonNegInt(buf, vStart, end);
      if (v === -1) return -1;
      out.input = v;
      p = intEndPos;
    } else if (kLen === 13 && matchAscii(buf, kStart, kEnd, "output_tokens")) {
      const v = parseNonNegInt(buf, vStart, end);
      if (v === -1) return -1;
      out.output = v;
      p = intEndPos;
    } else if (kLen === 19 && matchAscii(buf, kStart, kEnd, "cached_input_tokens")) {
      const v = parseNonNegInt(buf, vStart, end);
      if (v === -1) return -1;
      out.cached = v;
      hasCachedPrimary = true;
      p = intEndPos;
    } else if (kLen === 23 && matchAscii(buf, kStart, kEnd, "cache_read_input_tokens")) {
      const v = parseNonNegInt(buf, vStart, end);
      if (v === -1) return -1;
      if (!hasCachedPrimary) out.cached = v;
      p = intEndPos;
    } else if (kLen === 24 && matchAscii(buf, kStart, kEnd, "cache_write_input_tokens")) {
      const v = parseNonNegInt(buf, vStart, end);
      if (v === -1) return -1;
      out.cacheWrite = v;
      p = intEndPos;
    } else if (kLen === 23 && matchAscii(buf, kStart, kEnd, "reasoning_output_tokens")) {
      const v = parseNonNegInt(buf, vStart, end);
      if (v === -1) return -1;
      out.reasoning = v;
      p = intEndPos;
    } else {
      p = skipJsonValue(buf, vStart, end);
      if (p === -1) return -1;
    }
    if (p >= end) return -1;
    const sep = buf[p]!;
    if (sep === 0x2c) p++;
    else if (sep === 0x7d) return p + 1;
    else return -1;
  }
  return -1;
}

const lastScratch: ParsedUsage = { input: 0, output: 0, cached: 0, cacheWrite: 0, reasoning: 0 };
const totalScratch: ParsedUsage = { input: 0, output: 0, cached: 0, cacheWrite: 0, reasoning: 0 };

interface CodexState {
  path: string;
  byteOffset: number;
  sessionId: string;
  lookAheadMaxBytes?: number;
  totals: SessionTotals;
  events: TokenEvent[];
  currentModel: string | null;
  peeked: boolean;
  lastTs: string;
  ixForTs: number;
  replayedSkipped: number;
  seenCumulative: boolean;
  seedActive: boolean;
  prevLineTsMs: number | null;
}

function resolveModelSync(st: CodexState): string {
  if (st.currentModel === null && !st.peeked) {
    st.peeked = true;
    st.currentModel = lookAheadFirstTurnModelSync(st.path, st.lookAheadMaxBytes);
  }
  return st.currentModel ?? FALLBACK_MODEL;
}

function updateSeedTimestamp(st: CodexState, lineTsMs: number): void {
  if (
    st.seedActive &&
    st.prevLineTsMs !== null &&
    Number.isFinite(lineTsMs) &&
    lineTsMs - st.prevLineTsMs > SEED_GAP_MS
  ) {
    st.seedActive = false;
  }
  if (Number.isFinite(lineTsMs)) st.prevLineTsMs = lineTsMs;
}

function emitUserEvent(st: CodexState, tsStr: string, tsMs: number): void {
  if (st.seedActive) return;
  const timestamp = Number.isFinite(tsMs) ? tsMs : Date.now();
  if (tsStr === st.lastTs) st.ixForTs += 1;
  else {
    st.lastTs = tsStr;
    st.ixForTs = 0;
  }
  st.events.push({
    source: "codex",
    sessionId: st.sessionId,
    agentId: null,
    messageId: `${st.sessionId}:${tsStr}:user:${st.ixForTs}`,
    requestId: null,
    timestamp,
    model: st.currentModel ?? resolveModelSync(st),
    messageType: "user",
    inputTokens: 0,
    outputTokens: 0,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    reasoningTokens: null,
  });
}

function emitTokenCount(
  st: CodexState,
  last: ParsedUsage | null,
  cumTotal: ParsedUsage | null,
  tsStr: string,
  tsMs: number,
  eventModel: string | null,
): void {
  if (!last && !cumTotal) return;
  const totals = st.totals;

  if (
    cumTotal !== null &&
    st.seenCumulative &&
    cumTotal.input === totals.inputTokens &&
    cumTotal.output === totals.outputTokens &&
    cumTotal.cached === totals.cachedInputTokens &&
    cumTotal.reasoning === totals.reasoningTokens
  ) {
    st.replayedSkipped++;
    return;
  }
  if (cumTotal !== null) st.seenCumulative = true;

  let dInput: number;
  let dOutput: number;
  let dCached: number;
  let dCacheWrite = 0;
  let dReasoning: number;
  if (last) {
    dInput = last.input;
    dOutput = last.output;
    dCached = last.cached;
    dCacheWrite = last.cacheWrite;
    dReasoning = last.reasoning;
  } else {
    dInput = cumTotal!.input - totals.inputTokens;
    dOutput = cumTotal!.output - totals.outputTokens;
    dCached = cumTotal!.cached - totals.cachedInputTokens;
    dCacheWrite = cumTotal!.cacheWrite - totals.cacheWriteInputTokens;
    dReasoning = cumTotal!.reasoning - totals.reasoningTokens;

    if (dInput < 0 || dOutput < 0 || dCached < 0 || dReasoning < 0) {
      dInput = cumTotal!.input;
      dOutput = cumTotal!.output;
      dCached = cumTotal!.cached;
      dCacheWrite = cumTotal!.cacheWrite;
      dReasoning = cumTotal!.reasoning;
    } else if (dCacheWrite < 0) {
      dCacheWrite = cumTotal!.cacheWrite;
    }
  }

  if (cumTotal) {
    totals.inputTokens = cumTotal.input;
    totals.outputTokens = cumTotal.output;
    totals.cachedInputTokens = cumTotal.cached;
    totals.cacheWriteInputTokens = cumTotal.cacheWrite;
    totals.reasoningTokens = cumTotal.reasoning;
  } else {
    totals.inputTokens += dInput;
    totals.outputTokens += dOutput;
    totals.cachedInputTokens += dCached;
    totals.cacheWriteInputTokens += dCacheWrite;
    totals.reasoningTokens += dReasoning;
  }

  if (st.seedActive) return;

  if (dInput === 0 && dOutput === 0 && dCached === 0 && dCacheWrite === 0 && dReasoning === 0) {
    return;
  }

  const timestamp = Number.isFinite(tsMs) ? tsMs : Date.now();
  if (tsStr === st.lastTs) st.ixForTs += 1;
  else {
    st.lastTs = tsStr;
    st.ixForTs = 0;
  }

  if (eventModel) st.currentModel = eventModel;
  const model = st.currentModel ?? resolveModelSync(st);

  const cappedCached = Math.min(dCached, dInput);
  const cappedWrite = Math.min(dCacheWrite, Math.max(0, dInput - cappedCached));
  const nonCachedInput = Math.max(0, dInput - cappedCached - cappedWrite);

  st.events.push({
    source: "codex",
    sessionId: st.sessionId,
    agentId: null,
    messageId: buildMessageId(st.sessionId, tsStr, st.ixForTs),
    requestId: null,
    timestamp,
    model,
    messageType: "assistant",
    inputTokens: nonCachedInput,
    outputTokens: dOutput,
    cacheCreationTokens: cappedWrite,
    cacheReadTokens: cappedCached,
    reasoningTokens: dReasoning,
  });
}

/**
 * Direct-byte parser for canonical `event_msg`/`token_count` lines starting right after
 * `{"type":"token_count"` inside `payload`. Returns `true` when handled, `false` to fall back.
 */
function tryDirectTokenCount(
  st: CodexState,
  buf: Buffer,
  end: number,
  posAfterType: number,
  tsS: number,
  tsE: number,
  lineTsMs: number,
): boolean {
  let pos = posAfterType;
  let infoNull = false;
  let hasLast = false;
  let hasTotal = false;
  let infoModel: string | null = null;
  let payloadModel: string | null = null;

  // Walk remaining keys inside `payload:{...}`.
  while (pos < end) {
    const b = buf[pos]!;
    if (b === 0x7d) {
      pos++;
      break;
    }
    if (b !== 0x2c) return false;
    pos++;
    const kEnd = findSimpleAsciiStringEnd(buf, pos, end);
    if (kEnd === -1 || kEnd + 1 >= end || buf[kEnd + 1] !== 0x3a) return false;
    const kStart = pos + 1;
    const kLen = kEnd - kStart;
    const vStart = kEnd + 2;

    if (kLen === 4 && matchAscii(buf, kStart, kEnd, "info")) {
      if (matchAscii(buf, vStart, end, "null")) {
        infoNull = true;
        pos = vStart + 4;
      } else if (buf[vStart] === 0x7b) {
        let ip = vStart + 1;
        if (ip < end && buf[ip] === 0x7d) {
          ip++;
        } else {
          while (ip < end) {
            const ikEnd = findSimpleAsciiStringEnd(buf, ip, end);
            if (ikEnd === -1 || ikEnd + 1 >= end || buf[ikEnd + 1] !== 0x3a) return false;
            const ikS = ip + 1;
            const ikLen = ikEnd - ikS;
            const ivS = ikEnd + 2;

            if (ikLen === 16 && matchAscii(buf, ikS, ikEnd, "last_token_usage")) {
              if (buf[ivS] === 0x7b) {
                const after = parseUsageObject(buf, ivS, end, lastScratch);
                if (after === -1) return false;
                hasLast = true;
                ip = after;
              } else if (matchAscii(buf, ivS, end, "null")) {
                ip = ivS + 4;
              } else {
                return false;
              }
            } else if (ikLen === 17 && matchAscii(buf, ikS, ikEnd, "total_token_usage")) {
              if (buf[ivS] === 0x7b) {
                const after = parseUsageObject(buf, ivS, end, totalScratch);
                if (after === -1) return false;
                hasTotal = true;
                ip = after;
              } else if (matchAscii(buf, ivS, end, "null")) {
                ip = ivS + 4;
              } else {
                return false;
              }
            } else if (
              (ikLen === 5 && matchAscii(buf, ikS, ikEnd, "model")) ||
              (ikLen === 10 && matchAscii(buf, ikS, ikEnd, "model_name"))
            ) {
              if (buf[ivS] === 0x22) {
                const ve = findSimpleAsciiStringEnd(buf, ivS, end);
                if (ve === -1) return false;
                if (ve > ivS + 1 && infoModel === null) infoModel = buf.toString("latin1", ivS + 1, ve);
                ip = ve + 1;
              } else {
                ip = skipJsonValue(buf, ivS, end);
                if (ip === -1) return false;
              }
            } else if (ikLen === 8 && matchAscii(buf, ikS, ikEnd, "metadata")) {
              // Rare: info.metadata.model — fall back to JSON.parse if it's an object.
              return false;
            } else {
              ip = skipJsonValue(buf, ivS, end);
              if (ip === -1) return false;
            }

            if (ip >= end) return false;
            const sep = buf[ip]!;
            if (sep === 0x2c) ip++;
            else if (sep === 0x7d) {
              ip++;
              break;
            } else return false;
          }
        }
        pos = ip;
      } else {
        return false;
      }
    } else if (kLen === 5 && matchAscii(buf, kStart, kEnd, "model")) {
      if (buf[vStart] === 0x22) {
        const ve = findSimpleAsciiStringEnd(buf, vStart, end);
        if (ve === -1) return false;
        if (ve > vStart + 1) payloadModel = buf.toString("latin1", vStart + 1, ve);
        pos = ve + 1;
      } else {
        pos = skipJsonValue(buf, vStart, end);
        if (pos === -1) return false;
      }
    } else if (
      (kLen === 6 && matchAscii(buf, kStart, kEnd, "output")) ||
      (kLen === 8 && matchAscii(buf, kStart, kEnd, "metadata"))
    ) {
      return false;
    } else {
      pos = skipJsonValue(buf, vStart, end);
      if (pos === -1) return false;
    }
  }

  // Finish any remaining top-level keys (e.g. `metadata`) and confirm exact closing `}` at `end`.
  while (pos < end) {
    const b = buf[pos]!;
    if (b === 0x7d) {
      pos++;
      break;
    }
    if (b !== 0x2c) return false;
    pos++;
    const kEnd = findSimpleAsciiStringEnd(buf, pos, end);
    if (kEnd === -1 || kEnd + 1 >= end || buf[kEnd + 1] !== 0x3a) return false;
    pos = skipJsonValue(buf, kEnd + 2, end);
    if (pos === -1) return false;
  }
  if (pos !== end) return false;

  // Commit timestamp & token_count now that strict syntax succeeded.
  updateSeedTimestamp(st, lineTsMs);
  if (infoNull || (!hasLast && !hasTotal)) return true;

  // Avoid allocating `tsStr` unless this line actually emits an event (skips replayed & seeded lines!).
  const tsStr =
    tsE > tsS
      ? equalsAscii(buf, tsS, tsE, st.lastTs)
        ? st.lastTs
        : buf.toString("latin1", tsS, tsE)
      : new Date().toISOString();

  emitTokenCount(
    st,
    hasLast ? lastScratch : null,
    hasTotal ? totalScratch : null,
    tsStr,
    lineTsMs,
    infoModel ?? payloadModel,
  );
  return true;
}

/** General `JSON.parse` fallback for non-canonical lines, turn_context, session_meta with fork, and tests. */
function parseCodexLineFallback(st: CodexState, buf: Buffer, start: number, end: number): void {
  const line = buf.subarray(start, end);
  if (
    !st.seedActive &&
    line.indexOf(B_TOKEN_COUNT) === -1 &&
    line.indexOf(B_USER) === -1 &&
    line.indexOf(B_TURN_CONTEXT) === -1 &&
    line.indexOf(B_SESSION_META) === -1
  ) {
    return;
  }

  let raw: CodexLine;
  try {
    raw = JSON.parse(decoder.decode(line)) as CodexLine;
  } catch {
    return;
  }

  const lineTsMs = isString(raw.timestamp) ? Date.parse(raw.timestamp) : Number.NaN;
  updateSeedTimestamp(st, lineTsMs);

  if (st.byteOffset === 0 && raw.type === "session_meta" && isString(raw.payload?.forked_from_id)) {
    st.seedActive = true;
    return;
  }

  if (raw.type === "turn_context") {
    const m = extractModel(raw);
    if (m) st.currentModel = m;
    return;
  }

  if (raw.type === "response_item" && raw.payload?.role === "user") {
    const tsStr = isString(raw.timestamp) ? raw.timestamp : new Date().toISOString();
    const tsMs = Date.parse(tsStr);
    emitUserEvent(st, tsStr, tsMs);
    return;
  }

  if (raw.type !== "event_msg") return;
  const payload = raw.payload;
  if (payload?.type !== "token_count") return;
  const info = payload.info;
  if (!info) return;

  const last = info.last_token_usage ? usageNums(info.last_token_usage) : null;
  const cumTotal = info.total_token_usage ? usageNums(info.total_token_usage) : null;
  if (!last && !cumTotal) return;

  const tsStr = isString(raw.timestamp) ? raw.timestamp : new Date().toISOString();
  const tsMs = Date.parse(tsStr);
  emitTokenCount(st, last, cumTotal, tsStr, tsMs, extractModel(raw));
}

function processCodexLine(st: CodexState, buf: Buffer, start: number, rawEnd: number): void {
  let end = rawEnd;
  if (end > start && buf[end - 1] === 0x0d) end--;
  if (end - start < 20 || buf[start] !== 0x7b || buf[end - 1] !== 0x7d) return;

  // Canonical Codex prefix: `{"timestamp":"...",("ordinal":N,)?"type":"<TYPE>","payload":{`
  if (matchAscii(buf, start, end, '{"timestamp":"')) {
    const tsS = start + 14;
    const tsE = findSimpleAsciiStringEnd(buf, start + 13, Math.min(end, start + 64));
    if (tsE !== -1) {
      let pos = tsE + 1;
      if (pos < end && buf[pos] === 0x2c) {
        pos++;
        // Optional `"ordinal":<number>,`
        if (matchAscii(buf, pos, end, '"ordinal":')) {
          pos = skipJsonValue(buf, pos + 10, Math.min(end, pos + 32));
          if (pos === -1 || pos >= end || buf[pos] !== 0x2c) {
            parseCodexLineFallback(st, buf, start, end);
            return;
          }
          pos++;
        }

        if (matchAscii(buf, pos, end, '"type":"')) {
          const typeS = pos + 8;
          const typeE = findSimpleAsciiStringEnd(buf, pos + 7, Math.min(end, pos + 80));
          if (typeE !== -1) {
            const typeLen = typeE - typeS;
            const afterType = typeE + 1;

            // Only compute `lineTsMs` when needed (either seedActive or a relevant line type!).
            // Wait: if `!st.seedActive`, we STILL need `prevLineTsMs` ONLY if a future `session_meta`
            // arms `seedActive` — and `session_meta` sets `prevLineTsMs` from its own timestamp!
            // So outside `seedActive`, skipped lines do NOT even need `parseIsoUtcMs`!!

            if (typeLen === 9 && matchAscii(buf, typeS, typeE, "event_msg")) {
              if (matchAscii(buf, afterType, end, ',"payload":{"type":"')) {
                const ptS = afterType + 20;
                if (matchAscii(buf, ptS, end, 'token_count"')) {
                  const parsed = parseIsoUtcMs(buf, tsS, tsE);
                  const lineTsMs = Number.isFinite(parsed)
                    ? parsed
                    : Date.parse(buf.toString("latin1", tsS, tsE));
                  if (tryDirectTokenCount(st, buf, end, ptS + 12, tsS, tsE, lineTsMs)) return;
                  parseCodexLineFallback(st, buf, start, end);
                  return;
                }
                // Any other `event_msg` payload.type (item_completed, task_started, etc.): O(1) skip!
                const ptE = findSimpleAsciiStringEnd(buf, ptS - 1, Math.min(end, ptS + 64));
                if (ptE !== -1) {
                  if (st.seedActive) {
                    const parsed = parseIsoUtcMs(buf, tsS, tsE);
                    updateSeedTimestamp(
                      st,
                      Number.isFinite(parsed) ? parsed : Date.parse(buf.toString("latin1", tsS, tsE)),
                    );
                  }
                  return;
                }
              }
            } else if (typeLen === 13 && matchAscii(buf, typeS, typeE, "response_item")) {
              if (matchAscii(buf, afterType, end, ',"payload":{"type":"')) {
                const ptS = afterType + 20;
                const ptE = findSimpleAsciiStringEnd(buf, ptS - 1, Math.min(end, ptS + 64));
                if (ptE !== -1) {
                  const ptLen = ptE - ptS;
                  if (ptLen === 7 && matchAscii(buf, ptS, ptE, "message")) {
                    // Walk optional keys (`id`, `status`, `phase`, ...) before `role` inside `payload`.
                    let mp = ptE + 1;
                    const mLim = Math.min(end, ptE + 240);
                    let roleS = -1;
                    let roleE = -1;
                    while (mp < mLim && buf[mp] === 0x2c) {
                      mp++;
                      const ke = findSimpleAsciiStringEnd(buf, mp, mLim);
                      if (ke === -1 || ke + 1 >= mLim || buf[ke + 1] !== 0x3a) break;
                      const ks = mp + 1;
                      const kl = ke - ks;
                      const vs = ke + 2;
                      if (kl === 4 && matchAscii(buf, ks, ke, "role")) {
                        if (buf[vs] === 0x22) {
                          const ve = findSimpleAsciiStringEnd(buf, vs, mLim);
                          if (ve !== -1) {
                            roleS = vs + 1;
                            roleE = ve;
                          }
                        }
                        break;
                      }
                      if (kl === 7 && matchAscii(buf, ks, ke, "content")) break;
                      mp = skipJsonValue(buf, vs, mLim);
                      if (mp === -1) break;
                    }
                    if (roleS !== -1) {
                      if (roleE - roleS === 4 && matchAscii(buf, roleS, roleE, "user")) {
                        const parsed = parseIsoUtcMs(buf, tsS, tsE);
                        const lineTsMs = Number.isFinite(parsed)
                          ? parsed
                          : Date.parse(buf.toString("latin1", tsS, tsE));
                        updateSeedTimestamp(st, lineTsMs);
                        const tsStr =
                          tsE > tsS
                            ? equalsAscii(buf, tsS, tsE, st.lastTs)
                              ? st.lastTs
                              : buf.toString("latin1", tsS, tsE)
                            : new Date().toISOString();
                        emitUserEvent(st, tsStr, lineTsMs);
                        return;
                      }
                      // role is assistant / developer / system: O(1) skip!
                      if (st.seedActive) {
                        const parsed = parseIsoUtcMs(buf, tsS, tsE);
                        updateSeedTimestamp(
                          st,
                          Number.isFinite(parsed) ? parsed : Date.parse(buf.toString("latin1", tsS, tsE)),
                        );
                      }
                      return;
                    }
                  } else if (
                    // Non-message response_item types in Codex never carry `payload.role`.
                    (ptLen === 23 && matchAscii(buf, ptS, ptE, "custom_tool_call_output")) ||
                    (ptLen === 16 && matchAscii(buf, ptS, ptE, "custom_tool_call")) ||
                    (ptLen === 9 && matchAscii(buf, ptS, ptE, "reasoning")) ||
                    (ptLen === 20 && matchAscii(buf, ptS, ptE, "function_call_output")) ||
                    (ptLen === 13 && matchAscii(buf, ptS, ptE, "function_call")) ||
                    (ptLen === 16 && matchAscii(buf, ptS, ptE, "additional_tools")) ||
                    (ptLen === 13 && matchAscii(buf, ptS, ptE, "agent_message")) ||
                    (ptLen === 15 && matchAscii(buf, ptS, ptE, "web_search_call")) ||
                    (ptLen === 16 && matchAscii(buf, ptS, ptE, "local_shell_call"))
                  ) {
                    if (st.seedActive) {
                      const parsed = parseIsoUtcMs(buf, tsS, tsE);
                      updateSeedTimestamp(
                        st,
                        Number.isFinite(parsed) ? parsed : Date.parse(buf.toString("latin1", tsS, tsE)),
                      );
                    }
                    return;
                  }
                }
              }
            } else if (typeLen === 12 && matchAscii(buf, typeS, typeE, "turn_context")) {
              parseCodexLineFallback(st, buf, start, end);
              return;
            } else if (typeLen === 12 && matchAscii(buf, typeS, typeE, "session_meta")) {
              if (st.byteOffset === 0) {
                // Only `JSON.parse` the (often large) `session_meta` when `forked_from_id` is present.
                if (buf.subarray(start, end).indexOf(B_FORKED_FROM_ID) !== -1) {
                  parseCodexLineFallback(st, buf, start, end);
                  return;
                }
              }
              if (st.seedActive) {
                const parsed = parseIsoUtcMs(buf, tsS, tsE);
                updateSeedTimestamp(
                  st,
                  Number.isFinite(parsed) ? parsed : Date.parse(buf.toString("latin1", tsS, tsE)),
                );
              }
              return;
            } else {
              // Any other top-level type (`token_usage_record`, `world_state`, `compacted`, etc.): O(1) skip!
              if (st.seedActive) {
                const parsed = parseIsoUtcMs(buf, tsS, tsE);
                updateSeedTimestamp(
                  st,
                  Number.isFinite(parsed) ? parsed : Date.parse(buf.toString("latin1", tsS, tsE)),
                );
              }
              return;
            }
          }
        }
      }
    }
  }

  parseCodexLineFallback(st, buf, start, end);
}

export async function parseCodexFile(opts: ParseCodexOptions): Promise<ParseCodexResult> {
  const { path, byteOffset, prevSessionTotals, prevModel, lookAheadMaxBytes } = opts;

  const sessionId = basename(path, ".jsonl");
  const totals: SessionTotals =
    prevSessionTotals && prevSessionTotals.sessionId === sessionId
      ? {
          ...prevSessionTotals,
          cacheWriteInputTokens: prevSessionTotals.cacheWriteInputTokens ?? 0,
        }
      : {
          sessionId,
          inputTokens: 0,
          outputTokens: 0,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          reasoningTokens: 0,
        };

  const st: CodexState = {
    path,
    byteOffset,
    sessionId,
    lookAheadMaxBytes,
    totals,
    events: [],
    currentModel: byteOffset > 0 ? (prevModel ?? null) : null,
    peeked: byteOffset > 0,
    lastTs: "",
    ixForTs: 0,
    replayedSkipped: 0,
    seenCumulative: prevSessionTotals?.sessionId === sessionId,
    seedActive: false,
    prevLineTsMs: null,
  };

  const scan = scanFileLines(path, byteOffset, (buf, start, end) => processCodexLine(st, buf, start, end));
  if (scan.eofAtStart) {
    return {
      events: [],
      newOffset: scan.newOffset,
      sessionTotals: totals,
      ...(prevModel !== undefined ? { lastModel: prevModel } : {}),
    };
  }

  return {
    events: st.events,
    newOffset: scan.newOffset,
    sessionTotals: totals,
    ...(st.currentModel !== null ? { lastModel: st.currentModel } : {}),
    oversizeSkipped: scan.oversizeSkipped,
    replayedSkipped: st.replayedSkipped,
  };
}
