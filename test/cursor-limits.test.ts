import "./isolate.ts";

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { asRow, err, ok } from "../src/core.ts";
import { createCursorAdapter } from "../src/cursor-limits.ts";
import type { HttpsRequest } from "../src/https.ts";
import type { FetchCtx } from "../src/limits-store.ts";
import type { readCursorKeychain } from "../src/spawn.ts";
import { installSuiteGuard } from "./helpers.ts";

installSuiteGuard();

const NOW = 1_793_707_200_000;
const DAY = 86_400_000;
const WEEK_RESET = NOW + 5 * DAY;
const MONTH_RESET = NOW + 20 * DAY;
const JWT_EXP = NOW / 1_000 + 300;
const TOKEN = jwt({ exp: JWT_EXP, host: "claim.example.invalid", path: "/claim" });
const PLAN = { planInfo: { billingCycleEnd: MONTH_RESET + DAY, includedUsageResetsAt: String(WEEK_RESET) } };
const USAGE = { billingCycleEnd: String(MONTH_RESET), planUsage: { totalPercentUsed: 42.5 } };
const INDIVIDUAL = { individualUsed: "1234", individualLimit: "5000" };
const PATHS = ["GetCurrentPeriodUsage", "GetPlanInfo", "GetHardLimit"].map((rpc) => `/aiserver.v1.DashboardService/${rpc}`);

type Keychain = (opts: Parameters<typeof readCursorKeychain>[0]) => ReturnType<typeof readCursorKeychain>;
type Reply = { readonly status?: number; readonly body?: unknown };

function jwt(payload: unknown): string {
  return `e30.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.c2ln`;
}

function fakeResponses(replies: readonly Reply[], autoReply: boolean) {
  const calls: Parameters<HttpsRequest>[0][] = [];
  const bodies: (string | undefined)[] = [];
  const respond: (() => void)[] = [];
  const transport: HttpsRequest = (options, onResponse) => {
    const reply = replies[calls.length];
    calls.push(options);
    const request = new EventEmitter();
    const send = () => {
      const stream = Object.assign(new PassThrough(), {
        statusCode: reply?.status ?? 200,
        headers: { "content-type": "application/json", location: "https://reply.example.invalid/" },
      });
      onResponse(stream);
      stream.end(JSON.stringify(reply?.body === undefined ? {} : reply.body));
    };
    return Object.assign(request, {
      end(body?: string) {
        bodies.push(body);
        if (autoReply) send();
        else respond.push(send);
      },
      destroy() {},
    });
  };
  return { calls, bodies, respond, transport };
}

function setup(opts: {
  readonly platform?: NodeJS.Platform;
  readonly keychain?: Keychain;
  readonly replies?: readonly Reply[];
  readonly autoReply?: boolean;
} = {}) {
  const fake = fakeResponses(opts.replies ?? [{ body: USAGE }, { body: PLAN }, { body: {} }], opts.autoReply ?? true);
  const reads: Parameters<Keychain>[0][] = [];
  const keychain: Keychain = async (request) => {
    reads.push(request);
    return opts.keychain === undefined ? ok(TOKEN) : opts.keychain(request);
  };
  const adapter = createCursorAdapter({ transport: fake.transport, platform: opts.platform ?? "darwin", keychain });
  return { ...fake, reads, adapter };
}

function context(overrides: Partial<FetchCtx> = {}): FetchCtx {
  return {
    dataDir: "/unused/data", homeDir: "/unused/home", nowMs: NOW,
    env: { HTTPS_PROXY: "https://env.example.invalid/" },
    mayContinue: () => true, signal: new AbortController().signal,
    ...overrides,
  };
}

function included(pct = 42.5, window = "month", resets_at = MONTH_RESET) {
  return { pool: "included", window, pct, resets_at, unit: "percent", at: NOW, over: false };
}

function spend(used_cents: number, limit_cents: number, pct: number, over = false) {
  return { pool: "spend", window: "month", used_cents, limit_cents, pct, resets_at: MONTH_RESET, unit: "usd", at: NOW, over };
}

