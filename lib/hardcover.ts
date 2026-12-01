import type { Config } from "./config.js";

// ---------------------------------------------------------------------------
// Hardcover GraphQL client
//
// Docs: https://docs.hardcover.app/api/graphql/
// Endpoint: https://api.hardcover.app/v1/graphql
// Auth: Bearer token (grab from https://hardcover.app/account/api)
// ---------------------------------------------------------------------------

export const HARDCOVER_URL = "https://api.hardcover.app/v1/graphql";

/**
 * Normalize a token string: trim whitespace and strip a leading "Bearer "
 * if present. The hardcover.app/account/api page displays the value with the
 * "Bearer " prefix included, so users routinely paste it that way.
 */
export function normalizeToken(token: string): string {
  return token.trim().replace(/^Bearer\s+/i, "");
}

export class HardcoverError extends Error {
  constructor(public readonly errors: ReadonlyArray<{ message: string }>, message: string) {
    super(message);
    this.name = "HardcoverError";
  }
}

interface GraphQLResponse<T> {
  data?: T;
  errors?: Array<{ message: string }>;
}

// ---------------------------------------------------------------------------
// Rate limiting
//
// `history sync` issues two Hardcover lookups per catalog title in a tight
// loop, which reliably trips the server's limiter: before this existed the
// nightly run averaged more than two `HTTP 429: Throttled` failures, and each
// one silently dropped that title. Dropping a title isn't cosmetic — the queue
// prune only fires for books checked out *at the moment a sync runs*, so a
// title thrown away today and returned before the next clean run is never
// pruned and never recorded.
//
// Two independent mechanisms, because they solve different halves:
//   - `pace()` spaces requests out so the limiter is usually never hit.
//   - the retry loop recovers when it is hit anyway (another client sharing the
//     token, a burst, a tightened server-side limit).
// ---------------------------------------------------------------------------

const MIN_REQUEST_INTERVAL_MS = Number(process.env.HARDCOVER_MIN_INTERVAL_MS ?? 250);
const MAX_RETRIES = Number(process.env.HARDCOVER_MAX_RETRIES ?? 4);
const BACKOFF_BASE_MS = 1_000;
const BACKOFF_CAP_MS = 30_000;
// A `Retry-After` longer than this means the *daily* quota is gone, not that we
// burst too fast: Hardcover answers a tier-quota 429 with the seconds left until
// the 00:00 UTC reset, which is up to 24h. Sleeping that out inside a cron run is
// worse than failing — the container sat for 13h holding a III Vega bearer that
// expired under it (so it woke and died on a 401 anyway), and it woke exactly at
// the reset to drain the new day's quota, which starved the next morning's run
// into the same 13h sleep. Fail fast instead; the next scheduled run retries.
const RETRY_AFTER_CAP_MS = 60_000;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * Reserve the next send slot, so N concurrent callers queue up behind each
 * other rather than all firing at once. Advancing `nextSlot` before awaiting is
 * what makes this safe under concurrency — each caller claims a distinct slot
 * synchronously, then sleeps until it comes up.
 */
let nextSlot = 0;
async function pace(): Promise<void> {
  if (!(MIN_REQUEST_INTERVAL_MS > 0)) return;
  const now = Date.now();
  const slot = Math.max(now, nextSlot);
  nextSlot = slot + MIN_REQUEST_INTERVAL_MS;
  if (slot > now) await sleep(slot - now);
}

/** 429 and 5xx are worth another go; 4xx (bad query, bad token) never is. */
function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

/** `Retry-After` is either delta-seconds or an HTTP date. Honour both. */
function retryAfterMs(res: Response): number | undefined {
  const raw = res.headers.get("retry-after");
  if (!raw) return undefined;
  const secs = Number(raw);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1_000);
  const at = Date.parse(raw);
  if (!Number.isNaN(at)) return Math.max(0, at - Date.now());
  return undefined;
}

/** Exponential backoff with jitter, so retries don't re-collide in lockstep. */
function backoffMs(attempt: number): number {
  const capped = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** attempt);
  return capped / 2 + Math.random() * (capped / 2);
}

