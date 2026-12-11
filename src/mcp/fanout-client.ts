// Inlined here (rather than imported from ../adapters/types) so the MCP
// client + server are fully self-contained — that lets the standalone
// `socialfanout-mcp` npm package compile straight from this directory with
// zero cross-package imports and zero runtime dependencies.
export type SocialPlatform =
  | "facebook"
  | "instagram"
  | "threads"
  | "twitter"
  | "linkedin"
  | "tiktok"
  | "youtube"
  | "pinterest"
  | "reddit"
  | "discord"
  | "bluesky"
  | "email"
  | "sms";

type ApiKeyClientAuth = {
  apiKey: string;
  bearerToken?: never;
  apiKeyId?: never;
};

type UserSessionClientAuth = {
  apiKey?: never;
  bearerToken: string;
  apiKeyId: string;
};

export type SocialFanoutClientOptions = {
  baseUrl: string;
  fetchImpl?: typeof fetch;
} & (ApiKeyClientAuth | UserSessionClientAuth);

export type SocialFanoutClient = {
  health(): Promise<unknown>;
  listProviders(): Promise<unknown>;
  listConnections(): Promise<unknown>;
  publishingCapabilities(): Promise<unknown>;
  listPosts(limit?: number): Promise<unknown>;
  getJob(jobId: string): Promise<unknown>;
  cancelJob(jobId: string): Promise<unknown>;
  startOAuth(input: StartOAuthInput): Promise<unknown>;
  publishPost(input: McpPublishRequest): Promise<unknown>;
  firstCommentCapability(): Promise<unknown>;
  publishWithFirstComment(input: McpFirstCommentRequest): Promise<unknown>;
  firstCommentStatus(input: {jobId?:string;requestKey?:string}): Promise<unknown>;
};

export type StartOAuthInput = {
  provider: string;
  returnTo?: string;
};

export type McpPublishRequest = {
  accountId: string;
  platform: SocialPlatform;
  text: string;
  mediaUrls?: string[];
  connectionId?: string;
  pageId?: string;
  privacyLevel?: string;
  /** Pinterest Pin title or email subject; other platforms ignore it. */
  subject?: string;
  /** Pinterest destination URL; the REST API validates it. */
  link?: string;
  publishMode?: "direct" | "draft";
  allowComment?: boolean;
  allowDuet?: boolean;
  allowStitch?: boolean;
  brandContentToggle?: boolean;
  brandOrganicToggle?: boolean;
  isAiGenerated?: boolean;
  scheduledAt?: string | null;
  dryRun?: boolean;
  /**
   * Header-only retry metadata: a validated local MCP requestKey or the hosted
   * connector's generated key. Never part of the REST publish body.
   */
  idempotencyKey?: string;
};

export type McpFirstCommentRequest={accountId:string;connectionId:string;platform:'facebook';pageId:string;text:string;mediaUrls?:string[];mediaAssetIds?:string[];scheduledAt?:string|null;firstComment:{text:string;commentsConnectionId:string};requestKey:string};
const firstCommentUuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu;
export function validFirstCommentRequestKey(value:unknown):value is string{return typeof value==='string'&&value.length<=200&&/^[\x21-\x7e]+$/u.test(value)&&!value.startsWith('strict-v1:');}
/** Self-contained to preserve the standalone zero-dependency package boundary. */
export function validateMcpFirstCommentRequest(value:unknown):McpFirstCommentRequest{
 if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Invalid first-comment command.');const r=value as McpFirstCommentRequest;
 if(Object.keys(r).some(k=>!['accountId','connectionId','platform','pageId','text','mediaUrls','mediaAssetIds','scheduledAt','firstComment','requestKey'].includes(k))||!validFirstCommentRequestKey(r.requestKey)||r.platform!=='facebook'||!firstCommentUuid.test(r.connectionId)||r.accountId!==r.connectionId||typeof r.pageId!=='string'||!/^\d{1,40}$/u.test(r.pageId)||typeof r.text!=='string'||r.text.length>63206||r.text.includes('\0'))throw Error('Use one explicit Facebook Page and a stable requestKey for this exact command.');
 const c=r.firstComment;if(!c||typeof c!=='object'||Array.isArray(c)||Object.keys(c).sort().join(',')!=='commentsConnectionId,text'||!firstCommentUuid.test(c.commentsConnectionId)||typeof c.text!=='string'||!c.text.trim()||c.text.length>2000||/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(c.text))throw Error('An exact nonempty firstComment and owned Comments connection are required.');
 if(r.mediaUrls!==undefined){if(!Array.isArray(r.mediaUrls)||r.mediaUrls.length>1)throw Error('Only text or one ordinary HTTPS image is supported.');for(const image of r.mediaUrls){let u:URL;try{u=new URL(image);}catch{throw Error('Invalid image URL.');}if(typeof image!=='string'||image.length>4096||u.protocol!=='https:'||u.username||u.password||!/^.+\.(?:jpe?g|png|webp|gif)$/iu.test(u.pathname)||u.hostname==='localhost'||u.hostname.endsWith('.localhost'))throw Error('Only text or one ordinary HTTPS image is supported.');}}
 if(r.mediaAssetIds!==undefined&&(!Array.isArray(r.mediaAssetIds)||r.mediaAssetIds.length!==1||typeof r.mediaAssetIds[0]!=='string'||!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(r.mediaAssetIds[0])||(r.mediaUrls?.length??0)>0||(r.scheduledAt!==undefined&&r.scheduledAt!==null)))throw Error('Use one eligible uploaded image, no image URL, and publish now for this first-comment command.');
 if(!r.text.trim()&&!r.mediaUrls?.length&&!r.mediaAssetIds?.length)throw Error('Parent post cannot be empty.');if(r.scheduledAt!==undefined&&r.scheduledAt!==null&&(typeof r.scheduledAt!=='string'||!Number.isFinite(Date.parse(r.scheduledAt))))throw Error('Invalid scheduledAt.');if(JSON.stringify(r).length>100000)throw Error('Command is too large.');return structuredClone(r);
}
export function firstCommentCapabilityAvailable(value:unknown):boolean{return !!value&&typeof value==='object'&&(value as Record<string,unknown>).available===true&&Array.isArray((value as Record<string,unknown>).targets)&&((value as {targets:unknown[]}).targets.length>0);}

