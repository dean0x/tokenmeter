import "./isolate.ts";

import assert from "node:assert/strict";
import { mkdirSync, renameSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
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
}

function fixture(t: TestContext) {
  const box = makeSandbox(t);
  const cwd = box.path("work", "app");
  mkdirSync(cwd, { recursive: true });
  const claudeRoot = join(box.home, ".claude", "projects");
  const codexRoot = join(box.home, ".codex", "sessions");
  const write = (path: string, text: string, mtime = NOW): string => {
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
      return write(join(folder, name), options.text ?? `${JSON.stringify(meta)}\n`, options.mtime);
    },
    find(argument: string | null, search: Search = {}) {
      return costSession.findCostSession({
        argument, env: search.env ?? {}, cwd: search.cwd ?? cwd, homeDir: box.home,
        claudeRoot: search.claudeRoot ?? null, codexRoot: search.codexRoot ?? null,
      }, { ...DEPS, nowMs: search.nowMs ?? DEPS.nowMs }, { ...costFiles.SEARCH_LIMITS, ...search.limits });
    },
  };
}

function session(result: ReturnType<typeof costSession.findCostSession>) {
  assert.ok(result.ok, result.ok ? "" : result.error.code);
  return result.value;
}

function failure(result: ReturnType<typeof costSession.findCostSession>) {
  assert.ok(!result.ok, "expected a failure");
  return result.error;
}

const filesOf = (found: costSession.CostSession) => found.files.map((file) => [file.role, file.kind, file.path]);
const pathsOf = (found: costSession.CostSession) => found.files.map((file) => file.path).sort();
const codes = (found: costSession.CostSession) => found.reasons.map((reason) => [reason.code, reason.count]);

test("a Claude session gives its lead, its compact requests and its subagents, by either ID form", (t) => {
  const { lead, subagent, calls, find } = fixture(t);
  const main = lead(1);
  const second = subagent(1, "agent-b");
  const first = subagent(1, "agent-a");
  const record = calls(1);
  lead(2);
  const byUuid = session(find(uuid(1).toUpperCase()));
  assert.deepEqual(filesOf(byUuid), [
    ["lead", "log", main], ["lead", "compact_requests", record], ["subagent", "log", first], ["subagent", "log", second],
  ]);
  assert.deepEqual([byUuid.agent, byUuid.id, byUuid.folder, byUuid.root, byUuid.selectedBy],
    ["claude", shortIdOf("claude", uuid(1)), "app", null, "argument"]);
  assert.deepEqual(byUuid.reasons, []);
  assert.ok(byUuid.files.every((file) => file.uuid === uuid(1) && file.ino > 0 && file.size > 0));
  assert.deepEqual(session(find(shortIdOf("claude", uuid(1)))), byUuid);
});

test("all Claude lead files with the same ID belong to the session", (t) => {
  const { lead, find, box } = fixture(t);
  const here = lead(1);
  const there = lead(1, { cwd: box.path("work", "other") });
  assert.deepEqual(pathsOf(session(find(uuid(1)))), [here, there].sort());
});

test("both files of a reverted Codex thread belong to it", (t) => {
  const { rollout, find } = fixture(t);
  const first = rollout(1);
  const second = rollout(1, { second: uuid(9), day: "2026-11-19" });
  const found = session(find(shortIdOf("codex", uuid(1))));
  assert.deepEqual([found.agent, found.id, found.folder], ["codex", shortIdOf("codex", uuid(1)), "app"]);
  assert.deepEqual(pathsOf(found), [first, second].sort());
  assert.ok(found.files.every((file) => file.role === "lead" && file.head?.cliVersion === "0.160.0"));
});

test("Codex children count from any later day folder, by the root ID or by a parent ID", (t) => {
  const { rollout, find } = fixture(t);
  const root = rollout(1);
  const byRoot = rollout(2, { day: "2026-11-20", session: uuid(1) });
  const byParent = rollout(3, { day: "2026-11-21", parent: uuid(1) });
  const grandchild = rollout(4, { day: "2026-11-22", parent: uuid(3) });
  const dayBefore = rollout(5, { day: "2026-11-17", parent: uuid(1) });
  rollout(6, { day: "2026-11-16", parent: uuid(1) });
  rollout(7, { session: uuid(8), parent: uuid(8) });
  const found = session(find(uuid(1)));
  assert.deepEqual(pathsOf(found), [root, byRoot, byParent, grandchild, dayBefore].sort());
  assert.equal(found.files.filter((file) => file.role === "subagent").length, 4);
  assert.equal(found.files[0]?.path, root);
  assert.deepEqual(found.reasons, []);
});