async function gql<T>(
  cfg: Config,
  query: string,
  variables?: Record<string, unknown>,
): Promise<T> {
  const token = cfg.hardcoverToken;
  if (!token) {
    throw new Error("Not logged in to Hardcover. Run `library-hold hardcover login` first.");
  }

  for (let attempt = 0; ; attempt++) {
    await pace();

    let res: Response;
    try {
      res = await fetch(HARDCOVER_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${normalizeToken(token)}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query, variables: variables ?? {} }),
      });
    } catch (e) {
      // Transport-level failure (DNS, reset, timeout) — retryable.
      if (attempt >= MAX_RETRIES) throw e;
      const wait = backoffMs(attempt);
      console.error(
        `  Hardcover request failed (${e instanceof Error ? e.message : String(e)}); ` +
          `retrying in ${Math.round(wait / 1000)}s`,
      );
      await sleep(wait);
      continue;
    }

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const err = new Error(`Hardcover API HTTP ${res.status}: ${body.slice(0, 500)}`);
      if (!isRetryableStatus(res.status) || attempt >= MAX_RETRIES) throw err;
      const after = retryAfterMs(res);
      if (after !== undefined && after > RETRY_AFTER_CAP_MS) {
        throw new Error(
          `Hardcover API HTTP ${res.status}: quota exhausted, not retryable within this run ` +
            `(server asks for ${Math.round(after / 1000)}s, ~${(after / 3_600_000).toFixed(1)}h). ` +
            `${body.slice(0, 300)}`,
        );
      }
      const wait = after ?? backoffMs(attempt);
      console.error(
        `  Hardcover HTTP ${res.status}; retrying in ${Math.round(wait / 1000)}s ` +
          `(attempt ${attempt + 1}/${MAX_RETRIES})`,
      );
      await sleep(wait);
      continue;
    }

    // A 200 with a GraphQL `errors` array is a semantic failure (bad field,
    // rejected operator) — deterministic, so retrying only wastes quota.
    const json = (await res.json()) as GraphQLResponse<T>;
    if (json.errors?.length) {
      throw new HardcoverError(json.errors, json.errors.map((e) => e.message).join("; "));
    }
    if (json.data === undefined) {
      throw new Error("Hardcover API returned no data and no errors");
    }
    return json.data;
  }
}

// ---------------------------------------------------------------------------
// Me
// ---------------------------------------------------------------------------

export interface HardcoverUser {
  id: number;
  username: string;
}

export async function getCurrentUser(cfg: Config): Promise<HardcoverUser> {
  const data = await gql<{ me: HardcoverUser[] }>(
    cfg,
    `query Me { me { id username } }`,
  );
  const user = data.me[0];
  if (!user) {
    throw new Error("Hardcover `me` returned no user — your token may be invalid.");
  }
  return user;
}

// ---------------------------------------------------------------------------
// Lists
// ---------------------------------------------------------------------------

export interface HardcoverList {
  id: number;
  name: string;
  booksCount: number;
}

interface ListRow {
  id: number;
  name: string;
  books_count: number;
}

function toList(row: ListRow): HardcoverList {
  return { id: row.id, name: row.name, booksCount: row.books_count };
}

export async function listUserLists(cfg: Config, userId: number): Promise<HardcoverList[]> {
  const data = await gql<{ lists: ListRow[] }>(
    cfg,
    `query MyLists($userId: Int!) {
       lists(
         where: {user_id: {_eq: $userId}}
         order_by: {updated_at: desc_nulls_last}
       ) { id name books_count }
     }`,
    { userId },
  );
  return data.lists.map(toList);
}

/**
 * Find a list by name (case-insensitive, exact). Hardcover's server now
 * rejects `_ilike`, so we fetch the user's lists and match client-side.
 */
export async function findListByName(
  cfg: Config,
  userId: number,
  name: string,
): Promise<HardcoverList | null> {
  const target = name.trim().toLowerCase();
  const lists = await listUserLists(cfg, userId);
  return lists.find((l) => l.name.trim().toLowerCase() === target) ?? null;
}

