import { parseClaudeCodeFile } from "./claude-code.ts";
import { parseCodexFile, type SessionTotals } from "./codex.ts";
import { parseCursorTranscriptFile } from "./cursor-jsonl.ts";
import type { FileState, TokenEvent } from "./types.ts";

export type WorkerKind = "claude_code" | "claude_cowork" | "codex" | "cursor_local";

export interface WorkerRequest {
  id: number;
  kind: WorkerKind;
  path: string;
  byteOffset: number;
  mtimeMs: number;
  prevSessionTotals?: SessionTotals;
  prevModel?: string;
  startingLineIndex?: number;
}

export interface WorkerPayload {
  events: TokenEvent[];
  next: FileState;
}

export interface WorkerResponse {
  id: number;
  /** JSON-encoded `WorkerPayload`: transferring one flat string + native `JSON.parse`
   *  is ~8x faster in Bun than structured-cloning thousands of `TokenEvent` objects. */
  json?: string;
  error?: string;
}

declare var self: Worker;

self.onmessage = async (ev: MessageEvent<WorkerRequest>) => {
  const req = ev.data;
  try {
    let payload: WorkerPayload;
    if (req.kind === "claude_code" || req.kind === "claude_cowork") {
      const r = await parseClaudeCodeFile({
        path: req.path,
        byteOffset: req.byteOffset,
        source: req.kind,
      });
      payload = {
        events: r.events,
        next: { path: req.path, mtimeMs: req.mtimeMs, byteOffset: r.newOffset },
      };
    } else if (req.kind === "codex") {
      const r = await parseCodexFile({
        path: req.path,
        byteOffset: req.byteOffset,
        ...(req.prevSessionTotals ? { prevSessionTotals: req.prevSessionTotals } : {}),
        ...(req.prevModel ? { prevModel: req.prevModel } : {}),
      });
      const lastModel = r.lastModel ?? req.prevModel;
      payload = {
        events: r.events,
        next: {
          path: req.path,
          mtimeMs: req.mtimeMs,
          byteOffset: r.newOffset,
          lastSessionTotals: r.sessionTotals,
          ...(lastModel ? { lastModel } : {}),
        },
      };
    } else {
      const r = await parseCursorTranscriptFile({
        path: req.path,
        byteOffset: req.byteOffset,
        fileMtimeMs: req.mtimeMs,
        startingLineIndex: req.startingLineIndex ?? 0,
      });
      payload = {
        events: r.events,
        next: {
          path: req.path,
          mtimeMs: req.mtimeMs,
          byteOffset: r.newOffset,
          transcriptLineIndex: r.nextLineIndex,
        },
      };
    }
    const res: WorkerResponse = { id: req.id, json: JSON.stringify(payload) };
    self.postMessage(res);
  } catch (err) {
    const res: WorkerResponse = {
      id: req.id,
      error: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(res);
  }
};
