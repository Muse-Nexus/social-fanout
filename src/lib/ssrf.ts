// SSRF guard: block server-side HTTP(S) requests aimed at private, loopback,
// link-local, unique-local, or cloud-metadata destinations.
//
// assertSafePublicUrl is a syntax-only preflight. Customer-controlled network
// requests must use fetchSafePublicUrl, which pins validated DNS to the socket.

import { lookup as dnsLookup } from "node:dns/promises";
import type { LookupAddress } from "node:dns";
import { isIP } from "node:net";
import { request as httpRequest, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBrotliDecompress, createUnzip } from "node:zlib";

export const MAX_REMOTE_MEDIA_BYTES = 512 * 1024 * 1024;
export const REMOTE_FETCH_DEADLINE_MS = 300_000;
export const REMOTE_SOCKET_TIMEOUT_MS = 30_000;

export class BlockedUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BlockedUrlError";
  }
}

export type SafeUrlOptions = {
  /** Allowed URL schemes. Defaults to https only. */
  protocols?: Array<"http:" | "https:">;
};

/**
 * Parse and validate that `rawUrl` points at a public Internet destination.
 * Throws {@link BlockedUrlError} for invalid URLs, disallowed schemes, or
 * private/internal hosts. Returns the parsed URL on success.
 */
export function assertSafePublicUrl(
  rawUrl: string,
  options: SafeUrlOptions = {},
): URL {
  const protocols = options.protocols ?? ["https:"];
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new BlockedUrlError("Invalid URL.");
  }
  if (!protocols.includes(url.protocol as "http:" | "https:")) {
    throw new BlockedUrlError("URL scheme is not allowed.");
  }
  if (url.username || url.password)
    throw new BlockedUrlError("URL credentials are not allowed.");
  const host = url.hostname.toLowerCase().replace(/^\[/, "").replace(/\]$/, "");
  if (isBlockedHost(host)) {
    throw new BlockedUrlError(
      "Refusing to call a private or internal address.",
    );
  }
  return url;
}

/** Non-throwing variant of {@link assertSafePublicUrl}. */
export function isSafePublicUrl(
  rawUrl: string,
  options?: SafeUrlOptions,
): boolean {
  try {
    assertSafePublicUrl(rawUrl, options);
    return true;
  } catch {
    return false;
  }
}