function reading(...windows: readonly object[]) {
  return ok({ plan: "other", windows });
}

function replies(usage: unknown = USAGE, plan: unknown = PLAN, hard: unknown = {}): readonly Reply[] {
  return [{ body: usage }, { body: plan }, { body: hard }];
}

test("off and expired passes stop before the platform check or any I/O", async () => {
  const fake = setup({ platform: "linux" });
  assert.deepEqual(await fake.adapter.readLimits(context({ mayContinue: () => false })), err("off"));
  assert.deepEqual(await fake.adapter.readLimits(context({ signal: AbortSignal.abort() })), err("timeout"));
  assert.equal(fake.reads.length, 0);
  assert.equal(fake.calls.length, 0);
});

test("non-macOS gives unsupported without a keychain read or request", async () => {
  const fake = setup({ platform: "linux" });
  assert.deepEqual(await fake.adapter.readLimits(context()), err("unsupported"));
  assert.equal(fake.reads.length, 0);
  assert.equal(fake.calls.length, 0);
});

test("holdKey returns an error without a keychain read or request", async () => {
  const fake = setup();
  assert.deepEqual(await fake.adapter.holdKey(context()), err("error"));
  assert.equal(fake.reads.length, 0);
  assert.equal(fake.calls.length, 0);
});

test("passes the current permission check to the keychain and rechecks after the read", async () => {
  let allowed = true;
  const fake = setup({ keychain: async ({ mayStart }) => {
    assert.equal(mayStart?.(), true);
    allowed = false;
    assert.equal(mayStart?.(), false);
    return ok(TOKEN);
  } });
  assert.deepEqual(await fake.adapter.readLimits(context({ mayContinue: () => allowed })), err("off"));
  assert.equal(fake.calls.length, 0);
});

test("an abort during the keychain read wins over a keychain failure", async () => {
  const abort = new AbortController();
  const fake = setup({ keychain: async () => { abort.abort(); return err("missing"); } });
  assert.deepEqual(await fake.adapter.readLimits(context({ signal: abort.signal })), err("timeout"));
  assert.equal(fake.calls.length, 0);
});

for (const [failure, code] of [
  ["unsupported", "unsupported"], ["unsafe", "unsafe"], ["missing", "missing"], ["denied", "auth"],
  ["timeout", "auth"], ["output_limit", "bad_token"], ["aborted", "off"], ["error", "error"],
] as const) {
  test(`keychain ${failure} gives ${code} without a request`, async () => {
    const fake = setup({ keychain: async () => err(failure) });
    assert.deepEqual(await fake.adapter.readLimits(context()), err(code));
    assert.equal(fake.calls.length, 0);
  });
}

for (const [name, token] of [
  ["empty output", ""], ["over 8 KiB", jwt({ exp: JWT_EXP, padding: "x".repeat(8_192) })],
  ["two segments", "e30.c2ln"], ["an empty segment", "e30..c2ln"], ["a padded segment", `${TOKEN}=`],
  ["a trailing newline", `${TOKEN}\n`], ["non-UTF-8 payload", "e30.eyL_In0.c2ln"], ["bad JSON", "e30.bm90LWpzb24.c2ln"],
  ["an invalid base64url payload", `e30.${Buffer.from(JSON.stringify({ exp: JWT_EXP })).toString("base64url")}A.c2ln`],
  ["a non-object payload", jwt([JWT_EXP])], ["no exp", jwt({})], ["text exp", jwt({ exp: String(JWT_EXP) })],
  ["fractional exp", jwt({ exp: JWT_EXP + 0.5 })], ["unsafe exp", jwt({ exp: Number.MAX_SAFE_INTEGER + 1 })],
  ["non-positive exp", jwt({ exp: 0 })],
] as const) {
  test(`rejects ${name} before any request`, async () => {
    const fake = setup({ keychain: async () => ok(token) });
    assert.deepEqual(await fake.adapter.readLimits(context()), err("bad_token"));
    assert.equal(fake.calls.length, 0);
  });
}

