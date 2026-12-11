export type OpenAiAdsConversionStatus =
  | "processing"
  | "validated"
  | "delivered"
  | "failed";

export type OpenAiAdsConversionRecord = {
  eventId: string;
  conversionId: string;
  conversionType: string;
  status: OpenAiAdsConversionStatus;
  attemptCount: number;
  validationOnly: boolean;
  planId: string | null;
  amount: number | null;
  currency: string | null;
  hasOppref: boolean;
  lastHttpStatus: number | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  deliveredAt: string | null;
};

export type OpenAiAdsConversionAttempt = {
  eventId: string;
  conversionId: string;
  conversionType: string;
  validationOnly: boolean;
  planId?: string;
  amount?: number;
  currency?: string;
  hasOppref: boolean;
};

export type OpenAiAdsConversionAttemptStart =
  | { action: "deliver"; record: OpenAiAdsConversionRecord }
  | { action: "skip"; record: OpenAiAdsConversionRecord };

export type OpenAiAdsConversionStore = {
  startAttempt(
    input: OpenAiAdsConversionAttempt,
  ): Promise<OpenAiAdsConversionAttemptStart>;
  markDelivered(
    eventId: string,
    httpStatus: number,
    validationOnly: boolean,
  ): Promise<OpenAiAdsConversionRecord>;
  markFailed(
    eventId: string,
    httpStatus: number | null,
    error: unknown,
  ): Promise<OpenAiAdsConversionRecord>;
  list(limit?: number): Promise<OpenAiAdsConversionRecord[]>;
};

export function createMemoryOpenAiAdsConversionStore(): OpenAiAdsConversionStore {
  const records = new Map<string, OpenAiAdsConversionRecord>();

  return {
    async startAttempt(input) {
      const existing = records.get(input.eventId);
      if (
        existing?.status === "delivered" ||
        existing?.status === "validated" ||
        existing?.status === "processing"
      ) {
        return { action: "skip", record: clone(existing) };
      }

      const now = new Date().toISOString();
      const record: OpenAiAdsConversionRecord = {
        eventId: input.eventId,
        conversionId: input.conversionId,
        conversionType: input.conversionType,
        status: "processing",
        attemptCount: (existing?.attemptCount ?? 0) + 1,
        validationOnly: input.validationOnly,
        planId: input.planId ?? null,
        amount: input.amount ?? null,
        currency: input.currency ?? null,
        hasOppref: input.hasOppref,
        lastHttpStatus: null,
        errorMessage: null,
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        deliveredAt: null,
      };
      records.set(input.eventId, record);
      return { action: "deliver", record: clone(record) };
    },

    async markDelivered(eventId, httpStatus, validationOnly) {
      const existing = requiredRecord(records, eventId);
      const now = new Date().toISOString();
      const record: OpenAiAdsConversionRecord = {
        ...existing,
        status: validationOnly ? "validated" : "delivered",
        validationOnly,
        lastHttpStatus: httpStatus,
        errorMessage: null,
        updatedAt: now,
        deliveredAt: now,
      };
      records.set(eventId, record);
      return clone(record);
    },

    async markFailed(eventId, httpStatus, error) {
      const existing = requiredRecord(records, eventId);
      const record: OpenAiAdsConversionRecord = {
        ...existing,
        status: "failed",
        lastHttpStatus: httpStatus,
        errorMessage: safeErrorMessage(error),
        updatedAt: new Date().toISOString(),
        deliveredAt: null,
      };
      records.set(eventId, record);
      return clone(record);
    },

    async list(limit = 50) {
      return Array.from(records.values())
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
        .slice(0, safeLimit(limit))
        .map(clone);
    },
  };
}

export function safeOpenAiAdsConversionLimit(limit: number): number {
  return safeLimit(limit);
}

export function openAiAdsConversionErrorMessage(error: unknown): string {
  return safeErrorMessage(error);
}

function requiredRecord(
  records: Map<string, OpenAiAdsConversionRecord>,
  eventId: string,
): OpenAiAdsConversionRecord {
  const record = records.get(eventId);
  if (!record) {
    throw new Error(`OpenAI Ads conversion event ${eventId} was not started.`);
  }
  return record;
}

function clone(record: OpenAiAdsConversionRecord): OpenAiAdsConversionRecord {
  return { ...record };
}

function safeLimit(limit: number): number {
  return Math.min(Math.max(Math.trunc(limit) || 50, 1), 200);
}

function safeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.slice(0, 2000);
}
