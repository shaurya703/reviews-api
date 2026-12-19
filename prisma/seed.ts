/**
 * Seeds categories and review histories with a fixed random seed, so every run
 * produces the same reviews (dates are relative to today). Safe to re-run: it
 * empties the three tables first (access logs included) and resets their ids.
 *
 * What the data covers:
 * - 8 categories, one of them with no reviews at all (it never shows in trends)
 * - 300 reviews with 1 to 4 versions each, spread over the last 180 days
 * - about a third of all versions with tone and sentiment left null (LLM path)
 * - a few reviews whose newer version moved to another category
 */
import { PrismaClient, type Prisma } from "@prisma/client";

const prisma = new PrismaClient();

// mulberry32: tiny deterministic PRNG.
function rng(seed: number) {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng(20261219);
const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)]!;
const int = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));

const CATEGORIES = [
  { name: "Electronics", description: "Phones, laptops, headphones and accessories." },
  { name: "Books", description: "Fiction, non-fiction and textbooks." },
  { name: "Home & Kitchen", description: "Cookware, appliances and home essentials." },
  { name: "Fitness", description: "Gym gear, supplements and sportswear." },
  { name: "Beauty", description: "Skincare, haircare and cosmetics." },
  { name: "Toys & Games", description: "Board games, puzzles and kids' toys." },
  { name: "Groceries", description: "Pantry staples, snacks and beverages." },
  { name: "Garden", description: "Plants, tools and outdoor furniture. (No reviews yet.)" },
];

// Each category leans toward a different rating so the trends ranking is clear.
const STAR_BIAS: Record<string, [number, number]> = {
  Electronics: [5, 10],
  Books: [6, 10],
  "Home & Kitchen": [3, 9],
  Fitness: [4, 10],
  Beauty: [2, 8],
  "Toys & Games": [5, 9],
  Groceries: [1, 7],
};

const TEXTS: Record<"high" | "mid" | "low", string[]> = {
  high: [
    "Absolutely love it, exceeded every expectation.",
    "Great quality for the price, would buy again.",
    "Arrived early and works perfectly. Five stars from me!",
    "Best purchase I've made this year, highly recommend.",
    "Solid build, does exactly what it says.",
  ],
  mid: [
    "It's okay. Does the job but nothing special.",
    "Decent, though the packaging was damaged.",
    "Average quality. Fine for occasional use.",
    "Good in some ways, disappointing in others.",
    "Works, but the instructions were confusing.",
  ],
  low: [
    "Stopped working after two days. Very disappointed.",
    "Not as described and support never replied.",
    "Waste of money, returning it.",
    "Cheap material, broke on first use.",
    "Oh great, another product that falls apart. Just what I needed.",
  ],
};
const TONES = ["enthusiastic", "appreciative", "satisfied", "neutral", "disappointed", "frustrated"];

function textFor(stars: number): string | null {
  if (rand() < 0.05) return null; // a few reviews with no text at all
  return pick(stars >= 7 ? TEXTS.high : stars >= 5 ? TEXTS.mid : TEXTS.low);
}

function labelsFor(stars: number): { tone: string | null; sentiment: string | null } {
  if (rand() < 0.35) return { tone: null, sentiment: null }; // left for the LLM
  const sentiment = stars >= 7 ? "positive" : stars >= 5 ? "neutral" : "negative";
  const tone = stars >= 7 ? pick(TONES.slice(0, 3)) : stars >= 5 ? "neutral" : pick(TONES.slice(4));
  return { tone, sentiment };
}

async function main() {
  // Start from empty tables with ids back at 1, so category ids are the same on every run.
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "AccessLog", "ReviewHistory", "Category" RESTART IDENTITY CASCADE',
  );

  const categories = [];
  for (const c of CATEGORIES) categories.push(await prisma.category.create({ data: c }));
  const reviewable = categories.filter((c) => c.name in STAR_BIAS);

  const now = Date.now();
  const DAY = 86_400_000;
  const rows: Prisma.ReviewHistoryCreateManyInput[] = [];

  for (let n = 1; n <= 300; n++) {
    const reviewId = `rev_${String(n).padStart(4, "0")}`;
    let category = pick(reviewable);
    const versions = int(1, 4);
    let createdAt = now - int(30, 180) * DAY - int(0, DAY);

    for (let v = 0; v < versions; v++) {
      // About 1 in 15 edits moves the review to another category.
      if (v > 0 && rand() < 1 / 15) category = pick(reviewable);
      const [lo, hi] = STAR_BIAS[category.name]!;
      const stars = int(lo, hi);
      rows.push({
        review_id: reviewId,
        category_id: category.id,
        stars,
        text: textFor(stars),
        ...labelsFor(stars),
        created_at: new Date(createdAt),
      });
      createdAt += int(1, 25) * DAY + int(0, DAY);
      if (createdAt > now) createdAt = now - int(0, DAY);
    }
  }

  for (let i = 0; i < rows.length; i += 500) {
    await prisma.reviewHistory.createMany({ data: rows.slice(i, i + 500) });
  }
  console.log(`Seeded ${categories.length} categories and ${rows.length} review versions (300 reviews).`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
