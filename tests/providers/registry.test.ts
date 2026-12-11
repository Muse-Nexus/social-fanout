import { describe, expect, it } from "vitest";
import type { Provider, ProviderDescriptor } from "../../src/providers/types.js";
import { createProviderRegistry } from "../../src/providers/registry.js";

function makeProvider(
  id: string,
  kind: "native" | "bridge",
  platforms: Array<"bluesky" | "instagram" | "twitter">
): Provider {
  const descriptor: ProviderDescriptor = {
    id,
    name: id,
    kind,
    capabilities: {
      platforms,
      supportsPublishText: true,
      supportsMedia: false,
      supportsSchedule: false
    },
    configured: true
  };
  return {
    descriptor,
    async listAccounts() {
      return [];
    },
    async publishPost() {
      return { ok: true, provider: id, providerPostId: "pid", status: "published" };
    }
  };
}

describe("provider registry", () => {
  it("lists registered provider descriptors", () => {
    const registry = createProviderRegistry({
      providers: [makeProvider("aggregator", "bridge", ["instagram"])]
    });
    expect(registry.list()).toHaveLength(1);
    expect(registry.list()[0]!.id).toBe("aggregator");
  });

  it("prefers native over bridge when both support a platform", () => {
    const native = makeProvider("bluesky", "native", ["bluesky"]);
    const bridge = makeProvider("aggregator", "bridge", ["bluesky"]);
    const registry = createProviderRegistry({ providers: [bridge, native] });
    const resolved = registry.resolve("bluesky");
    expect(resolved?.descriptor.id).toBe("bluesky");
  });

  it("honors explicit preferredId when it supports the platform", () => {
    const native = makeProvider("bluesky", "native", ["bluesky"]);
    const bridge = makeProvider("aggregator", "bridge", ["bluesky"]);
    const registry = createProviderRegistry({ providers: [native, bridge] });
    const resolved = registry.resolve("bluesky", "aggregator");
    expect(resolved?.descriptor.id).toBe("aggregator");
  });

  it("returns undefined for platforms no provider supports", () => {
    const registry = createProviderRegistry({
      providers: [makeProvider("aggregator", "bridge", ["instagram"])]
    });
    expect(registry.resolve("twitter")).toBeUndefined();
  });

  it("honors platformDefaults when no preferredId is given", () => {
    const native = makeProvider("bluesky", "native", ["bluesky"]);
    const bridge = makeProvider("aggregator", "bridge", ["bluesky"]);
    const registry = createProviderRegistry({
      providers: [native, bridge],
      platformDefaults: { bluesky: "aggregator" }
    });
    const resolved = registry.resolve("bluesky");
    expect(resolved?.descriptor.id).toBe("aggregator");
  });
});
