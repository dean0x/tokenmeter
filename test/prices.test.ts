import "./isolate.ts";

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { costOf, flatTotals, PRICE_ROWS, PRICE_RULE, PRICE_UNITS, priceOf } from "../src/prices.ts";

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
  // The cache-read rows already exceed the route column, so there is no charge for a remainder.
  assert.ok(Math.abs(costOf("claude", columns, rows) - 56.65) < 1e-9);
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
