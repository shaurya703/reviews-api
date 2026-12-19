import { Prisma, type PrismaClient } from "@prisma/client";
import type { ReviewCursor } from "./cursor";

export const PAGE_SIZE = 15;
export const TRENDS_LIMIT = 5;

export interface CategoryTrendRow {
  id: bigint;
  name: string;
  description: string;
  average_stars: number;
  total_reviews: number;
}

export interface LatestReviewRow {
  id: bigint;
  text: string | null;
  stars: number;
  review_id: string;
  created_at: Date;
  tone: string | null;
  sentiment: string | null;
  category_id: bigint;
}

/**
 * Top categories by the average stars of each review's latest version.
 *
 * DISTINCT ON keeps exactly one row per review_id: the newest by created_at,
 * with id as the tie-breaker. A review counts toward the category of its latest
 * version, so a review that moved category is counted once, in its new one.
 */
export function getCategoryTrends(prisma: PrismaClient, limit = TRENDS_LIMIT) {
  return prisma.$queryRaw<CategoryTrendRow[]>`
    WITH latest AS (
      SELECT DISTINCT ON (r.review_id) r.review_id, r.stars, r.category_id
      FROM "ReviewHistory" r
      ORDER BY r.review_id, r.created_at DESC, r.id DESC
    )
    SELECT c.id,
           c.name,
           c.description,
           AVG(l.stars)::float8 AS average_stars,
           COUNT(*)::int        AS total_reviews
    FROM latest l
    JOIN "Category" c ON c.id = l.category_id
    GROUP BY c.id, c.name, c.description
    ORDER BY average_stars DESC, total_reviews DESC, c.id ASC
    LIMIT ${limit}
  `;
}

/**
 * One page of the latest versions of the reviews whose latest version is in
 * `categoryId`, newest first, using keyset pagination on (created_at, id).
 *
 * The NOT EXISTS keeps a row only if no newer version of the same review exists
 * anywhere, so an older version in this category never shows up once the review
 * has moved elsewhere. Both halves use the composite indexes in schema.prisma.
 * Fetches `limit + 1` rows so the caller can tell whether another page exists.
 */
export function getLatestReviewsPage(
  prisma: PrismaClient,
  categoryId: bigint,
  cursor: ReviewCursor | null,
  limit = PAGE_SIZE,
) {
  const afterCursor = cursor
    ? Prisma.sql`AND (r.created_at, r.id) < (CAST(${cursor.createdAt.toISOString()} AS timestamp(3)), ${cursor.id})`
    : Prisma.empty;

  return prisma.$queryRaw<LatestReviewRow[]>`
    SELECT r.id, r.text, r.stars, r.review_id, r.created_at, r.tone, r.sentiment, r.category_id
    FROM "ReviewHistory" r
    WHERE r.category_id = ${categoryId}
      AND NOT EXISTS (
        SELECT 1
        FROM "ReviewHistory" newer
        WHERE newer.review_id = r.review_id
          AND (newer.created_at, newer.id) > (r.created_at, r.id)
      )
      ${afterCursor}
    ORDER BY r.created_at DESC, r.id DESC
    LIMIT ${limit + 1}
  `;
}
