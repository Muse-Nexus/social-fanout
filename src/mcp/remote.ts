import { TEXT_COMMENT_MCP_TOOLS, callTextCommentMcpTool, textCommentMcpCapability } from './ordinary-text-comment.js';
import { OWNED_MCP_TOOLS, callOwnedMcpTool } from "./ordinary-owned.js";
import { createHash } from "node:crypto";
import type { IncomingMessage } from "node:http";
import {
  createMcpHandler,
  fromJsonSchema,
  McpServer,
  type AuthInfo,
  type CallToolResult,
  type ToolAnnotations,
} from "@modelcontextprotocol/server";
import { originValidation, toNodeHandler } from "@modelcontextprotocol/node";
import { Router, type Request, type Response } from "express";
import type { Analytics } from "../lib/analytics.js";
import type { McpPublishClaimStore } from "../lib/mcp-publish-claim-store.js";
import {
  createSocialFanoutClient,
  SocialFanoutApiError,
  type SocialFanoutClient,
} from "./fanout-client.js";
import type { McpPreflightReceiptManager } from "./preflight-receipt.js";
import { minimizeHostedToolResult } from "./remote-results.js";
import {
  canonicalMcpPublishArguments,
  discoverFanoutMcpTools,
  callFanoutMcpTool,
  callFanoutMcpToolDetailed,
  FANOUT_MCP_TOOLS,
  MCP_SERVER_VERSION,
} from "./server.js";

type JsonObject = Record<string, unknown>;

/** Portal/product surface, trusted only when mapped from an exact OAuth client id. */
export type McpClientSource = "claude" | "chatgpt" | "codex" | "unknown";
export type McpDirectorySource = "claude" | "openai" | "other";

export type VerifiedMcpPrincipal = {
  userId: string;
  clientId: string;
  apiKeyId: string;
  apiKeyFingerprint: string;
  source: McpDirectorySource;
  productSurface: McpClientSource;
  expiresAt: number;
  scopes: string[];
};

export type McpAccessTokenVerifier = {
  verifyAccessToken(token: string): Promise<VerifiedMcpPrincipal>;
};

export type McpInternalGrantBroker = {
  runWithGrant<T>(
    principal: VerifiedMcpPrincipal,
    operation: (internalToken: string) => Promise<T>,
  ): Promise<T>;
  resolve(
    internalToken: string,
    apiKeyId: string,
  ): Promise<string | undefined>;
};

export type RemoteMcpRouterOptions = {
  publicOrigin: string;
  supabaseUrl?: string;
  analytics?: Analytics;
  fetchImpl?: typeof fetch;
  tokenVerifier?: McpAccessTokenVerifier;
  internalGrantBroker: McpInternalGrantBroker;
  preflightReceipts: McpPreflightReceiptManager;
  publishClaimStore: McpPublishClaimStore;
  /** Exact hostnames accepted when a browser-like client sends Origin. */
  allowedOriginHostnames?: readonly string[];
};

const REMOTE_SERVER_INSTRUCTIONS =
  "Inspect connected accounts and publishing capabilities before posting. " +
  "Always call fanout_publish_post with dryRun=true first. Publish live only " +
  "with the confirmationToken returned by that exact dry run, and only after the user " +
  "explicitly confirms the exact text, destination, media, date, time, " +
  "and timezone. A Social Fanout acceptance is not proof of native visibility; " +
  "check the returned per-account result and durable job receipt. The separate fanout_publish_with_first_comment tool accepts an already authorized exact command without the ordinary preflight-token ritual. Preserve its original requestKey on uncertainty and use its read-only status tool; never silently choose a new key. " +
  "Confirm with the user before canceling a scheduled job. For fanout_publish_owned_media and " +
  "fanout_publish_text_with_first_comment, dry-run first, show the user the exact fields, and send the " +
  "unchanged request with its confirmationToken only after they confirm. Generate one requestKey per " +
  "fanout_publish_with_first_comment command and keep it across retries and reconnects. When an outcome " +
  "is unknown, read its status; never resend it or replace it with a new command.";