function projectFirstCommentCapability(value:unknown):{available:boolean;targets?:Array<{publishingConnectionId:string;pageId:string;commentsConnectionId:string;label:string;ownedImage?:true}>;media?:string[]}{
 if(!value||typeof value!=='object'||(value as {available?:unknown}).available!==true)return {available:false};const v=value as {targets?:unknown;media?:unknown};if(!Array.isArray(v.targets)||!Array.isArray(v.media))return {available:false};const targets=v.targets.filter((x):x is {publishingConnectionId:string;pageId:string;commentsConnectionId:string;label:string;ownedImage?:true}=>!!x&&typeof x==='object'&&firstCommentUuid.test(x.publishingConnectionId)&&firstCommentUuid.test(x.commentsConnectionId)&&typeof x.pageId==='string'&&/^\d{1,40}$/u.test(x.pageId)&&typeof x.label==='string'&&x.label.length<=160&&!/[\x00-\x1f\x7f]/u.test(x.label)).map(x=>({publishingConnectionId:x.publishingConnectionId,pageId:x.pageId,commentsConnectionId:x.commentsConnectionId,label:x.label,...(x.ownedImage===true?{ownedImage:true as const}:{})}));return targets.length?{available:true,targets,media:v.media.filter(x=>x==='text'||x==='single_image'||x==='owned_image')}:{available:false};
}
function projectFirstCommentResult(value:unknown):unknown{
 if(!value||typeof value!=='object')throw Error('Invalid first-comment status receipt.');const v=value as Record<string,unknown>,out:Record<string,unknown>={};for(const key of ['ok','jobId','status','parentOutcome','accounting'])if(['string','boolean'].includes(typeof v[key]))out[key]=v[key];
 if(v.firstComment&&typeof v.firstComment==='object'){const status=(v.firstComment as {status?:unknown}).status;if(typeof status==='string')out.firstComment={status};}
 if(v.error&&typeof v.error==='object'){const e=v.error as Record<string,unknown>;out.error=Object.fromEntries(['code','message'].filter(k=>typeof e[k]==='string').map(k=>[k,e[k]]));}return out;
}

function firstCommentStatusError(error:unknown):never{
 if(error instanceof SocialFanoutApiError&&error.status===404)throw Error('First-comment status is unavailable or the original command was not found. Keep the original requestKey; this read did not send a post.');throw error;
}

export class SocialFanoutApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly payload: unknown,
  ) {
    super(message);
    this.name = "SocialFanoutApiError";
  }
}

