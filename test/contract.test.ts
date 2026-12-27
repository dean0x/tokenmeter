import "./isolate.ts";

import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { runCli } from "../src/cli.ts";
import { DEFAULT_BUDGET } from "../src/collect.ts";
import { writeAppServerSetting, writeSwitch } from "../src/config.ts";
import { asRow, ok, PROVIDERS_REGISTRY, SCHEMA_ID } from "../src/core.ts";
import { createCursorAdapter } from "../src/cursor-limits.ts";
import { defaultDeps, type FsDeps } from "../src/fsafe.ts";
import type { HttpsRequest } from "../src/https.ts";
import { readHud } from "../src/hud.ts";
import { createKimiAdapter } from "../src/kimi-limits.ts";
import type { ProviderAdapter, ProviderWindow } from "../src/limits-store.ts";
import { parseStatusline, recordStatuslineQuota, storeAppServerReading } from "../src/quota.ts";
import { refresh } from "../src/refresh.ts";
import { writeFakeAgy } from "./fixtures/fake-agy.mjs";
import { installSuiteGuard, makeSandbox, type Sandbox } from "./helpers.ts";

installSuiteGuard();

const NOW = Date.parse("2026-11-03T12:00:00Z");
const HOUR = 3_600_000;
const FIVE_RESET = NOW + 2 * HOUR;
const WEEK_RESET = NOW + 72 * HOUR;
const BIN = join(import.meta.dirname, "..", "bin", "tokenmeter.js");
const DEPS: FsDeps = { ...defaultDeps(), nowMs: () => NOW };

function agyReply(remaining: number) {
  return { status: "SUCCESS", num_turns: 0,
    usage: { input_tokens: 0, output_tokens: 0, thinking_tokens: 0, cache_read_tokens: 0, total_tokens: 0 },
    command: { name: "usage", data: { groups: ["Gemini Models", "Claude/GPT Models"].map((name) => ({ name, buckets:
      ([["five_hour", FIVE_RESET], ["weekly", WEEK_RESET]] as const).map(([window, reset]) => ({ window,
        remaining_fraction: remaining, reset_time: new Date(reset).toISOString().replace(".000Z", "Z") })),
    })) } },
  };
}

async function runBytes(box: Sandbox, args: readonly string[], input?: string): Promise<string> {
  const stdout: string[] = [];
  const code = await runCli(args, { stdin: Readable.from(input === undefined ? [] : [input]), stdout: { write: (text) => stdout.push(text) },
    stderr: { write: () => assert.fail("Unexpected diagnostic") }, env: box.env, homeDir: box.home, platform: "linux",
    deps: DEPS, zone: { offsetMs: () => 0 }, locale: "en-US", budget: DEFAULT_BUDGET });
  assert.equal(code, 0, args[0]);
  return stdout.join("");
}

async function run(box: Sandbox, args: readonly string[]): Promise<unknown> {
  return JSON.parse(await runBytes(box, args));
}

function hud(env: NodeJS.ProcessEnv) {
  const data = readHud(BIN, () => assert.fail("The fixed schedule is not due"), { env, deps: DEPS });
  return { schema: SCHEMA_ID, ok: true, data };
}

