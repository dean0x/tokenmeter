import "./isolate.ts";

import assert from "node:assert/strict";
import fs, {
  chmodSync, existsSync, linkSync, lutimesSync, mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, utimesSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { type CollectInput, DEFAULT_BUDGET, GROK_USAGE_CAP_BYTES, collect } from "../src/collect.ts";
import { type Result, SLOT_MS, type TokenRecord } from "../src/core.ts";
import { type FsDeps, defaultDeps } from "../src/fsafe.ts";
import { zoneNamed } from "../src/periods.ts";
import { rollingOf } from "../src/rolling.ts";
import { type GrokTurn, type GrokUsage, parseGrokUsage, readGrokKind } from "../src/sources.ts";
import { DAY_MS, Store, bucketsFileName, horizonStartMs, loadBucketMonth, loadDayRows, parseBucketKey, slotOf } from "../src/store.ts";
import { installSuiteGuard, makeSandbox } from "./helpers.ts";
import { DEPS as OLD_DEPS, NOW as OLD_NOW, at, list, oldStore } from "./old-store.ts";

installSuiteGuard();

const NOW = Date.parse("2026-11-30T12:00:00Z");
const ENDED = "2026-11-20T10:00:00.000000000+00:00";

type Fields = Readonly<Record<string, unknown>>;

function must<T>(result: Result<T, unknown>): T {
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}

// The token fields of a made-up turn or model: input holds the cache parts, and output holds the reasoning.
function counts(input: number, output: number, cacheRead = 0, cacheWrite = 0): Fields {
  return {
    inputTokens: input, outputTokens: output, cachedReadTokens: cacheRead, cacheCreationTokens: cacheWrite,
    reasoningTokens: Math.floor(output / 2), totalTokens: input + output, modelCalls: 1,
  };
}

function tokens(input: number, output: number, cacheRead = 0, cacheWrite = 0): TokenRecord {
  return { input, output, cacheRead, cacheWrite5m: cacheWrite, cacheWrite1h: 0 };
}

const body = (turns: readonly unknown[], patch: Fields = {}): string =>
  JSON.stringify({ sessionId: "made-up", updatedAt: ENDED, session: counts(1, 1), turns, ...patch }, null, 2);

function parsed(text: string): GrokUsage {
  const result = parseGrokUsage(text, NOW);
  assert.ok(result.ok, JSON.stringify(result));
  return result.value;
}

test("a turn gives one use for each model, with the cache parts out of the input and the reasoning inside the output", () => {
  const turn = {
    turnNumber: 1, endedAt: ENDED, ...counts(130, 30, 60, 10),
    modelUsage: { "grok-a": counts(100, 20, 50, 10), "grok-b": counts(30, 10, 10) },
  };

  const usage = parsed(body([turn]));

  assert.deepEqual(usage, {
    turns: [{
      ref: "n:1", at: Date.parse(ENDED), split: true,
      uses: [
        { model: "grok-a", tokens: tokens(40, 20, 50, 10) },
        { model: "grok-b", tokens: tokens(20, 10, 10) },
      ],
    }],
    skipped: [], incomplete: [], at: Date.parse(ENDED),
  });
});

test("the session sum is not counted", () => {
  const usage = parsed(body([], { session: counts(5000, 5000) }));

  assert.deepEqual(usage.turns, []);
});

test("a turn with no modelUsage counts under its primary model, else under other", () => {
  const usage = parsed(body([
    { turnId: "turn-a", turnNumber: 4, endedAt: ENDED, ...counts(10, 2), primaryModelId: "grok-a" },
    { turnNumber: 5, endedAt: ENDED, ...counts(10, 2) },
  ]));

  assert.deepEqual(usage.turns.map(({ ref, split, uses }) => [ref, split, uses.map(({ model }) => model)]), [
    ["id:turn-a", false, ["grok-a"]],
    ["n:5", false, ["other"]],
  ]);
});

test("a model name with a path or an email address, and __proto__, count as other", () => {
  const modelUsage = JSON.parse('{"__proto__":{"inputTokens":1,"outputTokens":1},"a@b.example":{"inputTokens":2,"outputTokens":1},'
    + '"/data/x/model":{"inputTokens":3,"outputTokens":1},"constructor":{"inputTokens":4,"outputTokens":1}}') as Fields;

  const usage = parsed(body([{ turnNumber: 1, endedAt: ENDED, ...counts(10, 4), modelUsage }]));

  assert.deepEqual(usage.turns[0]?.uses, [
    { model: "other", tokens: tokens(6, 3) },
    { model: "constructor", tokens: tokens(4, 1) },
  ]);
});

test("a turn with a shape that is not known is refused with a code", () => {
  const good = { turnNumber: 1, endedAt: ENDED, ...counts(10, 2) };
  const cases: readonly (readonly [unknown, string])[] = [
    ["text", "bad_field"],
    [{ ...good, turnNumber: undefined }, "bad_field"],
    [{ ...good, turnNumber: -1 }, "bad_field"],
    [{ ...good, inputTokens: undefined, outputTokens: undefined }, "bad_field"],
    [{ ...good, cachedReadTokens: 8, cacheCreationTokens: 3 }, "bad_field"],
    [{ ...good, modelUsage: [] }, "bad_field"],
    [{ ...good, modelUsage: { "grok-a": 7 } }, "bad_field"],
    [{ ...good, inputTokens: -1 }, "bad_token"],
    [{ ...good, outputTokens: 1.5 }, "bad_token"],
    [{ ...good, outputTokens: 1e300 }, "bad_token"],
    [{ ...good, outputTokens: null }, "bad_token"],
    [{ ...good, modelUsage: { "grok-a": counts(10, -2) } }, "bad_token"],
    [{ ...good, endedAt: undefined }, "bad_time"],
    [{ ...good, endedAt: "yesterday" }, "bad_time"],
    [{ ...good, endedAt: "2027-01-01T00:00:00Z" }, "bad_time"],
  ];

  for (const [turn, code] of cases) {
    const usage = parsed(body([turn]));
    assert.deepEqual([usage.turns, usage.skipped.map((refused) => refused.code)], [[], [code]], JSON.stringify(turn));
  }
});

test("a number that is absent counts as 0", () => {
  const usage = parsed(body([{ turnNumber: 1, endedAt: ENDED, outputTokens: 7 }]));

  assert.deepEqual(usage.turns[0]?.uses, [{ model: "other", tokens: tokens(0, 7) }]);
});

test("an incomplete flag, or models that do not add up to their turn, mark the file as incomplete", () => {
  const turn = { turnNumber: 1, endedAt: ENDED, ...counts(100, 20) };
  const whole = { ...turn, modelUsage: { "grok-a": counts(100, 20) } };

  const at = Date.parse(ENDED);
  assert.deepEqual(parsed(body([whole])).incomplete, []);
  assert.deepEqual(parsed(body([{ ...whole, usageIsIncomplete: true }])).incomplete, [at]);
  assert.deepEqual(parsed(body([{ ...turn, modelUsage: { "grok-a": { ...counts(100, 20), usageIsIncomplete: true } } }])).incomplete, [at]);
  assert.deepEqual(parsed(body([whole], { session: { ...counts(1, 1), usageIsIncomplete: true } })).incomplete, [null]);
  assert.deepEqual(parsed(body([{ ...turn, modelUsage: { "grok-a": counts(90, 20) } }])).incomplete, [at]);
  const more = { turnNumber: 1, endedAt: ENDED, ...counts(100, 30) };
  assert.deepEqual(parsed(body([{ ...more, modelUsage: { "grok-a": counts(100, 10) } }])).incomplete, [at]);
});

test("a total above input and output, or reasoning above the output, marks a turn or a model as incomplete", () => {
  const figures = counts(100, 20, 50, 10);
  const turn = { turnNumber: 1, endedAt: ENDED, ...figures };
  const read = (ofTurn: Fields, ofModel: Fields): GrokUsage =>
    parsed(body([{ ...turn, ...ofTurn, modelUsage: { "grok-a": { ...figures, ...ofModel } } }]));
  const full = read({}, {});
  const marked: readonly Fields[] = [
    { totalTokens: 121 }, { reasoningTokens: 21 },
    // A form that is not known.
    { totalTokens: "120" }, { totalTokens: null }, { reasoningTokens: -1 }, { reasoningTokens: 1.5 },
  ];
  const unmarked: readonly Fields[] = [
    { totalTokens: 119 }, { reasoningTokens: 20 }, { totalTokens: undefined, reasoningTokens: undefined },
  ];

  assert.deepEqual(full.incomplete, []);
  for (const patch of marked) {
    for (const [place, usage] of [["turn", read(patch, {})], ["model", read({}, patch)]] as const) {
      assert.deepEqual(usage.incomplete, [Date.parse(ENDED)], `${place} ${JSON.stringify(patch)}`);
      assert.deepEqual(usage.turns, full.turns, `${place} ${JSON.stringify(patch)}`);
    }
  }
  for (const patch of unmarked) {
    assert.deepEqual(read(patch, {}), full, `turn ${JSON.stringify(patch)}`);
    assert.deepEqual(read({}, patch), full, `model ${JSON.stringify(patch)}`);
  }
});

test("a repeated turn name in one file stays a turn of its own", () => {
  const turn = { turnNumber: 1, ...counts(10, 2) };

  const usage = parsed(body([{ ...turn, endedAt: ENDED }, { ...turn, endedAt: "2026-11-21T10:00:00Z" }]));

  assert.deepEqual(usage.turns.map(({ ref }) => ref), ["n:1", "#2:n:1"]);
});

test("a file that is cut, not JSON or with no list of turns is refused", () => {
  for (const text of ["", "[]", "not json", body([]).slice(0, 40), '{"sessionId":"made-up"}', '{"turns":{}}']) {
    assert.deepEqual(parseGrokUsage(text, NOW), { ok: false, error: "bad_file" }, text);
  }
});

test("summary.json gives the kind of a session and nothing else", () => {
  const summary = (patch: Fields): string => JSON.stringify({ session_summary: "made-up title", ...patch });

  assert.equal(readGrokKind(summary({ session_kind: "subagent" })), "subagent");
  assert.equal(readGrokKind(summary({ session_kind: "subagent_fork" })), "subagent");
  assert.equal(readGrokKind(summary({ session_kind: "subagent_resume" })), "subagent");
  for (const kind of ["fork", "worktree", "headless"]) assert.equal(readGrokKind(summary({ session_kind: kind })), "main", kind);
  assert.equal(readGrokKind(summary({})), "unstated");
  assert.equal(readGrokKind(summary({ session_kind: null })), "unstated");
  for (const kind of ["child", "task", "Subagent", "Fork", "", 4]) {
    assert.equal(readGrokKind(summary({ session_kind: kind })), "unknown", JSON.stringify(kind));
  }
  assert.equal(readGrokKind("[]"), null);
  assert.equal(readGrokKind("{"), null);
});

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

const ZONE = must(zoneNamed("UTC"));

function world(t: TestContext) {
  const sandbox = makeSandbox(t);
  mkdirSync(sandbox.dataDir, { mode: 0o700 });
  return { ...sandbox, open: () => must(Store.open(sandbox.dataDir, { zone: ZONE, nowMs: NOW, backfillKeys: 500_000 })) };
}

// The input and output of each stored model, as "model:input/output", by bucket.
function stored(dataDir: string): string[] {
  const rows = must(loadBucketMonth(dataDir, "2026-11"));
  return [...rows].map(([key, columns]) => {
    const parts = parseBucketKey(key);
    assert.ok(parts);
    return `${new Date(parts.slot * SLOT_MS).toISOString().slice(0, 16)} ${parts.route} ${parts.model}:${columns[0]}/${columns[4]}`;
  }).sort();
}

const storeTurn = (at: string, uses: Readonly<Record<string, readonly [number, number]>>, ref = "n:1", split = true): GrokTurn => ({
  ref, at: Date.parse(at), split,
  uses: Object.entries(uses).map(([model, [input, output]]) => ({ model, tokens: tokens(input, output) })),
});

function apply(store: Store, session: string, turn: GrokTurn): readonly string[] {
  return must(store.applyGrok(session, turn));
}

test("a grown turn keeps one entry at its first time, and each of its names leads to it", (t) => {
  const w = world(t);
  const first = storeTurn("2026-11-20T10:00:00Z", { "grok-a": [10, 1] });
  const second = storeTurn("2026-11-20T11:00:00Z", { "grok-a": [20, 2] });
  const third = storeTurn("2026-11-20T12:00:00Z", { "grok-a": [30, 3] });
  const store = w.open();

  assert.deepEqual(apply(store, "session-a", first), ["added"]);
  assert.deepEqual(apply(store, "session-a", second), ["replaced"]);
  assert.deepEqual(apply(store, "session-a", third), ["replaced"]);
  must(store.flush());

  const again = w.open();
  for (const [session, turn] of [["session-a", third], ["fork", first], ["fork-2", second], ["fork-3", third]] as const) {
    assert.deepEqual(apply(again, session, turn), ["repeat"], `${session} ${turn.at}`);
  }
  must(again.flush());
  assert.deepEqual(stored(w.dataDir), ["2026-11-20T10:00 grok grok-a:30/3"]);
});

test("a turn split by model in one copy and whole in the other counts once", (t) => {
  const w = world(t);
  const split = storeTurn("2026-11-20T10:00:00Z", { "grok-a": [10, 1], "grok-b": [5, 1] });
  const whole = storeTurn("2026-11-20T10:00:00Z", { "grok-a": [15, 2] }, "id:t1", false);
  const store = w.open();

  assert.deepEqual(apply(store, "session-a", split), ["added", "added"]);
  assert.deepEqual(apply(store, "session-a", whole), ["repeat"]);
  must(store.flush());

  assert.deepEqual(stored(w.dataDir), ["2026-11-20T10:00 grok grok-a:10/1", "2026-11-20T10:00 grok grok-b:5/1"]);
});

for (const split of [true, false]) {
  test(`a later state of the copy that was skipped adds nothing and is reported (${split ? "split" : "whole"} skipped)`, (t) => {
    const w = world(t);
    const uses = (input: number) => ({ "grok-a": [input, 1], "grok-b": [5, 1] }) as const;
    const counted = (at: string, input: number) => split
      ? storeTurn(at, { "grok-a": [input + 5, 2] }, "id:t1", false) : storeTurn(at, uses(input));
    const skipped = (at: string, input: number) => split
      ? storeTurn(at, uses(input)) : storeTurn(at, { "grok-a": [input + 5, 2] }, "id:t1", false);
    const store = w.open();
    apply(store, "session-a", counted("2026-11-20T10:00:00Z", 10));
    const rows = skipped("2026-11-20T10:00:00Z", 10).uses.length;
    assert.deepEqual(apply(store, "session-a", skipped("2026-11-20T10:00:00Z", 10)), Array(rows).fill("repeat"));
    must(store.flush());

    const again = w.open();
    const later = apply(again, "session-a", skipped("2026-11-20T11:00:00Z", 30));
    must(again.flush());

    assert.deepEqual(later, Array(rows).fill("other_form"));
    assert.equal(stored(w.dataDir).length, split ? 1 : 2);
  });
}

test("a used turn name is reported once for the whole turn", (t) => {
  const w = world(t);
  const store = w.open();
  apply(store, "session-a", storeTurn("2026-11-20T10:00:00Z", { "grok-a": [100, 10], "grok-b": [50, 5] }));

  const other = apply(store, "session-a", storeTurn("2026-11-20T11:00:00Z", { "grok-a": [200, 20], "grok-b": [20, 2] }));
  const older = apply(store, "session-a", storeTurn("2026-11-20T09:00:00Z", { "grok-a": [10, 1], "grok-b": [1, 1] }));
  must(store.flush());

  assert.deepEqual(other, ["added", "added", "name_reused"]);
  assert.deepEqual(older, ["repeat", "repeat", "name_reused"]);
  assert.deepEqual(stored(w.dataDir), [
    "2026-11-20T10:00 grok grok-a:100/10", "2026-11-20T10:00 grok grok-b:50/5",
    "2026-11-20T11:00 grok grok-a:200/20", "2026-11-20T11:00 grok grok-b:20/2",
  ]);
});

test("a model name such as constructor is a name like any other", (t) => {
  const w = world(t);
  const store = w.open();

  apply(store, "session-a", storeTurn("2026-11-20T10:00:00Z", { ["constructor"]: [10, 1] as const }));
  must(store.flush());

  assert.deepEqual(stored(w.dataDir), ["2026-11-20T10:00 grok constructor:10/1"]);
});

test("a day file with an alias that leads nowhere is damaged", (t) => {
  const w = world(t);
  const name = "a".repeat(64);
  const body = { version: 1, entries: {}, aliases: { [name]: "b".repeat(64) } };
  writeFileSync(join(w.dataDir, "grok-dedupe-2026-11-20.json"), JSON.stringify(body), { mode: 0o600 });

  const applied = w.open().applyGrok("session-a", storeTurn("2026-11-20T10:00:00Z", { "grok-a": [1, 1] }));

  assert.deepEqual(applied, { ok: false, error: { code: "store_corrupt", file: "grok-dedupe-2026-11-20.json" } });
});

// ---------------------------------------------------------------------------
// Collect
// ---------------------------------------------------------------------------

const DEPS: FsDeps = { ...defaultDeps(), nowMs: () => NOW };
const OLD = horizonStartMs(NOW) - 30 * DAY_MS;

// A made-up turn of one or more models, as { model: [input, output] }.
function turn(number: number, endedAt: string, uses: Readonly<Record<string, readonly [number, number]>>): Fields {
  const rows = Object.entries(uses).map(([model, [input, output]]) => [model, counts(input, output)] as const);
  const sum = (index: 0 | 1): number => Object.values(uses).reduce((total, use) => total + use[index], 0);
  return { turnNumber: number, endedAt, ...counts(sum(0), sum(1)), modelUsage: Object.fromEntries(rows) };
}

const stamp = (ms: number): string => new Date(ms).toISOString();
const DAY_ONE = "2026-11-20T10:00:00.000Z";
const A = "grok-a";
const B = "grok-b";

function put(path: string, text: string, atMs: number): void {
  writeFileSync(path, text, { mode: 0o644 });
  utimesSync(path, atMs / 1000, atMs / 1000);
}

interface SessionSpec {
  readonly turns?: readonly unknown[] | null;
  // The text of summary.json, its fields, or none.
  readonly summary?: Fields | string | null;
  // The session of the background service, under agent-host.
  readonly host?: boolean;
  readonly group?: string;
  readonly atMs?: number;
}

function grokRun(t: TestContext) {
  const sandbox = makeSandbox(t);
  mkdirSync(sandbox.dataDir, { mode: 0o700 });
  const home = sandbox.path("home", ".grok");
  const clock = { at: NOW - 60_000 };
  const folder = (id: string, spec: SessionSpec = {}): string => spec.host
    ? join(home, "agent-host", "sessions", id)
    : join(home, "sessions", spec.group ?? "group", id);
  // Writes a session folder. A rewrite replaces each file, as Grok does.
  const session = (id: string, spec: SessionSpec = {}): string => {
    const path = folder(id, spec);
    mkdirSync(path, { recursive: true, mode: 0o755 });
    const atMs = spec.atMs ?? (clock.at += 1000);
    const { turns = [], summary = spec.host ? null : {} } = spec;
    if (turns !== null) {
      put(join(path, "usage.tmp"), body(turns, { sessionId: id }), atMs);
      renameSync(join(path, "usage.tmp"), join(path, "usage.json"));
    }
    if (summary !== null) put(join(path, "summary.json"), typeof summary === "string" ? summary : JSON.stringify(summary), atMs);
    utimesSync(path, atMs / 1000, atMs / 1000);
    return path;
  };
  const input = (patch: Partial<CollectInput> = {}): CollectInput => ({
    dataDir: sandbox.dataDir, roots: { claude: null, codex: null, grok: home }, budget: DEFAULT_BUDGET, zone: ZONE, ...patch,
  });
  const run = (patch: Partial<CollectInput> = {}) => must(collect(input(patch), DEPS));
  // Every stored row of the route, as "day model input/output".
  const days = (): string[] => {
    const rows = must(loadDayRows(sandbox.dataDir, DEPS));
    return rows.dates().flatMap((date) => [...rows.get(date)?.models ?? []]
      .map(([key, columns]) => `${date.slice(5)} ${key} ${columns[0]}/${columns[4]}`)).sort();
  };
  const uncountedAt = (): number | null => must(loadDayRows(sandbox.dataDir, DEPS)).timesOf("grok", NOW).uncountedAt;
  return { ...sandbox, home, folder, session, input, run, days, uncountedAt };
}

test("each turn counts once by model and day, and a second read and a forked copy add nothing", (t) => {
  const w = grokRun(t);
  const turns = [turn(1, DAY_ONE, { [A]: [100, 10], [B]: [50, 5] }), turn(2, "2026-11-21T10:00:00.000Z", { [A]: [200, 20] })];
  w.session("one", { turns });

  const first = w.run();
  const second = w.run();
  w.session("fork", { turns, summary: { session_kind: "fork" } });
  const third = w.run();

  assert.deepEqual([first.rows.counted, second.filesRead, third.rows.counted, third.rows.repeats], [3, 0, 0, 3]);
  assert.deepEqual(w.days(), ["11-20 grok|grok-a 100/10", "11-20 grok|grok-b 50/5", "11-21 grok|grok-a 200/20"]);
  assert.equal(w.uncountedAt(), null);
  assert.equal(first.roots.grok, "scanned");
});

test("one session in both places adds nothing", (t) => {
  const w = grokRun(t);
  const turns = [turn(1, DAY_ONE, { [A]: [100, 10] })];
  w.session("one", { turns });
  w.session("one", { turns, host: true });

  const report = w.run();

  assert.deepEqual([report.filesRead, report.rows.counted, report.rows.repeats], [2, 1, 1]);
  assert.deepEqual(w.days(), ["11-20 grok|grok-a 100/10"]);
  assert.equal(w.uncountedAt(), null);
});

for (const two of [false, true]) {
  const uses = (input: number): Record<string, readonly [number, number]> =>
    two ? { [A]: [input, input / 10], [B]: [input * 2, input / 5] } : { [A]: [input, input / 10] };
  const expected = (input: number, day = "11-20"): string[] => Object.entries(uses(input))
    .map(([model, [put, out]]) => `${day} grok|${model} ${put}/${out}`);
  const states = [
    turn(1, DAY_ONE, uses(100)),
    turn(1, "2026-11-20T10:05:00.000Z", uses(200)),
    turn(1, "2026-11-20T10:09:00.000Z", uses(300)),
  ] as const;
  const models = two ? "two models" : "one model";

  test(`a turn that grows twice counts once, with its last count, at its first time (${models})`, (t) => {
    const w = grokRun(t);
    for (const state of states) {
      w.session("one", { turns: [state] });
      w.run();
    }
    w.run();

    assert.equal(w.uncountedAt(), null);
    assert.deepEqual(w.days(), expected(300));
    assert.deepEqual(storedSlots(w.dataDir), Object.keys(uses(1)).map((model) => `${DAY_ONE.slice(0, 16)} ${model}`));
  });

  for (const early of [true, false]) {
    test(`a fork made between two growths adds nothing when it is read ${early ? "before" : "after"} the last one (${models})`, (t) => {
      const w = grokRun(t);
      for (const [index, state] of states.entries()) {
        if (index === 2 && early) {
          w.session("fork", { turns: [states[1]] });
          w.run();
        }
        w.session("one", { turns: [state] });
        w.run();
      }
      if (!early) {
        w.session("fork", { turns: [states[1]] });
        w.run();
      }

      assert.deepEqual(w.days(), expected(300));
      assert.equal(w.uncountedAt(), null);
    });
  }
}

// The start of each bucket row, with its model.
function storedSlots(dataDir: string): string[] {
  return [...must(loadBucketMonth(dataDir, "2026-11")).keys()].map((key) => {
    const parts = parseBucketKey(key);
    assert.ok(parts);
    return `${new Date(parts.slot * SLOT_MS).toISOString().slice(0, 16)} ${parts.model}`;
  }).sort();
}

test("a grown turn, later turns, and forks from before and after the growth count once", (t) => {
  const w = grokRun(t);
  const before = turn(1, DAY_ONE, { [A]: [100, 10] });
  const after = turn(1, "2026-11-20T10:05:00.000Z", { [A]: [300, 30], [B]: [20, 2] });
  const next = turn(2, "2026-11-20T11:00:00.000Z", { [A]: [40, 4] });
  w.session("one", { turns: [before] });
  w.run();
  w.session("fork-before", { turns: [before] });
  w.run();
  w.session("one", { turns: [after] });
  w.run();
  w.session("one", { turns: [after, next] });
  w.session("fork-after", { turns: [after] });
  w.run();
  w.session("fork-before", { turns: [before, turn(2, "2026-11-20T12:00:00.000Z", { [A]: [7, 1] })] });
  w.run();

  assert.deepEqual(w.days(), ["11-20 grok|grok-a 347/35", "11-20 grok|grok-b 20/2"]);
  assert.equal(w.uncountedAt(), null);
});

test("one session in both places with growth counts once", (t) => {
  const w = grokRun(t);
  const before = turn(1, DAY_ONE, { [A]: [100, 10] });
  const after = turn(1, "2026-11-20T10:05:00.000Z", { [A]: [300, 30] });
  w.session("one", { turns: [before] });
  w.run();
  w.session("one", { turns: [before], host: true });
  w.run();
  w.session("one", { turns: [after] });
  w.run();
  w.session("one", { turns: [after], host: true });
  w.run();

  assert.deepEqual(w.days(), ["11-20 grok|grok-a 300/30"]);
  assert.equal(w.uncountedAt(), null);
});

test("a turn that grows past midnight stays on its first day", (t) => {
  const w = grokRun(t);
  w.session("one", { turns: [turn(1, "2026-11-20T23:59:00.000Z", { [A]: [100, 10] })] });
  w.run();
  w.session("one", { turns: [turn(1, "2026-11-21T00:04:00.000Z", { [A]: [300, 30] })] });
  w.run();
  w.session("fork", { turns: [turn(1, "2026-11-21T00:04:00.000Z", { [A]: [300, 30] })] });
  const report = w.run();

  assert.deepEqual(w.days(), ["11-20 grok|grok-a 300/30"]);
  assert.equal(report.bucketUnderflow, 0);
  assert.equal(w.uncountedAt(), null);
});

const TEN = DAY_ONE;
const ELEVEN = "2026-11-20T11:00:00.000Z";
const NOON = "2026-11-20T12:00:00.000Z";

// The counted, replaced and repeated rows of a pass, and its turns with a used name.
function tallies({ rows }: ReturnType<ReturnType<typeof grokRun>["run"]>): number[] {
  return [rows.counted, rows.replaced, rows.repeats, rows.skipped["grok_name_reused"] ?? 0];
}

test("a smaller turn under a used name counts, and sets the sign at its end", (t) => {
  const w = grokRun(t);
  const kept = turn(1, TEN, { [A]: [5, 1] });
  w.session("one", { turns: [kept, turn(2, ELEVEN, { [A]: [1000, 100] })] });
  w.run();
  w.session("one", { turns: [kept, turn(2, NOON, { [A]: [300, 30] })] });

  const report = w.run();

  assert.deepEqual(tallies(report), [1, 0, 1, 1]);
  assert.deepEqual(w.days(), ["11-20 grok|grok-a 1305/131"]);
  assert.equal(w.uncountedAt(), Date.parse(NOON));
});

test("a later turn under a used name with one smaller column does not replace the first", (t) => {
  const w = grokRun(t);
  w.session("one", { turns: [turn(1, TEN, { [A]: [1000, 100] })] });
  w.run();
  w.session("one", { turns: [turn(1, ELEVEN, { [A]: [3000, 30] })] });

  const report = w.run();

  assert.deepEqual(tallies(report), [1, 0, 0, 1]);
  assert.deepEqual(w.days(), ["11-20 grok|grok-a 4000/130"]);
  assert.equal(w.uncountedAt(), Date.parse(ELEVEN));
});

for (const [days, secondEnd, grownEnd, expected] of [
  ["one day", ELEVEN, NOON, (second: number) => [`11-20 grok|grok-a ${100 + second}/${10 + second / 10}`]],
  ["two days", "2026-11-22T10:00:00.000Z", "2026-11-22T11:00:00.000Z",
    (second: number) => ["11-20 grok|grok-a 100/10", `11-22 grok|grok-a ${second}/${second / 10}`]],
] as const) {
  test(`a turn name follows the second turn of a file when the first one leaves it (${days})`, (t) => {
    const w = grokRun(t);
    const second = turn(1, secondEnd, { [A]: [500, 50] });
    w.session("one", { turns: [turn(1, TEN, { [A]: [100, 10] }), second] });
    w.run();
    w.session("one", { turns: [second] });

    const alone = w.run();

    assert.deepEqual(tallies(alone), [0, 0, 1, 0]);
    assert.deepEqual(w.days(), expected(500));
    w.session("one", { turns: [turn(1, grownEnd, { [A]: [700, 70] })] });

    const grown = w.run();

    assert.deepEqual(tallies(grown), [0, 1, 0, 0]);
    assert.deepEqual(w.days(), expected(700));
    assert.equal(w.uncountedAt(), null);
  });
}

test("a split turn with one smaller model is another turn for each model, and then grows", (t) => {
  const w = grokRun(t);
  w.session("one", { turns: [turn(1, TEN, { [A]: [100, 10], [B]: [50, 5] })] });
  w.run();
  w.session("one", { turns: [turn(1, ELEVEN, { [A]: [200, 20], [B]: [20, 2] })] });

  const reused = w.run();

  assert.deepEqual(tallies(reused), [2, 0, 0, 1]);
  assert.deepEqual(w.days(), ["11-20 grok|grok-a 300/30", "11-20 grok|grok-b 70/7"]);
  assert.equal(w.uncountedAt(), Date.parse(ELEVEN));
  w.session("one", { turns: [turn(1, NOON, { [A]: [250, 25], [B]: [30, 3] })] });

  const grown = w.run();

  assert.deepEqual(tallies(grown), [0, 2, 0, 0]);
  assert.deepEqual(w.days(), ["11-20 grok|grok-a 350/35", "11-20 grok|grok-b 80/8"]);
  assert.equal(w.uncountedAt(), Date.parse(ELEVEN));
});

test("an earlier and smaller state that was not read is not counted and sets the sign at its end", (t) => {
  const w = grokRun(t);
  w.session("one", { turns: [turn(1, ELEVEN, { [A]: [300, 30] })] });
  w.run();
  w.session("one", { turns: [turn(1, TEN, { [A]: [100, 10] })], host: true });

  const older = w.run();

  assert.deepEqual(tallies(older), [0, 0, 1, 1]);
  assert.deepEqual(w.days(), ["11-20 grok|grok-a 300/30"]);
  assert.equal(w.uncountedAt(), Date.parse(TEN));
  w.session("one", { turns: [turn(1, NOON, { [A]: [400, 40] })] });

  const grown = w.run();

  assert.deepEqual(tallies(grown), [0, 1, 0, 0]);
  assert.deepEqual(w.days(), ["11-20 grok|grok-a 400/40"]);
  assert.equal(w.uncountedAt(), Date.parse(TEN));
});

for (const stopped of [false, true]) {
  test(`a turn name that moved to another day leads the growth there${stopped ? " after a stopped commit" : ""}`, (t) => {
    const w = grokRun(t);
    const later = "2026-11-22T10:00:00.000Z";
    w.session("one", { turns: [turn(1, TEN, { [A]: [100, 10] })] });
    w.run();
    w.session("one", { turns: [turn(1, later, { [A]: [40, 4] })] });
    const fromDisk = fs.renameSync;
    const target = join(w.dataDir, "grok-dedupe-2026-11-22.json");
    const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (stopped && to === target) throw Object.assign(new Error("commit stopped"), { code: "EACCES" });
      return fromDisk(from, to);
    });
    syncBuiltinESMExports();
    try {
      assert.equal(collect(w.input(), DEPS).ok, !stopped);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    w.run();
    assert.deepEqual(w.days(), ["11-20 grok|grok-a 100/10", "11-22 grok|grok-a 40/4"]);
    assert.equal(w.uncountedAt(), Date.parse(later));
    w.session("one", { turns: [turn(1, "2026-11-22T11:00:00.000Z", { [A]: [60, 6] })] });

    const grown = w.run();

    assert.deepEqual(tallies(grown), [0, 1, 0, 0]);
    assert.deepEqual(w.days(), ["11-20 grok|grok-a 100/10", "11-22 grok|grok-a 60/6"]);
    assert.equal(w.uncountedAt(), Date.parse(later));
  });
}

