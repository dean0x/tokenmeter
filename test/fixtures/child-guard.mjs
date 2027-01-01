import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { join, win32 } from "node:path";
import { REPO_ROOT, assertBinPaths, assertChildEnv, isSandboxPath } from "../sandbox.ts";

const MESSAGE = "Keychain access is disabled in tests";
const METHODS = ["spawn", "spawnSync", "execFile", "execFileSync", "exec", "execSync", "fork"];
const SECURITY_WORD = /(?:^|[\s/\\'"`;&|()<>=])security(?=$|[\s'"`;&|()<>])/i;

function mentionsKeychain(text) {
  return typeof text === "string" && (text.includes("find-generic-password") || SECURITY_WORD.test(text));
}

const DEVIN_HELPERS = [join(REPO_ROOT, "src", "devin-read.ts"), join(REPO_ROOT, "dist", "devin-read.js")];

// The one start with an empty environment: the Devin helper of this repo. It opens
// only the database of its request, which must be in the sandbox.
function isDevinHelperStart(name, file, args, options) {
  if (name !== "spawnSync" || file !== process.execPath || options?.shell !== false || options.cwd !== "/") return false;
  if (args.length !== 2 || args[0] !== "--no-warnings" || !DEVIN_HELPERS.includes(args[1])) return false;
  if (!options.env || Object.keys(options.env).length > 0) return false;
  try {
    return isSandboxPath(JSON.parse(options.input).path);
  } catch {
    return false;
  }
}

export function installChildGuard(onAttempt = () => {}) {
  for (const name of METHODS) {
    const method = childProcess[name];
    childProcess[name] = function (...call) {
      const [file, second, third] = call;
      const args = Array.isArray(second) ? second : [];
      const options = Array.isArray(second) ? third : second;
      const fileName = file instanceof URL ? file.pathname : file;
      const isSecurity = typeof fileName === "string" && win32.basename(fileName).toLowerCase() === "security";
      const isCommand = name === "exec" || name === "execSync" || Boolean(options?.shell);
      if (isSecurity || (isCommand && mentionsKeychain(file)) || args.some(mentionsKeychain)) {
        onAttempt();
        throw new Error(MESSAGE);
      }
      const tool = typeof fileName === "string" ? win32.basename(fileName) : "";
      // Only grok starts in the root folder.
      const toolFixture = name === "spawn" && options?.shell === false && options.detached === true &&
        ["codex", "agy", "grok"].includes(tool) && isSandboxPath(fileName) &&
        (isSandboxPath(options.cwd) || (tool === "grok" && options.cwd === "/"));
      if (!isDevinHelperStart(name, file, args, options)) assertChildEnv(options?.env, {}, toolFixture);
      const isBin = (value) => typeof value === "string" && /[/\\]bin[/\\]tokenmeter\.js$/.test(value);
      const binIndex = args.findIndex(isBin);
      if (isBin(fileName)) assertBinPaths(args);
      else if (binIndex >= 0) assertBinPaths(args.slice(binIndex + 1));
      return Reflect.apply(method, this, call);
    };
  }
  syncBuiltinESMExports();
}

if (process.env.TOKENMETER_TEST_NET_GUARD === "1") {
  let attempted = false;
  installChildGuard(() => { attempted = true; });
  process.once("exit", () => {
    if (!attempted) return;
    process.stderr.write(`${MESSAGE}\n`);
    process.exitCode = 1;
  });
}
