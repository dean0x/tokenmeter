import "./isolate.ts";

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { runCli } from "../src/cli.ts";
import { DEFAULT_BUDGET } from "../src/collect.ts";
import { LOCK_STALE_MS, SYNC_MAX_OPEN_ITEMS, SYNC_MAX_WINDOWS } from "../src/core.ts";
import { acquireLock, defaultDeps, releaseLock, type Lock } from "../src/fsafe.ts";
import { PRICE_RULE } from "../src/prices.ts";
import { recordStatuslineQuota } from "../src/quota.ts";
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

test("only the command selects the source, even when input entries have a source field", async (t) => {
  const box = makeSandbox(t);
  const input = { windows: [{ ...windowOf("one"), source: "other" }], open: [{ ...item("one"), source: "other" }] };
  await syncOk(box, source("other"), batch("kept"));
  await syncOk(box, source("alpha"), input);
  await syncOk(box, plain, input);
  assertStored(box, [["kept", "other"], ["one", "alpha"], ["one", undefined]]);
});

test("source sync rejects any refused entry or feature without changing the store", async (t) => {
  const box = makeSandbox(t);
  await syncOk(box, plain, batch("manual"));
  await syncOk(box, source("alpha"), batch("previous"));
  const before = snapshot(box);
  for (const input of [
    { ...batch("good"), windows: [windowOf("good"), windowOf("bad/key")] },
    { ...batch("good"), open: [item("good"), item("bad/key")] },
    { ...batch("good"), open: [item("good"), { ...item("feature"), features: { size: -1 } }] },
    { ...batch("good"), open: [item("good"), item("good")] },
  ]) {
    const run = await cli(box, source("alpha"), input);
    assert.equal(run.code, 2);
    assert.equal(run.body.error.code, "usage_error");
    assert.deepEqual(snapshot(box), before);
  }
});

for (const [name, args, retainedArgs] of [
  ["source sync", source("alpha"), plain],
  ["plain sync", plain, source("alpha")],
] as const) {
  for (const [kind, input] of [
    ["window", { windows: Array.from({ length: SYNC_MAX_WINDOWS }, (_, index) => windowOf(`w${index}`)) }],
    ["open item", { open: Array.from({ length: SYNC_MAX_OPEN_ITEMS }, (_, index) => item(`i${index}`)) }],
  ] as const) {
    test(`${name} refuses a combined ${kind} count over its cap without a write`, async (t) => {
      const box = makeSandbox(t);
      await syncOk(box, retainedArgs, batch("kept"));
      const before = snapshot(box);
      const run = await cli(box, args, input);
      assert.equal(run.body.error?.code, "store_too_large");
      assert.equal(run.code, 1);
      assert.deepEqual(snapshot(box), before);
    });
  }
}

test("plain sync reports a held store lock without a write", async (t) => {
  const box = makeSandbox(t);
  await syncOk(box, source("alpha"), batch("kept"));
  const lock = acquireLock(join(box.dataDir, "collect.lock"), DEPS);
  assert.ok(lock.ok);
  try {
    const before = snapshot(box);
    const run = await cli(box, plain, batch("manual"));
    assert.equal(run.body.error?.code, "lock_held");
    assert.equal(run.code, 1);
    assert.deepEqual(snapshot(box), before);
  } finally {
    releaseLock(lock.value, DEPS);
  }
});

