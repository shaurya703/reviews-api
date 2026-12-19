/**
 * End-to-end tests of both endpoints against a real Postgres database.
 * Set TEST_DATABASE_URL to a database the tests may wipe, e.g.
 *   TEST_DATABASE_URL=postgresql://postgres:postgres@localhost:5432/reviews_test npm test
 * The BullMQ queue and the LLM are replaced with spies here; the queue itself is
 * exercised by running the API and worker together (see README).
 */
import { PrismaClient } from "@prisma/client";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { ReviewEnricher } from "../src/services/enrichment";
import type { ToneSentimentAnalyzer } from "../src/services/toneSentiment";

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)("reviews API", () => {
  const prisma = new PrismaClient({ datasourceUrl: url });
  const logAccess = vi.fn<(text: string) => void>();
  let analyzerSource: "llm" | "heuristic" = "llm";
  const analyze = vi.fn<ToneSentimentAnalyzer["analyze"]>(async () => ({
    tone: "appreciative",
    sentiment: "positive",
    source: analyzerSource,
  }));
  const app = createApp({ prisma, logAccess, enricher: new ReviewEnricher(prisma, { analyze }, 5) });

  const t = (iso: string) => new Date(iso);
  let cat: Record<string, bigint> = {};

  beforeAll(async () => {
    await prisma.reviewHistory.deleteMany();
    await prisma.category.deleteMany();
    for (const name of ["Alpha", "Bravo", "Charlie", "Delta", "Echo", "Foxtrot"]) {
      const row = await prisma.category.create({ data: { name, description: `${name} things` } });
      cat[name] = row.id;
    }
    const base = { text: "ok", tone: "neutral", sentiment: "neutral" };
    await prisma.reviewHistory.createMany({
      data: [
        // r1: edited twice, latest version is 10 stars in Alpha.
        { ...base, review_id: "r1", category_id: cat.Alpha!, stars: 2, created_at: t("2026-01-01T00:00:00Z") },
        { ...base, review_id: "r1", category_id: cat.Alpha!, stars: 5, created_at: t("2026-01-05T00:00:00Z") },
        { ...base, review_id: "r1", category_id: cat.Alpha!, stars: 10, created_at: t("2026-01-09T00:00:00Z") },
        // r2: 6 stars in Alpha -> Alpha average is (10 + 6) / 2 = 8.
        { ...base, review_id: "r2", category_id: cat.Alpha!, stars: 6, created_at: t("2026-01-02T00:00:00Z") },
        // r3: started in Alpha with 1 star, moved to Bravo with 9. Counts only for Bravo.
        { ...base, review_id: "r3", category_id: cat.Alpha!, stars: 1, created_at: t("2026-01-03T00:00:00Z") },
        { ...base, review_id: "r3", category_id: cat.Bravo!, stars: 9, created_at: t("2026-02-01T00:00:00Z") },
        // r4: two versions with the same created_at: the larger id (stars 3) wins.
        { ...base, review_id: "r4", category_id: cat.Charlie!, stars: 8, created_at: t("2026-01-04T00:00:00Z") },
        { ...base, review_id: "r4", category_id: cat.Charlie!, stars: 3, created_at: t("2026-01-04T00:00:00Z") },
        // Single reviews for the rest, so six categories compete for five places.
        { ...base, review_id: "r5", category_id: cat.Delta!, stars: 7, created_at: t("2026-01-06T00:00:00Z") },
        { ...base, review_id: "r6", category_id: cat.Echo!, stars: 5, created_at: t("2026-01-07T00:00:00Z") },
        { ...base, review_id: "r7", category_id: cat.Foxtrot!, stars: 1, created_at: t("2026-01-08T00:00:00Z") },
      ],
    });
    // 19 more single-version reviews in Echo, 3 of them with no tone/sentiment.
    await prisma.reviewHistory.createMany({
      data: Array.from({ length: 19 }, (_, i) => ({
        review_id: `e${i}`,
        category_id: cat.Echo!,
        stars: 5,
        text: `echo ${i}`,
        tone: i < 3 ? null : "neutral",
        sentiment: i < 3 ? null : "neutral",
        created_at: t(`2026-03-${String(i + 1).padStart(2, "0")}T00:00:00Z`),
      })),
    });
  });

  beforeEach(() => {
    logAccess.mockClear();
    analyze.mockClear();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  describe("GET /reviews/trends", () => {
    it("ranks the top 5 categories by the average of each review's latest version", async () => {
      const res = await request(app).get("/reviews/trends").expect(200);
      expect(res.body.data).toEqual([
        { id: Number(cat.Bravo), name: "Bravo", description: "Bravo things", average_stars: 9, total_reviews: 1 },
        { id: Number(cat.Alpha), name: "Alpha", description: "Alpha things", average_stars: 8, total_reviews: 2 },
        { id: Number(cat.Delta), name: "Delta", description: "Delta things", average_stars: 7, total_reviews: 1 },
        { id: Number(cat.Echo), name: "Echo", description: "Echo things", average_stars: 5, total_reviews: 20 },
        { id: Number(cat.Charlie), name: "Charlie", description: "Charlie things", average_stars: 3, total_reviews: 1 },
      ]);
    });

    it("enqueues the access log line", async () => {
      await request(app).get("/reviews/trends").expect(200);
      expect(logAccess).toHaveBeenCalledExactlyOnceWith("GET /reviews/trends");
    });
  });

  describe("GET /reviews/?category_id=", () => {
    it("returns only the latest version of each review, newest first", async () => {
      const res = await request(app).get(`/reviews/?category_id=${cat.Alpha}`).expect(200);
      expect(res.body.data.map((r: any) => [r.review_id, r.stars])).toEqual([
        ["r1", 10],
        ["r2", 6],
      ]);
      expect(Object.keys(res.body.data[0]).sort()).toEqual(
        ["category_id", "created_at", "id", "review_id", "sentiment", "stars", "text", "tone"].sort(),
      );
      expect(res.body.next_cursor).toBeNull();
      expect(logAccess).toHaveBeenCalledExactlyOnceWith(`GET /reviews/?category_id=${cat.Alpha}`);
    });

    it("breaks created_at ties by id", async () => {
      const res = await request(app).get(`/reviews/?category_id=${cat.Charlie}`).expect(200);
      expect(res.body.data.map((r: any) => r.stars)).toEqual([3]);
    });

    it("pages 15 at a time with a cursor and fills missing tone/sentiment", async () => {
      analyzerSource = "llm";
      const first = await request(app).get(`/reviews/?category_id=${cat.Echo}`).expect(200);
      expect(first.body.data).toHaveLength(15);
      expect(first.body.next_cursor).toEqual(expect.any(String));

      const second = await request(app)
        .get(`/reviews/?category_id=${cat.Echo}&cursor=${first.body.next_cursor}`)
        .expect(200);
      expect(second.body.data).toHaveLength(5);
      expect(second.body.next_cursor).toBeNull();

      const all = [...first.body.data, ...second.body.data];
      const created = all.map((r: any) => r.created_at);
      expect(created).toEqual([...created].sort().reverse());
      expect(new Set(all.map((r: any) => r.review_id)).size).toBe(20);
      expect(all.every((r: any) => r.tone && r.sentiment)).toBe(true);

      // The 3 unlabelled reviews (e0..e2) were labelled once and saved.
      expect(analyze).toHaveBeenCalledTimes(3);
      const saved = await prisma.reviewHistory.findMany({ where: { review_id: { in: ["e0", "e1", "e2"] } } });
      expect(saved.map((r) => [r.tone, r.sentiment])).toEqual(Array(3).fill(["appreciative", "positive"]));
    });

    it("does not save heuristic labels", async () => {
      analyzerSource = "heuristic";
      const row = await prisma.reviewHistory.create({
        data: { review_id: "h1", category_id: cat.Foxtrot!, stars: 2, text: "meh", created_at: t("2026-05-01T00:00:00Z") },
      });
      const res = await request(app).get(`/reviews/?category_id=${cat.Foxtrot}`).expect(200);
      expect(res.body.data[0]).toMatchObject({ review_id: "h1", tone: "appreciative", sentiment: "positive" });
      const stored = await prisma.reviewHistory.findUniqueOrThrow({ where: { id: row.id } });
      expect([stored.tone, stored.sentiment]).toEqual([null, null]);
    });

    it.each([
      ["missing category_id", "/reviews/", 400],
      ["non-numeric category_id", "/reviews/?category_id=abc", 400],
      ["unknown category", "/reviews/?category_id=999999", 404],
      ["bad cursor", "/reviews/?category_id=1&cursor=%%%", 400],
    ])("rejects %s", async (_name, path, status) => {
      await request(app).get(path).expect(status);
    });
  });
});
