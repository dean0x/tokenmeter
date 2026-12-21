import "./isolate.ts";

import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { IncomingHttpHeaders } from "node:http";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { asRow, err, ok } from "../src/core.ts";
import { httpsGetJson, httpsPostConnectJson, type HttpsRequest } from "../src/https.ts";
import { installSuiteGuard } from "./helpers.ts";

installSuiteGuard();

const DEST = Object.freeze({ host: "limits.example.invalid", path: "/v1/usage" });
const AUTH = "Bearer synthetic-test-value";
const JSON_HEADERS = { "content-type": "application/json" };
const CAP = 64 * 1024;

function fakeTransport() {
  const req = new EventEmitter();
  const calls: Parameters<HttpsRequest>[0][] = [];
  let respond: Parameters<HttpsRequest>[1] | undefined;
  const end = (...args: [data?: string]) => req.emit("sent", ...args);
  const destroy = () => req.emit("destroyed");
  const transport: HttpsRequest = (options, onResponse) => {
    calls.push(options);
    respond = onResponse;
    return Object.assign(req, { end, destroy });
  };
  return {
    req, calls, transport,
    respond(statusCode: number, headers: IncomingHttpHeaders = JSON_HEADERS) {
      assert.ok(respond);
      const stream = Object.assign(new PassThrough(), { statusCode, headers });
      respond(stream);
      return stream;
    },
  };
}

const CANCELLATION = { signal: new AbortController().signal, mayContinue: () => true };

test("TP-76: sends one GET with fixed TLS and headers", async (t) => {
  // Replace the test process view. Do not change the native environment.
  const previous = process.env;
  process.env = { ...previous, NODE_TLS_REJECT_UNAUTHORIZED: "0" };
  t.after(() => { process.env = previous; });
  const fake = fakeTransport();
  const sent = t.mock.fn();
  fake.req.once("sent", sent);
  const result = httpsGetJson(DEST, AUTH, { ...CANCELLATION, transport: fake.transport });
  assert.equal(sent.mock.callCount(), 1, "end must run before the first await");
  assert.deepEqual(sent.mock.calls[0]?.arguments, []);
  assert.equal(fake.calls.length, 1);
  const opts = fake.calls[0];
  assert.equal(opts?.hostname, DEST.host);
  assert.equal(opts?.path, DEST.path);
  assert.equal(opts?.protocol, "https:");
  assert.equal(opts?.port, 443);
  assert.equal(opts?.method, "GET");
  assert.equal(opts?.rejectUnauthorized, true);
  assert.equal(opts?.agent, false);
  const headers = asRow(opts?.headers);
  assert.ok(headers);
  const { "User-Agent": userAgent, ...otherHeaders } = headers;
  assert.match(String(userAgent), /^tokenmeter\/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/);
  assert.deepEqual(otherHeaders, { Authorization: AUTH, Accept: "application/json", "Accept-Encoding": "identity" });
  fake.respond(200, { "content-type": "application/json; charset=utf-8" }).end('{"used":1}');
  assert.deepEqual(await result, ok({ used: 1 }));
});

test("sends one Connect JSON POST with fixed TLS, headers and body", async (t) => {
  const fake = fakeTransport();
  const sent = t.mock.fn();
  fake.req.on("sent", sent);
  const result = httpsPostConnectJson(DEST, AUTH, { ...CANCELLATION, transport: fake.transport });
  assert.equal(fake.calls.length, 1);
  const options = fake.calls[0];
  assert.ok(options);
  const headers = asRow(options.headers);
  assert.ok(headers);
  const { "User-Agent": userAgent, ...otherHeaders } = headers;
  assert.match(String(userAgent), /^tokenmeter\/\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/);
  assert.deepEqual({ ...options, headers: otherHeaders }, {
    protocol: "https:", hostname: DEST.host, port: 443, path: DEST.path, method: "POST",
    agent: false, rejectUnauthorized: true,
    headers: {
      Authorization: AUTH, Accept: "application/json", "Accept-Encoding": "identity",
      "Content-Type": "application/json", "Connect-Protocol-Version": "1", "Content-Length": "2",
    },
  });
  assert.deepEqual(sent.mock.calls.map((call) => call.arguments), [["{}"]]);
  fake.respond(200).end('{"used":1}');
  assert.deepEqual(await result, ok({ used: 1 }));
});

