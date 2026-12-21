// Import first in each test entry point, before any project module.
import assert from "node:assert/strict";
import { after } from "node:test";
import { compareDataDirs, snapshotRealDataDirs } from "./data-dir-guard.ts";
import { assertTestEnv, makeSandbox } from "./sandbox.ts";

const box = makeSandbox({ after: (remove) => process.once("exit", remove) });
Object.assign(process.env, box.env, { CODEX_HOME: box.home, KIMI_CODE_HOME: box.home });
assertTestEnv(process.env);

const before = snapshotRealDataDirs();
after((context) => {
  const { changed, diagnostics } = compareDataDirs(before);
  if ("diagnostic" in context) {
    for (const message of diagnostics) context.diagnostic(message);
  }
  assert.deepEqual(changed, [], "a real default data folder appeared, vanished, or changed identity");
});
