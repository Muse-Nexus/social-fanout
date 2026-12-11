import type { ConnectionsStore } from "../lib/connections-store.js";
import {
  clearProviderLoginRejection,
  isProviderLoginRejection,
  recordProviderLoginRejection,
} from "../lib/connection-lifecycle.js";
import type { Provider } from "./types.js";

export type GrantFeedbackOptions = {
  connectionsStore: ConnectionsStore;
  /** Called once when a publish newly reveals a rejected login. */
  onLoginRejected?: (event: { provider: string; connectionId: string }) => void;
};

const WRAPPED = Symbol("grantFeedback");

/**
 * Teach every provider's publish path to report what it learns about the
 * stored login. A provider refusing the login is pinned to that connection's
 * token (health and the dashboard then say "reconnect"); the next success on
 * the same connection clears it. Bookkeeping never delays or alters the
 * publish result, and failures in it are swallowed.
 */
export function withGrantFeedback<T extends Provider>(
  provider: T,
  options: GrantFeedbackOptions,
): T {
  const marked = provider as T & { [WRAPPED]?: true };
  if (marked[WRAPPED]) return provider;
  const providerId = provider.descriptor.id;

  // The snapshot an action used, so feedback pins to that exact token and a
  // renewal or reconnect that lands mid-publish is never marked rejected.
  const observe = async (connectionId: string | undefined) =>
    connectionId
      ? await options.connectionsStore.getCredentials(connectionId).catch(() => undefined)
      : undefined;
  const succeeded = (
    connectionId: string | undefined,
    observed: Record<string, unknown> | undefined,
  ) => {
    if (!connectionId || !observed) return;
    void clearProviderLoginRejection(
      options.connectionsStore,
      connectionId,
      providerId,
      observed,
    ).catch(() => undefined);
  };
  const failed = (
    connectionId: string | undefined,
    observed: Record<string, unknown> | undefined,
    error: unknown,
  ) => {
    if (!connectionId || !observed) return;
    const message = error instanceof Error ? error.message : String(error);
    if (!isProviderLoginRejection(message)) return;
    void recordProviderLoginRejection(
      options.connectionsStore,
      connectionId,
      providerId,
      observed,
    )
      .then((recorded) => {
        if (recorded) options.onLoginRejected?.({ provider: providerId, connectionId });
      })
      .catch(() => undefined);
  };

  const publishPost = provider.publishPost.bind(provider);
  provider.publishPost = async (request) => {
    const observed = await observe(request.connectionId);
    try {
      const result = await publishPost(request);
      succeeded(request.connectionId, observed);
      return result;
    } catch (error) {
      failed(request.connectionId, observed, error);
      throw error;
    }
  };

  if (provider.publishStrictPost) {
    const publishStrictPost = provider.publishStrictPost.bind(provider);
    // Strict dispatch hands the provider its exact credentials; use those.
    provider.publishStrictPost = async (request, credentials) => {
      try {
        const result = await publishStrictPost(request, credentials);
        succeeded(request.connectionId, credentials);
        return result;
      } catch (error) {
        failed(request.connectionId, credentials, error);
        throw error;
      }
    };
  }

  marked[WRAPPED] = true;
  return provider;
}
