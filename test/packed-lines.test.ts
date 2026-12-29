import "./isolate.ts";

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { closeSync, openSync, symlinkSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import * as zlib from "node:zlib";
import { defaultDeps, type FsDeps } from "../src/fsafe.ts";
import { type LineOptions, type Row, readRows } from "../src/lines.ts";
import { type PackedOptions, type CreateZstd, readPackedRows } from "../src/packed-lines.ts";
import { installSuiteGuard, makeSandbox } from "./helpers.ts";

installSuiteGuard();

const KIB = 1024;
const MIB = 1024 * KIB;
// The decoder gives its data in pieces of at most this many bytes.
const PIECE = 64 * KIB;
// A Node with no zstd can not make the packed files.
const NEEDS_ZSTD = { skip: typeof zlib.zstdCompressSync === "function" ? false : "this Node has no zstd" };

const pack = (text: string | Buffer): Buffer => zlib.zstdCompressSync(Buffer.from(text));
const rowLine = (n: number, more = ""): string => `${JSON.stringify({ n, more })}\n`;
const rowLines = (count: number, more = ""): string => Array.from({ length: count }, (_, n) => rowLine(n, more)).join("");
// A skippable frame: a magic, the length of its content, and content that holds no data.
const skippable = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 3, 0, 0, 0, 1, 2, 3]);

// One frame that states its window, with the text in one raw block. 17 gives a window of 2^27.
function windowFrame(exponent: number, text: string): Buffer {
  const block = Buffer.alloc(3);
  block.writeUIntLE((text.length << 3) | 1, 0, 3);
  return Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, exponent << 3]), block, Buffer.from(text)]);
}

function fileOf(t: TestContext, content: Buffer | string, name = "log.jsonl.zst") {
  const box = makeSandbox(t);
  const path = box.path(name);
  writeFileSync(path, content, { mode: 0o600 });
  return { box, path };
}

async function read(path: string, options: Partial<PackedOptions> = {}, deps?: FsDeps, zstd?: CreateZstd | null) {
  const rows: Row[] = [];
  const result = await readPackedRows(path, { maxBytes: 256 * MIB, ...options }, (row) => rows.push(row), deps, zstd);
  return { rows, result };
}

// Keeps each decoder that the reader makes, and counts the bytes that it gave.
function watched() {
  const made: zlib.ZstdDecompress[] = [];
  let given = 0;
  const create: CreateZstd = (options) => {
    const stream = zlib.createZstdDecompress(options);
    made.push(stream);
    stream.on("data", (piece: Buffer) => { given += piece.length; });
    return stream;
  };
  return { create, made, given: () => given };
}

// The system gives the lowest free number, so a descriptor that stays open moves it up.
function nextDescriptor(path: string): number {
  const fd = openSync(path, "r");
  closeSync(fd);
  return fd;
}

// A clock that is past every deadline of these tests after `calls` reads of it.
function clockAfter(calls: number): FsDeps {
  let count = 0;
  return { ...defaultDeps(), nowMs: () => { count += 1; return count > calls ? 2000 : 1000; } };
}

function codeOf(result: Awaited<ReturnType<typeof read>>["result"]): string {
  return result.ok ? "ok" : result.error.code;
}

test("a packed log gives the rows and the counters of the same plain log", NEEDS_ZSTD, async (t) => {
  const text = [
    rowLines(3000, "keep".repeat(20)), "\r\n", "\n", "{bad keep\n", "[\"keep\"]\n", rowLine(1, "drop"),
    rowLine(2, `keep${"x".repeat(200 * KIB)}`), `{"more":"keep crlf"}\r\n`, `{"more":"keep, no end"}`,
  ].join("");
  const { box, path } = fileOf(t, pack(text));
  const plain = box.path("log.jsonl");
  writeFileSync(plain, text, { mode: 0o600 });
  const options = { lineCap: 100 * KIB, prefilter: ["keep"] } satisfies Partial<LineOptions>;

  const expected: Row[] = [];
  const whole = readRows(plain, { offset: 0, ...options }, (row) => expected.push(row));
  const { rows, result } = await read(path, options);

  assert.ok(whole.ok && result.ok);
  const counters = ({ dev: _dev, ino: _ino, ...rest }: typeof result.value) => rest;
  assert.deepEqual(counters(result.value), counters(whole.value));
  assert.equal(result.value.skippedLong, 1);
  assert.ok(JSON.stringify(rows) === JSON.stringify(expected));
});