test("a second turn name does not take the name of a real turn", (t) => {
  const w = grokRun(t);
  const named = (turnId: string, endedAt: string, input: number): Fields =>
    ({ ...turn(1, endedAt, { [A]: [input, input / 10] }), turnId });
  w.session("one", { turns: [named("x", TEN, 100), named("x", ELEVEN, 200), named("x#2", NOON, 300)] });

  const report = w.run();

  assert.deepEqual(tallies(report), [3, 0, 0, 0]);
  assert.deepEqual(w.days(), ["11-20 grok|grok-a 600/60"]);
  assert.equal(w.uncountedAt(), null);
});

test("turns with the same number in two sessions are two turns", (t) => {
  const w = grokRun(t);
  w.session("one", { turns: [turn(1, DAY_ONE, { [A]: [100, 10] })] });
  w.session("two", { turns: [turn(1, "2026-11-20T11:00:00.000Z", { [A]: [200, 20] })] });

  w.run();

  assert.deepEqual(w.days(), ["11-20 grok|grok-a 300/30"]);
});

// A made-up turn with no split by model, under its primary model or with none.
function whole(endedAt: string, input: number, output: number, model?: string): Fields {
  return { turnNumber: 1, endedAt, ...counts(input, output), ...(model === undefined ? {} : { primaryModelId: model }) };
}

