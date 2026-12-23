import { stat } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { antigravityMtime, parseAntigravityFile } from "./antigravity.ts";
import { parseClaudeCodeFile } from "./claude-code.ts";
import { parseCodexFile } from "./codex.ts";
import { type CursorCredentials, fetchCursorUsagePages, loadCursorCredentials } from "./cursor-api.ts";
import { parseCursorTranscriptFile } from "./cursor-jsonl.ts";
import { parseCursorLocal } from "./cursor-local.ts";
import { readOpencodeDb } from "./opencode.ts";
import type { WorkerKind, WorkerPayload, WorkerRequest, WorkerResponse } from "./parse-worker.ts";
import {
  cursorStateDbPath,
  listAntigravityFiles,
  listClaudeCodeFiles,
  listClaudeCoworkFiles,
  listCodexFiles,
  listCursorTranscriptFiles,
  listOpencodeDbs,
} from "./paths.ts";
import type { ExtractState, FileState, Source, TokenEvent } from "./types.ts";

/** Internal tag on built-in JSONL parsers so `collect` can parallelize them across Workers. */
const WORKER_KIND = Symbol("workerKind");
type TaggedParse = FileSource["parse"] & { [WORKER_KIND]?: WorkerKind };

function tagWorker(kind: WorkerKind, parse: FileSource["parse"]): TaggedParse {
  (parse as TaggedParse)[WORKER_KIND] = kind;
  return parse as TaggedParse;
}

/** A file-backed source: list its files, parse one from where the last read stopped. */
export interface FileSource {
  id: Source;
  /** The files under `dir`, or under the default locations when there is none. */
  list: (dir?: string) => Promise<string[]>;
  /** When a file last changed, if not its own mtime; null when it is gone. */
  mtime?: (path: string) => Promise<number | null>;
  parse: (
    path: string,
    prev: FileState | undefined,
    mtimeMs: number,
  ) => Promise<{ events: TokenEvent[]; next: FileState }>;
}

const claudeParser = (source: "claude_code" | "claude_cowork"): TaggedParse =>
  tagWorker(source, async (path, prev, mtimeMs) => {
    const r = await parseClaudeCodeFile({ path, byteOffset: prev?.byteOffset ?? 0, source });
    return { events: r.events, next: { path, mtimeMs, byteOffset: r.newOffset } };
  });

export const FILE_SOURCES: readonly FileSource[] = [
  { id: "claude_code", list: listClaudeCodeFiles, parse: claudeParser("claude_code") },
  { id: "claude_cowork", list: listClaudeCoworkFiles, parse: claudeParser("claude_cowork") },
  {
    id: "codex",
    list: listCodexFiles,
    parse: tagWorker("codex", async (path, prev, mtimeMs) => {
      const r = await parseCodexFile({
        path,
        byteOffset: prev?.byteOffset ?? 0,
        ...(prev?.lastSessionTotals ? { prevSessionTotals: prev.lastSessionTotals } : {}),
        ...(prev?.lastModel ? { prevModel: prev.lastModel } : {}),
      });
      const lastModel = r.lastModel ?? prev?.lastModel;
      return {
        events: r.events,
        next: {
          path,
          mtimeMs,
          byteOffset: r.newOffset,
          lastSessionTotals: r.sessionTotals,
          ...(lastModel ? { lastModel } : {}),
        },
      };
    }),
  },
  {
    id: "cursor_local",
    list: listCursorTranscriptFiles,
    parse: tagWorker("cursor_local", async (path, prev, mtimeMs) => {
      const r = await parseCursorTranscriptFile({
        path,
        byteOffset: prev?.byteOffset ?? 0,
        fileMtimeMs: mtimeMs,
        startingLineIndex: prev?.transcriptLineIndex ?? 0,
      });
      return {
        events: r.events,
        next: { path, mtimeMs, byteOffset: r.newOffset, transcriptLineIndex: r.nextLineIndex },
      };
    }),
  },
  {
    id: "antigravity",
    list: listAntigravityFiles,
    mtime: antigravityMtime,
    parse: async (path, prev, mtimeMs) => {
      const r = await parseAntigravityFile({ path, prev: prev?.antigravity, fileMtimeMs: mtimeMs });
      // Not readable right now: keep the last read, so the file is tried again.
      if (!r.cursor) return { events: [], next: prev ?? { path, mtimeMs: 0, byteOffset: 0 } };
      return { events: r.events, next: { path, mtimeMs, byteOffset: 0, antigravity: r.cursor } };
    },
  },
];

