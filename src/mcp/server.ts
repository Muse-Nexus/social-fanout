import process from "node:process";
import {
  createSocialFanoutClient,
  validateMcpFirstCommentRequest,
  firstCommentCapabilityAvailable,
  SocialFanoutApiError,
  type McpPublishRequest,
  type SocialFanoutClient,
  type StartOAuthInput,
} from "./fanout-client.js";

type JsonObject = Record<string, unknown>;

type JsonRpcRequest = {
  jsonrpc?: "2.0";
  id?: string | number | null;
  method?: string;
  params?: unknown;
};

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
};

// MCP tool annotations are hints for clients deciding when to ask before a
// call. Social Fanout's own reads never change state; publishing and
// canceling change what reaches (or no longer reaches) a real audience.
type McpToolAnnotations = {
  title: string;
  readOnlyHint: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint: boolean;
};

type McpToolHints = Omit<McpToolAnnotations, "title">;

type McpTool = {
  name: string;
  title: string;
  description: string;
  inputSchema: JsonObject;
  annotations: McpToolAnnotations;
};

type McpToolDefinition = Omit<McpTool, "annotations"> & { hints: McpToolHints };

const READ_ONLY: McpToolHints = {
  readOnlyHint: true,
  openWorldHint: false,
};
const CANCELS_SCHEDULED_POST: McpToolHints = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
};
const CREATES_CONNECTION_LINK: McpToolHints = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};
const PUBLISHES_TO_AUDIENCE: McpToolHints = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: true,
};

export const MCP_SERVER_VERSION = "0.1.7";