// The connector directory reviews tool descriptions: each one says what the tool
// does and when it applies, and none of them directs the model. Workflow guidance
// lives in REMOTE_SERVER_INSTRUCTIONS and in the dry-run results. The released
// local stdio package keeps its own descriptions unchanged, so the hosted
// transport replaces the affected ones here.
export const HOSTED_TOOL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  fanout_publish_post:
    "Publishes now or schedules a post through an existing Social Fanout connection. " +
    "With dryRun=true it checks routing and entitlements without calling the social provider or using publish quota, " +
    "and a successful dry run returns a short-lived confirmationToken. " +
    "A live request (dryRun omitted or false) is for content, a destination and a schedule the user has approved, " +
    "and must carry the confirmationToken from a dry run of the same unchanged arguments. " +
    "Pinterest is immediate-only. This is not an exactly-once guarantee.",
  fanout_cancel_job:
    "Cancels a future scheduled Social Fanout job before the worker claims it, so the post does not go out. " +
    "For a scheduled post the user has asked to cancel. The canceled audit receipt remains durable.",
  fanout_first_comment_status:
    "Reads independent parent, comment and accounting status for one first-comment command, using exactly one jobId " +
    "or the requestKey that command was sent with. It never reposts or creates an intent, so it is the safe lookup " +
    "after an uncertain response. Unavailable while the feature is OFF.",
  fanout_publish_with_first_comment:
    "Sends one explicitly authorized Facebook Page post and exact firstComment through an eligible owned Comments " +
    "connection. It takes no confirmationToken. The requestKey identifies the user's command: retries and reconnects " +
    "that reuse it refer to the same command, and a new key starts a new command even when the content is identical. " +
    "Accepts text, one HTTPS image, or one already verified owned image when owned_image capability and " +
    "ownedImage=true on the exact selected target pair are explicitly available. Owned images publish now only; " +
    "no dryRun, fanout, video or replay. A published parent stays successful even if its comment is blocked or unknown.",
  fanout_publish_owned_media:
    "Publishes one dashboard-uploaded verified file to 1–12 explicit supported destinations. " +
    "Scheduling requires advertised capability and an exact UTC scheduledAt; an optional first comment requires " +
    "advertised capability, one Facebook Page and an uploaded image. With dryRun=true it checks the file and the " +
    "selection without publishing and returns a confirmationToken. The live request (dryRun=false) is for the exact " +
    "file, destinations, post text, optional first-comment text and Comments connection, and scheduled time the user " +
    "confirmed, and must carry that token. Video acceptance is not publication. An unknown outcome may still have " +
    "published; this tool is not for resending or replacing such a request.",
  fanout_publish_text_with_first_comment:
    "Publishes new text or one HTTPS image URL to one advertised Facebook Page, then adds an explicitly reviewed " +
    "first comment. With dryRun=true it checks the exact Page and connection pair without publishing and returns a " +
    "confirmationToken and a requestKey. The live request (dryRun=false) is for the exact Page, both connections, " +
    "parent text, URL and comment text the user confirmed, and must be the unchanged request with that token. " +
    "The requestKey identifies the command for read-only status lookups; a repeat of the same command reads its " +
    "status and is not resent. No scheduling, video, uploaded file or fanout.",
};

/** Description served by the hosted connector for one tool. */
export function hostedToolDescription(tool: { name: string; description: string }): string {
  return HOSTED_TOOL_DESCRIPTIONS[tool.name] ?? tool.description;
}

