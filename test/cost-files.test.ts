import "./isolate.ts";

import assert from "node:assert/strict";
import {
  chmodSync, existsSync, lutimesSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import * as zlib from "node:zlib";
import { folderKey } from "../src/core.ts";
import * as costFiles from "../src/cost-files.ts";
import * as costSession from "../src/cost-session.ts";
import { defaultDeps } from "../src/fsafe.ts";
import { shortIdOf } from "../src/sessions.ts";
import { installSuiteGuard, makeSandbox } from "./helpers.ts";

installSuiteGuard();

const NOW = Date.UTC(2026, 10, 18, 12);
const MINUTE = 60_000;
const DEPS = { ...defaultDeps(), nowMs: () => NOW };
const uuid = (n: number): string => `abcdef00-1111-4222-8333-${String(n).padStart(12, "0")}`;
const HAS_ZSTD = typeof zlib.zstdCompressSync === "function";
const NEEDS_ZSTD = { skip: HAS_ZSTD ? false : "this Node has no zstd" };
// On a Node with no zstd the bytes are never read, so the text stands for them.
const pack = (text: string): string | Buffer => (HAS_ZSTD ? zlib.zstdCompressSync(Buffer.from(text)) : text);

interface Rollout {
  readonly day?: string;
  readonly cwd?: string;
  readonly session?: string;
  readonly parent?: string;
  // The second file of a thread has a rollout ID after the thread ID.
  readonly second?: string;
  readonly packed?: boolean;
  readonly archived?: boolean;
  readonly mtime?: number;
  readonly text?: string;
}

interface Search {
  readonly env?: Readonly<Record<string, string>>;
  readonly cwd?: string;
  readonly claudeRoot?: string;
  readonly codexRoot?: string;
  readonly limits?: Partial<costFiles.SearchLimits>;
  readonly nowMs?: () => number;
  // Null: a Node with no zstd.
  readonly zstd?: typeof zlib.createZstdDecompress | null;
}

function fixture(t: TestContext) {
  const box = makeSandbox(t);
  const cwd = box.path("work", "app");
  mkdirSync(cwd, { recursive: true });
  const claudeRoot = join(box.home, ".claude", "projects");
  const codexRoot = join(box.home, ".codex", "sessions");
  const write = (path: string, text: string | Buffer, mtime = NOW): string => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text, { mode: 0o600 });
    utimesSync(path, mtime / 1000, mtime / 1000);
    return path;
  };
  const row = (folder: string | undefined): string => `${JSON.stringify({ type: "user", cwd: folder })}\n`;
  const sessionFolder = (n: number, project = cwd) => join(claudeRoot, folderKey(project), uuid(n));
  return {
    box, cwd, claudeRoot, codexRoot, write, sessionFolder,
    lead(n: number, options: { cwd?: string; project?: string; mtime?: number; text?: string } = {}) {
      const folder = options.cwd ?? cwd;
      return write(`${sessionFolder(n, options.project ?? folder)}.jsonl`, options.text ?? row(folder), options.mtime);
    },
    subagent(n: number, name: string, mtime = NOW) {
      return write(join(sessionFolder(n), "subagents", `${name}.jsonl`), row(cwd), mtime);
    },
    calls(n: number) {
      return write(join(sessionFolder(n), "subagents", "model-calls", "calls.jsonl.record"), "{}\n");
    },
    rollout(n: number, options: Rollout = {}) {
      const day = options.day ?? "2026-11-18";
      const second = options.second === undefined ? "" : `_${options.second}`;
      const name = `rollout-${day}T10-00-00-${uuid(n)}${second}.jsonl${options.packed === true ? ".zst" : ""}`;
      const folder = options.archived === true
        ? join(dirname(codexRoot), "archived_sessions") : join(codexRoot, ...day.split("-"));
      const meta = {
        type: "session_meta",
        payload: {
          id: uuid(n), session_id: options.session ?? uuid(n), parent_thread_id: options.parent,
          cwd: options.cwd ?? cwd, cli_version: "0.160.0",
        },
      };
      const text = options.text ?? `${JSON.stringify(meta)}\n`;
      return write(join(folder, name), options.packed === true ? pack(text) : text, options.mtime);
    },
    find(argument: string | null, search: Search = {}) {
      return costSession.findCostSession({
        argument, env: search.env ?? {}, cwd: search.cwd ?? cwd, homeDir: box.home,
        claudeRoot: search.claudeRoot ?? null, codexRoot: search.codexRoot ?? null,
      }, { ...DEPS, nowMs: search.nowMs ?? DEPS.nowMs }, { ...costFiles.SEARCH_LIMITS, ...search.limits }, search.zstd);
    },
  };
}

function session(result: Awaited<ReturnType<typeof costSession.findCostSession>>) {
  assert.ok(result.ok, result.ok ? "" : result.error.code);
  return result.value;
}

function failure(result: Awaited<ReturnType<typeof costSession.findCostSession>>) {
  assert.ok(!result.ok, "expected a failure");
  return result.error;
}

const filesOf = (found: costSession.CostSession) => found.files.map((file) => [file.role, file.kind, file.path]);
const pathsOf = (found: costSession.CostSession) => found.files.map((file) => file.path).sort();
const codes = (found: costSession.CostSession) => found.reasons.map((reason) => [reason.code, reason.count]);

test("a Claude session gives its lead, its compact requests and its subagents, by either ID form", async (t) => {
  const { lead, subagent, calls, find } = fixture(t);
  const main = lead(1);
  const second = subagent(1, "agent-b");
  const first = subagent(1, "agent-a");
  const record = calls(1);
  lead(2);
  const byUuid = session(await find(uuid(1).toUpperCase()));
  assert.deepEqual(filesOf(byUuid), [
    ["lead", "log", main], ["lead", "compact_requests", record], ["subagent", "log", first], ["subagent", "log", second],
  ]);
  assert.deepEqual([byUuid.agent, byUuid.id, byUuid.folder, byUuid.root, byUuid.selectedBy],
    ["claude", shortIdOf("claude", uuid(1)), "app", null, "argument"]);
  assert.deepEqual(byUuid.reasons, []);
  assert.ok(byUuid.files.every((file) => file.uuid === uuid(1) && file.ino > 0 && file.size > 0));
  assert.deepEqual(session(await find(shortIdOf("claude", uuid(1)))), byUuid);
});

