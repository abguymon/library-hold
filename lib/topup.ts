import { type Config } from "./config.js";
import {
  holdLimit,
  getHolds,
  getHoldsAllCards,
  getCheckoutsAllCards,
  flattenCards,
  search,
  placeHold,
  authorStr,
  FORMAT_IDS,
} from "./polaris.js";
import {
  getCurrentUser,
  getListBooks,
  STATUS_READ,
  STATUS_DNF,
  STATUS_IGNORED,
  type HardcoverListBook,
} from "./hardcover.js";

export interface TopupResult {
  /** Books in the Hardcover queue that are still active (not Read/DNF/Ignored). */
  queueSize: number;
  /** Queue books already on hold on any household card. */
  queueOnHold: number;
  /** Queue books already checked out on any household card (skipped, not counted). */
  queueCheckedOut: number;
  target: number;
  /** Titles held — or, when `dryRun` is set, the titles that would have been. */
  placed: string[];
  /** Subset of `placed` that came from the newest end of the queue. */
  placedFromNewest: string[];
  /** How many of this run's placements were reserved for the newest end. */
  mix: number;
  notFound: string[];
  /** Holds on the primary card only — the hold limit is per patron. */
  totalHolds: number;
  limit: number;
  /** True when no hold was actually placed (preview only). */
  dryRun: boolean;
}

/**
 * Top up library holds from the Hardcover queue.
 *
 * Flow:
 *  1. Fetch the configured Hardcover list, annotated with each book's
 *     reading status for the current user. Drop books marked Read, DNF,
 *     or Ignored — those are "done" and shouldn't be re-requested.
 *  2. Fetch current holds and checkouts across *every* household card and
 *     figure out which queue books are already accounted for (by title match).
 *     Reading every card matters: a book picked up on another card leaves no
 *     trace on the primary one, and re-requesting it is the whole failure mode.
 *  3. Place holds for queue books not yet held, up to `target` active
 *     queue-derived holds and capped by the library's hold limit.
 *
 * The Hardcover queue is the source of truth — to retire a book, mark it
 * Read in Hardcover or remove it from the list.
 *
 * @param cfg       Authenticated config (caller must call ensureAuth first)
 * @param target    Desired number of queue-derived holds at once (default 10)
 * @param pickup    Pickup location id override
 * @param opts      `dryRun` resolves each candidate against the catalog exactly
 *                  as a real run would, but stops short of placing the hold —
 *                  so the preview shows the same matches, and the same misses,
 *                  the real run would produce.
 *                  `mix` reserves that many of the run's placements for the
 *                  newest end of the queue — see the two-pass loop below.
 * @param onProgress Optional progress callback (CLI prints these; web ignores)
 */
