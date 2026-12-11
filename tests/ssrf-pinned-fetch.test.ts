import {
  createServer,
  request as httpRequest,
  type RequestListener,
  type RequestOptions,
} from "node:http";
import type { LookupFunction } from "node:net";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BlockedUrlError,
  assertSafePublicUrl,
  fetchSafePublicBearerQuery,
  fetchSafePublicUrl,
  isSafePublicUrl,
} from "../src/lib/ssrf.js";

const publicDns = () => Promise.resolve([{ address: "8.8.8.8", family: 4 }]);
const closes: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(closes.splice(0).map((close) => close()));
});

async function fixture(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  closes.push(
    () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const pins: string[] = [];
  const requests: Array<{ url: URL; options: RequestOptions }> = [];
  // Production constructs real socket options. This explicit test-only transport
  // observes the ORIGINAL pinned lookup, then maps that address to our loopback
  // fixture. It never resolves or connects to an external address.
  const requestImpl = ((
    url: URL,
    options: RequestOptions,
    callback: Parameters<typeof httpRequest>[2],
  ) => {
    requests.push({ url, options });
    const pinned = options.lookup!;
    const lookup: LookupFunction = (hostname, lookupOptions, done) =>
      pinned(hostname, { ...lookupOptions, all: false }, (error, value) => {
        if (error) return done(error, "", 4);
        pins.push(String(value));
        if (lookupOptions.all)
          done(null, [{ address: "127.0.0.1", family: 4 }]);
        else done(null, "127.0.0.1", 4);
      });
    return httpRequest(url, { ...options, lookup }, callback);
  }) as typeof httpRequest;
  return {
    url: `http://public-fixture.test:${port}`,
    requestImpl,
    pins,
    requests,
  };
}

describe("pinned public transport", () => {
  it("uses the pinned transport even when global fetch is instrumented after import", async () => {
    const globalFetch = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", globalFetch);
    const local = await fixture((_request, response) => response.end("pinned"));
    const response = await fetchSafePublicUrl(local.url, {
      protocols: ["http:"],
      lookupImpl: publicDns,
      requestImpl: local.requestImpl,
    });
    expect(await response.text()).toBe("pinned");
    expect(globalFetch).not.toHaveBeenCalled();
    expect(local.pins).toEqual(["8.8.8.8"]);
  });

  it("prefers a validated IPv4 answer when public IPv6 is listed first", async () => {
    const local = await fixture((_request, response) => response.end("ipv4"));
    const response = await fetchSafePublicUrl(local.url, {
      protocols: ["http:"],
      lookupImpl: async () => [
        { address: "2606:4700:4700::1111", family: 6 },
        { address: "8.8.8.8", family: 4 },
      ],
      requestImpl: local.requestImpl,
    });
    expect(await response.text()).toBe("ipv4");
    expect(local.pins).toEqual(["8.8.8.8"]);
    expect(local.requests[0]!.options.family).toBe(4);
  });

  it("pins the checked answer at actual socket lookup with no second DNS resolution", async () => {
    let host = "";
    const local = await fixture((request, response) => {
      host = request.headers.host ?? "";
      response.end("media");
    });
    const dns = vi
      .fn()
      .mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }])
      .mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    const response = await fetchSafePublicUrl(local.url, {
      protocols: ["http:"],
      lookupImpl: dns,
      requestImpl: local.requestImpl,
    });
    expect(await response.text()).toBe("media");
    expect(dns).toHaveBeenCalledTimes(1);
    expect(local.pins).toEqual(["8.8.8.8"]);
    expect(host).toBe(new URL(local.url).host);
    expect(local.requests[0]!.options.agent).toBe(false);
  });

  it.each([
    "127.0.0.1",
    "10.0.0.1",
    "169.254.169.254",
    "192.168.1.1",
    "100.64.0.1",
    "::ffff:127.0.0.1",
    "fc00::1",
    "fe80::1",
  ])("rejects DNS answer %s without opening a socket", async (address) => {
    const requestImpl = vi.fn();
    await expect(
      fetchSafePublicUrl("https://fixture.test/media", {
        lookupImpl: async () => [
          { address, family: address.includes(":") ? 6 : 4 },
        ],
        requestImpl: requestImpl as typeof httpRequest,
      }),
    ).rejects.toBeInstanceOf(BlockedUrlError);
    expect(requestImpl).not.toHaveBeenCalled();
  });

  it("rejects mixed public/private answers, empty answers, and mismatched families", async () => {
    for (const answers of [
      [
        { address: "8.8.8.8", family: 4 },
        { address: "::1", family: 6 },
      ],
      [],
      [{ address: "127.0.0.1", family: 6 }],
    ]) {
      const requestImpl = vi.fn();
      await expect(
        fetchSafePublicUrl("https://fixture.test/x", {
          lookupImpl: async () => answers,
          requestImpl: requestImpl as typeof httpRequest,
        }),
      ).rejects.toBeInstanceOf(BlockedUrlError);
      expect(requestImpl).not.toHaveBeenCalled();
    }
  });

  it("follows public redirects with a fresh pin per hop and rejects same-host rebinding", async () => {
    const local = await fixture((request, response) => {
      if (request.url === "/done") response.end("done");
      else {
        response.writeHead(302, { location: "/done" });
        response.end();
      }
    });
    const dns = vi.fn(publicDns);
    expect(
      await (
        await fetchSafePublicUrl(local.url, {
          protocols: ["http:"],
          lookupImpl: dns,
          requestImpl: local.requestImpl,
        })
      ).text(),
    ).toBe("done");
    expect(dns).toHaveBeenCalledTimes(2);
    expect(local.pins).toEqual(["8.8.8.8", "8.8.8.8"]);
    const rebinding = vi
      .fn()
      .mockResolvedValueOnce([{ address: "8.8.8.8", family: 4 }])
      .mockResolvedValue([{ address: "127.0.0.1", family: 4 }]);
    const before = local.requests.length;
    await expect(
      fetchSafePublicUrl(local.url, {
        protocols: ["http:"],
        lookupImpl: rebinding,
        requestImpl: local.requestImpl,
      }),
    ).rejects.toBeInstanceOf(BlockedUrlError);
    expect(local.requests).toHaveLength(before + 1);
  });

  it("rejects private/credential redirect targets and bounded redirect loops", async () => {
    for (const location of [
      "http://127.0.0.1/private",
      "http://user:password@fixture.test/private",
      "/loop",
    ]) {
      const local = await fixture((_request, response) => {
        response.writeHead(302, { location });
        response.end();
      });
      await expect(
        fetchSafePublicUrl(local.url, {
          protocols: ["http:"],
          lookupImpl: publicDns,
          requestImpl: local.requestImpl,
          maxRedirects: 1,
        }),
      ).rejects.toBeInstanceOf(BlockedUrlError);
      expect(local.requests.length).toBe(location === "/loop" ? 2 : 1);
    }
  });

  it("never forwards signed POST headers or body through a redirect", async () => {
    let body = "";
    const local = await fixture((request, response) => {
      request.on("data", (chunk) => (body += String(chunk)));
      request.on("end", () => {
        response.writeHead(307, { location: "/recipient" });
        response.end();
      });
    });
    await expect(
      fetchSafePublicUrl(local.url, {
        protocols: ["http:"],
        method: "POST",
        headers: { "socialfanout-signature": "synthetic" },
        body: "approved fixture",
        lookupImpl: publicDns,
        requestImpl: local.requestImpl,
      }),
    ).rejects.toBeInstanceOf(BlockedUrlError);
    expect(body).toBe("approved fixture");
    expect(local.requests).toHaveLength(1);
  });

  it("streams a Blob request body through the pinned socket", async () => {
    const bytes = new Uint8Array(256 * 1024).map((_, index) => index % 251);
    let received = Buffer.alloc(0);
    const local = await fixture((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        received = Buffer.concat(chunks);
        response.end("accepted");
      });
    });
    const response = await fetchSafePublicUrl(local.url, {
      protocols: ["http:"],
      method: "POST",
      headers: { "content-type": "video/mp4", "content-length": String(bytes.byteLength) },
      body: new Blob([bytes]),
      lookupImpl: publicDns,
      requestImpl: local.requestImpl,
    });
    expect(await response.text()).toBe("accepted");
    expect(received).toEqual(Buffer.from(bytes));
    expect(local.pins).toEqual(["8.8.8.8"]);
  });

  it("rejects credentialed provider-query redirects without forwarding the bearer token", async () => {
    const fetchImpl = vi.fn<typeof fetch>(async () =>
      new Response(null, { status: 302, headers: { location: "https://elsewhere.example.com" } }),
    );
    await expect(fetchSafePublicBearerQuery("https://provider.example.com/xrpc/query", "scoped-token", { fetchImpl }))
      .rejects.toThrow(/redirect is not permitted/);
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(
      "https://provider.example.com/xrpc/query",
      expect.objectContaining({ method: "GET", headers: { authorization: "Bearer scoped-token" } }),
    );
  });

  it("rejects GET credentials and HTTPS downgrade before following", async () => {
    const http = vi.fn<typeof fetch>(
      async () =>
        new Response(null, {
          status: 302,
          headers: { location: "http://public.test/x" },
        }),
    );
    await expect(
      fetchSafePublicUrl("https://public.test", {
        fetchImpl: http,
        headers: { authorization: "synthetic" },
      }),
    ).rejects.toBeInstanceOf(BlockedUrlError);
    expect(http).not.toHaveBeenCalled();
    await expect(
      fetchSafePublicUrl("https://public.test", { fetchImpl: http }),
    ).rejects.toBeInstanceOf(BlockedUrlError);
    expect(http).toHaveBeenCalledTimes(1);
    expect(http.mock.calls[0]![1]).toMatchObject({ redirect: "manual" });
  });

  it("preserves original TLS hostname and never disables certificate validation", async () => {
    const requestImpl = vi.fn(() => {
      throw new Error("fixture stop before TLS connection");
    });
    await expect(
      fetchSafePublicUrl("https://media.example.com/x", {
        lookupImpl: publicDns,
        requestImpl: requestImpl as unknown as typeof httpRequest,
      }),
    ).rejects.toThrow("fixture stop");
    const [url, options] = requestImpl.mock.calls[0] as unknown as [
      URL,
      RequestOptions & { servername: string; rejectUnauthorized?: boolean },
    ];
    expect(url.hostname).toBe("media.example.com");
    expect(options.servername).toBe("media.example.com");
    expect(options.rejectUnauthorized).not.toBe(false);
  });

  it.each([600, 999])(
    "rejects unsupported HTTP status %i without escaping the Promise",
    async (status) => {
      const local = await fixture((_request, response) => {
        response.writeHead(status);
        response.end("fixture");
      });
      await expect(
        fetchSafePublicUrl(local.url, {
          protocols: ["http:"],
          lookupImpl: publicDns,
          requestImpl: local.requestImpl,
        }),
      ).rejects.toBeInstanceOf(BlockedUrlError);
    },
  );

  it.each([204, 205, 304])(
    "handles bodyless HTTP status %i",
    async (status) => {
      const local = await fixture((_request, response) => {
        response.writeHead(status);
        response.end();
      });
      const response = await fetchSafePublicUrl(local.url, {
        protocols: ["http:"],
        lookupImpl: publicDns,
        requestImpl: local.requestImpl,
      });
      expect(response.status).toBe(status);
      expect(response.body).toBeNull();
    },
  );

  it("bounds declared, chunked and decompressed response bytes", async () => {
    for (const mode of ["declared", "chunked", "gzip"]) {
      const local = await fixture((_request, response) => {
        if (mode === "declared") {
          response.writeHead(200, { "content-length": "1000" });
          response.end("large");
        } else if (mode === "gzip") {
          response.writeHead(200, { "content-encoding": "gzip" });
          response.end(gzipSync("x".repeat(1000)));
        } else {
          response.writeHead(200);
          response.write("small");
          response.end("x".repeat(100));
        }
      });
      await expect(
        (async () => {
          const response = await fetchSafePublicUrl(local.url, {
            protocols: ["http:"],
            maxBytes: 64,
            lookupImpl: publicDns,
            requestImpl: local.requestImpl,
          });
          await response.arrayBuffer();
        })(),
      ).rejects.toBeInstanceOf(BlockedUrlError);
    }
  });

  it("enforces deadlines on unresolved DNS, headers and streaming bodies", async () => {
    await expect(
      fetchSafePublicUrl("https://fixture.test", {
        deadlineMs: 20,
        lookupImpl: () => new Promise(() => {}),
      }),
    ).rejects.toThrow("deadline");
    for (const headers of [false, true]) {
      const local = await fixture((_request, response) => {
        if (headers) {
          response.writeHead(200);
          response.write("first");
        }
      });
      await expect(
        (async () => {
          const response = await fetchSafePublicUrl(local.url, {
            protocols: ["http:"],
            deadlineMs: 35,
            lookupImpl: publicDns,
            requestImpl: local.requestImpl,
          });
          await response.text();
        })(),
      ).rejects.toThrow();
    }
  });

  it("rejects non-global literal and normalized hostname variants", () => {
    for (const url of [
      "https://localhost./",
      "https://2130706433/",
      "https://0177.0.0.1/",
      "https://[::ffff:7f00:1]/",
      "https://[64:ff9b::7f00:1]/",
      "https://[2002:7f00:1::]/",
      "https://[2001:db8::1]/",
      "https://[ff02::1]/",
      "https://192.0.2.1/",
      "https://198.18.0.1/",
      "https://203.0.113.1/",
      "https://user:secret@public.test/",
    ])
      expect(isSafePublicUrl(url)).toBe(false);
    expect(isSafePublicUrl("https://[2606:4700:4700::1111]/")).toBe(true);
  });

  it("does not reflect user-controlled status-like strings in rejection messages", () => {
    for (const url of [
      "https://private500.local/",
      "custom503://public.test/",
    ]) {
      try {
        assertSafePublicUrl(url);
        expect.fail("expected blocked URL");
      } catch (error) {
        expect(error).toBeInstanceOf(BlockedUrlError);
        expect((error as Error).message).not.toMatch(/50[0234]/);
        expect((error as Error).message).not.toContain(url);
      }
    }
  });
});