export async function createList(
  cfg: Config,
  name: string,
  description?: string,
): Promise<HardcoverList> {
  const data = await gql<{
    insert_list: { id: number; list: { id: number; name: string; books_count: number } | null };
  }>(
    cfg,
    `mutation CreateList($name: String!, $description: String) {
       insert_list(object: {name: $name, description: $description, privacy_setting_id: 3}) {
         id
         list { id name books_count }
       }
     }`,
    { name, description: description ?? null },
  );
  const list = data.insert_list.list;
  if (!list) throw new Error("Hardcover insert_list returned no list");
  return toList({ id: list.id, name: list.name, books_count: list.books_count });
}

// ---------------------------------------------------------------------------
// Books in a list
// ---------------------------------------------------------------------------

/**
 * Hardcover reading statuses (status_id values).
 * Topup uses these to skip books the user has already finished or rejected.
 */
export const STATUS_WANT_TO_READ = 1;
export const STATUS_CURRENTLY_READING = 2;
export const STATUS_READ = 3;
export const STATUS_PAUSED = 4;
export const STATUS_DNF = 5;
export const STATUS_IGNORED = 6;

export interface HardcoverListBook {
  /** list_books row id — pass to removeBookFromList */
  entryId: number;
  bookId: number;
  title: string;
  author: string;
  /** Current user's reading status for this book (null = not on shelves). */
  userBookStatus: number | null;
}

interface ListBookRow {
  id: number;
  book_id: number;
  book: {
    title: string;
    contributions: Array<{ author: { name: string } | null }>;
    user_books: Array<{ status_id: number }>;
  };
}

/**
 * Fetch all books in a Hardcover list, annotated with the given user's
 * reading status for each book (so the caller can filter out Read/DNF/Ignored).
 */
export async function getListBooks(
  cfg: Config,
  listId: number,
  userId: number,
): Promise<HardcoverListBook[]> {
  // Paginate in case the list is large. Hardcover caps page size around 100.
  const PAGE = 100;
  const out: HardcoverListBook[] = [];
  let offset = 0;
  for (;;) {
    const data = await gql<{ list_books: ListBookRow[] }>(
      cfg,
      `query ListBooks($listId: Int!, $userId: Int!, $limit: Int!, $offset: Int!) {
         list_books(
           where: {list_id: {_eq: $listId}}
           order_by: {position: asc_nulls_last, id: asc}
           limit: $limit
           offset: $offset
         ) {
           id
           book_id
           book {
             title
             contributions(limit: 3) { author { name } }
             user_books(where: {user_id: {_eq: $userId}}, limit: 1) { status_id }
           }
         }
       }`,
      { listId, userId, limit: PAGE, offset },
    );
    for (const row of data.list_books) {
      out.push({
        entryId: row.id,
        bookId: row.book_id,
        title: row.book.title,
        author: row.book.contributions[0]?.author?.name ?? "",
        userBookStatus: row.book.user_books[0]?.status_id ?? null,
      });
    }
    if (data.list_books.length < PAGE) break;
    offset += PAGE;
  }
  return out;
}

export async function addBookToList(
  cfg: Config,
  listId: number,
  bookId: number,
): Promise<number | null> {
  try {
    const data = await gql<{ insert_list_book: { id: number | null } }>(
      cfg,
      `mutation AddBookToList($listId: Int!, $bookId: Int!) {
         insert_list_book(object: {list_id: $listId, book_id: $bookId}) { id }
       }`,
      { listId, bookId },
    );
    return data.insert_list_book.id;
  } catch (e) {
    // Duplicate-key or similar — surface as null so seed can report "already in list"
    if (e instanceof HardcoverError) return null;
    throw e;
  }
}

export async function removeBookFromList(cfg: Config, entryId: number): Promise<void> {
  await gql(
    cfg,
    `mutation RemoveBookFromList($id: Int!) {
       delete_list_book(id: $id) { id }
     }`,
    { id: entryId },
  );
}

