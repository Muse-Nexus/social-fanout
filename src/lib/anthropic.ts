// Tiny Anthropic Messages API client. Raw fetch — no SDK dep.
// Used by the AI inbox to draft replies to inbound mail. Supports a bounded
// tool-use loop so the model can call read-only helper tools while drafting.

export type AnthropicEnv = {
  apiKey?: string;
  model?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  /** Retries on transient (429 / 5xx / overloaded) failures. Default 2 → up to 3 attempts. */
  maxRetries?: number;
};

export type AnthropicMessage = {
  role: "user" | "assistant";
  content: string;
};

export type AnthropicToolDefinition = {
  name: string;
  description: string;
  /** JSON Schema for the tool input. */
  inputSchema: Record<string, unknown>;
  /**
   * Executes the tool and returns a plain-text result. SAFETY: on the inbound
   * path the sender is unauthenticated (spoofable From), so a tool here must
   * never read or return per-customer data.
   */
  run: (input: Record<string, unknown>) => string | Promise<string>;
};

export type AnthropicCompletionRequest = {
  system: string;
  messages: AnthropicMessage[];
  maxTokens?: number;
  tools?: AnthropicToolDefinition[];
  /** Max tool round-trips before forcing a stop. Default 4. */
  maxToolIterations?: number;
};

export type AnthropicUsage = {
  inputTokens: number;
  outputTokens: number;
};

export type AnthropicCompletionResult = {
  text: string;
  model: string;
  stopReason: string | null;
  usage: AnthropicUsage;
};

export type AnthropicClient = {
  isConfigured(): boolean;
  model(): string;
  complete(
    request: AnthropicCompletionRequest,
  ): Promise<AnthropicCompletionResult>;
};

const DEFAULT_MODEL = "claude-haiku-4-5-20251001";
const MESSAGES_URL = "https://api.anthropic.com/v1/messages";

type ContentBlock = {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
};

type ParsedResponse = {
  content: ContentBlock[];
  model: string;
  stopReason: string | null;
  usage: AnthropicUsage;
};

export function createAnthropicClient(env: AnthropicEnv): AnthropicClient {
  const apiKey = env.apiKey;
  const model = env.model || DEFAULT_MODEL;
  const fetchImpl = env.fetchImpl ?? fetch;
  const timeoutMs = env.timeoutMs ?? 60_000;
  const maxRetries = env.maxRetries ?? 2;

  return {
    isConfigured: () => Boolean(apiKey),
    model: () => model,
    async complete(request) {
      if (!apiKey) {
        throw new Error("Anthropic client not configured (missing apiKey)");
      }

      const toolDefs = request.tools ?? [];
      const toolMap = new Map(toolDefs.map((tool) => [tool.name, tool]));
      const toolsWire = toolDefs.length
        ? toolDefs.map((tool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: tool.inputSchema,
          }))
        : undefined;
      const maxToolIterations = request.maxToolIterations ?? 4;

      // The conversation we mutate across tool round-trips. Initial turns carry
      // plain-string content; tool round-trips append content-block arrays.
      const messages: Array<{ role: string; content: unknown }> =
        request.messages.map((m) => ({ role: m.role, content: m.content }));

      let inputTokens = 0;
      let outputTokens = 0;
      let finalText = "";
      // The model actually used. Starts as the configured model but falls back
      // to DEFAULT_MODEL if the configured one is rejected as not-found (e.g. a
      // stale/typo'd ANTHROPIC_MODEL in the deploy env — the cause of the
      // inbound-email "404 model: ..." failures), so a bad override degrades to
      // the known-good default instead of dropping every reply.
      let activeModel = model;
      let finalModel = model;
      let stopReason: string | null = null;

      const buildRequestBody = () =>
        JSON.stringify({
          model: activeModel,
          max_tokens: request.maxTokens ?? 1024,
          system: request.system,
          messages,
          ...(toolsWire ? { tools: toolsWire } : {}),
        });

      for (let iteration = 0; iteration <= maxToolIterations; iteration++) {
        let parsed: ParsedResponse;
        try {
          parsed = await sendMessages({
            apiKey,
            fetchImpl,
            timeoutMs,
            maxRetries,
            requestBody: buildRequestBody(),
          });
        } catch (error) {
          // One-shot fallback: a not-found model is a config problem, not a
          // transient one, so retry immediately with the default rather than
          // failing the whole completion.
          if (isModelNotFoundError(error) && activeModel !== DEFAULT_MODEL) {
            console.warn(
              `[anthropic] model "${activeModel}" not found; falling back to ${DEFAULT_MODEL}`,
            );
            activeModel = DEFAULT_MODEL;
            parsed = await sendMessages({
              apiKey,
              fetchImpl,
              timeoutMs,
              maxRetries,
              requestBody: buildRequestBody(),
            });
          } else {
            throw error;
          }
        }

        inputTokens += parsed.usage.inputTokens;
        outputTokens += parsed.usage.outputTokens;
        finalModel = parsed.model || activeModel;
        stopReason = parsed.stopReason;
        finalText = extractText(parsed.content);

        const toolUses = parsed.content.filter(
          (block) =>
            block.type === "tool_use" &&
            typeof block.id === "string" &&
            typeof block.name === "string",
        );

        // Done when the model isn't asking for a tool, or we've hit the ceiling.
        if (
          parsed.stopReason !== "tool_use" ||
          toolUses.length === 0 ||
          iteration === maxToolIterations
        ) {
          break;
        }

        // Echo the assistant turn back verbatim (preserving tool_use blocks),
        // then answer each tool call with a matching tool_result.
        messages.push({ role: "assistant", content: parsed.content });

        const toolResults: unknown[] = [];
        for (const toolUse of toolUses) {
          const definition = toolMap.get(toolUse.name as string);
          let output: string;
          let isError = false;
          if (!definition) {
            output = `Unknown tool: ${toolUse.name}`;
            isError = true;
          } else {
            try {
              output = await definition.run(
                (toolUse.input ?? {}) as Record<string, unknown>,
              );
            } catch (error) {
              output = error instanceof Error ? error.message : String(error);
              isError = true;
            }
          }
          toolResults.push({
            type: "tool_result",
            tool_use_id: toolUse.id,
            content: output,
            ...(isError ? { is_error: true } : {}),
          });
        }
        messages.push({ role: "user", content: toolResults });
      }

      return {
        text: finalText,
        model: finalModel,
        stopReason,
        usage: { inputTokens, outputTokens },
      };
    },
  };
}

