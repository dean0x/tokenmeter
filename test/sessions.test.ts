import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdirSync, renameSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test, type TestContext } from "node:test";
import * as collect from "../src/collect.ts";
import { CURSOR_ROUTE_ID_PREFIX, TOKEN_MAX } from "../src/core.ts";
import { defaultDeps } from "../src/fsafe.ts";
import { readRows } from "../src/lines.ts";
import * as sources from "../src/sources.ts";
import { installSuiteGuard, makeSandbox } from "./helpers.ts";

installSuiteGuard();

const NOW = Date.UTC(2026, 10, 18, 12);
const HORIZON = NOW - 30 * 60_000;
const DEADLINE = NOW + 1_000;
const DEPS = { ...defaultDeps(), nowMs: () => NOW };

function sandbox(t: TestContext) {
  const box = makeSandbox(t);
  return {
    path: box.path,
    file(parts: readonly string[], mtime = NOW) {
      const path = box.path(...parts);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, '{"usage":1}\n', { mode: 0o600 });
      utimesSync(path, mtime / 1000, mtime / 1000);
      return path;
    },
  };
}

function findClaude(root: string, deps = DEPS) {
  assert.equal(typeof collect.findClaudeSessionFiles, "function");
  const found = collect.findClaudeSessionFiles(root, HORIZON, DEADLINE, deps);
  assert.ok(found.ok);
  return found.value;
}

function findCodex(root: string) {
  assert.equal(typeof collect.findCodexSessionFiles, "function");
  const found = collect.findCodexSessionFiles(root, HORIZON, DEADLINE, DEPS);
  assert.ok(found.ok);
  return found.value;
}

function findKimi(root: string) {
  assert.equal(typeof collect.findKimiSessionFiles, "function");
  const found = collect.findKimiSessionFiles(root, HORIZON, DEADLINE, DEPS);
  assert.ok(found.ok);
  return found.value;
}

function kimiWire(id: number, agent = "main"): string[] {
  return ["kimi", "wd_work_aabbccddeeff", `session_00000000-0000-0000-0000-${String(id).padStart(12, "0")}`,
    "agents", agent, "wire.jsonl"];
}

test("Claude finds recent top-level transcripts in newest-first order", (t) => {
  const { path, file } = sandbox(t);
  const edge = file(["claude", "a", "z-edge.jsonl"], HORIZON);
  const future = file(["claude", "a", "a-future.jsonl"], NOW + 1_000);
  file(["claude", "b", "stale.jsonl"], HORIZON - 1_000);
  file(["claude", "a", "session", "subagents", "agent.jsonl"]);
  const found = findClaude(path("claude"));
  assert.equal(found.state, "scanned");
  assert.deepEqual(found.candidates.map((candidate) => candidate.path), [future, edge]);
});

test("TP-38 and TP-48: Claude follows a root link chain but skips linked projects and transcripts", (t) => {
  const { path, file } = sandbox(t);
  const real = file(["claude", "a", "real.jsonl"]);
  const outside = file(["other", "hidden.jsonl"]);
  symlinkSync(path("claude"), path("root-hop"));
  symlinkSync(path("root-hop"), path("root-link"));
  symlinkSync(dirname(outside), path("claude", "linked-project"));
  symlinkSync(outside, path("claude", "a", "linked.jsonl"));
  const found = findClaude(path("root-link"));
  assert.equal(found.state, "scanned");
  assert.deepEqual(found.candidates.map((candidate) => candidate.path), [real]);
});

test("Claude refuses relative and non-directory roots and reports a missing root", (t) => {
  const { path, file } = sandbox(t);
  assert.equal(findClaude("relative").state, "unsafe");
  assert.equal(findClaude(file(["not-a-directory"])).state, "unsafe");
  assert.equal(findClaude(path("missing")).state, "missing");
});

