import { isUtf8 } from "node:buffer";
import { request, type RequestOptions } from "node:https";
import { createRequire } from "node:module";
import type { Readable } from "node:stream";
import { debuglog } from "node:util";
import { asRow, err, parseJson, type Result } from "./core.ts";
import type { LimitFailure } from "./limits-store.ts";

const NETWORK_LOGS = ["http", "https", "net", "tls"].map((name) => debuglog(name));
const BODY_CAP = 64 * 1024;
const DEADLINE_MS = 5_000;
const HOST = /^[a-z0-9.-]{1,253}$/;
const PATH = /^\/(?:[A-Za-z0-9._~-]+\/)*[A-Za-z0-9._~-]+$/;
const DOT_SEGMENT = /\/\.{1,2}(?:\/|$)/;
const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;

// Load package metadata without a JSON module warning on Node 22.0.
const metadata: unknown = createRequire(import.meta.url)("../package.json");
const version = asRow(metadata)?.["version"];
const USER_AGENT = `tokenmeter/${typeof version === "string" && VERSION.test(version) ? version : "unknown"}`;

// Only an adapter-owned constant supplies these fields.
export interface Destination {
  readonly host: string;
  readonly path: string;
}

type HttpsResponse = Readable & {
  readonly statusCode?: number | undefined;
  readonly headers: { readonly "content-type"?: string | undefined; readonly "content-encoding"?: string | undefined };
};
interface RequestHandle {
  on(event: "error" | "close", listener: () => void): void;
  end(data?: string): void;
  destroy(): void;
}

export type HttpsRequest = (options: RequestOptions, onResponse: (response: HttpsResponse) => void) => RequestHandle;

export interface HttpsContext {
  readonly signal: AbortSignal;
  readonly mayContinue: () => boolean;
  readonly transport?: HttpsRequest;
}

type Reply = Result<unknown, LimitFailure>;

function replyFailure(res: HttpsResponse): LimitFailure | null {
  const status = res.statusCode ?? 0;
  if (status >= 300 && status <= 399) return "moved";
  if (status === 401 || status === 403) return "auth";
  if (status === 429) return "rate";
  if (status !== 200) return "error";
  const type = res.headers["content-type"];
  const encoding = res.headers["content-encoding"];
  if (typeof type !== "string" || type.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return "shape";
  if (encoding !== undefined && (typeof encoding !== "string" || encoding.trim().toLowerCase() !== "identity")) return "shape";
  return null;
}

function readReply(res: HttpsResponse, finish: (result: Reply) => void, isDone: () => boolean): void {
  const fail = () => finish(err("error"));
  res.on("error", fail);
  res.once("close", fail);
  if (isDone()) return;
  const failure = replyFailure(res);
  if (failure !== null) {
    finish(err(failure));
    return;
  }

  const body = Buffer.allocUnsafe(BODY_CAP);
  let bytes = 0;
  res.on("data", (chunk: unknown) => {
    if (isDone()) return;
    if (!Buffer.isBuffer(chunk)) return finish(err("shape"));
    if (chunk.length > BODY_CAP - bytes) return finish(err("too_large"));
    bytes += chunk.copy(body, bytes);
  });
  res.once("end", () => {
    if (isDone()) return;
    const data = body.subarray(0, bytes);
    if (!isUtf8(data)) return finish(err("shape"));
    const parsed = parseJson(data.toString("utf8"));
    finish(parsed.ok ? parsed : err("shape"));
  });
}

export function httpsGetJson(dest: Destination, authHeader: string, ctx: HttpsContext): Promise<Reply> {
  return sendJson("GET", dest, authHeader, ctx);
}

export function httpsPostConnectJson(dest: Destination, authHeader: string, ctx: HttpsContext): Promise<Reply> {
  return sendJson("POST", dest, authHeader, ctx);
}

async function sendJson(method: "GET" | "POST", dest: Destination, authHeader: string, ctx: HttpsContext): Promise<Reply> {
  const { host, path } = dest;
  if (!HOST.test(host) || path.length > 2048 || !PATH.test(path) || DOT_SEGMENT.test(path)) return err("error");
  const options: RequestOptions = {
    protocol: "https:", hostname: host, port: 443, path, method,
    agent: false, rejectUnauthorized: true,
    headers: {
      Authorization: authHeader, Accept: "application/json", "Accept-Encoding": "identity", "User-Agent": USER_AGENT,
      ...(method === "POST" ? {
        "Content-Type": "application/json", "Connect-Protocol-Version": "1", "Content-Length": "2",
      } : {}),
    },
  };
  const transport = ctx.transport ?? request;

  return new Promise((resolve) => {
    let req: RequestHandle | undefined;
    let done = false;
    const cancel = () => finish(err("timeout"));
    const fail = () => finish(err("error"));
    const deadline = setTimeout(cancel, DEADLINE_MS);
    function finish(result: Reply): void {
      if (done) return;
      done = true;
      clearTimeout(deadline);
      ctx.signal.removeEventListener("abort", cancel);
      resolve(result);
      if (!result.ok) req?.destroy();
    }

    ctx.signal.addEventListener("abort", cancel, { once: true });
    try {
      if (ctx.signal.aborted) return cancel();
      if (!ctx.mayContinue()) return finish(err("off"));
      // Node can print request options when network diagnostics are on.
      if (NETWORK_LOGS.some((log) => log.enabled)) return finish(err("error"));
      if (done) return;
      req = transport(options, (res) => readReply(res, finish, () => done));
      req.on("error", fail);
      req.on("close", fail);
      if (done) req.destroy();
      else if (method === "POST") req.end("{}");
      else req.end();
    } catch {
      fail();
    }
  });
}