// ---------------------------------------------------------------------------
// Book search & lookup (Hardcover `search` query — Typesense-backed)
//
// The server now rejects `_ilike` on the `books` table, so all title lookups
// go through `search`, which is fuzzier and returns rich per-hit metadata
// (pages, genres, tags) that we reuse for picture-book classification.
// ---------------------------------------------------------------------------

/** A single hit from the Hardcover `search` query, normalized. */
export interface HardcoverSearchHit {
  id: number;
  title: string;
  subtitle: string | null;
  authors: string[];
  pages: number | null;
  genres: string[];
  tags: string[];
  usersCount: number;
}

export interface HardcoverBookMatch {
  id: number;
  title: string;
  author: string;
  usersCount: number;
}

interface SearchDocument {
  id?: number | string;
  title?: string;
  subtitle?: string | null;
  author_names?: string[];
  pages?: number | null;
  genres?: string[];
  tags?: string[];
  users_count?: number | null;
}

/**
 * Search Hardcover's book index. Hits come back in the server's
 * relevance/popularity order; `perPage` caps how many are returned.
 */
export async function searchBooks(
  cfg: Config,
  query: string,
  perPage = 5,
): Promise<HardcoverSearchHit[]> {
  const data = await gql<{
    search: { results: { hits?: Array<{ document?: SearchDocument }> } } | null;
  }>(
    cfg,
    `query SearchBooks($q: String!, $perPage: Int!) {
       search(query: $q, query_type: "Book", per_page: $perPage, page: 1) {
         results
       }
     }`,
    { q: query, perPage },
  );
  const hits = data.search?.results?.hits ?? [];
  const out: HardcoverSearchHit[] = [];
  for (const h of hits) {
    const d = h.document ?? {};
    const id = typeof d.id === "string" ? parseInt(d.id, 10) : d.id;
    if (id == null || !Number.isFinite(id) || id <= 0) continue;
    out.push({
      id,
      title: d.title ?? "",
      subtitle: d.subtitle ?? null,
      authors: Array.isArray(d.author_names) ? d.author_names : [],
      pages: typeof d.pages === "number" ? d.pages : null,
      genres: Array.isArray(d.genres) ? d.genres : [],
      tags: Array.isArray(d.tags) ? d.tags : [],
      usersCount: typeof d.users_count === "number" ? d.users_count : 0,
    });
  }
  return out;
}

/**
 * Resolve a book by ISBN via the `editions` table — the most precise match we
 * can make (it pins the exact title, not a fuzzy guess). Page count is taken
 * from the book level (more reliable than a single edition, which is often
 * null), falling back to the edition's own count. Returns null if no edition
 * carries that ISBN.
 */
export async function lookupBookByIsbn(
  cfg: Config,
  isbn: string,
): Promise<HardcoverSearchHit | null> {
  const digits = isbn.replace(/[^0-9Xx]/g, "");
  const field = digits.length === 13 ? "isbn_13" : "isbn_10";
  const data = await gql<{
    editions: Array<{ pages: number | null; book: { id: number; title: string; pages: number | null } | null }>;
  }>(
    cfg,
    `query EditionByIsbn($isbn: String!) {
       editions(where: {${field}: {_eq: $isbn}}, limit: 1) {
         pages
         book { id title pages }
       }
     }`,
    { isbn: digits },
  );
  const e = data.editions[0];
  if (!e?.book) return null;
  return {
    id: e.book.id,
    title: e.book.title,
    subtitle: null,
    authors: [],
    pages: e.book.pages ?? e.pages ?? null,
    genres: [],
    tags: [],
    usersCount: 0,
  };
}

/**
 * Normalize a title for comparison: strip diacritics, lowercase, drop any
 * subtitle after a colon or semicolon (MARC uses both, e.g. "A story, a story ;
 * an African tale"), strip punctuation, collapse whitespace. Shared by the seed
 * and history paths.
 */
export function normalizeTitle(t: string): string {
  return t
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[:;]/)[0]!
    .replace(/&/g, " and ")            // "Me & Mama" == "Me and Mama"
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/^\s*(?:the|a|an)\s+/, " ") // drop a leading article ("The Egg Tree" == "Egg Tree")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Whether two titles plausibly refer to the same work — equal once normalized,
 * or one a leading-word prefix of the other. The guard that keeps a fuzzy search
 * from accepting an unrelated book when the wanted title simply isn't on Hardcover.
 */