const FAST = "grok-a-fast";

for (const [name, first, next, row, expected] of [
  ["a turn with no split grows under another model name", whole(TEN, 100, 10, A), whole(ELEVEN, 150, 15, B), "grok-a 150/15", [0, 1, 0, 0]],
  ["a turn with no split gets a model name", whole(TEN, 100, 10), whole(TEN, 100, 10, A), "other 100/10", [0, 0, 1, 0]],
] as const) {
  test(`${name} and counts once, with no sign`, (t) => {
    const w = grokRun(t);
    w.session("one", { turns: [first] });
    w.run();
    w.session("one", { turns: [next] });

    const report = w.run();

    assert.deepEqual(tallies(report), expected);
    assert.deepEqual(w.days(), [`11-20 grok|${row}`]);
    assert.equal(w.uncountedAt(), null);
  });
}

test("a turn with no split whose name is used again with another model and a smaller count is another turn", (t) => {
  const w = grokRun(t);
  w.session("one", { turns: [whole(TEN, 1000, 100, A)] });
  w.run();
  w.session("one", { turns: [whole(ELEVEN, 300, 30, B)] });

  const report = w.run();

  assert.deepEqual(tallies(report), [1, 0, 0, 1]);
  assert.deepEqual(w.days(), ["11-20 grok|grok-a 1000/100", "11-20 grok|grok-b 300/30"]);
  assert.equal(w.uncountedAt(), Date.parse(ELEVEN));
});