test("all Claude lead files with the same ID belong to the session", async (t) => {
  const { lead, find, box } = fixture(t);
  const here = lead(1);
  const there = lead(1, { cwd: box.path("work", "other") });
  assert.deepEqual(pathsOf(session(await find(uuid(1)))), [here, there].sort());
});

test("both files of a reverted Codex thread belong to it", async (t) => {
  const { rollout, find } = fixture(t);
  const first = rollout(1);
  const second = rollout(1, { second: uuid(9), day: "2026-11-19" });
  const found = session(await find(shortIdOf("codex", uuid(1))));
  assert.deepEqual([found.agent, found.id, found.folder], ["codex", shortIdOf("codex", uuid(1)), "app"]);
  assert.deepEqual(pathsOf(found), [first, second].sort());
  assert.ok(found.files.every((file) => file.role === "lead" && file.head?.cliVersion === "0.160.0"));
});

test("Codex children count from any later day folder, by the root ID or by a parent ID", async (t) => {
  const { rollout, find } = fixture(t);
  const root = rollout(1);
  const byRoot = rollout(2, { day: "2026-11-20", session: uuid(1) });
  const byParent = rollout(3, { day: "2026-11-21", parent: uuid(1) });
  const grandchild = rollout(4, { day: "2026-11-22", parent: uuid(3) });
  const dayBefore = rollout(5, { day: "2026-11-17", parent: uuid(1) });
  rollout(6, { day: "2026-11-16", parent: uuid(1) });
  rollout(7, { session: uuid(8), parent: uuid(8) });
  const found = session(await find(uuid(1)));
  assert.deepEqual(pathsOf(found), [root, byRoot, byParent, grandchild, dayBefore].sort());
  assert.equal(found.files.filter((file) => file.role === "subagent").length, 4);
  assert.equal(found.files[0]?.path, root);
  assert.deepEqual(found.reasons, []);
});

test("a value that is not an ID stops before any folder is read", async (t) => {
  const { find } = fixture(t);
  const bad = ["../x", `../${uuid(1)}`, `${uuid(1)}/..`, `${uuid(1)}.jsonl`, `${uuid(1)}\n`, "abc", "0123456789abc", "g".repeat(12)];
  for (const value of bad) {
    // A relative root would give log_root_unusable if the finder looked at it.
    const error = failure(await find(value, { claudeRoot: "relative", codexRoot: "relative" }));
    assert.deepEqual([error.code, error.selectedBy, error.sessions], ["usage_error", "argument", []], JSON.stringify(value));
  }
});

test("an unknown ID is deleted only after a complete search, and a set folder is named", async (t) => {
  const { lead, find, claudeRoot, codexRoot } = fixture(t);
  lead(1);
  const plain = failure(await find(uuid(2)));
  assert.deepEqual([plain.code, plain.selectedBy, plain.setFolder], ["session_not_found", "argument", false]);
  assert.equal(failure(await find(uuid(2), { claudeRoot, codexRoot })).setFolder, true);
});

test("a linked subagents folder or Codex day folder gives unreadable_file", async (t) => {
  const { lead, rollout, find, sessionFolder, codexRoot, box } = fixture(t);
  lead(1);
  const outside = box.path("outside");
  mkdirSync(outside);
  mkdirSync(sessionFolder(1), { recursive: true });
  symlinkSync(outside, join(sessionFolder(1), "subagents"));
  assert.deepEqual(codes(session(await find(uuid(1)))), [["unreadable_file", 1]]);
  rollout(2);
  symlinkSync(outside, join(codexRoot, "2026", "11", "19"));
  assert.deepEqual(codes(session(await find(uuid(2)))), [["unreadable_file", 1]]);
});

test("a linked folder of another project gives no sign, but hides a session that was not found", async (t) => {
  const { lead, find, claudeRoot, box } = fixture(t);
  lead(1);
  const outside = box.path("outside");
  mkdirSync(outside);
  symlinkSync(outside, join(claudeRoot, "-another-project"));
  assert.deepEqual(session(await find(uuid(1))).reasons, []);
  assert.equal(failure(await find(uuid(2))).code, "search_incomplete");
});

test("a lead file that is a link is refused, and a linked second lead gives a sign", async (t) => {
  const { lead, find, sessionFolder, box } = fixture(t);
  const elsewhere = box.path("work", "other");
  const target = lead(1, { cwd: elsewhere });
  const moved = box.path("target.jsonl");
  renameSync(target, moved);
  mkdirSync(dirname(sessionFolder(1)), { recursive: true });
  symlinkSync(moved, `${sessionFolder(1)}.jsonl`);
  assert.equal(failure(await find(uuid(1))).code, "session_unreadable");
  renameSync(moved, target);
  assert.deepEqual(codes(session(await find(uuid(1)))), [["unreadable_file", 1]]);
});

test("a folder above its name limit gives search_incomplete, never deleted", async (t) => {
  const { lead, rollout, find } = fixture(t);
  for (const n of [1, 2, 3]) lead(n);
  assert.equal(failure(await find(uuid(9), { limits: { names: 2 } })).code, "search_incomplete");
  for (const n of [4, 5, 6]) rollout(n);
  assert.equal(failure(await find(uuid(9), { limits: { codexNames: 2 } })).code, "search_incomplete");
});

test("a cut walk of the Claude project folders gives search_limit, because a second lead file can be missing", async (t) => {
  const { lead, find, box } = fixture(t);
  const elsewhere = box.path("work", "other");
  lead(1);
  for (const n of [1, 2, 3]) lead(n, { cwd: elsewhere });
  assert.deepEqual(codes(session(await find(uuid(1)))), []);
  const found = session(await find(uuid(1), { limits: { names: 2 } }));
  assert.deepEqual([codes(found), found.searchCut], [[["search_limit", null]], true]);
});

