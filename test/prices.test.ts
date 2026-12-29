import "./isolate.ts";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { TokenRecord } from "../src/core.ts";
import {
  CODEX_CREDITS_PER_USD, COST_PRICE_READ_ON, COST_PRICE_RULE, costOf, flatTotals, PRICE_ROWS, PRICE_RULE,
  PRICE_UNITS, priceOf, USD_ONLY_ROWS, usdOf,
} from "../src/prices.ts";

const EXPECTED_DIGESTS: Readonly<Record<number, string>> = {
  1: "c6a87a3e791c8345b8f642e9832854d8ffa570119bb6a13eea80aba3d7219863",
};

test("the price rows have unique names and valid rates", () => {
  for (const rows of Object.values(PRICE_ROWS)) {
    assert.ok(rows.length > 0, "the price table is empty");
    assert.equal(new Set(rows.map(([name]) => name)).size, rows.length);
    for (const [name, input, cacheRead, output] of rows) {
      assert.ok([input, cacheRead, output].every((rate) => Number.isFinite(rate) && rate > 0), name);
      assert.ok(cacheRead < input, name);
      assert.ok(output === input * 5 || output === input * 6, name);
    }
  }
});

test("the price rows and units match the digest for this rule", () => {
  const weights = Object.entries(PRICE_ROWS).map(([route, rows]) =>
    rows.map(([name]) => priceOf(route, name)?.rates));
  const digest = createHash("sha256").update(JSON.stringify([PRICE_UNITS, PRICE_ROWS, weights])).digest("hex");
  assert.equal(digest, EXPECTED_DIGESTS[PRICE_RULE]);
});

test("the reference input costs one weighted token on both routes", () => {
  assert.equal(priceOf("claude", "other")?.rates.input, 1);
  assert.equal(priceOf("codex", "other")?.rates.input, 1);
});

test("a listed family keeps its rates after removal of a vendor prefix or date suffix", () => {
  assert.deepEqual(priceOf("claude", "vendor/Claude-Fable-5-2-20261225"), {
    kind: "listed", model: "claude-fable-5-2",
    rates: { input: 2, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.05, output: 10 },
  });
  assert.deepEqual(priceOf("codex", "openai/gpt-6.3-astra-20261225"), {
    kind: "listed", model: "gpt-6.3-astra",
    rates: { input: 4, cacheWrite5m: 4, cacheWrite1h: 4, cacheRead: 0.2, output: 20 },
  });
});

test("an unlisted version takes the newest eligible model of its line with a mark", () => {
  for (const [route, name, want] of [
    ["claude", "claude-opus-5-7", "claude-opus-5-6"],
    ["claude", "claude-opus-3", "claude-opus-4"],
    ["claude", "claude-opus-4-2", "claude-opus-4-1"],
    ["claude", "claude-opus", "claude-opus-5-6"],
    ["codex", "gpt-6.4-astra", "gpt-6.3-astra"],
    ["codex", "gpt-6.1-astra", "gpt-6-astra"],
  ] as const) {
    const price = priceOf(route, name);
    assert.equal(price?.kind, "nearest", name);
    assert.equal(price?.model, want, name);
    assert.deepEqual(price?.rates, priceOf(route, want)?.rates, name);
  }
});

test("Bedrock and Vertex names take the price of their line and version with a mark", () => {
  for (const name of ["us.anthropic.claude-opus-4-5-20251101-v1:0", "claude-opus-4-5@20251101"]) {
    const price = priceOf("claude", name);
    assert.equal(price?.kind, "nearest", name);
    assert.equal(price?.model, "claude-opus-4-5", name);
  }
});

test("unusable names and models from another route take the reference price with a mark", () => {
  for (const name of ["constructor", "other", "", "claude-opus-sonnet-5", "claude-opus-astra-5", "x".repeat(64),
    `claude-opus-${"x".repeat(54)}`, "opus", "gpt-6.3-astra"]) {
    assert.equal(priceOf("claude", name)?.kind, "reference", name);
    assert.equal(priceOf("claude", name)?.model, "claude-opus-5-6", name);
  }
  for (const name of ["gpt-5-codex", "claude-fable-5-2"]) {
    assert.equal(priceOf("codex", name)?.kind, "reference", name);
    assert.equal(priceOf("codex", name)?.model, "gpt-6.2-sol", name);
  }
});

test("cost adds priced rows and charges the reference rate only for the rest", () => {
  const rows = new Map([["claude-fable-5-2", [10, 1, 1, 4, 1]], ["claude-sonnet-5-6", [3, 0, 0, 8, 0]]]);
  const columns = [20, 2, 1, 10, 3];
  // The cache-read rows exceed the route column. Price that whole column at the reference rate.
  assert.equal(costOf("claude", columns, rows), 56.75);
  assert.equal(costOf("codex", [10, 1, 1, 20, 1]), 18);
});

test("cost uses the family name as given, even if it ends in a date", () => {
  const columns = [40, 0, 0, 0, 0];
  const longFamily = `claude-haiku-5-5-${"a".repeat(44)}-2025`;
  assert.equal(costOf("claude", columns, new Map([[longFamily, columns]])), 40);
  assert.equal(costOf("claude", columns, new Map([["claude-haiku-5-5-2025", columns]])), 1);
});

