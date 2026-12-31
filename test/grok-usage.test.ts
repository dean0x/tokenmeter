import "./isolate.ts";

import assert from "node:assert/strict";
import { test } from "node:test";
import type { TokenRecord } from "../src/core.ts";
import { type GrokUsage, parseGrokUsage, readGrokKind } from "../src/sources.ts";
import { installSuiteGuard } from "./helpers.ts";

installSuiteGuard();

const NOW = Date.parse("2026-11-30T12:00:00Z");
const ENDED = "2026-11-20T10:00:00.000000000+00:00";

type Fields = Readonly<Record<string, unknown>>;

// The token fields of a made-up turn or model: input holds the cache parts.
function counts(input: number, output: number, cacheRead = 0, cacheWrite = 0): Fields {
  return {
    inputTokens: input, outputTokens: output, cachedReadTokens: cacheRead, cacheCreationTokens: cacheWrite,
    reasoningTokens: 0, totalTokens: input + output, modelCalls: 1,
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

test("a turn gives one use for each model, with the cache parts out of the input", () => {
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
    skipped: [], incomplete: false, at: Date.parse(ENDED),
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
    + '"/home/x/model":{"inputTokens":3,"outputTokens":1},"constructor":{"inputTokens":4,"outputTokens":1}}') as Fields;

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
    assert.deepEqual([usage.turns, usage.skipped], [[], [code]], JSON.stringify(turn));
  }
});

test("a number that is absent counts as 0", () => {
  const usage = parsed(body([{ turnNumber: 1, endedAt: ENDED, outputTokens: 7 }]));

  assert.deepEqual(usage.turns[0]?.uses, [{ model: "other", tokens: tokens(0, 7) }]);
});

test("an incomplete flag, or models that do not add up to their turn, mark the file as incomplete", () => {
  const turn = { turnNumber: 1, endedAt: ENDED, ...counts(100, 20) };
  const whole = { ...turn, modelUsage: { "grok-a": counts(100, 20) } };

  assert.equal(parsed(body([whole])).incomplete, false);
  assert.equal(parsed(body([{ ...whole, usageIsIncomplete: true }])).incomplete, true);
  assert.equal(parsed(body([{ ...turn, modelUsage: { "grok-a": { ...counts(100, 20), usageIsIncomplete: true } } }])).incomplete, true);
  assert.equal(parsed(body([whole], { session: { ...counts(1, 1), usageIsIncomplete: true } })).incomplete, true);
  assert.equal(parsed(body([{ ...turn, modelUsage: { "grok-a": counts(90, 20) } }])).incomplete, true);
});

test("a repeated turn name in one file stays a turn of its own", () => {
  const turn = { turnNumber: 1, ...counts(10, 2) };

  const usage = parsed(body([{ ...turn, endedAt: ENDED }, { ...turn, endedAt: "2026-11-21T10:00:00Z" }]));

  assert.deepEqual(usage.turns.map(({ ref }) => ref), ["n:1", "n:1#2"]);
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
  assert.equal(readGrokKind(summary({ session_kind: "fork" })), "other");
  assert.equal(readGrokKind(summary({})), "unstated");
  assert.equal(readGrokKind(summary({ session_kind: 4 })), null);
  assert.equal(readGrokKind("[]"), null);
  assert.equal(readGrokKind("{"), null);
});