test("more subagent files than the limit give search_limit", async (t) => {
  const { lead, subagent, find } = fixture(t);
  lead(1);
  subagent(1, "agent-a");
  subagent(1, "agent-b");
  const found = session(await find(uuid(1), { limits: { subagentFiles: 1 } }));
  assert.equal(found.files.length, 2);
  assert.deepEqual(codes(found), [["search_limit", null]]);
  assert.equal(found.searchCut, true);
});

test("a cut search for children gives search_limit, by the file limit and by the time limit", async (t) => {
  const { rollout, find } = fixture(t);
  rollout(1);
  rollout(2, { parent: uuid(1) });
  rollout(3, { parent: uuid(1) });
  const byFiles = session(await find(uuid(1), { limits: { childFiles: 1 } }));
  assert.deepEqual([byFiles.files.length, codes(byFiles), byFiles.searchCut], [2, [["search_limit", null]], true]);
  let now = NOW;
  const byTime = session(await find(uuid(1), { limits: { childMs: 1 }, nowMs: () => (now += 1) }));
  assert.deepEqual([byTime.files.length, codes(byTime)], [1, [["search_limit", null]]]);
});

test("a possible child with no readable first row gives unreadable_file", async (t) => {
  const { rollout, find } = fixture(t);
  rollout(1);
  rollout(2, { text: '{"type":"session_meta"' });
  assert.deepEqual(codes(session(await find(uuid(1)))), [["unreadable_file", 1]]);
});

test("compressed and archived logs of a thread and its children are found", NEEDS_ZSTD, async (t) => {
  const { rollout, find } = fixture(t);
  const paths = [
    rollout(1, { packed: true }),
    rollout(2, { packed: true, parent: uuid(1) }),
    rollout(3, { archived: true, parent: uuid(1) }),
    rollout(4, { archived: true, packed: true, parent: uuid(2) }),
  ];
  const found = session(await find(uuid(1)));
  assert.deepEqual(pathsOf(found), [...paths].sort());
  assert.deepEqual([codes(found), found.folder, found.archiveNotSearched], [[], "app", false]);
});

test("an archived plain log is read, also on a Node with no zstd", async (t) => {
  const { rollout, find } = fixture(t);
  const paths = [rollout(1, { archived: true }), rollout(2, { archived: true, parent: uuid(1) })];
  for (const argument of [uuid(1), null]) {
    const found = session(await find(argument, { zstd: null }));
    assert.deepEqual([pathsOf(found), codes(found)], [[...paths].sort(), []], String(argument));
  }
});

test("with no zstd a compressed child gives compressed_log, and a compressed root is unreadable for that reason", async (t) => {
  const { rollout, find } = fixture(t);
  const root = rollout(1);
  rollout(2, { packed: true, parent: uuid(1) });
  rollout(3, { archived: true, packed: true, parent: uuid(1) });
  const found = session(await find(uuid(1), { zstd: null }));
  assert.deepEqual([pathsOf(found), codes(found)], [[root], [["compressed_log", 2]]]);
  rollout(4, { packed: true });
  rollout(5, { archived: true, packed: true });
  for (const n of [4, 5]) {
    const error = failure(await find(uuid(n), { zstd: null }));
    assert.deepEqual([error.code, error.compressed], ["session_unreadable", true]);
  }
});

test("with no ID the first row of a compressed log gives its folder and its main thread", NEEDS_ZSTD, async (t) => {
  const { lead, rollout, find } = fixture(t);
  lead(1, { mtime: ago(50) });
  rollout(2, { packed: true, mtime: ago(10) });
  rollout(3, { packed: true, session: uuid(2), parent: uuid(2), mtime: ago(1) });
  const found = session(await find(null));
  assert.deepEqual([chosen(found), found.folder], [["codex", codexId(2), "folder"], "app"]);
});

test("a damaged compressed log gives no first row", NEEDS_ZSTD, async (t) => {
  const { rollout, find, write } = fixture(t);
  rollout(1);
  const child = rollout(2, { packed: true, parent: uuid(1) });
  write(child, Buffer.from(pack("x".repeat(100))).subarray(0, 12));
  assert.deepEqual(codes(session(await find(uuid(1)))), [["unreadable_file", 1]]);
  const error = failure(await find(uuid(2)));
  assert.deepEqual([error.code, error.compressed], ["session_unreadable", false]);
});

test("at most 8 first rows of children are read at one time, and their order does not change", NEEDS_ZSTD, async (t) => {
  const { rollout, find } = fixture(t);
  rollout(1);
  // Files of different sizes, so that the reads do not end in the order of their start.
  for (let n = 2; n <= 30; n += 1) {
    const meta = { type: "session_meta", payload: { id: uuid(n), session_id: uuid(1), long: "x".repeat((n % 7) * 9_000) } };
    rollout(n, { packed: true, text: `${JSON.stringify(meta)}\n` });
  }
  let live = 0;
  let most = 0;
  const counted = ((options) => {
    const decoder = zlib.createZstdDecompress(options);
    live += 1;
    most = Math.max(most, live);
    const destroy = decoder.destroy.bind(decoder);
    let open = true;
    decoder.destroy = (error?: Error) => {
      if (open) live -= 1;
      open = false;
      return destroy(error);
    };
    return decoder;
  }) satisfies typeof zlib.createZstdDecompress;
  const atOnce = session(await find(uuid(1), { zstd: counted }));
  assert.ok(most > 1 && most <= 8, `most ${most}`);
  const oneByOne = session(await find(uuid(1), { limits: { childReads: 1 } }));
  assert.equal(atOnce.files.length, 30);
  assert.deepEqual(filesOf(atOnce), filesOf(oneByOne));
});