test("a token with less than 300 seconds left gives expired and no request", async () => {
  const fake = setup({ keychain: async () => ok(jwt({ exp: JWT_EXP - 1 })) });
  assert.deepEqual(await fake.adapter.readLimits(context()), err("expired"));
  assert.equal(fake.calls.length, 0);
});

test("starts all three fixed POSTs before any reply and keeps the token out of the reading and key", async (t) => {
  const fake = setup({ replies: replies({ ...USAGE, spendLimitUsage: INDIVIDUAL }), autoReply: false });
  const capture = t.mock.fn();
  const abort = new AbortController();
  t.after(() => abort.abort());
  const pending = fake.adapter.readLimits(context({ signal: abort.signal }), capture);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(fake.calls.map((call) => [call.hostname, call.path, call.method]), PATHS.map((path) => ["api2.cursor.sh", path, "POST"]));
  for (const call of fake.calls) {
    const headers = asRow(call.headers);
    assert.ok(headers);
    const { Authorization, ...otherHeaders } = headers;
    assert.equal(Authorization, `Bearer ${TOKEN}`);
    assert.ok(!JSON.stringify({ ...call, headers: otherHeaders }).includes(TOKEN));
  }
  assert.deepEqual(fake.bodies, ["{}", "{}", "{}"]);
  for (const send of fake.respond) send();
  assert.deepEqual(await pending, reading(included(), spend(1234, 5000, 24.68)));
  assert.equal(fake.reads.length, 1);
  assert.equal(capture.mock.callCount(), 0);
});

test("one refused request stops the attempt even if the switch comes back on", async () => {
  const fake = setup();
  let refused = false;
  const mayContinue = () => {
    if (fake.calls.length !== 1 || refused) return true;
    refused = true;
    return false;
  };
  assert.deepEqual(await fake.adapter.readLimits(context({ mayContinue })), err("off"));
  assert.equal(fake.calls.length, 1);
});

test("a switch change takes priority over HTTP failures", async (t) => {
  const fake = setup({ autoReply: false, replies: [{ status: 429 }, { status: 401 }, { status: 500 }] });
  const abort = new AbortController();
  t.after(() => abort.abort());
  let allowed = true;
  const pending = fake.adapter.readLimits(context({ signal: abort.signal, mayContinue: () => allowed }));
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(fake.respond.length, 3);
  allowed = false;
  for (const send of fake.respond) send();
  assert.deepEqual(await pending, err("off"));
});

for (const [status, code] of [[302, "moved"], [401, "auth"], [403, "auth"], [429, "rate"], [404, "error"], [415, "error"]] as const) {
  test(`usage HTTP ${status} gives ${code} before a plan failure`, async () => {
    const fake = setup({ replies: [{ status }, { status: 500 }, { status: 500 }] });
    assert.deepEqual(await fake.adapter.readLimits(context()), err(code));
    assert.equal(fake.calls.length, 3);
  });
}

test("a plan transport failure gives error before any decode", async () => {
  const fake = setup({ replies: [{ body: [] }, { status: 429 }, { status: 500 }] });
  assert.deepEqual(await fake.adapter.readLimits(context()), err("error"));
});

test("a hard limit transport failure keeps the included and individual spend windows", async () => {
  const fake = setup({ replies: [{ body: { ...USAGE, spendLimitUsage: INDIVIDUAL } }, { body: PLAN }, { status: 500 }] });
  assert.deepEqual(await fake.adapter.readLimits(context()), reading(included(), spend(1234, 5000, 24.68)));
});

for (const [name, input, code] of [
  ["an absent planUsage", replies({}), "unsupported"], ["a non-object planUsage", replies({ planUsage: null }), "shape"],
  ["a non-object usage reply", replies([]), "shape"], ["an absent planInfo", replies(USAGE, {}), "shape"],
  ["a non-object planInfo", replies(USAGE, { planInfo: [] }), "shape"], ["a non-object plan reply", replies(USAGE, false), "shape"],
  ["a non-object hard limit reply", replies(USAGE, PLAN, "invalid"), "shape"],
  ["no usable windows", replies({ planUsage: {} }), "unsupported"],
] as const) {
  test(`${name} gives ${code}`, async () => {
    assert.deepEqual(await setup({ replies: input }).adapter.readLimits(context()), err(code));
  });
}