export function createRemoteMcpRouter(
  options: RemoteMcpRouterOptions,
): Router {
  const router = Router();
  const publicOrigin = normalizeOrigin(options.publicOrigin);
  const resource = `${publicOrigin}/mcp`;
  const resourceMetadata =
    `${publicOrigin}/.well-known/oauth-protected-resource/mcp`;
  const authorizationServer = options.supabaseUrl
    ? `${options.supabaseUrl.replace(/\/+$/, "")}/auth/v1`
    : undefined;
  const validateOrigin = originValidation([
    new URL(publicOrigin).hostname,
    "chatgpt.com",
    "chat.openai.com",
    "codex.openai.com",
    "claude.ai",
    "claude.com",
    ...(options.allowedOriginHostnames ?? []),
  ]);

  const handler = createMcpHandler(
    async (context) => {
      const principal = principalFromAuthInfo(context.authInfo);
      const server = new McpServer(
        { name: "socialfanout-mcp", version: MCP_SERVER_VERSION },
        { instructions: REMOTE_SERVER_INSTRUCTIONS },
      );

      // Probe only discovery, not unrelated ordinary tool calls. A guessed/direct write
      // still performs its own capability check inside publishWithFirstComment.
      const isToolDiscovery=context.authInfo?.extra?.firstCommentToolDiscovery===true;
      const discoveredTools=isToolDiscovery?await options.internalGrantBroker.runWithGrant(principal,async internalToken=>discoverFanoutMcpTools(createSocialFanoutClient({baseUrl:publicOrigin,bearerToken:internalToken,apiKeyId:principal.apiKeyId,fetchImpl:options.fetchImpl??fetch}))):FANOUT_MCP_TOOLS;
      const ownedAvailable=isToolDiscovery?await options.internalGrantBroker.runWithGrant(principal,async internalToken=>{try{const response=await (options.fetchImpl??fetch)(publicOrigin+"/v1/owned-media/config",{headers:{Authorization:"Bearer "+internalToken,"x-api-key":"id:"+principal.apiKeyId}});const value=await response.json() as {available?:boolean;protocol?:string};return response.ok&&value.available===true&&["ordinary-owned-v1","ordinary-owned-v2"].includes(value.protocol??"");}catch{return false;}}):true;
      const textCommentAvailable=isToolDiscovery?await options.internalGrantBroker.runWithGrant(principal,async internalToken=>{try{const response=await (options.fetchImpl??fetch)(publicOrigin+"/v1/publish/strict-comment/capabilities",{headers:{Authorization:"Bearer "+internalToken,"x-api-key":"id:"+principal.apiKeyId},cache:"no-store"});return response.ok&&textCommentMcpCapability(await response.json()).available===true;}catch{return false;}}):true;
      for (const tool of [...discoveredTools,...(ownedAvailable?OWNED_MCP_TOOLS:[]),...(textCommentAvailable?TEXT_COMMENT_MCP_TOOLS:[])]) {
        server.registerTool(
          tool.name,
          {
            title: tool.title,
            description: hostedToolDescription(tool),
            inputSchema: fromJsonSchema(
              remoteInputSchema(tool.name, tool.inputSchema),
            ),
            annotations: {
              // Directory clients show annotations.title as the tool's display
              // name. The hosted-only tool groups carry it at the top level only.
              title: tool.title,
              ...tool.annotations,
              // OpenAI review requires all three hints to be explicit. Keep
              // the already-released local MCP package byte-stable while the
              // hosted directory transport fills the read-only default.
              destructiveHint: tool.annotations.destructiveHint ?? false,
            } as ToolAnnotations,
          },
          async (args) => {
            const objectArgs = isRecord(args) ? args : {};
            const result = await options.internalGrantBroker.runWithGrant(
              principal,
              async (internalToken) => {
                const client = createSocialFanoutClient({
                  baseUrl: publicOrigin,
                  bearerToken: internalToken,
                  apiKeyId: principal.apiKeyId,
                  fetchImpl: options.fetchImpl ?? fetch,
                });
                return sanitizeRemoteCommerceLinks(
                  minimizeHostedToolResult(
                    tool.name,
                    TEXT_COMMENT_MCP_TOOLS.some(candidate=>candidate.name===tool.name) ? await callTextCommentMcpTool(tool.name,objectArgs,{principal,receipts:options.preflightReceipts,claims:options.publishClaimStore,request:(path,init)=> (options.fetchImpl??fetch)(publicOrigin+path,{...init,headers:{Authorization:"Bearer "+internalToken,"x-api-key":"id:"+principal.apiKeyId,...init?.headers}})}) : tool.name.startsWith("fanout_owned_media_")||tool.name==="fanout_publish_owned_media" ? await callOwnedMcpTool(tool.name,objectArgs,{principal,receipts:options.preflightReceipts,claims:options.publishClaimStore,request:(path,init)=> (options.fetchImpl??fetch)(publicOrigin+path,{...init,headers:{Authorization:"Bearer "+internalToken,"x-api-key":"id:"+principal.apiKeyId,...init?.headers}})}) : await callRemoteFanoutTool(
                      tool.name,
                      objectArgs,
                      client,
                      principal,
                      options.preflightReceipts,
                      options.publishClaimStore,
                    ),
                  ),
                );
              },
            );
            recordMcpToolEvent(
              options.analytics,
              principal,
              tool.name,
              objectArgs,
              result,
            );
            return result;
          },
        );
      }
      return server;
    },
    {
      // One official SDK handler serves current 2026 and stateless 2025-era
      // Streamable HTTP clients from the same canonical tool definitions.
      legacy: "stateless",
      responseMode: "auto",
    },
  );
  const nodeHandler = toNodeHandler(handler, {
    onerror(error) {
      console.error("[mcp] transport error", error.message);
    },
  });

  const sendResourceMetadata = (request: Request, response: Response) => {
    if (!validateOrigin(request, response)) return;
    setCorsHeaders(request, response);
    if (!authorizationServer) {
      response.status(503).json({
        error: "mcp_oauth_not_configured",
        error_description: "Social Fanout remote MCP OAuth is not configured.",
      });
      return;
    }
    response.setHeader("Cache-Control", "public, max-age=300");
    response.json({
      resource,
      authorization_servers: [authorizationServer],
      scopes_supported: ["openid", "email", "profile"],
      bearer_methods_supported: ["header"],
      resource_name: "Social Fanout",
      resource_documentation: `${publicOrigin}/quickstart`,
    });
  };

  // The path-qualified RFC 9728 URL is canonical for /mcp. The origin-level
  // fallback remains for older clients that still probe the resource origin.
  router.get(
    "/.well-known/oauth-protected-resource/mcp",
    sendResourceMetadata,
  );
  router.get("/.well-known/oauth-protected-resource", sendResourceMetadata);

  const sendPreflight = (request: Request, response: Response) => {
    if (!validateOrigin(request, response)) return;
    setCorsHeaders(request, response);
    response.setHeader(
      "Access-Control-Allow-Headers",
      [
        "authorization",
        "content-type",
        "mcp-protocol-version",
        "mcp-session-id",
        "mcp-method",
        "last-event-id",
      ].join(", "),
    );
    response.setHeader(
      "Access-Control-Allow-Methods",
      "GET, POST, DELETE, OPTIONS",
    );
    response.setHeader("Access-Control-Max-Age", "600");
    response.status(204).end();
  };
  router.options("/.well-known/oauth-protected-resource/mcp", sendPreflight);
  router.options("/.well-known/oauth-protected-resource", sendPreflight);
  router.options("/mcp", sendPreflight);

  router.all("/mcp", async (request, response, next) => {
    try {
      if (!validateOrigin(request, response)) return;
      setCorsHeaders(request, response);
      const token = bearerToken(request);
      if (!token || !options.tokenVerifier) {
        sendBearerChallenge(response, resourceMetadata);
        return;
      }

      let principal: VerifiedMcpPrincipal;
      try {
        principal = await options.tokenVerifier.verifyAccessToken(token);
      } catch {
        sendBearerChallenge(response, resourceMetadata);
        return;
      }

      const authInfo: AuthInfo = {
        token,
        clientId: principal.clientId,
        scopes: principal.scopes,
        expiresAt: principal.expiresAt,
        resource: new URL(resource),
        resourceMetadataUrl: resourceMetadata,
        extra: { ...principal, firstCommentToolDiscovery: (Array.isArray(request.body)?request.body:[request.body]).some(value=>isRecord(value)&&['tools/list','server/discover'].includes(String(value.method)))||['tools/list','server/discover'].includes(request.get('Mcp-Method')??'') },
      };
      (request as Request & IncomingMessage & { auth?: AuthInfo }).auth =
        authInfo;
      await nodeHandler(request, response, request.body);
    } catch (error) {
      next(error);
    }
  });

  return router;
}

