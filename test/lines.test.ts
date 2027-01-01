import "./isolate.ts";

import assert from "node:assert/strict";
import { appendFileSync, chmodSync, linkSync, mkdirSync, statSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { CHUNK_BYTES, type Result } from "../src/core.ts";
import { defaultDeps } from "../src/fsafe.ts";
import { readLines, readRows } from "../src/lines.ts";
import { installSuiteGuard, makeSandbox } from "./helpers.ts";

installSuiteGuard();

const STRICT = { offset: 0, strict: true, lineCap: 4 * 1024 };

function must<T>(result: Result<T, unknown>): T {
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}

function world(t: TestContext) {
  const sandbox = makeSandbox(t);
  mkdirSync(sandbox.dataDir, { mode: 0o700 });
  return sandbox;
}

function put(path: string, body: string): string {
  writeFileSync(path, body, { mode: 0o600 });
  return path;
}

function readCode(path: string): string {
  const result = readLines(path, STRICT, () => assert.fail("refused file delivered a line"));
  return result.ok ? "ok" : result.error.code;
}

test("strict reads refuse hard links, group access, symlinks, and nonregular files", (t) => {
  const w = world(t);
  const hard = w.path("hard");
  linkSync(put(w.path("original"), "ok\n"), hard);
  const group = put(w.path("group"), "ok\n");
  chmodSync(group, 0o640);
  symlinkSync(group, w.path("link"));

  assert.deepEqual([hard, group, w.path("link"), w.root].map(readCode), Array(4).fill("unsafe_file"));
  for (const path of [hard, group]) assert.equal(must(readLines(path, { offset: 0 }, () => undefined)).delivered, 1);
  const privateFile = put(w.path("private"), "ok\n");
  const deps = defaultDeps();
  const otherOwner = readLines(privateFile, STRICT, () => assert.fail("wrong owner"), { ...deps, uid: deps.uid + 1 });
  assert.deepEqual(otherOwner, { ok: false, error: { code: "unsafe_file", sys: null } });
});

test("the strict reader refuses an offset from a different file", (t) => {
  const w = world(t);
  const first = put(w.path("first"), "a\nb\n");
  const second = put(w.path("second"), "c\nd\n");
  const identity = statSync(first);
  const read = readLines(second, { ...STRICT, offset: 2, identity }, () => assert.fail("wrong file"));
  assert.deepEqual(read, { ok: false, error: { code: "unsafe_file", sys: null } });
});

test("strict reads refuse files over 4 MiB, even with a smaller scan budget", (t) => {
  const w = world(t);
  const path = put(w.path("large"), "ok\n");
  truncateSync(path, 4 * 1024 * 1024);
  assert.equal(must(readLines(path, { ...STRICT, maxBytes: 3 }, () => undefined)).offset, 3);

  truncateSync(path, 4 * 1024 * 1024 + 1);
  const result = readLines(path, { ...STRICT, maxBytes: 3 }, () => assert.fail("file exceeds the cap"));
  assert.deepEqual(result, { ok: false, error: { code: "too_large", sys: null } });
});

test("the line cap counts across chunks and leaves a partial line for later", (t) => {
  const w = world(t);
  const first = "\n".repeat(CHUNK_BYTES - 2);
  const complete = first + "a".repeat(4 * 1024) + "\n" + "b".repeat(5 * 1024) + "\nend\n";
  const path = put(w.path("lines"), complete + "c".repeat(5 * 1024));
  const seen: string[] = [];

  const pass = must(readLines(path, STRICT, (line) => seen.push(line)));
  assert.deepEqual([pass.offset, pass.skippedLong, ...seen.map((line) => line.length)], [complete.length, 1, 4096, 3]);
  appendFileSync(path, "\n");
  const next = must(readLines(path, { ...STRICT, offset: pass.offset }, () => assert.fail("oversize line")));
  assert.deepEqual([next.offset, next.skippedLong], [statSync(path).size, 1]);
});

test("the row callback receives the original bytes, without the newline", (t) => {
  const w = world(t);
  const path = w.path("rows");
  const raw = Buffer.concat([Buffer.from('{"model":"'), Buffer.from([0xff]), Buffer.from('"}\r')]);
  writeFileSync(path, Buffer.concat([raw, Buffer.from("\n")]), { mode: 0o600 });
  const seen: Uint8Array[] = [];

  must(readRows(path, STRICT, (_row, bytes) => seen.push(Buffer.from(bytes))));

  assert.deepEqual(seen, [raw]);
});