test("a bad stored source stops either sync without a change", async (t) => {
  const box = makeSandbox(t);
  await syncOk(box, source("alpha"), batch("one"));
  const path = join(box.dataDir, "windows.json");
  const saved = JSON.parse(readFileSync(path, "utf8"));
  for (const list of ["windows", "open"]) {
    const broken = { ...saved, [list]: [{ ...saved[list][0], source: "bad/name" }] };
    writeFileSync(path, JSON.stringify(broken));
    const before = snapshot(box);
    for (const args of [plain, source("alpha")]) {
      assert.equal((await cli(box, args, batch())).body.error.code, "store_corrupt");
      assert.deepEqual(snapshot(box), before);
    }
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

test("the v0.10.0 command rejects sync-source and leaves the data folder intact", async (t) => {
  const box = makeSandbox(t);
  const repo = join(import.meta.dirname, "..");
  const options = { cwd: repo, env: { ...box.env, GIT_NO_LAZY_FETCH: "1" }, timeout: 15_000 };
  const release = "9d3f636c0477d0e5e0d4cbec3377ca434fb51df5";
  if (spawnSync("git", ["cat-file", "-e", release], options).status !== 0) {
    if (process.env.CI !== undefined) assert.fail("CI checkout lacks the v0.10.0 commit");
    return t.skip("This checkout lacks the v0.10.0 commit");
  }
  const files = ["bin", "src", "package.json", "tsconfig.json", "tsconfig.build.json"];
  const archive = execFileSync("git", ["archive", release, ...files], options);
  execFileSync("tar", ["-xf", "-", "-C", box.tmp], { ...options, input: archive });
  execFileSync(join(repo, "node_modules", ".bin", "tsc"), ["--project", join(box.tmp, "tsconfig.build.json")], options);

  await syncOk(box, plain, batch("manual"));
  const before = snapshot(box);
  const run = spawnSync(process.execPath, [join(box.tmp, "bin", "tokenmeter.js"), ...source("home-0a1b2c3d")], {
    ...options, encoding: "utf8", input: JSON.stringify(batch("replacement")),
  });
  assert.equal(run.status, 2, run.stdout + run.stderr);
  assert.equal(JSON.parse(run.stdout).error.code, "usage_error");
  assert.deepEqual(snapshot(box), before);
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

test("the total and source queues charge each open item only for its own source", async (t) => {
  const box = makeSandbox(t);
  const logs = box.path("logs");
  mkdirSync(join(logs, "-work"), { recursive: true });
  const folders = ["/work/a", "/work/b", "/work/c", "/example/work"];
  const rows = [1_000, 2_000, 3_000, 10_000].map((cost, i) => JSON.stringify({
    type: "assistant", cwd: folders[i], requestId: `req_${i}`,
    timestamp: i === 3 ? "2026-11-03T11:50:00Z" : "2026-11-03T08:00:00Z",
    message: { id: `msg_${i}`, model: "claude-opus-5-6", usage: {
      input_tokens: cost - 5, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 1,
    } },
  }));
  writeFileSync(join(logs, "-work", "costs.jsonl"), `${rows.join("\n")}\n`, { mode: 0o600 });
  await syncOk(box, source("alpha"), batch("same"));
  await syncOk(box, source("beta"), { open: [item("same")] });
  await syncOk(box, plain, { windows: folders.slice(0, 3).map((folder, i) => ({
    label: `done${i}`, tags: {}, match: { folders: [folder] },
    start: "2026-11-03T07:00:00Z", end: "2026-11-03T09:00:00Z",
  })) });
  const quota = { five_hour: { reason: "absent" }, week: { usedPercent: 10, resetsAt: Date.parse("2026-11-06T12:00:00Z") }, session: null } as const;
  assert.ok(recordStatuslineQuota(box.dataDir, quota, NOW, DEPS).ok);
  assert.equal((await cli(box, ["collect", "--claude-root", logs])).code, 0);
  const { subscriptions, queue, queue_by_source: [alpha, beta] } = (await cli(box, ["status"])).body.data;
  const perPct = subscriptions[0].calibration.per_pct_weighted;
  assert.deepEqual([alpha.source, alpha.expected_pct, alpha.spent_pct], ["alpha", 10_000 / perPct, 10_000 / perPct]);
  assert.deepEqual([beta.source, beta.expected_pct, beta.spent_pct], ["beta", 2_000 / perPct, 0]);
  assert.equal(queue.spent_pct, 10_000 / perPct);
  assert.equal(queue.expected_pct, 12_000 / perPct);
});

test("status omits invalid and repeated source queues but keeps the other queues", async (t) => {
  const box = makeSandbox(t);
  await syncOk(box, source("alpha"), batch("a"));
  assert.equal((await cli(box, ["collect"])).code, 0);
  const path = join(box.dataDir, "status.json");
  const saved = JSON.parse(readFileSync(path, "utf8"));
  const { queue, queue_by_source: [alpha] } = saved.data;
  const rows = [alpha, { ...alpha, count: -1 }, { ...queue, source: "bad/name" },
    { ...queue, source: "beta", spent_pct: -1 }, { ...queue, source: "valid" }];
  writeFileSync(path, JSON.stringify({ ...saved, data: { ...saved.data, queue_by_source: rows } }));
  const data = (await cli(box, ["status"])).body.data;
  assert.deepEqual(data.queue, queue);
  assert.deepEqual(data.queue_by_source, [{ ...queue, source: "valid" }]);
});

for (const rule of [undefined, PRICE_RULE + 1]) {
  test(`collect with a minimum age refreshes a recent snapshot with ${rule === undefined ? "no" : "a different"} price rule`, async (t) => {
    const box = makeSandbox(t);
    assert.equal((await cli(box, ["collect"])).code, 0);
    const path = join(box.dataDir, "status.json");
    const saved = JSON.parse(readFileSync(path, "utf8"));
    saved.data.prices = rule === undefined ? undefined : { ...saved.data.prices, rule };
    writeFileSync(path, JSON.stringify(saved));

    const later = { ...DEPS, nowMs: () => NOW + 1_000 };
    assert.equal((await cli(box, ["collect", ...AGE], undefined, later)).body.data.at, NOW + 1_000);
    assert.deepEqual((await cli(box, ["collect", ...AGE], undefined, later)).body.data, { skipped: true });
  });
}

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
  for (const at of ["invalid", NOW + 90_000]) {
    writeFileSync(path, JSON.stringify({ ...saved, data: { ...saved.data, collect: { ...saved.data.collect, at } } }));
    assert.equal((await collect(NOW + 60_002)).body.data.at, NOW + 60_002);
  }
  writeFileSync(path, JSON.stringify({ ...saved, stopped: "store_corrupt", data: null, report: null }));
  assert.equal((await collect(NOW + 60_003)).body.data.at, NOW + 60_003);
  writeFileSync(path, JSON.stringify({ ...saved, version: saved.version + 1 }));
  const newer = snapshot(box);
  assert.equal((await collect(NOW + 60_004)).body.error.code, "store_newer");
  assert.deepEqual(snapshot(box), newer);
});

test("collect rejects invalid ages before it creates the data folder", async (t) => {
  const box = makeSandbox(t);
  for (const value of ["-1", "1.5", "NaN", "9007199254740991"]) {
    const run = await cli(box, ["collect", "--min-age", value]);
    assert.equal(run.code, 2);
    assert.equal(existsSync(box.dataDir), false);
  }
});

test("a collect that loses the lock after the scan does not publish its snapshot", async (t) => {
  const box = makeSandbox(t);
  const rival = { ...DEPS, nowMs: () => NOW + LOCK_STALE_MS + 1 };
  const locks: Lock[] = [];
  const deps = { ...DEPS, nowMs: () => {
    if (locks.length === 0 && existsSync(join(box.dataDir, "store.json"))) {
      const lock = acquireLock(join(box.dataDir, "collect.lock"), rival);
      assert.ok(lock.ok);
      locks.push(lock.value);
    }
    return NOW;
  } };
  const run = await cli(box, ["collect"], undefined, deps);
  assert.equal(run.body.error?.code, "lock_held");
  assert.equal(existsSync(join(box.dataDir, "status.json")), false);
  assert.ok(locks[0]);
  assert.deepEqual(releaseLock(locks[0], rival), { ok: true, value: true });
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