// Keep all bytes except the date of the price source check.
function stablePriceReadDate(text: string): string {
  return text.replace(/("prices":\s*\{\s*"rule":\s*\d+,\s*"read_at":\s*)"\d{4}-\d{2}-\d{2}"/, '$1"<price-read-date>"');
}

function assertGolden(name: string, reply: unknown): void {
  const path = join(import.meta.dirname, "fixtures", "contract", `${name}.json`);
  const text = `${JSON.stringify(reply, null, 2)}\n`;
  const actual = name.startsWith("status-") ? stablePriceReadDate(text) : text;
  if (process.env.TOKENMETER_UPDATE_CONTRACT === "1") writeFileSync(path, actual);
  assert.ok(existsSync(path), `Missing contract fixture: ${name}`);
  assert.ok(actual === readFileSync(path, "utf8"), `${name} changed`);
}

function seedLegacy(dataDir: string): void {
  const quota = parseStatusline(JSON.stringify({ rate_limits: {
    five_hour: { used_percentage: 12, resets_at: FIVE_RESET / 1_000 },
    seven_day: { used_percentage: 36, resets_at: WEEK_RESET / 1_000 },
  } }), NOW);
  assert.ok(quota.ok);
  assert.ok(recordStatuslineQuota(dataDir, quota.value, NOW, DEPS).ok);
  assert.ok(storeAppServerReading(dataDir, [
    { window: "five_hour", at: NOW, usedPercent: 18, resetsAt: FIVE_RESET, reached: false },
    { window: "week", at: NOW, usedPercent: 42, resetsAt: WEEK_RESET, reached: false },
  ], DEPS).ok);
}

test("TP-83: status and HUD producer replies match the fixed-clock fixtures", { skip: process.platform === "win32" }, async (t) => {
  const box = makeSandbox(t);
  const env = { ...box.env, PATH: box.path("bin") };
  const path = box.path("agy-replies.json");
  writeFakeAgy(env.PATH, "reply", "parent");
  mkdirSync(box.dataDir, { mode: 0o700 });
  assert.ok(writeAppServerSetting(box.dataDir, "off", DEPS).ok);
  assert.ok(writeSwitch(box.dataDir, "gemini_limits", "on", DEPS).ok);
  for (const [at, fraction] of [[NOW - 600_000, 0.875], [NOW, 0.75]] as const) {
    writeFileSync(path, JSON.stringify({ version: "agy 1.5.22\n", usage: JSON.stringify(agyReply(fraction)) }), { mode: 0o600 });
    assert.ok((await refresh(box.dataDir, { homeDir: box.home, env }, { ...DEPS, nowMs: () => at })).ok);
  }

  const noCodex = hud(env);
  assert.equal(noCodex.data.codex, null);
  assert.equal(noCodex.data.providers.find(({ id }) => id === "gemini")?.windows.length, 4);
  seedLegacy(box.dataDir);
  const withCodex = hud(env);
  assert.equal(withCodex.data.codex?.windows.length, 2);
  await run(box, ["collect"]);
  const status = await run(box, ["status", "--week-start", "mon"]);
  const limits = asRow(asRow(status)?.data)?.limits;
  assert.ok(Array.isArray(limits));
  for (const id of ["claude", "codex"]) {
    const row = asRow(limits.find((entry: unknown) => asRow(entry)?.id === id));
    assert.equal(row?.has_limit, true, id);
    assert.ok(asRow(row?.five_hour) !== null && asRow(row?.seven_day) !== null, id);
  }
  const gemini = asRow(limits.find((entry: unknown) => asRow(entry)?.id === "gemini"));
  const windows = gemini?.windows;
  assert.ok(Array.isArray(windows));
  assert.deepEqual(windows.map((window: unknown) => asRow(asRow(window)?.forecast)?.basis), Array(4).fill("two samples"));

  assertGolden("status-providers", status);
  assertGolden("hud-providers", withCodex);
  assertGolden("hud-codex-null", noCodex);
});

function seedKimiSignIn(box: Sandbox): void {
  const dir = join(box.home, ".kimi-code", "credentials");
  mkdirSync(dir, { mode: 0o700, recursive: true });
  writeFileSync(join(dir, "kimi-code.json"), JSON.stringify({
    access_token: randomUUID(), expires_at: FIVE_RESET / 1_000,
  }), { mode: 0o600 });
}

const kimiTransport: HttpsRequest = (_options, respond) => ({
  on() {},
  destroy() {},
  end() {
    const window = (used_ratio: number, reset: number) => ({ used_ratio, reset_time: new Date(reset).toISOString() });
    const body = { usages: {
      limit_5h: window(0.25, FIVE_RESET),
      limit_7d: window(0.5, WEEK_RESET),
      limit_month_total: window(0.75, NOW + 28 * 24 * HOUR),
      limit_month_code: window(1, NOW + 28 * 24 * HOUR),
    } };
    respond(Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      statusCode: 200, headers: { "content-type": "application/json" },
    }));
  },
});