const FANOUT_MCP_TOOL_DEFINITIONS: McpToolDefinition[] = [
  {name:'fanout_first_comment_capability',title:'Read automatic first-comment availability',hints:READ_ONLY,description:'Read availability and exact owned Facebook Page/Comments connection pairs. This is read-only and does not activate the feature or publish.',inputSchema:objectSchema({},[])},
  {name:'fanout_first_comment_status',title:'Read original first-comment command status',hints:READ_ONLY,description:'Read independent parent, comment and accounting status using exactly one jobId or original requestKey. After uncertainty use the ORIGINAL requestKey; this never reposts or creates an intent. Unavailable while the feature is OFF.',inputSchema:{...objectSchema({jobId:{type:'string'},requestKey:{type:'string',minLength:1,maxLength:200}},[]),oneOf:[{required:['jobId']},{required:['requestKey']}]}},
  {name:'fanout_publish_with_first_comment',title:'Publish with an explicit Facebook first comment',hints:PUBLISHES_TO_AUDIENCE,description:'Send ONE explicitly authorized Facebook Page post and exact firstComment through an eligible owned Comments connection. No extra confirmation-token ritual applies to this dedicated tool. Generate a unique requestKey ONCE for this user command and preserve it in tool arguments across retries/reconnects. Never generate a new key merely because a response is uncertain: read fanout_first_comment_status with the original key. A genuinely new authorized command may use identical content with a new key. Text, one HTTPS image, or one already verified owned image when owned_image capability and ownedImage=true on the exact selected target pair are explicitly available. Owned images publish now only; no dryRun, fanout, video or replay. A published parent stays successful even if its comment is blocked or unknown.',inputSchema:objectSchema({accountId:{type:'string'},connectionId:{type:'string'},platform:{type:'string',enum:['facebook']},pageId:{type:'string'},text:{type:'string'},mediaUrls:{type:'array',maxItems:1,items:{type:'string'}},mediaAssetIds:{type:'array',minItems:1,maxItems:1,items:{type:'string',format:'uuid'},description:'One previously uploaded verified owned image; requires owned_image capability and ownedImage=true on the exact target pair, empty mediaUrls and no schedule. Never invent an asset ID.'},scheduledAt:{type:['string','null']},firstComment:objectSchema({text:{type:'string',minLength:1,maxLength:2000},commentsConnectionId:{type:'string'}},['text','commentsConnectionId']),requestKey:{type:'string',minLength:1,maxLength:200,description:'Stable identity of this explicit command; reuse the original value after uncertainty. Never substitute a JSON-RPC request id or content-only permanent hash.'}},['accountId','connectionId','platform','pageId','text','firstComment','requestKey'])},

  {
    name: "fanout_health",
    title: "Check API health",
    hints: READ_ONLY,
    description: "Check Social Fanout API health.",
    inputSchema: objectSchema({}, []),
  },
  {
    name: "fanout_list_providers",
    title: "List providers",
    hints: READ_ONLY,
    description: "List configured Social Fanout providers and their capabilities.",
    inputSchema: objectSchema({}, []),
  },
  {
    name: "fanout_list_connections",
    title: "List connected accounts",
    hints: READ_ONLY,
    description:
      "List social account connections available to the configured Social Fanout API key.",
    inputSchema: objectSchema({}, []),
  },
  {
    name: "fanout_publishing_capabilities",
    title: "Read publishing capabilities",
    hints: READ_ONLY,
    description:
      "Read implemented formats, media limits, required fields, scheduling and receipt behavior for each owned connection before preparing a post. Includes separate configured-provider readiness, stored connection health and strict support. Makes no provider requests and does not verify live permissions or native visibility.",
    inputSchema: objectSchema({}, []),
  },
  {
    name: "fanout_list_posts",
    title: "List recent posts",
    hints: READ_ONLY,
    description:
      "Review recent published, scheduled, queued, failed, action-required, and canceled Social Fanout posts for the configured API key.",
    inputSchema: objectSchema(
      {
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 200,
          description: "Maximum posts to return. Defaults to 50.",
        },
      },
      [],
    ),
  },
  {
    name: "fanout_get_job",
    title: "Get job status",
    hints: READ_ONLY,
    description:
      "Read the current durable status and provider receipt for one Social Fanout publish job.",
    inputSchema: objectSchema(
      {
        jobId: {
          type: "string",
          description: "Durable job id returned by fanout_publish_post.",
        },
      },
      ["jobId"],
    ),
  },
  {
    name: "fanout_cancel_job",
    title: "Cancel scheduled post",
    hints: CANCELS_SCHEDULED_POST,
    description:
      "Cancel a future scheduled Social Fanout job before the worker claims it, so the post does not go out. Confirm with the user first. The canceled audit receipt remains durable.",
    inputSchema: objectSchema(
      {
        jobId: {
          type: "string",
          description: "Durable scheduled job id.",
        },
      },
      ["jobId"],
    ),
  },
  {
    name: "fanout_start_oauth",
    title: "Start account connection",
    hints: CREATES_CONNECTION_LINK,
    description:
      "Create a first-party connection URL. The API key owner must sign in to SocialFanout and confirm the destination key before authorizing the provider. The URL contains no API key or PKCE verifier.",
    inputSchema: objectSchema(
      {
        provider: {
          type: "string",
          description:
            "Provider id, such as twitter, linkedin, youtube, or pinterest.",
        },
        returnTo: {
          type: "string",
          description: "Optional relative dashboard return path.",
        },
      },
      ["provider"],
    ),
  },
  {
    name: "fanout_publish_post",
    title: "Publish or schedule post",
    hints: PUBLISHES_TO_AUDIENCE,
    description:
      "Publish now or schedule a post through an existing Social Fanout connection. Always call with dryRun=true first: it checks routing and entitlements without calling the social provider or using publish quota. Then publish live (dryRun omitted or false) only after the user approves the exact content, destination and schedule. Pinterest is immediate-only. Local stdio accepts an optional requestKey: retain the same key and unchanged live arguments across retries/reconnects; never replace it after uncertainty. Use distinct validation-only and approved-live keys. Without a key, legacy requests have no caller-key retry protection. This is not an exactly-once guarantee.",
    inputSchema: objectSchema(
      {
        accountId: {
          type: "string",
          description: "Target account or connection id.",
        },
        connectionId: {
          type: "string",
          description: "Stored connection id when it differs from accountId.",
        },
        platform: {
          type: "string",
          enum: [
            "facebook",
            "instagram",
            "threads",
            "twitter",
            "linkedin",
            "tiktok",
            "youtube",
            "pinterest",
            "reddit",
            "discord",
            "bluesky",
            "email",
          ],
        },
        text: { type: "string", description: "Post caption/body text." },
        mediaUrls: {
          type: "array",
          items: { type: "string" },
          description: "Public media URLs. Use [] for text-only posts.",
        },
        pageId: {
          type: "string",
          description:
            "Provider-specific target, such as a Pinterest board or Reddit target.",
        },
        subject: {
          type: "string",
          description:
            "Optional title: the Pinterest Pin title (truncated to 100 characters) or the email subject. Other platforms ignore it.",
        },
        link: {
          type: "string",
          description:
            "Optional Pinterest destination (click-through) URL: an absolute http(s) URL of at most 2048 characters. Other platforms ignore it, so put a URL in text for those.",
        },
        privacyLevel: {
          type: "string",
          description:
            "Provider-specific privacy, such as public, unlisted, or private for YouTube.",
        },
        publishMode: { type: "string", enum: ["direct", "draft"] },
        scheduledAt: {
          type: ["string", "null"],
          description: "ISO datetime or null for immediate publishing.",
        },
        dryRun: {
          type: "boolean",
          description:
            "Send true first: checks routing and entitlements without calling a social provider or consuming publish quota. Omitted or false publishes live; use it only after the user approves the content, destination and schedule.",
        },
        requestKey: {
          type: "string",
          minLength: 1,
          maxLength: 200,
          pattern: "^(?!strict-v1:)[\\x21-\\x7e]+$",
          description:
            "Local stdio only: stable identity for this exact command, sent only as Idempotency-Key. Use 1-200 non-space printable ASCII characters; strict-v1: is reserved. Generate once, keep the exact body and key after uncertainty, and check recent posts/job status before any retry. A genuinely new approved command needs a new key, even with identical content. Use a separate key for dryRun. Never use a JSON-RPC id or permanent content-only hash. Hosted MCP uses its confirmationToken instead.",
        },
        allowComment: { type: "boolean" },
        allowDuet: { type: "boolean" },
        allowStitch: { type: "boolean" },
        brandContentToggle: { type: "boolean" },
        brandOrganicToggle: { type: "boolean" },
        isAiGenerated: { type: "boolean" },
      },
      ["accountId", "platform", "text"],
    ),
  },
];