export function isBlockedHost(host: string): boolean {
  host = host
    .toLowerCase()
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    .replace(/\.$/, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  // Internal service-discovery suffixes + cloud metadata hostnames.
  if (host === "metadata" || host === "metadata.google.internal") return true;
  if (host.endsWith(".internal") || host.endsWith(".local")) return true;

  const ipv4 = parseIpv4(host);
  if (ipv4) return isBlockedIpv4(ipv4);

  if (host.includes(":")) return isBlockedIpv6(host);

  return false;
}

function parseIpv4(host: string): [number, number, number, number] | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return undefined;
  return [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
}

function isBlockedIpv4([a, b, c]: [number, number, number, number]): boolean {
  if (a > 255 || b > 255) return true; // malformed → block
  if (a === 0) return true; // 0.0.0.0/8 "this host"
  if (a === 10) return true; // private
  if (a === 127) return true; // loopback
  if (a === 169 && b === 254) return true; // link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // private
  if (
    a === 192 &&
    (b === 168 || (b === 0 && [0, 2].includes(c)) || (b === 88 && c === 99))
  )
    return true;
  if (a === 198 && ([18, 19].includes(b) || (b === 51 && c === 100)))
    return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64/10
  if (a >= 224) return true; // multicast / reserved / broadcast
  return false;
}

function isBlockedIpv6(host: string): boolean {
  // Only ordinary global-unicast IPv6. This also rejects mapped/translated v4,
  // loopback, link/site-local, ULA, multicast and unspecified representations.
  if (isIP(host) !== 6) return true;
  const normalized = new URL(`http://[${host}]/`).hostname.slice(1, -1);
  const words = normalized.split(":");
  const first = Number.parseInt(words[0] || "0", 16);
  const second = Number.parseInt(words[1] || "0", 16);
  if (first < 0x2000 || first > 0x3fff) return true;
  if (first === 0x2002 || first === 0x3fff) return true; // 6to4/documentation
  if (first === 0x2001 && (second < 0x200 || second === 0xdb8)) return true;
  return false;
}

export type PublicFetchOptions = SafeUrlOptions & {
  method?: "GET" | "POST";
  headers?: HeadersInit;
  body?: string | Uint8Array<ArrayBuffer> | Blob;
  signal?: AbortSignal;
  maxBytes?: number;
  maxRedirects?: number;
  deadlineMs?: number;
  socketTimeoutMs?: number;
  /** Trusted, explicitly injected HTTP fixture; never an environment/request option.
   * Real/default fetch is never used here: production uses the pinned transport.
   * Fixture fetches must be network-free and do not prove DNS/socket behavior. */
  fetchImpl?: typeof fetch;
  /** Resolver/transport seams for testing the production pinning path. */
  lookupImpl?: (hostname: string) => Promise<LookupAddress[]>;
  requestImpl?: typeof httpRequest;
};

/** Bounded GET downloads or signed POST delivery, with a fresh DNS pin per hop. */
export async function fetchSafePublicUrl(
  rawUrl: string,
  options: PublicFetchOptions = {},
): Promise<Response> {
  return fetchPublicUrl(rawUrl, options);
}

/** Read an authenticated provider query without following redirects. */
export async function fetchSafePublicBearerQuery(
  rawUrl: string,
  token: string,
  options: Pick<PublicFetchOptions, "fetchImpl" | "signal"> = {},
): Promise<Response> {
  if (token.length > 16_384 || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) {
    throw new BlockedUrlError("Provider authorization is invalid.");
  }
  return fetchPublicUrl(rawUrl, {
    fetchImpl: options.fetchImpl,
    signal: options.signal,
    method: "GET",
    headers: { authorization: `Bearer ${token}` },
    maxRedirects: 0,
    maxBytes: 65_536,
    deadlineMs: 20_000,
  }, true);
}

async function fetchPublicUrl(
  rawUrl: string,
  options: PublicFetchOptions,
  authorizedQuery = false,
): Promise<Response> {
  const maxBytes = options.maxBytes ?? MAX_REMOTE_MEDIA_BYTES;
  const maxRedirects = options.maxRedirects ?? 3;
  const method = options.method ?? "GET";
  const controller = new AbortController();
  const abort = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) abort();
  options.signal?.addEventListener("abort", abort, { once: true });
  const timer = setTimeout(
    () => controller.abort(new Error("Remote fetch deadline exceeded.")),
    options.deadlineMs ?? REMOTE_FETCH_DEADLINE_MS,
  );
  timer.unref();
  const cleanup = () => {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", abort);
  };
  let current: URL;
  let headers: Headers;
  try {
    current = assertSafePublicUrl(rawUrl, options);
    headers = new Headers(options.headers);
  } catch (error) {
    cleanup();
    throw error;
  }
  // Credential-free media downloads and authenticated provider queries use
  // separate entry points. Authenticated queries and POSTs never redirect.
  if (
    method === "GET" &&
    !authorizedQuery &&
    [...headers.keys()].some((name) => !["accept", "user-agent"].includes(name))
  ) {
    cleanup();
    throw new BlockedUrlError("Download headers must not contain credentials.");
  }
  try {
    for (let hop = 0; ; hop++) {
      controller.signal.throwIfAborted();
      const fixture = options.fetchImpl;
      const response = fixture
        ? await abortable(
            fixture(current.toString(), {
              method,
              headers: Object.fromEntries(headers),
              ...(options.body === undefined ? {} : { body: options.body }),
              signal: controller.signal,
              redirect: "manual",
            }),
            controller.signal,
          )
        : await pinnedRequest(current, {
            ...options,
            method,
            headers,
            maxBytes,
            signal: controller.signal,
          });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        // Never forward a signed webhook body/header to a Location target.
        if (method !== "GET" || hop >= maxRedirects)
          throw new BlockedUrlError("Remote redirect is not permitted.");
        const location = response.headers.get("location");
        if (!location)
          throw new BlockedUrlError("Remote redirect has no destination.");
        current = assertSafePublicUrl(
          new URL(location, current).toString(),
          options,
        );
        continue;
      }
      const length = response.headers.get("content-length");
      if (length && (!/^\d+$/.test(length) || Number(length) > maxBytes)) {
        await response.body?.cancel();
        throw new BlockedUrlError("Remote response exceeds the allowed size.");
      }
      if (!response.body) {
        cleanup();
        return response;
      }
      const reader = response.body.getReader();
      let bytes = 0;
      const stream = new ReadableStream<Uint8Array>({
        async pull(out) {
          try {
            controller.signal.throwIfAborted();
            const next = await abortable(reader.read(), controller.signal);
            if (next.done) {
              cleanup();
              out.close();
              return;
            }
            bytes += next.value.byteLength;
            if (bytes > maxBytes) {
              await reader.cancel();
              throw new BlockedUrlError(
                "Remote response exceeds the allowed size.",
              );
            }
            out.enqueue(next.value);
          } catch (error) {
            cleanup();
            void reader.cancel(error).catch(() => {});
            out.error(error);
          }
        },
        async cancel(reason) {
          cleanup();
          await reader.cancel(reason);
        },
      });
      return new Response(stream, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }
  } catch (error) {
    cleanup();
    throw error;
  }
}

