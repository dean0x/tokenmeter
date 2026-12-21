import "./isolate.ts";

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs, { chmodSync, linkSync, mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { err, ok } from "../src/core.ts";
import type { HttpsRequest } from "../src/https.ts";
import { createKimiAdapter } from "../src/kimi-limits.ts";
import type { FetchCtx } from "../src/limits-store.ts";
import { installSuiteGuard, makeSandbox, runGuardedBin } from "./helpers.ts";

installSuiteGuard();

const NOW = Date.UTC(2026, 11, 8);
const EXPIRY = NOW / 1_000 + 60;
const TOKEN = `canary-7f3e.${randomUUID()}`;
const RESET = NOW + 60_000;
const ENTRY = { used_ratio: "0.25", reset_time: new Date(RESET).toISOString() };
const USAGES = { limit_5h: ENTRY, limit_month_total: ENTRY, limit_month_code: ENTRY };
const DEFAULT_FILE = "kimi-code.json";
const GLOBAL_FILE = "kimi-code-env-0e4f99c69cc27850.json";

function setup(t: TestContext, usages: unknown = USAGES, statusCode = 200, counts: Readonly<Record<string, unknown>> = {}) {
  const box = makeSandbox(t);
  const dir = join(box.home, ".kimi-code", "credentials");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const calls: Parameters<HttpsRequest>[0][] = [];
  const transport: HttpsRequest = (options, respond) => {
    calls.push(options);
    return { on() {}, destroy() {}, end() {
      respond(Object.assign(Readable.from([Buffer.from(JSON.stringify({ ...counts, usages,
        boosterWallet: { balance: "canary-7f3e-wallet" }, plan: "canary-7f3e-plan",
      }))]), { statusCode, headers: { "content-type": "application/json" } }));
    } };
  };
  const ctx: FetchCtx = { homeDir: box.home, dataDir: box.dataDir, env: box.env,
    nowMs: NOW, signal: new AbortController().signal, mayContinue: () => true };
  const put = (file = DEFAULT_FILE, credential: unknown = { access_token: TOKEN, expires_at: EXPIRY,
    refresh_token: "canary-7f3e-synthetic-refresh" }) => {
    const path = join(dir, file);
    writeFileSync(path, JSON.stringify(credential), { mode: 0o600 });
    return path;
  };
  return { box, ctx, dir, calls, put, adapter: createKimiAdapter(transport) };
}

for (const [slot, hostname] of [[DEFAULT_FILE, "api.kimi.com"], [GLOBAL_FILE, "api.kimi.ai"]] as const) {
  test(`TP-65, TP-66: ${slot} uses only its own destination and header`, async (t) => {
    const s = setup(t);
    s.put(slot);
    writeFileSync(join(s.box.home, ".kimi-code", "config.toml"), 'base_url = "https://ignore.invalid"');
    const env = { ...s.ctx.env, KIMI_CODE_HOME: s.box.path("ignored"), KIMI_CODE_BASE_URL: "https://ignore.invalid",
      KIMI_CODE_OAUTH_HOST: "https://ignore.invalid", KIMI_OAUTH_HOST: "https://ignore.invalid" };
    assert.deepEqual(await s.adapter.readLimits({ ...s.ctx, env }), ok({ plan: "other", windows: [
      { pool: "main", window: "five_hour", pct: 25, resets_at: RESET, at: NOW, over: false, unit: "percent" },
      { pool: "main", window: "month", pct: 25, resets_at: RESET, at: NOW, over: false, unit: "percent" },
      { pool: "code", window: "month", pct: 25, resets_at: RESET, at: NOW, over: false, unit: "percent" },
    ] }));
    assert.equal(s.calls.length, 1);
    const { headers, ...request } = s.calls[0] ?? {};
    assert.equal(request.hostname, hostname);
    assert.equal(request.path, "/coding/v1/usages");
    assert.equal(request.method, "GET");
    assert.doesNotMatch(JSON.stringify(request), /canary-7f3e/);
    assert.deepEqual({ ...headers, "User-Agent": undefined }, {
      Authorization: `Bearer ${TOKEN}`, Accept: "application/json", "Accept-Encoding": "identity", "User-Agent": undefined,
    });
  });
}

test("TP-62: refusal or abort prevents access to home, also for a hold key", async (t) => {
  const s = setup(t);
  for (const code of ["off", "timeout"] as const) {
    const ctx = { ...s.ctx, mayContinue: () => code !== "off",
      signal: code === "timeout" ? AbortSignal.abort() : s.ctx.signal,
      get homeDir(): string { return assert.fail("home path must not be used"); } };
    assert.deepEqual(await s.adapter.holdKey(ctx), err(code));
    assert.deepEqual(await s.adapter.readLimits(ctx), err(code));
  }
  assert.equal(s.calls.length, 0);
});

test("TP-62: an opt-out during parent checks prevents the next metadata probe", async (t) => {
  const s = setup(t);
  const stat = t.mock.method(fs, "lstatSync");
  const real = t.mock.method(fs, "realpathSync");
  syncBuiltinESMExports();
  t.after(() => { stat.mock.restore(); real.mock.restore(); syncBuiltinESMExports(); });
  const ctx = { ...s.ctx, mayContinue: () => stat.mock.callCount() === 0 };
  assert.deepEqual(await s.adapter.readLimits(ctx), err("off"));
  assert.equal(stat.mock.callCount(), 1);
  assert.equal(real.mock.callCount(), 0);
  assert.equal(s.calls.length, 0);
});

test("TP-62: an opt-out after the home lookup prevents parent probes", async (t) => {
  const s = setup(t);
  let enabled = true;
  const ctx = { ...s.ctx, mayContinue: () => enabled, get homeDir() { enabled = false; return s.box.home; } };
  const stat = t.mock.method(fs, "lstatSync");
  syncBuiltinESMExports();
  t.after(() => { stat.mock.restore(); syncBuiltinESMExports(); });
  assert.deepEqual(await s.adapter.readLimits(ctx), err("off"));
  enabled = true;
  assert.deepEqual(await s.adapter.holdKey(ctx), err("off"));
  assert.equal(stat.mock.callCount(), 0);
  assert.equal(s.calls.length, 0);
});

for (const [point, action, stopAt, homeStats] of [
  ["before the token read", "readLimits", 1, 1],
  ["before the hold key stat", "holdKey", 1, 1],
  ["before the second home stat", "readLimits", 2, 1],
  ["before the credential open", "readLimits", 8, 2],
] as const) {
  test(`TP-62: an opt-out ${point} prevents further credential access`, async (t) => {
    const s = setup(t);
    const path = s.put(GLOBAL_FILE);
    const stat = t.mock.method(fs, "lstatSync");
    const open = t.mock.method(fs, "openSync");
    syncBuiltinESMExports();
    t.after(() => { stat.mock.restore(); open.mock.restore(); syncBuiltinESMExports(); });
    const statsOf = (entry: string) => stat.mock.calls.filter(({ arguments: [dir] }) => dir === entry).length;
    let checksAfterSlot = 0;
    // The global slot stat ends the slot walk. The token guard and six parent checks precede the open guard.
    const mayContinue = () => statsOf(path) === 0 || ++checksAfterSlot < stopAt;
    assert.deepEqual(await s.adapter[action]({ ...s.ctx, mayContinue }), err("off"));
    assert.equal(statsOf(path), 1);
    assert.equal(statsOf(s.box.home), homeStats);
    assert.equal(open.mock.calls.some(({ arguments: [entry] }) => entry === path), false);
    assert.equal(s.calls.length, 0);
  });
}

test("TP-62: an opt-out during the request discards its reply", async (t) => {
  const s = setup(t);
  s.put();
  const result = await s.adapter.readLimits({ ...s.ctx, mayContinue: () => s.calls.length === 0 });
  assert.deepEqual(result, err("off"));
  assert.equal(s.calls.length, 1);
});

test("zero slots give missing and two slots give unsupported without a content read", async (t) => {
  const s = setup(t);
  assert.deepEqual(await s.adapter.readLimits(s.ctx), err("missing"));
  assert.deepEqual(await s.adapter.holdKey(s.ctx), err("missing"));
  const paths = [s.put(), s.put(GLOBAL_FILE)];
  const open = t.mock.method(fs, "openSync");
  syncBuiltinESMExports();
  t.after(() => { open.mock.restore(); syncBuiltinESMExports(); });
  assert.deepEqual(await s.adapter.readLimits(s.ctx), err("unsupported"));
  assert.deepEqual(await s.adapter.holdKey(s.ctx), err("unsupported"));
  assert.equal(open.mock.calls.some(({ arguments: [path] }) => paths.some((entry) => path === entry)), false);
  assert.equal(s.calls.length, 0);
});

for (const [name, fail, change] of [
  ["a non-private file", "unsafe", (path: string) => chmodSync(path, 0o640)],
  ["a hard link", "unsafe", (path: string) => linkSync(path, `${path}.link`)],
  ["a symlink", "unsafe", (path: string) => { renameSync(path, `${path}.real`); symlinkSync(`${path}.real`, path); }],
  ["a writable parent", "unsafe", (_path: string, dir: string) => chmodSync(dir, 0o770)],
  ["a file over 16 KiB", "too_large", (path: string) => writeFileSync(path, "a".repeat(16 * 1024 + 1))],
] as const) {
  test(`TP-63: ${name} sends no request`, async (t) => {
    const s = setup(t);
    change(s.put(), s.dir);
    assert.deepEqual(await s.adapter.readLimits(s.ctx), err(fail));
    assert.equal(s.calls.length, 0);
  });
}

for (const [name, access_token, expires_at, code] of [
  ["absent token", undefined, EXPIRY, "bad_token"], ["empty token", "", 0, "bad_token"],
  ["short token", "a".repeat(15), EXPIRY, "bad_token"], ["long token", "a".repeat(8_193), EXPIRY, "bad_token"],
  ["token with a control character", `${TOKEN}\n`, EXPIRY, "bad_token"],
  ["expired token", TOKEN, NOW / 1_000 - 1, "expired"],
  ["expiry equal to the current second", TOKEN, NOW / 1_000, "expired"],
  ["negative expiry", TOKEN, -1, "shape"], ["string expiry", TOKEN, `${EXPIRY}`, "shape"],
  ["missing expiry", TOKEN, undefined, "shape"], ["non-integer expiry", TOKEN, EXPIRY + 0.5, "shape"],
  ["unsafe integer expiry", TOKEN, Number.MAX_SAFE_INTEGER + 1, "shape"],
] as const) {
  test(`TP-64: ${name} returns ${code} with no request`, async (t) => {
    const s = setup(t);
    s.put(DEFAULT_FILE, { access_token, expires_at });
    assert.deepEqual(await s.adapter.readLimits(s.ctx), err(code));
    assert.equal(s.calls.length, 0);
  });
}

for (const [name, access_token, expires_at] of [
  ["zero expiry", TOKEN, 0],
  ["16-character token", "a".repeat(16), EXPIRY],
  ["8,192-character token", "a".repeat(8_192), EXPIRY],
] as const) {
  test(`TP-64: ${name} sends one request`, async (t) => {
    const s = setup(t);
    s.put(DEFAULT_FILE, { access_token, expires_at });
    assert.ok((await s.adapter.readLimits(s.ctx)).ok);
    assert.equal(s.calls.length, 1);
  });
}

test("TP-67: replacement changes the chosen slot's file key even if its content is the same", async (t) => {
  const s = setup(t);
  const path = s.put(GLOBAL_FILE);
  const before = await s.adapter.holdKey(s.ctx);
  assert.ok(before.ok);
  assert.match(before.value, /^[a-f0-9]{64}$/);
  renameSync(s.put("replacement"), path);
  const after = await s.adapter.holdKey(s.ctx);
  assert.ok(after.ok);
  assert.notEqual(after.value, before.value);
  assert.equal(s.calls.length, 0);
});

for (const week of [false, true]) {
  test(`TP-68: known windows map to fixed fields with week ${week ? "present" : "absent"}`, async (t) => {
    const s = setup(t, { limit_5h: ENTRY, ...(week ? { limit_7d: { ...ENTRY, used_ratio: 1 } } : {}),
      limit_month_total: { ...ENTRY, used_ratio: 0 },
      limit_month_code: { ...ENTRY, used_ratio: "5e-1", reset_time: "2026-12-08T01:01:00+01:00" },
      "canary-7f3e-extra-window": { used_ratio: "ignored", reset_time: "ignored" },
    });
    s.put();
    const result = await s.adapter.readLimits(s.ctx);
    assert.ok(result.ok);
    assert.deepEqual(result.value.windows.map(({ pool, window, pct, resets_at }) => [pool, window, pct, resets_at]), [
      ["main", "five_hour", 25, RESET], ...(week ? [["main", "week", 100, RESET]] : []),
      ["main", "month", 0, RESET], ["code", "month", 50, RESET],
    ]);
  });
}

test("TP-68: a ratio above one caps only its own window at 100 percent", async (t) => {
  const s = setup(t, { ...USAGES, limit_5h: { ...ENTRY, used_ratio: 1.5 },
    limit_7d: { ...ENTRY, used_ratio: 0.5 }, limit_month_code: { ...ENTRY, used_ratio: 0.75 } });
  s.put();
  const result = await s.adapter.readLimits(s.ctx);
  assert.ok(result.ok);
  assert.deepEqual(result.value.windows.map(({ pool, window, pct }) => [pool, window, pct]), [
    ["main", "five_hour", 100], ["main", "week", 50], ["main", "month", 25], ["code", "month", 75],
  ]);
});

for (const [name, entry, code] of [
  ["non-object window", null, "shape"],
  ["blank ratio", { ...ENTRY, used_ratio: "" }, "bad_percent"],
  ["control character in a ratio", { ...ENTRY, used_ratio: "0.4\n" }, "bad_percent"],
  ["long ratio", { ...ENTRY, used_ratio: "0".repeat(65) }, "bad_percent"],
  ["non-finite ratio", { ...ENTRY, used_ratio: "1e999" }, "bad_percent"],
  ["negative ratio", { ...ENTRY, used_ratio: -0.1 }, "bad_percent"],
  ["overflowed calendar date", { ...ENTRY, reset_time: "2026-11-31T01:00:00Z" }, "bad_reset"],
  ["reset with no zone", { ...ENTRY, reset_time: "2026-12-08T00:01:00" }, "bad_reset"],
  ["ratio above one with a missing reset", { used_ratio: 1.5 }, "bad_reset"],
  ["long reset", { ...ENTRY, reset_time: `${ENTRY.reset_time}${"x".repeat(64)}` }, "bad_reset"],
  ["reset beyond five hours", { ...ENTRY, reset_time: "2026-12-08T06:00:00Z" }, "bad_reset"],
] as const) {
  test(`TP-68: ${name} returns only ${code}`, async (t) => {
    const s = setup(t, { limit_5h: entry });
    s.put();
    assert.deepEqual(await s.adapter.readLimits(s.ctx), err(code));
  });
}

for (const missing of Object.keys(USAGES)) {
  test(`a reply without ${missing} keeps the other windows`, async (t) => {
    const s = setup(t, Object.fromEntries(Object.entries(USAGES).filter(([key]) => key !== missing)));
    s.put();
    const result = await s.adapter.readLimits(s.ctx);
    assert.ok(result.ok);
    const expected = [["limit_5h", "main", "five_hour"], ["limit_month_total", "main", "month"],
      ["limit_month_code", "code", "month"]].filter(([key]) => key !== missing).map(([, pool, window]) => [pool, window, 25]);
    assert.deepEqual(result.value.windows.map(({ pool, window, pct }) => [pool, window, pct]), expected);
  });
}

const WEEK_RESET = NOW + 3 * 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const fiveHourCount = (detail: unknown, duration = 300) =>
  ({ window: { duration, timeUnit: "TIME_UNIT_MINUTE" }, detail });
const RATIO_ZERO = {
  limit_5h: { used_ratio: 0, reset_time: iso(RESET) },
  limit_7d: { used_ratio: 0, reset_time: iso(WEEK_RESET) },
};

async function readPoints(t: TestContext, usages: unknown, counts: Readonly<Record<string, unknown>>) {
  const s = setup(t, usages, 200, counts);
  s.put();
  const result = await s.adapter.readLimits(s.ctx);
  assert.ok(result.ok);
  assert.equal(s.calls.length, 1);
  return result.value.windows.map(({ pool, window, pct, resets_at }) => [pool, window, pct, resets_at]);
}

test("a reply with no month windows (CodexBar 5221) gives the short windows", async (t) => {
  const points = await readPoints(t, RATIO_ZERO, {
    usage: { limit: "100", remaining: "100", resetTime: iso(WEEK_RESET) },
    limits: [fiveHourCount({ limit: "100", remaining: "100", resetTime: iso(RESET) })],
  });
  assert.deepEqual(points, [["main", "five_hour", 0, RESET], ["main", "week", 0, WEEK_RESET]]);
});

test("a zero ratio with use in the same-period counts (CodexBar 3754) gives the count use", async (t) => {
  const points = await readPoints(t, RATIO_ZERO, {
    usage: { limit: "100", used: "19", remaining: "81", resetTime: "2026-12-11T00:00:01.449979Z" },
    limits: [fiveHourCount({ limit: "100", used: "1", remaining: "99", resetTime: "2026-12-08T00:01:01.449979Z" })],
  });
  assert.deepEqual(points, [["main", "five_hour", 1, RESET], ["main", "week", 19, WEEK_RESET]]);
});

test("a zero ratio with only limit and remaining counts gives their difference", async (t) => {
  const points = await readPoints(t, RATIO_ZERO, {
    usage: { limit: 200, remaining: 150, resetTime: iso(WEEK_RESET) },
    limits: [fiveHourCount({ limit: "100" }, 60), fiveHourCount({ limit: "100", remaining: "75", resetTime: iso(RESET) })],
  });
  assert.deepEqual(points, [["main", "five_hour", 25, RESET], ["main", "week", 25, WEEK_RESET]]);
});

test("a nonzero ratio wins over the counts, and a zero month ratio stays zero", async (t) => {
  const points = await readPoints(t, { limit_5h: { used_ratio: 0.5, reset_time: iso(RESET) },
    limit_month_total: { used_ratio: 0, reset_time: iso(WEEK_RESET) } }, {
    usage: { limit: "100", used: "90", resetTime: iso(WEEK_RESET) },
    limits: [fiveHourCount({ limit: "100", used: "10", resetTime: iso(RESET) })],
  });
  assert.deepEqual(points, [["main", "five_hour", 50, RESET], ["main", "month", 0, WEEK_RESET]]);
});

for (const [name, detail] of [
  ["another quota period", { limit: "100", used: "40", resetTime: iso(RESET + 5_001) }],
  ["a zero limit", { limit: "0", used: "40", resetTime: iso(RESET) }],
  ["remaining above the limit", { limit: "100", remaining: "101", resetTime: iso(RESET) }],
  ["a fractional count", { limit: "100", used: "4.5", resetTime: iso(RESET) }],
  ["a negative count", { limit: 100, used: -1, resetTime: iso(RESET) }],
  ["no reset", { limit: "100", used: "40" }],
  ["no counts", { resetTime: iso(RESET) }],
] as const) {
  test(`a zero ratio stays zero for counts with ${name}`, async (t) => {
    const points = await readPoints(t, { limit_5h: RATIO_ZERO.limit_5h }, { limits: [fiveHourCount(detail)] });
    assert.deepEqual(points, [["main", "five_hour", 0, RESET]]);
  });
}

test("a zero week ratio with no reset returns only bad_reset, also with counts", async (t) => {
  const s = setup(t, { limit_7d: { used_ratio: 0 } }, 200, { usage: { limit: "1", used: "1", resetTime: iso(WEEK_RESET) } });
  s.put();
  assert.deepEqual(await s.adapter.readLimits(s.ctx), err("bad_reset"));
});

for (const [name, usage, pct] of [
  ["a bad used count and a good remaining count", { limit: "100", used: "4.5", remaining: "40" }, 0],
  ["counts from another period", { limit: "100", used: "40", resetTime: iso(WEEK_RESET - 5_001) }, 0],
  ["a reset exactly 5 s apart", { limit: "100", used: "40", resetTime: iso(WEEK_RESET + 5_000) }, 40],
] as const) {
  test(`a zero week ratio with ${name} gives ${pct} percent`, async (t) => {
    const points = await readPoints(t, { limit_7d: RATIO_ZERO.limit_7d },
      { usage: { resetTime: iso(WEEK_RESET), ...usage } });
    assert.deepEqual(points, [["main", "week", pct, WEEK_RESET]]);
  });
}

for (const [index, pct] of [[15, 40], [16, 0]] as const) {
  test(`a five-hour count entry at index ${index} gives ${pct} percent`, async (t) => {
    const filler = Array.from({ length: index }, () => fiveHourCount({ limit: "100", used: "90" }, 60));
    const points = await readPoints(t, { limit_5h: RATIO_ZERO.limit_5h },
      { limits: [...filler, fiveHourCount({ limit: "100", used: "40", resetTime: iso(RESET) })] });
    assert.deepEqual(points, [["main", "five_hour", pct, RESET]]);
  });
}

test("a count list that is not an array leaves a zero ratio at zero", async (t) => {
  const points = await readPoints(t, { limit_5h: RATIO_ZERO.limit_5h },
    { limits: { 0: fiveHourCount({ limit: "100", used: "40", resetTime: iso(RESET) }) } });
  assert.deepEqual(points, [["main", "five_hour", 0, RESET]]);
});

test("a reply with no recognized window is unknown", async (t) => {
  const s = setup(t, { ignored: ENTRY });
  s.put();
  assert.deepEqual(await s.adapter.readLimits(s.ctx), err("shape"));
});

test("a guarded config command can opt in to Kimi in one folder", (t) => {
  const { env } = makeSandbox(t);
  const child = runGuardedBin(["config", "kimi_limits", "on"], env);
  assert.ifError(child.error);
  assert.equal(child.status, 0);
  assert.equal(JSON.parse(child.stdout).data.kimi_limits, "on");
});
