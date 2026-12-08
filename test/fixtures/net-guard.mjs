import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import tls from "node:tls";

const MESSAGE = "Network is disabled in tests";

export function installNetworkGuard(onAttempt = () => {}) {
  function deny() {
    onAttempt();
    throw new Error(MESSAGE);
  }
  http.request = deny;
  http.get = deny;
  https.request = deny;
  https.get = deny;
  http2.connect = deny;
  net.connect = deny;
  net.createConnection = deny;
  tls.connect = deny;
  globalThis.fetch = deny;
  if (typeof globalThis.WebSocket === "function") globalThis.WebSocket = deny;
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