test("a value that is not an ID stops before any folder is read", (t) => {
  const { find } = fixture(t);
  const bad = ["../x", `../${uuid(1)}`, `${uuid(1)}/..`, `${uuid(1)}.jsonl`, `${uuid(1)}\n`, "abc", "0123456789abc", "g".repeat(12)];
  for (const value of bad) {
    // A relative root would give log_root_unusable if the finder looked at it.
    const error = failure(find(value, { claudeRoot: "relative", codexRoot: "relative" }));
    assert.deepEqual([error.code, error.selectedBy, error.sessions], ["usage_error", "argument", []], JSON.stringify(value));
  }
});

test("an unknown ID is deleted only after a complete search, and a set folder is named", (t) => {
  const { lead, find, claudeRoot, codexRoot } = fixture(t);
  lead(1);
  const plain = failure(find(uuid(2)));
  assert.deepEqual([plain.code, plain.selectedBy, plain.setFolder], ["session_not_found", "argument", false]);
  assert.equal(failure(find(uuid(2), { claudeRoot, codexRoot })).setFolder, true);
});

test("a linked subagents folder or Codex day folder gives unreadable_file", (t) => {
  const { lead, rollout, find, sessionFolder, codexRoot, box } = fixture(t);
  lead(1);
  const outside = box.path("outside");
  mkdirSync(outside);
  mkdirSync(sessionFolder(1), { recursive: true });
  symlinkSync(outside, join(sessionFolder(1), "subagents"));
  assert.deepEqual(codes(session(find(uuid(1)))), [["unreadable_file", 1]]);
  rollout(2);
  symlinkSync(outside, join(codexRoot, "2026", "11", "19"));
  assert.deepEqual(codes(session(find(uuid(2)))), [["unreadable_file", 1]]);
});

test("a linked folder of another project gives no sign, but hides a session that was not found", (t) => {
  const { lead, find, claudeRoot, box } = fixture(t);
  lead(1);
  const outside = box.path("outside");
  mkdirSync(outside);
  symlinkSync(outside, join(claudeRoot, "-another-project"));
  assert.deepEqual(session(find(uuid(1))).reasons, []);
  assert.equal(failure(find(uuid(2))).code, "search_incomplete");
});

test("a lead file that is a link is refused, and a linked second lead gives a sign", (t) => {
  const { lead, find, sessionFolder, box } = fixture(t);
  const elsewhere = box.path("work", "other");
  const target = lead(1, { cwd: elsewhere });
  const moved = box.path("target.jsonl");
  renameSync(target, moved);
  mkdirSync(dirname(sessionFolder(1)), { recursive: true });
  symlinkSync(moved, `${sessionFolder(1)}.jsonl`);
  assert.equal(failure(find(uuid(1))).code, "session_unreadable");
  renameSync(moved, target);
  assert.deepEqual(codes(session(find(uuid(1)))), [["unreadable_file", 1]]);
});

test("a folder above its name limit gives search_incomplete, never deleted", (t) => {
  const { lead, rollout, find } = fixture(t);
  for (const n of [1, 2, 3]) lead(n);
  assert.equal(failure(find(uuid(9), { limits: { names: 2 } })).code, "search_incomplete");
  for (const n of [4, 5, 6]) rollout(n);
  assert.equal(failure(find(uuid(9), { limits: { codexNames: 2 } })).code, "search_incomplete");
});

test("more subagent files than the limit give search_limit", (t) => {
  const { lead, subagent, find } = fixture(t);
  lead(1);
  subagent(1, "agent-a");
  subagent(1, "agent-b");
  const found = session(find(uuid(1), { limits: { subagentFiles: 1 } }));
  assert.equal(found.files.length, 2);
  assert.deepEqual(codes(found), [["search_limit", null]]);
  assert.equal(found.searchCut, true);
});

test("a cut search for children gives search_limit, by the file limit and by the time limit", (t) => {
  const { rollout, find } = fixture(t);
  rollout(1);
  rollout(2, { parent: uuid(1) });
  rollout(3, { parent: uuid(1) });
  const byFiles = session(find(uuid(1), { limits: { childFiles: 1 } }));
  assert.deepEqual([byFiles.files.length, codes(byFiles), byFiles.searchCut], [2, [["search_limit", null]], true]);
  let now = NOW;
  const byTime = session(find(uuid(1), { limits: { childMs: 1 }, nowMs: () => (now += 1) }));
  assert.deepEqual([byTime.files.length, codes(byTime)], [1, [["search_limit", null]]]);
});

test("a possible child with no readable first row gives unreadable_file", (t) => {
  const { rollout, find } = fixture(t);
  rollout(1);
  rollout(2, { text: '{"type":"session_meta"' });
  assert.deepEqual(codes(session(find(uuid(1)))), [["unreadable_file", 1]]);
});

test("compressed and archived possible children give compressed_log and are not read", (t) => {
  const { rollout, find } = fixture(t);
  const root = rollout(1);
  rollout(2, { packed: true, parent: uuid(1) });
  rollout(3, { archived: true, parent: uuid(1) });
  const found = session(find(uuid(1)));
  assert.deepEqual(pathsOf(found), [root]);
  assert.deepEqual(codes(found), [["compressed_log", 2]]);
  assert.equal(found.archiveNotSearched, false);
});

