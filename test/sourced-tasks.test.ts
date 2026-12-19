import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { runCli } from "../src/cli.ts";
import { DEFAULT_BUDGET } from "../src/collect.ts";
import { SYNC_MAX_OPEN_ITEMS, SYNC_MAX_WINDOWS } from "../src/core.ts";
import { defaultDeps } from "../src/fsafe.ts";
import { installSuiteGuard, makeSandbox, runGuardedBin, type Sandbox } from "./helpers.ts";

installSuiteGuard();

const NOW = Date.parse("2026-11-03T12:00:00Z");
const DEPS = { ...defaultDeps(), nowMs: () => NOW };
const AGE = ["--min-age", "60"];

async function cli(box: Sandbox, args: string[], input?: object, deps = DEPS) {
  let output = "";
  const code = await runCli(args, {
    stdin: Readable.from(input === undefined ? [] : [JSON.stringify(input)]),
    stdout: { write: (text) => { output += text; } }, stderr: { write: () => {} },
    env: box.env, platform: process.platform, homeDir: box.home,
    deps, zone: { offsetMs: () => 0 }, budget: DEFAULT_BUDGET,
  });
  return { code, body: JSON.parse(output) };
}

const windowOf = (label: string) => ({
  label, start: new Date(NOW - 900_000).toISOString(), tags: {}, match: { folders: ["/example/work"] },
});
const item = (key: string) => ({ key, tags: {} });
const batch = (...keys: string[]) => ({ windows: keys.map(windowOf), open: keys.map(item) });
const source = (name: string) => ["tasks", "sync-source", name];
const plain = ["tasks", "sync"];

function snapshot(box: Sandbox) {
  return Object.fromEntries(readdirSync(box.dataDir).sort().map((name) => [name, readFileSync(join(box.dataDir, name))]));
}

async function syncOk(box: Sandbox, args: string[], input: object) {
  const run = await cli(box, args, input);
  assert.equal(run.code, 0, JSON.stringify(run.body));
  return run.body.data;
}

function stored(box: Sandbox) {
  const { windows, open } = JSON.parse(readFileSync(join(box.dataDir, "windows.json"), "utf8"));
  return {
    windows: windows.map(({ label, source }: { label: string; source?: string }) => [label, source]),
    open: open.map(({ key, source }: { key: string; source?: string }) => [key, source]),
  };
}

function assertStored(box: Sandbox, entries: Array<[string, string | undefined]>) {
  assert.deepEqual(stored(box), { windows: entries, open: entries });
}

test("source sync replaces its own entries and plain sync replaces only unsourced entries", async (t) => {
  const box = makeSandbox(t);
  await syncOk(box, plain, batch("manual"));
  await syncOk(box, source("alpha"), batch("first"));
  await syncOk(box, source("--beta"), batch("other"));
  const report = await syncOk(box, source("alpha"), batch("second"));
  assert.equal(report.open, 1);
  assertStored(box, [["manual", undefined], ["other", "--beta"], ["second", "alpha"]]);
  await syncOk(box, plain, batch("new"));
  assertStored(box, [["other", "--beta"], ["second", "alpha"], ["new", undefined]]);
  await syncOk(box, source("--beta"), batch());
  assertStored(box, [["second", "alpha"], ["new", undefined]]);
});

test("source sync rejects any refused entry or feature without changing the store", async (t) => {
  const box = makeSandbox(t);
  await syncOk(box, plain, batch("manual"));
  const before = snapshot(box);
  for (const open of [[item("bad/key")], [{ ...item("feature"), features: { size: -1 } }], [item("good")]]) {
    const run = await cli(box, source("alpha"), { ...batch("good"), open: [item("good"), ...open] });
    assert.equal(run.code, 2);
    assert.equal(run.body.error.code, "usage_error");
    assert.deepEqual(snapshot(box), before);
  }
});

test("source sync refuses a combined window or open item count over its cap", async (t) => {
  const box = makeSandbox(t);
  await syncOk(box, plain, batch("manual"));
  const before = snapshot(box);
  for (const input of [
    { windows: Array.from({ length: SYNC_MAX_WINDOWS }, (_, index) => windowOf(`w${index}`)) },
    { open: Array.from({ length: SYNC_MAX_OPEN_ITEMS }, (_, index) => item(`i${index}`)) },
  ]) {
    const run = await cli(box, source("alpha"), input);
    assert.equal(run.body.error?.code, "store_too_large");
    assert.deepEqual(snapshot(box), before);
  }
});

