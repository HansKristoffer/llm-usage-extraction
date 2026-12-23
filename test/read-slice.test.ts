import { describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseClaudeCodeFile } from "../src/claude-code.ts";
import { parseCodexFile } from "../src/codex.ts";
import { parseCursorTranscriptFile } from "../src/cursor-jsonl.ts";
import { intEndPos, parseIsoUtcMs, parseNonNegInt, skipJsonString } from "../src/json-bytes.ts";
import { MAX_READ_BYTES, readNewlineLines, scanFileLines } from "../src/read-slice.ts";

async function tempFile(contents: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "read-slice-test-"));
  const path = join(dir, "data.jsonl");
  await writeFile(path, contents);
  return path;
}

/** Drain the generator, collecting lines, oversize-drop count, final offset. */
async function drain(
  path: string,
  byteOffset: number,
  maxBytes?: number,
): Promise<{ lines: string[]; oversize: number; newOffset: number; reads: number }> {
  const lines: string[] = [];
  let oversize = 0;
  let newOffset = byteOffset;
  let reads = 0;
  for await (const r of readNewlineLines(Bun.file(path), byteOffset, maxBytes)) {
    reads++;
    newOffset = r.newOffset;
    if (r.kind === "line") lines.push(r.text);
    else if (r.kind === "oversize") oversize++;
  }
  return { lines, oversize, newOffset, reads };
}

