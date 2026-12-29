// Import first in each test entry point, before any project module.
import { assertTestEnv, makeSandbox, SHELL_AGENT_VARIABLES } from "./sandbox.ts";

// A live app writes the real data folder. Tests do not probe it: a probe reads user data.
const box = makeSandbox({ after: (remove) => process.once("exit", remove) });
for (const name of SHELL_AGENT_VARIABLES) delete process.env[name];
Object.assign(process.env, box.env, { CODEX_HOME: box.home, KIMI_CODE_HOME: box.home });
assertTestEnv(process.env);
