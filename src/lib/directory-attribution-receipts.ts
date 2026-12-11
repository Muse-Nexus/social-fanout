export const DIRECTORY_ATTRIBUTION_RECEIPT_FIELDS = [
  "subject_class",
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
  "campaign_ref",
  "landing_path",
  "referrer_host",
  "provider_reference_receipt",
  "attribution_recorded_at",
  "key_receipt",
  "key_created_at",
  "paid_entitled_at",
  "first_connection_at",
  "first_connection_provider",
  "first_connection_receipt_fingerprint",
  "first_native_publish_at",
  "first_native_publish_provider",
  "first_native_publish_platform",
  "provider_receipt_fingerprint",
  "second_native_publish_at",
  "second_native_publish_provider",
  "second_native_publish_platform",
  "second_provider_receipt_fingerprint",
] as const;

type ReceiptField = (typeof DIRECTORY_ATTRIBUTION_RECEIPT_FIELDS)[number];

export type DirectoryAttributionReceipt = Record<ReceiptField, string | null>;

export type DirectoryAttributionReceiptSelector =
  | { apiKeyId: string; apiKeyFingerprint?: never }
  | { apiKeyId?: never; apiKeyFingerprint: string };

export type CollectDirectoryAttributionReceiptsOptions =
  DirectoryAttributionReceiptSelector & {
    supabaseUrl: string;
    serviceRoleKey: string;
    fetchImpl?: typeof fetch;
  };

export type CollectCampaignAttributionReceiptsOptions = {
  campaignRef: string;
  supabaseUrl: string;
  serviceRoleKey: string;
  fetchImpl?: typeof fetch;
};

export class DirectoryAttributionReceiptError extends Error {
  override readonly name = "DirectoryAttributionReceiptError";
}

export class CampaignAttributionReceiptError extends Error {
  override readonly name = "CampaignAttributionReceiptError";
}

const SUBJECT_CLASSES = new Set(["UNKNOWN", "owner", "test", "external"]);
const CAMPAIGN_FIELDS = new Set<ReceiptField>([
  "utm_source",
  "utm_medium",
  "utm_campaign",
  "utm_content",
  "utm_term",
  "campaign_ref",
]);
const TIMESTAMP_FIELDS = new Set<ReceiptField>([
  "attribution_recorded_at",
  "key_created_at",
  "paid_entitled_at",
  "first_connection_at",
  "first_native_publish_at",
  "second_native_publish_at",
]);
const PROVIDER_FIELDS = new Set<ReceiptField>([
  "first_connection_provider",
  "first_native_publish_provider",
  "first_native_publish_platform",
  "second_native_publish_provider",
  "second_native_publish_platform",
]);
const SAFE_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._~/-]{0,127}$/;
const SAFE_PATH = /^\/[A-Za-z0-9._~/-]{0,255}$/;
const SAFE_HOST = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,252}[A-Za-z0-9])?$/;
const KEY_RECEIPT = /^sfk_[a-f0-9]{64}$/;
const CONNECTION_RECEIPT = /^sfc_[a-f0-9]{64}$/;
const PROVIDER_RECEIPT = /^sfp_[a-f0-9]{64}$/;
const PROVIDER_REFERENCE_RECEIPT = /^sfo_[a-f0-9]{64}$/;

