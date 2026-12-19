import "dotenv/config";

function intFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return value;
}

export const config = {
  port: intFromEnv("PORT", 3000),
  redisUrl: process.env.REDIS_URL ?? "redis://localhost:6379",
  anthropicApiKey: process.env.ANTHROPIC_API_KEY || undefined,
  anthropicModel: process.env.ANTHROPIC_MODEL || "claude-opus-5-5",
  /** How many LLM calls one request may have in flight at once. */
  llmConcurrency: intFromEnv("LLM_CONCURRENCY", 5),
  llmTimeoutMs: intFromEnv("LLM_TIMEOUT_MS", 30_000),
};