async function callRemoteFanoutTool(
  toolName: string,
  args: JsonObject,
  client: SocialFanoutClient,
  principal: VerifiedMcpPrincipal,
  preflightReceipts: McpPreflightReceiptManager,
  publishClaimStore: McpPublishClaimStore,
): Promise<CallToolResult> {
  if (toolName !== "fanout_publish_post") {
    return callFanoutMcpTool(toolName, args, client);
  }

  // Local command keys cannot replace or perturb hosted signed confirmations
  // and their durable claims. Reject rather than silently ignore the key.
  if (Object.hasOwn(args, "requestKey")) {
    return remoteToolError(
      "requestKey is only supported by local stdio publishing. Hosted publishing requires its unchanged dry-run confirmationToken; no publish request was sent.",
    );
  }

  const confirmationToken = args.confirmationToken;
  const rawPublishArgs = { ...args };
  delete rawPublishArgs.confirmationToken;
  let canonicalArgs: JsonObject;
  try {
    const resolvedProvider =
      rawPublishArgs.platform === "instagram"
        ? await resolveOwnedConnectionProvider(rawPublishArgs, client)
        : undefined;
    canonicalArgs = canonicalMcpPublishArguments(rawPublishArgs, {
      ...(resolvedProvider ? { resolvedProvider } : {}),
    }) as JsonObject;
  } catch (error) {
    return remoteToolError(
      `${error instanceof Error ? error.message : "Invalid publish arguments."} No publish request was sent.`,
    );
  }

  if (args.dryRun === true) {
    if (confirmationToken !== undefined) {
      return remoteToolError(
        "Do not send confirmationToken during a dry run. Use the new token returned by this exact preflight.",
      );
    }
    const result = await callFanoutMcpTool(toolName, canonicalArgs, client);
    if (!successfulToolResult(result)) return result;
    return attachPreflightReceipt(
      result,
      preflightReceipts.issue(principal, canonicalArgs),
    );
  }

  if (
    typeof confirmationToken !== "string" ||
    !preflightReceipts.verify(confirmationToken, principal, canonicalArgs)
  ) {
    return remoteToolError(
      "Live publishing requires a valid, unexpired confirmationToken from a successful dry run of the exact same content, destination, media, and schedule. No publish request was sent.",
    );
  }

  const liveClient: SocialFanoutClient = {
    ...client,
    publishPost: (input) =>
      client.publishPost({
        ...input,
        idempotencyKey: preflightReceipts.idempotencyKey(
          principal,
          canonicalArgs,
        ),
      }),
  };
  const binding = {
    // This is intentionally stable across fresh preflight nonces. Repeating an
    // identical dry run after an ambiguous response must not create a new lane
    // that can dispatch the same irreversible publish again.
    receiptKey: preflightReceipts.idempotencyKey(principal, canonicalArgs),
    userId: principal.userId,
    oauthClientId: principal.clientId,
    apiKeyId: principal.apiKeyId,
  };

  let claim;
  try {
    claim = await publishClaimStore.claim(binding);
  } catch {
    return remoteToolError(
      "Publishing is temporarily unavailable because Social Fanout could not reserve a durable confirmation receipt. No publish request was sent.",
    );
  }
  if (claim.status === "completed") return claim.result;
  if (claim.status === "in_progress") {
    return remoteToolError(
      "This confirmation was already used and its outcome is still in progress or unknown. No additional publish request was sent. Inspect recent posts or the job status before taking any further action; do not create a new confirmation for the same post until the first outcome is reconciled.",
    );
  }

  const detailed = await callFanoutMcpToolDetailed(
    toolName,
    canonicalArgs,
    liveClient,
  );
  if (detailed.error && ambiguousPublishOutcome(detailed.error)) {
    // The provider may have accepted the write before a response was lost. The
    // durable claim deliberately remains in_progress forever: automatic reuse
    // or reclamation could publish the same content twice.
    return remoteToolError(
      "The publish outcome is unknown after a network or server failure. Social Fanout will not send another request for this confirmation. Inspect recent posts or the job status before taking any further action; do not create a new confirmation for the same post until the first outcome is reconciled.",
    );
  }

  const safeResult = sanitizeRemoteCommerceLinks(detailed.result);
  try {
    return (await publishClaimStore.complete({ ...binding, result: safeResult }))
      .result;
  } catch {
    // A provider response exists, so returning it is safer than replacing it
    // with an error that might encourage a fresh publish. The in-progress claim
    // still prevents this confirmation from dispatching again.
    return attachReplayReceiptWarning(safeResult);
  }
}

