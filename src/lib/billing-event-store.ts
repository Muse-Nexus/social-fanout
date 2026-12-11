export type BillingWebhookEventStatus = "processing" | "processed" | "failed";

export type BillingWebhookEventRecord = {
  eventId: string;
  type: string;
  status: BillingWebhookEventStatus;
  affectedApiKeys: number;
  errorMessage: string | null;
  receivedAt: string;
  processedAt: string | null;
  updatedAt: string;
};

export type BillingWebhookProcessingStart =
  | { action: "process"; record: BillingWebhookEventRecord }
  | {
      action: "skip";
      reason: "processed" | "processing";
      record: BillingWebhookEventRecord;
    };

export type BillingWebhookEventInput = {
  eventId: string;
  type: string;
  receivedAt?: string;
};

export type BillingEventStore = {
  startProcessing(
    input: BillingWebhookEventInput,
  ): Promise<BillingWebhookProcessingStart>;
  markProcessed(
    eventId: string,
    affectedApiKeys: number,
  ): Promise<BillingWebhookEventRecord>;
  markFailed(
    eventId: string,
    error: unknown,
  ): Promise<BillingWebhookEventRecord>;
  list(limit?: number): Promise<BillingWebhookEventRecord[]>;
};

export function createMemoryBillingEventStore(): BillingEventStore {
  const records = new Map<string, BillingWebhookEventRecord>();

  return {
    async startProcessing(input) {
      const existing = records.get(input.eventId);
      if (existing?.status === "processed") {
        return {
          action: "skip",
          reason: "processed",
          record: cloneRecord(existing),
        };
      }
      if (existing?.status === "processing") {
        return {
          action: "skip",
          reason: "processing",
          record: cloneRecord(existing),
        };
      }

      const now = new Date().toISOString();
      const record: BillingWebhookEventRecord = {
        eventId: input.eventId,
        type: input.type,
        status: "processing",
        affectedApiKeys: existing?.affectedApiKeys ?? 0,
        errorMessage: null,
        receivedAt: existing?.receivedAt ?? input.receivedAt ?? now,
        processedAt: null,
        updatedAt: now,
      };
      records.set(input.eventId, record);
      return { action: "process", record: cloneRecord(record) };
    },

    async markProcessed(eventId, affectedApiKeys) {
      const now = new Date().toISOString();
      const existing = records.get(eventId);
      const record: BillingWebhookEventRecord = {
        eventId,
        type: existing?.type ?? "unknown",
        status: "processed",
        affectedApiKeys,
        errorMessage: null,
        receivedAt: existing?.receivedAt ?? now,
        processedAt: now,
        updatedAt: now,
      };
      records.set(eventId, record);
      return cloneRecord(record);
    },

    async markFailed(eventId, error) {
      const now = new Date().toISOString();
      const existing = records.get(eventId);
      const record: BillingWebhookEventRecord = {
        eventId,
        type: existing?.type ?? "unknown",
        status: "failed",
        affectedApiKeys: existing?.affectedApiKeys ?? 0,
        errorMessage: errorMessage(error),
        receivedAt: existing?.receivedAt ?? now,
        processedAt: null,
        updatedAt: now,
      };
      records.set(eventId, record);
      return cloneRecord(record);
    },

    async list(limit = 50) {
      return Array.from(records.values())
        .sort((left, right) => right.receivedAt.localeCompare(left.receivedAt))
        .slice(0, safeLimit(limit))
        .map(cloneRecord);
    },
  };
}

export function safeBillingEventLimit(limit: number): number {
  return safeLimit(limit);
}

export function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.slice(0, 2000);
}

function cloneRecord(
  record: BillingWebhookEventRecord,
): BillingWebhookEventRecord {
  return { ...record };
}

function safeLimit(limit: number): number {
  return Math.min(Math.max(Math.trunc(limit) || 50, 1), 200);
}