for (const [name, end, input] of [["the same end and count", TEN, 100], ["a later end and a larger count", NOON, 150]] as const) {
  test(`a split turn whose model has another name, with ${name}, counts nothing and sets the sign at its end`, (t) => {
    const w = grokRun(t);
    w.session("one", { turns: [turn(1, TEN, { [A]: [100, 10] })] });
    w.run();
    w.session("one", { turns: [turn(1, end, { [FAST]: [input, input / 10] })] });

    const report = w.run();

    assert.deepEqual(tallies(report), [0, 0, 1, 1]);
    assert.deepEqual(w.days(), ["11-20 grok|grok-a 100/10"]);
    assert.equal(w.uncountedAt(), Date.parse(end));
  });
}

test("a split turn that grows by a count and by a model sets no sign, and an older copy changes nothing", (t) => {
  const w = grokRun(t);
  const first = turn(1, TEN, { [A]: [100, 10] });
  w.session("one", { turns: [first] });
  w.run();
  w.session("one", { turns: [turn(1, ELEVEN, { [A]: [150, 15], [B]: [50, 5] })] });

  const grown = w.run();
  w.session("one", { turns: [first], host: true });
  const older = w.run();
  w.session("one", { turns: [turn(1, NOON, { [A]: [150, 15], [B]: [80, 8] })] });
  const again = w.run();

  assert.deepEqual(tallies(grown), [1, 1, 0, 0]);
  assert.deepEqual(tallies(older), [0, 0, 1, 0]);
  assert.deepEqual(tallies(again), [0, 1, 1, 0]);
  assert.deepEqual(w.days(), ["11-20 grok|grok-a 150/15", "11-20 grok|grok-b 80/8"]);
  assert.equal(w.uncountedAt(), null);
});

test("another turn under a used name counts, and so does a model that it gains later", (t) => {
  const w = grokRun(t);
  w.session("one", { turns: [turn(1, TEN, { [A]: [100, 10], [B]: [50, 5] })] });
  w.run();
  w.session("one", { turns: [turn(1, ELEVEN, { [A]: [10, 1] })] });
  const reused = w.run();
  w.session("one", { turns: [turn(1, NOON, { [A]: [20, 2], [B]: [80, 8] })] });

  const grown = w.run();

  assert.deepEqual(tallies(reused), [1, 0, 0, 1]);
  assert.deepEqual(tallies(grown), [1, 1, 0, 0]);
  assert.deepEqual(w.days(), ["11-20 grok|grok-a 120/12", "11-20 grok|grok-b 130/13"]);
  assert.equal(w.uncountedAt(), Date.parse(ELEVEN));
});

for (const reopen of [false, true]) {
  // The later turn is read in its own session, or first in a copy of it.
  for (const copy of [false, true]) {
    const name = `${copy ? "an exact end of a later turn" : "another turn under a used name"}${reopen ? ", after a new open" : ""}`;
    test(`a gone model does not lead to the old turn after ${name}`, (t) => {
      const w = world(t);
      let store = w.open();
      const read = (session: string, state: GrokTurn): readonly string[] => {
        const outcomes = apply(store, session, state);
        if (reopen) {
          must(store.flush());
          store = w.open();
        }
        return outcomes;
      };
      read("session-a", storeTurn("2026-11-20T10:00:00Z", { "grok-a": [100, 10], "grok-b": [50, 5] }));
      const later = storeTurn("2026-11-20T11:00:00Z", { "grok-a": [10, 1] });
      if (copy) read("fork", later);

      const moved = read("session-a", later);
      const grown = read("session-a", storeTurn("2026-11-20T12:00:00Z", { "grok-a": [20, 2], "grok-b": [80, 8] }));
      must(store.flush());

      assert.deepEqual(moved, copy ? ["repeat"] : ["added", "name_reused"]);
      assert.deepEqual(grown, ["replaced", "added"]);
      assert.deepEqual(stored(w.dataDir), [
        "2026-11-20T10:00 grok grok-a:100/10", "2026-11-20T10:00 grok grok-b:50/5",
        "2026-11-20T11:00 grok grok-a:20/2", "2026-11-20T12:00 grok grok-b:80/8",
      ]);
    });
  }
}