export function createSocialFanoutClient(
  options: SocialFanoutClientOptions,
): SocialFanoutClient {
  const baseUrl = normalizeBaseUrl(options.baseUrl);
  const fetchImpl = options.fetchImpl ?? fetch;
  const usesApiKey =
    "apiKey" in options && typeof options.apiKey === "string";
  const authHeaders: Record<string, string> = usesApiKey
    ? { "x-api-key": options.apiKey }
    : {
        authorization: `Bearer ${options.bearerToken}`,
        "x-api-key": `id:${options.apiKeyId}`,
      };
  const oauthHeaders: Record<string, string> = usesApiKey
    ? { authorization: `Bearer ${options.apiKey}` }
    : authHeaders;

  async function request(
    path: string,
    init: RequestInit = {},
  ): Promise<unknown> {
    const response = await fetchImpl(`${baseUrl}${path}`, {
      ...init,
      headers: {
        ...authHeaders,
        ...(init.body ? { "content-type": "application/json" } : {}),
        ...(init.headers ?? {}),
      },
    });
    const payload = await parseJsonResponse(response);
    if (!response.ok) {
      throw new SocialFanoutApiError(
        errorMessage(payload, response.status),
        response.status,
        payload,
      );
    }
    return payload;
  }

  return {
    health() {
      return request("/health");
    },
    listProviders() {
      return request("/v1/providers");
    },
    listConnections() {
      return request("/v1/connections");
    },
    publishingCapabilities() {
      return request("/v1/publishing/capabilities", { cache: "no-store" });
    },
    listPosts(limit = 50) {
      const safeLimit = Math.min(
        Math.max(Number.isFinite(limit) ? Math.trunc(limit) : 50, 1),
        200,
      );
      return request(`/dashboard/api/posts?limit=${safeLimit}`);
    },
    getJob(jobId) {
      return request(`/v1/jobs/${encodeURIComponent(jobId)}`);
    },
    cancelJob(jobId) {
      return request(`/v1/jobs/${encodeURIComponent(jobId)}`, {
        method: "DELETE",
      });
    },
    startOAuth(input) {
      const params = new URLSearchParams();
      if (input.returnTo) params.set("returnTo", input.returnTo);
      const suffix = params.size > 0 ? `?${params.toString()}` : "";
      return request(
        `/v1/connections/${encodeURIComponent(input.provider)}/start${suffix}`,
        { headers: oauthHeaders },
      );
    },
    firstCommentCapability(){return request('/v1/publish/first-comment-capability',{cache:'no-store',redirect:'error'}).then(projectFirstCommentCapability);},
    async publishWithFirstComment(input){
      const command=validateMcpFirstCommentRequest(input);
      const capability=projectFirstCommentCapability(await request('/v1/publish/first-comment-capability',{cache:'no-store',redirect:'error'})) as {available?:unknown;targets?:Array<{publishingConnectionId?:unknown;pageId?:unknown;commentsConnectionId?:unknown;ownedImage?:unknown}>;media?:unknown[]};
      if(!firstCommentCapabilityAvailable(capability)||!capability.targets?.some(t=>t.publishingConnectionId===command.connectionId&&t.pageId===command.pageId&&t.commentsConnectionId===command.firstComment.commentsConnectionId&&(!command.mediaAssetIds?.length||t.ownedImage===true))||!capability.media?.includes(command.mediaAssetIds?.length?'owned_image':command.mediaUrls?.length?'single_image':'text'))throw Error('Automatic first comments are unavailable for this exact target. No publish request was sent.');
      const {requestKey,...body}=command;
      try{return await request('/v1/publish',{method:'POST',redirect:'error',body:JSON.stringify({...body,mediaUrls:body.mediaUrls??[],scheduledAt:body.scheduledAt??null}),headers:{'Idempotency-Key':requestKey}}).then(projectFirstCommentResult);}catch(error){if(error instanceof SocialFanoutApiError&&error.status===409&&!!error.payload&&typeof error.payload==='object'&&(error.payload as {error?:{code?:unknown}}).error?.code==='first_comment_request_conflict')throw Error('This requestKey conflicts with an existing command. The changed command was rejected. Read fanout_first_comment_status with the original requestKey; do not replace it to retry an uncertain post.');throw Error('The first-comment command could not be confirmed. Keep the same requestKey and use fanout_first_comment_status; never silently replace the key or repost.');}
    },
    firstCommentStatus(input){
      if(!input||typeof input!=='object'||Object.keys(input).some(k=>!['jobId','requestKey'].includes(k))||Object.hasOwn(input,'jobId')===Object.hasOwn(input,'requestKey'))throw Error('Provide exactly one jobId or original requestKey.');
      if(input.requestKey!==undefined){if(!validFirstCommentRequestKey(input.requestKey))throw Error('Invalid original requestKey.');return request('/v1/publish/first-comment-request-status',{cache:'no-store',redirect:'error',headers:{'Idempotency-Key':input.requestKey}}).then(projectFirstCommentResult).catch(firstCommentStatusError);}
      if(typeof input.jobId!=='string'||!/^[A-Za-z0-9_-]{1,160}$/u.test(input.jobId))throw Error('Invalid jobId.');return request('/v1/publish/first-comment-status/'+encodeURIComponent(input.jobId),{cache:'no-store',redirect:'error'}).then(projectFirstCommentResult).catch(firstCommentStatusError);
    },
    publishPost(input) {
      if(Object.hasOwn(input,'firstComment')||Object.hasOwn(input,'requestKey'))throw Error('Use fanout_publish_with_first_comment for an explicit automatic comment; ordinary publishing never drops that option.');
      const { idempotencyKey, ...publishInput } = input;
      const body = {
        ...publishInput,
        mediaUrls: publishInput.mediaUrls ?? [],
        scheduledAt: publishInput.scheduledAt ?? null,
      };
      return request("/v1/publish", {
        method: "POST",
        body: JSON.stringify(body),
        ...(idempotencyKey
          ? { headers: { "Idempotency-Key": idempotencyKey } }
          : {}),
      });
    },
  };
}

function normalizeBaseUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "http://localhost:3000";
  return trimmed.replace(/\/+$/, "");
}

async function parseJsonResponse(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return { ok: false, error: { message: text } };
  }
}

function errorMessage(payload: unknown, status: number): string {
  if (isRecord(payload)) {
    const error = payload.error;
    if (isRecord(error) && typeof error.message === "string") {
      return error.message;
    }
  }
  return `Social Fanout request failed with status ${status}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
