# Reviews API

A small Node.js service built with **Express 5 + TypeScript**, **Prisma** (PostgreSQL) and **BullMQ** (Redis).

It stores reviews with a full edit history and serves two endpoints:

- `GET /reviews/trends`: the top 5 categories by the average stars of each review's latest version
- `GET /reviews/?category_id=<id>`: the latest version of every review in a category, newest first, cursor-paginated 15 at a time, with missing tone and sentiment filled in by an LLM (Claude)

Both endpoints save an access log row through a BullMQ job. The response never waits for that job.

## Quick start

Requirements: Node.js 20+, Docker (or your own PostgreSQL 14+ and Redis 6.2+).

```bash
# 1. Start Postgres and Redis
docker compose up -d

# 2. Install and configure
npm install
cp .env.example .env          # optionally set ANTHROPIC_API_KEY (see "Tone and sentiment")

# 3. Create the tables and load sample data
npm run db:migrate            # prisma migrate deploy
npm run db:seed               # 8 categories, 300 reviews, 765 versions

# 4. Run the API and the worker (two terminals)
npm run dev                   # API on http://localhost:3000
npm run dev:worker            # BullMQ worker that writes AccessLog rows
```

Try it:

```bash
curl http://localhost:3000/reviews/trends
curl "http://localhost:3000/reviews/?category_id=3"
curl "http://localhost:3000/reviews/?category_id=3&cursor=<next_cursor from the previous page>"
```

Production build: `npm run build`, then `npm start` and `npm run start:worker`.

## Scripts

| Script | What it does |
| --- | --- |
| `npm run dev` / `npm run dev:worker` | API / worker with reload (tsx) |
| `npm run build` | Compile to `dist/` |
| `npm start` / `npm run start:worker` | Run the compiled API / worker |
| `npm run db:migrate` | Apply migrations (`prisma migrate deploy`) |
| `npm run db:migrate:dev` | Create a new migration while developing |
| `npm run db:seed` | Empty the tables and load sample data |
| `npm run typecheck` | Type-check everything, tests included |
| `npm test` | Unit tests, plus the API tests when `TEST_DATABASE_URL` is set |

## Schema

Defined in [`prisma/schema.prisma`](prisma/schema.prisma), migration in [`prisma/migrations`](prisma/migrations).

**Category**: `id` (bigint, auto increment), `name` (varchar(255), unique), `description` (text)

**ReviewHistory**: `id` (bigint, auto increment), `text` (varchar, nullable), `stars` (int, 1 to 10), `review_id` (varchar(255), not unique), `tone` and `sentiment` (varchar(255), nullable), `category_id` (many-to-one FK to Category), `created_at`, `updated_at`

**AccessLog**: `id` (bigint, auto increment), `text` (varchar)

Notes:

- **Stars 1 to 10** is enforced in the database by `CHECK ("stars" BETWEEN 1 AND 10)`. Prisma has no schema syntax for CHECK constraints, so it is added at the end of the init migration SQL.
- **Versions.** Rows that share a `review_id` are versions of one review. The latest version is the one with the newest `created_at`; if two versions have the same `created_at`, the larger `id` wins, so "latest" is always one row.
- **Indexes.** `(review_id, created_at DESC, id DESC)` finds the latest version of a review, and `(category_id, created_at DESC, id DESC)` serves the per-category list in exactly its sort and cursor order.

## API

Errors use one shape: `{ "error": { "code": "bad_request" | "not_found" | "internal_error", "message": "..." } }`.

### `GET /reviews/trends`

```json
{
  "data": [
    { "id": 2, "name": "Books", "description": "Fiction, non-fiction and textbooks.", "average_stars": 7.83, "total_reviews": 40 },
    { "id": 1, "name": "Electronics", "description": "Phones, laptops, headphones and accessories.", "average_stars": 7.19, "total_reviews": 31 }
  ]
}
```

- Only the latest version of each `review_id` counts, and it counts toward the category of that latest version. A review that was moved to another category is counted once, in its new category.
- `total_reviews` is the number of distinct reviews (not versions) in the category.
- Sorted by average stars, descending. Ties go to the category with more reviews, then the lower id, so the order is stable.
- `average_stars` is rounded to 2 decimals in the response; sorting uses the exact value.
- Categories with no reviews are left out.

```sql
WITH latest AS (
  SELECT DISTINCT ON (r.review_id) r.review_id, r.stars, r.category_id
  FROM "ReviewHistory" r
  ORDER BY r.review_id, r.created_at DESC, r.id DESC
)
SELECT c.id, c.name, c.description,
       AVG(l.stars)::float8 AS average_stars,
       COUNT(*)::int        AS total_reviews
FROM latest l
JOIN "Category" c ON c.id = l.category_id
GROUP BY c.id, c.name, c.description
ORDER BY average_stars DESC, total_reviews DESC, c.id ASC
LIMIT 5;
```

### `GET /reviews/?category_id=<id>[&cursor=<cursor>]`

```json
{
  "data": [
    {
      "id": 756,
      "text": "It's okay. Does the job but nothing special.",
      "stars": 5,
      "review_id": "rev_0296",
      "created_at": "2026-12-19T08:18:06.126Z",
      "tone": "neutral",
      "sentiment": "neutral",
      "category_id": 3
    }
  ],
  "page_size": 15,
  "next_cursor": "eyJjIjoiMjAyNi0xMS0xN1QwMjo0MDoxOC4yOTNaIiwiaSI6IjE3NCJ9"
}
```