test("the first read of turns before the horizon counts a renamed model once, and sets the sign at its end", (t) => {
  const w = grokRun(t);
  w.session("one", { turns: [turn(1, stamp(OLD), { [FAST]: [100, 10] })], atMs: NOW - 1000 });
  w.session("one", { turns: [turn(1, stamp(OLD), { [A]: [100, 10] })], host: true, atMs: NOW - 2000 });

  w.run();

  assert.deepEqual(w.days(), [`${stamp(OLD).slice(5, 10)} grok|grok-a-fast 100/10`]);
  assert.equal(w.uncountedAt(), OLD);
});

test("a subagent session is skipped with no sign, and its copy under agent-host too", (t) => {
  const w = grokRun(t);
  w.session("main", { turns: [turn(1, DAY_ONE, { [A]: [100, 10] })] });
  const child = [turn(1, "2026-11-20T11:00:00.000Z", { [A]: [40, 4] })];
  w.session("child", { turns: child, summary: { session_kind: "subagent" } });
  w.session("child", { turns: child, host: true });

  const report = w.run();

  assert.deepEqual(w.days(), ["11-20 grok|grok-a 100/10"]);
  assert.equal(report.rows.skipped["grok_subagent"], 2);
  assert.equal(w.uncountedAt(), null);
});

test("a session with no known subagent mark counts and sets the sign at its time", (t) => {
  const marks: readonly SessionSpec[] = [{ summary: null }, { summary: "{" }, { host: true }, { host: true, summary: {} }];
  for (const spec of marks) {
    const w = grokRun(t);
    w.session("one", { ...spec, turns: [turn(1, DAY_ONE, { [A]: [100, 10] })] });

    const report = w.run();

    assert.deepEqual(w.days(), ["11-20 grok|grok-a 100/10"], JSON.stringify(spec));
    assert.equal(report.rows.skipped["grok_no_mark"], 1, JSON.stringify(spec));
    assert.equal(w.uncountedAt(), Date.parse(DAY_ONE), JSON.stringify(spec));
  }
});

test("a session of a kind that is not known counts and sets the sign at its time", (t) => {
  for (const kind of ["child", "task", "Subagent", "", 4]) {
    const w = grokRun(t);
    w.session("one", { turns: [turn(1, DAY_ONE, { [A]: [100, 10] })], summary: { session_kind: kind } });

    const report = w.run();

    assert.deepEqual(w.days(), ["11-20 grok|grok-a 100/10"], JSON.stringify(kind));
    assert.equal(report.rows.skipped["grok_no_mark"], 1, JSON.stringify(kind));
    assert.equal(w.uncountedAt(), Date.parse(DAY_ONE), JSON.stringify(kind));
  }
});

test("a session of the user or of a kind that is not a subagent counts with no sign", (t) => {
  for (const summary of [{ session_kind: "fork" }, { session_kind: "worktree" }, { session_kind: "headless" }, { session_kind: null }, {}]) {
    const w = grokRun(t);
    w.session("one", { turns: [turn(1, DAY_ONE, { [A]: [100, 10] })], summary });

    const report = w.run();

    assert.deepEqual(w.days(), ["11-20 grok|grok-a 100/10"], JSON.stringify(summary));
    assert.equal(report.rows.skipped["grok_no_mark"], undefined, JSON.stringify(summary));
    assert.equal(w.uncountedAt(), null, JSON.stringify(summary));
  }
});

test("each subagent kind is skipped with no sign", (t) => {
  for (const kind of ["subagent", "subagent_fork", "subagent_resume"]) {
    const w = grokRun(t);
    w.session("one", { turns: [turn(1, DAY_ONE, { [A]: [100, 10] })], summary: { session_kind: kind } });

    const report = w.run();

    assert.deepEqual(w.days(), [], kind);
    assert.equal(report.rows.skipped["grok_subagent"], 1, kind);
    assert.equal(w.uncountedAt(), null, kind);
  }
});

test("a kind that is not known in one place of a session is not hidden by the other place", (t) => {
  const child = { session_kind: "child" };
  const fork = { session_kind: "fork" };
  const subagent = { session_kind: "subagent" };
  // The summary of the place under sessions/ and of the place under agent-host,
  // then the files that are skipped as a subagent and those with no known mark.
  const cases: readonly (readonly [Fields | string | null, Fields | string | null, number | undefined, number | undefined])[] = [
    [child, fork, undefined, 2],
    [fork, child, undefined, 2],
    [child, {}, undefined, 2],
    [{}, child, undefined, 2],
    [child, subagent, 2, undefined],
    [subagent, child, 2, undefined],
    [child, null, undefined, 2],
    [null, child, undefined, 2],
    [fork, null, undefined, undefined],
    [null, fork, undefined, undefined],
    [fork, "{", undefined, undefined],
    ["{", fork, undefined, undefined],
  ];
  for (const [cli, host, asSubagent, noMark] of cases) {
    const w = grokRun(t);
    const turns = [turn(1, DAY_ONE, { [A]: [100, 10] })];
    w.session("one", { turns, summary: cli });
    w.session("one", { turns, host: true, summary: host });
    const name = JSON.stringify([cli, host]);

    const report = w.run();

    assert.deepEqual(w.days(), asSubagent === undefined ? ["11-20 grok|grok-a 100/10"] : [], name);
    assert.equal(report.rows.skipped["grok_subagent"], asSubagent, name);
    assert.equal(report.rows.skipped["grok_no_mark"], noMark, name);
    assert.equal(w.uncountedAt(), noMark === undefined ? null : Date.parse(DAY_ONE), name);
  }
});

test("a mark that comes later stops the next counts, and the counted use stays", (t) => {
  const w = grokRun(t);
  const first = turn(1, DAY_ONE, { [A]: [100, 10] });
  w.session("one", { turns: [first], summary: null });
  w.run();
  w.session("one", { turns: [first, turn(2, "2026-11-20T11:00:00.000Z", { [A]: [40, 4] })], summary: { session_kind: "subagent" } });

  w.run();

  assert.deepEqual(w.days(), ["11-20 grok|grok-a 100/10"]);
});

test("each refused or incomplete use sets the sign at its time", (t) => {
  const good = turn(1, DAY_ONE, { [A]: [100, 10] });
  const at = Date.parse(DAY_ONE);
  const fileAt = NOW - 5 * DAY_MS;
  const cases: readonly (readonly [string, (w: ReturnType<typeof grokRun>) => void, number, string?])[] = [
    ["incomplete", (w) => w.session("one", { turns: [{ ...good, usageIsIncomplete: true }] }), at, "grok_incomplete"],
    ["refused turn", (w) => w.session("one", { turns: [good, { ...good, turnNumber: 2, inputTokens: -1 }] }), at, "bad_token"],
    ["not JSON", (w) => {
      const path = w.session("one", { atMs: fileAt });
      put(join(path, "usage.json"), "{", fileAt);
    }, fileAt, "grok_bad_file"],
    ["empty file", (w) => {
      const path = w.session("one", { atMs: fileAt });
      put(join(path, "usage.json"), "", fileAt);
    }, fileAt],
    ["unreadable file", (w) => {
      const path = w.session("one", { turns: [good], atMs: fileAt });
      chmodSync(join(path, "usage.json"), 0o000);
    }, fileAt],
    ["too large", (w) => {
      const path = w.session("one", { atMs: fileAt });
      put(join(path, "usage.json"), " ".repeat(GROK_USAGE_CAP_BYTES + 1), fileAt);
    }, fileAt],
    ["group-writable file", (w) => {
      const path = w.session("one", { turns: [good], atMs: fileAt });
      chmodSync(join(path, "usage.json"), 0o664);
    }, fileAt],
    ["a second hard link", (w) => {
      const path = w.session("one", { turns: [good], atMs: fileAt });
      linkSync(join(path, "usage.json"), w.path("other-name"));
    }, fileAt],
    ["group-writable folder", (w) => {
      const path = w.session("one", { turns: [good], atMs: fileAt });
      chmodSync(path, 0o775);
    }, NOW],
    ["usage.json is a folder", (w) => {
      const path = w.session("one", { turns: null, atMs: fileAt });
      mkdirSync(join(path, "usage.json"), { mode: 0o755 });
      utimesSync(join(path, "usage.json"), fileAt / 1000, fileAt / 1000);
    }, NOW],
  ];
  for (const [name, arrange, signAt, code] of cases) {
    const w = grokRun(t);
    arrange(w);

    const report = w.run();

    assert.equal(w.uncountedAt(), signAt, name);
    if (code !== undefined) assert.equal(report.rows.skipped[code], 1, name);
  }
});

test("a refused turn with no readable end sets the sign at the time of the file", (t) => {
  const good = turn(1, stamp(NOW - 20 * DAY_MS), { [A]: [100, 10] });
  const bad = turn(2, DAY_ONE, { [A]: [40, 4] });
  const fileAt = NOW - 3_600_000;
  const cases: readonly (readonly [string, unknown, string])[] = [
    ["no end", { ...bad, endedAt: undefined }, "bad_time"],
    ["a number", { ...bad, endedAt: Date.parse(DAY_ONE) }, "bad_time"],
    ["another format", { ...bad, endedAt: "yesterday" }, "bad_time"],
    ["in the future", { ...bad, endedAt: stamp(NOW + 30 * DAY_MS) }, "bad_time"],
    ["not an object", "text", "bad_field"],
  ];
  for (const [name, row, code] of cases) {
    const w = grokRun(t);
    w.session("one", { turns: [good, row], atMs: fileAt });

    const report = w.run();

    assert.deepEqual(w.days(), ["11-10 grok|grok-a 100/10"], name);
    assert.equal(report.rows.skipped[code], 1, name);
    assert.equal(w.uncountedAt(), fileAt, name);
  }
});