describe("readNewlineLines", () => {
  it("yields each line of a small file and advances to EOF", async () => {
    const body = "a\nb\nc\n";
    const path = await tempFile(body);
    const r = await drain(path, 0);
    expect(r.lines).toEqual(["a", "b", "c"]);
    expect(r.newOffset).toBe(Buffer.byteLength(body, "utf8"));
  });

  it("leaves an unterminated trailing line for the next read", async () => {
    const path = await tempFile("a\nb\npartial-no-newline");
    const r = await drain(path, 0);
    expect(r.lines).toEqual(["a", "b"]);
    expect(r.newOffset).toBe(Buffer.byteLength("a\nb\n", "utf8"));
  });

  it("skips blank lines but still advances the offset past them", async () => {
    const body = "a\n\n\nb\n";
    const path = await tempFile(body);
    const r = await drain(path, 0);
    expect(r.lines).toEqual(["a", "b"]);
    expect(r.newOffset).toBe(Buffer.byteLength(body, "utf8"));
  });

  it("consumes a file far larger than the window across many small windows", async () => {
    const want = Array.from({ length: 200 }, (_, i) => `line-${i}`);
    const body = want.map((l) => `${l}\n`).join("");
    const path = await tempFile(body);
    const r = await drain(path, 0, 16); // 16-byte windows force re-reads
    expect(r.lines).toEqual(want);
    expect(r.newOffset).toBe(Buffer.byteLength(body, "utf8"));
  });

  it("resumes correctly from a saved mid-file offset", async () => {
    const body = "one\ntwo\nthree\n";
    const path = await tempFile(body);
    const mid = Buffer.byteLength("one\n", "utf8");
    const r = await drain(path, mid, 16);
    expect(r.lines).toEqual(["two", "three"]);
    expect(r.newOffset).toBe(Buffer.byteLength(body, "utf8"));
  });

  it("returns nothing when starting at or past EOF", async () => {
    const path = await tempFile("a\nb\n");
    const size = Bun.file(path).size;
    const r = await drain(path, size);
    expect(r.lines).toEqual([]);
    expect(r.reads).toBe(0);
  });

  // --- oversized single line (longer than the window) ----------------------

  it("discards an oversized line entirely, reports it, and keeps the next line", async () => {
    const huge = "x".repeat(100);
    const body = `${huge}\nafter\n`;
    const path = await tempFile(body);
    const r = await drain(path, 0, 8); // window far smaller than the huge line
    expect(r.lines).toEqual(["after"]); // the huge line is dropped, not yielded
    expect(r.oversize).toBe(1); // the drop is reported, not silent
    expect(r.newOffset).toBe(Buffer.byteLength(body, "utf8")); // reached EOF
  });

  it("keeps a record whose content is exactly maxBytes; drops one byte longer", async () => {
    const atLimit = "x".repeat(8);
    const overLimit = "y".repeat(9);
    const body = `${atLimit}\n${overLimit}\nz\n`;
    const path = await tempFile(body);
    const r = await drain(path, 0, 8);
    expect(r.lines).toEqual([atLimit, "z"]);
    expect(r.oversize).toBe(1);
    expect(r.newOffset).toBe(Buffer.byteLength(body, "utf8"));
  });

  it("does not yield the JSON suffix of an oversized line as a record", async () => {
    const oversized = `${" ".repeat(200)}{"type":"real"}`;
    const body = `${oversized}\n{"type":"next"}\n`;
    const path = await tempFile(body);
    const r = await drain(path, 0, 16);
    expect(r.lines).toEqual(['{"type":"next"}']);
    expect(r.lines.some((l) => l.includes('"real"'))).toBe(false);
    expect(r.oversize).toBe(1);
  });

  it("never stalls: an unterminated oversized tail leaves the offset put", async () => {
    const body = "y".repeat(1000); // no newline
    const path = await tempFile(body);
    const r = await drain(path, 0, 8);
    expect(r.lines).toEqual([]);
    expect(r.oversize).toBe(0);
    expect(r.newOffset).toBe(0);
  });

  // --- UTF-8 correctness ---------------------------------------------------

  it("decodes multi-byte lines with byte-accurate offsets under a small window", async () => {
    const body = "ab\nc€d\n€\n";
    const path = await tempFile(body);
    const r = await drain(path, 0, 8);
    expect(r.lines).toEqual(["ab", "c€d", "€"]);
    expect(r.newOffset).toBe(Buffer.byteLength(body, "utf8"));
  });

  it("decodes multi-byte lines that fit within one window", async () => {
    const body = "héllo-✓\nสวัสดี\n";
    const path = await tempFile(body);
    const r = await drain(path, 0);
    expect(r.lines).toEqual(["héllo-✓", "สวัสดี"]);
    expect(r.newOffset).toBe(Buffer.byteLength(body, "utf8"));
  });

  // --- contract guards -----------------------------------------------------

  it("throws on a non-positive maxBytes instead of looping forever", async () => {
    const path = await tempFile("a\n");
    await expect(drain(path, 0, 0)).rejects.toThrow(/maxBytes/);
    await expect(drain(path, 0, -1)).rejects.toThrow(/maxBytes/);
  });

  it("defaults to a window well under the string-length ceiling", () => {
    expect(MAX_READ_BYTES).toBeGreaterThan(0);
    expect(MAX_READ_BYTES).toBeLessThanOrEqual(512 * 1024 * 1024);
  });
});