const GEMINI_WINDOWS: readonly ProviderWindow[] = ["gemini", "claude_gpt", "other"].flatMap((pool) =>
  ([["five_hour", FIVE_RESET], ["week", WEEK_RESET]] as const).map(([window, resets_at]) => ({
    pool, window, resets_at, unit: "percent", pct: 100, over: false, at: NOW,
  })));

const KIMI_WINDOWS = [["main", "five_hour"], ["main", "week"], ["main", "month"], ["code", "month"]];

const CURSOR_REPLIES: ReadonlyMap<string, unknown> = new Map<string, unknown>([
  ["/aiserver.v1.DashboardService/GetCurrentPeriodUsage", {
    billingCycleEnd: NOW + 20 * 24 * HOUR, planUsage: { totalPercentUsed: 42.5 },
    spendLimitUsage: { individualUsed: "1234", individualLimit: "5000" },
  }],
  ["/aiserver.v1.DashboardService/GetPlanInfo", { planInfo: { includedUsagePeriod: "MONTHLY" } }],
  ["/aiserver.v1.DashboardService/GetHardLimit", {}],
]);

const cursorTransport: HttpsRequest = (options, respond) => ({
  on() {},
  destroy() {},
  end() {
    const reply = CURSOR_REPLIES.get(options.path ?? "");
    assert.ok(reply !== undefined, "Unexpected Cursor request path");
    respond(Object.assign(Readable.from([Buffer.from(JSON.stringify(reply))]), {
      statusCode: 200, headers: { "content-type": "application/json" },
    }));
  },
});

const GROK_ADAPTER: ProviderAdapter = {
  holdKey: () => assert.fail("A first refresh has no hold"),
  readLimits: async () => ok({ plan: "other", windows: [{
    pool: "main", window: "month", unit: "percent", pct: 41.5, over: false, at: NOW, resets_at: NOW + 12 * 24 * HOUR,
  }] }),
};

async function seedProviderContract(box: Sandbox, cursorOn: boolean, grok?: ProviderAdapter) {
  const env = { ...box.env, PATH: box.path("no-bin") };
  mkdirSync(box.dataDir, { mode: 0o700 });
  seedKimiSignIn(box);
  assert.ok(writeAppServerSetting(box.dataDir, "off", DEPS).ok);
  for (const { switchKey } of [PROVIDERS_REGISTRY.gemini.limits, PROVIDERS_REGISTRY.kimi.limits]) {
    assert.ok(writeSwitch(box.dataDir, switchKey, "on", DEPS).ok);
  }
  if (cursorOn) assert.ok(writeSwitch(box.dataDir, PROVIDERS_REGISTRY.cursor.limits.switchKey, "on", DEPS).ok);
  const payload = Buffer.from(JSON.stringify({ exp: FIVE_RESET / 1_000 })).toString("base64url");
  const adapters = { kimi: createKimiAdapter(kimiTransport), gemini: {
    holdKey: () => assert.fail("A first refresh has no hold"),
    readLimits: async () => ok({ plan: "other" as const, windows: GEMINI_WINDOWS }),
  }, cursor: createCursorAdapter({
    platform: "darwin", transport: cursorTransport,
    keychain: async () => cursorOn ? ok(`test-only.${payload}.not-a-signature`) : assert.fail("Cursor is off"),
  }), ...(grok === undefined ? {} : { grok }) };
  assert.ok((await refresh(box.dataDir, { homeDir: box.home, env, adapters }, DEPS)).ok);
  seedLegacy(box.dataDir);
  return env;
}

