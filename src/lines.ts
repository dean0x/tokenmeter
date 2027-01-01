// Line reader (plan 3.3). Reads a file from a byte offset in 64 KiB chunks and
// hands each complete line to a callback. Nothing keeps the line text after the
// callback returns: the reader holds at most one unfinished line (1 MiB cap)
// and the chunk buffer. A line over the cap is counted and never buffered whole.
// The offset moves only to the end of the last newline.

import { readSync } from "node:fs";
import { CHUNK_BYTES, DEVIN_LINE_CAP_BYTES, LINE_CAP_BYTES, type Result, err, ok } from "./core.ts";
import {
  type FsDeps,
  type FsError,
  type OpenedFile,
  attemptFs,
  closeFd,
  defaultDeps,
  openRegularRead,
  openStrictRead,
} from "./fsafe.ts";

export interface LineOptions {
  // Byte offset to start from. The caller saved it from an earlier scan.
  readonly offset: number;
  // Read budget for this call in bytes. Omitted means up to the file size.
  readonly maxBytes?: number;
  // Absolute deadline in epoch milliseconds. Check it before each chunk.
  readonly stopAtMs?: number;
  // Require a private file with one link and enforce the strict file size limit.
  readonly strict?: boolean;
  // Override the default cap for a strict read.
  readonly strictFileCapBytes?: number;
  // A strict read permits group and world read, for a file that another tool writes as 0644.
  readonly sharedRead?: boolean;
  // Byte cap before decode. Omitted means LINE_CAP_BYTES.
  readonly lineCap?: number;
  // A line is delivered only if it holds at least one of these substrings.
  // Omitted or empty means every line passes. The test runs on bytes, before any decode.
  readonly prefilter?: readonly string[];
  // A tail offset need not be on a line boundary. Drop the first fragment.
  readonly discardFirstLine?: boolean;
  // Stop at the first newline, even if the line is empty or skipped.
  readonly firstLineOnly?: boolean;
  // Check the opened descriptor against the file found during discovery.
  readonly identity?: { readonly dev: number; readonly ino: number };
}

export interface LineScan {
  // New offset: the end of the last newline seen, never past it.
  readonly offset: number;
  // File size at open. A saved offset above it means the file was rewritten.
  readonly size: number;
  readonly dev: number;
  readonly ino: number;
  // Complete non-empty lines within the cap.
  readonly lines: number;
  readonly delivered: number;
  readonly filtered: number;
  // Complete lines over the cap, skipped.
  readonly skippedLong: number;
  // The deadline stopped the scan before its next chunk.
  readonly stopped: boolean;
}

export interface RowScan extends LineScan {
  readonly rows: number;
  readonly badJson: number;
  readonly notObject: number;
}

export type ParseReason = "bad_json" | "not_object";

export type Row = Readonly<Record<string, unknown>>;

type OnLine = (line: string, raw: Uint8Array, end: number) => void;

type SplitOptions = Pick<LineOptions, "offset" | "lineCap" | "prefilter" | "discardFirstLine" | "firstLineOnly">;

type SplitCounts = Pick<LineScan, "offset" | "lines" | "delivered" | "filtered" | "skippedLong">;

interface LineSplitter {
  // Takes the next bytes and keeps no view of them. False: the one wanted line is done, so no more bytes.
  readonly push: (view: Buffer) => boolean;
  readonly counts: () => SplitCounts;
}

const NEWLINE = 0x0a;
const CARRIAGE_RETURN = 0x0d;
// Slack on the read loop bound, for short reads.
const READ_SLACK_ITERATIONS = 16;
const BAD_INPUT: FsError = { code: "bad_input", sys: null };

const DECODER = new TextDecoder("utf-8", { fatal: false });

function isCount(value: number | undefined): boolean {
  return value === undefined || (Number.isInteger(value) && value >= 0);
}

// `maxLineCap`: the longest line that the caller's reader can hold.
export function hasValidLimits(
  options: Pick<LineOptions, "maxBytes" | "stopAtMs" | "lineCap">, maxLineCap = LINE_CAP_BYTES,
): boolean {
  const { maxBytes, stopAtMs, lineCap } = options;
  if (!isCount(maxBytes) || (stopAtMs !== undefined && !Number.isSafeInteger(stopAtMs))) return false;
  return lineCap === undefined || (isCount(lineCap) && lineCap > 0 && lineCap <= maxLineCap);
}

// False: the path now names another file than the one that the search found.
export function isSameFile(file: OpenedFile, identity: LineOptions["identity"]): boolean {
  return identity === undefined || (file.dev === identity.dev && file.ino === identity.ino);
}

// JSON.parse in try. The error object is dropped: only a reason code is kept.
export function parseRow(line: string): Result<Row, ParseReason> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return err("bad_json");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return err("not_object");
  return ok(parsed as Row);
}

interface Counts {
  lines: number;
  delivered: number;
  skippedLong: number;
}

// Strips a trailing CR, skips an empty line, applies the pre-filter, then
// decodes (invalid UTF-8 replaced) and delivers.
function deliver(raw: Buffer, lineEnd: number, needles: readonly Buffer[], counts: Counts, onLine: OnLine): void {
  const end = raw.length > 0 && raw[raw.length - 1] === CARRIAGE_RETURN ? raw.length - 1 : raw.length;
  if (end === 0) return;
  const line = raw.subarray(0, end);
  counts.lines += 1;
  if (needles.length > 0 && !needles.some((needle) => line.includes(needle))) return;
  counts.delivered += 1;
  onLine(DECODER.decode(line), raw, lineEnd);
}

