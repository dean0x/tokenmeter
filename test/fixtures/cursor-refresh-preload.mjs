import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { ok } from "../../dist/core.js";
import { createCursorAdapter } from "../../dist/cursor-limits.js";
import { refresh } from "../../dist/refresh.js";

assert.equal(process.env.TOKENMETER_TEST_NET_GUARD, "1");
const { HOME: homeDir, TOKENMETER_DATA_DIR: dataDir } = process.env;
assert.ok(homeDir && dataDir);
const now = Date.now();
const marker = "CANARY-7f3e";
const payload = Buffer.from(JSON.stringify({ exp: Math.floor(now / 1_000) + 3_600 })).toString("base64url");
const token = `${marker}.${payload}.test-only`;
const replies = new Map([
  ["GetCurrentPeriodUsage", {
    billingCycleEnd: now + 86_400_000, planUsage: { totalPercentUsed: 42.5 },
    spendLimitUsage: { individualUsed: "1234", individualLimit: "5000" },
  }],
  ["GetPlanInfo", { planInfo: { includedUsagePeriod: "MONTHLY" } }],
  ["GetHardLimit", {}],
]);
const calls = [];
let reads = 0;
const cursor = createCursorAdapter({
  platform: "darwin",
  keychain: async () => { reads += 1; return ok(token); },
  transport(options, respond) {
    assert.equal(options.hostname, "api2.cursor.sh");
    assert.equal(options.method, "POST");
    assert.ok(options.path.startsWith("/aiserver.v1.DashboardService/"));
    const rpc = options.path.split("/").at(-1);
    calls.push(rpc);
    const reply = replies.get(rpc);
    assert.ok(reply !== undefined);
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    return { on() {}, destroy() {}, end(body) {
      assert.equal(body, "{}");
      const json = JSON.stringify({ ...reply, ignored: `${marker}-child-reply` });
      respond(Object.assign(Readable.from([Buffer.from(json)]), {
        statusCode: 200, headers: { "content-type": "application/json" },
      }));
    } };
  },
});
assert.ok((await refresh(dataDir, { homeDir, env: process.env, adapters: { cursor } })).ok);
assert.equal(reads, 1);
assert.deepEqual(calls, process.env.NODE_DEBUG === "http" ? [] : [...replies.keys()]);