test("all frames of a file are read, with a line cut between two frames", NEEDS_ZSTD, async (t) => {
  const text = rowLines(9000);
  const frames: Buffer[] = [skippable, pack("")];
  // Pieces of 23 bytes cut most lines, and their frames cross the chunks of the read.
  for (let at = 0; at < text.length; at += 23) frames.push(pack(text.slice(at, at + 23)), ...(at % 2300 === 0 ? [skippable] : []));
  const content = Buffer.concat(frames);
  assert.ok(content.length > 2 * PIECE);
  const { path } = fileOf(t, content);

  const { rows, result } = await read(path);

  assert.ok(result.ok);
  assert.equal(result.value.size, text.length);
  assert.equal(result.value.offset, text.length);
  assert.equal(result.value.stopped, false);
  assert.equal(rows.length, 9000);
  assert.ok(rows.every((row, n) => row["n"] === n));
});

test("a read of the first row stops there and does not feed the whole file", NEEDS_ZSTD, async (t) => {
  // Random text does not pack well, so the file is many chunks long.
  const content = pack(`${rowLine(0)}${rowLine(1, randomBytes(MIB).toString("base64"))}`);
  assert.ok(content.length > 8 * PIECE);
  const { path } = fileOf(t, content);
  const decoder = watched();

  const { rows, result } = await read(path, { maxBytes: 64 * KIB, firstLineOnly: true }, undefined, decoder.create);

  assert.ok(result.ok);
  assert.equal(rows.length, 1);
  assert.equal(result.value.stopped, false);
  assert.equal(result.value.offset, rowLine(0).length);
  // A block of the format can be longer than one chunk, so the first data can need the second chunk.
  assert.ok(decoder.made.every((stream) => stream.destroyed && stream.bytesWritten <= 2 * PIECE));
  assert.ok(decoder.given() <= PIECE);
});

test("a file that unpacks past the limit stops there, and the decoder gives no more", NEEDS_ZSTD, async (t) => {
  const content = pack(rowLines(1_000_000, "a".repeat(40)));
  assert.ok(content.length < 8 * MIB);
  const { path } = fileOf(t, content);
  const decoder = watched();

  const { rows, result } = await read(path, { maxBytes: MIB }, undefined, decoder.create);

  assert.ok(result.ok);
  assert.equal(result.value.stopped, true);
  assert.ok(result.value.size > MIB && result.value.size <= MIB + PIECE);
  assert.ok(result.value.offset <= MIB);
  assert.ok(rows.length > 0 && rows.length < 20_000);
  assert.ok(decoder.given() <= MIB + PIECE);
  assert.ok(decoder.made.every((stream) => stream.destroyed && stream.readableLength === 0));
});

test("data that is as long as the limit is not cut", NEEDS_ZSTD, async (t) => {
  const text = rowLines(100);
  const { path } = fileOf(t, pack(text));

  const { rows, result } = await read(path, { maxBytes: text.length });

  assert.ok(result.ok);
  assert.equal(result.value.stopped, false);
  assert.equal(rows.length, 100);
});

test("a first row with no newline stops at 64 KiB unpacked", NEEDS_ZSTD, async (t) => {
  const { path } = fileOf(t, pack("x".repeat(32 * MIB)));
  const decoder = watched();

  const { rows, result } = await read(path, { maxBytes: 64 * KIB, firstLineOnly: true }, undefined, decoder.create);

  assert.ok(result.ok);
  assert.equal(result.value.stopped, true);
  assert.equal(result.value.offset, 0);
  assert.ok(result.value.size > 64 * KIB && result.value.size <= 64 * KIB + PIECE);
  assert.equal(rows.length, 0);
  assert.ok(decoder.given() <= 64 * KIB + PIECE);
});