// One Messages API call with a per-attempt timeout and bounded retries on
// transient (429 / 5xx / overloaded) failures. Returns the parsed response.
async function sendMessages(args: {
  apiKey: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
  maxRetries: number;
  requestBody: string;
}): Promise<ParsedResponse> {
  const { apiKey, fetchImpl, timeoutMs, maxRetries, requestBody } = args;
  let lastError: Error = new Error("Anthropic request failed");
  let nextDelayMs = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (nextDelayMs > 0) await sleep(nextDelayMs);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(MESSAGES_URL, {
        method: "POST",
        headers: {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
          "content-type": "application/json",
        },
        body: requestBody,
        signal: controller.signal,
      });

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        lastError = new Error(
          `Anthropic completion failed: ${response.status} ${text}`,
        );
        // Retry transient server-side failures only; they come back fast, so a
        // couple of short backoff retries stay within the email latency budget.
        if (isRetryableStatus(response.status) && attempt < maxRetries) {
          nextDelayMs =
            parseRetryAfter(response.headers.get("retry-after")) ??
            backoffMs(attempt);
          continue;
        }
        break;
      }

      const body = (await response.json()) as {
        content?: ContentBlock[];
        model?: string;
        stop_reason?: string | null;
        usage?: { input_tokens?: number; output_tokens?: number };
      };

      return {
        content: Array.isArray(body.content) ? body.content : [],
        model: body.model ?? "",
        stopReason: body.stop_reason ?? null,
        usage: {
          inputTokens:
            typeof body.usage?.input_tokens === "number"
              ? body.usage.input_tokens
              : 0,
          outputTokens:
            typeof body.usage?.output_tokens === "number"
              ? body.usage.output_tokens
              : 0,
        },
      };
    } catch (error) {
      // Timeouts, network errors, and JSON parse failures are terminal — not
      // retried, to keep total time bounded for the email path.
      if (controller.signal.aborted) {
        throw new Error(`Anthropic request timed out after ${timeoutMs}ms`);
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError;
}

function extractText(content: ContentBlock[]): string {
  return content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n")
    .trim();
}

// A 404 not-found error naming the model — i.e. the configured model id is
// invalid (stale/typo'd ANTHROPIC_MODEL), distinct from transient failures.
function isModelNotFoundError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message;
  return (
    message.includes("404") &&
    /model/i.test(message) &&
    /not[_ ]?found/i.test(message)
  );
}

function isRetryableStatus(status: number): boolean {
  return (
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 529
  );
}

function backoffMs(attempt: number): number {
  return Math.min(8_000, 500 * 2 ** attempt);
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.min(seconds * 1_000, 30_000);
  }
  return undefined;
}

function sleep(ms: number): Promise<void> {
  return ms > 0
    ? new Promise((resolve) => setTimeout(resolve, ms))
    : Promise.resolve();
}