test("all session finders reject an unsafe deadline", (t) => {
  const root = makeSandbox(t).root;
  for (const find of [collect.findClaudeSessionFiles, collect.findKimiSessionFiles, collect.findCodexSessionFiles]) {
    assert.equal(typeof find, "function");
    for (const deadline of [NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      assert.deepEqual(find(root, HORIZON, deadline, DEPS), { ok: false, error: { code: "bad_input", sys: null } });
    }
  }
});

test("Claude returns an incomplete walk with no candidates when the deadline has passed", (t) => {
  const { path, file } = sandbox(t);
  file(["claude", "a", "real.jsonl"]);
  assert.deepEqual(findClaude(path("claude"), { ...DEPS, nowMs: () => DEADLINE }), {
    state: "scanned", incomplete: true, candidates: [],
  });
});

test("Claude stops within a project when the clock reaches the deadline", (t) => {
  const { path, file } = sandbox(t);
  for (let n = 0; n < 4; n += 1) file(["claude", "a", `${n}.jsonl`]);
  let checks = 0;
  const found = findClaude(path("claude"), { ...DEPS, nowMs: () => ++checks <= 4 ? NOW : DEADLINE });
  assert.equal(found.incomplete, true);
  assert.equal(found.candidates.length, 1);
});

test("Claude stops at the 256-file cap and reports an incomplete walk", (t) => {
  const { path, file } = sandbox(t);
  for (let n = 0; n < 257; n += 1) file(["claude", "a", `${n}.jsonl`]);
  const found = findClaude(path("claude"));
  assert.equal(found.incomplete, true);
  assert.equal(found.candidates.length, 256);
});

test("TP-38: a transcript swap or owner mismatch delivers no row", (t) => {
  const { path, file } = sandbox(t);
  const original = file(["claude", "a", "real.jsonl"]);
  const [candidate] = findClaude(path("claude")).candidates;
  assert.ok(candidate);
  const check = (deps = DEPS) => {
    const rows: unknown[] = [];
    const result = readRows(original, { offset: 0, identity: candidate }, (row) => rows.push(row), deps);
    assert.deepEqual(result, { ok: false, error: { code: "unsafe_file", sys: null } });
    assert.deepEqual(rows, []);
  };
  check({ ...DEPS, uid: DEPS.uid + 1 });
  renameSync(original, path("original.jsonl"));
  file(["claude", "a", "real.jsonl"]);
  check();
});

test("Claude and Codex accept current-user hard links", (t) => {
  const { path, file } = sandbox(t);
  const claude = file(["claude", "a", "real.jsonl"]);
  const codex = file(["codex", "2026", "11", "18", "rollout-real.jsonl"]);
  linkSync(claude, path("claude-link.jsonl"));
  linkSync(codex, path("codex-link.jsonl"));
  const candidates = [...findClaude(path("claude")).candidates, ...findCodex(path("codex")).candidates];
  assert.deepEqual(candidates.map((candidate) => candidate.path), [claude, codex]);
  for (const candidate of candidates) {
    const result = readRows(candidate.path, { offset: 0, identity: candidate }, () => {}, DEPS);
    assert.ok(result.ok);
    assert.equal(result.value.rows, 1);
  }
});

test("TP-19: Codex reports incomplete only when a day holds more than 200 eligible names", (t) => {
  const { path, file } = sandbox(t);
  const rollout = (n: number) => file(["codex", "2026", "11", "18", `rollout-${n}.jsonl`]);
  for (let n = 0; n < 200; n += 1) rollout(n);
  file(["codex", "2026", "11", "18", "ignore.jsonl"]);
  const full = findCodex(path("codex"));
  assert.equal(full.state, "scanned");
  assert.equal(full.incomplete, false);
  assert.equal(full.candidates.length, 200);
  rollout(200);
  const cut = findCodex(path("codex"));
  assert.equal(cut.incomplete, true);
  assert.equal(cut.candidates.length, 200);
});

test("TP-19: Codex reports incomplete only when the day limit hides older folders", (t) => {
  const { path, file } = sandbox(t);
  for (let day = 5; day <= 18; day += 1) mkdirSync(path("codex", "2026", "11", String(day).padStart(2, "0")), { recursive: true });
  const full = findCodex(path("codex"));
  assert.equal(full.state, "scanned");
  assert.equal(full.incomplete, false);
  file(["codex", "2026", "10", "31", "rollout-older.jsonl"]);
  const cut = findCodex(path("codex"));
  assert.equal(cut.incomplete, true);
  assert.deepEqual(cut.candidates, []);
});

test("Codex lists older-day rollouts by mtime, without suppressing a copied row", (t) => {
  const { path, file } = sandbox(t);
  const parent = file(["codex", "2026", "11", "17", "rollout-parent.jsonl"], NOW - 1_000);
  const child = file(["codex", "2026", "11", "15", "rollout-child.jsonl"]);
  file(["codex", "2026", "11", "18", "rollout-stale.jsonl"], HORIZON - 1_000);
  assert.deepEqual(findCodex(path("codex")).candidates.map(({ path }) => path), [child, parent]);
});

test("TP-13: Kimi refuses group-readable, hard-linked and over-cap wires", (t) => {
  const { path, file } = sandbox(t);
  const main = file(kimiWire(1));
  chmodSync(file(kimiWire(2)), 0o640);
  linkSync(file(kimiWire(3)), path("hard-link.jsonl"));
  truncateSync(file(kimiWire(4)), 256 * 1024 * 1024 + 1);
  const found = findKimi(path("kimi"));
  assert.equal(found.incomplete, true);
  assert.deepEqual(found.candidates.map(({ path }) => path), [main]);
});

test("TP-48: Kimi refuses a linked root and a linked parent", (t) => {
  const { path, file } = sandbox(t);
  file(kimiWire(1));
  symlinkSync(path("kimi"), path("root-link"));
  symlinkSync(path(), path("parent-link"));
  assert.equal(findKimi(path("root-link")).state, "unsafe");
  assert.equal(findKimi(path("parent-link", "kimi")).state, "unsafe");
});

test("Kimi omits subagent and stale wires", (t) => {
  const { path, file } = sandbox(t);
  const main = file(kimiWire(1));
  file(kimiWire(2, "worker"));
  file(kimiWire(3), HORIZON - 1_000);
  const found = findKimi(path("kimi"));
  assert.equal(found.incomplete, false);
  assert.deepEqual(found.candidates.map(({ path }) => path), [main]);
});

function claudeContext(usage: unknown, fields = {}, message = {}) {
  return { type: "assistant", ...fields, message: { model: "claude-example", usage, ...message } };
}

function parseContext(row: ReturnType<typeof claudeContext>) {
  assert.equal(typeof sources.parseClaudeContext, "function");
  return sources.parseClaudeContext(row);
}

test("TP-44: Claude context needs only input and cache counts, not billing fields", () => {
  const context = parseContext(claudeContext({ input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30 }));
  assert.deepEqual(context, { ok: true, value: { model: "claude-example", tokens: 60 } });
});

test("TP-44: Claude rejects an invalid token count or sum", () => {
  for (const usage of [
    { input_tokens: -1 }, { input_tokens: 1, cache_creation_input_tokens: 0.5 },
    { input_tokens: 1, cache_read_input_tokens: "5" }, { input_tokens: TOKEN_MAX, cache_read_input_tokens: 1 },
  ]) assert.deepEqual(parseContext(claudeContext(usage)), { ok: false, error: "bad_token" });
});

test("Claude context excludes sidechains, API errors, synthetic turns and Cursor route IDs", () => {
  const usage = { input_tokens: 1 };
  const excluded = [
    claudeContext(usage, { isSidechain: true }), claudeContext(usage, { isApiErrorMessage: true }),
    claudeContext(usage, {}, { model: "<synthetic>" }), claudeContext(usage, {}, { id: `${CURSOR_ROUTE_ID_PREFIX}1` }),
  ];
  assert.deepEqual(excluded.map((row) => parseContext(row).ok), [false, false, false, false]);
});

test("Claude context treats absent cache counts as zero and does not map model aliases", () => {
  const usage = { input_tokens: 42 };
  assert.deepEqual(parseContext(claudeContext(usage, {}, { model: "Claude-Example-20261212" })), {
    ok: true, value: { model: "Claude-Example-20261212", tokens: 42 },
  });
});