test("a plain file that cannot be read leaves its compressed copy, with unreadable_file", NEEDS_ZSTD, async (t) => {
  for (const spoil of ["link", "closed"] as const) {
    const { rollout, find, box, lead } = fixture(t);
    lead(9, { mtime: ago(90) });
    const packed = [rollout(1, { packed: true }), rollout(2, { packed: true, parent: uuid(1) })];
    const plain = [rollout(1), rollout(2, { parent: uuid(1) })];
    const healthy = session(await find(uuid(1)));
    assert.deepEqual([pathsOf(healthy), codes(healthy)], [[...plain].sort(), []]);
    for (const path of plain) {
      if (spoil === "closed") chmodSync(path, 0o000);
      else {
        renameSync(path, box.path(`moved-${path.slice(-44)}`));
        symlinkSync(box.path("nowhere"), path);
      }
    }
    const found = session(await find(uuid(1)));
    assert.deepEqual([pathsOf(found), codes(found)], [[...packed].sort(), [["unreadable_file", 2]]], spoil);
    // With no ID, a log that cannot be opened stops the choice. A link is passed over for the copy.
    if (spoil === "closed") assert.equal(failure(await find(null)).code, "search_incomplete");
    else assert.deepEqual(pathsOf(session(await find(null))), [...packed].sort());
  }
});

test("a plain file with no first row leaves its compressed copy, with unreadable_file", NEEDS_ZSTD, async (t) => {
  for (const text of ["", '{"type":"session_meta"']) {
    const { rollout, find } = fixture(t);
    const packed = [rollout(1, { packed: true }), rollout(2, { packed: true, parent: uuid(1) })];
    rollout(1, { text });
    rollout(2, { text });
    const found = session(await find(uuid(1)));
    assert.deepEqual([pathsOf(found), codes(found)], [[...packed].sort(), [["unreadable_file", 2]]], JSON.stringify(text));
  }
});

test("with no ID an empty plain log does not hide its compressed copy", NEEDS_ZSTD, async (t) => {
  const { lead, rollout, find } = fixture(t);
  lead(9, { mtime: ago(90) });
  const packed = rollout(1, { packed: true });
  rollout(1, { text: "" });
  assert.deepEqual(pathsOf(session(await find(null))), [packed]);
  // An older session is never named as the newest one in its place.
  assert.equal(failure(await find(null, { zstd: null })).code, "search_incomplete");
});

test("an empty plain log gives a sign for a compressed copy that cannot be read", async (t) => {
  const { rollout, find, write } = fixture(t);
  const packed = rollout(1, { packed: true });
  const plain = rollout(1, { text: "" });
  const old = session(await find(uuid(1), { zstd: null }));
  assert.deepEqual([pathsOf(old), codes(old)], [[plain], [["compressed_log", 1]]]);
  if (!HAS_ZSTD) return;
  write(packed, "not a compressed file");
  const damaged = session(await find(uuid(1)));
  assert.deepEqual([pathsOf(damaged), codes(damaged)], [[plain], [["unreadable_file", 1]]]);
});

test("a first row above the read limit gives no sign for the compressed copy", NEEDS_ZSTD, async (t) => {
  const { rollout, find } = fixture(t);
  const text = `${JSON.stringify({ type: "session_meta", payload: { id: uuid(1), long: "x".repeat(70_000) } })}\n`;
  const plain = rollout(1, { text });
  rollout(1, { packed: true, text });
  const found = session(await find(uuid(1)));
  assert.deepEqual([pathsOf(found), codes(found)], [[plain], []]);
});

test("a cut search for children reads the oldest candidates first", async (t) => {
  const { rollout, find } = fixture(t);
  rollout(1);
  const child = rollout(2, { parent: uuid(1) });
  rollout(3, { day: "2026-11-20" });
  const found = session(await find(uuid(1), { limits: { childFiles: 1 } }));
  assert.deepEqual([pathsOf(found).includes(child), codes(found)], [true, [["search_limit", null]]]);
});

test("a possible child that is gone after the walk gives unreadable_file", NEEDS_ZSTD, async (t) => {
  const { rollout, find } = fixture(t);
  const main = rollout(1, { packed: true });
  const child = rollout(2, { parent: uuid(1) });
  // The first decoder reads the main log, after the walk. Codex packs the child at that time.
  const zstd: typeof zlib.createZstdDecompress = (options) => {
    if (existsSync(child)) renameSync(child, `${child}.zst`);
    return zlib.createZstdDecompress(options);
  };
  const found = session(await find(uuid(1), { zstd }));
  assert.deepEqual([pathsOf(found), codes(found)], [[main], [["unreadable_file", 1]]]);
});

test("a subagents folder that cannot be opened gives unreadable_file", async (t) => {
  const { lead, subagent, find, sessionFolder } = fixture(t);
  lead(1);
  subagent(1, "agent-a");
  const folder = join(sessionFolder(1), "subagents");
  chmodSync(folder, 0o000);
  const found = session(await find(uuid(1)));
  chmodSync(folder, 0o700);
  assert.deepEqual(codes(found), [["unreadable_file", 1]]);
});

test("an archived_sessions that is not a folder gives unreadable_file", async (t) => {
  const { rollout, find, write, codexRoot } = fixture(t);
  rollout(1);
  write(join(dirname(codexRoot), "archived_sessions"), "not a folder");
  assert.deepEqual(codes(session(await find(uuid(1)))), [["unreadable_file", 1]]);
});

test("a thread with one plain and one compressed file has both, or compressed_log with no zstd", NEEDS_ZSTD, async (t) => {
  const { rollout, find } = fixture(t);
  const first = rollout(1);
  const second = rollout(1, { second: uuid(9), day: "2026-11-19", packed: true });
  const both = session(await find(uuid(1)));
  assert.deepEqual([pathsOf(both), codes(both)], [[first, second].sort(), []]);
  const one = session(await find(uuid(1), { zstd: null }));
  assert.deepEqual([pathsOf(one), codes(one)], [[first], [["compressed_log", 1]]]);
});

