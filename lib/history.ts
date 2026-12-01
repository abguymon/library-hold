import { type Config } from "./config.js";
import {
  getCheckoutsAllCards,
  getHoldsAllCards,
  flattenCards,
  getItemDetail,
} from "./polaris.js";
import {
  getCurrentUser,
  getListBooks,
  addBookToList,
  removeBookFromList,
  searchBooks,
  lookupBookByIsbn,
  authorsMatch,
  classifyPictureBook,
  normalizeTitle as normTitle,
  titlesPlausible,
  PICTURE_BOOK_MAX_PAGES,
  type HardcoverSearchHit,
} from "./hardcover.js";

export interface HistorySyncResult {
  /** Distinct book-type titles found across checkouts + holds. */
  scanned: number;
  /** Items dropped because they weren't books (games, DVDs, …). */
  skippedNonBook: number;
  /** Titles added to the picture-book history list this run. */
  addedPicture: string[];
  /** Titles added to the other-book history list this run. */
  addedOther: string[];
  /** Titles already present in a history list (no work needed). */
  alreadyTracked: number;
  /** Titles Hardcover genuinely has no match for. */
  unmatched: string[];
  /**
   * Titles whose match couldn't be determined because the Hardcover API kept
   * failing. Distinct from `unmatched`: these are unknown, not absent, and a
   * later run will very likely resolve them. Nothing was recorded for them.
   */
  undetermined: string[];
  /** Queue entries removed because the book is now checked out. */
  prunedFromQueue: string[];
}

/**
 * Outcome of trying to match one catalog item to Hardcover.
 *
 * The three cases must stay distinct. Collapsing "the API failed" into "no
 * match" is what made scheduled syncs untrustworthy: a transient error looked
 * exactly like a book Hardcover doesn't have, so the book was silently skipped
 * and never retried, with nothing in the output to say so.
 */
type Resolution =
  | { kind: "match"; hit: HardcoverSearchHit; searchHits: HardcoverSearchHit[] }
  | { kind: "none"; searchHits: HardcoverSearchHit[] }
  | { kind: "error"; message: string };

/** Retry a Hardcover call a few times before treating the failure as real. */
async function withRetry<T>(fn: () => Promise<T>, tries = 3): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < tries; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (i < tries - 1) await new Promise((r) => setTimeout(r, 400 * (i + 1)));
    }
  }
  throw lastErr;
}

/**
 * Formats that aren't a book someone read, even when "book" appears in the name.
 *
 * Tested *before* the "book" match, which is the whole point: the catalog calls
 * read-aloud recordings "Audio-Enabled Book" and "Eaudiobook", so a plain
 * /book/i test swept a shelf of Disney sing-along collections into the history
 * lists. They were also most of the "No Hardcover match" noise, since Hardcover
 * has no edition for a library audio compilation.
 *
 * Toys and games are here for completeness; most already failed the book test.
 */
const NON_BOOK_MATERIAL =
  /audio|sound recording|music|\bcd\b|playaway|dvd|blu-?ray|video|\bgame\b|kit|puzzle|three dimensional|artifact|equipment|device|\btoy\b/i;

/**
 * Books only: keep items whose material type reads as a book.
 *
 * `vendor` disambiguates the missing-type case. Physical catalog items
 * ("gates") occasionally omit the type and are almost always books, so the old
 * assume-book default holds. OverDrive/Libby loans are a different payload
 * shape — frequently no `materialType` and no `resource.id` at all — and are as
 * likely to be an audiobook as an ebook. Guessing "book" there quietly files
 * audiobooks into the history lists, which is what we're trying to stop, so an
 * unlabelled digital loan is skipped rather than assumed.
 */