test("TP-83 and TP-37: Kimi windows match the reply fixtures and the full HUD fits below 8 KiB", async (t) => {
  const box = makeSandbox(t);
  const env = await seedProviderContract(box, false);
  const hudReply = hud(env);
  assert.deepEqual(hudReply.data.providers.map(({ windows }) => windows.length), [2, 0, 6, 4]);
  assert.ok(Buffer.byteLength(`${JSON.stringify(hudReply)}\n`) < 8 * 1024);
  const kimiHud = hudReply.data.providers.find(({ id }) => id === "kimi");
  assert.equal(kimiHud?.state, "known");
  assert.deepEqual(kimiHud?.windows.map(({ pool, window }) => [pool, window]), KIMI_WINDOWS);
  assert.deepEqual(kimiHud?.windows.filter(({ window }) => window === "month").map(({ window_minutes }) => window_minutes), [null, null]);

  await run(box, ["collect"]);
  const status = await run(box, ["status", "--week-start", "mon"]);
  const limits = asRow(asRow(status)?.data)?.limits;
  assert.ok(Array.isArray(limits));
  const kimiStatus = asRow(limits.find((entry: unknown) => asRow(entry)?.id === "kimi"));
  assert.equal(kimiStatus?.state, "known");
  assert.ok(Array.isArray(kimiStatus.windows));
  assert.deepEqual(kimiStatus.windows.map((entry: unknown) => [asRow(entry)?.pool, asRow(entry)?.window]), KIMI_WINDOWS);

  await t.test("status matches the enabled Kimi fixture", () => assertGolden("status-kimi", status));
  await t.test("HUD matches the enabled Kimi fixture", () => assertGolden("hud-kimi", hudReply));
});

