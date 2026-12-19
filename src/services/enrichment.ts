import type { PrismaClient } from "@prisma/client";
import { mapWithConcurrency } from "../lib/concurrency";
import type { LatestReviewRow } from "./reviews";
import type { ToneSentiment, ToneSentimentAnalyzer } from "./toneSentiment";

/**
 * Fills in a missing tone and/or sentiment on review rows.
 *
 * - Only the field(s) that are null get a value; an existing one is kept.
 * - LLM results are written back to that ReviewHistory row, so each version is
 *   labelled once and later requests read it straight from the database.
 * - Heuristic results (no key, or the LLM failed) are returned but not saved,
 *   so the row can still get a real LLM label later.
 * - Concurrent requests for the same row share one LLM call.
 */
export class ReviewEnricher {
  private readonly inFlight = new Map<string, Promise<ToneSentiment>>();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly analyzer: ToneSentimentAnalyzer,
    private readonly concurrency: number,
  ) {}

  async fillMissing(rows: LatestReviewRow[]): Promise<LatestReviewRow[]> {
    return mapWithConcurrency(rows, this.concurrency, async (row) => {
      if (row.tone !== null && row.sentiment !== null) return row;

      const result = await this.analyzeOnce(row);
      const patch: { tone?: string; sentiment?: string } = {};
      if (row.tone === null) patch.tone = result.tone;
      if (row.sentiment === null) patch.sentiment = result.sentiment;

      if (result.source === "llm") {
        await this.persist(row.id, patch);
      }
      return { ...row, ...patch };
    });
  }

  private analyzeOnce(row: LatestReviewRow): Promise<ToneSentiment> {
    const key = row.id.toString();
    let pending = this.inFlight.get(key);
    if (!pending) {
      pending = this.analyzer
        .analyze({ text: row.text, stars: row.stars })
        .finally(() => this.inFlight.delete(key));
      this.inFlight.set(key, pending);
    }
    return pending;
  }

  private async persist(id: bigint, patch: { tone?: string; sentiment?: string }) {
    try {
      // Only fill fields that are still null, in case another request got there first.
      if (patch.tone !== undefined) {
        await this.prisma.reviewHistory.updateMany({ where: { id, tone: null }, data: { tone: patch.tone } });
      }
      if (patch.sentiment !== undefined) {
        await this.prisma.reviewHistory.updateMany({
          where: { id, sentiment: null },
          data: { sentiment: patch.sentiment },
        });
      }
    } catch (err) {
      // A failed write-back shouldn't fail the request; the label is still returned.
      console.error(`[enrich] could not save tone/sentiment for ReviewHistory ${id}:`, err);
    }
  }
}