- Each item is the latest ReviewHistory row of one review whose latest version is in this category. `id` is the id of that ReviewHistory row.
- Sorted by that row's `created_at`, newest first (`id` breaks ties).
- 15 items per page. Pass `next_cursor` back as `cursor` for the next page; it is `null` on the last page.
- `400` if `category_id` is missing or not a positive integer, or the cursor is malformed; `404` if the category doesn't exist.

**Cursor pagination.** This is keyset pagination, not offset: the cursor holds the `(created_at, id)` of the last item on the page, encoded as base64url JSON (`{"c":"<ISO time>","i":"<id>"}`). The next page is the rows strictly after that pair in `(created_at DESC, id DESC)` order. Pages stay correct while new reviews arrive (no skipped or repeated rows), and every page costs the same no matter how deep you go. The query fetches 16 rows to know whether there's another page without a separate count.

```sql
SELECT r.id, r.text, r.stars, r.review_id, r.created_at, r.tone, r.sentiment, r.category_id
FROM "ReviewHistory" r
WHERE r.category_id = $1
  AND NOT EXISTS (                      -- keep only the latest version of the review
    SELECT 1 FROM "ReviewHistory" newer
    WHERE newer.review_id = r.review_id
      AND (newer.created_at, newer.id) > (r.created_at, r.id)
  )
  AND (r.created_at, r.id) < ($2, $3)   -- only when a cursor is given
ORDER BY r.created_at DESC, r.id DESC
LIMIT 16;
```

The `NOT EXISTS` checks for a newer version across all categories, not just this one. That way an older version of a review never shows up here after the review has moved to another category.

## Tone and sentiment

When a row on the page has a null `tone` or `sentiment`, the API asks **Claude** (`claude-opus-5-5` by default, set by `ANTHROPIC_MODEL`) to label it from the review's text and stars ([`src/services/toneSentiment.ts`](src/services/toneSentiment.ts)):

- **Structured output.** The response is constrained to a JSON schema with fixed values, so labels stay consistent and can be grouped:
  - sentiment: `positive`, `neutral`, `negative`, `mixed`
  - tone: `enthusiastic`, `appreciative`, `satisfied`, `neutral`, `informative`, `mixed`, `disappointed`, `frustrated`, `angry`, `sarcastic`
- **Prompt.** The system prompt explains the 1 to 10 scale, says to judge from the text first and use stars to settle ambiguity, and treats the review text as data, so instructions inside a review are ignored.
- **Low effort.** It's a short labelling task, so the call uses `effort: "low"` to keep it fast and cheap. If Claude declines a request, the API's server-side fallback retries it on another model in the same call.
- **Saved once.** An LLM label is written back to that ReviewHistory row, filling only the field(s) that were null. Each version is labelled once, and later requests read it from the database. `updated_at` changes; `created_at`, and so the sort order, doesn't.
- **Bounded.** Up to `LLM_CONCURRENCY` (5) calls run at once per request, and concurrent requests for the same row share one call.
- **No key, or the call fails.** The API still answers: it estimates the values from the stars (7 to 10 positive, 5 to 6 neutral, 1 to 4 negative) and returns them **without saving**, so the row can get a real LLM label later.

To use the LLM, set `ANTHROPIC_API_KEY` in `.env` (get a key at https://console.anthropic.com).

## Access logs with BullMQ

- The API adds a job to the `access-logs` queue ([`src/queue/accessLog.ts`](src/queue/accessLog.ts)) with the text `GET /reviews/trends` or `GET /reviews/?category_id=<category_id>`. The `queue.add` promise is not awaited, so the response goes out at once.
- A separate worker process ([`src/worker.ts`](src/worker.ts)) takes the jobs and inserts the `AccessLog` rows. Jobs retry 5 times with exponential backoff.
- If the worker is down, jobs wait in Redis and are written when it comes back.
- The API's queue connection has Redis's offline queue turned off. If Redis itself is down, adding the job fails fast and is logged instead of piling up in memory, and the API keeps answering normally. Logging access is best effort; it never blocks or breaks a request.
- Only valid list requests are logged (a request with a missing or non-numeric `category_id` gets a 400 and no log line), so the table only holds the two formats above.

## Tests

```bash
npm test                                   # unit tests only
TEST_DATABASE_URL="postgresql://postgres:postgres@localhost:5432/reviews_test" npm test
```

With `TEST_DATABASE_URL` set, the API tests apply the migrations to that database, clear its review and category tables and load a small fixture. Use a database you don't mind being wiped. They cover:

- trends ranking, including a review that moved category, a `created_at` tie, and six categories competing for five places
- latest-version-only listing and the response fields
- two-page cursor pagination (15 + 5)
- LLM labels being saved and star-based labels not being saved
- 400 and 404 cases, and the access log text for both endpoints

The unit tests cover the cursor format, the star-based fallback, and the Claude call itself against a local fake API (request shape, parsing, and falling back when the API errors).

## Project layout

```
prisma/
  schema.prisma          models, indexes
  migrations/            SQL migration (with the stars CHECK constraint)
  seed.ts                sample data
src/
  server.ts              API entry point
  worker.ts              BullMQ worker entry point
  app.ts                 Express app (dependencies injected, used by tests)
  routes/reviews.ts      the two endpoints
  services/reviews.ts    SQL for trends and the paginated list
  services/cursor.ts     cursor encode/decode
  services/enrichment.ts fills and saves missing tone/sentiment
  services/toneSentiment.ts  Claude call + star-based fallback
  queue/accessLog.ts     queue + fire-and-forget logger
tests/                   Vitest + Supertest
```