test("a log that Codex packs during the search never leaves an older session as the newest one", NEEDS_ZSTD, async (t) => {
  const env = { CLAUDE_CODE_SESSION_ID: uuid(1) };
  // Each case: the other logs, the variables, and the answers that are right beside the packed session.
  const cases: readonly { others: (f: ReturnType<typeof fixture>) => void; env?: Search["env"]; right: readonly unknown[] }[] = [
    { others: () => {}, right: ["search_incomplete", "session_unreadable"] },
    { others: (f) => f.lead(2, { mtime: ago(50) }), right: ["search_incomplete", "session_unreadable"] },
    {
      others: (f) => {
        f.lead(2, { mtime: ago(50) });
        f.rollout(3, { second: uuid(9), day: "2026-11-17", mtime: ago(90) });
      },
      right: ["search_incomplete", "session_unreadable"],
    },
    {
      // An older copy of the same log stays in the archive.
      others: (f) => {
        f.lead(2, { mtime: ago(50) });
        f.rollout(3, { archived: true, packed: true, mtime: ago(200) });
      },
      right: ["search_incomplete", "session_unreadable"],
    },
    {
      others: (f) => {
        f.lead(1, { mtime: ago(90) });
        f.lead(2, { mtime: ago(50) });
      },
      env, right: [null],
    },
  ];
  for (const [at, { others, env: variables, right }] of cases.entries()) {
    const f = fixture(t);
    others(f);
    // The archive is listed after the day folders, so the clock is also read between that and the time check.
    f.rollout(8, { archived: true, cwd: f.box.path("work", "other"), mtime: ago(200) });
    const plain = f.rollout(3, { mtime: ago(40) });
    const text = readFileSync(plain, "utf8");
    const answerOf = async (packAt: number) => {
      f.write(plain, text, ago(40));
      rmSync(`${plain}.zst`, { force: true });
      let calls = 0;
      const nowMs = (): number => {
        if (calls === packAt) {
          f.write(`${plain}.zst`, pack(text), ago(40));
          rmSync(plain);
        }
        calls += 1;
        return NOW;
      };
      const found = await f.find(null, { env: variables ?? {}, nowMs });
      const answer = !found.ok ? found.error.code : variables === undefined ? found.value.id : found.value.otherSession?.id ?? null;
      return { answer, calls };
    };
    const { answer: whole, calls } = await answerOf(-1);
    assert.equal(whole, codexId(3), `case ${at}`);
    const answers = [];
    for (let packAt = 0; packAt < calls; packAt += 1) answers.push((await answerOf(packAt)).answer);
    for (const [packAt, answer] of answers.entries()) {
      assert.ok(answer === whole || right.includes(answer), `case ${at}, clock call ${packAt}: ${answer}`);
    }
    assert.ok(answers.includes(right[0] as string | null), `case ${at}: the log was never gone`);
  }
});

test("an idle session of the variable names no newest session after a cut walk", async (t) => {
  const { lead, rollout, find, box } = fixture(t);
  lead(1, { mtime: ago(90) });
  lead(2, { mtime: ago(40) });
  rollout(3, { cwd: box.path("work", "other"), mtime: ago(200) });
  rollout(4, { cwd: box.path("work", "other"), mtime: ago(200) });
  const env = { CLAUDE_CODE_SESSION_ID: uuid(1) };
  const whole = session(await find(null, { env }));
  assert.deepEqual([whole.idle, whole.otherSession?.id], [true, claudeId(2)]);
  const cut = session(await find(null, { env, limits: { codexNames: 1 } }));
  assert.deepEqual([cut.idle, cut.otherSession], [false, null]);
});

test("with a Codex root flag the archive is not searched, and the answer says so", async (t) => {
  const { rollout, find, codexRoot } = fixture(t);
  rollout(1);
  rollout(2, { archived: true, parent: uuid(1) });
  const found = session(await find(uuid(1), { codexRoot }));
  assert.deepEqual(codes(found), [["search_limit", null]]);
  assert.deepEqual([found.archiveNotSearched, found.searchCut], [true, false]);
});

test("CLAUDE_CONFIG_DIR and CODEX_HOME give the log roots, and a flag wins over them", async (t) => {
  const { write, find, box, claudeRoot, lead } = fixture(t);
  const config = box.path("config");
  const moved = write(join(config, "projects", "-p", `${uuid(1)}.jsonl`), "{}\n");
  const env = { CLAUDE_CONFIG_DIR: config };
  assert.deepEqual(pathsOf(session(await find(uuid(1), { env }))), [moved]);
  const home = lead(1);
  assert.deepEqual(pathsOf(session(await find(uuid(1), { env, claudeRoot }))), [home]);
});

test("a root that is not an absolute folder gives log_root_unusable, unless the other root has the ID", async (t) => {
  const { lead, rollout, find, write, box } = fixture(t);
  lead(1);
  rollout(2);
  const file = write(box.path("not-a-folder"), "x");
  const unusable = [
    { env: { CLAUDE_CONFIG_DIR: "relative" } }, { env: { CODEX_HOME: "relative" } }, { claudeRoot: "" }, { codexRoot: file },
  ];
  for (const search of unusable) assert.equal(failure(await find(uuid(9), search)).code, "log_root_unusable", JSON.stringify(search));
  assert.equal(session(await find(uuid(2), { env: { CLAUDE_CONFIG_DIR: "relative" } })).agent, "codex");
  assert.equal(session(await find(uuid(1), { env: { CODEX_HOME: "relative" } })).agent, "claude");
});

test("a Kimi ID is named as not supported, and a cut Kimi search is not a deleted session", async (t) => {
  const { find, write, box } = fixture(t);
  const wire = (n: number) => write(
    join(box.home, ".kimi-code", "sessions", "wd_work_aabbccddeeff", `session_${uuid(n)}`, "agents", "main", "wire.jsonl"), "{}\n");
  wire(1);
  assert.equal(failure(await find(shortIdOf("kimi", uuid(1)))).code, "agent_not_supported");
  assert.equal(failure(await find(uuid(2))).code, "session_not_found");
  for (let n = 3; n < 260; n += 1) wire(n);
  assert.equal(failure(await find(uuid(999))).code, "search_incomplete");
});

test("a short ID never matches a file name by its text", async (t) => {
  const { lead, find } = fixture(t);
  lead(1, { mtime: NOW - MINUTE });
  assert.equal(failure(await find(uuid(1).slice(-12))).code, "session_not_found");
});