for (const period of [undefined, 0, "UNSPECIFIED", "INCLUDED_USAGE_PERIOD_UNSPECIFIED", 1, "MONTHLY", "INCLUDED_USAGE_PERIOD_MONTHLY"]) {
  test(`period ${String(period)} uses the month reset from usage first`, async () => {
    const plan = { planInfo: { ...PLAN.planInfo, includedUsagePeriod: period } };
    const fake = setup({ replies: replies(USAGE, plan) });
    assert.deepEqual(await fake.adapter.readLimits(context()), reading(included()));
  });
}

for (const period of [2, "WEEKLY", "INCLUDED_USAGE_PERIOD_WEEKLY"]) {
  test(`period ${String(period)} uses the week reset for included and the month reset for spend`, async () => {
    const plan = { planInfo: { ...PLAN.planInfo, includedUsagePeriod: period } };
    const fake = setup({ replies: replies({ ...USAGE, spendLimitUsage: INDIVIDUAL }, plan) });
    assert.deepEqual(await fake.adapter.readLimits(context()), reading(included(42.5, "week", WEEK_RESET), spend(1234, 5000, 24.68)));
  });
}

test("an unknown period keeps spend but omits included", async () => {
  const plan = { planInfo: { ...PLAN.planInfo, includedUsagePeriod: "QUARTERLY" } };
  const fake = setup({ replies: replies({ ...USAGE, spendLimitUsage: INDIVIDUAL }, plan) });
  assert.deepEqual(await fake.adapter.readLimits(context()), reading(spend(1234, 5000, 24.68)));
});

test("uses plan billingCycleEnd when usage has no positive reset and computes the fallback percent", async () => {
  const fake = setup({ replies: replies({ billingCycleEnd: "0", planUsage: { includedSpend: "1", limit: 4 } }) });
  assert.deepEqual(await fake.adapter.readLimits(context()), reading(included(25, "month", MONTH_RESET + DAY)));
});

for (const [name, usage, pct] of [
  ["an explicit zero", { totalPercentUsed: 0, includedSpend: 3, limit: 4 }, 0],
  ["a direct percent above 100", { totalPercentUsed: 200 }, 100],
  ["a fallback percent above 100", { includedSpend: 10, limit: 5 }, 100],
  ["an absent includedSpend", { limit: 5 }, 0],
] as const) {
  test(`${name} shows ${pct} percent`, async () => {
    const fake = setup({ replies: replies({ ...USAGE, planUsage: usage }) });
    assert.deepEqual(await fake.adapter.readLimits(context()), reading(included(pct)));
  });
}

for (const pct of [-1, "42.5", null]) {
  test(`percent ${String(pct)} fails the whole reply despite valid spend`, async () => {
    const fake = setup({ replies: replies({ ...USAGE, planUsage: { totalPercentUsed: pct }, spendLimitUsage: INDIVIDUAL }) });
    assert.deepEqual(await fake.adapter.readLimits(context()), err("bad_percent"));
  });
}

for (const [name, usageReset, plan, code] of [
  ["the sample time", NOW, PLAN, "bad_reset"],
  ["no reset", 0, { planInfo: {} }, "bad_reset"],
  ["over 31 days and 5 minutes", NOW + 31 * DAY + 300_001, PLAN, "bad_reset"],
  ["over 8 days for a week", MONTH_RESET, { planInfo: { includedUsagePeriod: 2, includedUsageResetsAt: NOW + 8 * DAY + 1 } }, "bad_reset"],
  ["a fractional reset", MONTH_RESET + 0.5, PLAN, "shape"],
] as const) {
  test(`${name} fails the whole reply with ${code}`, async () => {
    const fake = setup({ replies: replies({ ...USAGE, billingCycleEnd: usageReset, spendLimitUsage: INDIVIDUAL }, plan) });
    assert.deepEqual(await fake.adapter.readLimits(context()), err(code));
  });
}

