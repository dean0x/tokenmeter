import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createKimiAdapter } from "../../dist/kimi-limits.js";
import { refresh } from "../../dist/refresh.js";

assert.equal(process.env.TOKENMETER_TEST_NET_GUARD, "1");
const { HOME: homeDir, TOKENMETER_DATA_DIR: dataDir } = process.env;
assert.ok(homeDir && dataDir);
const now = Date.now();
let gets = 0;
const adapter = createKimiAdapter((options, respond) => {
  gets += 1;
  assert.equal(options.hostname, "api.kimi.com");
  assert.equal(options.path, "/coding/v1/usages");
  assert.equal(/^Bearer CANARY-7f3e\.[a-f0-9-]{36}$/.test(options.headers.Authorization), true);
  return { on() {}, destroy() {}, end() {
    const body = { usages: { limit_5h: { used_ratio: 0.25, reset_time: new Date(now + 60_000).toISOString() } },
      boosterWallet: { balance: "canary-7f3e-child-reply" } };
    respond(Object.assign(Readable.from([Buffer.from(JSON.stringify(body))]), {
      statusCode: 200, headers: { "content-type": "application/json" },
    }));
  } };
});
assert.ok((await refresh(dataDir, { homeDir, env: process.env, adapters: { kimi: adapter } })).ok);
assert.equal(gets, 1);