export const FANOUT_MCP_TOOLS: McpTool[] = FANOUT_MCP_TOOL_DEFINITIONS.map(
  ({ hints, ...tool }) => ({
    ...tool,
    annotations: { title: tool.title, ...hints },
  }),
);

/** Discovery is advisory: the client rechecks capability independently before every new-tool POST. */
export async function discoverFanoutMcpTools(client:SocialFanoutClient):Promise<McpTool[]>{
 let available=false;try{available=firstCommentCapabilityAvailable(await client.firstCommentCapability());}catch{/* Unavailable backend hides only the new write tool. */}
 return FANOUT_MCP_TOOLS.filter(tool=>tool.name!=='fanout_publish_with_first_comment'||available);
}

export async function handleMcpRequest(
  request: JsonRpcRequest,
  client: SocialFanoutClient,
): Promise<JsonRpcResponse | undefined> {
  if (
    request.id === undefined &&
    request.method?.startsWith("notifications/")
  ) {
    return undefined;
  }

  const id = request.id ?? null;
  switch (request.method) {
    case "initialize":
      return response(id, {
        protocolVersion: requestedProtocolVersion(request.params),
        capabilities: { tools: {} },
        serverInfo: { name: "socialfanout-mcp", version: MCP_SERVER_VERSION },
      });
    case "ping":
      return response(id, {});
    case "tools/list":
      return response(id, { tools: await discoverFanoutMcpTools(client) });
    case "tools/call":
      return response(id, await callTool(request.params, client));
    default:
      return errorResponse(
        id,
        -32601,
        `Unknown method: ${request.method ?? "<missing>"}`,
      );
  }
}