test("one deadline bounds the walk of all project folders of Claude Code", async (t) => {
  const { lead, find, box } = fixture(t);
  for (let n = 1; n <= 12; n += 1) lead(n, { cwd: box.path("work", `p${n}`) });
  let now = NOW;
  const error = failure(await find(uuid(99), { limits: { walkMs: 8 }, nowMs: () => (now += 1) }));
  assert.equal(error.code, "search_incomplete");
});

test("a child thread as argument shows only that thread and names its main session", async (t) => {
  const { rollout, find } = fixture(t);
  rollout(1);
  const child = rollout(2, { session: uuid(1), parent: uuid(1) });
  rollout(3, { session: uuid(1), parent: uuid(2) });
  rollout(4, { archived: true, parent: uuid(2) });
  rollout(5, { text: "no newline" });
  const found = session(await find(uuid(2)));
  assert.deepEqual(pathsOf(found), [child]);
  assert.deepEqual([found.id, found.root], [shortIdOf("codex", uuid(2)), shortIdOf("codex", uuid(1))]);
  assert.deepEqual(found.reasons, []);
});

test("the main session of a child is the top of its parents, also when a log is gone", async (t) => {
  const { rollout, find } = fixture(t);
  rollout(1);
  rollout(2, { parent: uuid(1) });
  rollout(3, { parent: uuid(2) });
  rollout(5, { parent: uuid(4) });
  assert.equal(session(await find(uuid(3))).root, shortIdOf("codex", uuid(1)));
  assert.equal(session(await find(uuid(5))).root, shortIdOf("codex", uuid(4)));
});

const ago = (minutes: number): number => NOW - minutes * MINUTE;
const claudeId = (n: number) => shortIdOf("claude", uuid(n));
const codexId = (n: number) => shortIdOf("codex", uuid(n));
const chosen = (found: costSession.CostSession) => [found.agent, found.id, found.selectedBy];

test("a Claude variable selects its session before a newer one of the folder", async (t) => {
  const { lead, find } = fixture(t);
  lead(1, { mtime: ago(5) });
  lead(2);
  const found = session(await find(null, { env: { CLAUDE_CODE_SESSION_ID: uuid(1).toUpperCase() } }));
  assert.deepEqual(chosen(found), ["claude", claudeId(1), "environment"]);
});

test("CODEX_SESSION_ID comes before CODEX_THREAD_ID, and an empty variable is not set", async (t) => {
  const { rollout, find } = fixture(t);
  rollout(1);
  rollout(2);
  const both = session(await find(null, { env: { CODEX_SESSION_ID: uuid(1), CODEX_THREAD_ID: uuid(2) } }));
  assert.deepEqual(chosen(both), ["codex", codexId(1), "environment"]);
  const thread = session(await find(null, { env: { CODEX_SESSION_ID: "", CODEX_THREAD_ID: uuid(2), CLAUDE_CODE_SESSION_ID: "" } }));
  assert.deepEqual(chosen(thread), ["codex", codexId(2), "environment"]);
});

test("with no ID the newest session of the folder is used, by either agent", async (t) => {
  const { lead, rollout, find } = fixture(t);
  lead(1, { mtime: ago(90) });
  rollout(2, { mtime: ago(60) });
  assert.deepEqual(chosen(session(await find(null))), ["codex", codexId(2), "folder"]);
  lead(3, { mtime: ago(45) });
  assert.deepEqual(chosen(session(await find(null))), ["claude", claudeId(3), "folder"]);
});

test("with no argument a Codex child gives its root, from the folder and from the variable", async (t) => {
  const { rollout, find } = fixture(t);
  const root = rollout(1, { mtime: ago(50) });
  const child = rollout(2, { session: uuid(1), parent: uuid(1), mtime: ago(1) });
  for (const env of [{}, { CODEX_THREAD_ID: uuid(2) }]) {
    const found = session(await find(null, { env }));
    assert.deepEqual([found.id, found.root, pathsOf(found)], [codexId(1), null, [root, child].sort()]);
  }
});

test("a child whose main log is gone is shown alone and names its main session", async (t) => {
  const { rollout, find } = fixture(t);
  const child = rollout(2, { session: uuid(1), parent: uuid(1) });
  for (const env of [{}, { CODEX_THREAD_ID: uuid(2) }]) {
    const found = session(await find(null, { env }));
    assert.deepEqual([found.id, found.root, pathsOf(found)], [codexId(2), codexId(1), [child]]);
  }
});

test("a variable session with no write for 30 minutes gives the newest session of the folder", async (t) => {
  const { lead, rollout, find } = fixture(t);
  const env = { CLAUDE_CODE_SESSION_ID: uuid(1) };
  lead(1, { mtime: ago(120) });
  lead(2, { mtime: ago(180) });
  const alone = session(await find(null, { env }));
  assert.deepEqual([alone.idle, alone.otherSession], [false, null]);
  rollout(3, { mtime: ago(60) });
  const found = session(await find(null, { env }));
  assert.deepEqual([found.id, found.idle], [claudeId(1), true]);
  assert.deepEqual(found.otherSession, { id: codexId(3), agent: "codex", last_write_at: ago(60) });
});

test("another session of the folder with a write in the last 30 minutes is named, not for a given ID", async (t) => {
  const { lead, rollout, find, box } = fixture(t);
  lead(1);
  lead(2, { mtime: ago(31) });
  lead(4, { cwd: box.path("work", "other") });
  assert.equal(session(await find(null)).otherSession, null);
  rollout(3, { mtime: ago(29) });
  const other = { id: codexId(3), agent: "codex", last_write_at: ago(29) };
  for (const env of [{}, { CLAUDE_CODE_SESSION_ID: uuid(1) }]) {
    const found = session(await find(null, { env }));
    assert.deepEqual([found.id, found.idle, found.otherSession], [claudeId(1), false, other]);
  }
  assert.equal(session(await find(uuid(1))).otherSession, null);
});

