import { closeSync, fstatSync, openSync, readSync } from "node:fs";

/**
 * Bounded, newline-aligned line reads for the JSONL session parsers.
 *
 * `file.slice(byteOffset).text()` would materialize the entire unread
 * remainder of a session file as one string. A multi-GB session log (a runaway
 * Codex rollout, say) then exceeds the JS engine's max string length, which a
 * compiled Bun binary hits as a native abort (EXC_BREAKPOINT / SIGTRAP) that
 * bypasses the parsers' try/catch — so a single oversized file crashes the
 * process on every read and no usage is ever extracted.
 *
 * The readers here take the remainder in capped byte windows and never hold
 * more than `MAX_READ_BYTES` of bytes (plus one line) at once, while still
 * consuming the whole file in a single pass so callers that skip unchanged
 * files by mtime keep working.
 */

/** ASCII line feed. A 0x0A byte never occurs inside a multi-byte UTF-8
 *  sequence (continuation/lead bytes are all >= 0x80), so scanning raw bytes
 *  for it splits lines without ever cutting a character. */
const NEWLINE = 0x0a;

const decoder = new TextDecoder();

/**
 * Largest record (line content, excluding the newline) we materialize as one
 * string. Kept well under the ~512 MiB string-length ceiling where a compiled
 * Bun binary was observed to abort. A record longer than this can't be held safely,
 * so it is discarded (see below) rather than risking the abort; multi-MB
 * tool-result records stay comfortably within it.
 */
export const MAX_READ_BYTES = 64 * 1024 * 1024;

/** Bytes read at once. 1 MB keeps syscalls low; grows up to the longest line kept. */
const WINDOW_BYTES = 1024 * 1024;
/** Largest grown buffer retained in `spare` across files so multi-MB lines don't reallocate per file. */
const MAX_SPARE_BYTES = 4 * 1024 * 1024;

/** A reusable buffer for the next read, instead of allocating per file. */
let spare: Buffer | undefined;

function takeSpare(): Buffer {
  const buffer = spare ?? Buffer.allocUnsafe(WINDOW_BYTES);
  spare = undefined;
  return buffer;
}

export interface ScanFileResult {
  newOffset: number;
  oversizeSkipped: number;
  /** True when the file was missing or `byteOffset >= fileSize` before reading any bytes. */
  eofAtStart: boolean;
}

/**
 * Synchronous, zero-allocation line scanner over a file starting at `byteOffset`.
 *
 * Calls `onLine(buf, start, end)` for every non-empty newline-terminated line whose byte
 * length is at most `maxLineBytes` (excluding `\n`). Returning `false` stops scanning early.
 * Reuses a single module-level buffer so small incremental reads do zero buffer allocations
 * and zero `stat` syscalls when unread bytes are present.
 */
export function scanFileLines(
  path: string,
  byteOffset: number,
  onLine: (buf: Buffer, start: number, end: number) => unknown,
  maxLineBytes: number = MAX_READ_BYTES,
  stopOffset: number = Number.POSITIVE_INFINITY,
): ScanFileResult {
  if (!(maxLineBytes > 0)) {
    throw new RangeError(`maxBytes must be a positive number, got ${maxLineBytes}`);
  }
  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { newOffset: 0, oversizeSkipped: 0, eofAtStart: true };
    }
    throw err;
  }
  let buffer = takeSpare();
  const maxBuf = maxLineBytes + 1;
  let held = 0;
  let next = byteOffset;
  let newOffset = byteOffset;
  let oversizeSkipped = 0;
  let discardStart = -1;
  let readAny = false;

  try {
    while (next < stopOffset) {
      const cap = buffer.length - held;
      const want = stopOffset === Number.POSITIVE_INFINITY ? cap : Math.min(cap, stopOffset - next);
      if (want <= 0) break;
      const count = readSync(fd, buffer, held, want, next);
      if (count === 0) {
        if (!readAny) {
          const totalSize = fstatSync(fd).size;
          if (byteOffset >= totalSize) {
            return { newOffset: totalSize, oversizeSkipped: 0, eofAtStart: true };
          }
        }
        break;
      }
      readAny = true;
      next += count;
      held += count;

      const offset = next - held;
      const view = held === buffer.length ? buffer : buffer.subarray(0, held);
      let start = 0;
      for (let nl = view.indexOf(NEWLINE); nl !== -1; nl = view.indexOf(NEWLINE, start)) {
        const lineEndOffset = offset + nl + 1;
        if (discardStart !== -1) {
          oversizeSkipped++;
          discardStart = -1;
        } else if (nl - start > maxLineBytes) {
          oversizeSkipped++;
        } else if (nl > start) {
          if (onLine(buffer, start, nl) === false) {
            return { newOffset: lineEndOffset, oversizeSkipped, eofAtStart: false };
          }
        }
        start = nl + 1;
      }
      if (start > 0) newOffset = offset + start;

      if (discardStart !== -1) {
        held = 0;
      } else {
        const rem = held - start;
        if (rem > 0 && start > 0) buffer.copyWithin(0, start, held);
        held = rem;
        if (held > maxLineBytes) {
          discardStart = next - held;
          held = 0;
        } else if (held === buffer.length) {
          const larger = Buffer.allocUnsafe(Math.min(held * 2, maxBuf));
          buffer.copy(larger);
          buffer = larger;
        }
      }
    }
  } finally {
    closeSync(fd);
    if (buffer.length >= WINDOW_BYTES && buffer.length <= MAX_SPARE_BYTES) spare = buffer;
  }

  return { newOffset, oversizeSkipped, eofAtStart: false };
}