test("a refused turn with a readable end sets the sign at its own end", (t) => {
  const early = "2026-11-15T10:00:00.000Z";
  const w = grokRun(t);
  w.session("one", {
    turns: [{ ...turn(1, early, { [A]: [40, 4] }), inputTokens: -1 }, turn(2, DAY_ONE, { [A]: [100, 10] })],
    atMs: NOW - 3_600_000,
  });

  const report = w.run();

  assert.deepEqual(w.days(), ["11-20 grok|grok-a 100/10"]);
  assert.equal(report.rows.skipped["bad_token"], 1);
  assert.equal(w.uncountedAt(), Date.parse(early));
});

test("an incomplete turn sets the sign at its own end, with one code for each file", (t) => {
  const first = turn(1, "2026-11-14T10:00:00.000Z", { [A]: [30, 3] });
  const early = "2026-11-15T10:00:00.000Z";
  const second = turn(2, early, { [A]: [40, 4] });
  const cases: readonly (readonly [string, Fields, string])[] = [
    ["flag of the turn", { ...second, usageIsIncomplete: true }, "11-15 grok|grok-a 40/4"],
    ["flag of a model", { ...second, modelUsage: { [A]: { ...counts(40, 4), usageIsIncomplete: true } } }, "11-15 grok|grok-a 40/4"],
    ["split less than the turn", { ...second, modelUsage: { [A]: counts(30, 4) } }, "11-15 grok|grok-a 30/4"],
    ["total above input and output", { ...second, totalTokens: 45 }, "11-15 grok|grok-a 40/4"],
    ["reasoning above the output", { ...second, modelUsage: { [A]: { ...counts(40, 4), reasoningTokens: 5 } } }, "11-15 grok|grok-a 40/4"],
    ["total in a form that is not known", { ...second, totalTokens: "44" }, "11-15 grok|grok-a 40/4"],
  ];
  for (const [name, row, counted] of cases) {
    const w = grokRun(t);
    w.session("one", {
      turns: [{ ...first, usageIsIncomplete: true }, row, turn(3, DAY_ONE, { [A]: [100, 10] })],
      atMs: NOW - 3_600_000,
    });

    const report = w.run();

    assert.deepEqual(w.days(), ["11-14 grok|grok-a 30/3", counted, "11-20 grok|grok-a 100/10"], name);
    assert.equal(report.rows.skipped["grok_incomplete"], 1, name);
    assert.equal(w.uncountedAt(), Date.parse(early), name);
  }
});

test("an incomplete session sum sets the sign at the time of the file", (t) => {
  const fileAt = NOW - 3_600_000;
  const w = grokRun(t);
  const path = w.session("one");
  const turns = [turn(1, DAY_ONE, { [A]: [100, 10] })];
  put(join(path, "usage.json"), body(turns, { session: { ...counts(100, 10), usageIsIncomplete: true } }), fileAt);

  const report = w.run();

  assert.deepEqual(w.days(), ["11-20 grok|grok-a 100/10"]);
  assert.equal(report.rows.skipped["grok_incomplete"], 1);
  assert.equal(w.uncountedAt(), fileAt);
});

test("a linked session folder or usage file is not read and sets the sign", (t) => {
  for (const kind of ["folder", "file"] as const) {
    const w = grokRun(t);
    const outside = w.path("outside");
    mkdirSync(outside, { mode: 0o700 });
    put(join(outside, "usage.json"), body([turn(1, DAY_ONE, { [A]: [100, 10] })]), NOW - 1000);
    const session = w.session("one", { turns: kind === "file" ? null : [] });
    if (kind === "file") symlinkSync(join(outside, "usage.json"), join(session, "usage.json"));
    else symlinkSync(outside, w.folder("linked"));

    const report = w.run();

    assert.deepEqual(w.days(), [], kind);
    assert.equal(report.skippedLinks >= 1, true, kind);
    assert.equal(w.uncountedAt(), NOW, kind);
  }
});

test("a session with no usage.json sets the sign at its last change when that is a day old", (t) => {
  const old = NOW - 2 * DAY_MS;
  const young = NOW - DAY_MS + 60_000;
  const cases: readonly (readonly [string, SessionSpec, number | null])[] = [
    ["old", { turns: null, atMs: old }, old],
    ["young", { turns: null, atMs: young }, null],
    ["older than the dedupe horizon", { turns: null, atMs: OLD }, OLD],
    ["subagent", { turns: null, atMs: old, summary: { session_kind: "subagent" } }, null],
    ["a kind that is not known", { turns: null, atMs: old, summary: { session_kind: "child" } }, old],
    ["not a session", { turns: null, atMs: old, summary: null }, null],
    ["empty agent-host folder", { turns: null, atMs: old, host: true }, null],
  ];
  for (const [name, spec, signAt] of cases) {
    const w = grokRun(t);
    w.session("one", spec);

    w.run();
    w.run();

    assert.equal(w.uncountedAt(), signAt, name);
  }
});

test("an agent-host session folder with other files and no usage.json sets the sign", (t) => {
  const w = grokRun(t);
  const path = w.session("one", { turns: null, host: true });
  put(join(path, "meta.json"), "{}", NOW - 3 * DAY_MS);
  utimesSync(path, (NOW - 2 * DAY_MS) / 1000, (NOW - 2 * DAY_MS) / 1000);

  w.run();

  assert.equal(w.uncountedAt(), NOW - 2 * DAY_MS);
});

test("a file in the group folder is no session", (t) => {
  const w = grokRun(t);
  w.session("one", { turns: [turn(1, DAY_ONE, { [A]: [100, 10] })] });
  put(join(w.home, "sessions", "group", "prompts.jsonl"), "{}", OLD);

  const report = w.run();

  assert.equal(report.unreadable, 0);
  assert.equal(w.uncountedAt(), null);
});

test("a group folder whose sessions can not be opened sets the sign", (t) => {
  const w = grokRun(t);
  w.session("one", { turns: [turn(1, DAY_ONE, { [A]: [100, 10] })] });
  const group = join(w.home, "sessions", "group");
  // The names can be listed, but nothing below them can be reached.
  chmodSync(group, 0o600);
  try {
    const report = w.run();

    assert.equal(report.unreadable, 1);
    assert.deepEqual(w.days(), []);
    assert.equal(w.uncountedAt(), NOW);
  } finally {
    chmodSync(group, 0o700);
  }
});

test("a missing Grok home gives no use and no sign, and an unsafe one gives a sign", (t) => {
  const w = grokRun(t);
  const missing = w.run();
  assert.equal(missing.roots.grok, "missing");
  assert.equal(w.uncountedAt(), null);

  w.session("one", { turns: [turn(1, DAY_ONE, { [A]: [100, 10] })] });
  chmodSync(w.home, 0o777);
  const unsafe = w.run();

  assert.equal(unsafe.roots.grok, "unsafe");
  assert.deepEqual(w.days(), []);
  assert.notEqual(w.uncountedAt(), null);
});

test("turns before the dedupe horizon go to day totals once, and a later read adds nothing", (t) => {
  const w = grokRun(t);
  const turns = [turn(1, stamp(OLD), { [A]: [100, 10] }), turn(2, DAY_ONE, { [A]: [40, 4] })];
  w.session("one", { turns });
  w.session("fork", { turns, atMs: OLD });

  const first = w.run();
  w.session("one", { turns });
  const second = w.run();

  const oldDay = stamp(OLD).slice(5, 10);
  assert.deepEqual(w.days(), [`${oldDay} grok|grok-a 100/10`, "11-20 grok|grok-a 40/4"]);
  assert.equal(first.backfill.cut, false);
  assert.equal(second.rows.beforeHorizon, 1);
  assert.equal(w.uncountedAt(), null);
});

// A pass at a later time, when the dedupe horizon has moved on.
function runAt(w: ReturnType<typeof grokRun>, nowMs: number, patch: Partial<CollectInput> = {}) {
  return must(collect(w.input(patch), { ...DEPS, nowMs: () => nowMs }));
}

const NEXT_MONTH = Date.parse("2026-12-15T12:00:00Z");
const TWO_MONTHS_ON = Date.parse("2027-01-15T12:00:00Z");

test("a turn that left the horizon before a pass read it sets the sign at its time", (t) => {
  const w = grokRun(t);
  w.run();
  const late = TWO_MONTHS_ON - 1000;
  w.session("one", { turns: [turn(1, DAY_ONE, { [A]: [100, 10] }), turn(2, stamp(late), { [A]: [40, 4] })], atMs: late });

  const report = runAt(w, TWO_MONTHS_ON);

  assert.equal(report.rows.beforeHorizon, 1);
  assert.deepEqual(w.days(), ["01-15 grok|grok-a 40/4"]);
  assert.equal(w.uncountedAt(), Date.parse(DAY_ONE));
});

test("a counted turn that left the horizon sets no sign in its file or in a forked copy", (t) => {
  // Each case: the time of the later pass, and the session that it reads.
  const cases: readonly (readonly [string, number, string])[] = [
    ["its file, with the day keys gone", TWO_MONTHS_ON, "one"],
    ["a copy, with the day keys kept", NEXT_MONTH, "fork"],
  ];
  for (const [name, nowMs, id] of cases) {
    const w = grokRun(t);
    const first = turn(1, DAY_ONE, { [A]: [100, 10] });
    w.run({ roots: { claude: null, codex: null, grok: null } });
    w.session("one", { turns: [first] });
    w.run();
    w.session(id, { turns: [first, turn(2, stamp(nowMs - 1000), { [B]: [40, 4] })], atMs: nowMs - 1000 });

    const report = runAt(w, nowMs);

    assert.deepEqual([report.rows.beforeHorizon, report.rows.counted], [1, 1], name);
    assert.equal(w.uncountedAt(), null, name);
  }
});

