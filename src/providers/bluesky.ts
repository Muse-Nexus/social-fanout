import { createStrictBlueskyAdapter } from "./bluesky-strict.js";
import { PUBLISHING_CONTRACTS } from "./publishing-capabilities.js";
import type {
  PublishRequest,
  PublishResult,
  SocialAccount,
} from "../adapters/types.js";
import type { Provider, ProviderDescriptor } from "./types.js";

/**
 * Bluesky credentials sourced from a stored connection.
 *
 * We deliberately accept `identifier` (handle or email) and `appPassword`
 * because Bluesky's atproto API authenticates per-user and does not require
 * a developer-issued API key. This keeps the scaffold self-contained — we
 * can add OAuth later without changing the publish surface.
 */
export type BlueskyCredentials = {
  identifier: string;
  appPassword: string;
  service?: string;
};

export type BlueskyPublishAdapter = {
  publishText(input: {
    credentials: BlueskyCredentials;
    text: string;
    /** Optional image URLs or one standalone MP4 URL. */
    mediaUrls?: string[];
  }): Promise<{ uri: string }>;
};

/**
 * Optional live credential check used at connect time. Returns ok:false with a
 * safe message when atproto rejects the login. Injected so unit tests stay
 * keyless; production wires {@link createLiveBlueskyCredentialVerifier}.
 */
export type BlueskyCredentialVerifier = (
  credentials: BlueskyCredentials,
) => Promise<{ ok: true } | { ok: false; message: string }>;

export type BlueskyProviderOptions = {
  fetchImpl?: typeof fetch;
  /** Resolves per-connection credentials at publish time. */
  resolveCredentials?: (
    connectionId: string,
  ) => Promise<BlueskyCredentials | undefined>;
  /** Injected publish client (real atproto client or a mock in tests). */
  publishAdapter?: BlueskyPublishAdapter;
  /**
   * Optional live login check run during connect-time validation. When omitted,
   * validation is format-only (keyless) — which already rejects a plain account
   * password. When provided, a format-valid app password is additionally
   * confirmed against atproto before the connection is saved.
   */
  verifyCredentials?: BlueskyCredentialVerifier;
};

/**
 * Bluesky App Password format: four lowercase alphanumeric groups of four,
 * hyphen-separated (e.g. "abcd-efgh-ijkl-mnop"). This is what
 * Settings → Privacy and Security → App Passwords issues. A real account
 * password never matches this shape, which is exactly the mistake we want to
 * catch at connect time — atproto's `agent.login` rejects account passwords
 * with "Invalid identifier or password".
 */
const BLUESKY_APP_PASSWORD_RE = /^[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}$/;

export function isBlueskyAppPasswordFormat(value: string): boolean {
  return BLUESKY_APP_PASSWORD_RE.test(value.trim());
}

export function parseBlueskyCredentials(
  raw: Record<string, unknown> | undefined,
): BlueskyCredentials | undefined {
  if (!raw) return undefined;
  const identifier = stringValue(raw.identifier);
  const appPassword = stringValue(raw.appPassword) ?? stringValue(raw.password);
  if (!identifier || !appPassword) return undefined;
  return {
    identifier,
    appPassword,
    service: stringValue(raw.service),
  };
}

const descriptor: ProviderDescriptor = {
  id: "bluesky",
  name: "Bluesky",
  kind: "native",
  capabilities: {
    publishing: PUBLISHING_CONTRACTS.bluesky,
    strictPublish: { version: "strict-v1", minMedia: 0, maxMedia: 4, receipt: "provider_reported" },
    platforms: ["bluesky"],
    supportsPublishText: true,
    supportsMedia: true,
    supportsSchedule: false,
  },
  // Native provider is always "configured" at the registry level — actual
  // authorization happens per-connection when publishing.
  configured: true,
};

/**
 * Bluesky native provider scaffold.
 *
 * publishPost requires either an explicit connectionId (resolved via
 * options.resolveCredentials) or a test-injected publishAdapter. This lets
 * us ship and test the adapter wiring before we have real credentials.
 */
export function createBlueskyProvider(
  options: BlueskyProviderOptions = {},
): Provider {
  return {
    descriptor,

    async listAccounts(): Promise<SocialAccount[]> {
      // Native Bluesky does not have a "list all accounts" concept — each
      // connection is one handle. We expose accounts through /v1/connections.
      return [];
    },

    async validateConnectionCredentials(raw) {
      const credentials = parseBlueskyCredentials(raw);
      if (!credentials) {
        return {
          ok: false,
          code: "invalid_credentials",
          message:
            "Bluesky requires an identifier (handle or email) and an app password.",
        };
      }
      if (!isBlueskyAppPasswordFormat(credentials.appPassword)) {
        return {
          ok: false,
          code: "invalid_app_password",
          message:
            "Bluesky needs an App Password, not your account password. " +
            "Create one in Bluesky → Settings → Privacy and Security → App Passwords " +
            "(format: xxxx-xxxx-xxxx-xxxx) and paste that here.",
        };
      }
      if (options.verifyCredentials) {
        const live = await options.verifyCredentials(credentials);
        if (!live.ok) {
          return {
            ok: false,
            code: "bluesky_auth_failed",
            message: live.message,
          };
        }
      }
      return { ok: true };
    },

    async listStrictPublishTargets(credentials) {
      const parsed = parseBlueskyCredentials(credentials);
      if (!parsed) return [];
      const id = await createStrictBlueskyAdapter(options.fetchImpl).target(parsed);
      return [{ platform: "bluesky", kind: "account", id }];
    },
    async publishStrictPost(request, credentials) {
      const parsed = parseBlueskyCredentials(credentials);
      if (!parsed) throw new Error("Bluesky credentials unavailable");
      return createStrictBlueskyAdapter(options.fetchImpl).publish(request, parsed);
    },

    async publishPost(request: PublishRequest): Promise<PublishResult> {
      if (request.platform !== "bluesky") {
        throw new Error(
          `Bluesky provider received unsupported platform: ${request.platform}`,
        );
      }
      if (!request.connectionId) {
        throw new Error("Bluesky publish requires a connectionId");
      }
      if (!options.resolveCredentials) {
        throw new Error(
          "Bluesky provider has no credential resolver configured",
        );
      }

      const credentials = await options.resolveCredentials(
        request.connectionId,
      );
      if (!credentials) {
        throw new Error(
          `Bluesky credentials not found for connection ${request.connectionId}`,
        );
      }

      const publisher =
        options.publishAdapter ?? createDefaultBlueskyPublishAdapter();
      const result = await publisher.publishText({
        credentials,
        text: request.text,
        ...(request.mediaUrls?.length
          ? { mediaUrls: request.mediaUrls }
          : {}),
      });

      return {
        ok: true,
        provider: "bluesky",
        providerPostId: result.uri,
        status: "published",
      };
    },
  };
}

function createDefaultBlueskyPublishAdapter(): BlueskyPublishAdapter {
  return {
    async publishText(): Promise<{ uri: string }> {
      // Real atproto client wiring lands when we add the dependency and
      // we have a confirmed Bluesky handle to test against. Until then we
      // fail loudly so no one can mistake this for a working connector.
      throw new Error(
        "Bluesky publish is scaffolded but not wired to atproto yet. " +
          "Inject publishAdapter in tests or complete the atproto integration.",
      );
    },
  };
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