export async function callFanoutMcpTool(
  name: string,
  args: JsonObject,
  client: SocialFanoutClient,
): Promise<{ content: Array<{ type: "text"; text: string }>; isError?: true }> {
  return (await callFanoutMcpToolDetailed(name, args, client)).result;
}

export async function callFanoutMcpToolDetailed(
  name: string,
  args: JsonObject,
  client: SocialFanoutClient,
): Promise<{
  result: { content: Array<{ type: "text"; text: string }>; isError?: true };
  error?: unknown;
}> {
  try {
    const result = await runTool(name, args, client);
    return { result: toolResult(result) };
  } catch (error) {
    return { result: toolError(toolErrorText(error)), error };
  }
}

/**
 * Canonical hosted-publish shape after applying the same parsing rules as the
 * local MCP tool and the same REST defaults as SocialFanoutClient. Safety
 * receipts must bind this shape, not caller syntax that the API later erases.
 */
export function canonicalMcpPublishArguments(
  args: JsonObject,
  options: { resolvedProvider?: string } = {},
): McpPublishRequest {
  const parsed = requiredPublishInput(args);
  const {
    // Caller retry metadata must never mint a different hosted confirmation
    // or durable claim for the same provider-effective publish intent.
    idempotencyKey: _idempotencyKey,
    connectionId,
    pageId,
    privacyLevel,
    publishMode,
    allowComment,
    allowDuet,
    allowStitch,
    brandContentToggle,
    brandOrganicToggle,
    isAiGenerated,
    scheduledAt,
    ...shared
  } = parsed;
  // The REST resolver gives connectionId precedence and rewrites accountId to
  // that owned connection. Reject a conflicting alias before minting a receipt:
  // an ignored caller field must not create another claim for the same write.
  if (connectionId && connectionId !== parsed.accountId) {
    throw new Error("accountId must match connectionId when both are supplied.");
  }
  const canonical: McpPublishRequest = {
    ...shared,
    mediaUrls: parsed.mediaUrls ?? [],
    scheduledAt: canonicalSchedule(scheduledAt),
  };

  if (
    parsed.platform === "instagram" &&
    options.resolvedProvider === "instagram"
  ) {
    canonical.text = parsed.text.trim();
  }
  if (parsed.platform === "reddit") {
    canonical.text = canonicalRedditText(
      parsed.text,
      canonical.mediaUrls?.[0] !== undefined,
    );
  }
  if (parsed.platform === "discord") {
    canonical.text = parsed.text.trim();
    canonical.mediaUrls = (canonical.mediaUrls ?? []).filter(
      (url) => url.length > 0,
    );
  }

  // Bind only provider-effective options. The REST endpoint accepts this
  // shared request shape for every platform, but providers ignore options that
  // belong to another platform. Retaining those ignored values would let a
  // caller mint a fresh claim key for the same irreversible provider write.
  if (
    (parsed.platform === "facebook" ||
      (parsed.platform === "instagram" &&
        options.resolvedProvider !== "instagram") ||
      parsed.platform === "pinterest" ||
      parsed.platform === "reddit") &&
    pageId
  ) {
    canonical.pageId = pageId;
  }

  if (parsed.platform === "youtube") {
    canonical.privacyLevel =
      privacyLevel === "public" ||
      privacyLevel === "unlisted" ||
      privacyLevel === "private"
        ? privacyLevel
        : "private";
  }

  if (parsed.platform === "tiktok") {
    const effectiveMode = publishMode ?? "direct";
    canonical.publishMode = effectiveMode;
    if (effectiveMode === "direct") {
      if (privacyLevel) canonical.privacyLevel = privacyLevel;
      canonical.allowComment = allowComment ?? false;
      canonical.allowDuet = allowDuet ?? false;
      canonical.allowStitch = allowStitch ?? false;
      canonical.brandContentToggle = brandContentToggle ?? false;
      canonical.brandOrganicToggle = brandOrganicToggle ?? false;
      canonical.isAiGenerated = isAiGenerated ?? false;
    } else {
      // TikTok's draft upload transfers only the video. Caption, privacy and
      // disclosure choices are completed in TikTok and are not provider input.
      canonical.text = "";
    }
  }

  return canonical;
}