for (const [status, code] of [[302, "moved"], [401, "auth"], [403, "auth"], [429, "rate"], [201, "error"], [500, "error"]] as const) {
  test(`TP-75: HTTP ${status} gives ${code} and ends the only request`, async (t) => {
    const fake = fakeTransport();
    const destroy = t.mock.fn();
    fake.req.once("destroyed", destroy);
    const result = httpsGetJson(DEST, AUTH, { ...CANCELLATION, transport: fake.transport });
    fake.respond(status, { ...JSON_HEADERS, location: "https://other.example.invalid/" });
    assert.deepEqual(await result, err(code));
    assert.equal(fake.calls.length, 1);
    assert.equal(destroy.mock.callCount(), 1);
  });
}

for (const [name, headers, body] of [
  ["non-JSON content type", { "content-type": "text/html" }, "{}"],
  ["missing content type", {}, "{}"],
  ["encoded body", { ...JSON_HEADERS, "content-encoding": "gzip" }, "{}"],
  ["bad JSON", JSON_HEADERS, "reply-canary-not-for-output"],
  ["invalid UTF-8 inside a JSON string", JSON_HEADERS, Buffer.from([0x22, 0xff, 0x22])],
] as const) {
  test(`TP-75: refuses ${name} with a fixed code`, async () => {
    const fake = fakeTransport();
    const result = httpsGetJson(DEST, AUTH, { ...CANCELLATION, transport: fake.transport });
    fake.respond(200, headers).end(body);
    assert.deepEqual(await result, err("shape"));
  });
}

test("TP-75: refuses an array of content encodings", async () => {
  const fake = fakeTransport();
  const headers: Record<string, string | string[]> = { ...JSON_HEADERS, "content-encoding": ["identity"] };
  const result = httpsGetJson(DEST, AUTH, { ...CANCELLATION, transport: fake.transport });
  fake.respond(200, headers).end("{}");
  assert.deepEqual(await result, err("shape"));
});

test("TP-75: refuses a string chunk with valid JSON", async () => {
  const fake = fakeTransport();
  const result = httpsGetJson(DEST, AUTH, { ...CANCELLATION, transport: fake.transport });
  fake.respond(200).setEncoding("utf8").end("{}");
  assert.deepEqual(await result, err("shape"));
});

test("TP-75: accepts exactly 64 KiB of JSON with identity encoding", async () => {
  const fake = fakeTransport();
  const result = httpsGetJson(DEST, AUTH, { ...CANCELLATION, transport: fake.transport });
  fake.respond(200, { ...JSON_HEADERS, "content-encoding": "identity" }).end(`{}${" ".repeat(CAP - 2)}`);
  assert.deepEqual(await result, ok({}));
});

test("TP-75: counts bytes across chunks and destroys the request before the body ends", async (t) => {
  const fake = fakeTransport();
  const destroy = t.mock.fn();
  fake.req.once("destroyed", destroy);
  const result = httpsGetJson(DEST, AUTH, { ...CANCELLATION, transport: fake.transport });
  const res = fake.respond(200);
  res.write(`"${"x".repeat(CAP - 2)}`);
  res.write("é");
  assert.deepEqual(await result, err("too_large"));
  assert.equal(destroy.mock.callCount(), 1);
});

test("TP-75: the total deadline ends a request with no complete reply", async (t) => {
  const fake = fakeTransport();
  const destroy = t.mock.fn();
  fake.req.once("destroyed", destroy);
  const timer = t.mock.method(globalThis, "setTimeout");
  const result = httpsGetJson(DEST, AUTH, { ...CANCELLATION, transport: fake.transport });
  const deadline = timer.mock.calls[0];
  assert.ok(deadline);
  assert.equal(deadline.arguments[1], 5_000);
  deadline.arguments[0]();
  assert.deepEqual(await result, err("timeout"));
  assert.equal(destroy.mock.callCount(), 1);
});

