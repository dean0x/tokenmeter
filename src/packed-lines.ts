// Reader for a log that is packed with zstd. It streams: the decoder gets one
// part of the file at a time, and each piece of its output is read before it
// makes the next. The file does not say how long its data is, so the reader
// counts the unpacked bytes, and the caller must give a limit for them.

import { readSync } from "node:fs";
import * as zlib from "node:zlib";
import { CHUNK_BYTES, type Result, err, ok } from "./core.ts";
import { type FsDeps, type FsError, type OpenedFile, attemptFs, closeFd, defaultDeps, openRegularRead } from "./fsafe.ts";
import {
  type LineOptions,
  type OnRow,
  type RowScan,
  hasValidLimits,
  isSameFile,
  lineSplitter,
  rowCounter,
} from "./lines.ts";

// A named import of this function stops the program on a Node with no zstd.
export type CreateZstd = typeof zlib.createZstdDecompress;
// Null on a Node with no zstd (below 22.15).
export const ZSTD: CreateZstd | null = zlib.createZstdDecompress ?? null;

export interface PackedOptions {
  // Limit of the unpacked bytes.
  readonly maxBytes: number;
  readonly stopAtMs?: number;
  readonly lineCap?: number;
  readonly prefilter?: readonly string[];
  readonly firstLineOnly?: boolean;
  readonly identity?: LineOptions["identity"];
}

export type PackedError =
  | FsError
  | { readonly code: "no_zstd"; readonly sys: null }
  // The data is cut or not valid. Rows from before that point can have gone to `onRow`.
  // `size` is the unpacked bytes up to there, for the budget of the caller.
  | { readonly code: "damaged"; readonly sys: null; readonly size: number };

// The decoder can hold this much data: 2^27 bytes. A file that asks for more is refused.
const WINDOW_LOG_MAX = 27;
// A packed log is shorter than its data. This is room for the frame headers of data that does not pack.
const PACKED_SLACK_BYTES = CHUNK_BYTES;

const ZSTD_MAGIC = 0xfd2fb528;
// Sixteen magic numbers, from this one, start a frame that holds no data.
const SKIPPABLE_MAGIC = 0x184d2a50;
const RLE_BLOCK = 1;
const RESERVED_BLOCK = 3;

type Field = "magic" | "descriptor" | "block" | "skip_length";

// Finds the end of each frame, by the zstd format (RFC 8878). The decoder of
// Node drops all data after the first frame of one write, and it gives no error
// for a file that ends inside a frame. So the reader must know where frames end.
function frameWalker() {
  let field: Field = "magic";
  let need = 4;
  let held: number[] = [];
  // Bytes to pass before the next field.
  let body = 0;
  // The frame ends after those bytes.
  let closing = false;
  let checksumBytes = 0;
  let frames = 0;

  const expect = (next: Field, bytes: number): void => {
    field = next;
    need = bytes;
    held = [];
  };

  // False: these bytes are not a frame.
  const decode = (): boolean => {
    const value = held.reduceRight((sum, byte) => sum * 256 + byte, 0);
    if (field === "magic") {
      if (value === ZSTD_MAGIC) expect("descriptor", 1);
      else if (value >>> 4 === SKIPPABLE_MAGIC >>> 4) expect("skip_length", 4);
      else return false;
    } else if (field === "descriptor") {
      const single = (value & 0x20) !== 0;
      const dictionaryBytes = [0, 1, 2, 4][value & 3]!;
      const contentSizeBytes = [single ? 1 : 0, 2, 4, 8][value >> 6]!;
      checksumBytes = (value & 0x04) !== 0 ? 4 : 0;
      body = (single ? 0 : 1) + dictionaryBytes + contentSizeBytes;
      expect("block", 3);
    } else if (field === "block") {
      const type = (value >> 1) & 3;
      if (type === RESERVED_BLOCK) return false;
      closing = (value & 1) !== 0;
      body = (type === RLE_BLOCK ? 1 : value >>> 3) + (closing ? checksumBytes : 0);
      expect("block", 3);
    } else {
      body = value;
      closing = true;
    }
    return true;
  };

  return {
    // The count of the first bytes of `view` that belong to the present frame, or null if they are not a frame.
    take(view: Uint8Array): number | null {
      let at = 0;
      // Each turn moves `at` forward.
      while (at < view.length) {
        if (body > 0) {
          const passed = Math.min(body, view.length - at);
          body -= passed;
          at += passed;
        } else {
          held.push(view[at]!);
          at += 1;
          if (held.length === need && !decode()) return null;
        }
        if (closing && body === 0) {
          closing = false;
          frames += 1;
          expect("magic", 4);
          break;
        }
      }
      return at;
    },
    // At least one frame, and no part of another one.
    complete: (): boolean => frames > 0 && field === "magic" && held.length === 0,
  };
}

