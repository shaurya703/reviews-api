import { Worker } from "bullmq";
import { config } from "./config";
import { prisma } from "./lib/prisma";
import { redisConnectionFromUrl } from "./lib/redis";
import { ACCESS_LOG_QUEUE, type AccessLogJobData } from "./queue/accessLog";

const worker = new Worker<AccessLogJobData>(
  ACCESS_LOG_QUEUE,
  async (job) => {
    const row = await prisma.accessLog.create({ data: { text: job.data.text } });
    return { accessLogId: row.id.toString() };
  },
  {
    // BullMQ workers need blocking Redis commands, which require this setting.
    connection: { ...redisConnectionFromUrl(config.redisUrl), maxRetriesPerRequest: null },
    concurrency: 10,
  },
);

worker.on("ready", () => console.log(`[worker] listening on queue "${ACCESS_LOG_QUEUE}"`));
worker.on("completed", (job) => console.log(`[worker] saved access log "${job.data.text}"`));
worker.on("failed", (job, err) =>
  console.error(`[worker] job ${job?.id} failed (attempt ${job?.attemptsMade}):`, err.message),
);

async function shutdown(signal: string) {
  console.log(`[worker] ${signal} received, closing`);
  await worker.close();
  await prisma.$disconnect();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