async function pinnedRequest(
  url: URL,
  options: PublicFetchOptions & {
    method: "GET" | "POST";
    headers: Headers;
    maxBytes: number;
    signal: AbortSignal;
  },
): Promise<Response> {
  const host = url.hostname.replace(/^\[/, "").replace(/\]$/, "");
  const family = isIP(host);
  const addresses = family
    ? [{ address: host, family }]
    : await abortable(
        (
          options.lookupImpl ??
          ((name) => dnsLookup(name, { all: true, verbatim: true }))
        )(host),
        options.signal,
      );
  options.signal.throwIfAborted();
  if (
    !addresses.length ||
    addresses.some(
      ({ address, family: version }) =>
        isIP(address) !== version || isBlockedHost(address),
    )
  ) {
    throw new BlockedUrlError("Remote host resolves to a blocked address.");
  }
  // Prefer IPv4 when both validated families are available: deployments with
  // no IPv6 route must not regress because DNS happened to return AAAA first.
  const selected =
    addresses.find(({ family }) => family === 4) ?? addresses[0]!;
  const lookup: NonNullable<RequestOptions["lookup"]> = (
    _hostname,
    lookupOptions,
    callback,
  ) => {
    if (lookupOptions.all)
      callback(null, [{ address: selected.address, family: selected.family }]);
    else callback(null, selected.address, selected.family);
  };
  return new Promise((resolve, reject) => {
    // Keep original hostname for HTTP Host and TLS certificate/SNI validation.
    // No global agent, proxy environment, pooled socket or second DNS lookup.
    const request = (
      options.requestImpl ??
      (url.protocol === "https:" ? httpsRequest : httpRequest)
    )(
      url,
      {
        method: options.method,
        headers: Object.fromEntries(options.headers),
        lookup,
        family: selected.family,
        agent: false,
        signal: options.signal,
        ...(url.protocol === "https:" && !family ? { servername: host } : {}),
      },
      (incoming) => {
        try {
          const headers = new Headers();
          for (let i = 0; i < incoming.rawHeaders.length; i += 2)
            headers.append(
              incoming.rawHeaders[i]!,
              incoming.rawHeaders[i + 1]!,
            );
          const status = incoming.statusCode ?? 502;
          if (status < 200 || status > 599)
            throw new BlockedUrlError(
              "Remote response status is not supported.",
            );
          if ([204, 205, 304].includes(status)) {
            incoming.destroy();
            resolve(new Response(null, { status, headers }));
            return;
          }
          const length = headers.get("content-length");
          if (
            length &&
            (!/^\d+$/.test(length) || Number(length) > options.maxBytes)
          ) {
            incoming.destroy();
            reject(
              new BlockedUrlError("Remote response exceeds the allowed size."),
            );
            return;
          }
          let bytes = 0;
          const bounded = new Transform({
            transform(chunk: Buffer, _encoding, callback) {
              bytes += chunk.byteLength;
              callback(
                bytes > options.maxBytes
                  ? new BlockedUrlError(
                      "Remote response exceeds the allowed size.",
                    )
                  : null,
                chunk,
              );
            },
          });
          incoming.on("error", (error) => bounded.destroy(error));
          bounded.on("error", () => incoming.destroy());
          let body: Readable = incoming.pipe(bounded);
          const encoding = headers.get("content-encoding")?.toLowerCase();
          if (encoding && encoding !== "identity") {
            if (!["gzip", "deflate", "br"].includes(encoding)) {
              incoming.destroy();
              reject(
                new BlockedUrlError(
                  "Remote response encoding is not supported.",
                ),
              );
              return;
            }
            const unzip =
              encoding === "br" ? createBrotliDecompress() : createUnzip();
            body.on("error", (error) => unzip.destroy(error));
            unzip.on("error", () => incoming.destroy());
            body = body.pipe(unzip);
            headers.delete("content-encoding");
            headers.delete("content-length");
          }
          body.on("close", () => incoming.destroy());
          resolve(
            new Response(Readable.toWeb(body) as ReadableStream<Uint8Array>, {
              status,
              headers,
            }),
          );
        } catch (error) {
          incoming.destroy();
          reject(
            error instanceof BlockedUrlError
              ? error
              : new BlockedUrlError("Remote response is invalid."),
          );
        }
      },
    );
    request.on("error", reject);
    request.setTimeout(
      options.socketTimeoutMs ?? REMOTE_SOCKET_TIMEOUT_MS,
      () => request.destroy(new Error("Remote socket deadline exceeded.")),
    );
    if (options.body instanceof Blob) {
      void pipeline(Readable.from(options.body.stream()), request, { signal: options.signal }).catch(reject);
    } else {
      request.end(options.body);
    }
  });
}

async function abortable<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  signal.throwIfAborted();
  let abort: () => void = () => {};
  const cancellation = new Promise<never>((_resolve, reject) => {
    abort = () =>
      reject(signal.reason ?? new Error("Remote operation aborted."));
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    return await Promise.race([operation, cancellation]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}