export async function runTopup(
  cfg: Config,
  target = 10,
  pickup?: string,
  opts: { dryRun?: boolean; mix?: number } = {},
  onProgress?: (msg: string) => void,
): Promise<TopupResult> {
  const log = onProgress ?? ((_: string) => {});
  const dryRun = opts.dryRun ?? false;
  const mix = Math.max(0, opts.mix ?? cfg.topupMix ?? 0);

  if (!cfg.hardcoverToken) {
    throw new Error(
      "Hardcover not configured. Run `library-hold hardcover login` to add your token.",
    );
  }
  if (!cfg.hardcoverListId) {
    throw new Error(
      "Hardcover list not configured. Run `library-hold hardcover list <name>` to pick one.",
    );
  }

  const me = await getCurrentUser(cfg);
  // The library reads are sequential on purpose. Every one of them drives the
  // *same* cached Playwright page — `primarySession` hands out one tab per card
  // — so running them under `Promise.all` fired three concurrent `page.goto`
  // calls at one tab. Measured 2026-09-15: they aborted each other's
  // navigations (the `net::ERR_ABORTED` that killed the 05:00 history sync's
  // sibling code path), and worse, a grid scrape could read whichever page won
  // the race — which is how ten titles that were merely *on hold* got reported
  // as "checked out on card primary" and, once that miscount fed back in, how
  // topup re-requested books it already held.
  //
  // Only the Hardcover fetch is safe to overlap: it's plain HTTP, no browser.
  const queuePromise = getListBooks(cfg, cfg.hardcoverListId, me.id);
  const holdGroups = await getHoldsAllCards(cfg);
  const checkoutGroups = await getCheckoutsAllCards(cfg);
  const queueAll = await queuePromise;

  const holds = flattenCards(holdGroups);
  const checkouts = flattenCards(checkoutGroups);
  // The primary card is always the first group, so reuse it rather than paying
  // for a second read of the same grid.
  const primaryHolds = holdGroups[0]?.items ?? [];

  // Capacity is per patron, so it's measured on the card we place holds on —
  // unlike the "already have it" checks below, which span the household.
  const limit = holdLimit(cfg);
  const totalHolds = primaryHolds.length;

  // Active queue = list members the user hasn't already finished or rejected.
  // Null status (not on shelves) and Want-to-Read / Currently-Reading / Paused are all in play.
  const RETIRED = new Set<number>([STATUS_READ, STATUS_DNF, STATUS_IGNORED]);
  const queue = queueAll.filter(
    (b) => b.userBookStatus === null || !RETIRED.has(b.userBookStatus),
  );

  // Identify queue books already on hold (counts toward the target) or already
  // checked out (must be skipped so we don't re-request a book in hand), on any
  // card. The catalog often appends subtitles, so match by "either title starts
  // with the other" instead of strict equality.
  //
  // The separator it appends the subtitle after is frequently *not* a space,
  // and the queue title often ends in punctuation of its own: "Once a Mouse..."
  // is catalogued as "Once a mouse-- : a fable cut in wood". A plain
  // `startsWith(title + " ")` test saw neither the hold nor the checkout, so
  // topup re-requested that title every morning for a week (Aug 26 - Sep 2).
  // Hence: treat every separator as whitespace, so the two cataloguing styles
  // collapse to the same string, then accept any non-alphanumeric boundary
  // rather than a space specifically.
  //
  // Stripping only *trailing* separators wasn't enough. Measured 2026-09-15:
  // the catalog spaces its subtitle colon ("As Edward imagined : a story of\u2026")
  // where Hardcover doesn't ("As Edward Imagined: A Story of\u2026"), so the two
  // diverged mid-string and neither was a prefix of the other. Same class of
  // miss for "&" vs "and" ("Here & there" / "Here and There"). Both titles were
  // on hold and topup re-requested them every morning.
  //
  // The asymmetry is deliberate. A false positive here only skips a request,
  // which the next run retries; a false negative places a duplicate hold on a
  // book already in the house, which additionally blocks renewal of the copy
  // on loan.
  const normalizeTitle = (s: string): string =>
    s
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .replace(/&/g, " and ")
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/[\s.:;,/\-\u2013\u2014¡¿]+/g, " ")
      .trim();

  const heldTitles = holds
    .map((h) => ({ title: normalizeTitle(h.resource?.title ?? ""), card: h.card }))
    .filter((t) => t.title);
  const checkedOutTitles = checkouts
    .map((c) => ({ title: normalizeTitle(c.resource?.title ?? ""), card: c.card }))
    .filter((t) => t.title);

  // Exact second line of defence, checked after the catalog search resolves a
  // candidate to a BibID. Title matching has to bridge two cataloguing styles
  // and will keep finding new ways to miss; a BibID is the same integer on both
  // sides. This is what actually guarantees we never re-request something the
  // household already has, whatever the titles look like.
  const heldBibIds = new Set(
    [...holds, ...checkouts]
      .map((h) => h.resource?.id)
      .filter((id): id is string => !!id),
  );

  // `long` extends `short` only when the shared prefix ends on a word or
  // subtitle boundary -- otherwise "Ice" would swallow "Iceberg".
  function extendsTitle(long: string, short: string): boolean {
    if (!short || !long.startsWith(short)) return false;
    return /[^a-z0-9]/.test(long.charAt(short.length));
  }

  function titlesMatch(catalogTitle: string, queueTitle: string): boolean {
    if (catalogTitle === queueTitle) return true;
    return extendsTitle(catalogTitle, queueTitle) || extendsTitle(queueTitle, catalogTitle);
  }

  const heldQueueBookIds = new Set<number>();
  const checkedOutQueueBookIds = new Set<number>();
  for (const qb of queue) {
    const qbTitleLower = normalizeTitle(qb.title);
    if (heldTitles.some((t) => titlesMatch(t.title, qbTitleLower))) {
      heldQueueBookIds.add(qb.bookId);
    }
    const out = checkedOutTitles.find((t) => titlesMatch(t.title, qbTitleLower));
    if (out) {
      checkedOutQueueBookIds.add(qb.bookId);
      // Naming the card makes the "why didn't it request X?" question
      // answerable from the cron log alone.
      log(`Skipping "${qb.title}" — checked out on card "${out.card}"`);
    }
  }

  const queueOnHold = heldQueueBookIds.size;
  const queueCheckedOut = checkedOutQueueBookIds.size;
  const gap = Math.max(0, target - queueOnHold);
  const headroom = limit - totalHolds;
  const toPlace = Math.min(gap, headroom);

  if (toPlace <= 0) {
    return {
      queueSize: queue.length,
      queueOnHold,
      queueCheckedOut,
      target,
      placed: [],
      placedFromNewest: [],
      mix,
      notFound: [],
      totalHolds,
      limit,
      dryRun,
    };
  }

  const candidates: HardcoverListBook[] = queue.filter(
    (b) => !heldQueueBookIds.has(b.bookId) && !checkedOutQueueBookIds.has(b.bookId),
  );
  const placed: string[] = [];
  const placedFromNewest: string[] = [];
  const notFound: string[] = [];
  const attempted = new Set<number>();

  // The search API returns fuzzy results — we need to confirm the first
  // significant word of our query appears as the first significant word of the
  // result title before placing a hold.
  const STOP = new Set([
    "a","an","the","of","and","in","on","at","to","for","by","with",
  ]);
  const firstSignificant = (s: string): string =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9 ]/g, "")
      .split(/\s+/)
      .find((w) => w.length > 1 && !STOP.has(w)) ?? "";

  // Surname, used to confirm a title match is really the same book. The catalog
  // writes "Surname, Given, 1900-1980" while Hardcover writes "Given Surname",
  // so taking the last token works for one form and gets the other backwards —
  // split on the comma first when there is one.
  const surname = (s: string): string => {
    const clean = s.toLowerCase().replace(/\d{4}\s*-\s*\d{0,4}/g, "").trim();
    if (!clean) return "";
    const comma = clean.indexOf(",");
    const part = comma >= 0 ? clean.slice(0, comma) : clean;
    const tokens = part
      .replace(/[^a-z' ]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 1);
    return tokens[tokens.length - 1] ?? "";
  };

  // One candidate: resolve it against the catalog and, unless this is a dry
  // run, hold it. Records into `placed` / `notFound`; never throws.
  async function tryPlace(book: HardcoverListBook): Promise<void> {
    log(`Searching: ${book.title}`);
    let results: Awaited<ReturnType<typeof search>>;
    try {
      // Include author's last name in the query to disambiguate common titles.
      const authorWords = book.author.split(/\s+/).filter((w) => w.length > 1);
      const authorLast = authorWords[authorWords.length - 1] ?? "";
      const query = authorLast ? `${book.title} ${authorLast}` : book.title;
      // Narrow to books. Unfiltered, PowerPAC will rank a Tonie audio figurine
      // above the picture book of the same name, and the hold then fails at
      // submit time with an unhelpful material-type error.
      results = await search(cfg, query, FORMAT_IDS["book"]);
    } catch {
      notFound.push(book.title);
      return;
    }

    if (!results.length) {
      notFound.push(book.title);
      return;
    }

    const queryFirst = firstSignificant(book.title);
    const titleMatches = results.filter((r) => {
      if (!r.title) return false;
      const resultFirst = firstSignificant(r.title);
      return queryFirst !== "" && resultFirst === queryFirst;
    });

    if (!titleMatches.length) {
      log("  No matching title found (catalog may not have it)");
      notFound.push(book.title);
      return;
    }

    // Sharing a first significant word is far too weak on its own: the queue's
    // "Eloise" (Kay Thompson) matched the catalog's "Eloise skates!" (Lisa
    // McClatchy) and a hold went out on the wrong book. Confirm the author too.
    const wantSurname = surname(book.author);
    const byAuthor = titleMatches.find((r) => {
      const got = surname(authorStr(r.primaryAgent));
      return wantSurname !== "" && got !== "" && got === wantSurname;
    });
    // Fall back to the title-only pick only when the author check was
    // *impossible* — never when it was possible and disagreed.
    const canFallBack =
      wantSurname === "" || !titleMatches.some((r) => surname(authorStr(r.primaryAgent)) !== "");
    const top = byAuthor ?? (canFallBack ? titleMatches[0] : undefined);

    if (!top) {
      const got = titleMatches
        .map((r) => authorStr(r.primaryAgent))
        .filter(Boolean)
        .join(", ");
      log(`  Title matched but author didn't (wanted ${book.author}, catalog has ${got}) — skipping`);
      notFound.push(book.title);
      return;
    }

    log(`  Found: ${top.title ?? book.title}`);

    // The title check upstream said this book wasn't held; the BibID says
    // otherwise, so the titles disagree in some new way. Trust the BibID —
    // placing the hold would be a no-op that `placeHold` cannot distinguish
    // from a real placement, and would report a phantom success.
    if (top.id && heldBibIds.has(top.id)) {
      log(`  Already held or checked out in the household (bib ${top.id}) — skipping`);
      return;
    }

    if (dryRun) {
      log("  Would place hold (dry run)");
      placed.push(book.title);
      return;
    }
    const ok = await placeHold(cfg, top.id, pickup, top.title);
    if (ok) {
      placed.push(book.title);
    } else {
      notFound.push(book.title);
    }
  }

  // Hardcover ignores list position and orders by insertion, so the queue is
  // strictly append-only: anything added today sorts behind everything already
  // there. Draining it front-first means a long seeded backlog (the ~380
  // Caldecott titles) starves every later addition for years.
  //
  // So run two passes over the same candidates in opposite directions. The
  // first reserves `mix` of this run's placements for the newest end — the
  // books most recently added, which are also the ones most likely still in
  // print and on the shelf. The second fills the remainder from the front,
  // preserving the chronological walk through the backlog. `attempted` keeps
  // the second pass from re-searching what the first already tried, and any
  // shortfall in the first pass simply falls through to the second.
  //
  // The first pass is bounded: a catalog miss costs a search, and if the newest
  // titles simply aren't at this library an unbounded pass would walk the whole
  // queue backwards, spending hundreds of searches and leaving nothing for the
  // second pass. Cap it at a window and let the shortfall fall through.
  const mixTarget = Math.min(mix, toPlace);
  const mixWindow = mixTarget * 8;
  let examined = 0;
  for (const book of [...candidates].reverse()) {
    if (placed.length >= mixTarget || examined >= mixWindow) break;
    examined++;
    attempted.add(book.bookId);
    await tryPlace(book);
  }
  if (placed.length < mixTarget) {
    log(
      `Newest-end pass placed ${placed.length}/${mixTarget} from the last ` +
      `${examined} queue entries; filling the rest from the front.`,
    );
  }
  // This pass runs first, so everything held so far came from the newest end.
  placedFromNewest.push(...placed);
  for (const book of candidates) {
    if (placed.length >= toPlace) break;
    if (attempted.has(book.bookId)) continue;
    await tryPlace(book);
  }

  return {
    queueSize: queue.length,
    queueOnHold,
    queueCheckedOut,
    target,
    placed,
    placedFromNewest,
    mix,
    notFound,
    totalHolds,
    limit,
    dryRun,
  };
}
