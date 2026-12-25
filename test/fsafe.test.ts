import "./isolate.ts";

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { linkFileExclusive, stageAtomic } from "../src/fsafe.ts";
import { makeSandbox } from "./sandbox.ts";

test("exclusive publication leaves a file that appeared after the stage alone", (t) => {
  const box = makeSandbox(t);
  const target = box.path("copy.jsonl");
  const staged = stageAtomic(target, "old task\n");
  assert.ok(staged.ok);
  writeFileSync(target, "first copy\n", { mode: 0o600 });

  const result = linkFileExclusive(staged.value, target);

  assert.equal(readFileSync(target, "utf8"), "first copy\n");
  assert.equal(result.ok ? "ok" : result.error.sys, "EEXIST");
});
