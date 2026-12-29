import "./isolate.ts";

import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdirSync, renameSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { test, type TestContext } from "node:test";
import * as collect from "../src/collect.ts";
import { CHUNK_BYTES, CURSOR_ROUTE_ID_PREFIX, LINE_CAP_BYTES, TOKEN_MAX, err, ok } from "../src/core.ts";
import { defaultDeps } from "../src/fsafe.ts";
import { readRows } from "../src/lines.ts";
import * as sessions from "../src/sessions.ts";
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
    roots: { claude: box.path("claude"), codex: box.path("codex"), kimi: box.path("kimi") },
    file(parts: readonly string[], mtime = NOW, text = '{"usage":1}\n') {
      const path = box.path(...parts);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text, { mode: 0o600 });
      utimesSync(path, mtime / 1000, mtime / 1000);
      return path;
    },
  };
}

function findClaude(root: string, deps = DEPS) {
  const found = collect.findClaudeSessionFiles(root, HORIZON, DEADLINE, deps);
  assert.ok(found.ok);
  return found.value;
}

function findCodex(root: string) {
  const found = collect.findCodexSessionFiles(root, HORIZON, DEADLINE, DEPS);
  assert.ok(found.ok);
  return found.value;
}

function findKimi(root: string, deps = DEPS) {
  const found = collect.findKimiSessionFiles(root, HORIZON, DEADLINE, deps);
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

test("Kimi rejects a wire after the walk deadline passes", (t) => {
  const { path, file } = sandbox(t);
  file(kimiWire(1), NOW, jsonl(kimiUsage()));
  let checks = 0;
  // Let the walk enter the main folder before the last deadline check.
  const nowMs = () => ++checks <= 6 ? NOW : DEADLINE + 1;
  assert.deepEqual(findKimi(path("kimi"), { ...DEPS, nowMs }), {
    state: "scanned", incomplete: true, candidates: [],
  });
});

function claudeContext(usage: unknown, fields = {}, message = {}) {
  return { type: "assistant", ...fields, message: { model: "claude-example", usage, ...message } };
}

function parseContext(row: ReturnType<typeof claudeContext>) {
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

const CLAUDE_USAGE = claudeContext({ input_tokens: 10, cache_creation_input_tokens: 20, cache_read_input_tokens: 30 });
const KIMI_MODEL = "kimi-code/kimi-for-coding";

function jsonl(...rows: readonly object[]): string {
  return rows.map((row) => JSON.stringify(row) + "\n").join("");
}

function codexRollout(name: string): string[] {
  return ["codex", "2026", "11", "18", `rollout-${name}.jsonl`];
}

function codexCount(total: number, window: number, at = NOW) {
  return { type: "event_msg", timestamp: new Date(at).toISOString(), payload: { type: "token_count", info: {
    last_token_usage: { total_tokens: total }, total_token_usage: { total_tokens: 9_000 }, model_context_window: window,
  } } };
}

function kimiUsage(fields = {}, counts = {}) {
  return { type: "usage.record", time: NOW, usageScope: "turn", agentId: "main", model: KIMI_MODEL, ...fields,
    usage: { inputOther: 5, inputCacheRead: 10, inputCacheCreation: 15, output: 25, ...counts } };
}

function sessionData(roots: sessions.SessionRoots, options?: sessions.SessionReadOptions, deps = DEPS) {
  const result = sessions.readSessions(roots, deps, options);
  assert.ok(result.ok);
  return result.value;
}

function windows(claude: readonly (readonly [string, number])[] = [], kimi: readonly (readonly [string, number])[] = []) {
  const withCitation = (entries: typeof claude) => new Map(entries.map(([model, window]) => [model, { window, citation: "test only" }]));
  return { claude: withCitation(claude), kimi: withCitation(kimi) };
}

test("TP-5, TP-6, TP-44 and TP-49: Claude keeps the last valid main usage row", (t) => {
  const { file, roots } = sandbox(t);
  file(["claude", "project", "one.jsonl"], NOW - 5 * 60_000, jsonl(
    { ...claudeContext({ input_tokens: 99, output_tokens: 21 }, { requestId: "old" }, { id: "old-message" }),
      timestamp: new Date(NOW).toISOString() },
    CLAUDE_USAGE, { ...CLAUDE_USAGE, isSidechain: true, message: { usage: { input_tokens: 111 } } },
    claudeContext({ input_tokens: TOKEN_MAX, cache_read_input_tokens: 1 }), { type: "compact_boundary" },
  ));
  const data = sessionData(roots);
  assert.deepEqual(data.sessions, [{ provider: "claude", id: null, live_basis: "mtime", last_write_at: NOW - 300_000,
    tokens: 60, window: null, window_source: null, percent: null, over: null, reason: "window_unknown" }]);
  assert.ok(sessions.SESSION_REASONS.every((reason) => String(reason) !== "compacted"));
});

test("TP-7: Claude uses only an exact listed model window", (t) => {
  const { file, roots } = sandbox(t);
  const models = ["claude-example", "claude-example[1m]", "proxy/claude-example", "claude-unlisted"];
  models.forEach((model, i) => file(["claude", "project", `${i}.jsonl`], NOW - i * 1000,
    jsonl(claudeContext({ input_tokens: 60 }, {}, { model }))));
  const data = sessionData(roots, { contextWindows: windows([["claude-example", 100]]) });
  assert.deepEqual(data.sessions.map(({ window, window_source, percent, reason }) => [window, window_source, percent, reason]), [
    [100, "table", 60, null], [null, null, null, "window_unknown"], [null, null, null, "window_unknown"],
    [null, null, null, "window_unknown"],
  ]);
});

test("TP-9 to TP-11: each Codex rollout uses the last request total and its log window", (t) => {
  const { file, roots } = sandbox(t);
  const ids = ["00000000-0000-0000-0000-000000000001", "00000000-0000-0000-0000-000000000002", "00000000-0000-0000-0000-000000000003"];
  ids.forEach((id, i) => file(codexRollout(`2026-11-18T12-00-00-${id}`), NOW - i * 1000,
    jsonl(codexCount(10, 100), codexCount(25, 100, NOW - i * 1000))));
  const data = sessionData(roots);
  assert.deepEqual(data.sessions.map(({ tokens, window, window_source, percent }) => [tokens, window, window_source, percent]),
    [[25, 100, "log", 25], [25, 100, "log", 25], [25, 100, "log", 25]]);
  assert.equal(new Set(data.sessions.map(({ id }) => id)).size, 3);
});

test("TP-12 and TP-43: Kimi reads main turns and uses an exact model window only", (t) => {
  const { file, roots } = sandbox(t);
  const otherCounts = { inputOther: 40 };
  file(kimiWire(1), NOW, jsonl(kimiUsage(), kimiUsage({ agentId: "worker" }, otherCounts),
    kimiUsage({ usageScope: "session" }, otherCounts), kimiUsage({ time: String(NOW) }, otherCounts),
    kimiUsage({}, { ...otherCounts, output: -1 }), kimiUsage({}, { inputOther: TOKEN_MAX })));
  file(kimiWire(2), NOW - 1000, jsonl(kimiUsage({ model: KIMI_MODEL.toUpperCase() })));
  const result = (options?: sessions.SessionReadOptions) => sessionData(roots, options).sessions
    .map(({ tokens, window, window_source, percent, reason }) => [tokens, window, window_source, percent, reason]);
  assert.deepEqual(result({ contextWindows: windows([], [[KIMI_MODEL, 200]]) }),
    [[30, 200, "table", 15, null], [30, null, null, null, "window_unknown"]]);
  assert.deepEqual(result(), Array.from({ length: 2 }, () => [30, null, null, null, "window_unknown"]));
});

test("TP-14 and TP-35: providers without a local figure have no session or reader call", (t) => {
  const { roots } = sandbox(t);
  const data = sessionData(roots, { readRows: () => assert.fail("unexpected content read") },
    { ...DEPS, isAlive: () => assert.fail("unexpected process check") });
  assert.deepEqual(data.providers, [
    { id: "claude", state: "absent" }, { id: "codex", state: "absent" }, { id: "cursor", state: "no_local_figure" },
    { id: "gemini", state: "no_local_figure" }, { id: "kimi", state: "absent" },
  ]);
  assert.deepEqual(data.sessions, []);
});

test("TP-16 and TP-17: recent mtime controls visibility and future writes have age zero", (t) => {
  const { file, roots } = sandbox(t);
  for (const [index, at] of [HORIZON - 1_000, HORIZON + 1_000, NOW + 60_000].entries()) {
    file(["claude", "project", `${index}.jsonl`], at, jsonl(CLAUDE_USAGE));
  }
  const data = sessionData(roots);
  assert.equal(data.live_window_ms, 30 * 60_000);
  assert.equal(data.at, NOW);
  assert.deepEqual(data.sessions.map(({ last_write_at, live_basis }) => [last_write_at, live_basis]), [[NOW, "mtime"], [HORIZON + 1_000, "mtime"]]);
});

test("TP-39: invalid windows are unknown and invalid totals do not replace usage", (t) => {
  const { file, roots } = sandbox(t);
  const invalid = [0, -1, 1.5, TOKEN_MAX + 1];
  invalid.forEach((window, i) => file(codexRollout(String(i)), NOW - i * 1000,
    jsonl(codexCount(25, window), codexCount(TOKEN_MAX + 1, 100))));
  file(["claude", "project", "one.jsonl"], NOW, jsonl(CLAUDE_USAGE));
  for (const window of invalid) {
    const data = sessionData(roots, { contextWindows: windows([["claude-example", window]]) });
    assert.deepEqual(data.sessions.map(({ tokens, window, percent, reason }) => [tokens, window, percent, reason]),
      [[60, null, null, "window_unknown"], ...invalid.map(() => [25, null, null, "window_unknown"])]);
  }
});

test("TP-27: UUIDs become provider-specific digests and null IDs stay distinct as rows", (t) => {
  const { file, roots } = sandbox(t);
  const id = "00000000-0000-0000-0000-000000000001";
  for (const name of [id, "hidden-name-1", "hidden-name-2"]) {
    file(["claude", "hidden-project", `${name}.jsonl`], NOW, jsonl({ ...CLAUDE_USAGE, cwd: "hidden-cwd" }));
  }
  file(codexRollout(`private-${id}`), NOW, jsonl(codexCount(5, 10)));
  file(kimiWire(1), NOW, jsonl(kimiUsage()));
  const data = sessionData(roots);
  assert.deepEqual(data.sessions.map((row) => row.provider), ["claude", "claude", "claude", "codex", "kimi"]);
  assert.deepEqual(data.sessions.map((row) => row.id), ["6116e4d5f039", null, null, "023722fb6c87", "08892be4eb09"]);
  assert.doesNotMatch(JSON.stringify(data), /hidden|private|claude-example|kimi-for-coding|wd_work|00000000-0000-0000/);
});

test("sessions: a reverted Codex file gets the ID of its thread, and all other IDs stay", (t) => {
  const { file, roots } = sandbox(t);
  const thread = "00000000-0000-0000-0000-000000000001";
  const rollout = "00000000-0000-0000-0000-000000000002";
  file(codexRollout(`2026-11-18T10-00-00-${thread}_${rollout}`), NOW, jsonl(codexCount(5, 10)));
  file(codexRollout(`2026-11-18T09-00-00-${thread}`), NOW - 1_000, jsonl(codexCount(5, 10)));
  assert.deepEqual(sessionData(roots).sessions.map((row) => row.id), ["023722fb6c87", "023722fb6c87"]);
});

test("session IDs: the UUID of a file name and its short ID", () => {
  const first = "00000000-0000-0000-0000-000000000001";
  const last = "00000000-0000-0000-0000-00000000000A";
  for (const [provider, stem, uuid] of [
    ["claude", first, first],
    ["claude", last, last],
    ["claude", `x-${first}`, null],
    ["codex", `rollout-2026-11-18T10-00-00-${first}`, first],
    ["codex", `rollout-2026-11-18T10-00-00-${first}_${last}`, first],
    ["codex", `rollout-${first}-${last}`, last],
    ["codex", `rollout-${first}_tail`, null],
    ["codex", first, null],
    ["kimi", `session_${first}`, first],
    ["kimi", first, null],
  ] as const) {
    assert.equal(sessions.uuidOfName(provider, stem), uuid, `${provider} ${stem}`);
  }
  assert.deepEqual((["claude", "codex", "kimi"] as const).map((provider) => sessions.shortIdOf(provider, first)),
    ["6116e4d5f039", "023722fb6c87", "08892be4eb09"]);
});

test("TP-40: Claude and Kimi subagent files give no session row", (t) => {
  const { file, roots } = sandbox(t);
  file(["claude", "project", "session", "subagents", "worker.jsonl"], NOW, jsonl(CLAUDE_USAGE));
  file(kimiWire(1, "worker"), NOW, jsonl(kimiUsage()));
  assert.deepEqual(sessionData(roots, { readRows: () => assert.fail("unexpected content read") }).sessions, []);
});

const TAIL_BYTES = 256 * 1024;
const GROWTH_BYTES = 2 * 1024 * 1024;
const READ_BYTES = 16 * 1024 * 1024;

function sizedFile(box: ReturnType<typeof sandbox>, parts: readonly string[], bytes: number, at = NOW) {
  const path = box.file(parts, at);
  truncateSync(path, bytes);
  utimesSync(path, at / 1000, at / 1000);
  return path;
}

function emptyScan() {
  return ok({ offset: 0, size: 0, dev: 0, ino: 0, lines: 0, delivered: 0, filtered: 0, skippedLong: 0,
    stopped: false, rows: 0, badJson: 0, notObject: 0 });
}

test("TP-13: only the private, one-link Kimi wire reaches the reader", (t) => {
  const box = sandbox(t);
  const valid = box.file(kimiWire(1), NOW, jsonl(kimiUsage()));
  chmodSync(box.file(kimiWire(2)), 0o640);
  linkSync(box.file(kimiWire(3)), box.path("extra-link"));
  sizedFile(box, kimiWire(4), collect.KIMI_WIRE_CAP_BYTES + 1);
  const data = sessionData(box.roots, { readRows: (path, options, onRow, deps) => {
    assert.equal(path, valid);
    assert.equal(options.strict, true);
    assert.equal(options.strictFileCapBytes, collect.KIMI_WIRE_CAP_BYTES);
    return readRows(path, options, onRow, deps);
  } });
  assert.deepEqual(data.providers.find(({ id }) => id === "kimi"), { id: "kimi", state: "incomplete" });
  assert.deepEqual(data.sessions.map(({ tokens }) => tokens), [30]);
});

test("Kimi checks file privacy again when it opens a wire", (t) => {
  const { roots, file } = sandbox(t);
  const wire = file(kimiWire(1), NOW, jsonl(kimiUsage()));
  const data = sessionData(roots, { readRows: (path, options, _onRow, deps) => {
    assert.equal(path, wire);
    chmodSync(wire, 0o640);
    return readRows(path, options, () => assert.fail("unexpected row"), deps);
  } });
  assert.deepEqual(data.sessions.map(({ tokens, reason }) => [tokens, reason]), [[null, "unreadable"]]);
});

test("TP-18: a relative root is unsafe and does not stop another provider", (t) => {
  const { roots, file } = sandbox(t);
  file(codexRollout("one"), NOW, jsonl(codexCount(25, 100)));
  const data = sessionData({ ...roots, claude: "relative" });
  assert.deepEqual(data.providers.slice(0, 2), [{ id: "claude", state: "unsafe" }, { id: "codex", state: "scanned" }]);
  assert.deepEqual(data.sessions.map(({ provider, tokens }) => [provider, tokens]), [["codex", 25]]);
});

test("TP-19: the Codex walk cut reaches the provider result", (t) => {
  const { roots, file } = sandbox(t);
  for (let i = 0; i < 200; i += 1) file(codexRollout(String(i)), HORIZON - 1_000);
  const state = () => sessionData(roots).providers.find(({ id }) => id === "codex")?.state;
  assert.equal(state(), "scanned");
  file(codexRollout("extra"), HORIZON - 1_000);
  assert.equal(state(), "incomplete");
});

test("TP-22: the command deadline stops a Claude walk and skips later walks", (t) => {
  const { roots, file } = sandbox(t);
  for (let i = 0; i < 8; i += 1) file(["claude", "project", `${i}.jsonl`], NOW, jsonl(CLAUDE_USAGE));
  file(codexRollout("one"));
  file(kimiWire(1));
  let checks = 0;
  const data = sessionData(roots, { readRows: () => assert.fail("unexpected content read") },
    { ...DEPS, nowMs: () => ++checks <= 7 ? NOW : NOW + 3_000 });
  assert.deepEqual(data.providers.filter(({ state }) => state === "incomplete").map(({ id }) => id), ["claude", "codex", "kimi"]);
  assert.ok(data.sessions.length > 0 && data.sessions.length < 8);
  assert.ok(data.sessions.every(({ provider, reason, tokens }) => provider === "claude" && reason === "read_budget" && tokens === null));
});

test("a one-second walk deadline does not stop the next provider", (t) => {
  const { roots, file } = sandbox(t);
  for (let i = 0; i < 12; i += 1) file(["claude", "project", `${i}.jsonl`], NOW, jsonl(CLAUDE_USAGE));
  file(codexRollout("recent"), NOW, jsonl(codexCount(25, 100)));
  let checks = 0;
  const data = sessionData(roots, {}, { ...DEPS, nowMs: () => ++checks <= 6 ? NOW : NOW + 1_000 });
  assert.deepEqual(data.providers.slice(0, 2), [{ id: "claude", state: "incomplete" }, { id: "codex", state: "scanned" }]);
  assert.equal(data.sessions.find(({ provider }) => provider === "codex")?.tokens, 25);
});

test("TP-23: select the global newest 64 before reads, then display in registry order", (t) => {
  const { roots, file } = sandbox(t);
  const expected: string[] = [];
  for (let i = 0; i < 70; i += 1) {
    const parts = i % 2 === 0 ? codexRollout(String(i)) : ["claude", "project", `${i}.jsonl`];
    expected.push(file(parts, NOW - i * 1000, jsonl(CLAUDE_USAGE)));
  }
  const opened: string[] = [];
  const data = sessionData(roots, { readRows: (path) => { opened.push(path); return emptyScan(); } });
  assert.deepEqual(opened, expected.slice(0, 64));
  assert.deepEqual(data.providers.slice(0, 2), [{ id: "claude", state: "incomplete" }, { id: "codex", state: "incomplete" }]);
  assert.deepEqual(data.sessions.map(({ provider, last_write_at }) => [provider, last_write_at]),
    [...Array.from({ length: 32 }, (_, i) => ["claude", NOW - (2 * i + 1) * 1000]),
      ...Array.from({ length: 32 }, (_, i) => ["codex", NOW - 2 * i * 1000])]);
});

test("TP-24: a tail miss grows once and reports an empty or long-row miss", (t) => {
  const { roots, file } = sandbox(t);
  file(["claude", "project", "first.jsonl"], NOW, jsonl(CLAUDE_USAGE) + "x\n".repeat(TAIL_BYTES / 2));
  file(["claude", "project", "second.jsonl"], NOW - 1000, "x\n".repeat(TAIL_BYTES));
  file(["claude", "project", "third.jsonl"], NOW - 2000, "x".repeat(GROWTH_BYTES / 2 + 1) + "\n");
  const caps: (number | undefined)[] = [];
  const data = sessionData(roots, { readRows: (path, options, onRow, deps) => {
    caps.push(options.maxBytes);
    return readRows(path, options, onRow, deps);
  } });
  assert.deepEqual(caps, [TAIL_BYTES, TAIL_BYTES + jsonl(CLAUDE_USAGE).length, TAIL_BYTES, TAIL_BYTES * 2, TAIL_BYTES, GROWTH_BYTES / 2 + 2]);
  assert.deepEqual(data.sessions.map(({ tokens, reason }) => [tokens, reason]),
    [[60, "window_unknown"], [null, "no_recent_usage"], [null, "long_row_skipped"]]);
});

test("TP-24: Codex keeps the figure and reports a long row after growth", (t) => {
  const { roots, file } = sandbox(t);
  file(codexRollout("long-row"), NOW, jsonl(codexCount(25, 100)) + "x".repeat(LINE_CAP_BYTES + 1) + "\n");
  const data = sessionData(roots);
  assert.deepEqual(data.sessions.map(({ tokens, percent, reason }) => [tokens, percent, reason]), [[25, 25, "long_row_skipped"]]);
});

test("TP-25: a deadline between chunks discards partial usage and skips unread files", (t) => {
  const { roots, file } = sandbox(t);
  const first = file(["claude", "project", "first.jsonl"], NOW, jsonl(CLAUDE_USAGE) + "x".repeat(CHUNK_BYTES) + "\n");
  file(["claude", "project", "second.jsonl"], NOW - 1000, jsonl(CLAUDE_USAGE));
  let now = NOW;
  const data = sessionData(roots, { readRows: (path, options, onRow, deps) => {
    assert.equal(path, first);
    return readRows(path, options, (row, raw, end) => { onRow(row, raw, end); now = NOW + 3_000; }, deps);
  } }, { ...DEPS, nowMs: () => now });
  assert.deepEqual(data.sessions.map(({ tokens, reason }) => [tokens, reason]), [[null, "read_budget"], [null, "read_budget"]]);
});

test("TP-38: a file swap or bad owner yields unreadable without usage", (t) => {
  const { path, file, roots } = sandbox(t);
  const swapped = file(["claude", "project", "swap.jsonl"], NOW, jsonl(CLAUDE_USAGE));
  const foreign = file(["claude", "project", "foreign.jsonl"], NOW - 1000, jsonl(CLAUDE_USAGE));
  symlinkSync(foreign, path("claude", "project", "link.jsonl"));
  symlinkSync(dirname(foreign), path("claude", "linked-project"));
  const data = sessionData(roots, { readRows: (name, options, onRow, deps = DEPS) => {
    if (name === swapped) {
      renameSync(swapped, path("original.jsonl"));
      file(["claude", "project", "swap.jsonl"], NOW, jsonl(CLAUDE_USAGE));
    } else {
      assert.equal(name, foreign);
    }
    return readRows(name, options, onRow, { ...deps, uid: name === foreign ? deps.uid + 1 : deps.uid });
  } });
  assert.deepEqual(data.sessions.map(({ tokens, reason }) => [tokens, reason]), [[null, "unreadable"], [null, "unreadable"]]);
});

test("TP-45: a deadline after a missed first tail starts no retry", (t) => {
  const box = sandbox(t);
  sizedFile(box, ["claude", "project", "one.jsonl"], TAIL_BYTES + 1);
  let now = NOW;
  let attempts = 0;
  const data = sessionData(box.roots, { readRows: () => {
    attempts += 1;
    now = NOW + 3_000;
    return emptyScan();
  } }, { ...DEPS, nowMs: () => now });
  assert.equal(attempts, 1);
  assert.deepEqual(data.sessions.map(({ reason }) => reason), ["read_budget"]);
});

for (const short of [0, 1]) {
  test(`TP-46: a growth attempt ${short === 0 ? "fits the remaining budget" : "fails one byte below its cap"}`, (t) => {
    const box = sandbox(t);
    for (let i = 0; i < 6; i += 1) sizedFile(box, ["claude", "project", `${i}.jsonl`], GROWTH_BYTES + 123, NOW - i * 1000);
    const failed = sizedFile(box, ["claude", "project", "unreadable.jsonl"], TAIL_BYTES, NOW - 6000);
    sizedFile(box, ["claude", "project", "short.jsonl"], short, NOW - 7000);
    const target = sizedFile(box, ["claude", "project", "target.jsonl"], GROWTH_BYTES + 123, NOW - 8000);
    const targetCaps: number[] = [];
    let bytes = 0;
    const data = sessionData(box.roots, { readRows: (path, options) => {
      assert.ok(options.maxBytes !== undefined);
      bytes += options.maxBytes;
      if (path === failed) return err({ code: "unsafe_file", sys: null });
      if (path === target) {
        targetCaps.push(options.maxBytes);
        assert.equal(options.offset + options.maxBytes, GROWTH_BYTES + 123);
        assert.equal(options.discardFirstLine, true);
      }
      return emptyScan();
    } });
    assert.deepEqual(targetCaps, short === 0 ? [TAIL_BYTES, GROWTH_BYTES] : [TAIL_BYTES]);
    assert.equal(bytes, short === 0 ? READ_BYTES : READ_BYTES - GROWTH_BYTES + 1);
    assert.equal(data.sessions.at(-1)?.reason, short === 0 ? "no_recent_usage" : "read_budget");
  });
}

test("TP-8: JSON percent is numeric and the table keeps one decimal without a cap", (t) => {
  const { roots, file } = sandbox(t);
  file(codexRollout("exact"), NOW, jsonl(codexCount(10_000, 10_000)));
  file(codexRollout("rounded"), NOW - 1000, jsonl(codexCount(10_001, 10_000)));
  file(codexRollout("large"), NOW - 2000, jsonl(codexCount(TOKEN_MAX, 1)));
  const data = sessionData(roots);
  assert.deepEqual(data.sessions.map(({ percent, over }) => [percent, over]), [[100, false], [100, true], [1e10, true]]);
  const [, exact, rounded, large] = sessions.renderSessions(data, NOW).split("\n");
  assert.match(exact ?? "", /100\.0%\s+-\s*$/);
  assert.match(rounded ?? "", /100\.0%\s+over\s*$/);
  assert.match(large ?? "", /10000000000\.0%\s+over\s*$/);
});

test("TP-29: decoded terminal controls in log fields do not reach the table", (t) => {
  const { roots, file } = sandbox(t);
  const text = "\0\u001b[31m\u001b]52;c;not-output\u0007\r";
  file(["claude", "project", "one.jsonl"], NOW + 60_000, jsonl(
    claudeContext({ input_tokens: 10, cache_read_input_tokens: 50 }, { cwd: text }, { model: text }),
  ));
  const table = sessions.renderSessions(sessionData(roots), NOW);
  assert.match(table, /^[\x20-\x7E\n]*$/);
  assert.match(table, /Claude\s+-\s+<1m\s+60\s+-\s+-\s+-\s+window_unknown/);
  assert.doesNotMatch(table, /not-output/);
});

const EXTREME_ROW: sessions.SessionRow = {
  provider: "codex", id: "0123456789ab", live_basis: "mtime", last_write_at: NOW,
  tokens: TOKEN_MAX, window: 1, window_source: "log", percent: 1e10, over: true, reason: "long_row_skipped",
};
const EXTREME_DATA: sessions.SessionsData = {
  at: NOW, live_window_ms: 30 * 60_000,
  providers: [{ id: "codex", state: "incomplete" }, { id: "cursor", state: "no_local_figure" }, { id: "gemini", state: "no_local_figure" }],
  sessions: [],
};

test("TP-30: 64 rows and the footer fit the table limits", () => {
  const data = { ...EXTREME_DATA, sessions: Array.from({ length: 64 }, () => EXTREME_ROW) };
  const table = sessions.renderSessions(data, NOW);
  assert.equal(table.split("\n").filter((line) => line.startsWith("Codex ")).length, 64);
  assert.ok(table.split("\n").length <= 68);
  assert.ok(table.split("\n").every((line) => line.length <= 80));
  assert.ok(Buffer.byteLength(table) <= 16 * 1024);
  assert.match(table, /no_local_figure: Cursor, Gemini/);
  assert.match(table, /incomplete: Codex/);
  assert.match(sessions.renderSessions(EXTREME_DATA, NOW), /No recent sessions\./);
});

test("TP-31: unsafe characters and over-cap input give the fixed fallback", () => {
  const fallback = "tokenmeter: sessions unavailable";
  for (const field of ["id", "reason", "window_source", "live_basis"]) {
    for (const value of ["\0", "\u001b", "\r", "line\nfeed", "é", "raw-id"]) {
      const row = { ...EXTREME_ROW, [field]: value };
      assert.equal(sessions.renderSessions({ ...EXTREME_DATA, sessions: [row] }, NOW), fallback);
    }
  }
  assert.equal(sessions.renderSessions({ ...EXTREME_DATA, sessions: Array.from({ length: 65 }, () => EXTREME_ROW) }, NOW), fallback);
});
