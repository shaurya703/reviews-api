import { Queue } from "bullmq";
import type { RedisConnection } from "../lib/redis";

export const ACCESS_LOG_QUEUE = "access-logs";
export const ACCESS_LOG_JOB = "write-access-log";

export interface AccessLogJobData {
  text: string;
}

/** Records an access log line without making the caller wait for it. */
export type AccessLogger = (text: string) => void;

export function createAccessLogQueue(connection: RedisConnection) {
  return new Queue<AccessLogJobData>(ACCESS_LOG_QUEUE, {
    // Fail fast instead of buffering commands forever when Redis is down:
    // a lost access log must never hold up or break an API response.
    connection: { ...connection, enableOfflineQueue: false },
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: "exponential", delay: 1_000 },
      removeOnComplete: 1_000,
      removeOnFail: 5_000,
    },
  });
}

/**
 * Enqueues one BullMQ job per access log line. The promise from `queue.add`
 * is deliberately not awaited, so the HTTP response goes out straight away;
 * the separate worker process (src/worker.ts) writes the AccessLog row.
 */
export function makeAccessLogger(queue: Queue<AccessLogJobData>): AccessLogger {
  return (text) => {
    queue.add(ACCESS_LOG_JOB, { text }).catch((err: unknown) => {
      console.error(`[access-log] could not enqueue "${text}":`, err);
    });
  };
}
