import type {
  ProviderId,
  PublishRequest,
  PublishResult,
  SocialAccount,
  SocialPlatform,
  SocialPublisherAdapter
} from "../adapters/types.js";
import type { Provider, ProviderDescriptor, ProviderRegistry } from "./types.js";

export type CreateProviderRegistryOptions = {
  providers: Provider[];
  /**
   * When no explicit provider is requested and multiple providers support the
   * platform, the registry prefers native providers. This array lets callers
   * further pin a default per platform (e.g. "for twitter prefer twitterNative
   */
  platformDefaults?: Partial<Record<SocialPlatform, ProviderId>>;
};

export function createProviderRegistry(options: CreateProviderRegistryOptions): ProviderRegistry {
  const byId = new Map<ProviderId, Provider>();
  for (const provider of options.providers) {
    byId.set(provider.descriptor.id, provider);
  }

  const descriptors = options.providers.map((p) => p.descriptor);

  return {
    list(): ProviderDescriptor[] {
      return descriptors.slice();
    },

    get(id: ProviderId): Provider | undefined {
      return byId.get(id);
    },

    resolve(platform: SocialPlatform, preferredId?: ProviderId): Provider | undefined {
      if (preferredId) {
        const preferred = byId.get(preferredId);
        if (
          preferred &&
          preferred.descriptor.configured &&
          preferred.descriptor.capabilities.platforms.includes(platform)
        ) {
          return preferred;
        }
        return undefined;
      }

      const pinned = options.platformDefaults?.[platform];
      if (pinned) {
        const p = byId.get(pinned);
        if (p && p.descriptor.configured && p.descriptor.capabilities.platforms.includes(platform)) {
          return p;
        }
      }

      const supporting = options.providers.filter((p) =>
        p.descriptor.configured && p.descriptor.capabilities.platforms.includes(platform)
      );
      if (supporting.length === 0) return undefined;

      const native = supporting.find((p) => p.descriptor.kind === "native");
      return native ?? supporting[0];
    }
  };
}

/**
 * Back-compat bridge: older code (app.ts, routes) currently expects a single
 * SocialPublisherAdapter. We expose a facade that routes listAccounts across
 * all providers and routes publish through the registry based on platform.
 *
 * This lets us land the registry without rewriting every route in one go.
 */
export function createRegistryAdapter(registry: ProviderRegistry): SocialPublisherAdapter {
  return {
    async listAccounts(): Promise<SocialAccount[]> {
      const descriptors = registry.list();
      const results: SocialAccount[] = [];
      for (const d of descriptors) {
        if (!d.configured) continue;
        const provider = registry.get(d.id);
        if (!provider) continue;
        try {
          const accts = await provider.listAccounts();
          results.push(...accts);
        } catch {
          // A single provider failing listAccounts must not break the API.
          // Native providers return [] by design; bridge providers may throw
          // on auth issues — we swallow per-provider errors here and surface
          // per-provider health separately in /v1/providers.
        }
      }
      return results;
    },

    async publishPost(request: PublishRequest): Promise<PublishResult> {
      const provider = registry.resolve(request.platform, request.provider);
      if (!provider) {
        throw new Error(
          `No provider available for platform "${request.platform}"` +
            (request.provider ? ` (requested: ${request.provider})` : "")
        );
      }
      return provider.publishPost(request);
    }
  };
}
