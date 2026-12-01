import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * One-shot reader for data/picture-books.json — the bundled award lists used by
 * `library-hold seed` to populate a Hardcover queue. Once seeding is done this
 * file is not used at runtime; the Hardcover queue is the source of truth.
 *
 * Two awards are bundled, and they complement each other:
 *   - Caldecott Medal/Honor (1938–), the American librarians' picture-book
 *     canon, awarded to the illustrator but weighted toward the whole book.
 *   - The New York Times / New York Public Library Best Illustrated Children's
 *     Books (2003– here), judged on artistic merit alone and open to
 *     international and translated work, so it reaches art-house picture books
 *     the Caldecott can't consider.
 *
 * A book can win both; those entries carry both tags rather than appearing
 * twice.
 */

export interface PictureBook {
  title: string;
  author: string;
  /** Present only when the illustrator differs from the author. */
  illustrator?: string;
  /** Award year (Caldecott) or list year (NYT). */
  year: number;
  lists: string[]; // "caldecott_medal" | "caldecott_honor" | "nyt_best_illustrated"
  series: string | null;
  seriesOrder: number | null;
}

/** Bundled collections `seed` can draw from. */
export const COLLECTIONS = {
  caldecott: ["caldecott_medal", "caldecott_honor"],
  nyt: ["nyt_best_illustrated"],
} as const;

export type CollectionName = keyof typeof COLLECTIONS | "all";

function resolveBundledPath(): string {
  if (process.env["BOOKS_BUNDLE_PATH"]) return process.env["BOOKS_BUNDLE_PATH"];
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const candidate = path.join(dir, "..", "data", "picture-books.json");
    if (fs.existsSync(candidate)) return candidate;
  } catch {
    // import.meta.url unavailable in some bundler contexts
  }
  const cwd = path.join(process.cwd(), "data", "picture-books.json");
  if (fs.existsSync(cwd)) return cwd;
  return path.join(process.cwd(), "..", "data", "picture-books.json");
}

export function loadPictureBooks(): PictureBook[] {
  const p = resolveBundledPath();
  if (!fs.existsSync(p)) {
    throw new Error(
      `Picture-book data file not found at ${p}. Set BOOKS_BUNDLE_PATH or run from the repo root.`,
    );
  }
  return JSON.parse(fs.readFileSync(p, "utf8")) as PictureBook[];
}

/** Books belonging to a collection. "all" keeps everything, deduped by entry. */
export function selectCollection(
  books: PictureBook[],
  collection: CollectionName,
): PictureBook[] {
  if (collection === "all") return [...books];
  const want = new Set<string>(COLLECTIONS[collection]);
  return books.filter((b) => b.lists.some((l) => want.has(l)));
}

/**
 * Order books for seeding. Hardcover ignores `list_books.position` and orders
 * by insertion, so seed order *is* queue order — and topup works the queue from
 * both ends (see `runTopup`'s mix). Sorting matters twice over.
 *
 * Caldecott first, Medal before Honor and oldest-first within each: that
 * reproduces the priority topup applied before the Hardcover migration, so an
 * existing queue keeps its shape. NYT titles follow, oldest-first — which puts
 * the most recent, most likely still-in-print art books at the very back, where
 * topup's mix reaches them first.
 */
export function sortForSeeding(books: PictureBook[]): PictureBook[] {
  function tier(b: PictureBook): number {
    if (b.lists.includes("caldecott_medal")) return 0;
    if (b.lists.includes("caldecott_honor")) return 1;
    return 2;
  }
  return [...books].sort((a, b) => {
    const t = tier(a) - tier(b);
    if (t !== 0) return t;
    if (a.series && b.series && a.series === b.series) {
      return (a.seriesOrder ?? 0) - (b.seriesOrder ?? 0);
    }
    return a.year - b.year;
  });
}