test("cost does not change when a writer and reader give rows in different orders", () => {
  const rows = new Map([["claude-fable-5-2", [0, 0, 0, 0, 2 ** 51]],
    ["claude-opus-5-6", [2, 0, 0, 0, 0]], ["claude-haiku-5-5", [80, 0, 0, 0, 0]]]);
  const columns = [82, 0, 0, 0, 2 ** 51];
  assert.equal(costOf("claude", columns, new Map([...rows].reverse())), costOf("claude", columns, rows));
});

test("a flat route ignores model rows and keeps the existing weights with no mark", () => {
  const columns = [10, 8, 5, 100, 2];
  assert.deepEqual(flatTotals(columns), { input: 10, cacheWrite5m: 8, cacheWrite1h: 5, cacheRead: 100, output: 2, weighted: 50 });
  for (const route of ["kimi", "proxy", "cursor", "devin", "gemini", "together"]) {
    assert.equal(priceOf(route, "claude-fable-5-2"), null, route);
    assert.equal(costOf(route, columns, new Map([["claude-fable-5-2", columns]])), 50, route);
  }
});

// USD per million tokens: input, 5-minute write, 1-hour write, cache read, output.
type Rates = readonly [number, number, number, number, number];

const CLAUDE_USD: readonly (readonly [string, Rates])[] = [
  ["claude-fable-5-2", [8, 10, 16, 0.20, 40]],
  ["claude-fable-5-1", [10, 12.50, 20, 0.25, 50]],
  ["claude-fable-5", [10, 12.50, 20, 1, 50]],
  ["claude-mythos-5-2", [8, 10, 16, 0.20, 40]],
  ["claude-mythos-5-1", [10, 12.50, 20, 0.25, 50]],
  ["claude-mythos-5", [10, 12.50, 20, 1, 50]],
  ["claude-opus-5-6", [4, 5, 8, 0.20, 20]],
  ["claude-opus-5-5", [4, 5, 8, 0.20, 20]],
  ["claude-opus-5", [5, 6.25, 10, 0.50, 25]],
  ["claude-opus-4-8", [5, 6.25, 10, 0.50, 25]],
  ["claude-opus-4-7", [5, 6.25, 10, 0.50, 25]],
  ["claude-opus-4-6", [5, 6.25, 10, 0.50, 25]],
  ["claude-opus-4-5", [5, 6.25, 10, 0.50, 25]],
  ["claude-opus-4-1", [15, 18.75, 30, 1.50, 75]],
  ["claude-opus-4", [15, 18.75, 30, 1.50, 75]],
  ["claude-sonnet-5-6", [2, 2.50, 4, 0.10, 10]],
  ["claude-sonnet-5-5", [2, 2.50, 4, 0.10, 10]],
  ["claude-sonnet-5", [2, 2.50, 4, 0.20, 10]],
  ["claude-sonnet-4-6", [3, 3.75, 6, 0.30, 15]],
  ["claude-sonnet-4-5", [3, 3.75, 6, 0.30, 15]],
  ["claude-sonnet-4", [3, 3.75, 6, 0.30, 15]],
  ["claude-haiku-5-5", [0.10, 0.125, 0.20, 0.01, 0.50]],
  ["claude-haiku-4-5", [1, 1.25, 2, 0.10, 5]],
];

// Short rates, then the rates of a request above 272,000 input tokens. gpt-5.5 has no write price.
const OPENAI_USD: readonly (readonly [string, Rates, Rates])[] = [
  ["gpt-6.3-astra", [8, 10, 10, 0.40, 40], [16, 20, 20, 0.80, 60]],
  ["gpt-6.2-astra", [8, 10, 10, 0.40, 40], [16, 20, 20, 0.80, 60]],
  ["gpt-6-astra", [10, 12.50, 12.50, 1, 50], [20, 25, 25, 2, 75]],
  ["gpt-6.2-sol", [2, 2.50, 2.50, 0.10, 10], [4, 5, 5, 0.20, 15]],
  ["gpt-6.1-sol", [2, 2.50, 2.50, 0.10, 10], [4, 5, 5, 0.20, 15]],
  ["gpt-6-sol", [2, 2.50, 2.50, 0.20, 10], [4, 5, 5, 0.40, 15]],
  ["gpt-5.6-sol", [5, 6.25, 6.25, 0.50, 30], [10, 12.50, 12.50, 1, 45]],
  ["gpt-6.1-terra", [1, 1.25, 1.25, 0.05, 5], [2, 2.50, 2.50, 0.10, 7.50]],
  ["gpt-5.6-terra", [2, 2.50, 2.50, 0.20, 12], [4, 5, 5, 0.40, 18]],
  ["gpt-6-luna", [0.10, 0.125, 0.125, 0.01, 0.50], [0.20, 0.25, 0.25, 0.02, 0.75]],
  ["gpt-5.6-luna", [0.20, 0.25, 0.25, 0.02, 1.20], [0.40, 0.50, 0.50, 0.04, 1.80]],
  ["gpt-5.5", [5, 5, 5, 0.50, 30], [10, 10, 10, 1, 45]],
];