// One decoder for the whole file. Its error listener stays for its whole life,
// so an error that comes late is never an unhandled one.
function openDecoder(create: CreateZstd, onPiece: (piece: Buffer) => void) {
  const stream = create({ chunkSize: CHUNK_BYTES, params: { [zlib.constants.ZSTD_d_windowLogMax]: WINDOW_LOG_MAX } });
  let failed = false;
  let settle: (() => void) | null = null;
  const done = (error?: Error | null): void => {
    if (error) failed = true;
    settle?.();
    settle = null;
  };
  stream.on("data", onPiece);
  stream.on("error", done);
  stream.on("close", () => done());
  return {
    // Ends when the decoder gave all the data of these bytes, failed or was closed.
    feed: (bytes: Buffer): Promise<void> => new Promise((resolve) => {
      if (stream.destroyed) return resolve();
      settle = resolve;
      stream.write(bytes, done);
    }),
    failed: (): boolean => failed,
    // The decoder makes no more data after this.
    close: (): void => { stream.destroy(); },
  };
}

// Why the read ended before the end of the data.
type Halt = "line" | "limit" | "fault";

async function scanPacked(
  file: OpenedFile,
  options: PackedOptions,
  onRow: OnRow,
  nowMs: FsDeps["nowMs"],
  create: CreateZstd,
): Promise<Result<RowScan, PackedError>> {
  const { maxBytes, stopAtMs } = options;
  const counter = rowCounter(onRow);
  const splitter = lineSplitter({ ...options, offset: 0 }, counter.onLine);
  const walker = frameWalker();
  let unpacked = 0;
  let halt: Halt | null = null;
  let fault: unknown;
  let damaged = false;
  const late = (): boolean => stopAtMs !== undefined && nowMs() >= stopAtMs;

  const decoder = openDecoder(create, (piece) => {
    if (halt !== null) return;
    const room = maxBytes - unpacked;
    unpacked += piece.length;
    // A throw here would not reach the caller, so it is kept and thrown after the close.
    try {
      if (!splitter.push(piece.length > room ? piece.subarray(0, room) : piece)) halt = "line";
      else if (piece.length > room || late()) halt = "limit";
    } catch (error) {
      fault = error;
      halt = "fault";
    }
    if (halt !== null) decoder.close();
  });
  // A function, so that the compiler does not narrow a value that the listener sets.
  const halted = (): Halt | null => halt;

  try {
    const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
    let pos = 0;
    // Each turn reads at least one byte of the size at the open.
    while (pos < file.size && halted() === null && !damaged) {
      if (pos >= maxBytes + PACKED_SLACK_BYTES) {
        halt = "limit";
        break;
      }
      const got = attemptFs(() => readSync(file.fd, chunk, 0, Math.min(CHUNK_BYTES, file.size - pos), pos));
      if (!got.ok) return got;
      if (got.value === 0) break;
      const view = chunk.subarray(0, got.value);
      // Each turn takes at least one byte.
      for (let at = 0; at < view.length && halted() === null && !damaged;) {
        if (late()) {
          halt = "limit";
          break;
        }
        const length = walker.take(view.subarray(at));
        if (length === null) {
          damaged = true;
          break;
        }
        await decoder.feed(view.subarray(at, at + length));
        damaged = halted() === null && decoder.failed();
        at += length;
      }
      pos += view.length;
    }
    if (halted() === "fault") throw fault;
    // A file that got shorter than at the open also lost data.
    if (halted() === null && (damaged || pos < file.size || !walker.complete())) {
      return err({ code: "damaged", sys: null, size: unpacked });
    }
    return ok({
      ...splitter.counts(),
      ...counter.counts(),
      size: unpacked,
      dev: file.dev,
      ino: file.ino,
      stopped: halted() === "limit",
    });
  } finally {
    decoder.close();
  }
}

// The same result as `readRows` for a plain file, with two differences. `size`
// is the unpacked bytes that the decoder gave: above `maxBytes` if they passed
// the limit. `stopped` is true for each limit: time, unpacked bytes or packed bytes.
export async function readPackedRows(
  path: string,
  options: PackedOptions,
  onRow: OnRow,
  deps: FsDeps = defaultDeps(),
  zstd: CreateZstd | null = ZSTD,
): Promise<Result<RowScan, PackedError>> {
  if (zstd === null) return err({ code: "no_zstd", sys: null });
  if (options.maxBytes === undefined || !hasValidLimits(options)) return err({ code: "bad_input", sys: null });
  const opened = openRegularRead(path, deps);
  if (!opened.ok) return opened;
  try {
    if (!isSameFile(opened.value, options.identity)) return err({ code: "unsafe_file", sys: null });
    return await scanPacked(opened.value, options, onRow, deps.nowMs, zstd);
  } finally {
    closeFd(opened.value.fd);
  }
}