export async function collectDirectoryAttributionReceipts(
  options: CollectDirectoryAttributionReceiptsOptions,
): Promise<DirectoryAttributionReceipt[]> {
  const supabaseUrl = requiredValue(options.supabaseUrl, "SUPABASE_URL");
  const serviceRoleKey = requiredValue(
    options.serviceRoleKey,
    "SUPABASE_SERVICE_ROLE_KEY",
  );
  const selector = rpcSelector(options);
  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(
      `${supabaseUrl.replace(/\/$/, "")}/rest/v1/rpc/get_directory_attribution_receipts`,
      {
        method: "POST",
        headers: {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${serviceRoleKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(selector),
      },
    );
  } catch {
    throw new DirectoryAttributionReceiptError(
      "Directory attribution receipt RPC request failed before a response.",
    );
  }

  if (!response.ok) {
    throw new DirectoryAttributionReceiptError(
      `Directory attribution receipt RPC failed with HTTP ${response.status}.`,
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new DirectoryAttributionReceiptError(
      "Directory attribution receipt RPC returned invalid JSON.",
    );
  }
  if (!Array.isArray(payload)) {
    throw new DirectoryAttributionReceiptError(
      "Directory attribution receipt RPC returned a non-array payload.",
    );
  }
  return payload.map(sanitizeDirectoryAttributionReceipt);
}

/**
 * Collect every pseudonymous activation chain bound to one exact campaign
 * cell. The RPC never returns API-key ids, emails, click references, authored
 * content, provider account ids, credentials, or raw provider post ids.
 */
export async function collectCampaignAttributionReceipts(
  options: CollectCampaignAttributionReceiptsOptions,
): Promise<DirectoryAttributionReceipt[]> {
  const supabaseUrl = requiredValue(options.supabaseUrl, "SUPABASE_URL");
  const serviceRoleKey = requiredValue(
    options.serviceRoleKey,
    "SUPABASE_SERVICE_ROLE_KEY",
  );
  const campaignRef = options.campaignRef.trim();
  if (!SAFE_TOKEN.test(campaignRef)) {
    throw new CampaignAttributionReceiptError(
      "Campaign ref must be one safe bounded token.",
    );
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  let response: Response;
  try {
    response = await fetchImpl(
      `${supabaseUrl.replace(/\/$/, "")}/rest/v1/rpc/get_campaign_attribution_receipts`,
      {
        method: "POST",
        headers: {
          apikey: serviceRoleKey,
          Authorization: `Bearer ${serviceRoleKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ p_campaign_ref: campaignRef }),
      },
    );
  } catch {
    throw new CampaignAttributionReceiptError(
      "Campaign attribution receipt RPC request failed before a response.",
    );
  }

  if (!response.ok) {
    throw new CampaignAttributionReceiptError(
      `Campaign attribution receipt RPC failed with HTTP ${response.status}.`,
    );
  }

  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new CampaignAttributionReceiptError(
      "Campaign attribution receipt RPC returned invalid JSON.",
    );
  }
  if (!Array.isArray(payload)) {
    throw new CampaignAttributionReceiptError(
      "Campaign attribution receipt RPC returned a non-array payload.",
    );
  }
  return payload.map(sanitizeDirectoryAttributionReceipt);
}

export function sanitizeDirectoryAttributionReceipt(
  value: unknown,
): DirectoryAttributionReceipt {
  if (!isRecord(value)) {
    throw new DirectoryAttributionReceiptError(
      "Directory attribution receipt row must be an object.",
    );
  }

  const receipt = Object.fromEntries(
    DIRECTORY_ATTRIBUTION_RECEIPT_FIELDS.map((field) => [
      field,
      privacySafeValue(field, nullableString(value[field], field)),
    ]),
  ) as DirectoryAttributionReceipt;

  if (
    !receipt.key_receipt ||
    !KEY_RECEIPT.test(receipt.key_receipt) ||
    !receipt.key_created_at
  ) {
    throw new DirectoryAttributionReceiptError(
      "Directory attribution receipt is missing its key receipt.",
    );
  }
  if (!receipt.subject_class || !SUBJECT_CLASSES.has(receipt.subject_class)) {
    throw new DirectoryAttributionReceiptError(
      "Directory attribution receipt has an invalid subject class.",
    );
  }
  requireCompleteOptionalChain(receipt, [
    "first_connection_at",
    "first_connection_provider",
    "first_connection_receipt_fingerprint",
  ], "connection");
  requireCompleteOptionalChain(receipt, [
    "first_native_publish_at",
    "first_native_publish_provider",
    "first_native_publish_platform",
    "provider_receipt_fingerprint",
  ], "native publish");
  requireCompleteOptionalChain(receipt, [
    "second_native_publish_at",
    "second_native_publish_provider",
    "second_native_publish_platform",
    "second_provider_receipt_fingerprint",
  ], "second native publish");
  if (
    receipt.provider_reference_receipt !== null &&
    !PROVIDER_REFERENCE_RECEIPT.test(receipt.provider_reference_receipt)
  ) {
    throw new DirectoryAttributionReceiptError(
      "Directory attribution receipt has an invalid provider reference receipt.",
    );
  }
  return receipt;
}

function rpcSelector(
  selector: DirectoryAttributionReceiptSelector,
): { p_api_key_id: string | null; p_api_key_fingerprint: string | null } {
  const apiKeyId = optionalTrimmed(selector.apiKeyId);
  const apiKeyFingerprint = optionalTrimmed(selector.apiKeyFingerprint);
  if (Boolean(apiKeyId) === Boolean(apiKeyFingerprint)) {
    throw new DirectoryAttributionReceiptError(
      "Provide exactly one API-key id or fingerprint selector.",
    );
  }
  return {
    p_api_key_id: apiKeyId ?? null,
    p_api_key_fingerprint: apiKeyFingerprint ?? null,
  };
}

function requiredValue(value: string, name: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new DirectoryAttributionReceiptError(`${name} is required.`);
  return trimmed;
}

function optionalTrimmed(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

function nullableString(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") {
    throw new DirectoryAttributionReceiptError(
      `Directory attribution receipt field ${field} must be text or null.`,
    );
  }
  return value;
}

function privacySafeValue(field: ReceiptField, value: string | null): string | null {
  if (value === null) return null;
  if (CAMPAIGN_FIELDS.has(field)) return SAFE_TOKEN.test(value) ? value : null;
  if (field === "landing_path") return SAFE_PATH.test(value) ? value : null;
  if (field === "referrer_host") return SAFE_HOST.test(value) ? value : null;
  if (TIMESTAMP_FIELDS.has(field)) {
    if (Number.isNaN(Date.parse(value))) {
      throw new DirectoryAttributionReceiptError(
        `Directory attribution receipt field ${field} is not a timestamp.`,
      );
    }
    return value;
  }
  if (PROVIDER_FIELDS.has(field)) return SAFE_TOKEN.test(value) ? value : null;
  if (field === "first_connection_receipt_fingerprint") {
    return CONNECTION_RECEIPT.test(value) ? value : null;
  }
  if (field === "provider_receipt_fingerprint") {
    return PROVIDER_RECEIPT.test(value) ? value : null;
  }
  if (field === "second_provider_receipt_fingerprint") {
    return PROVIDER_RECEIPT.test(value) ? value : null;
  }
  if (field === "provider_reference_receipt") {
    return PROVIDER_REFERENCE_RECEIPT.test(value) ? value : null;
  }
  return value;
}

function requireCompleteOptionalChain(
  receipt: DirectoryAttributionReceipt,
  fields: readonly ReceiptField[],
  label: string,
): void {
  const populated = fields.filter((field) => receipt[field] !== null).length;
  if (populated !== 0 && populated !== fields.length) {
    throw new DirectoryAttributionReceiptError(
      `Directory attribution receipt has an incomplete ${label} chain.`,
    );
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