async function resolveOwnedConnectionProvider(
  publishArguments: JsonObject,
  client: SocialFanoutClient,
): Promise<string | undefined> {
  const selectedId =
    typeof publishArguments.connectionId === "string" &&
    publishArguments.connectionId.trim()
      ? publishArguments.connectionId
      : typeof publishArguments.accountId === "string"
        ? publishArguments.accountId
        : undefined;
  if (!selectedId) return undefined;
  const response = await client.listConnections();
  if (!isRecord(response) || !Array.isArray(response.connections)) {
    throw new Error(
      "Social Fanout could not verify the selected Instagram connection provider.",
    );
  }
  const connection = response.connections.find(
    (candidate) => isRecord(candidate) && candidate.id === selectedId,
  );
  if (!isRecord(connection)) return undefined;
  return typeof connection.provider === "string" && connection.provider.trim()
    ? connection.provider
    : undefined;
}

function ambiguousPublishOutcome(error: unknown): boolean {
  return (
    !(error instanceof SocialFanoutApiError) ||
    error.status === 408 ||
    error.status >= 500
  );
}

function attachReplayReceiptWarning(result: CallToolResult): CallToolResult {
  const clone = structuredClone(result);
  clone.content.push({
    type: "text",
    text:
      "Social Fanout received a provider response, but could not persist the durable replay receipt. This confirmation remains blocked from reuse. Inspect recent posts or the job status before taking any further action.",
  });
  return clone;
}

