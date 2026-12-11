import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import type { Express } from "express";
const localRequests = new WeakSet<IncomingMessage>();
const musaTenants = new WeakMap<IncomingMessage, string>();
/** Private verified bridge metadata, never an HTTP header. */
export function internalMusaTenant(request: IncomingMessage): string | undefined { return musaTenants.get(request); }
export function isInternalRequest(request: IncomingMessage): boolean { return localRequests.has(request); }
/** Dispatch locally so server-only grants never cross a load balancer or leave this process. */
export function internalRequest(
  app: Express,
  path: string,
  init: { method: string; headers: Record<string, string>; body?: unknown },
  musaTenantId?: string,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const req = new IncomingMessage(new Socket());
    localRequests.add(req);
    if (musaTenantId) musaTenants.set(req, musaTenantId);
    req.url = path;
    req.method = init.method;
    req.headers = init.headers;
    Object.assign(req, { body: init.body });
    const res = new ServerResponse(req);
    const chunks: Buffer[] = [];
    let size = 0,
      done = false;
    const timer = setTimeout(
      () => finish(new Error("Internal request outcome unavailable")),
      20000,
    );
    function finish(error?: Error) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) {
        reject(error);
        return;
      }
      const headers = new Headers();
      for (const [k, v] of Object.entries(res.getHeaders()))
        if (v !== undefined)
          headers.set(k, Array.isArray(v) ? v.join(",") : String(v));
      resolve(
        new Response(res.statusCode === 204 ? null : Buffer.concat(chunks), {
          status: res.statusCode,
          headers,
        }),
      );
    }
    const append = (chunk: unknown) => {
      if (chunk !== undefined && chunk !== null) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        size += b.length;
        if (size > 524288) {
          finish(new Error("Internal response too large"));
          return;
        }
        chunks.push(b);
      }
    };
    res.write = ((chunk: unknown) => {
      append(chunk);
      return !done;
    }) as typeof res.write;
    res.end = ((chunk?: unknown) => {
      append(chunk);
      finish();
      return res;
    }) as typeof res.end;
    (
      app as Express & {
        handle: (
          req: IncomingMessage,
          res: ServerResponse,
          next: (error?: unknown) => void,
        ) => void;
      }
    ).handle(req, res, (error?: unknown) =>
      finish(
        error instanceof Error
          ? error
          : new Error("Internal route unavailable"),
      ),
    );
  });
}