/** One event per source, message, request and message type. */
const dedupKey = (e: TokenEvent) => `${e.source}\0${e.messageId}\0${e.requestId ?? ""}\0${e.messageType}`;

export interface Batch {
  events: TokenEvent[];
  /** Apply to the state only once `events` are stored, so a failure re-reads them next time. */
  commit: <S extends ExtractState>(state: S) => S;
}

export interface CollectOptions {
  enabled: ReadonlySet<Source>;
  /** Flush a batch once it holds at least this many events. */
  batchSize?: number;
  sources?: readonly FileSource[];
  /** Read only these folders for a source, in place of its default locations (and env). For
   *  `opencode`, the folders that hold its databases; for `antigravity`, its data dirs. */
  dirs?: Partial<Record<Source, readonly string[]>>;
  cursorDbPath?: string;
  /** Message keys already taken this run. A long-running caller can pass a smaller set, such as one
   *  of hashes. Defaults to a `Set` of the keys. */
  seen?: { has: (key: string) => boolean; add: (key: string) => unknown };
  /** For `cursor_api`: replaces reading the login from `state.vscdb`, and `fetch`. */
  cursorCredentials?: () => CursorCredentials;
  cursorFetch?: typeof fetch;
  now?: () => number;
  onError?: (err: unknown, where: string) => void;
}

/** How often `cursor_api` asks Cursor's dashboard, and how far back it re-reads: Cursor can publish
 *  a request's usage after it finished. */
const CURSOR_API_EVERY_MS = 15 * 60_000;
const CURSOR_API_OVERLAP_MS = 7 * 24 * 60 * 60_000;

/** Files stat'ed at once. */
const STAT_BATCH = 64;

/** Minimum total unread bytes across >= 2 files before spinning up Worker threads. */
const WORKER_MIN_BYTES = 2 * 1024 * 1024;
/** Maximum Worker threads used by a single `collect` run. */
const WORKER_MAX_COUNT = 8;
/** Files at or above this unread size are scheduled LPT-first so giant files never become tail stragglers. */
const BIG_FILE_BYTES = 2 * 1024 * 1024;

async function mtimeOf(path: string): Promise<number | null> {
  try {
    return (await stat(path)).mtimeMs;
  } catch {
    return null;
  }
}

