import http from "node:http";
import https from "node:https";
import tls from "node:tls";
import { syncBuiltinESMExports } from "node:module";

const MESSAGE = "Network is disabled in tests";

export function installNetworkGuard(onAttempt = () => {}) {
  const deny = () => {
    onAttempt();
    throw new Error(MESSAGE);
  };
  http.request = deny;
  https.request = deny;
  tls.connect = deny;
  globalThis.fetch = deny;
  syncBuiltinESMExports();
}

if (process.env.TOKENMETER_TEST_NET_GUARD === "1") {
  // A command can catch the error. Fail the child even if it reports success.
  let attempted = false;
  installNetworkGuard(() => { attempted = true; });
  process.once("exit", () => {
    if (!attempted) return;
    process.stderr.write(`${MESSAGE}\n`);
    process.exitCode = 1;
  });
}