function isBookItem(
  materialType: string | undefined,
  vendor?: string,
  callNumber?: string,
): boolean {
  // Polaris's format icon is coarser than Vega's materialType was: the library
  // catalogues Yoto audio cards as a plain "Book", where Vega said
  // "Audio-Enabled Book" and the deny-list below caught it. The shelf call
  // number is the finer signal ("Children's Yoto Frog 250-8459"), and the Items
  // Out grid hands it to us for free, so veto on it first.
  if (callNumber && NON_BOOK_CALL.test(callNumber.toUpperCase().replace(/_/g, " "))) return false;
  if (!materialType) return vendor?.toLowerCase() !== "overdrive";
  if (NON_BOOK_MATERIAL.test(materialType)) return false;
  return /book/i.test(materialType); // "Book", "eBook", "Large Print Book" → yes
}

/**
 * Shelf labels naming a non-book format. `isBookItem` already drops these by
 * material type, so this is defence in depth — but "Children's Yoto Disney" and
 * "Children's Board_Game" both read as juvenile, and a classifier that calls an
 * audio card a picture book is wrong even when nothing currently asks it to.
 */
const NON_BOOK_CALL = /\b(GAME|PUZZLE|DVD|BLU-?RAY|YOTO|AUDIO|CD|KIT|LAUNCHPAD)\b/;

/**
 * Chapter books and teen titles: juvenile, but emphatically not picture books.
 * Checked first so "J FIC" doesn't get swept up by the bare "J" prefix below.
 */