function successfulToolResult(result: CallToolResult): boolean {
  if (result.isError === true) return false;
  const text = result.content.find((item) => item.type === "text");
  if (!text || text.type !== "text") return false;
  try {
    const payload = JSON.parse(text.text) as unknown;
    return isRecord(payload) && payload.ok === true;
  } catch {
    return false;
  }
}

function attachPreflightReceipt(
  result: CallToolResult,
  receipt: { confirmationToken: string; expiresAt: string },
): CallToolResult {
  const clone = structuredClone(result);
  for (const item of clone.content) {
    if (item.type !== "text") continue;
    try {
      const payload = JSON.parse(item.text) as unknown;
      if (!isRecord(payload)) continue;
      item.text = JSON.stringify(
        {
          ...payload,
          confirmationToken: receipt.confirmationToken,
          confirmationExpiresAt: receipt.expiresAt,
        },
        null,
        2,
      );
      break;
    } catch {
      // A non-JSON success is not currently expected from /v1/publish. Leave
      // it untouched rather than inventing an authorization receipt.
    }
  }
  return clone;
}

function remoteToolError(message: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text: message }] };
}

function remoteInputSchema(toolName: string, inputSchema: JsonObject): JsonObject {
  if (toolName !== "fanout_publish_post") return inputSchema;
  const schema = structuredClone(inputSchema);
  if (!isRecord(schema.properties)) return schema;
  delete schema.properties.requestKey;
  if (isRecord(schema.properties.connectionId)) {
    schema.properties.connectionId.description =
      "Optional stored connection id. When supplied, it must equal accountId; use the selected connection id as accountId.";
  }
  if (isRecord(schema.properties.dryRun)) {
    schema.properties.dryRun.description =
      "true checks routing and entitlements without calling a social provider or using publish quota, and returns a confirmationToken. Omitted or false publishes live, for content, a destination and a schedule the user has approved.";
  }
  schema.properties.confirmationToken = {
    type: "string",
    description:
      "Short-lived token returned by a successful dryRun=true call for these exact arguments. Required for the unchanged live request; omit during dry runs.",
  };
  return schema;
}