test("a turn that grew past midnight does not count again when only its first day left the horizon", (t) => {
  const w = grokRun(t);
  w.session("one", { turns: [turn(1, "2026-11-23T23:59:00.000Z", { [A]: [100, 10] })] });
  w.run();
  // The new model comes first, so that it holds the name of the whole turn.
  const grown = turn(1, "2026-11-24T00:04:00.000Z", { [B]: [40, 4], [A]: [300, 30] });
  w.session("one", { turns: [grown] });
  w.run();
  const counted = ["11-23 grok|grok-a 300/30", "11-24 grok|grok-b 40/4"];
  assert.deepEqual(w.days(), counted);

  w.session("one", { turns: [grown], atMs: NEXT_MONTH - 1000 });
  w.session("fork", { turns: [grown], atMs: NEXT_MONTH - 1000 });
  const report = runAt(w, NEXT_MONTH);

  assert.deepEqual([report.rows.counted, report.rows.repeats], [0, 4]);
  assert.deepEqual(w.days(), counted);
});

test("an old turn that the first read took sets no sign when a later pass reaches its file", (t) => {
  const w = grokRun(t);
  w.session("older", { turns: [turn(1, stamp(OLD), { [A]: [100, 10] })], atMs: NOW - 2 * DAY_MS });
  w.session("newer", { turns: [turn(1, stamp(OLD + 1000), { [A]: [40, 4] })], atMs: NOW - 1000 });

  w.run({ budget: { bytes: 1, ms: 20_000 } });
  const second = w.run({ budget: { bytes: 1, ms: 20_000 } });

  assert.equal(second.rows.beforeHorizon, 1);
  assert.deepEqual(w.days(), [`${stamp(OLD).slice(5, 10)} grok|grok-a 140/14`]);
  assert.equal(w.uncountedAt(), null);
});

test("the other form of a turn that took a used name counts nothing after the first day left the horizon", (t) => {
  const w = grokRun(t);
  w.session("one", { turns: [turn(1, "2026-11-23T10:00:00.000Z", { [A]: [100, 10] })] });
  w.run();
  w.session("one", { turns: [turn(1, "2026-11-25T10:00:00.000Z", { [A]: [40, 4] })] });
  w.run();
  const end = "2026-11-26T10:00:00.000Z";
  const whole = { turnNumber: 1, endedAt: end, primaryModelId: A, ...counts(90, 9) };
  w.session("one", { turns: [whole], atMs: NEXT_MONTH - 1000 });

  const report = runAt(w, NEXT_MONTH);

  assert.deepEqual([report.rows.counted, report.rows.skipped["grok_other_form"]], [0, 1]);
  assert.deepEqual(w.days(), ["11-23 grok|grok-a 100/10", "11-25 grok|grok-a 40/4"]);
  assert.equal(w.uncountedAt(), Date.parse(end));
});

for (const [name, otherEnd, input, sum] of [
  ["counts another turn under a used name", OLD + 3_600_000, 300, "1300/130"],
  ["does not count an older copy", OLD - 3_600_000, 300, "1000/100"],
] as const) {
  test(`the first read of turns before the horizon ${name}, and sets the sign at its end`, (t) => {
    const w = grokRun(t);
    w.session("one", { turns: [turn(1, stamp(OLD), { [A]: [1000, 100] })], atMs: NOW - 1000 });
    w.session("one", { turns: [turn(1, stamp(otherEnd), { [A]: [input, input / 10] })], host: true, atMs: NOW - 2000 });

    w.run();

    assert.deepEqual(w.days(), [`${stamp(OLD).slice(5, 10)} grok|grok-a ${sum}`]);
    assert.equal(w.uncountedAt(), otherEnd);
  });
}

test("a cap on the files of one pass lets the next pass read the rest, newest first", (t) => {
  const w = grokRun(t);
  w.session("older", { turns: [turn(1, DAY_ONE, { [A]: [100, 10] })], atMs: NOW - 2 * DAY_MS });
  w.session("newer", { turns: [turn(1, "2026-11-21T10:00:00.000Z", { [A]: [40, 4] })], atMs: NOW - 1000 });
  w.run({ roots: { claude: null, codex: null, grok: null } });

  const first = w.run({ budget: { bytes: 1, ms: 20_000 } });
  const afterFirst = w.days();
  const second = w.run({ budget: { bytes: 1, ms: 20_000 } });

  assert.deepEqual(afterFirst, ["11-21 grok|grok-a 40/4"]);
  assert.deepEqual([first.filesRead, second.filesRead, second.backlogBytes], [1, 1, 0]);
  assert.deepEqual(w.days(), ["11-20 grok|grok-a 100/10", "11-21 grok|grok-a 40/4"]);
});

test("a folder over the entry cap sets the sign", (t) => {
  const w = grokRun(t);
  for (const id of ["a", "b", "c"]) w.session(id, { turns: [turn(1, DAY_ONE, { [A]: [100, 10] })] });

  const report = w.run({ maxEntriesPerFolder: 2 });

  assert.equal(report.cappedFolders >= 1, true);
  assert.notEqual(w.uncountedAt(), null);
});

test("a later pass that a cap cuts short counts what it read and sets the sign at the time of the pass", (t) => {
  for (const cap of [{ maxEntriesPerFolder: 2 }, { maxFilesPerPass: 2 }]) {
    const w = grokRun(t);
    w.run();
    for (const [index, id] of ["a", "b", "c"].entries()) {
      w.session(id, { turns: [turn(1, `2026-11-20T1${index}:00:00.000Z`, { [A]: [100, 10] })] });
    }

    w.run(cap);

    assert.deepEqual([w.days(), w.uncountedAt()], [["11-20 grok|grok-a 200/20"], NOW], JSON.stringify(cap));
  }
});

test("a first read that a limit cuts is final, with cutThrough and the sign", (t) => {
  const w = grokRun(t);
  w.session("one", { turns: [turn(1, stamp(OLD), { [A]: [100, 10] })], atMs: OLD });
  w.session("two", { turns: [turn(1, stamp(OLD + 1000), { [A]: [100, 10] })], atMs: OLD + 1000 });

  const report = w.run({ maxBackfillKeys: 1 });

  assert.equal(report.backfill.cut, true);
  assert.equal(must(loadDayRows(w.dataDir, DEPS)).cutThrough, stamp(horizonStartMs(NOW)).slice(0, 10));
  assert.equal(w.uncountedAt(), horizonStartMs(NOW) - 1);
});

// A first read of one turn before the horizon and one after it, then the loss of days.json.
function lostDays(t: TestContext) {
  const w = grokRun(t);
  const gone = w.session("old", { turns: [turn(1, stamp(OLD), { [A]: [100, 10] })], atMs: OLD });
  w.session("new", { turns: [turn(1, DAY_ONE, { [A]: [40, 4] })] });
  w.run();
  assert.equal(w.uncountedAt(), null);
  rmSync(join(w.dataDir, "days.json"));
  return { ...w, gone };
}

const oldRow = `${stamp(OLD).slice(5, 10)} grok|grok-a 100/10`;

test("a lost days file sets the sign before the horizon, because a removed session cannot give its use back", (t) => {
  const w = lostDays(t);
  rmSync(w.gone, { recursive: true });

  w.run();
  w.run();

  assert.deepEqual(w.days(), ["11-20 grok|grok-a 40/4"]);
  assert.equal(w.uncountedAt(), horizonStartMs(NOW) - 1);
});

test("a lost days file sets the sign also when each session is still there", (t) => {
  const w = lostDays(t);

  w.run();

  assert.deepEqual(w.days(), [oldRow, "11-20 grok|grok-a 40/4"]);
  assert.equal(w.uncountedAt(), horizonStartMs(NOW) - 1);
});

test("a lost days file sets the sign when the only Grok day file is before the horizon", (t) => {
  const w = lostDays(t);
  rmSync(w.gone, { recursive: true });

  runAt(w, NEXT_MONTH);

  const sign = must(loadDayRows(w.dataDir, DEPS)).timesOf("grok", NEXT_MONTH).uncountedAt;
  assert.deepEqual(w.days(), ["11-20 grok|grok-a 40/4"]);
  assert.equal(sign, horizonStartMs(NEXT_MONTH) - 1);
});

test("a lost days file sets the sign when a bucket month is the only Grok row left", (t) => {
  const w = lostDays(t);
  rmSync(w.gone, { recursive: true });

  runAt(w, TWO_MONTHS_ON);
  runAt(w, TWO_MONTHS_ON);

  const sign = must(loadDayRows(w.dataDir, DEPS)).timesOf("grok", TWO_MONTHS_ON).uncountedAt;
  assert.equal(existsSync(join(w.dataDir, "grok-dedupe-2026-11-20.json")), false);
  assert.deepEqual(w.days(), ["11-20 grok|grok-a 40/4"]);
  assert.equal(sign, horizonStartMs(TWO_MONTHS_ON) - 1);
});

test("a first read that stops after its Grok day file is saved sets no sign on the next pass", (t) => {
  const w = grokRun(t);
  w.session("one", { turns: [turn(1, DAY_ONE, { [A]: [100, 10] })] });
  const fromDisk = fs.renameSync;
  const target = join(w.dataDir, "days.json");
  const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === target) throw Object.assign(new Error("commit stopped"), { code: "EACCES" });
    return fromDisk(from, to);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(collect(w.input(), DEPS).ok, false);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(existsSync(join(w.dataDir, "grok-dedupe-2026-11-20.json")), true);
  assert.equal(existsSync(target), false);

  w.run();

  assert.deepEqual(w.days(), ["11-20 grok|grok-a 100/10"]);
  assert.equal(w.uncountedAt(), null);
});

test("an update from 0.19.0 sets no sign for the Grok rows of another route", async (t) => {
  const w = oldStore(t);
  // The proxy reply of the fixture, as a Grok model.
  for (const name of readdirSync(w.dataDir)) w.put(w.data(name), w.text(name).replaceAll("proxy-test", "grok-test"));

  await w.collect();

  const rows = must(loadDayRows(w.dataDir, OLD_DEPS));
  assert.ok(rows.dates().some((date) => rows.get(date)?.models.has("proxy|grok-test")), "a Grok row on proxy");
  assert.equal(rows.hasMark("grok"), true);
  assert.equal(rows.timesOf("grok", OLD_NOW).uncountedAt, null);
});