async function statOf(path: string): Promise<{ mtimeMs: number; size: number } | null> {
  try {
    const st = await stat(path);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

interface PendingFileJob {
  kind: WorkerKind;
  path: string;
  prev: FileState | undefined;
  mtimeMs: number;
  unreadBytes: number;
}

/**
 * Reusable pool of Bun Worker threads for parallel JSONL parsing inside `collect`.
 * Automatically disabled when running inside a single-file `$bunfs` compiled binary
 * where the sibling worker script is not separately bundled, or if Worker construction fails.
 */
class ParseWorkerPool {
  readonly workers: Worker[] = [];
  private readonly idle: Worker[] = [];
  private readonly inflight = new Map<
    number,
    {
      worker: Worker;
      path: string;
      resolve: (res: WorkerResponse) => void;
      reject: (err: unknown) => void;
    }
  >();
  private nextId = 1;
  private dead = false;

  static tryCreate(count: number): ParseWorkerPool | null {
    // Inside a single-entrypoint `bun build --compile` binary, `import.meta.url` points into
    // `/$bunfs/` where `./parse-worker.ts` is not bundled unless explicitly passed as an entry.
    if (import.meta.url.includes("/$bunfs/") || typeof Worker === "undefined") return null;
    const pool = new ParseWorkerPool();
    try {
      const url = new URL("./parse-worker.ts", import.meta.url);
      for (let i = 0; i < count; i++) {
        const w = new Worker(url);
        w.onmessage = (ev: MessageEvent<WorkerResponse>) => pool.onMessage(w, ev.data);
        w.onerror = (ev: ErrorEvent) => pool.onWorkerError(w, ev.error ?? new Error(ev.message));
        pool.workers.push(w);
        pool.idle.push(w);
      }
      return pool;
    } catch {
      pool.terminate();
      return null;
    }
  }

  private onMessage(worker: Worker, data: WorkerResponse): void {
    const entry = this.inflight.get(data.id);
    if (!entry) return;
    this.inflight.delete(data.id);
    if (!this.dead) this.idle.push(worker);
    entry.resolve(data);
  }

  private onWorkerError(worker: Worker, err: unknown): void {
    for (const [id, entry] of this.inflight) {
      if (entry.worker === worker) {
        this.inflight.delete(id);
        entry.reject(err);
      }
    }
  }

  async *runJobs(
    jobs: readonly PendingFileJob[],
    onError?: (err: unknown, where: string) => void,
  ): AsyncGenerator<WorkerPayload> {
    // Schedule giant files (>= 2 MB) LPT-first so they start immediately and never become
    // tail stragglers, followed by the remaining files in original order so `nextToEmit`
    // streams continuously (overlapping main-thread JSON.parse/dedup with worker parsing
    // and keeping buffered JSON strings small).
    const big: Array<{ job: PendingFileJob; idx: number }> = [];
    const small: Array<{ job: PendingFileJob; idx: number }> = [];
    for (let idx = 0; idx < jobs.length; idx++) {
      const job = jobs[idx]!;
      if (job.unreadBytes >= BIG_FILE_BYTES) big.push({ job, idx });
      else small.push({ job, idx });
    }
    big.sort((a, b) => b.job.unreadBytes - a.job.unreadBytes);
    const order = [...big, ...small];
    const completed: Array<string | null | undefined> = new Array(jobs.length);
    let cursor = 0;
    let active = 0;
    let nextToEmit = 0;
    let notify: (() => void) | null = null;

    const wake = () => {
      if (notify) {
        const fn = notify;
        notify = null;
        fn();
      }
    };

    const dispatch = () => {
      while (!this.dead && cursor < order.length && this.idle.length > 0) {
        const worker = this.idle.pop()!;
        const { job, idx } = order[cursor++]!;
        const id = this.nextId++;
        active++;
        const req: WorkerRequest = {
          id,
          kind: job.kind,
          path: job.path,
          byteOffset: job.prev?.byteOffset ?? 0,
          mtimeMs: job.mtimeMs,
          ...(job.prev?.lastSessionTotals ? { prevSessionTotals: job.prev.lastSessionTotals } : {}),
          ...(job.prev?.lastModel ? { prevModel: job.prev.lastModel } : {}),
          ...(job.prev?.transcriptLineIndex !== undefined
            ? { startingLineIndex: job.prev.transcriptLineIndex }
            : {}),
        };
        this.inflight.set(id, {
          worker,
          path: job.path,
          resolve: (res) => {
            active--;
            if (res.error !== undefined) {
              onError?.(new Error(res.error), `parse:${job.path}`);
              completed[idx] = null;
            } else if (res.json !== undefined) {
              completed[idx] = res.json;
            } else {
              completed[idx] = null;
            }
            dispatch();
            wake();
          },
          reject: (err) => {
            active--;
            onError?.(err, `parse:${job.path}`);
            completed[idx] = null;
            dispatch();
            wake();
          },
        });
        worker.postMessage(req);
      }
    };

    dispatch();
    while (nextToEmit < jobs.length) {
      if (completed[nextToEmit] === undefined) {
        if (active === 0) break;
        await new Promise<void>((resolve) => {
          notify = resolve;
        });
        continue;
      }
      while (nextToEmit < jobs.length && completed[nextToEmit] !== undefined) {
        const json = completed[nextToEmit];
        completed[nextToEmit] = undefined;
        nextToEmit++;
        if (json !== null && json !== undefined) {
          yield JSON.parse(json) as WorkerPayload;
        }
      }
    }
  }

  terminate(): void {
    if (this.dead) return;
    this.dead = true;
    for (const w of this.workers) {
      try {
        w.terminate();
      } catch {
        // ignore
      }
    }
    this.workers.length = 0;
    this.idle.length = 0;
  }
}

/**
 * Walk every enabled source and yield batches of new events. Reading resumes
 * from the offsets in `state`; each batch's `commit` advances them. A caller
 * that stops early (send failed) just re-reads the same bytes next time.
 */
export async function* collect(state: ExtractState, opts: CollectOptions): AsyncGenerator<Batch> {
  const batchSize = opts.batchSize ?? 5000;
  const sources = opts.sources ?? FILE_SOURCES;
  const seen = opts.seen ?? new Set<string>();
  let events: TokenEvent[] = [];
  let pending: FileState[] = [];

  const take = (evs: TokenEvent[]) => {
    for (const e of evs) {
      const k = dedupKey(e);
      if (seen.has(k)) continue;
      seen.add(k);
      events.push(e);
    }
  };
  const flush = (): Batch => {
    const batch = { events, files: pending };
    events = [];
    pending = [];
    return {
      events: batch.events,
      commit: (s) => {
        const files = { ...s.files };
        for (const f of batch.files) files[f.path] = f;
        return { ...s, files };
      },
    };
  };

  const present = new Set<string>();
  let pool: ParseWorkerPool | null = null;
  let poolUnavailable = false;

  try {
    // Collect built-in JSONL jobs across enabled sources so we can run them in one
    // parallel LPT pass when total unread volume justifies Worker threads.
    const deferredJobs: PendingFileJob[] = [];
    const deferredParsers = new Map<WorkerKind, FileSource["parse"]>();
    let totalUnreadBytes = 0;

    for (const source of sources) {
      if (!opts.enabled.has(source.id)) continue;
      let paths: string[] = [];
      try {
        const dirs = opts.dirs?.[source.id];
        paths = dirs
          ? [...new Set((await Promise.all(dirs.map((dir) => source.list(dir)))).flat())]
          : await source.list();
      } catch (err) {
        opts.onError?.(err, `list:${source.id}`);
      }

      const workerKind = source.mtime === undefined ? (source.parse as TaggedParse)[WORKER_KIND] : undefined;
      if (workerKind !== undefined) {
        deferredParsers.set(workerKind, source.parse);
        for (let i = 0; i < paths.length; i += STAT_BATCH) {
          const batch = paths.slice(i, i + STAT_BATCH);
          const stats = await Promise.all(batch.map(statOf));
          for (const [j, path] of batch.entries()) {
            present.add(path);
            const st = stats[j];
            if (!st) continue;
            const prev = state.files[path];
            if (prev && st.mtimeMs <= prev.mtimeMs) continue;
            const unreadBytes = Math.max(0, st.size - (prev?.byteOffset ?? 0));
            totalUnreadBytes += unreadBytes;
            deferredJobs.push({ kind: workerKind, path, prev, mtimeMs: st.mtimeMs, unreadBytes });
          }
        }
        continue;
      }

      // Custom parser or custom mtime source (e.g. Antigravity): run inline.
      for (let i = 0; i < paths.length; i += STAT_BATCH) {
        const batch = paths.slice(i, i + STAT_BATCH);
        const mtimes = await Promise.all(batch.map(source.mtime ?? mtimeOf));
        for (const [j, path] of batch.entries()) {
          present.add(path);
          const mtimeMs = mtimes[j];
          if (mtimeMs === null || mtimeMs === undefined) continue;
          const prev = state.files[path];
          if (prev && mtimeMs <= prev.mtimeMs) continue;
          try {
            const r = await source.parse(path, prev, mtimeMs);
            take(r.events);
            pending.push(r.next);
          } catch (err) {
            opts.onError?.(err, `parse:${path}`);
          }
          if (events.length >= batchSize) yield flush();
        }
      }
    }

    if (deferredJobs.length > 0) {
      if (deferredJobs.length >= 2 && totalUnreadBytes >= WORKER_MIN_BYTES && !poolUnavailable) {
        const workerCount = Math.min(
          WORKER_MAX_COUNT,
          deferredJobs.length,
          Math.max(2, availableParallelism() >> 1),
        );
        pool = ParseWorkerPool.tryCreate(workerCount);
        if (!pool) poolUnavailable = true;
      }

      if (pool) {
        for await (const r of pool.runJobs(deferredJobs, opts.onError)) {
          take(r.events);
          pending.push(r.next);
          if (events.length >= batchSize) yield flush();
        }
      } else {
        for (const job of deferredJobs) {
          const parse = deferredParsers.get(job.kind)!;
          try {
            const r = await parse(job.path, job.prev, job.mtimeMs);
            take(r.events);
            pending.push(r.next);
          } catch (err) {
            opts.onError?.(err, `parse:${job.path}`);
          }
          if (events.length >= batchSize) yield flush();
        }
      }
    }
  } finally {
    pool?.terminate();
  }

  if (opts.enabled.has("cursor_local")) {
    const dbPath = opts.cursorDbPath ?? cursorStateDbPath();
    const dbMtimeMs = await mtimeOf(dbPath);
    if (dbMtimeMs !== null) {
      const lastRowid = state.cursorLocal?.dbPath === dbPath ? state.cursorLocal.lastRowid : 0;
      try {
        const r = parseCursorLocal({ dbPath, lastRowid, dbMtimeMs });
        take(r.events);
        const batch = flush();
        yield {
          events: batch.events,
          commit: (s) => ({ ...batch.commit(s), cursorLocal: { dbPath, lastRowid: r.newRowid } }),
        };
      } catch (err) {
        opts.onError?.(err, `parse:${dbPath}`);
      }
    }
  }

  // A batch per page of each database table, checkpointed at that page's last row.
  if (opts.enabled.has("opencode")) {
    const dirs = opts.dirs?.opencode;
    const dbPaths = dirs ? [...new Set(dirs.flatMap((dir) => listOpencodeDbs(dir)))] : listOpencodeDbs();
    for (const dbPath of dbPaths) {
      try {
        for (const page of readOpencodeDb({ dbPath, prev: state.opencode?.[dbPath] })) {
          take(page.events);
          const batch = flush();
          yield {
            events: batch.events,
            commit: (s) => {
              const next = batch.commit(s);
              const db = { ...next.opencode?.[dbPath], [page.table]: page.cursor };
              return { ...next, opencode: { ...next.opencode, [dbPath]: db } };
            },
          };
        }
      } catch (err) {
        opts.onError?.(err, `parse:${dbPath}`);
      }
    }
  }

  // The dashboard's whole window is checkpointed once its last page is read; an earlier failure
  // re-reads the window, with the same message ids, next time.
  const now = (opts.now ?? Date.now)();
  if (
    (opts.enabled.has("cursor_api") || opts.enabled.has("grok_bot")) &&
    now - (state.cursorApi?.checkedAt ?? 0) >= CURSOR_API_EVERY_MS
  ) {
    const dbPath = opts.cursorDbPath ?? cursorStateDbPath();
    if (opts.cursorCredentials || (await mtimeOf(dbPath)) !== null) {
      try {
        const credentials = opts.cursorCredentials ?? (() => loadCursorCredentials(dbPath));
        const accountId = credentials().accountId;
        const since =
          state.cursorApi?.accountId === accountId
            ? Math.max(0, state.cursorApi.checkedAt - CURSOR_API_OVERLAP_MS)
            : 0;
        for await (const r of fetchCursorUsagePages({
          dbPath,
          since,
          until: now,
          credentials,
          expectedAccountId: accountId,
          fetch: opts.cursorFetch,
        })) {
          take(r.events.filter((e) => opts.enabled.has(e.source)));
          const batch = flush();
          yield {
            events: batch.events,
            commit: (s) =>
              r.done ? { ...batch.commit(s), cursorApi: { accountId, checkedAt: now } } : batch.commit(s),
          };
        }
      } catch (err) {
        opts.onError?.(err, "cursor_api");
      }
    }
  }

  // Final batch also forgets files that no longer exist on disk.
  const last = flush();
  yield {
    events: last.events,
    commit: (s) => {
      const next = last.commit(s);
      const files: ExtractState["files"] = {};
      for (const [path, f] of Object.entries(next.files)) if (present.has(path)) files[path] = f;
      return { ...next, files };
    },
  };
}