function principalFromAuthInfo(authInfo: AuthInfo | undefined): VerifiedMcpPrincipal {
  const extra = authInfo?.extra;
  if (
    !authInfo ||
    !isRecord(extra) ||
    typeof extra.userId !== "string" ||
    typeof extra.clientId !== "string" ||
    typeof extra.apiKeyId !== "string" ||
    typeof extra.apiKeyFingerprint !== "string" ||
    !isDirectorySource(extra.source) ||
    !isClientSource(extra.productSurface) ||
    typeof extra.expiresAt !== "number" ||
    !Array.isArray(extra.scopes) ||
    extra.scopes.some((scope) => typeof scope !== "string")
  ) {
    throw new Error("Remote MCP request has no verified grant context.");
  }
  return extra as VerifiedMcpPrincipal;
}

function sendBearerChallenge(response: Response, resourceMetadata: string): void {
  response.setHeader(
    "WWW-Authenticate",
    `Bearer resource_metadata="${resourceMetadata}", error="invalid_token"`,
  );
  response.setHeader("Cache-Control", "no-store");
  response.status(401).json({
    jsonrpc: "2.0",
    id: null,
    error: {
      code: -32001,
      message: "A valid, resource-bound Social Fanout OAuth grant is required.",
    },
  });
}

function bearerToken(request: Request): string | undefined {
  const value = request.header("authorization") ?? "";
  const match = /^Bearer[\t ]+(.+)$/i.exec(value);
  if (!match) return undefined;
  const token = match[1].trim();
  return token || undefined;
}

function setCorsHeaders(request: Request, response: Response): void {
  const origin = request.header("origin");
  if (!origin) return;
  response.setHeader("Access-Control-Allow-Origin", origin);
  response.setHeader("Vary", "Origin");
  response.setHeader(
    "Access-Control-Expose-Headers",
    "mcp-session-id, www-authenticate",
  );
}

function recordMcpToolEvent(
  analytics: Analytics | undefined,
  principal: VerifiedMcpPrincipal,
  tool: string,
  args: unknown,
  result: CallToolResult,
): void {
  const objectArgs = isRecord(args) ? args : {};
  analytics?.record({
    eventType: "mcp_tool_called",
    apiKeyId: principal.apiKeyId,
    apiKeyFingerprint: principal.apiKeyFingerprint,
    properties: {
      source: principal.source,
      productSurface: principal.productSurface,
      transport: "streamable_http",
      clientIdFingerprint: sha256(principal.clientId),
      tool,
      ok: result.isError !== true,
      ...(tool === "fanout_publish_post" && typeof objectArgs.dryRun === "boolean"
        ? { dryRun: objectArgs.dryRun }
        : {}),
    },
  });
}

function sanitizeRemoteCommerceLinks(result: CallToolResult): CallToolResult {
  const clone = structuredClone(result);
  for (const item of clone.content) {
    if (item.type !== "text") continue;
    item.text = item.text.replace(
      /(?:Upgrade|Plan details):\s+https:\/\/socialfanout\.com\/\S+/g,
      "Plan changes are unavailable inside this plugin.",
    );
  }
  return clone;
}

function normalizeOrigin(value: string): string {
  return new URL(value).origin;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function isDirectorySource(value: unknown): value is McpDirectorySource {
  return value === "claude" || value === "openai" || value === "other";
}

function isClientSource(value: unknown): value is McpClientSource {
  return (
    value === "claude" ||
    value === "chatgpt" ||
    value === "codex" ||
    value === "unknown"
  );
}

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
