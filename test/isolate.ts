// Import first in each test entry point, before any project module.
import { assertTestEnv, makeSandbox } from "./sandbox.ts";

// A live app writes the real data folder. Tests do not probe it: a probe reads user data.
const box = makeSandbox({ after: (remove) => process.once("exit", remove) });
Object.assign(process.env, box.env, { CODEX_HOME: box.home, KIMI_CODE_HOME: box.home });
assertTestEnv(process.env);