test("many frames with no data stop at the limit of the packed bytes", NEEDS_ZSTD, async (t) => {
  const empty = pack("");
  const { path } = fileOf(t, Buffer.concat([...Array<Buffer>(40_000).fill(empty), pack(rowLine(0))]));
  const decoder = watched();

  const { rows, result } = await read(path, { maxBytes: KIB }, undefined, decoder.create);

  assert.ok(result.ok);
  assert.equal(result.value.stopped, true);
  assert.equal(result.value.size, 0);
  assert.equal(rows.length, 0);
  assert.ok(decoder.made.every((stream) => stream.bytesWritten <= KIB + 2 * PIECE));
});

test("the time limit stops a read between frames that give no data", NEEDS_ZSTD, async (t) => {
  const { path } = fileOf(t, Buffer.concat([...Array<Buffer>(5_000).fill(pack("")), pack(rowLine(0))]));
  const decoder = watched();

  const { rows, result } = await read(path, { stopAtMs: 1500 }, clockAfter(20), decoder.create);

  assert.ok(result.ok);
  assert.equal(result.value.stopped, true);
  assert.equal(rows.length, 0);
  assert.ok(decoder.made.every((stream) => stream.destroyed && stream.bytesWritten < 100 * pack("").length));
});

test("the time limit stops a read between pieces of one frame", NEEDS_ZSTD, async (t) => {
  const { path } = fileOf(t, pack(rowLines(500_000)));
  const decoder = watched();

  const { rows, result } = await read(path, { stopAtMs: 1500 }, clockAfter(5), decoder.create);

  assert.ok(result.ok);
  assert.equal(result.value.stopped, true);
  assert.ok(rows.length > 0 && rows.length < 500_000);
  assert.ok(decoder.given() <= 8 * PIECE);
});

test("a frame with a checksum is read, and so is the frame after it", NEEDS_ZSTD, async (t) => {
  const summed = zlib.zstdCompressSync(Buffer.from(rowLine(0)), { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } });
  const { path } = fileOf(t, Buffer.concat([summed, pack(rowLine(1))]));

  const { rows, result } = await read(path);

  assert.equal(codeOf(result), "ok");
  assert.equal(rows.length, 2);
});

test("a cut or damaged file gives the code damaged and no text of the decoder", NEEDS_ZSTD, async (t) => {
  const first = pack(rowLine(0));
  const second = pack(rowLines(50));
  const checked = zlib.zstdCompressSync(Buffer.from(rowLines(50)), { params: { [zlib.constants.ZSTD_c_checksumFlag]: 1 } });
  const wrongSum = Buffer.from(checked);
  wrongSum[wrongSum.length - 1] = wrongSum[wrongSum.length - 1]! ^ 1;
  const cases: readonly (readonly [string, Buffer, number])[] = [
    ["no bytes", Buffer.alloc(0), 0],
    ["not zstd", Buffer.from("plain text, not a frame\n"), 0],
    ["cut in the magic", first.subarray(0, 3), 0],
    ["cut in the frame header", first.subarray(0, 5), 0],
    ["cut before the last byte", first.subarray(0, first.length - 1), 0],
    ["cut in the second frame", Buffer.concat([first, second.subarray(0, second.length - 4)]), 1],
    ["cut before the checksum", checked.subarray(0, checked.length - 2), 0],
    ["a wrong checksum", wrongSum, 0],
    ["bytes after the last frame", Buffer.concat([first, Buffer.from("more")]), 1],
    ["a cut skippable frame", Buffer.concat([first, skippable.subarray(0, 9)]), 1],
    ["a block of the reserved type", Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00, 0x07, 0x00, 0x00]), 0],
  ];
  for (const [name, content, kept] of cases) {
    const { path } = fileOf(t, content);
    const { rows, result } = await read(path);
    assert.ok(!result.ok, name);
    assert.deepEqual(Object.keys(result.error).sort(), ["code", "size", "sys"], name);
    assert.equal(result.error.code, "damaged", name);
    assert.equal(result.error.sys, null, name);
    // The rows of the complete frames before the damage stay with the caller.
    assert.ok(rows.length >= kept, name);
  }
});

