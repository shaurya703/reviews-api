import { createApp } from "./app";
import { config } from "./config";
import { prisma } from "./lib/prisma";
import { redisConnectionFromUrl } from "./lib/redis";
import { createAccessLogQueue, makeAccessLogger } from "./queue/accessLog";
import { ReviewEnricher } from "./services/enrichment";
import { createToneSentimentAnalyzer } from "./services/toneSentiment";

const queue = createAccessLogQueue(redisConnectionFromUrl(config.redisUrl));
queue.on("error", (err) => console.error("[queue] redis error:", err.message));

const analyzer = createToneSentimentAnalyzer({
  apiKey: config.anthropicApiKey,
  model: config.anthropicModel,
  timeoutMs: config.llmTimeoutMs,
});

const app = createApp({
  prisma,
  logAccess: makeAccessLogger(queue),
  enricher: new ReviewEnricher(prisma, analyzer, config.llmConcurrency),
});

const server = app.listen(config.port, () => {
  console.log(`[api] listening on http://localhost:${config.port}`);
});

async function shutdown(signal: string) {
  console.log(`[api] ${signal} received, closing`);
  server.close();
  await queue.close();
  await prisma.$disconnect();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