test("a stop in the middle of a commit leaves one count after the next pass", (t) => {
  const w = grokRun(t);
  w.session("one", { turns: [turn(1, DAY_ONE, { [A]: [100, 10] })] });
  w.run();
  w.session("one", { turns: [turn(1, "2026-11-20T10:05:00.000Z", { [A]: [300, 30] })] });
  const fromDisk = fs.renameSync;
  const target = join(w.dataDir, bucketsFileName("2026-11"));
  const mock = t.mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
    if (to === target) throw Object.assign(new Error("commit stopped"), { code: "EACCES" });
    return fromDisk(from, to);
  });
  syncBuiltinESMExports();
  try {
    assert.equal(collect(w.input(), DEPS).ok, false);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }

  w.run();
  w.run();

  assert.deepEqual(w.days(), ["11-20 grok|grok-a 300/30"]);
});

test("a full dedupe day takes no new turn and sets the sign at the time of the turn", (t) => {
  const w = grokRun(t);
  const key = "0".repeat(64);
  const aliases = Object.fromEntries(Array.from({ length: 199_999 }, (_, index) => [String(index + 1).padStart(64, "0"), key]));
  const entry = [slotOf(Date.parse(DAY_ONE)), A, "unknown", 1, 0, 0, 0, 1];
  writeFileSync(join(w.dataDir, "grok-dedupe-2026-11-20.json"),
    JSON.stringify({ version: 1, entries: { [key]: entry }, aliases }), { mode: 0o600 });
  w.session("one", { turns: [turn(1, DAY_ONE, { [A]: [100, 10] })] });

  const report = w.run();

  assert.equal(report.rows.skipped["grok_day_full"], 1);
  assert.equal(report.rows.counted, 0);
  assert.equal(w.uncountedAt(), Date.parse(DAY_ONE));
});

test("a Grok session folder of another user is not read and sets the sign at the time of the pass", (t) => {
  const w = grokRun(t);
  const folder = w.session("one", { turns: [turn(1, DAY_ONE, { [A]: [100, 10] })], atMs: Date.parse(DAY_ONE) });
  const fromDisk = fs.lstatSync;
  const spy = t.mock.method(fs, "lstatSync", (...args: Parameters<typeof fs.lstatSync>) => {
    const info = fromDisk(...args);
    if (info !== undefined && String(args[0]) === folder) info.uid = Number(info.uid) + 1;
    return info;
  });
  syncBuiltinESMExports();

  try {
    const report = w.run();

    assert.equal(report.rows.counted, 0);
    assert.equal(w.uncountedAt(), NOW);
  } finally {
    spy.mock.restore();
    syncBuiltinESMExports();
  }
});

const HOUR_MS = 3_600_000;

// A time long before the use that a refused entry hides. A link keeps its own time.
function age(path: string): void {
  const seconds = (NOW - 45 * DAY_MS) / 1000;
  lutimesSync(path, seconds, seconds);
}

function moveAndLink(w: ReturnType<typeof grokRun>, path: string): void {
  const away = w.path("moved");
  renameSync(path, away);
  symlinkSync(away, path);
  age(path);
}

function shareWithGroup(_w: ReturnType<typeof grokRun>, path: string): void {
  chmodSync(path, 0o775);
  age(path);
}

test("a refused folder or a link sets the sign at the time of each pass, not at its own old time", (t) => {
  const endedAt = stamp(NOW - HOUR_MS);
  type Place = (w: ReturnType<typeof grokRun>) => string;
  const sessions: Place = (w) => join(w.home, "sessions");
  const group: Place = (w) => join(w.home, "sessions", "group");
  const service: Place = (w) => join(w.home, "agent-host");
  const serviceSessions: Place = (w) => join(w.home, "agent-host", "sessions");
  const cliSession: Place = (w) => w.folder("one");
  const hostSession: Place = (w) => w.folder("one", { host: true });
  const usageFile: Place = (w) => join(w.folder("one"), "usage.json");
  // What is refused, how, and where the other session is, out of its reach.
  const cases: readonly (readonly [string, Place, typeof moveAndLink, SessionSpec])[] = [
    ["sessions is a link", sessions, moveAndLink, { host: true }],
    ["sessions is group-writable", sessions, shareWithGroup, { host: true }],
    ["a group is a link", group, moveAndLink, { group: "other" }],
    ["a group is group-writable", group, shareWithGroup, { group: "other" }],
    ["a session is a link", cliSession, moveAndLink, {}],
    ["a session is group-writable", cliSession, shareWithGroup, {}],
    ["agent-host is a link", service, moveAndLink, {}],
    ["agent-host is group-writable", service, shareWithGroup, {}],
    ["agent-host/sessions is a link", serviceSessions, moveAndLink, {}],
    ["agent-host/sessions is group-writable", serviceSessions, shareWithGroup, {}],
    ["a session of agent-host is a link", hostSession, moveAndLink, {}],
    ["a session of agent-host is group-writable", hostSession, shareWithGroup, {}],
    ["usage.json is a link", usageFile, moveAndLink, {}],
  ];
  for (const [name, place, refuse, other] of cases) {
    const w = grokRun(t);
    const host = place === service || place === serviceSessions || place === hostSession;
    w.session("one", { turns: [turn(1, endedAt, { [A]: [100, 10] })], host, summary: { session_kind: "fork" } });
    w.session("two", { turns: [turn(1, endedAt, { [B]: [40, 4] })], ...other, summary: { session_kind: "fork" } });
    refuse(w, place(w));
    const signAt = (nowMs: number): number | null => must(loadDayRows(w.dataDir, DEPS)).timesOf("grok", nowMs).uncountedAt;

    w.run();

    assert.deepEqual(w.days(), ["11-30 grok|grok-b 40/4"], name);
    assert.equal(signAt(NOW), NOW, name);

    runAt(w, NOW + HOUR_MS);

    assert.equal(signAt(NOW + HOUR_MS), NOW + HOUR_MS, name);
  }
});

test("rolling shows Grok as uncounted in each window when sessions is an old link", (t) => {
  const w = grokRun(t);
  w.session("one", { turns: [turn(1, stamp(NOW - HOUR_MS), { [A]: [100, 10] })] });
  moveAndLink(w, join(w.home, "sessions"));

  w.run();

  const rows = must(loadDayRows(w.dataDir, DEPS));
  const { d1, d7, d30 } = rollingOf({ rows, zone: ZONE, nowMs: NOW, collect: { state: "ok" } });
  for (const window of [d1, d7, d30]) {
    const entry = window.providers.find(({ id }) => id === "grok");
    assert.ok(entry !== undefined && "uncounted" in entry);
    assert.deepEqual([entry.in, entry.out, entry.uncounted], [0, 0, true]);
  }
});

test("a session with no usage.json takes the later time of its folder and its summary.json", (t) => {
  const cases: readonly (readonly [string, number, number, number | null])[] = [
    ["summary is later", NOW - 5 * DAY_MS, NOW - 2 * DAY_MS, NOW - 2 * DAY_MS],
    ["folder is later", NOW - 2 * DAY_MS, NOW - 5 * DAY_MS, NOW - 2 * DAY_MS],
    ["summary is young", NOW - 5 * DAY_MS, NOW - HOUR_MS, null],
  ];
  for (const [name, folderAt, summaryAt, signAt] of cases) {
    const w = grokRun(t);
    const path = w.session("one", { turns: null, atMs: folderAt });
    utimesSync(join(path, "summary.json"), summaryAt / 1000, summaryAt / 1000);

    w.run();

    assert.equal(w.uncountedAt(), signAt, name);
  }
});

test("a session with no usage.json and a linked summary.json sets the sign at the time of the pass", (t) => {
  const w = grokRun(t);
  const path = w.session("one", { turns: null, atMs: NOW - 45 * DAY_MS });
  moveAndLink(w, join(path, "summary.json"));
  age(path);

  w.run();

  assert.equal(w.uncountedAt(), NOW);
});

// ---------------------------------------------------------------------------
// The update from 0.19.0
// ---------------------------------------------------------------------------

test("a data folder of 0.19.0 reads the old Grok sessions once, and the own count wins over the logged one", async (t) => {
  const w = oldStore(t);
  // A Grok run through a proxy, as the released build counted it from the Claude log.
  const saved = w.json("days.json") as { days: Record<string, Record<"routes" | "models", Record<string, readonly number[]>>> };
  const day = saved.days["2026-10-01"]!;
  day.routes["proxy"] = [30, 0, 0, 0, 3];
  day.models["proxy|x-ai/grok-4"] = [30, 0, 0, 0, 3];
  w.put(w.data("days.json"), JSON.stringify(saved));
  // The same run in the files of Grok Build, and a later turn.
  const session = join(w.home, ".grok", "sessions", "group", "made-up");
  w.put(join(session, "usage.json"), body([
    turn(1, "2026-10-01T10:00:00.000Z", { "grok-4": [100, 10] }),
    turn(2, "2026-11-02T10:00:00.000Z", { "grok-4": [40, 4] }),
  ]));
  w.put(join(session, "summary.json"), "{}");

  for (const pass of [1, 2]) {
    await w.collect();
    const { data } = await w.ok(["status"]);

    const october = list(at(data, "periods")["months"]).find((row) => row["start"] === "2026-10-01");
    const month = at(october, "subs", "grok");
    assert.deepEqual([month["in"], month["out"], month["left_out"]], [100, 10, { in: 30, out: 3 }], `pass ${pass}`);
    const recent = list(at(data, "rolling", "d30")["providers"]).find((row) => row["id"] === "grok");
    assert.deepEqual([recent?.["in"], recent?.["out"], recent?.["uncounted"]], [40, 4, false], `pass ${pass}`);
  }
});
