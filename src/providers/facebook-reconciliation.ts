export type FacebookReconciledComment = {
  externalId: string;
  parentExternalId: string;
  pageId: string;
  authorId: string;
  authorName?: string;
  text?: string;
  providerOccurredAt: string;
};

export type FacebookReconciledMessage = {
  externalId: string;
  pageId: string;
  authorId: string;
  authorName?: string;
  text?: string;
  providerOccurredAt: string;
};

export type FacebookReconciliationOptions = {
  graphApiVersion?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
};

type GraphCollection<T> = {
  data?: T[];
  error?: {
    message?: string;
    code?: number | string;
    error_subcode?: number | string;
  };
};

type FacebookPerson = {
  id?: string;
  name?: string;
};

type FacebookCommentNode = {
  id?: string;
  message?: string;
  created_time?: string;
  from?: FacebookPerson;
  parent?: { id?: string };
};

type FacebookPostNode = {
  id?: string;
  comments?: GraphCollection<FacebookCommentNode>;
};

type FacebookMessageNode = {
  id?: string;
  message?: string;
  created_time?: string;
  is_unsupported?: boolean;
  from?: FacebookPerson;
  to?: GraphCollection<FacebookPerson>;
};

type FacebookConversationNode = {
  id?: string;
  messages?: GraphCollection<FacebookMessageNode>;
};

const DEFAULT_GRAPH_API_VERSION = "v21.0";
const DEFAULT_TIMEOUT_MS = 15_000;

/**
 * Bounded reconciliation sweep for recent Page comments.
 *
 * Webhooks remain primary. This pull path uses the same official Page token
 * and permissions to recover delivery gaps, then relies on EngagementStore's
 * provider/external-id uniqueness contract for deduplication.
 */
export async function listRecentFacebookPageComments(
  pageId: string,
  pageAccessToken: string,
  options: FacebookReconciliationOptions = {},
): Promise<FacebookReconciledComment[]> {
  const url = graphUrl(`${pageId}/posts`, options.graphApiVersion);
  url.searchParams.set(
    "fields",
    "id,comments.limit(100){id,message,created_time,from{id,name},parent{id}}",
  );
  url.searchParams.set("limit", "50");
  const posts = await graphCollection<FacebookPostNode>(
    url,
    pageAccessToken,
    "Facebook Page comments reconciliation",
    options,
  );

  const byId = new Map<string, FacebookReconciledComment>();
  for (const post of posts) {
    const postId = cleanString(post.id);
    if (!postId) continue;
    for (const comment of post.comments?.data ?? []) {
      const externalId = cleanString(comment.id);
      const authorId = cleanString(comment.from?.id);
      const providerOccurredAt = providerTime(comment.created_time);
      if (
        !externalId ||
        !authorId ||
        authorId === pageId ||
        !providerOccurredAt
      ) {
        continue;
      }
      byId.set(externalId, {
        externalId,
        parentExternalId: cleanString(comment.parent?.id) ?? postId,
        pageId,
        authorId,
        ...(cleanString(comment.from?.name)
          ? { authorName: cleanString(comment.from?.name) }
          : {}),
        ...(cleanString(comment.message)
          ? { text: cleanString(comment.message) }
          : {}),
        providerOccurredAt,
      });
    }
  }
  return [...byId.values()];
}

/**
 * Bounded reconciliation sweep for recent Messenger conversations.
 *
 * The sender and receiving Page are derived only from Meta's Graph response,
 * preserving the same fail-closed reply target contract as signed webhooks.
 */
export async function listRecentFacebookPageMessages(
  pageId: string,
  pageAccessToken: string,
  options: FacebookReconciliationOptions = {},
): Promise<FacebookReconciledMessage[]> {
  const url = graphUrl(`${pageId}/conversations`, options.graphApiVersion);
  url.searchParams.set("platform", "messenger");
  url.searchParams.set(
    "fields",
    "id,messages.limit(20){id,message,created_time,is_unsupported,from{id,name},to{id,name}}",
  );
  url.searchParams.set("limit", "20");
  const conversations = await graphCollection<FacebookConversationNode>(
    url,
    pageAccessToken,
    "Facebook Messenger reconciliation",
    options,
  );

  const byId = new Map<string, FacebookReconciledMessage>();
  for (const conversation of conversations) {
    for (const message of conversation.messages?.data ?? []) {
      const externalId = cleanString(message.id);
      const authorId = cleanString(message.from?.id);
      const providerOccurredAt = providerTime(message.created_time);
      const addressedToPage = (message.to?.data ?? []).some(
        (recipient) => cleanString(recipient.id) === pageId,
      );
      if (
        !externalId ||
        !authorId ||
        authorId === pageId ||
        !addressedToPage ||
        !providerOccurredAt ||
        message.is_unsupported === true
      ) {
        continue;
      }
      byId.set(externalId, {
        externalId,
        pageId,
        authorId,
        ...(cleanString(message.from?.name)
          ? { authorName: cleanString(message.from?.name) }
          : {}),
        ...(cleanString(message.message)
          ? { text: cleanString(message.message) }
          : {}),
        providerOccurredAt,
      });
    }
  }
  return [...byId.values()];
}

async function graphCollection<T>(
  url: URL,
  pageAccessToken: string,
  context: string,
  options: FacebookReconciliationOptions,
): Promise<T[]> {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
  );
  timeout.unref?.();
  try {
    const response = await (options.fetchImpl ?? fetch)(url.toString(), {
      signal: controller.signal,
      headers: {
        authorization: `Bearer ${pageAccessToken}`,
      },
    });
    const payload = (await response.json().catch(() => ({}))) as GraphCollection<T>;
    if (!response.ok) {
      throw new Error(
        `${context} failed (${response.status})${graphErrorDetail(payload.error)}`,
      );
    }
    return Array.isArray(payload.data) ? payload.data : [];
  } finally {
    clearTimeout(timeout);
  }
}

function graphUrl(path: string, graphApiVersion?: string): URL {
  const version = (graphApiVersion ?? DEFAULT_GRAPH_API_VERSION).replace(
    /^\/+|\/+$/g,
    "",
  );
  return new URL(
    `https://graph.facebook.com/${version}/${encodeGraphPath(path)}`,
  );
}

function encodeGraphPath(path: string): string {
  return path
    .split("/")
    .filter(Boolean)
    .map((part) => encodeURIComponent(part))
    .join("/");
}

function graphErrorDetail(error: GraphCollection<never>["error"]): string {
  if (!error) return "";
  const labels: string[] = [];
  if (error.code !== undefined) labels.push(`code ${String(error.code)}`);
  if (error.error_subcode !== undefined) {
    labels.push(`subcode ${String(error.error_subcode)}`);
  }
  const message = cleanString(error.message);
  if (message) labels.push(message);
  return labels.length > 0 ? `: ${labels.join("; ")}` : "";
}

function providerTime(value: unknown): string | undefined {
  const raw = cleanString(value);
  if (!raw) return undefined;
  const date = new Date(raw);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
}

function cleanString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.trim();
  return cleaned || undefined;
}