test("a bad variable stops, and an argument makes the variables not count", async (t) => {
  const { lead, find } = fixture(t);
  lead(1);
  const bad = [
    { CLAUDE_CODE_SESSION_ID: "../x" }, { CLAUDE_CODE_SESSION_ID: claudeId(1) },
    { CODEX_SESSION_ID: "x", CODEX_THREAD_ID: uuid(1) }, { CLAUDE_CODE_SESSION_ID: uuid(1), CODEX_THREAD_ID: "x" },
  ];
  for (const env of bad) {
    const error = failure(await find(null, { env }));
    assert.deepEqual([error.code, error.selectedBy], ["usage_error", "environment"], JSON.stringify(env));
    assert.equal(session(await find(uuid(1), { env })).selectedBy, "argument");
  }
  assert.deepEqual([failure(await find("")).code, failure(await find("")).selectedBy], ["usage_error", "argument"]);
});

test("a variable ID with no log gives session_not_found and never the newest session", async (t) => {
  const { lead, rollout, find } = fixture(t);
  lead(1);
  rollout(2);
  for (const env of [{ CLAUDE_CODE_SESSION_ID: uuid(9) }, { CODEX_THREAD_ID: uuid(9) }, { CODEX_THREAD_ID: uuid(1) }]) {
    const error = failure(await find(null, { env }));
    assert.deepEqual([error.code, error.selectedBy, error.sessions], ["session_not_found", "environment", []]);
  }
});

test("a variable search that was not complete gives search_incomplete with the last sessions", async (t) => {
  const { lead, find, claudeRoot, box } = fixture(t);
  lead(1);
  const outside = box.path("outside");
  mkdirSync(outside);
  symlinkSync(outside, join(claudeRoot, "-another-project"));
  const error = failure(await find(null, { env: { CLAUDE_CODE_SESSION_ID: uuid(9) } }));
  assert.deepEqual([error.code, error.sessions.map((row) => row.id)], ["search_incomplete", [claudeId(1)]]);
});

test("two variables give session_ambiguous with both sessions and no choice", async (t) => {
  const { lead, find } = fixture(t);
  lead(1, { mtime: ago(3) });
  const error = failure(await find(null, { env: { CLAUDE_CODE_SESSION_ID: uuid(1), CODEX_THREAD_ID: uuid(2) } }));
  assert.equal(error.code, "session_ambiguous");
  assert.deepEqual(error.sessions, [
    { id: claudeId(1), agent: "claude", folder: "app", last_write_at: ago(3) },
    { id: codexId(2), agent: "codex", folder: null, last_write_at: null },
  ]);
});

test("two folders with the same project name do not mix", async (t) => {
  const { lead, rollout, find, box } = fixture(t);
  const first = box.path("work", "one", "app");
  const second = box.path("work", "two", "app");
  lead(1, { cwd: first, mtime: ago(50) });
  rollout(2, { cwd: second, mtime: ago(1) });
  assert.equal(session(await find(null, { cwd: first })).id, claudeId(1));
  assert.equal(session(await find(null, { cwd: second })).id, codexId(2));
});

test("the project folder name is only a filter: the cwd of the log decides", async (t) => {
  const { lead, find, cwd, box } = fixture(t);
  lead(1, { mtime: ago(50) });
  lead(2, { cwd: box.path("work-app"), project: cwd });
  assert.equal(session(await find(null)).id, claudeId(1));
});

test("a session with no usable cwd is not selected, and a later first cwd row counts", async (t) => {
  const { lead, rollout, find, cwd } = fixture(t);
  lead(1, { mtime: ago(50), text: `{"type":"summary"}\n${JSON.stringify({ type: "user", cwd })}\n` });
  lead(2, { text: '{"type":"summary"}\n' });
  rollout(3, { text: "not a row\n", mtime: ago(1) });
  assert.equal(session(await find(null)).id, claudeId(1));
});

test("the current folder also matches as its real path", async (t) => {
  const { lead, find, cwd, box } = fixture(t);
  lead(1);
  const link = box.path("link");
  symlinkSync(cwd, link);
  assert.equal(session(await find(null, { cwd: link })).id, claudeId(1));
});

test("a subagent write makes its session the newest, among the 5 newest leads", async (t) => {
  const { lead, subagent, find } = fixture(t);
  for (let n = 1; n <= 6; n += 1) lead(n, { mtime: ago(40 + n) });
  subagent(6, "agent-a", ago(1));
  assert.equal(session(await find(null)).id, claudeId(1));
  subagent(5, "agent-a", ago(2));
  assert.equal(session(await find(null)).id, claudeId(5));
});

test("a folder with no session gives at most 10 last sessions of all folders", async (t) => {
  const { lead, rollout, find, box } = fixture(t);
  for (let n = 1; n <= 9; n += 1) lead(n, { mtime: ago(n * 2) });
  rollout(20, { mtime: ago(1) });
  rollout(21, { session: uuid(20), parent: uuid(20), mtime: ago(3) });
  rollout(22, { packed: true, mtime: ago(100) });
  const error = failure(await find(null, { cwd: box.path("work", "empty"), zstd: null }));
  // The compressed log is newer than no match, so the search is not complete.
  assert.deepEqual([error.code, error.sessions.length], ["search_incomplete", 10]);
  assert.deepEqual(error.sessions.slice(0, 2), [
    { id: codexId(20), agent: "codex", folder: "app", last_write_at: ago(1) },
    { id: claudeId(1), agent: "claude", folder: "app", last_write_at: ago(2) },
  ]);
  assert.equal(new Set(error.sessions.map((row) => row.id)).size, 10);
});

test("a folder with no session and a complete search gives session_not_found", async (t) => {
  const { lead, find, box } = fixture(t);
  const empty = box.path("work", "empty");
  assert.deepEqual([failure(await find(null)).code, failure(await find(null)).sessions], ["session_not_found", []]);
  lead(1);
  const error = failure(await find(null, { cwd: empty }));
  assert.deepEqual([error.code, error.selectedBy, error.sessions.map((row) => row.id)],
    ["session_not_found", "folder", [claudeId(1)]]);
});