/**
 * One unit of progress from `readNewlineLines`. A discriminated union so an
 * oversized-record drop is an explicit, visible state — never silently folded
 * into a plain offset advance. Callers always adopt `newOffset`.
 *
 *  - `line`:     a decoded JSONL line (no trailing newline) to parse.
 *  - `advance`:  bytes consumed (blank lines / window boundary), nothing to do.
 *  - `oversize`: a record longer than `maxBytes` was dropped (its `bytes` were
 *                skipped). The caller should surface this — it is data loss.
 */
export type LineRead =
  | { kind: "line"; text: string; newOffset: number }
  | { kind: "advance"; newOffset: number }
  | { kind: "oversize"; bytes: number; newOffset: number };

/**
 * Yield the lines of `file` starting at `byteOffset`, holding at most `maxBytes`
 * of raw bytes at once. The caller advances its saved offset to the latest
 * `newOffset` (including for `advance`/`oversize` reads, so progress is never
 * lost).
 *
 * A trailing line with no terminator (a file still being written) is left
 * unconsumed for the next read. A single record longer than `maxBytes` can't be
 * held as one string, so it is discarded through its terminating newline — its
 * bytes are skipped a window at a time (guaranteeing forward progress), its
 * suffix is *not* emitted as a record, and an `oversize` read reports the drop.
 */
export async function* readNewlineLines(
  file: ReturnType<typeof Bun.file>,
  byteOffset: number,
  maxBytes: number = MAX_READ_BYTES,
): AsyncGenerator<LineRead> {
  if (!(maxBytes > 0)) {
    throw new RangeError(`maxBytes must be a positive number, got ${maxBytes}`);
  }
  const totalSize = file.size;
  // One byte past `maxBytes`, so a record whose content is exactly `maxBytes`
  // long still has its terminating newline in the buffer (records up to
  // `maxBytes` are kept; only longer ones are discarded).
  const largest = Math.min(maxBytes + 1, totalSize - byteOffset);
  if (!(largest > 0)) return;
  let buffer = largest >= WINDOW_BYTES ? takeSpare() : Buffer.allocUnsafe(largest);
  let held = 0;
  let next = byteOffset;
  let discardStart = -1;

  try {
    while (next < totalSize) {
      const want = Math.min(buffer.length - held, totalSize - next);
      const bytes = await file.slice(next, next + want).bytes();
      if (bytes.length === 0) return;
      buffer.set(bytes, held);
      next += bytes.length;
      held += bytes.length;

      const window = buffer.subarray(0, held);
      const offset = next - held;
      let start = 0;
      for (let nl = window.indexOf(NEWLINE); nl !== -1; nl = window.indexOf(NEWLINE, start)) {
        const newOffset = offset + nl + 1;
        if (discardStart !== -1) {
          yield { kind: "oversize", bytes: newOffset - discardStart, newOffset };
          discardStart = -1;
        } else if (nl - start > maxBytes) {
          yield { kind: "oversize", bytes: nl - start + 1, newOffset };
        } else if (nl > start) {
          yield { kind: "line", text: decoder.decode(window.subarray(start, nl)), newOffset };
        }
        start = nl + 1;
      }
      if (start > 0) yield { kind: "advance", newOffset: offset + start };

      if (discardStart !== -1) {
        held = 0;
      } else {
        buffer.copyWithin(0, start, held);
        held -= start;
        if (held > maxBytes) {
          discardStart = next - held;
          held = 0;
        } else if (held === buffer.length) {
          const larger = Buffer.allocUnsafe(Math.min(held * 2, largest));
          buffer.copy(larger);
          buffer = larger;
        }
      }
    }
  } finally {
    if (buffer.length >= WINDOW_BYTES && buffer.length <= MAX_SPARE_BYTES) spare = buffer;
  }
}
