import type { CallToolResult } from "@modelcontextprotocol/server";

type JsonObject = Record<string, unknown>;

const CONNECTION_FIELDS = [
  "id", "provider", "handle", "status", "brandLabel", "brandColor",
  "createdAt", "updatedAt",
] as const;
const POST_FIELDS = [
  "id", "jobId", "accountId", "platform", "text", "scheduledAt", "status",
  "provider", "providerPostId", "errorMessage", "createdAt", "updatedAt",
] as const;
const STRICT_RECEIPT_FIELDS = [
  "contract", "jobId", "state", "automaticRetryAllowed", "publicationConfirmed",
  "confirmationSource", "provider", "providerPostId", "receiptDeleted",
  "usageAccounting", "createdAt", "updatedAt",
] as const;

/**
 * REST/dashboard rows carry ownership and replay fields that are not needed by
 * an assistant. Project those row-based tools at the hosted boundary only;
 * their REST and local stdio contracts remain unchanged. Other hosted tools
 * already use purpose-built public response projections in their REST routes.
 */
export function minimizeHostedToolResult(
  toolName: string,
  result: CallToolResult,
): CallToolResult {
  if (![
    "fanout_list_connections", "fanout_list_posts", "fanout_get_job",
    "fanout_cancel_job",
  ].includes(toolName)) return result;

  const clone = structuredClone(result);
  for (const item of clone.content) {
    if (item.type !== "text") continue;
    try {
      const payload: unknown = JSON.parse(item.text);
      if (isRecord(payload)) {
        item.text = JSON.stringify(projectPayload(toolName, payload), null, 2);
      }
    } catch {
      // The shared client reduces non-2xx errors to their public error message,
      // not the raw response object. Do not rewrite arbitrary user/error text.
    }
  }
  if (isRecord(clone.structuredContent)) {
    clone.structuredContent = projectPayload(toolName, clone.structuredContent);
  }
  return clone;
}

function projectPayload(toolName: string, payload: JsonObject): JsonObject {
  const projected = pickScalars(payload, ["ok", "message"]);
  if (isRecord(payload.error)) {
    projected.error = pickScalars(payload.error, ["code", "message"]);
  }
  if (toolName === "fanout_list_connections" && Array.isArray(payload.connections)) {
    projected.connections = payload.connections.filter(isRecord).map((row) =>
      pickScalars(row, CONNECTION_FIELDS),
    );
  }
  if (toolName === "fanout_list_posts" && Array.isArray(payload.posts)) {
    projected.posts = payload.posts.filter(isRecord).map(projectPost);
  }
  if ((toolName === "fanout_get_job" || toolName === "fanout_cancel_job") && isRecord(payload.job)) {
    projected.job = projectPost(payload.job);
  }
  return projected;
}

function projectPost(row: JsonObject): JsonObject {
  const projected = pickScalars(row, POST_FIELDS);
  if (Array.isArray(row.mediaUrls)) {
    projected.mediaUrls = row.mediaUrls.filter((url) => typeof url === "string");
  }
  if (isRecord(row.strictReceipt)) {
    projected.strictReceipt = pickScalars(row.strictReceipt, STRICT_RECEIPT_FIELDS);
  }
  return projected;
}

function pickScalars(value: JsonObject, fields: readonly string[]): JsonObject {
  return Object.fromEntries(fields.filter((key) => {
    const field = value[key];
    return field === null || ["string", "number", "boolean"].includes(typeof field);
  }).map((key) => [key, value[key]]));
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
