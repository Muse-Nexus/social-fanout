import { Router, type Request, type Response } from "express";
import type { ConnectionsStore } from "../lib/connections-store.js";
import type { RuntimeStore } from "../lib/runtime-store.js";
import type {
  ProviderPostMetrics,
  ProviderRegistry,
} from "../providers/types.js";

const MAX_POST_METRICS = 200;

export type PostMetricsRouterOptions = {
  runtimeStore: RuntimeStore;
  connectionsStore: ConnectionsStore;
  providerRegistry: ProviderRegistry;
};

type MetricsUnavailable = {
  jobId: string;
  providerPostId: string | null;
  platform: string;
  provider: string;
  code:
    | "provider_metrics_not_supported"
    | "provider_metrics_unavailable"
    | "provider_post_not_returned"
    | "metrics_connection_unavailable"
    | "metrics_connection_ambiguous";
  message: string;
};

function requireApiKeyFingerprint(
  request: Request,
  response: Response,
): string | undefined {
  if (request.apiKeyFingerprint) return request.apiKeyFingerprint;
  response.status(401).json({
    ok: false,
    error: {
      code: "unauthorized",
      message: "A valid API key is required.",
    },
  });
  return undefined;
}

export function createPostMetricsRouter(
  options: PostMetricsRouterOptions,
): Router {
  const router = Router();

  router.get("/v1/posts/metrics", async (request, response, next) => {
    response.set({
      "Cache-Control": "no-store, max-age=0",
      Pragma: "no-cache",
      Expires: "0",
    });

    try {
      const apiKeyFingerprint = requireApiKeyFingerprint(request, response);
      if (!apiKeyFingerprint) return;

      const limit = Math.min(
        Math.max(Number(request.query.limit) || 50, 1),
        MAX_POST_METRICS,
      );
      const ownedConnections = await options.connectionsStore.list(
        apiKeyFingerprint,
      );
      const ownedConnectionIds = new Set(
        ownedConnections.map((connection) => connection.id),
      );
      const ownedConnectionsById = new Map(
        ownedConnections.map((connection) => [connection.id, connection]),
      );
      const ownedConnectionsByProvider = new Map<
        string,
        typeof ownedConnections
      >();
      for (const connection of ownedConnections) {
        const providerConnections =
          ownedConnectionsByProvider.get(connection.provider) ?? [];
        providerConnections.push(connection);
        ownedConnectionsByProvider.set(connection.provider, providerConnections);
      }
      const scopedKeyIds = request.apiKeyRecordId
        ? [request.apiKeyRecordId]
        : undefined;
      const posts = (
        await options.runtimeStore.listPosts(limit, scopedKeyIds)
      ).filter(
        (post) =>
          post.status === "published" &&
          post.providerPostId !== null &&
          // Stored-key jobs are already tenant-scoped by their durable key id.
          // Static keys have no durable owner id, so retain the stricter legacy
          // requirement that the historical connection still belongs to them.
          (request.apiKeyRecordId !== undefined ||
            ownedConnectionIds.has(post.accountId)),
      );

      const fetchedAt = new Date().toISOString();
      const metricsByJobId = new Map<
        string,
        ProviderPostMetrics & { jobId: string; platform: string; provider: string }
      >();
      const unavailable: MetricsUnavailable[] = [];
      const groups = new Map<
        string,
        {
          connectionId: string;
          provider: string;
          posts: typeof posts;
        }
      >();

      for (const post of posts) {
        const exactConnection = ownedConnectionsById.get(post.accountId);
        const providerConnections =
          ownedConnectionsByProvider.get(post.provider) ?? [];
        const connection =
          exactConnection?.provider === post.provider
            ? exactConnection
            : providerConnections.length === 1
              ? providerConnections[0]
              : undefined;
        if (!connection) {
          const isAmbiguous = providerConnections.length > 1;
          unavailable.push({
            jobId: post.jobId,
            providerPostId: post.providerPostId,
            platform: post.platform,
            provider: post.provider,
            code: isAmbiguous
              ? "metrics_connection_ambiguous"
              : "metrics_connection_unavailable",
            message: isAmbiguous
              ? `This historical post cannot be matched safely because more than one active "${post.provider}" connection exists.`
              : `No active "${post.provider}" connection is available for this historical post.`,
          });
          continue;
        }

        const key = `${post.provider}:${connection.id}`;
        const group = groups.get(key) ?? {
          connectionId: connection.id,
          provider: post.provider,
          posts: [],
        };
        group.posts.push(post);
        groups.set(key, group);
      }

      for (const group of groups.values()) {
        const provider = options.providerRegistry.get(group.provider);
        if (!provider?.getPostMetrics) {
          for (const post of group.posts) {
            unavailable.push({
              jobId: post.jobId,
              providerPostId: post.providerPostId,
              platform: post.platform,
              provider: post.provider,
              code: "provider_metrics_not_supported",
              message: `Engagement metrics are not implemented for provider "${post.provider}".`,
            });
          }
          continue;
        }

        const snapshots: ProviderPostMetrics[] = [];
        try {
          const providerPostIds = group.posts.flatMap((post) =>
            post.providerPostId ? [post.providerPostId] : [],
          );
          for (let offset = 0; offset < providerPostIds.length; offset += 100) {
            snapshots.push(
              ...(await provider.getPostMetrics({
                connectionId: group.connectionId,
                providerPostIds: providerPostIds.slice(offset, offset + 100),
              })),
            );
          }
        } catch (error) {
          console.error(
            `Failed to fetch ${group.provider} post metrics`,
            error,
          );
          for (const post of group.posts) {
            unavailable.push({
              jobId: post.jobId,
              providerPostId: post.providerPostId,
              platform: post.platform,
              provider: post.provider,
              code: "provider_metrics_unavailable",
              message: `Could not load ${post.provider} engagement metrics at this time.`,
            });
          }
          continue;
        }

        const byProviderPostId = new Map(
          snapshots.map((snapshot) => [snapshot.providerPostId, snapshot]),
        );
        for (const post of group.posts) {
          const snapshot = post.providerPostId
            ? byProviderPostId.get(post.providerPostId)
            : undefined;
          if (!snapshot) {
            unavailable.push({
              jobId: post.jobId,
              providerPostId: post.providerPostId,
              platform: post.platform,
              provider: post.provider,
              code: "provider_post_not_returned",
              message: "The provider did not return this post in its metrics response.",
            });
            continue;
          }
          metricsByJobId.set(post.jobId, {
            ...snapshot,
            jobId: post.jobId,
            platform: post.platform,
            provider: post.provider,
          });
        }
      }

      response.json({
        ok: true,
        fetchedAt,
        metrics: [...metricsByJobId.values()],
        unavailable,
        definitions: {
          impressions: "Provider-defined post impressions; not unique people.",
          likes: "Provider-defined likes.",
          saves: "Provider-defined bookmarks or saves.",
          comments: "Provider-defined replies or comments.",
          shares: "Provider-defined reposts plus quote posts when both exist.",
          clicks:
            "Provider-defined outbound link clicks; null when the provider does not expose them.",
        },
      });
    } catch (error) {
      next(error);
    }
  });

  return router;
}