test("TP-77: a false recheck or an already aborted signal gives no request", async () => {
  const fake = fakeTransport();
  const ctx = { ...CANCELLATION, transport: fake.transport };
  assert.deepEqual(await httpsGetJson(DEST, AUTH, { ...ctx, mayContinue: () => false }), err("off"));
  assert.deepEqual(await httpsGetJson(DEST, AUTH, { ...ctx, signal: AbortSignal.abort() }), err("timeout"));
  assert.equal(fake.calls.length, 0);
});

test("TP-77: catches an abort in the request constructor and does not send", async (t) => {
  const fake = fakeTransport();
  const abort = new AbortController();
  const sent = t.mock.fn();
  const destroy = t.mock.fn();
  fake.req.once("sent", sent).once("destroyed", destroy);
  const transport: HttpsRequest = (...args) => {
    abort.abort("abort-canary-not-for-output");
    return fake.transport(...args);
  };
  const result = httpsGetJson(DEST, AUTH, { ...CANCELLATION, signal: abort.signal, transport });
  assert.deepEqual(await result, err("timeout"));
  assert.equal(destroy.mock.callCount(), 1);
  assert.equal(sent.mock.callCount(), 0);
});

test("TP-77: an abort after send destroys the request and drops a late reply", async (t) => {
  const fake = fakeTransport();
  const abort = new AbortController();
  const destroy = t.mock.fn();
  fake.req.once("destroyed", destroy);
  const result = httpsGetJson(DEST, AUTH, { ...CANCELLATION, signal: abort.signal, transport: fake.transport });
  abort.abort("abort-canary-not-for-output");
  fake.respond(200).end("{}");
  assert.deepEqual(await result, err("timeout"));
  assert.equal(destroy.mock.callCount(), 1);
});

for (const [name, dest] of [
  ["host with a scheme", { ...DEST, host: "http://limits.example.invalid" }],
  ["host with a port", { ...DEST, host: "limits.example.invalid:8443" }],
  ["host over 253 characters", { ...DEST, host: "a".repeat(254) }],
  ["path with a scheme", { ...DEST, path: "https://other.example.invalid/" }],
  ["path with an authority", { ...DEST, path: "//other.example.invalid/" }],
  ["path with a dot segment", { ...DEST, path: "/v1/../usage" }],
  ["path with a query", { ...DEST, path: "/v1/usage?value=not-for-url" }],
  ["path over 2048 characters", { ...DEST, path: "/" + "a".repeat(2048) }],
] as const) {
  test(`TP-77: refuses a ${name} before transport`, async () => {
    const fake = fakeTransport();
    fake.req.once("sent", () => fake.respond(200).end("{}"));
    assert.deepEqual(await httpsGetJson(dest, AUTH, { ...CANCELLATION, transport: fake.transport }), err("error"));
    assert.equal(fake.calls.length, 0);
  });
}

test("a transport exception or stream error returns only a fixed code", async () => {
  const failure = new Error("transport-canary-not-for-output");
  const throwing = httpsGetJson(DEST, AUTH, { ...CANCELLATION, transport: () => { throw failure; } });
  assert.deepEqual(await throwing, err("error"));
  const fake = fakeTransport();
  const result = httpsGetJson(DEST, AUTH, { ...CANCELLATION, transport: fake.transport });
  fake.respond(200).destroy(failure);
  assert.deepEqual(await result, err("error"));
});

test("a request error or close before the reply returns a fixed error", async () => {
  for (const event of ["error", "close"]) {
    const fake = fakeTransport();
    const result = httpsGetJson(DEST, AUTH, { ...CANCELLATION, transport: fake.transport });
    fake.req.emit(event, new Error("transport-canary-not-for-output"));
    assert.deepEqual(await result, err("error"));
  }
});

test("a reply that closes before its end is not parsed", async () => {
  const fake = fakeTransport();
  const result = httpsGetJson(DEST, AUTH, { ...CANCELLATION, transport: fake.transport });
  const res = fake.respond(200);
  res.write("{}");
  res.destroy();
  assert.deepEqual(await result, err("error"));
});