// ['’]? — catalogue records use both the ASCII and the typographic apostrophe.
const CHAPTER_CALL = /^(J\s*FIC(TION)?|JF|JUV\s*FIC(TION)?)\b|CHILDREN['’]?S\s+FICTION|\b(YA|YOUNG\s+ADULT|TEEN)\b/;

/**
 * Anything shelved in the children's collection. The single letters stay
 * anchored to the start — they're prefixes in practice, and an unanchored \bE\b
 * would match call numbers like "REF E 178". The spelled-out words are safe
 * anywhere.
 */
const JUVENILE_PREFIX = /^(J|JUV|JUVENILE|E|ER|JE|JP|P)\b/; // ER = easy reader
// \bBOARD\b, not bare BOARD: the library-of-things shelves games as
// "Children's Board_Game …", and `_` is a word character, so the boundary
// keeps board *books* without catching board *games*.
const JUVENILE_WORD = /PICTURE|\bBOARD\b|CHILDREN['’]?S|JUVENILE|EASY/;

/**
 * Decide picture-vs-other from the library's shelf call numbers.
 *
 * Deliberately broad about what counts. The narrow version recognised only
 * E/JE/JP/P and "PICTURE", which put the d'Aulaires' *Abraham Lincoln*
 * ("J 92 Lincoln Abraham"), Sendak's *Hansel and Gretel* ("J FOLK KING"),
 * *Matisse's Garden* ("Children's Art …") and *George and Martha*
 * ("Children's Easy Reader Level_2") into the adult list — juvenile
 * non-fiction, folklore, biography and easy readers all read like picture
 * books, and only chapter books really don't.
 *
 * Returns null when there's no call number to judge from; the caller then tries
 * the physical description.
 */
function callNumberIsPicture(callNumbers: string[]): boolean | null {
  if (!callNumbers.length) return null;
  return callNumbers.some((c) => {
    // Underscores are word separators in this catalogue ("Board_Game",
    // "Level_2") and are word characters to a regex, so normalise them or
    // \bGAME\b never fires.
    const u = c.trim().toUpperCase().replace(/_/g, " ");
    if (NON_BOOK_CALL.test(u)) return false;
    if (CHAPTER_CALL.test(u)) return false;
    return JUVENILE_PREFIX.test(u) || JUVENILE_WORD.test(u);
  });
}

/**
 * Decide picture-vs-other from the cataloguer's extent string (MARC 300).
 *
 * "1 volume (unpaged)" is how picture books are catalogued — there are no page
 * numbers to record — while a novel gets "239 pages ; 21 cm". This beats
 * Hardcover's page count outright: Hardcover has *Pale Fire* at 19 pages and no
 * page data at all for several picture books.
 *
 * Returns null when nothing usable was stated.
 */
function extentIsPicture(descriptions: string[]): boolean | null {
  let sawPageCount: number | null = null;
  for (const d of descriptions) {
    const u = d.toLowerCase();
    if (/unpaged|unnumbered/.test(u)) return true;
    // Leading roman numerals are front matter ("xxvii, 239 pages"); the arabic
    // count is the body, and the smallest across editions is the safest read.
    const m = u.match(/(\d+)\s*(?:unnumbered\s*)?pages?\b/);
    if (m) {
      const n = parseInt(m[1]!, 10);
      if (n > 0) sawPageCount = sawPageCount == null ? n : Math.min(sawPageCount, n);
    }
  }
  if (sawPageCount == null) return null;
  return sawPageCount <= PICTURE_BOOK_MAX_PAGES;
}

/**
 * Turn a Polaris MARC author ("Haley, Gail E.", "Hall, Donald, 1928-2018, author")
 * into a clean "Given Surname" string for Hardcover search queries.
 */
function cleanAuthorForSearch(author: string): string {
  const stripped = author
    .replace(/\b\d{4}\s*-\s*\d{0,4}\b/g, "")
    .replace(/,\s*(author|illustrator|translator|editor|adapter|reteller)\b\.?/gi, "")
    .replace(/\s+/g, " ")
    .replace(/,\s*$/, "")
    .trim();
  const parts = stripped.split(",").map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 2) return `${parts[1]} ${parts[0]}`;
  return parts[0] ?? "";
}

/**
 * Match a catalog item to a Hardcover book: ISBN first (exact), else a
 * title-and-author search, accepting the top author match (or top hit) only if
 * its title plausibly matches. Returns the chosen hit plus the search hits
 * gathered (reused for the page-count classification fallback).
 */
async function resolveHit(
  cfg: Config,
  isbn: string | null,
  title: string,
  author: string,
): Promise<Resolution> {
  // An ISBN lookup that errors is inconclusive, but one that returns nothing
  // just means Hardcover has no edition with that ISBN — fall through to the
  // title search rather than giving up.
  if (isbn) {
    try {
      const byIsbn = await withRetry(() => lookupBookByIsbn(cfg, isbn));
      if (byIsbn) return { kind: "match", hit: byIsbn, searchHits: [] };
    } catch (e) {
      return { kind: "error", message: e instanceof Error ? e.message : String(e) };
    }
  }

  const searchAuthor = cleanAuthorForSearch(author);
  const mainTitle = title.split(/[:;]/)[0]!.trim();
  const queries = [
    searchAuthor ? `${title} ${searchAuthor}` : title,
  ];
  // MARC subtitles (": a golden legend", "; an African tale") often differ from
  // Hardcover's title and push the real book out of the top 5 hits. Retry with
  // just the main title (+ author) when the full query misses.
  if (mainTitle && mainTitle !== title) {
    queries.push(searchAuthor ? `${mainTitle} ${searchAuthor}` : mainTitle);
  }

  let searchHits: HardcoverSearchHit[] = [];
  for (const query of queries) {
    try {
      searchHits = await withRetry(() => searchBooks(cfg, query, 5));
    } catch (e) {
      return { kind: "error", message: e instanceof Error ? e.message : String(e) };
    }

    let pick: HardcoverSearchHit | undefined;
    if (author) pick = searchHits.find((h) => authorsMatch(h.authors, author));
    if (!pick) pick = searchHits[0];
    const hit = pick && titlesPlausible(title, pick.title) ? pick : null;
    if (hit) return { kind: "match", hit, searchHits };
  }

  // A successful search that matched nothing is a real answer, not a failure.
  return { kind: "none", searchHits };
}

/**
 * Classify a matched book robustly. Page counts vary across Hardcover editions
 * (an omnibus or anniversary edition can inflate a 32-page picture book to 60+),
 * so we take the *smallest* reported page count among same-title editions — the
 * most reliable picture-book signal. Falls back to the single-hit genre/tag
 * heuristic when no edition reports pages.
 */
function isPictureBookFromHits(hits: HardcoverSearchHit[], chosen: HardcoverSearchHit): boolean {
  const wantTitle = normTitle(chosen.title);
  const pages = hits
    .filter((h) => normTitle(h.title) === wantTitle)
    .map((h) => h.pages)
    .filter((p): p is number => p != null && p > 0);
  if (pages.length) return Math.min(...pages) <= PICTURE_BOOK_MAX_PAGES;
  return classifyPictureBook(chosen);
}

/**
 * Snapshot current checkouts + holds into the two Hardcover history lists,
 * splitting picture books from everything else. Idempotent: a book already in
 * either list is left alone, so this is safe to run daily from cron.
 *
 * It also prunes the topup queue (`cfg.hardcoverListId`): once a book has been
 * *checked out*, it's removed from the queue so the queue stays "books not yet
 * read." Books merely on hold are left in the queue (still in-flight) — which is
 * also why topup's hold-counting needs no change. Reading status is never touched.
 *
 * @param cfg            Authenticated config (caller runs ensureAuth first)
 * @param pictureListId  Hardcover list id for picture books
 * @param booksListId    Hardcover list id for all other books
 * @param opts.dryRun    Classify and report without writing to Hardcover
 * @param onProgress     Optional progress callback
 */
export async function syncHistory(
  cfg: Config,
  pictureListId: number,
  booksListId: number,
  opts: { dryRun?: boolean } = {},
  onProgress?: (msg: string) => void,
): Promise<HistorySyncResult> {
  const log = onProgress ?? ((_: string) => {});

  // Prune the topup queue, but never the history lists themselves.
  const queueListId = cfg.hardcoverListId;
  const canPrune =
    queueListId != null && queueListId !== pictureListId && queueListId !== booksListId;

  const me = await getCurrentUser(cfg);
  // Every household card, not just the primary: history is a record of what
  // passed through the house, and the queue prune has to fire for a book picked
  // up on someone else's card just as it does for one picked up on this one.
  //
  // The two library reads share one browser tab per card and would trample each
  // other; they're safe to start together only because the session serialises
  // them internally (see `withPage` in polaris.ts). Overlapping them with the
  // three Hardcover fetches is the real win here and costs nothing.
  const [checkoutGroups, holdGroups, pictureMembers, bookMembers, queueMembers] =
    await Promise.all([
      getCheckoutsAllCards(cfg),
      getHoldsAllCards(cfg),
      getListBooks(cfg, pictureListId, me.id),
      getListBooks(cfg, booksListId, me.id),
      canPrune ? getListBooks(cfg, queueListId!, me.id) : Promise.resolve([]),
    ]);
  const checkouts = flattenCards(checkoutGroups);
  const holds = flattenCards(holdGroups);

  // Dedupe against everything already recorded, by both book_id and title.
  const seenBookIds = new Set<number>();
  const seenTitles = new Set<string>();
  for (const b of [...pictureMembers, ...bookMembers]) {
    seenBookIds.add(b.bookId);
    seenTitles.add(normTitle(b.title));
  }

  // Index the queue so checked-out books can be located and removed.
  const queueByBookId = new Map<number, number>(); // book_id -> list_books entry id
  const queueByTitle = new Map<string, number>();   // normalized title -> entry id
  for (const b of queueMembers) {
    queueByBookId.set(b.bookId, b.entryId);
    const n = normTitle(b.title);
    if (n && !queueByTitle.has(n)) queueByTitle.set(n, b.entryId);
  }

  // Exact normalized-title match first, then word-boundary prefix match via
  // `titlesPlausible` — mirrors topup.ts so subtitle/punctuation drift never
  // leaves a checked-out book stuck in the queue.
  function findQueueEntryByTitle(rawTitle: string, norm: string): number | undefined {
    const exact = queueByTitle.get(norm);
    if (exact != null) return exact;
    for (const [qNorm, entryId] of queueByTitle) {
      if (titlesPlausible(rawTitle, qNorm)) return entryId;
    }
    return undefined;
  }

  // Collapse checkouts + holds to distinct book-type titles, keeping the catalog
  // format-group id (for the detail lookup) and whether it's currently checked out.
  const candidates = new Map<
    string,
    { title: string; formatGroupId: string | null; checkedOut: boolean; callNumber?: string; bookItem: boolean }
  >();
  let skippedNonBook = 0;
  const addItem = (
    resource: { id?: string; title?: string; materialType?: string; callNumber?: string } | undefined,
    checkedOut: boolean,
    vendor?: string,
  ) => {
    const title = resource?.title ?? "";
    if (!title) return;
    const norm = normTitle(title);
    if (!norm) return;
    const bookItem = isBookItem(resource?.materialType, vendor, resource?.callNumber);
    if (!bookItem) {
      // Non-books never belong in the history lists, *except* Polaris
      // occasionally mis-tags a real book's format icon (e.g. "Electronic
      // Resources" on a physical picture book). If it's checked out and
      // already in our Hardcover queue, keep it only for queue pruning so it
      // doesn't get re-requested after return.
      const inQueue = checkedOut && canPrune && findQueueEntryByTitle(title, norm) != null;
      if (!inQueue) {
        skippedNonBook++;
        return;
      }
    }
    const formatGroupId = resource?.id ?? null;
    // PowerPAC prints the call number straight into the Items Out grid, so for
    // anything checked out we get the classifier's strongest signal without the
    // per-title detail fetch Vega forced. Holds don't carry one and fall back.
    const existing = candidates.get(norm);
    if (!existing) {
      const entry: {
        title: string;
        formatGroupId: string | null;
        checkedOut: boolean;
        callNumber?: string;
        bookItem: boolean;
      } = { title, formatGroupId, checkedOut, bookItem };
      if (resource?.callNumber) entry.callNumber = resource.callNumber;
      candidates.set(norm, entry);
    } else {
      if (!existing.formatGroupId && formatGroupId) existing.formatGroupId = formatGroupId;
      if (!existing.callNumber && resource?.callNumber) existing.callNumber = resource.callNumber;
      if (checkedOut) existing.checkedOut = true;
      if (bookItem) existing.bookItem = true;
    }
  };
  for (const it of checkouts) addItem(it.resource, true, it.vendor);
  for (const it of holds) addItem(it.resource, false, it.vendor);

  const result: HistorySyncResult = {
    scanned: [...candidates.values()].filter((c) => c.bookItem).length,
    skippedNonBook,
    addedPicture: [],
    addedOther: [],
    alreadyTracked: 0,
    unmatched: [],
    undetermined: [],
    prunedFromQueue: [],
  };

  for (const [norm, { title: catalogTitle, formatGroupId, checkedOut, callNumber, bookItem }] of candidates) {
    const alreadyInHistory = seenTitles.has(norm);
    const wantPrune = checkedOut && canPrune;

    // Resolve a Hardcover match when we need it — to add to history, and/or to
    // prune by book id. Pull catalog detail first: it gives the author (for a
    // far better search match) and the shelf call number (authoritative for the
    // picture-vs-other split). Then match by ISBN, else title + author.
    let hit: HardcoverSearchHit | null = null;
    let searchHits: HardcoverSearchHit[] = [];
    let callNumbers: string[] = [];
    let extents: string[] = [];
    let title = catalogTitle;
    let resolveFailed = false;
    if ((bookItem && !alreadyInHistory) || wantPrune) {
      const detail = formatGroupId ? await getItemDetail(cfg, formatGroupId) : null;
      const author = detail?.author ?? "";
      callNumbers = callNumber ? [callNumber] : (detail?.callNumbers ?? []);
      extents = detail?.physicalDescriptions ?? [];
      if (detail?.title) title = detail.title;
      log(`Matching: ${title}${author ? ` — ${author}` : ""}`);
      const res = await resolveHit(cfg, detail?.isbn ?? null, title, author);
      if (res.kind === "error") {
        resolveFailed = true;
        log(`  ! Hardcover lookup failed — leaving for the next run (${res.message})`);
      } else if (res.kind === "match") {
        hit = res.hit;
        searchHits = res.searchHits;
      } else {
        searchHits = res.searchHits;
      }
    }

    // Remove from the queue once a book has been checked out (located by book id,
    // falling back to title). Runs even for books already in history.
    if (wantPrune) {
      const entryId =
        (hit && queueByBookId.get(hit.id)) ?? findQueueEntryByTitle(title, norm);
      if (entryId != null) {
        const label = hit?.title ?? title;
        if (opts.dryRun) {
          result.prunedFromQueue.push(label);
          log(`  ⤴ would remove from queue: "${label}"`);
        } else {
          const ok = await removeBookFromList(cfg, entryId).then(() => true).catch(() => false);
          if (ok) {
            result.prunedFromQueue.push(label);
            log(`  ⤴ removed from queue: "${label}"`);
            await new Promise((r) => setTimeout(r, 120));
          }
        }
        // Don't target this entry again this run.
        for (const [k, v] of queueByBookId) if (v === entryId) queueByBookId.delete(k);
        for (const [k, v] of queueByTitle) if (v === entryId) queueByTitle.delete(k);
      }
    }

    // Non-book items kept solely for queue pruning don't get added to history.
    if (!bookItem) {
      skippedNonBook++;
      result.skippedNonBook = skippedNonBook;
      continue;
    }

    // History add (skip if already recorded).
    if (alreadyInHistory) {
      result.alreadyTracked++;
      continue;
    }
    // Record nothing when we couldn't reach a verdict — it stays absent from
    // history so the next run picks it up, and it's reported separately so the
    // gap is visible rather than silent.
    if (resolveFailed) {
      result.undetermined.push(title);
      continue;
    }
    if (!hit) {
      result.unmatched.push(title);
      continue;
    }
    if (seenBookIds.has(hit.id)) {
      result.alreadyTracked++;
      continue;
    }

    // Classify, preferring the library's own cataloguing over Hardcover's.
    // Order matters: the call number states where the librarian shelved it, so
    // a non-juvenile shelf settles the question before the extent string can
    // mistake an unpaged adult art book for a picture book. Hardcover is last
    // because its data is the least trustworthy of the three.
    const byCallNumber = callNumberIsPicture(callNumbers);
    const byExtent = extentIsPicture(extents);
    let isPicture: boolean;
    let why: string;
    if (byCallNumber !== null) {
      isPicture = byCallNumber;
      why = callNumbers[0] ?? "call#";
    } else if (byExtent !== null) {
      isPicture = byExtent;
      why = extents[0] ?? "extent";
    } else if (hit.pages != null) {
      isPicture = hit.pages > 0 && hit.pages <= PICTURE_BOOK_MAX_PAGES;
      why = `hardcover ${hit.pages}p`;
    } else {
      if (!searchHits.length) searchHits = await searchBooks(cfg, hit.title, 5).catch(() => []);
      isPicture = isPictureBookFromHits(searchHits.length ? searchHits : [hit], hit);
      why = "no page data";
    }
    const targetList = isPicture ? pictureListId : booksListId;
    const bucket = isPicture ? result.addedPicture : result.addedOther;
    const pagesNote = ` [${why}]`;

    // Record locally up front so a duplicate later in this run is skipped.
    seenBookIds.add(hit.id);
    seenTitles.add(norm);

    if (opts.dryRun) {
      bucket.push(hit.title);
      log(`  → ${isPicture ? "picture" : "other"}${pagesNote}: "${hit.title}" (would add)`);
      continue;
    }

    const entryId = await addBookToList(cfg, targetList, hit.id).catch(() => null);
    if (entryId === null) {
      // Already in the list under a different title we didn't catch — count it.
      result.alreadyTracked++;
      continue;
    }
    bucket.push(hit.title);
    log(`  → ${isPicture ? "picture" : "other"}${pagesNote}: "${hit.title}"`);
    // Light rate limit so we're a polite Hardcover client.
    await new Promise((r) => setTimeout(r, 120));
  }

  return result;
}