export function titlesPlausible(a: string, b: string): boolean {
  const x = normalizeTitle(a);
  const y = normalizeTitle(b);
  if (!x || !y) return false;
  return x === y || x.startsWith(y + " ") || y.startsWith(x + " ");
}

/**
 * Extract the author's surname from either "Given Surname" (Hardcover) or
 * "Surname, Given, 1928-2018, author" (Polaris MARC). Splitting on the first
 * comma keeps "Haley, Gail E." from yielding "e" instead of "haley".
 */
function authorLastName(author: string): string {
  const clean = author
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\d{4}\s*-\s*\d{0,4}/g, "")
    .trim();
  if (!clean) return "";
  const comma = clean.indexOf(",");
  const part = comma >= 0 ? clean.slice(0, comma) : clean;
  const tokens = part
    .replace(/[^a-z' ]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1);
  return tokens[tokens.length - 1] ?? "";
}

export function authorsMatch(hitAuthors: string[], target: string): boolean {
  const targetLower = target
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
  const targetLast = authorLastName(target);
  return hitAuthors.some((a) => {
    const aLower = a
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
    return aLower.includes(targetLower) ||
      (targetLast.length > 2 && aLower.includes(targetLast));
  });
}

/**
 * Find a Hardcover book by title (and optionally author). Searches the index,
 * then keeps only hits whose title plausibly matches — Hardcover's fuzzy search
 * returns unrelated books for titles it doesn't have, and we must not accept
 * those. Among the plausible hits, prefers a creator match; otherwise the
 * highest-ranked. Returns null when nothing plausible comes back.
 *
 * @param opts.alsoBy  Additional creators that count as a match. Hardcover's
 *                     primary author is inconsistent for picture books — it may
 *                     credit the illustrator, a co-author, or (for translated
 *                     work) the translator. Pass the illustrator here so those
 *                     don't fall through to the ranked fallback.
 * @param opts.requireCreatorMatch
 *                     Never guess: return null unless a creator agrees. The
 *                     ranked fallback is only safe one book at a time, with a
 *                     human reading the result. `titlesPlausible` accepts a
 *                     prefix match, so across a few hundred short titles it
 *                     resolves "Making Art" to "Making Art in the Twenty-First
 *                     Century…", "Ice" to "Ice & Blood", and "The Mighty
 *                     Asparagus" to "The Mighty" — adult books that then sit in
 *                     a picture-book queue. Set this for bulk seeding and let
 *                     the misses be reported for manual `hardcover add`.
 */
export async function matchBookByTitle(
  cfg: Config,
  title: string,
  author?: string,
  opts: { alsoBy?: string[]; requireCreatorMatch?: boolean } = {},
): Promise<HardcoverBookMatch | null> {
  const query = author ? `${title} ${author}` : title;
  let hits = await searchBooks(cfg, query, 8);
  // Fall back to a title-only search if appending the author found nothing.
  if (!hits.length && author) hits = await searchBooks(cfg, title, 8);

  const plausible = hits.filter((h) => titlesPlausible(title, h.title));
  if (!plausible.length) return null;

  const creators = [author, ...(opts.alsoBy ?? [])].filter(
    (c): c is string => !!c && c.length > 0,
  );
  let pick: HardcoverSearchHit | undefined;
  if (creators.length) {
    pick = plausible.find((h) => creators.some((c) => authorsMatch(h.authors, c)));
  }
  if (!pick && creators.length && opts.requireCreatorMatch) return null;
  if (!pick) pick = plausible[0]!;

  return {
    id: pick.id,
    title: pick.title,
    author: pick.authors[0] ?? "",
    usersCount: pick.usersCount,
  };
}

// ---------------------------------------------------------------------------
// Picture-book classification
//
// Page count is the reliable signal: picture books run ~24–48 pages, while
// early readers, chapter books, and novels are markedly longer. Hardcover's
// genres/tags are too inconsistent to lead with (some picture books carry no
// juvenile genre at all), so they only serve as a fallback when page data is
// missing.
// ---------------------------------------------------------------------------

export const PICTURE_BOOK_MAX_PAGES = 48;

export function classifyPictureBook(hit: HardcoverSearchHit): boolean {
  if (hit.pages != null) return hit.pages > 0 && hit.pages <= PICTURE_BOOK_MAX_PAGES;
  // No page data — only call it a picture book if a tag/genre says so outright.
  const hay = [...hit.genres, ...hit.tags].join(" ").toLowerCase();
  return /picture book/.test(hay);
}

// ---------------------------------------------------------------------------
// Catalog contribution — creating books that don't exist on Hardcover yet
//
// Adding a book is open to every user (not just librarians) and the result is
// immediately public, so the bar for care is high. Two facts drive the design:
//
//   1. **The documented mutation doesn't exist.** Hardcover's API docs show
//      `createBook(input:)`; the live schema has no such field. The real one is
//      `insert_book(edition: {dto: BookDtoInput})`, which is undocumented and
//      returns an *edition* id alongside the book id.
//   2. **The API skips the web form's duplicate check.** hardcover.app/books/new
//      routes you through a dedupe search before letting you create anything.
//      Nothing on the API path does that, so callers must dedupe themselves —
//      hence `findEditionsByIsbn` and `getAuthorBibliography` below, and the
//      hard refusal in the `hardcover new-book` command.
//
// `_ilike` is rejected server-wide, so every name lookup here is exact-match.
// ---------------------------------------------------------------------------

export interface NamedRef {
  id: number;
  name: string;
}

export interface IsbnMatch {
  editionId: number;
  editionTitle: string;
  bookId: number | null;
  bookTitle: string | null;
}

export interface BiblioEntry {
  bookId: number;
  title: string;
  contribution: string | null;
}

/** Exact-name author lookup. `_ilike` is blocked, so spelling must match. */
export async function findAuthorsByName(cfg: Config, name: string): Promise<NamedRef[]> {
  const d = await gql<{ authors: Array<{ id: number; name: string }> }>(
    cfg,
    `query A($n: String!) { authors(where: {name: {_eq: $n}}, limit: 5) { id name } }`,
    { n: name },
  );
  return d.authors ?? [];
}

/** Exact-name publisher lookup. Imprints are separate rows ("NYRB Kids"). */
export async function findPublishersByName(cfg: Config, name: string): Promise<NamedRef[]> {
  const d = await gql<{ publishers: Array<{ id: number; name: string }> }>(
    cfg,
    `query P($n: String!) { publishers(where: {name: {_eq: $n}}, limit: 5) { id name } }`,
    { n: name },
  );
  return d.publishers ?? [];
}

/**
 * Editions carrying this ISBN. A hit means **do not create a book** — either
 * it already exists, or the work does and only the edition is missing (use
 * `insert_edition` for that).
 */
export async function findEditionsByIsbn(cfg: Config, isbn: string): Promise<IsbnMatch[]> {
  const d = await gql<{
    editions: Array<{ id: number; title: string | null; book: { id: number; title: string } | null }>;
  }>(
    cfg,
    `query I($i: String!) {
       editions(where: {_or: [{isbn_13: {_eq: $i}}, {isbn_10: {_eq: $i}}]}, limit: 5) {
         id title book { id title }
       }
     }`,
    { i: isbn },
  );
  return (d.editions ?? []).map((e) => ({
    editionId: e.id,
    editionTitle: e.title ?? "",
    bookId: e.book?.id ?? null,
    bookTitle: e.book?.title ?? null,
  }));
}

/**
 * Everything already credited to an author — the second dedupe pass, for books
 * whose ISBN we don't know (translations, reissues, other-language originals).
 * Rows with a null book are permission-filtered or deleted; skip them.
 */
export async function getAuthorBibliography(cfg: Config, authorId: number): Promise<BiblioEntry[]> {
  const d = await gql<{
    authors: Array<{
      contributions: Array<{ contribution: string | null; book: { id: number; title: string } | null }>;
    }>;
  }>(
    cfg,
    `query B($id: Int!) {
       authors(where: {id: {_eq: $id}}) {
         contributions { contribution book { id title } }
       }
     }`,
    { id: authorId },
  );
  const rows = d.authors?.[0]?.contributions ?? [];
  const out: BiblioEntry[] = [];
  const seen = new Set<number>();
  for (const r of rows) {
    if (!r.book || seen.has(r.book.id)) continue;
    seen.add(r.book.id);
    out.push({ bookId: r.book.id, title: r.book.title, contribution: r.contribution });
  }
  return out;
}

/** A contribution row. A null/absent `contribution` marks the primary author. */
export interface BookContribution {
  author_id: number;
  contribution?: string;
}

/** Payload for `insert_book`. Mirrors BookDtoInput; there is no description field. */
export interface NewBookInput {
  title: string;
  subtitle?: string;
  isbn_13?: string;
  isbn_10?: string;
  page_count?: number;
  release_date?: string;
  edition_format?: string;
  publisher_id?: number;
  language_id?: number;
  country_id?: number;
  contributions: BookContribution[];
}

export interface CreatedBook {
  editionId: number;
  bookId: number;
  title: string;
}

/**
 * Create a book (and its first edition) in Hardcover's public catalog.
 *
 * Callers must dedupe first — this does no checking of its own.
 */
export async function insertBook(cfg: Config, dto: NewBookInput): Promise<CreatedBook> {
  const d = await gql<{
    insert_book: {
      id: number | null;
      errors: string | null;
      edition: { id: number; title: string | null; book_id: number } | null;
    };
  }>(
    cfg,
    `mutation NewBook($dto: BookDtoInput!) {
       insert_book(edition: {dto: $dto}) {
         id
         errors
         edition { id title book_id }
       }
     }`,
    { dto },
  );
  const r = d.insert_book;
  if (r?.errors) throw new Error(`Hardcover rejected the book: ${r.errors}`);
  if (!r?.edition) throw new Error("Hardcover returned no edition; the book was not created.");
  return { editionId: r.edition.id, bookId: r.edition.book_id, title: r.edition.title ?? dto.title };
}

export interface BookRecord {
  id: number;
  title: string;
  slug: string | null;
  pages: number | null;
  releaseDate: string | null;
  contributions: Array<{ contribution: string | null; author: string }>;
  editions: Array<{
    id: number;
    isbn13: string | null;
    format: string | null;
    publisher: string | null;
    language: string | null;
  }>;
}

/** Read a book back after writing it — never trust the mutation response alone. */
export async function getBookRecord(cfg: Config, bookId: number): Promise<BookRecord | null> {
  const d = await gql<{ books: Array<Record<string, unknown>> }>(
    cfg,
    `query R($id: Int!) {
       books(where: {id: {_eq: $id}}) {
         id title slug pages release_date
         contributions { contribution author { name } }
         editions { id isbn_13 edition_format publisher { name } language { language } }
       }
     }`,
    { id: bookId },
  );
  const b = d.books?.[0] as
    | {
        id: number; title: string; slug: string | null; pages: number | null; release_date: string | null;
        contributions: Array<{ contribution: string | null; author: { name: string } | null }>;
        editions: Array<{
          id: number; isbn_13: string | null; edition_format: string | null;
          publisher: { name: string } | null; language: { language: string } | null;
        }>;
      }
    | undefined;
  if (!b) return null;
  return {
    id: b.id,
    title: b.title,
    slug: b.slug,
    pages: b.pages,
    releaseDate: b.release_date,
    contributions: (b.contributions ?? []).map((c) => ({
      contribution: c.contribution,
      author: c.author?.name ?? "(unknown)",
    })),
    editions: (b.editions ?? []).map((e) => ({
      id: e.id,
      isbn13: e.isbn_13,
      format: e.edition_format,
      publisher: e.publisher?.name ?? null,
      language: e.language?.language ?? null,
    })),
  };
}