describe("scanFileLines", () => {
  const MB = 1024 * 1024;

  function scanAll(path: string, byteOffset = 0, maxLineBytes = MAX_READ_BYTES) {
    const lines: string[] = [];
    const r = scanFileLines(
      path,
      byteOffset,
      (buf, s, e) => {
        lines.push(buf.toString("utf8", s, e));
      },
      maxLineBytes,
    );
    return { lines, ...r };
  }

  it("returns eofAtStart on missing files and offsets at or past EOF", async () => {
    expect(scanAll(join(tmpdir(), "no-such-file-scan-test.jsonl"))).toEqual({
      lines: [],
      newOffset: 0,
      oversizeSkipped: 0,
      eofAtStart: true,
    });
    const path = await tempFile("abc\n");
    expect(scanAll(path, 4)).toEqual({ lines: [], newOffset: 4, oversizeSkipped: 0, eofAtStart: true });
    expect(scanAll(path, 99)).toEqual({ lines: [], newOffset: 4, oversizeSkipped: 0, eofAtStart: true });
  });

  it("keeps lines longer than a window and stops early when onLine returns false", async () => {
    const sizes = [MB, MB - 1, 10, 3 * MB, 700_000, 400_000, 2 * MB + 5, 1];
    const lines = sizes.map((size, i) => String(i).repeat(size));
    const path = await tempFile(`${lines.join("\n")}\n`);
    const r = scanAll(path);
    expect(r.lines.map((line) => [line[0], line.length])).toEqual(sizes.map((size, i) => [String(i), size]));

    const early: string[] = [];
    const stop = scanFileLines(path, 0, (buf, s, e) => {
      early.push(buf.toString("utf8", s, Math.min(e, s + 1)));
      if (early.length === 2) return false;
    });
    expect(early).toEqual(["0", "1"]);
    expect(stop.newOffset).toBe(MB + 1 + (MB - 1) + 1);
    await rm(path);
  });

  it("drops a line over the 64 MB cap and keeps one right at it", async () => {
    const path = await tempFile(`a\n${"x".repeat(MAX_READ_BYTES + 1)}\nb\n`);
    expect(scanAll(path)).toMatchObject({ lines: ["a", "b"], oversizeSkipped: 1 });
    await writeFile(path, `a\n${"x".repeat(MAX_READ_BYTES)}\nb\n`);
    const kept = scanAll(path);
    expect(kept.lines.map((line) => line.length)).toEqual([1, MAX_READ_BYTES, 1]);
    await writeFile(path, `a\n${"x".repeat(MAX_READ_BYTES + 5)}`);
    expect(scanAll(path)).toEqual({ lines: ["a"], oversizeSkipped: 0, newOffset: 2, eofAtStart: false });
    await rm(path);
  }, 20_000);
});