function request(input: number, cacheWrite5m: number, cacheWrite1h: number, cacheRead: number, output: number): TokenRecord {
  return { input, cacheWrite5m, cacheWrite1h, cacheRead, output };
}

const SMALL = request(1000, 2000, 3000, 4000, 5000);
const LARGE = request(100_000, 200_000, 3000, 4000, 5000);

function assertUsd(model: string, tokens: TokenRecord, rates: Rates): void {
  const want = (tokens.input * rates[0] + tokens.cacheWrite5m * rates[1] + tokens.cacheWrite1h * rates[2] +
    tokens.cacheRead * rates[3] + tokens.output * rates[4]) / 1_000_000;
  const got = usdOf(model, tokens);
  assert.ok(got !== null && Math.abs(got - want) <= want * 1e-12, `${model}: got ${got}, want ${want}`);
}

test("each listed Claude model costs its list price, with a long price for Haiku 5.5 only", () => {
  assert.deepEqual(CLAUDE_USD.map(([name]) => name), PRICE_ROWS.claude.map(([name]) => name));
  for (const [model, rates] of CLAUDE_USD) {
    assertUsd(model, SMALL, rates);
    assertUsd(model, LARGE, model === "claude-haiku-5-5" ? [0.50, 0.625, 1, 0.05, 2.50] : rates);
  }
});

test("each GPT model costs its list price, with the long price above 272,000 input tokens", () => {
  assert.deepEqual(OPENAI_USD.map(([name]) => name), [...PRICE_ROWS.codex, ...USD_ONLY_ROWS].map(([name]) => name));
  for (const [model, short, long] of OPENAI_USD) {
    assertUsd(model, SMALL, short);
    assertUsd(model, LARGE, long);
  }
});

test("Haiku 5.5 takes the long price only above 100,000 prompt tokens, cache tokens included", () => {
  assertUsd("claude-haiku-5-5", request(40_000, 20_000, 10_000, 30_000, 1000), [0.10, 0.125, 0.20, 0.01, 0.50]);
  assertUsd("claude-haiku-5-5", request(40_001, 20_000, 10_000, 30_000, 1000), [0.50, 0.625, 1, 0.05, 2.50]);
  // Output is not a part of the prompt.
  assertUsd("claude-haiku-5-5", request(100_000, 0, 0, 0, 900_000), [0.10, 0.125, 0.20, 0.01, 0.50]);
});

test("a GPT model takes the long price only above 272,000 input tokens, cache tokens included", () => {
  for (const [model, short, long] of OPENAI_USD) {
    assertUsd(model, request(100_000, 60_000, 40_000, 72_000, 10_000), short);
    assertUsd(model, request(100_001, 60_000, 40_000, 72_000, 10_000), long);
    assertUsd(model, request(272_000, 0, 0, 0, 900_000), short);
  }
});

test("the price of a request comes from the model name, whatever log holds it", () => {
  // A GPT model in a Claude log and a Claude model in a Codex log, each with a vendor prefix or a date.
  assertUsd("openai/GPT-6.2-Sol-20261225", SMALL, [2, 2.50, 2.50, 0.10, 10]);
  assertUsd("vendor/Claude-Sonnet-5-6-20261225", SMALL, [2, 2.50, 4, 0.10, 10]);
});

test("an unlisted model has no dollar price, never 0 and never the price of another model", () => {
  for (const name of ["", "other", "constructor", "gpt-5-codex", "codex-auto-review", "gpt-5.5-pro",
    "claude-opus-5-7", "claude-opus", "claude-opus-4-5@20251101",
    "us.anthropic.claude-opus-4-5-20251101-v1:0", "x".repeat(100)]) {
    assert.equal(usdOf(name, SMALL), null, name);
    assert.equal(usdOf(name, request(0, 0, 0, 0, 0)), null, name);
  }
});

const EXPECTED_COST_DIGESTS: Readonly<Record<number, string>> = {
  1: "dad3567eea2d507a52379c29206e4020b7568d1601514f296c56c6c43d602234",
};

test("the dollar prices and their steps match the digest for this rule", () => {
  const probes = [100_000, 100_001, 272_000, 272_001].map((prompt) => request(prompt - 6000, 1000, 2000, 3000, 4000));
  const names = [...PRICE_ROWS.claude, ...PRICE_ROWS.codex, ...USD_ONLY_ROWS].map(([name]) => name);
  const prices = names.map((name) => [name, probes.map((probe) => usdOf(name, probe))]);
  const digest = createHash("sha256").update(JSON.stringify([CODEX_CREDITS_PER_USD, USD_ONLY_ROWS, prices])).digest("hex");
  assert.equal(digest, EXPECTED_COST_DIGESTS[COST_PRICE_RULE]);
  assert.match(COST_PRICE_READ_ON, /^\d{4}-\d{2}-\d{2}$/);
});