for (const [name, spendLimitUsage, hard, expected] of [
  ["team pool", { ...INDIVIDUAL, pooledLimit: "1000", limitType: "team" }, { hardLimit: 50 }, []],
  ["individual limit", { individualLimit: "5000" }, { hardLimit: 60, noUsageBasedAllowed: true }, [spend(0, 5000, 0)]],
  ["individual overage", { individualUsed: 7500, individualLimit: 5000 }, {}, [spend(7500, 5000, 100, true)]],
  ["hard limit fallback", { limitType: "team", pooledLimit: 0, individualUsed: 1000 }, { hardLimit: "20" }, [spend(1000, 2000, 50)]],
  ["fallback without spend details", undefined, { hardLimit: 20 }, [spend(0, 2000, 0)]],
  ["on-demand disabled", { individualUsed: 1000 }, { hardLimit: 20, noUsageBasedAllowed: true }, []],
  ["unlimited sentinel", {}, { hardLimit: 2147483647 }, []],
  ["zero hard limit", {}, { hardLimit: 0 }, []],
  ["used above 1e9", { individualUsed: 1_000_000_001, individualLimit: 5000 }, {}, []],
  ["limit above 1e9", { individualLimit: 1_000_000_001 }, { hardLimit: 50 }, []],
  ["fallback above 1e9 cents", {}, { hardLimit: 10_000_001 }, []],
  ["exactly 1e9 cents", { individualUsed: 1e9, individualLimit: 1e9 }, {}, [spend(1e9, 1e9, 100)]],
] as const) {
  test(`applies the spend rule for ${name}`, async () => {
    const fake = setup({ replies: replies({ ...USAGE, spendLimitUsage }, PLAN, hard) });
    assert.deepEqual(await fake.adapter.readLimits(context()), reading(included(), ...expected));
  });
}

for (const amount of [-1, 1.5, "1.5", "1e2", "-1", "1\n", "9007199254740992", "00000000000000001", null, Number.MAX_SAFE_INTEGER + 1]) {
  test(`rejects invalid amount ${JSON.stringify(amount)} with shape`, async () => {
    const fake = setup({ replies: replies({ ...USAGE, spendLimitUsage: { ...INDIVIDUAL, individualUsed: amount } }) });
    assert.deepEqual(await fake.adapter.readLimits(context()), err("shape"));
  });
}

for (const [section, field, amount] of [
  ["planUsage", "includedSpend", -1],
  ["planUsage", "limit", "1.5"],
  ["spendLimitUsage", "pooledLimit", null],
  ["spendLimitUsage", "individualLimit", -1],
  ["spendLimitUsage", "individualUsed", "1.5"],
] as const) {
  test(`rejects malformed ${section}.${field} with shape`, async () => {
    const usage = {
      ...USAGE,
      planUsage: { ...USAGE.planUsage, includedSpend: 100, limit: 400 },
      spendLimitUsage: { pooledLimit: 1000, individualLimit: 0, individualUsed: 100 },
    };
    const fake = setup({ replies: replies({ ...usage, [section]: { ...usage[section], [field]: amount } }) });
    assert.deepEqual(await fake.adapter.readLimits(context()), err("shape"));
  });
}

for (const spendLimitUsage of [null, [], "x"]) {
  test(`rejects non-object spendLimitUsage ${JSON.stringify(spendLimitUsage)} with shape`, async () => {
    const fake = setup({ replies: replies({ ...USAGE, spendLimitUsage }) });
    assert.deepEqual(await fake.adapter.readLimits(context()), err("shape"));
  });
}

test("rejects a malformed includedUsageResetsAt with shape", async () => {
  const plan = { planInfo: { ...PLAN.planInfo, includedUsageResetsAt: "1.5" } };
  const fake = setup({ replies: replies(USAGE, plan) });
  assert.deepEqual(await fake.adapter.readLimits(context()), err("shape"));
});

test("a malformed hard limit amount fails the reply with shape", async () => {
  assert.deepEqual(await setup({ replies: replies(USAGE, PLAN, { hardLimit: -1 }) }).adapter.readLimits(context()), err("shape"));
});