test("unknown task subcommands and invalid source names refuse without a write", async (t) => {
  const box = makeSandbox(t);
  for (const args of [["tasks", "unknown"], ["tasks", "sync-source"], source("bad/name"), source("a".repeat(65))]) {
    const run = await cli(box, args, batch("manual"));
    assert.equal(run.code, 2);
    assert.equal(run.body.error.code, "usage_error");
    assert.equal(existsSync(box.dataDir), false);
  }
});

test("status reports one queue per named source and keeps the aggregate", async (t) => {
  const box = makeSandbox(t);
  await syncOk(box, plain, batch("manual"));
  await syncOk(box, source("beta"), batch("b1"));
  await syncOk(box, source("alpha"), batch("a1", "a2"));
  assert.equal((await cli(box, ["collect"])).code, 0);
  const { queue, queue_by_source } = (await cli(box, ["status"])).body.data;
  assert.equal(queue.count, 4);
  assert.deepEqual(queue_by_source, [{ ...queue, source: "alpha", count: 2 }, { ...queue, source: "beta", count: 1 }]);
  assert.equal(queue_by_source[0].expected_pct, null);
});

test("collect with a minimum age runs only when due", async (t) => {
  const box = makeSandbox(t);
  const at = (nowMs: number) => ({ ...DEPS, nowMs: () => nowMs });
  const collect = (nowMs: number) => cli(box, ["collect", ...AGE], undefined, at(nowMs));
  assert.equal((await collect(NOW)).body.data.at, NOW);
  const before = snapshot(box);
  for (const time of [NOW + 1_000, NOW + 60_000]) {
    assert.equal((await collect(time)).body.data.skipped, true);
    assert.deepEqual(snapshot(box), before);
  }
  assert.equal((await collect(NOW + 60_001)).body.data.at, NOW + 60_001);
  const path = join(box.dataDir, "status.json");
  const saved = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...saved, data: { ...saved.data, collect: { ...saved.data.collect, at: "invalid" } } }));
  assert.equal((await collect(NOW + 60_002)).body.data.at, NOW + 60_002);
  writeFileSync(path, JSON.stringify({ ...saved, stopped: "store_corrupt", data: null, report: null }));
  assert.equal((await collect(NOW + 60_003)).body.data.at, NOW + 60_003);
});

test("collect rejects invalid ages before it creates the data folder", async (t) => {
  const box = makeSandbox(t);
  for (const value of ["-1", "1.5", "NaN", "9007199254740991"]) {
    const run = await cli(box, ["collect", "--min-age", value]);
    assert.equal(run.code, 2);
    assert.equal(existsSync(box.dataDir), false);
  }
});

test("collect holds the store lock through publication, so concurrent sync and collect write nothing", async (t) => {
  const box = makeSandbox(t);
  await syncOk(box, plain, batch("manual"));
  const deps = defaultDeps();
  let raced = false;
  const duringWrite = {
    ...deps,
    suffix: () => {
      if (!raced && existsSync(join(box.dataDir, "store.json"))) {
        raced = true;
        const before = snapshot(box);
        for (const [args, input] of [[source("alpha"), JSON.stringify(batch("a1"))], [["collect", ...AGE], ""]] as const) {
          const rival = runGuardedBin(args, box.env, input);
          assert.equal(rival.status, 1, rival.stdout + rival.stderr);
          assert.equal(JSON.parse(rival.stdout).error.code, "lock_held");
          assert.deepEqual(snapshot(box), before);
        }
      }
      return deps.suffix();
    },
  };
  const run = await cli(box, ["collect"], undefined, duringWrite);
  assert.equal(run.code, 0, JSON.stringify(run.body));
  assert.equal(raced, true);
  assertStored(box, [["manual", undefined]]);
  await syncOk(box, source("alpha"), batch("a1"));
  assertStored(box, [["manual", undefined], ["a1", "alpha"]]);
});