// Cuts a stream of bytes into lines, whatever supplies the bytes. The first byte is at options.offset.
export function lineSplitter(options: SplitOptions, onLine: OnLine): LineSplitter {
  const lineCap = options.lineCap ?? LINE_CAP_BYTES;
  const needles = (options.prefilter ?? []).map((text) => Buffer.from(text, "utf8"));
  const counts: Counts = { lines: 0, delivered: 0, skippedLong: 0 };

  let committed = options.offset;
  let pos = options.offset;
  let pending: Buffer[] = [];
  let pendingLen = 0;
  let skipping = false;
  let discardFirst = options.discardFirstLine === true && options.offset > 0;

  const push = (view: Buffer): boolean => {
    const n = view.length;
    let start = 0;
    // A chunk of n bytes holds at most n newlines.
    for (let found = 0; found < n; found += 1) {
      const newline = view.indexOf(NEWLINE, start);
      if (newline === -1) break;
      if (discardFirst) {
        discardFirst = false;
        skipping = false;
      } else if (skipping) {
        skipping = false;
        counts.skippedLong += 1;
      } else if (pendingLen + (newline - start) > lineCap) {
        counts.skippedLong += 1;
      } else {
        const piece = view.subarray(start, newline);
        deliver(pendingLen === 0 ? piece : Buffer.concat([...pending, piece]), pos + newline + 1, needles, counts, onLine);
      }
      pending = [];
      pendingLen = 0;
      start = newline + 1;
      committed = pos + start;
      if (options.firstLineOnly) return false;
    }

    if (start < n && !skipping) {
      const tailLength = n - start;
      if (pendingLen + tailLength > lineCap) {
        skipping = true;
        pending = [];
        pendingLen = 0;
      } else {
        pending.push(Buffer.from(view.subarray(start, n)));
        pendingLen += tailLength;
      }
    }
    pos += n;
    return true;
  };

  return {
    push,
    counts: () => ({
      offset: committed,
      lines: counts.lines,
      delivered: counts.delivered,
      filtered: counts.lines - counts.delivered,
      skippedLong: counts.skippedLong,
    }),
  };
}

function scanOpened(
  file: OpenedFile,
  options: LineOptions,
  onLine: OnLine,
  nowMs: FsDeps["nowMs"],
): Result<LineScan, FsError> {
  const limit = options.maxBytes === undefined ? file.size : Math.min(file.size, options.offset + options.maxBytes);
  const splitter = lineSplitter(options, onLine);
  const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
  let pos = options.offset;
  let stopped = false;

  const { stopAtMs } = options;
  const maxIterations = Math.max(0, Math.ceil((limit - pos) / CHUNK_BYTES)) + READ_SLACK_ITERATIONS;
  for (let iteration = 0; iteration < maxIterations && pos < limit; iteration += 1) {
    if (stopAtMs !== undefined && nowMs() >= stopAtMs) {
      stopped = true;
      break;
    }
    const want = Math.min(CHUNK_BYTES, limit - pos);
    const got = attemptFs(() => readSync(file.fd, chunk, 0, want, pos));
    if (!got.ok) return got;
    const n = got.value;
    if (n === 0 || !splitter.push(chunk.subarray(0, n))) break;
    pos += n;
  }

  return ok({ ...splitter.counts(), size: file.size, dev: file.dev, ino: file.ino, stopped });
}

// The raw view excludes LF and is valid only for the duration of the callback.
export function readLines(
  path: string,
  options: LineOptions,
  onLine: OnLine,
  deps: FsDeps = defaultDeps(),
): Result<LineScan, FsError> {
  if (!isCount(options.offset) || !hasValidLimits(options, DEVIN_LINE_CAP_BYTES)) return err(BAD_INPUT);
  const opened = options.strict
    ? openStrictRead(path, deps, options.strictFileCapBytes, options.sharedRead)
    : openRegularRead(path, deps);
  if (!opened.ok) return opened;
  try {
    if (!isSameFile(opened.value, options.identity)) return err({ code: "unsafe_file", sys: null });
    return scanOpened(opened.value, options, onLine, deps.nowMs);
  } finally {
    closeFd(opened.value.fd);
  }
}

export type OnRow = (row: Row, raw: Uint8Array, lineEnd: number) => void;

// Parses each delivered line: objects go to `onRow`, and every failure is
// counted by reason code. The parsed object is not kept.
export function rowCounter(onRow: OnRow): { readonly onLine: OnLine; readonly counts: () => Pick<RowScan, "rows" | "badJson" | "notObject"> } {
  let rows = 0;
  let badJson = 0;
  let notObject = 0;
  return {
    onLine: (line, raw, lineEnd) => {
      const parsed = parseRow(line);
      if (parsed.ok) {
        rows += 1;
        onRow(parsed.value, raw, lineEnd);
      } else if (parsed.error === "bad_json") {
        badJson += 1;
      } else {
        notObject += 1;
      }
    },
    counts: () => ({ rows, badJson, notObject }),
  };
}

// The rows of the lines that pass the pre-filter.
export function readRows(
  path: string,
  options: LineOptions,
  onRow: OnRow,
  deps: FsDeps = defaultDeps(),
): Result<RowScan, FsError> {
  const counter = rowCounter(onRow);
  const scanned = readLines(path, options, counter.onLine, deps);
  if (!scanned.ok) return scanned;
  return ok({ ...scanned.value, ...counter.counts() });
}
