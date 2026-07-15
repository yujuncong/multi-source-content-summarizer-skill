import OpenAI from "openai";
import type { AppConfig } from "../config/schema.js";
import { AppError } from "../domain/errors.js";

export interface ProviderClientConfig { apiKey: string; baseUrl?: string; timeoutMs?: number }
export interface RetryOptions { maxAttempts?: number; sleep?: (ms: number) => Promise<void>; random?: () => number; signal?: AbortSignal }

function safeBaseUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new AppError({ code: "AI_CONFIG_INVALID", retryable: false, publicMessage: "AI base URL must be a credential-free HTTPS URL" }); }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
    throw new AppError({ code: "AI_CONFIG_INVALID", retryable: false, publicMessage: "AI base URL must be a credential-free HTTPS URL" });
  }
  return value.replace(/\/+$/, "");
}

export function createConfiguredOpenAIClient(config: ProviderClientConfig): OpenAI {
  if (!config.apiKey.trim()) throw new AppError({ code: "AI_CONFIG_INVALID", retryable: false, publicMessage: "AI API key is required" });
  const client = new OpenAI({ apiKey: config.apiKey, ...(config.baseUrl ? { baseURL: safeBaseUrl(config.baseUrl) } : {}), timeout: config.timeoutMs ?? 60_000, maxRetries: 0 });
  Object.defineProperty(client, "toJSON", {
    value: () => ({ provider: "openai-compatible", baseURL: client.baseURL }),
    enumerable: false,
  });
  return client;
}

export function createCapabilityOpenAIClients(config: AppConfig): Record<"transcription" | "vision" | "summary", { client: OpenAI; model: string }> {
  return Object.fromEntries((["transcription", "vision", "summary"] as const).map((capability) => {
    const selection = config.models[capability]; const apiKey = config.secrets.aiApiKeys[capability];
    if (!apiKey) throw new AppError({ code: "AI_CONFIG_INVALID", retryable: false, publicMessage: `AI API key is required for ${capability}` });
    return [capability, { client: createConfiguredOpenAIClient({ apiKey, ...(selection.baseUrl ? { baseUrl: selection.baseUrl } : {}) }), model: selection.model }];
  })) as Record<"transcription" | "vision" | "summary", { client: OpenAI; model: string }>;
}

export function assertNotAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AppError({ code: "AI_CANCELLED", retryable: false, publicMessage: "AI operation was cancelled" });
}

function statusOf(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const value = Reflect.get(error, "status");
  return typeof value === "number" ? value : undefined;
}

function normalize(error: unknown): AppError {
  if (error instanceof AppError) return error;
  const status = statusOf(error);
  if (status === 401 || status === 403) return new AppError({ code: "AI_AUTH_FAILED", retryable: false, publicMessage: "AI provider authentication failed" });
  if (status === 400 || status === 404 || status === 415 || status === 422) return new AppError({ code: "AI_MODALITY_UNSUPPORTED", retryable: false, publicMessage: "The selected AI model does not support this request" });
  if (status === 429 || (status !== undefined && status >= 500)) return new AppError({ code: "AI_TEMPORARY_FAILURE", retryable: true, publicMessage: "AI provider is temporarily unavailable" });
  const name = error && typeof error === "object" ? Reflect.get(error, "name") : undefined;
  if (name === "AbortError" || name === "APIUserAbortError") return new AppError({ code: "AI_CANCELLED", retryable: false, publicMessage: "AI operation was cancelled" });
  return new AppError({ code: "AI_PROVIDER_FAILED", retryable: false, publicMessage: "AI provider request failed" });
}

export async function withProviderRetry<T>(operation: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const attempts = Math.max(1, options.maxAttempts ?? 3);
  const random = options.random ?? Math.random;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    assertNotAborted(options.signal);
    try { return await operation(); } catch (error) {
      assertNotAborted(options.signal);
      const normalized = normalize(error);
      if (!normalized.retryable || attempt === attempts) throw normalized;
      await waitForRetry(Math.round(250 * 2 ** (attempt - 1) + random() * 250), options);
      assertNotAborted(options.signal);
    }
  }
  throw new AppError({ code: "AI_PROVIDER_FAILED", retryable: false, publicMessage: "AI provider request failed" });
}

async function waitForRetry(ms: number, options: RetryOptions): Promise<void> {
  if (options.sleep) {
    const delay = options.sleep(ms);
    if (!options.signal) return delay;
    return new Promise<void>((resolve, reject) => {
      const cancelled = () => { cleanup(); reject(cancelledError()); };
      const cleanup = () => options.signal!.removeEventListener("abort", cancelled);
      options.signal!.addEventListener("abort", cancelled, { once: true });
      delay.then((value) => { cleanup(); resolve(value); }, (error) => { cleanup(); reject(error); });
    });
  }
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { cleanup(); resolve(); }, ms);
    const cancelled = () => { clearTimeout(timer); cleanup(); reject(cancelledError()); };
    const cleanup = () => options.signal?.removeEventListener("abort", cancelled);
    options.signal?.addEventListener("abort", cancelled, { once: true });
  });
}

function cancelledError(): AppError { return new AppError({ code: "AI_CANCELLED", retryable: false, publicMessage: "AI operation was cancelled" }); }