function seedSessionLog(path: string, row: object, at: number): void {
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  writeFileSync(path, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  utimesSync(path, at / 1_000, at / 1_000);
}

test("sessions (TP-4): recent sessions from three providers match the fixed-clock fixture", async (t) => {
  const box = makeSandbox(t);
  const claude = join(box.home, ".claude", "projects", "project", "00000000-0000-0000-0000-000000000001.jsonl");
  const codex = join(box.home, ".codex", "sessions", "2026", "11", "03", "rollout-2026-11-03T11-58-00-00000000-0000-0000-0000-000000000002.jsonl");
  const kimi = join(box.home, ".kimi-code", "sessions", "wd_project_aabbccddeeff",
    "session_00000000-0000-0000-0000-000000000003", "agents", "main", "wire.jsonl");
  seedSessionLog(claude, { type: "assistant", message: { model: "claude-example", usage: {
    input_tokens: 100, cache_creation_input_tokens: 200, cache_read_input_tokens: 300,
  } } }, NOW - 300_000);
  seedSessionLog(codex, { type: "event_msg", payload: { type: "token_count", info: {
    last_token_usage: { total_tokens: 1_250 }, model_context_window: 10_000,
  } } }, NOW - 120_000);
  const kimiAt = NOW - 600_000;
  seedSessionLog(kimi, { type: "usage.record", time: kimiAt, agentId: "main", usageScope: "turn", model: "kimi-code/kimi-for-coding",
    usage: { inputOther: 50, inputCacheRead: 100, inputCacheCreation: 150, output: 200 },
  }, kimiAt);

  const reply = await run(box, ["sessions"]);
  const rows = asRow(asRow(reply)?.data)?.sessions;
  assert.ok(Array.isArray(rows));
  assert.deepEqual(rows.map((value: unknown) => [asRow(value)?.provider, asRow(value)?.tokens]),
    [["claude", 600], ["codex", 1_250], ["kimi", 300]]);
  assertGolden("sessions-basic", reply);
});

test("TP-29 and TP-30: Cursor month windows match the status and HUD fixtures", async (t) => {
  const box = makeSandbox(t);
  const env = await seedProviderContract(box, true);
  const hudReply = hud(env);
  assert.deepEqual(hudReply.data.providers.map(({ id }) => id), ["codex", "cursor", "gemini", "kimi"]);
  assert.deepEqual(hudReply.data.providers.map(({ windows }) => windows.length), [2, 2, 6, 4]);
  assert.ok(Buffer.byteLength(`${JSON.stringify(hudReply)}\n`) < 8 * 1024);

  await run(box, ["collect"]);
  const status = await run(box, ["status", "--week-start", "mon"]);
  const limits = asRow(asRow(status)?.data)?.limits;
  assert.ok(Array.isArray(limits));
  assert.deepEqual(limits.map((row: unknown) => asRow(row)?.id), ["claude", "codex", "cursor", "gemini", "kimi"]);
  const cursor = asRow(limits[2]);
  const kimi = asRow(limits[4]);
  const [cursorHud, geminiHud] = hudReply.data.providers.slice(1);
  assert.ok(cursor !== null && kimi !== null && cursorHud !== undefined && geminiHud !== undefined);
  assert.deepEqual(Object.keys(cursor).sort(), Object.keys(kimi).sort());
  assert.deepEqual(Object.keys(cursorHud).sort(), Object.keys(geminiHud).sort());
  assert.ok(Array.isArray(cursor.windows));
  for (const value of cursor.windows as unknown[]) {
    const window = asRow(value);
    assert.deepEqual([window?.source, window?.forecast, window?.forecast_reason], ["provider", null, "few_samples"]);
  }
  const expected = [["included", "month", "percent"], ["spend", "month", "usd"]];
  for (const row of [hudReply.data.providers[1], cursor]) {
    assert.equal(row?.state, "known");
    assert.equal(row?.plan, "other");
    assert.ok(Array.isArray(row.windows));
    assert.deepEqual(row.windows.map((value: unknown) => {
      const window = asRow(value);
      return [window?.pool, window?.window, window?.unit];
    }), expected);
    const spend = asRow(row.windows[1]);
    assert.deepEqual([spend?.used_cents, spend?.limit_cents, spend?.pct, spend?.over], [1234, 5000, 24.68, false]);
  }

  await t.test("status matches the enabled Cursor fixture", () => assertGolden("status-cursor", status));
  await t.test("HUD matches the enabled Cursor fixture", () => assertGolden("hud-cursor", hudReply));
});

test("a known Grok limit is the last row and matches the status and HUD fixtures", async (t) => {
  const box = makeSandbox(t);
  const env = await seedProviderContract(box, true, GROK_ADAPTER);
  const hudReply = hud(env);
  assert.deepEqual(hudReply.data.providers.map(({ id }) => id), ["codex", "cursor", "gemini", "kimi", "grok"]);
  assert.ok(Buffer.byteLength(`${JSON.stringify(hudReply)}\n`) < 8 * 1024);

  // The commands get the same empty PATH as the refresh, so they can find no real program.
  const noPrograms = { ...box, env };
  await run(noPrograms, ["collect"]);
  const status = await run(noPrograms, ["status", "--week-start", "mon"]);
  const limits = asRow(asRow(status)?.data)?.limits;
  assert.ok(Array.isArray(limits));
  assert.deepEqual(limits.map((row: unknown) => asRow(row)?.id), ["claude", "codex", "cursor", "gemini", "kimi", "grok"]);

  await t.test("status matches the Grok fixture", () => assertGolden("status-grok", status));
  await t.test("HUD matches the Grok fixture", () => assertGolden("hud-grok", hudReply));
});

function seedUsage(box: Sandbox, cursorRoot: string): readonly string[] {
  const stamp = (minutes: number) => NOW - minutes * 60_000;
  const iso = (minutes: number) => new Date(stamp(minutes)).toISOString();
  const claudeDir = join(box.home, ".claude", "projects", "project");
  const claude = join(claudeDir, "00000000-0000-0000-0000-000000000001.jsonl");
  const proxy = join(claudeDir, "00000000-0000-0000-0000-000000000002.jsonl");
  const codex = join(box.home, ".codex", "sessions", "2026", "11", "03", "rollout-2026-11-03T11-57-00-00000000-0000-0000-0000-000000000003.jsonl");
  const cursor = join(cursorRoot, "1234", "cursor-usage.jsonl");
  const kimi = join(box.home, ".kimi-code", "sessions", "wd_project_aabbccddeeff",
    "session_00000000-0000-0000-0000-000000000004", "agents", "main", "wire.jsonl");
  const usage = { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30 };
  seedSessionLog(claude, { type: "assistant", timestamp: iso(1), requestId: "req_test",
    message: { id: "msg_test", model: "claude-example", usage } }, stamp(1));
  seedSessionLog(proxy, { type: "assistant", timestamp: iso(2),
    message: { id: "msg_proxy_test", model: "proxy-example", usage } }, stamp(2));
  seedSessionLog(codex, { type: "event_msg", timestamp: iso(3), payload: { type: "token_count", info: {
    last_token_usage: { input_tokens: 120, cached_input_tokens: 20, output_tokens: 10, total_tokens: 130 },
    total_token_usage: { input_tokens: 120, cached_input_tokens: 20, output_tokens: 10, total_tokens: 130 },
    model_context_window: 10_000,
  } } }, stamp(3));
  seedSessionLog(cursor, { v: 1, ts: iso(4), day: iso(4).slice(0, 10), runId: "contract-cursor", model: "cursor-test",
    inputTokens: 11, outputTokens: 7, cacheReadTokens: 0, cacheWriteTokens: 0, source: "result", outcome: "end_turn" }, stamp(4));
  seedSessionLog(kimi, { type: "usage.record", time: stamp(5), agentId: "main", usageScope: "turn", model: "kimi-code/k3.1-pro",
    usage: { inputOther: 13, inputCacheRead: 5, inputCacheCreation: 3, output: 9 } }, stamp(5));
  return [claude, proxy, codex, cursor, kimi];
}

function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function stableFileBytes(path: string, sources: readonly string[]): Buffer | string {
  if (basename(path) !== "ledger.json") return readFileSync(path);
  // The paths and file identities are different in each sandbox. Keep all other bytes.
  return sources.reduce((text, source, index) => {
    const { dev, ino } = statSync(source);
    const identity = `"${sha256(source)}":{"dev":${dev},"ino":${ino},`;
    assert.ok(text.includes(identity), `Missing ledger position for source ${index + 1}`);
    return text.replace(identity, `"source-${index + 1}":{"dev":0,"ino":${index + 1},`);
  }, readFileSync(path, "utf8"));
}

async function noDevinHashes(box: Sandbox, unsafeParent: boolean): Promise<Record<string, string>> {
  const env = await seedProviderContract(box, true);
  const cursorRoot = box.path("cursor-usage");
  const sources = seedUsage(box, cursorRoot);
  if (unsafeParent) {
    const parent = box.path("xdg-cache", "subswitch");
    mkdirSync(parent, { mode: 0o700 });
    chmodSync(parent, 0o777);
  }
  const cursorArgs = ["--cursor-root", cursorRoot];
  const hashes: Record<string, string> = {};
  for (const [name, args, input] of [
    ["collect", ["collect", ...cursorArgs]],
    ["status", ["status", "--week-start", "mon"]],
    ["usage", ["usage", "--week-start", "mon"]],
    ["doctor", ["doctor", ...cursorArgs]],
    ["sessions", ["sessions"]],
    ["sessions-table", ["sessions", "--format", "table"]],
    ["tasks", ["tasks"]],
    ["estimate", ["estimate"], '{"items":[{"key":"test","tags":{}}]}'],
    ["config", ["config"]],
  ] as const) {
    const bytes = await runBytes(box, args, input);
    const hasPriceDate = name === "status" || name === "usage" || name === "tasks";
    hashes[name] = sha256(hasPriceDate ? stablePriceReadDate(bytes) : bytes);
  }
  hashes.hud = sha256(`${JSON.stringify(hud(env))}\n`);
  for (const name of readdirSync(box.dataDir, { encoding: "utf8", recursive: true }).sort()) {
    const path = join(box.dataDir, name);
    const info = lstatSync(path);
    if (info.isDirectory()) continue;
    assert.ok(info.isFile(), `Expected a regular file: ${name}`);
    hashes[`file:${name}`] = sha256(stableFileBytes(path, sources));
  }
  const buckets = readFileSync(join(box.dataDir, "buckets-2026-11.json"), "utf8");
  for (const route of ["claude", "proxy", "codex", "cursor", "kimi"]) assert.ok(buckets.includes(`|${route}|`), route);
  return hashes;
}

// Keep the 0.15.1 hashes, with two exceptions. The price rule changes the reply or snapshot.
// The Grok switch adds an entry to config, config.json, doctor and the attempt file.
test("commands and stored files without Devin match the pinned hashes", async (t) => {
  const expected: unknown = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures", "contract", "no-devin.json"), "utf8"));
  await t.test("Subswitch parent is absent", async (sub) => {
    assert.deepEqual(await noDevinHashes(makeSandbox(sub), false), expected);
  });
  await t.test("Subswitch parent is unsafe", async (sub) => {
    assert.deepEqual(await noDevinHashes(makeSandbox(sub), true), expected);
  });
});
