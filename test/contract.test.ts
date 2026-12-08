import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { runCli } from "../src/cli.ts";
import { DEFAULT_BUDGET } from "../src/collect.ts";
import { writeAppServerSetting, writeSwitch } from "../src/config.ts";
import { asRow, SCHEMA_ID } from "../src/core.ts";
import { defaultDeps, type FsDeps } from "../src/fsafe.ts";
import { readHud } from "../src/hud.ts";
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

async function run(box: Sandbox, args: readonly string[]): Promise<unknown> {
  const stdout: string[] = [];
  const code = await runCli(args, { stdin: Readable.from([]), stdout: { write: (text) => stdout.push(text) },
    stderr: { write: () => assert.fail("Unexpected diagnostic") }, env: box.env, homeDir: box.home, platform: "linux",
    deps: DEPS, zone: { offsetMs: () => 0 }, locale: "en-US", budget: DEFAULT_BUDGET });
  assert.equal(code, 0, args[0]);
  return JSON.parse(stdout.join(""));
}

function hud(env: NodeJS.ProcessEnv) {
  const data = readHud(BIN, () => assert.fail("The fixed schedule is not due"), { env, deps: DEPS });
  return { schema: SCHEMA_ID, ok: true, data };
}

function assertGolden(name: string, reply: unknown): void {
  const path = join(import.meta.dirname, "fixtures", "contract", `${name}.json`);
  const actual = `${JSON.stringify(reply, null, 2)}\n`;
  if (process.env.TOKENMETER_UPDATE_CONTRACT === "1") writeFileSync(path, actual);
  assert.equal(actual, readFileSync(path, "utf8"), `${name} changed`);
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
