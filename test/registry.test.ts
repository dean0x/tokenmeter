import "./isolate.ts";

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as core from "../src/core.ts";
import { cursorAdapter } from "../src/cursor-limits.ts";
import { grokAdapter } from "../src/grok-limits.ts";
import { READ_ROUTES, TRANSCRIPT_READ_ROUTES } from "../src/days.ts";
import { providerAdapters } from "../src/providers.ts";
import { PROVIDER_IDS } from "../src/rolling.ts";
import { isSubscriptionRoute } from "../src/store.ts";
import { parseEstimateInput } from "../src/tasks.ts";
import { installSuiteGuard } from "./helpers.ts";

installSuiteGuard();
const registry = core.PROVIDERS_REGISTRY;

test("registry role lists keep the route, subscription, scan and view order", () => {
  assert.deepEqual(core.routeIds, ["claude", "codex", "proxy", "cursor", "kimi", "devin"]);
  assert.deepEqual(core.transcriptIds, ["claude", "codex"]);
  assert.deepEqual(core.statusRouteIds, ["proxy", "cursor", "kimi", "devin"]);
  assert.deepEqual(core.scanIds, ["claude", "codex", "cursor", "kimi", "devin"]);
  assert.deepEqual(core.viewIds, ["claude", "codex", "cursor", "gemini", "kimi", "devin", "grok", "together", "proxy_other"]);
  assert.equal(core.ROUTES, core.routeIds);
  assert.equal(core.SUBSCRIPTIONS, core.transcriptIds);
});

test("rolling views use the registry view list", () => {
  assert.equal(PROVIDER_IDS, core.viewIds);
});

test("estimate input accepts every registry ID and rejects an inherited key", () => {
  for (const subscription of Object.keys(registry)) {
    const parsed = parseEstimateInput(JSON.stringify({ subscription, items: [] }));
    assert.deepEqual(parsed, core.ok({ subscription, items: [], refused: 0, featuresRefused: 0 }), subscription);
  }
  assert.deepEqual(parseEstimateInput('{"subscription":"constructor","items":[]}'), core.err(core.errorRecord("usage_error")));
});

test("day read lists keep transcript and proxy routes before optional scans", () => {
  assert.deepEqual(TRANSCRIPT_READ_ROUTES, ["claude", "codex", "proxy"]);
  assert.deepEqual(READ_ROUTES, core.routeIds);
});

test("the subscription check accepts only transcript roles", () => {
  for (const [id, entry] of Object.entries(registry)) {
    assert.equal(isSubscriptionRoute(id), entry.roles.transcript, id);
  }
  assert.equal(isSubscriptionRoute("constructor"), false);
});

test("registry labels cover all routes and views", () => {
  const labels = Object.fromEntries(Object.entries(registry).map(([id, entry]) => [id, entry.label]));
  assert.deepEqual(labels, {
    claude: "Claude", codex: "Codex", proxy: "Proxy", cursor: "Cursor",
    gemini: "Gemini", kimi: "Kimi", devin: "Devin", grok: "Grok", together: "Together", proxy_other: "Other proxy",
  });
});

test("sample order keeps the latest Claude sample and the highest Codex sample", () => {
  assert.deepEqual(core.sampleOrder, { claude: "latest", codex: "highest" });
});

test("status route policies keep the Claude proxy root and the legacy snapshot rows", () => {
  assert.deepEqual(core.routeRoot, { proxy: "claude", cursor: "cursor", kimi: "kimi", devin: "devin" });
  assert.deepEqual(core.snapshotRoute, { proxy: "legacy", cursor: "legacy", kimi: "extra", devin: "none" });
});

test("the scan policy requires a flag for Cursor and Devin", () => {
  assert.deepEqual(core.scanFlag, { claude: "always", codex: "always", cursor: "readCursor", kimi: "always", devin: "readDevin" });
});

test("Cursor joins the limit registry before Gemini and Kimi", () => {
  assert.deepEqual(core.limitIds, ["claude", "codex", "cursor", "gemini", "kimi", "grok"]);
  assert.deepEqual(core.switchKeys, ["app_server", "cursor_limits", "gemini_limits", "kimi_limits", "grok_limits"]);
  assert.deepEqual(core.refreshableIds, ["cursor", "gemini", "kimi", "grok"]);
});