test("a cut search with no ID names no newest session", async (t) => {
  const { lead, rollout, find, box } = fixture(t);
  lead(1, { mtime: ago(50) });
  rollout(2, { cwd: box.path("work", "other"), mtime: ago(1) });
  let now = NOW;
  const cuts: readonly Search[] = [
    { limits: { folderReads: 1 } }, { limits: { folderMs: 1 }, nowMs: () => (now += 1) }, { limits: { codexNames: 0 } },
  ];
  for (const search of cuts) assert.equal(failure(await find(null, search)).code, "search_incomplete", JSON.stringify(search.limits));
  assert.equal(session(await find(null)).id, claudeId(1));
});

test("a log newer than the best match that cannot be read stops the choice", async (t) => {
  const { lead, rollout, find } = fixture(t);
  lead(1, { mtime: ago(50) });
  rollout(2, { packed: true, mtime: ago(60) });
  assert.equal(session(await find(null)).id, claudeId(1));
  rollout(3, { packed: true, mtime: ago(10) });
  assert.equal(failure(await find(null, { zstd: null })).code, "search_incomplete");
  const closed = fixture(t);
  closed.lead(1, { mtime: ago(50) });
  chmodSync(closed.lead(2), 0o000);
  assert.equal(failure(await closed.find(null)).code, "search_incomplete");
});

test("a newer log whose head the byte limit cut stops the choice: its folder is not known", async (t) => {
  const long = "x".repeat(70_000);
  const cut = {
    claude: (f: ReturnType<typeof fixture>) => f.lead(2, { text: `${JSON.stringify({ type: "user", long, cwd: f.cwd })}\n` }),
    codex: (f: ReturnType<typeof fixture>) => f.rollout(2, {
      text: `${JSON.stringify({ type: "session_meta", payload: { id: uuid(2), base_instructions: long, cwd: f.cwd } })}\n`,
    }),
    compressed: (f: ReturnType<typeof fixture>) => f.rollout(2, {
      packed: true,
      text: `${JSON.stringify({ type: "session_meta", payload: { id: uuid(2), base_instructions: long, cwd: f.cwd } })}\n`,
    }),
    // Frames with no data pass the limit of the packed bytes before the first row comes.
    emptyFrames: (f: ReturnType<typeof fixture>) => {
      const path = f.rollout(2, { packed: true });
      const empty = Buffer.from([0x50, 0x2a, 0x4d, 0x18, 0, 0, 0, 0]);
      f.write(path, Buffer.concat(Array.from({ length: 17_000 }, () => empty)));
    },
  };
  for (const [agent, write] of Object.entries(cut)) {
    const older = fixture(t);
    older.lead(1, { mtime: ago(50) });
    write(older);
    assert.equal(failure(await older.find(null)).code, "search_incomplete", agent);
    const only = fixture(t);
    write(only);
    assert.equal(failure(await only.find(null)).code, "search_incomplete", agent);
  }
});

test("a large log with a readable head, or a complete first row of another type, does not stop the choice", async (t) => {
  const { lead, rollout, find, box } = fixture(t);
  const long = `${JSON.stringify({ type: "user", text: "x".repeat(70_000) })}\n`;
  lead(1, { mtime: ago(50) });
  rollout(2, { text: `{"type":"turn_context"}\n${long}` });
  lead(3, { project: box.path("work", "app"), text: `${JSON.stringify({ type: "user", cwd: box.path("work-app") })}\n${long}` });
  assert.equal(session(await find(null)).id, claudeId(1));
});

test("a newer log that is a link stops the choice by the time of the link, in the current folder only", async (t) => {
  // Puts the file elsewhere and a link in its place, each with its own time.
  const linkAt = (f: ReturnType<typeof fixture>, path: string, linked: number) => {
    const moved = f.box.path("moved.jsonl");
    renameSync(path, moved);
    symlinkSync(moved, path);
    lutimesSync(path, linked / 1000, linked / 1000);
  };
  const logs = {
    claude: (f: ReturnType<typeof fixture>, mtime: number) => f.lead(2, { mtime }),
    codex: (f: ReturnType<typeof fixture>, mtime: number) => f.rollout(2, { mtime }),
  };
  for (const [agent, write] of Object.entries(logs)) {
    const newer = fixture(t);
    newer.lead(1, { mtime: ago(50) });
    linkAt(newer, write(newer, ago(90)), ago(10));
    assert.equal(failure(await newer.find(null)).code, "search_incomplete", agent);
    const older = fixture(t);
    older.lead(1, { mtime: ago(50) });
    linkAt(older, write(older, ago(1)), ago(60));
    assert.equal(session(await older.find(null)).id, claudeId(1), agent);
    const only = fixture(t);
    linkAt(only, write(only, ago(90)), ago(10));
    const error = failure(await only.find(null));
    assert.deepEqual([error.code, error.sessions], ["search_incomplete", [
      { id: shortIdOf(agent as "claude" | "codex", uuid(2)), agent, folder: null, last_write_at: ago(10) },
    ]]);
  }
  const elsewhere = fixture(t);
  elsewhere.lead(1, { mtime: ago(50) });
  linkAt(elsewhere, elsewhere.lead(2, { cwd: elsewhere.box.path("work", "other") }), ago(10));
  assert.equal(session(await elsewhere.find(null)).id, claudeId(1));
});

test("with no ID a log folder that is not usable gives log_root_unusable", async (t) => {
  const { lead, find } = fixture(t);
  lead(1);
  const error = failure(await find(null, { env: { CODEX_HOME: "relative" } }));
  assert.deepEqual([error.code, error.selectedBy], ["log_root_unusable", "folder"]);
});

test("an ID that both agents have gives session_ambiguous and no choice", async (t) => {
  const { lead, rollout, find } = fixture(t);
  lead(1, { mtime: ago(3) });
  rollout(1, { mtime: ago(2) });
  const error = failure(await find(uuid(1)));
  assert.deepEqual([error.code, error.selectedBy], ["session_ambiguous", "argument"]);
  assert.deepEqual(error.sessions.map((row) => [row.agent, row.id]), [["codex", codexId(1)], ["claude", claudeId(1)]]);
  // Each short ID names one of the two.
  assert.equal(session(await find(claudeId(1))).agent, "claude");
});
