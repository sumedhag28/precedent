import type {
  ChatResponse,
  Message,
  ModelDetails,
  ModelListResponse,
  ModelPricing,
  Prompt,
  Usage,
} from "@forge/llm";
import type { InconclusiveReason } from "../core/contract";

/**
 * Thin Forge LLM client (spec 0009): temperature 0, strict JSON only, schema-validated, one retry then
 * inconclusive. Records latency, tokens and credit cost on every call.
 */
export interface LlmTransport {
  chat: (prompt: Prompt) => Promise<ChatResponse>;
  list: () => Promise<ModelListResponse>;
}

export interface LlmCallMetrics {
  model: string;
  latencyMs: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  credits: number | null;
  attempts: number;
}

export type JsonCallResult<T> =
  | { ok: true; data: T; metrics: LlmCallMetrics }
  | {
      ok: false;
      reason: Extract<InconclusiveReason, "model_unavailable">;
      error: string;
      metrics: LlmCallMetrics;
    };

const CLASS_ORDER: readonly ModelDetails["class"][] = ["haiku", "sonnet", "opus"];

let cachedTransport: LlmTransport | null = null;
let cachedModel: ModelDetails | null = null;

async function defaultTransport(): Promise<LlmTransport> {
  if (!cachedTransport) {
    const mod = await import("@forge/llm");
    cachedTransport = { chat: mod.chat, list: mod.list };
  }
  return cachedTransport;
}

/** Picks the smallest active Claude model exposed by Forge LLM (haiku -> sonnet -> opus). */
export async function selectModel(transport?: LlmTransport): Promise<ModelDetails> {
  const isDefault = !transport;
  if (isDefault && cachedModel) return cachedModel;
  const activeTransport = transport ?? (await defaultTransport());
  const { models } = await activeTransport.list();
  const active = models.filter((m) => m.status === "active");
  for (const cls of CLASS_ORDER) {
    const match = active.find((m) => m.class === cls);
    if (match) {
      if (isDefault) cachedModel = match;
      return match;
    }
  }
  const fallback = active[0];
  if (!fallback) throw new Error("No active Forge LLM models available");
  if (isDefault) cachedModel = fallback;
  return fallback;
}

export function computeCredits(usage: Usage | undefined, pricing: ModelPricing | undefined): number | null {
  if (!usage || !pricing) return null;
  const input = usage.input_tokens ?? 0;
  const output = usage.output_tokens ?? 0;
  return (
    (input * pricing.inputCreditsPerMillionTokens + output * pricing.outputCreditsPerMillionTokens) /
    1_000_000
  );
}

function readContent(content: Message["content"] | undefined): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((p) => (p.type === "text" ? p.text : "")).join("");
}

function stripJsonFence(text: string): string {
  const trimmed = text.trim();
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  return match?.[1]?.trim() ?? trimmed;
}

export interface CallJsonOptions<T> {
  system: string;
  user: string;
  /** Returns validated data or a short error string explaining what failed. */
  validate: (parsed: unknown) => { ok: true; value: T } | { ok: false; error: string };
  maxTokens?: number;
  transport?: LlmTransport;
}

export async function callJson<T>(opts: CallJsonOptions<T>): Promise<JsonCallResult<T>> {
  const metrics: LlmCallMetrics = {
    model: "",
    latencyMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    credits: null,
    attempts: 0,
  };

  let transport: LlmTransport;
  let selected: ModelDetails;
  try {
    transport = opts.transport ?? (await defaultTransport());
    selected = await selectModel(opts.transport);
    metrics.model = selected.model;
  } catch (err) {
    return {
      ok: false,
      reason: "model_unavailable",
      error: err instanceof Error ? err.message : String(err),
      metrics,
    };
  }

  const messages: Message[] = [
    { role: "system", content: opts.system },
    { role: "user", content: opts.user },
  ];

  let lastError = "empty model response";
  for (let attempt = 1; attempt <= 2; attempt++) {
    metrics.attempts = attempt;
    const start = Date.now();
    try {
      const res = await transport.chat({
        model: selected.model,
        messages,
        temperature: 0,
        max_completion_tokens: opts.maxTokens ?? 512,
      });
      metrics.latencyMs += Date.now() - start;
      metrics.inputTokens += res.usage?.input_tokens ?? 0;
      metrics.outputTokens += res.usage?.output_tokens ?? 0;
      metrics.totalTokens +=
        res.usage?.total_tokens ?? (res.usage?.input_tokens ?? 0) + (res.usage?.output_tokens ?? 0);
      const callCredits = computeCredits(res.usage, selected.pricing);
      if (callCredits !== null) metrics.credits = (metrics.credits ?? 0) + callCredits;

      const rawText = readContent(res.choices[0]?.message.content);
      let parsed: unknown;
      try {
        parsed = JSON.parse(stripJsonFence(rawText));
      } catch {
        lastError = "response was not valid JSON";
        messages.push(
          { role: "assistant", content: rawText || "(empty)" },
          { role: "user", content: `Invalid output: ${lastError}. Return ONLY one valid JSON object.` },
        );
        continue;
      }

      const checked = opts.validate(parsed);
      if (checked.ok) return { ok: true, data: checked.value, metrics };

      lastError = checked.error;
      messages.push(
        { role: "assistant", content: rawText },
        { role: "user", content: `Invalid JSON schema: ${lastError}. Fix and return ONLY one JSON object.` },
      );
    } catch (err) {
      metrics.latencyMs += Date.now() - start;
      return {
        ok: false,
        reason: "model_unavailable",
        error: err instanceof Error ? err.message : String(err),
        metrics,
      };
    }
  }

  return { ok: false, reason: "model_unavailable", error: lastError, metrics };
}