test("Cursor limits offer included percent and monthly spend windows", () => {
  const week = { key: "week", maxAheadMs: 8 * 24 * 60 * 60_000, unit: "percent" };
  const month = { key: "month", maxAheadMs: 31 * 24 * 60 * 60_000 + 300_000, unit: "percent" };
  assert.deepEqual(registry.cursor.limits, {
    source: "provider", switchKey: "cursor_limits", intervalMs: 300_000, staleAfterMs: 600_000,
    pools: [
      { id: "included", windows: [week, month] },
      { id: "spend", windows: [{ ...month, unit: "usd" }] },
    ],
    poolWindow: { pool: "included", window: "month" },
  });
});

test("the refresh registry uses the Cursor adapter for Cursor", () => {
  assert.equal(Object.entries(providerAdapters).find(([id]) => id === "cursor")?.[1], cursorAdapter);
});

test("Kimi limits offer percent windows and use the main week for the pool", () => {
  const month = { key: "month", maxAheadMs: 31 * 24 * 60 * 60_000 + 300_000, unit: "percent" };
  assert.deepEqual(registry.kimi.limits, {
    source: "provider", switchKey: "kimi_limits", intervalMs: 300_000, staleAfterMs: 600_000,
    pools: [
      { id: "main", windows: [
        { key: "five_hour", maxAheadMs: 305 * 60_000, unit: "percent" },
        { key: "week", maxAheadMs: 8 * 24 * 60 * 60_000, unit: "percent" }, month,
      ] },
      { id: "code", windows: [month] },
    ],
    poolWindow: { pool: "main", window: "week" },
  });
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

test("Gemini limits include the other pool and use a five-minute interval", () => {
  const windows = [
    { key: "five_hour", maxAheadMs: 305 * 60_000, unit: "percent" },
    { key: "week", maxAheadMs: 8 * 24 * 60 * 60_000, unit: "percent" },
  ];
  assert.deepEqual(registry.gemini.limits, {
    source: "provider", switchKey: "gemini_limits", intervalMs: 300_000, staleAfterMs: 600_000,
    pools: [{ id: "gemini", windows }, { id: "claude_gpt", windows }, { id: "other", windows }],
    poolWindow: { pool: "gemini", window: "week" },
  });
});

test("estimate policy keeps transcript tokens and Kimi relay tokens separate from Gemini limits", () => {
  const bases = Object.fromEntries(Object.entries(registry).map(([id, entry]) => [id, entry.estimateBasis]));
  assert.deepEqual(bases, {
    claude: "tokens", codex: "tokens", proxy: "none", cursor: "none",
    gemini: "pct_delta", kimi: "tokens", devin: "none", grok: "none", together: "none", proxy_other: "none",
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

test("Grok sits after Devin and before Together, with a limit entry and no estimate basis", () => {
  const ids = Object.keys(registry);
  assert.deepEqual(ids.slice(ids.indexOf("devin"), ids.indexOf("together") + 1), ["devin", "grok", "together"]);
  assert.deepEqual(registry.grok, {
    label: "Grok",
    roles: { route: false, transcript: false, view: true, scan: false },
    limits: {
      source: "provider", switchKey: "grok_limits", intervalMs: 3_600_000, staleAfterMs: 7_200_000,
      pools: [{ id: "main", windows: [
        { key: "week", maxAheadMs: 8 * 24 * 60 * 60_000, unit: "percent" },
        { key: "month", maxAheadMs: 31 * 24 * 60 * 60_000 + 300_000, unit: "percent" },
      ] }],
      poolWindow: { pool: "main", window: "week" },
    },
    estimateBasis: "none",
  });
});

test("Grok is the last limit provider, has its switch and has its reader", () => {
  assert.equal(core.limitIds.at(-1), "grok");
  assert.equal(core.refreshableIds.at(-1), "grok");
  assert.equal(core.switchKeys.at(-1), "grok_limits");
  assert.equal(providerAdapters.grok, grokAdapter);
});