function canonicalSchedule(value: string | null | undefined): string | null {
  if (value === null || value === undefined || value.trim() === "") return null;
  const milliseconds = Date.parse(value);
  if (Number.isNaN(milliseconds)) {
    throw new Error(
      "scheduledAt must be a valid ISO-8601 date-time string (for example, 2026-07-01T15:00:00Z).",
    );
  }
  return new Date(milliseconds).toISOString();
}

function canonicalRedditText(text: string, hasLink: boolean): string {
  const trimmed = text.trim();
  const [firstLine = trimmed, ...rest] = trimmed.split(/\r?\n/);
  const title =
    firstLine.replace(/\s+/g, " ").trim().slice(0, 300) ||
    "Social Fanout update";
  if (hasLink) return title;
  const body = rest.join("\n").trim() || trimmed;
  return `${title}\n${body}`;
}

async function callTool(
  params: unknown,
  client: SocialFanoutClient,
): Promise<unknown> {
  if (!isRecord(params) || typeof params.name !== "string") {
    return toolError("tools/call requires a tool name.");
  }

  const args = isRecord(params.arguments) ? params.arguments : {};
  return callFanoutMcpTool(params.name, args, client);
}

// Agents only see the tool error text, so a plan-limit rejection's upgrade
// link must be part of it rather than left in the unread response payload.
function toolErrorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const upgradeUrl =
    error instanceof SocialFanoutApiError
      ? upgradeUrlFrom(error.payload)
      : undefined;
  if (!upgradeUrl || message.includes(upgradeUrl)) return message;
  return `${message} Upgrade: ${upgradeUrl}`;
}