describe("json-bytes helpers and fast-path edge cases", () => {
  it("parseIsoUtcMs matches Date.parse across leap years, fractional seconds, and rejects invalid dates", () => {
    const samples = [
      "1970-01-01T00:00:00Z",
      "2000-02-29T23:59:59.999Z",
      "2024-02-29T12:34:56.7Z",
      "2026-05-01T00:00:00.123456Z",
      "2099-12-31T23:59:59.000Z",
    ];
    for (const s of samples) {
      const b = Buffer.from(s);
      expect(parseIsoUtcMs(b, 0, b.length)).toBe(Date.parse(s));
    }
    for (const bad of [
      "2025-02-29T00:00:00Z",
      "2026-05-01T00:00:00+02:00",
      "2026-13-01T00:00:00Z",
      "not-a-date",
    ]) {
      const b = Buffer.from(bad);
      expect(Number.isNaN(parseIsoUtcMs(b, 0, b.length))).toBe(true);
    }
  });

  it("skipJsonString handles escaped quotes and consecutive backslashes accurately", () => {
    const cases: Array<[string, number]> = [
      ['"hello"', 7],
      ['"a\\"b"', 6],
      ['"a\\\\"rest', 5],
      ['"a\\\\\\"b"rest', 8],
    ];
    for (const [src, want] of cases) {
      const b = Buffer.from(src);
      expect(skipJsonString(b, 0, b.length)).toBe(want);
    }
    expect(skipJsonString(Buffer.from('"unterminated'), 0, 13)).toBe(-1);
  });

  it("parseNonNegInt parses non-negative integers and rejects floats/negatives/leading zeros", () => {
    const b1 = Buffer.from("0,42,-5,1.5,1e3,01");
    expect(parseNonNegInt(b1, 0, b1.length)).toBe(0);
    expect(intEndPos).toBe(1);
    expect(parseNonNegInt(b1, 2, b1.length)).toBe(42);
    expect(intEndPos).toBe(4);
    expect(parseNonNegInt(b1, 5, b1.length)).toBe(-1);
    expect(parseNonNegInt(b1, 8, b1.length)).toBe(-1);
    expect(parseNonNegInt(b1, 12, b1.length)).toBe(-1);
    expect(parseNonNegInt(b1, 16, b1.length)).toBe(-1);
  });

  it("canonical Claude Code, Codex, and Cursor fast paths handle escapes, surrogate pairs, and fallback shapes", async () => {
    // Canonical Claude Code assistant with wireToolInputs + escaped sessionId fallback + user prompt
    const ccPath = await tempFile(
      `${[
        JSON.stringify({
          parentUuid: null,
          isSidechain: false,
          message: {
            model: "claude-opus-4-7",
            id: "msg-canon",
            type: "message",
            role: "assistant",
            content: [{ type: "text", text: 'contains "usage":{"input_tokens":999} inside content' }],
            usage: {
              input_tokens: 12,
              cache_creation_input_tokens: 34,
              cache_read_input_tokens: 56,
              cache_creation: { ephemeral_5m_input_tokens: 34 },
              output_tokens: 78,
            },
          },
          wireToolInputs: { huge: "x".repeat(4000) },
          requestId: "req-canon",
          type: "assistant",
          uuid: "u-asst",
          timestamp: "2026-06-01T12:00:00.500Z",
          sessionId: "sess-1",
        }),
        JSON.stringify({
          parentUuid: "u-asst",
          isSidechain: false,
          type: "user",
          message: {
            role: "user",
            content: [
              { type: "text", text: "prompt" },
              { type: "tool_result", content: "ok" },
            ],
          },
          uuid: "u-late-tr",
          timestamp: "2026-06-01T12:00:01.000Z",
          sessionId: "sess-1",
        }),
        JSON.stringify({
          parentUuid: "u-asst",
          isSidechain: false,
          type: "user",
          message: { role: "user", content: "real human prompt" },
          uuid: "u-human",
          timestamp: "2026-06-01T12:00:02.000Z",
          sessionId: "sess-1",
        }),
      ].join("\n")}\n`,
    );
    const cc = await parseClaudeCodeFile({ path: ccPath, byteOffset: 0 });
    expect(cc.events.map((e) => [e.messageType, e.messageId, e.inputTokens, e.outputTokens])).toEqual([
      ["assistant", "msg-canon", 12, 78],
      ["user", "u-human", 0, 0],
    ]);

    // Canonical Codex response_item with `id` and `status` before `role`
    const cxPath = await tempFile(
      `${[
        JSON.stringify({
          timestamp: "2026-06-01T12:00:00.000Z",
          type: "turn_context",
          payload: { model: "gpt-5.4" },
        }),
        JSON.stringify({
          timestamp: "2026-06-01T12:00:01.000Z",
          type: "response_item",
          payload: { type: "message", id: "msg_1", status: "completed", role: "assistant", content: [] },
        }),
        JSON.stringify({
          timestamp: "2026-06-01T12:00:02.000Z",
          type: "response_item",
          payload: { type: "message", id: "msg_2", status: "completed", role: "user", content: [] },
        }),
      ].join("\n")}\n`,
    );
    const cx = await parseCodexFile({ path: cxPath, byteOffset: 0 });
    expect(cx.events.map((e) => [e.messageType, e.model])).toEqual([["user", "gpt-5.4"]]);

    // Canonical Cursor assistant line with 4-byte emoji (UTF-16 surrogate pair = length 2) + escapes
    const text = 'hi\n"🚀"€\\';
    const cuPath = await tempFile(
      `${JSON.stringify({ role: "assistant", message: { content: [{ type: "text", text }] } })}\n`,
    );
    const cu = await parseCursorTranscriptFile({
      path: cuPath,
      byteOffset: 0,
      fileMtimeMs: 1_780_000_000_000,
    });
    expect(cu.events[0]!.outputTokens).toBe(Math.ceil(text.length / 4));
  });
});
