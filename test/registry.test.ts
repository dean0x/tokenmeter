import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as core from "../src/core.ts";

const registry = core.PROVIDERS_REGISTRY;

test("registry role lists keep the route, subscription, scan and view order", () => {
  assert.deepEqual(core.routeIds, ["claude", "codex", "proxy", "cursor"]);
  assert.deepEqual(core.transcriptIds, ["claude", "codex"]);
  assert.deepEqual(core.statusRouteIds, ["proxy", "cursor"]);
  assert.deepEqual(core.scanIds, ["claude", "codex", "cursor"]);
  assert.deepEqual(core.viewIds, ["claude", "codex", "cursor", "gemini", "kimi", "together", "proxy_other"]);
  assert.deepEqual(core.ROUTES, core.routeIds);
  assert.deepEqual(core.SUBSCRIPTIONS, core.transcriptIds);
});

test("registry labels cover all routes and views", () => {
  const labels = Object.fromEntries(Object.entries(registry).map(([id, entry]) => [id, entry.label]));
  assert.deepEqual(labels, {
    claude: "Claude", codex: "Codex", proxy: "Proxy", cursor: "Cursor",
    gemini: "Gemini", kimi: "Kimi", together: "Together", proxy_other: "Other proxy",
  });
});

test("sample order keeps the latest Claude sample and the highest Codex sample", () => {
  assert.deepEqual(core.sampleOrder, { claude: "latest", codex: "highest" });
});

test("status route policies keep the Claude proxy root and the legacy snapshot rows", () => {
  assert.deepEqual(core.routeRoot, { proxy: "claude", cursor: "cursor", kimi: "kimi" });
  assert.deepEqual(core.snapshotRoute, { proxy: "legacy", cursor: "legacy", kimi: "extra" });
});

test("the route list excludes Cursor reads unless its flag is set", () => {
  assert.deepEqual(core.scanFlag, { claude: "always", codex: "always", cursor: "readCursor" });
  const withoutCursor = core.routeIds.filter((id) => id === "proxy" || core.scanFlag[id] === "always");
  assert.deepEqual(withoutCursor, ["claude", "codex", "proxy"]);
});

test("only the base limits and their switches are in the registry", () => {
  assert.deepEqual(core.limitIds, ["claude", "codex", "gemini"]);
  assert.deepEqual(core.switchKeys, ["app_server", "gemini_limits"]);
  assert.deepEqual(core.refreshableIds, ["gemini"]);
  assert.equal(registry.kimi.limits, null);
  assert.equal(registry.cursor.limits, null);
});

test("legacy limits keep their sources, week pools and reset bounds", () => {
  const eightDays = 8 * 24 * 60 * 60_000;
  const claude = registry.claude.limits;
  const codex = registry.codex.limits;
  const week = { key: "week", maxAheadMs: eightDays, unit: "percent" };
  const poolWindow = { pool: "main", window: "week" };
  assert.deepEqual(claude, {
    source: "record", intervalMs: 60_000, staleAfterMs: eightDays, poolWindow,
    pools: [{ id: "main", windows: [{ key: "five_hour", maxAheadMs: eightDays, unit: "percent" }, week] }],
  });
  assert.deepEqual(codex, {
    source: "codex", switchKey: "app_server", intervalMs: 60_000, staleAfterMs: eightDays, poolWindow,
    pools: [{ id: "main", windows: [{ key: "five_hour", maxAheadMs: 305 * 60_000, unit: "percent" }, week] }],
  });
});

test("Gemini limits use both percent pools with a five-minute interval", () => {
  const windows = [
    { key: "five_hour", maxAheadMs: 305 * 60_000, unit: "percent" },
    { key: "week", maxAheadMs: 8 * 24 * 60 * 60_000, unit: "percent" },
  ];
  assert.deepEqual(registry.gemini.limits, {
    source: "provider", switchKey: "gemini_limits", intervalMs: 300_000, staleAfterMs: 600_000,
    pools: [{ id: "gemini", windows }, { id: "claude_gpt", windows }],
    poolWindow: { pool: "gemini", window: "week" },
  });
});

test("estimate policy keeps transcript tokens and Kimi relay tokens separate from Gemini limits", () => {
  const bases = Object.fromEntries(Object.entries(registry).map(([id, entry]) => [id, entry.estimateBasis]));
  assert.deepEqual(bases, {
    claude: "tokens", codex: "tokens", proxy: "none", cursor: "none",
    gemini: "pct_delta", kimi: "tokens", together: "none", proxy_other: "none",
  });
});

test("provider classification keeps the proxy model rules and direct routes", () => {
  const cases = [
    ["proxy", "vendor/GeMiNi-3-pro-preview", "gemini"],
    ["proxy", "K3.1-pro", "kimi"],
    ["proxy", "KIMI-k3.1-pro", "kimi"],
    ["proxy", "MOONSHOT-v1", "kimi"],
    ["proxy", "moonshotai/Kimi-K3.1-Pro", "together"],
    ["proxy", "other", "proxy_other"],
    ["codex", "gpt-gemini", "codex"],
    ["claude", "vendor/gemini", "claude"],
    ["cursor", "kimi", "cursor"],
  ] as const;
  assert.deepEqual(cases.map(([route, model]) => core.providerOf(route, model)), cases.map(([, , id]) => id));
});

test("a lock conflict hint applies to all commands", () => {
  assert.equal(core.errorRecord("lock_held").hint, "Another tokenmeter process holds the lock. Nothing was changed.");
});

test("core has no module dependencies", () => {
  const source = readFileSync(new URL("../src/core.ts", import.meta.url), "utf8");
  assert.equal(/\b(?:import|require)\b|\bexport\s*(?:\*|\{)/.test(source), false, "core declares a module dependency");
});