test("a frame that asks for a window above 2^27 is refused", NEEDS_ZSTD, async (t) => {
  const { path } = fileOf(t, windowFrame(17, rowLine(0)));
  const larger = fileOf(t, windowFrame(18, rowLine(0))).path;

  const accepted = await read(path);
  const refused = await read(larger);

  assert.equal(codeOf(accepted.result), "ok");
  assert.equal(accepted.rows.length, 1);
  assert.equal(codeOf(refused.result), "damaged");
  assert.equal(refused.rows.length, 0);
});

test("a linked or replaced packed file is refused and not decoded", NEEDS_ZSTD, async (t) => {
  const { box, path } = fileOf(t, pack(rowLine(0)));
  const link = box.path("link.jsonl.zst");
  symlinkSync(path, link);
  const decoder = watched();

  const linked = await read(link, {}, undefined, decoder.create);
  const replaced = await read(path, { identity: { dev: 1, ino: 1 } }, undefined, decoder.create);

  assert.equal(codeOf(linked.result), "unsafe_file");
  assert.equal(codeOf(replaced.result), "unsafe_file");
  assert.equal(decoder.made.length, 0);
});

test("each way out closes the descriptor and the decoder", NEEDS_ZSTD, async (t) => {
  const content = pack(rowLines(20_000));
  const good = fileOf(t, content).path;
  const cut = fileOf(t, content.subarray(0, content.length - 1)).path;
  const before = nextDescriptor(good);
  const decoder = watched();
  const ways: readonly (readonly [string, string, Partial<PackedOptions>])[] = [
    ["end", good, {}],
    ["byte limit", good, { maxBytes: 10 }],
    ["first row", good, { firstLineOnly: true }],
    ["damage", cut, {}],
    ["another file", good, { identity: { dev: 1, ino: 1 } }],
  ];
  for (const [name, path, options] of ways) {
    await read(path, options, undefined, decoder.create);
    assert.equal(nextDescriptor(good), before, name);
  }
  // A fault of the caller comes out as it does with the plain reader, and closes all too.
  const fault = new Error("fault of the caller");
  await assert.rejects(readPackedRows(good, { maxBytes: MIB }, () => { throw fault; }, defaultDeps(), decoder.create), fault);
  assert.equal(nextDescriptor(good), before);
  assert.equal(decoder.made.length, 5);
  // A decoder that keeps a listener can not end the program with a late error.
  assert.ok(decoder.made.every((stream) => stream.destroyed && stream.listenerCount("error") > 0));
});

test("with no zstd function the answer is no_zstd, and no file is opened", async (t) => {
  const { box } = fileOf(t, "not read");

  const { result } = await read(box.path("missing.jsonl.zst"), {}, undefined, null);

  assert.deepEqual(result, { ok: false, error: { code: "no_zstd", sys: null } });
});

test("limits that are not valid give bad_input", async (t) => {
  const { path } = fileOf(t, "not read");
  const bad: readonly Partial<PackedOptions>[] = [
    { maxBytes: -1 }, { maxBytes: 1.5 }, { maxBytes: undefined as unknown as number },
    { stopAtMs: 0.5 }, { lineCap: 0 }, { lineCap: 2 * MIB },
  ];
  for (const options of bad) {
    const { result } = await read(path, options);
    assert.equal(codeOf(result), "bad_input", JSON.stringify(options));
  }
});

test("a missing packed file gives not_found", NEEDS_ZSTD, async (t) => {
  const { box } = fileOf(t, "not read");

  const { result } = await read(box.path("missing.jsonl.zst"));

  assert.equal(codeOf(result), "not_found");
});