function upgradeUrlFrom(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  const nested = isRecord(payload.error) ? payload.error.upgrade_url : undefined;
  for (const candidate of [payload.upgrade_url, nested]) {
    if (typeof candidate === "string" && /^https:\/\/\S+$/.test(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

async function runTool(
  name: string,
  args: JsonObject,
  client: SocialFanoutClient,
): Promise<unknown> {
  switch (name) {
    // Legacy `postfizz_*` names are accepted alongside the canonical `fanout_*`
    // ones during the rebrand so existing agent integrations keep working.
    case "fanout_health":
    case "postfizz_health":
      return client.health();
    case "fanout_list_providers":
    case "postfizz_list_providers":
      return client.listProviders();
    case "fanout_list_connections":
    case "postfizz_list_connections":
      return client.listConnections();
    case "fanout_publishing_capabilities":
      return client.publishingCapabilities();
    case "fanout_list_posts":
    case "postfizz_list_posts":
      return client.listPosts(optionalPositiveInteger(args, "limit", 200));
    case "fanout_get_job":
      return client.getJob(requiredString(args, "jobId"));
    case "fanout_cancel_job":
      return client.cancelJob(requiredString(args, "jobId"));
    case "fanout_start_oauth":
    case "postfizz_start_oauth":
      return client.startOAuth(requiredStartOAuthInput(args));
    case 'fanout_first_comment_capability':
      if(Object.keys(args).length)throw Error('Capability discovery takes no arguments.');
      return client.firstCommentCapability();
    case 'fanout_first_comment_status':
      return client.firstCommentStatus(args as {jobId?:string;requestKey?:string});
    case 'fanout_publish_with_first_comment':
      return client.publishWithFirstComment(validateMcpFirstCommentRequest(args));
    case "fanout_publish_post":
    case "postfizz_publish_post":
      return client.publishPost(requiredPublishInput(args));
    default:
      throw new Error(`Unknown Social Fanout tool: ${name}`);
  }
}

function requiredStartOAuthInput(args: JsonObject): StartOAuthInput {
  const provider = requiredString(args, "provider");
  const returnTo = optionalString(args, "returnTo");
  return { provider, ...(returnTo ? { returnTo } : {}) };
}

function requiredPublishInput(args: JsonObject): McpPublishRequest {
  if(Object.hasOwn(args,'firstComment'))throw Error('Use fanout_publish_with_first_comment; ordinary publishing never silently drops automatic comments.');
  // This tool publishes to one destination per call. Refuse a REST-style
  // `targets` array rather than silently publishing to accountId alone.
  if (Object.hasOwn(args, "targets")) {
    throw new Error(
      "targets is not supported: fanout_publish_post publishes to one connected destination per call. Send accountId and platform, and call once per destination. For multi-destination fan-out in a single request, use the REST API's targets array (POST /v1/publish, up to 20).",
    );
  }

  const dryRun = args.dryRun;
  if (dryRun !== undefined && typeof dryRun !== "boolean") {
    throw new Error("dryRun must be a boolean.");
  }

  const platform = requiredString(args, "platform") as McpPublishRequest["platform"];
  const publishMode = optionalPublishMode(args);
  const allowsEmptyText =
    platform === "tiktok" && publishMode === "draft" && args.text === "";
  const requestKey = optionalPublishRequestKey(args);

  return {
    accountId: requiredString(args, "accountId"),
    platform,
    text: allowsEmptyText ? "" : requiredString(args, "text"),
    ...(optionalStringArray(args, "mediaUrls")
      ? { mediaUrls: optionalStringArray(args, "mediaUrls") }
      : {}),
    ...(optionalString(args, "connectionId")
      ? { connectionId: optionalString(args, "connectionId") }
      : {}),
    ...(optionalString(args, "pageId")
      ? { pageId: optionalString(args, "pageId") }
      : {}),
    ...(optionalString(args, "privacyLevel")
      ? { privacyLevel: optionalString(args, "privacyLevel") }
      : {}),
    ...(optionalString(args, "subject")
      ? { subject: optionalString(args, "subject") }
      : {}),
    ...(optionalString(args, "link")
      ? { link: optionalString(args, "link")?.trim() }
      : {}),
    ...(publishMode ? { publishMode } : {}),
    ...(optionalBoolean(args, "allowComment") !== undefined
      ? { allowComment: optionalBoolean(args, "allowComment") }
      : {}),
    ...(optionalBoolean(args, "allowDuet") !== undefined
      ? { allowDuet: optionalBoolean(args, "allowDuet") }
      : {}),
    ...(optionalBoolean(args, "allowStitch") !== undefined
      ? { allowStitch: optionalBoolean(args, "allowStitch") }
      : {}),
    ...(optionalBoolean(args, "brandContentToggle") !== undefined
      ? { brandContentToggle: optionalBoolean(args, "brandContentToggle") }
      : {}),
    ...(optionalBoolean(args, "brandOrganicToggle") !== undefined
      ? { brandOrganicToggle: optionalBoolean(args, "brandOrganicToggle") }
      : {}),
    ...(optionalBoolean(args, "isAiGenerated") !== undefined
      ? { isAiGenerated: optionalBoolean(args, "isAiGenerated") }
      : {}),
    ...(args.scheduledAt === null
      ? { scheduledAt: null }
      : optionalString(args, "scheduledAt")
        ? { scheduledAt: optionalString(args, "scheduledAt") }
        : {}),
    ...(dryRun === undefined ? {} : { dryRun }),
    ...(requestKey === undefined ? {} : { idempotencyKey: requestKey }),
  };
}

function optionalPublishRequestKey(args: JsonObject): string | undefined {
  if (!Object.hasOwn(args, "requestKey")) return undefined;
  const value = args.requestKey;
  if (
    typeof value !== "string" ||
    value.length > 200 ||
    !/^[\x21-\x7e]+$/u.test(value) ||
    value.startsWith("strict-v1:")
  ) {
    throw new Error("requestKey must be 1-200 non-space printable ASCII characters and must not start with strict-v1:.");
  }
  return value;
}

function requiredString(args: JsonObject, field: string): string {
  const value = args[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${field} is required.`);
  }
  return value;
}

function optionalString(args: JsonObject, field: string): string | undefined {
  const value = args[field];
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function optionalStringArray(
  args: JsonObject,
  field: string,
): string[] | undefined {
  const value = args[field];
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`${field} must be an array of strings.`);
  }
  return value;
}

function optionalPositiveInteger(
  args: JsonObject,
  field: string,
  maximum: number,
): number | undefined {
  const value = args[field];
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > maximum
  ) {
    throw new Error(`${field} must be an integer between 1 and ${maximum}.`);
  }
  return value;
}

function optionalBoolean(args: JsonObject, field: string): boolean | undefined {
  const value = args[field];
  return typeof value === "boolean" ? value : undefined;
}

function optionalPublishMode(args: JsonObject): "direct" | "draft" | undefined {
  const value = args.publishMode;
  if (value === undefined) return undefined;
  if (value === "direct" || value === "draft") return value;
  throw new Error("publishMode must be direct or draft.");
}

function toolResult(
  result: unknown,
): { content: Array<{ type: "text"; text: string }> } {
  return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
}

function toolError(
  message: string,
): { content: Array<{ type: "text"; text: string }>; isError: true } {
  return { isError: true, content: [{ type: "text", text: message }] };
}

function requestedProtocolVersion(params: unknown): string {
  if (isRecord(params) && typeof params.protocolVersion === "string") {
    return params.protocolVersion;
  }
  return "2024-11-05";
}

function objectSchema(properties: JsonObject, required: string[]): JsonObject {
  return { type: "object", properties, required, additionalProperties: false };
}

function response(
  id: string | number | null,
  result: unknown,
): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function errorResponse(
  id: string | number | null,
  code: number,
  message: string,
  data?: unknown,
): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message, ...(data === undefined ? {} : { data }) },
  };
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMainModule(): boolean {
  return (
    process.argv[1]?.endsWith("/mcp/server.ts") ||
    process.argv[1]?.endsWith("/mcp/server.js")
  );
}

export async function runStdioServer(): Promise<void> {
  const apiKey = process.env.FANOUT_API_KEY ?? process.env.POSTFIZZ_API_KEY;
  if (!apiKey) {
    process.stderr.write(
      "FANOUT_API_KEY is required for the Social Fanout MCP server (legacy POSTFIZZ_API_KEY also accepted).\n",
    );
    process.exitCode = 1;
    return;
  }

  const client = createSocialFanoutClient({
    baseUrl:
      process.env.FANOUT_API_BASE_URL ??
      process.env.POSTFIZZ_API_BASE_URL ??
      "http://localhost:3000",
    apiKey,
  });
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (line) void handleLine(line, client);
      newlineIndex = buffer.indexOf("\n");
    }
  });
  process.stdin.on("end", () => {
    const line = buffer.trim();
    if (line) void handleLine(line, client);
  });
}

async function handleLine(line: string, client: SocialFanoutClient): Promise<void> {
  let parsed: JsonRpcRequest;
  try {
    parsed = JSON.parse(line) as JsonRpcRequest;
  } catch (error) {
    writeResponse(
      errorResponse(
        null,
        -32700,
        "Parse error",
        error instanceof Error ? error.message : String(error),
      ),
    );
    return;
  }

  try {
    const result = await handleMcpRequest(parsed, client);
    if (result) writeResponse(result);
  } catch (error) {
    writeResponse(
      errorResponse(
        parsed.id ?? null,
        -32603,
        error instanceof Error ? error.message : String(error),
      ),
    );
  }
}

function writeResponse(message: JsonRpcResponse): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

if (isMainModule()) {
  void runStdioServer();
}
