import { Router, type Request, type Response } from "express";
import type { PrismaClient } from "@prisma/client";
import type { AccessLogger } from "../queue/accessLog";
import { decodeCursor, encodeCursor, InvalidCursorError, type ReviewCursor } from "../services/cursor";
import type { ReviewEnricher } from "../services/enrichment";
import { getCategoryTrends, getLatestReviewsPage, PAGE_SIZE } from "../services/reviews";

export interface ReviewsRouterDeps {
  prisma: PrismaClient;
  logAccess: AccessLogger;
  enricher: ReviewEnricher;
}

const POSITIVE_INT = /^[1-9]\d{0,18}$/;

function badRequest(res: Response, message: string) {
  res.status(400).json({ error: { code: "bad_request", message } });
}

/** Single string query param, or undefined when absent / repeated. */
function queryString(req: Request, name: string): string | undefined {
  const value = req.query[name];
  return typeof value === "string" ? value : undefined;
}

export function reviewsRouter({ prisma, logAccess, enricher }: ReviewsRouterDeps): Router {
  const router = Router();

  // GET /reviews/trends
  router.get("/trends", async (_req, res) => {
    logAccess("GET /reviews/trends"); // enqueued, not awaited

    const rows = await getCategoryTrends(prisma);
    res.json({
      data: rows.map((row) => ({
        id: Number(row.id),
        name: row.name,
        description: row.description,
        average_stars: Math.round(row.average_stars * 100) / 100,
        total_reviews: row.total_reviews,
      })),
    });
  });

  // GET /reviews/?category_id=<id>&cursor=<next_cursor>
  router.get("/", async (req, res) => {
    const rawCategoryId = queryString(req, "category_id");
    if (rawCategoryId === undefined || !POSITIVE_INT.test(rawCategoryId)) {
      return badRequest(res, "category_id is required and must be a positive integer");
    }
    logAccess(`GET /reviews/?category_id=${rawCategoryId}`); // enqueued, not awaited

    const rawCursor = queryString(req, "cursor");
    let cursor: ReviewCursor | null = null;
    if (rawCursor) {
      try {
        cursor = decodeCursor(rawCursor);
      } catch (err) {
        if (err instanceof InvalidCursorError) return badRequest(res, "cursor is not valid");
        throw err;
      }
    }

    const categoryId = BigInt(rawCategoryId);
    const category = await prisma.category.findUnique({ where: { id: categoryId }, select: { id: true } });
    if (!category) {
      return res.status(404).json({ error: { code: "not_found", message: "category not found" } });
    }

    const rows = await getLatestReviewsPage(prisma, categoryId, cursor, PAGE_SIZE);
    const hasMore = rows.length > PAGE_SIZE;
    const page = await enricher.fillMissing(rows.slice(0, PAGE_SIZE));
    const last = page.at(-1);

    res.json({
      data: page.map((row) => ({
        id: Number(row.id),
        text: row.text,
        stars: row.stars,
        review_id: row.review_id,
        created_at: row.created_at.toISOString(),
        tone: row.tone,
        sentiment: row.sentiment,
        category_id: Number(row.category_id),
      })),
      page_size: PAGE_SIZE,
      next_cursor: hasMore && last ? encodeCursor({ createdAt: last.created_at, id: last.id }) : null,
    });
  });

  return router;
}