test("a session with only compressed or archived logs is unreadable for that reason", (t) => {
  const { rollout, find } = fixture(t);
  rollout(1, { packed: true });
  rollout(2, { archived: true });
  for (const n of [1, 2]) {
    const error = failure(find(uuid(n)));
    assert.deepEqual([error.code, error.compressed], ["session_unreadable", true]);
  }
});

test("with a Codex root flag the archive is not searched, and the answer says so", (t) => {
  const { rollout, find, codexRoot } = fixture(t);
  rollout(1);
  rollout(2, { archived: true, parent: uuid(1) });
  const found = session(find(uuid(1), { codexRoot }));
  assert.deepEqual(codes(found), [["search_limit", null]]);
  assert.deepEqual([found.archiveNotSearched, found.searchCut], [true, false]);
});

test("CLAUDE_CONFIG_DIR and CODEX_HOME give the log roots, and a flag wins over them", (t) => {
  const { write, find, box, claudeRoot, lead } = fixture(t);
  const config = box.path("config");
  const moved = write(join(config, "projects", "-p", `${uuid(1)}.jsonl`), "{}\n");
  const env = { CLAUDE_CONFIG_DIR: config };
  assert.deepEqual(pathsOf(session(find(uuid(1), { env }))), [moved]);
  const home = lead(1);
  assert.deepEqual(pathsOf(session(find(uuid(1), { env, claudeRoot }))), [home]);
});

test("a root that is not an absolute folder gives log_root_unusable, unless the other root has the ID", (t) => {
  const { lead, rollout, find, write, box } = fixture(t);
  lead(1);
  rollout(2);
  const file = write(box.path("not-a-folder"), "x");
  const unusable = [
    { env: { CLAUDE_CONFIG_DIR: "relative" } }, { env: { CODEX_HOME: "relative" } }, { claudeRoot: "" }, { codexRoot: file },
  ];
  for (const search of unusable) assert.equal(failure(find(uuid(9), search)).code, "log_root_unusable", JSON.stringify(search));
  assert.equal(session(find(uuid(2), { env: { CLAUDE_CONFIG_DIR: "relative" } })).agent, "codex");
  assert.equal(session(find(uuid(1), { env: { CODEX_HOME: "relative" } })).agent, "claude");
});

test("a Kimi ID is named as not supported, and a cut Kimi search is not a deleted session", (t) => {
  const { find, write, box } = fixture(t);
  const wire = (n: number) => write(
    join(box.home, ".kimi-code", "sessions", "wd_work_aabbccddeeff", `session_${uuid(n)}`, "agents", "main", "wire.jsonl"), "{}\n");
  wire(1);
  assert.equal(failure(find(shortIdOf("kimi", uuid(1)))).code, "agent_not_supported");
  assert.equal(failure(find(uuid(2))).code, "session_not_found");
  for (let n = 3; n < 260; n += 1) wire(n);
  assert.equal(failure(find(uuid(999))).code, "search_incomplete");
});

test("a short ID never matches a file name by its text", (t) => {
  const { lead, find } = fixture(t);
  lead(1, { mtime: NOW - MINUTE });
  assert.equal(failure(find(uuid(1).slice(-12))).code, "session_not_found");
});

test("one deadline bounds the walk of all project folders of Claude Code", (t) => {
  const { lead, find, box } = fixture(t);
  for (let n = 1; n <= 12; n += 1) lead(n, { cwd: box.path("work", `p${n}`) });
  let now = NOW;
  const error = failure(find(uuid(99), { limits: { walkMs: 8 }, nowMs: () => (now += 1) }));
  assert.equal(error.code, "search_incomplete");
});

test("a child thread as argument shows only that thread and names its main session", (t) => {
  const { rollout, find } = fixture(t);
  rollout(1);
  const child = rollout(2, { session: uuid(1), parent: uuid(1) });
  rollout(3, { session: uuid(1), parent: uuid(2) });
  rollout(4, { archived: true, parent: uuid(2) });
  rollout(5, { text: "no newline" });
  const found = session(find(uuid(2)));
  assert.deepEqual(pathsOf(found), [child]);
  assert.deepEqual([found.id, found.root], [shortIdOf("codex", uuid(2)), shortIdOf("codex", uuid(1))]);
  assert.deepEqual(found.reasons, []);
});

test("the main session of a child is the top of its parents, also when a log is gone", (t) => {
  const { rollout, find } = fixture(t);
  rollout(1);
  rollout(2, { parent: uuid(1) });
  rollout(3, { parent: uuid(2) });
  rollout(5, { parent: uuid(4) });
  assert.equal(session(find(uuid(3))).root, shortIdOf("codex", uuid(1)));
  assert.equal(session(find(uuid(5))).root, shortIdOf("codex", uuid(4)));
});
