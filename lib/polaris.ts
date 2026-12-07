import { chromium } from "playwright";
import { type Config, type LibraryCard, loadConfig, saveConfig } from "./config.js";

// ---------------------------------------------------------------------------
// Polaris PowerPAC client, driven through a real browser.
//
// Polaris PAPI public methods require an HMAC access key issued by the library's
// Polaris administrator — a key a private patron is unlikely to get. This module
// takes the unblocked path instead: log into PowerPAC as the patron and drive it
// with Playwright, which needs nothing but the card number and PIN.
//
// PowerPAC is classic ASP.NET WebForms. Plain `fetch` is not an option — it
// 302s on search results, bib permalinks and RSS, and there is no SRU endpoint.
// ---------------------------------------------------------------------------

export const DEFAULT_HOME_CODE = "1";
export const DEFAULT_HOLD_LIMIT = 15;

/**
 * PowerPAC's `ctx` query parameter — `{orgId}.{langId}.0.0.{skin}`. 1033 is
 * en-US (3082 is es). Every page needs it or the app redirects to an error.
 */
function ctx(cfg: Config): string {
  return `${cfg.libraryHomeCode ?? DEFAULT_HOME_CODE}.1033.0.0.5`;
}

/** The configured PowerPAC host (required). */
function host(cfg: Config): string {
  const configured = cfg.libraryDomain?.trim();
  if (!configured) {
    throw new Error(
      "Library domain not configured. Run `library-hold configure` or set LIBRARY_DOMAIN " +
      '(e.g. "catalog.example-library.org").',
    );
  }
  return configured.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
}

function base(cfg: Config): string {
  return `https://${host(cfg)}`;
}

/**
 * Type-of-material codes, read off PowerPAC's own format facet. These replace
 * Vega's numeric FORMAT_IDS. `bks` matters most: without it a title search for
 * a picture book can rank a Tonie audio figurine first, which is exactly how
 * the old client ended up requesting unholdable editions.
 */
export const FORMAT_IDS: Record<string, string> = {
  book: "bks",
  audiobook: "abk",
  ebook: "ebk",
  dvd: "dvd",
  largeprint: "lpt",
  musiccd: "mcd",
  map: "map",
  periodical: "per",
};

export const FORMAT_NAMES: Record<string, string> = Object.fromEntries(
  Object.entries(FORMAT_IDS).map(([k, v]) => [v, k]),
);

export function resolveFormat(fmt: string | undefined): string | undefined {
  if (!fmt) return undefined;
  const key = fmt.toLowerCase().replace(/[^a-z]/g, "");
  const id = FORMAT_IDS[key];
  if (!id) {
    throw new Error(`Unknown format '${fmt}'. Choose from: ${Object.keys(FORMAT_IDS).join(", ")}`);
  }
  return id;
}

export function holdLimit(cfg: Config): number {
  return cfg.holdLimit ?? DEFAULT_HOLD_LIMIT;
}

export const PRIMARY_CARD_NAME = "primary";

export function primaryCardName(cfg: Config): string {
  return cfg.cardName || PRIMARY_CARD_NAME;
}

// ---------------------------------------------------------------------------
// Shapes — kept structurally compatible with the old Vega client
// ---------------------------------------------------------------------------

export interface CoverUrl {
  small?: string;
  medium?: string;
  large?: string;
}

export interface Availability {
  totalCopies?: number;
  availableCopies?: number;
  totalHolds?: number;
}

export interface SearchResult {
  /** Polaris BibID. Vega called this a formatGroupId and it was a GUID. */
  id: string;
  title?: string;
  primaryAgent?: string;
  publicationYear?: string;
  materialType?: string;
  /**
   * MARC 300 extent, e.g. "32 unnumbered pages : color illustrations ; 24 cm".
   * PowerPAC prints this inline on the results page, so unlike Vega we get the
   * picture-book signal without a second request per title.
   */
  physicalDescription?: string;
  availability?: Availability;
  /** Argument PowerPAC needs to open this result's request dialog. */
  requestPos?: number;
}

export interface HoldResource {
  id?: string;
  title?: string;
  materialType?: string;
  callNumber?: string;
  coverUrl?: CoverUrl;
}

export interface Hold {
  id?: string;
  resource?: HoldResource;
  vendor?: string;
  location?: string;
  frozen?: boolean;
  status?: string;
  /** True when the hold is waiting on the pickup shelf. */
  ready?: boolean;
}

export interface CheckoutResource {
  id?: string;
  title?: string;
  materialType?: string;
  callNumber?: string;
  coverUrl?: CoverUrl;
}

export interface Checkout {
  resource?: CheckoutResource;
  vendor?: string;
  dueDate?: string;
  renewalsRemaining?: number;
}

export interface PickupLocation {
  id?: string;
  name?: string;
}

export interface ItemDetail {
  title: string;
  author: string;
  isbn: string | null;
  callNumbers: string[];
  physicalDescriptions: string[];
}

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
    this.name = "HttpError";
  }
}

// ---------------------------------------------------------------------------
// Session pool
//
// The Vega client was stateless: every call carried a bearer token. A browser
// client cannot be — logging in costs a page load, and `history sync` makes
// dozens of calls per run. So sessions are cached per card for the life of the
// process and closed together at the end.
// ---------------------------------------------------------------------------

type Browser = Awaited<ReturnType<typeof chromium.launch>>;
type Page = Awaited<ReturnType<Awaited<ReturnType<Browser["newContext"]>>["newPage"]>>;

interface Session {
  browser: Browser;
  page: Page;
  /**
   * Serialises page-driven work on this session.
   *
   * A session is a single tab, so two overlapping navigations on it is always a
   * bug — they abort each other, and a scrape that runs after someone else's
   * `goto` reads the wrong page entirely. topup did exactly that via
   * `Promise.all` until 2026-09-15. Callers shouldn't have to know the session
   * is shared, so the grid reads chain through here instead.
   */
  lock: Promise<unknown>;
}

/**
 * Run `fn` once every previously queued operation on this session has finished.
 *
 * Deliberately not reentrant: only the lowest-level page operations take the
 * lock, so nothing that holds it calls something else that wants it.
 */
function withPage<T>(session: Session, fn: () => Promise<T>): Promise<T> {
  const run = session.lock.then(fn, fn);
  // Swallow rejections on the chain itself — the lock only orders work, it must
  // not turn one failed read into a failure for every later caller.
  session.lock = run.catch(() => {});
  return run;
}

const sessions = new Map<string, Session>();

/**
 * Logins already in progress, keyed by card name.
 *
 * `openSession` awaits a browser launch and up to four login attempts between
 * checking the cache and populating it, so two concurrent callers for the same
 * card both sailed past the check and each launched their own Chrome. The
 * second overwrote the first in `sessions`, which left the first leaked —
 * `closeSessions` can only close what the map still points at — and burned a
 * second login on the same card. Concurrent first-use is the normal case:
 * `history sync` asks for checkouts and holds at the same moment.
 */
const opening = new Map<string, Promise<Session>>();

/** Close every open browser session. Call once before the process exits. */
export async function closeSessions(): Promise<void> {
  for (const [name, s] of sessions) {
    await s.browser.close().catch(() => {});
    sessions.delete(name);
  }
}


/** Latest main-frame navigation HTTP status seen on each Playwright page. */
const lastDocStatus = new WeakMap<Page, number>();

function trackDocStatus(page: Page): void {
  page.on("response", (res) => {
    if (res.request().isNavigationRequest() && res.frame() === page.mainFrame()) {
      lastDocStatus.set(page, res.status());
    }
  });
}

/**
 * Inspect the current page (and optional `page.goto` response) for a Polaris
 * server error: either an HTTP 5xx response or a redirect to `/polaris/error.aspx`
 * (which IIS/ASP.NET sometimes serves with HTTP 200 even after a server crash).
 */
async function detectServerError(
  page: Page,
  resp?: { status(): number } | null,
): Promise<HttpError | null> {
  const status = resp?.status() ?? lastDocStatus.get(page) ?? 0;
  const url = page.url();
  const isErrorPage = /\/error\.aspx\b/i.test(url);
  if (status < 500 && !isErrorPage) return null;

  const title = clean(await page.title().catch(() => ""));
  const detail = title ? `: ${title}` : "";
  if (status >= 500) {
    return new HttpError(status, `Polaris server error (HTTP ${status}${detail})`);
  }
  const code = status >= 400 ? status : 500;
  return new HttpError(code, `Polaris error page at /polaris/error.aspx${detail}`);
}

/**
 * Navigate, retrying an aborted load or a single transient 5xx blip.
 *
 * PowerPAC pages run their own client-side navigation on arrival (session and
 * `ctx` fix-ups, `__doPostBack`), and when that fires while our `goto` is still
 * in flight Chrome kills ours with `net::ERR_ABORTED`. It is a race, not a bad
 * URL — the same navigation succeeds moments later. `history sync` walks two
 * cards through two grids back to back and tripped it on the very first
 * production run, so every navigation in this module goes through here.
 */
async function gotoStable(page: Page, url: string, attempts = 5): Promise<void> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      lastDocStatus.delete(page);
      const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
      const serverErr = await detectServerError(page, resp);
      if (serverErr) throw serverErr;
      return;
    } catch (e) {
      lastErr = e;
      const isServerErr = e instanceof HttpError && e.status >= 500;
      if (
        !isServerErr &&
        !/ERR_ABORTED|interrupted by another navigation|Timeout|ERR_TIMED_OUT|ERR_CONNECTION/i.test(String(e))
      ) {
        throw e;
      }
      // On HTTP 5xx / error.aspx, retry once to ride out a brief IIS/proxy blip
      // rather than burning all attempts (or waiting 30s for missing selectors).
      if (isServerErr && i >= 1) {
        throw e;
      }
      if (i + 1 >= attempts) break;
      // Blind backoff was not enough: on 2026-09-15 the 05:00 `history sync`
      // burned all three attempts inside one slow post-login redirect chain
      // and failed the run, while the 05:30 `topup` — same code, same card —
      // sailed through. Wait for whatever navigation is stomping on ours to
      // actually finish before trying again, rather than guessing at a delay.
      await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
      await page.waitForTimeout(1000 * (i + 1));
    }
  }
  throw lastErr;
}

/**
 * One login attempt. Returns whether it worked and, if not, whether retrying
 * is worthwhile.
 */
async function attemptLogin(
  page: Page,
  cfg: Config,
  cardNumber: string,
  pin: string,
): Promise<{ ok: boolean; retryable: boolean; detail: string }> {
  try {
    await gotoStable(page, `${base(cfg)}/polaris/logon.aspx?ctx=${ctx(cfg)}`);

    // Let the page finish settling before typing. PowerPAC re-initialises the
    // logon form after DOMContentLoaded, and anything typed before that lands can
    // be discarded — which is how a filled form still gets rejected as empty.
    await page.waitForLoadState("load").catch(() => {});
    const postLoadErr = await detectServerError(page);
    if (postLoadErr) throw postLoadErr;
    await page.waitForSelector("#textboxBarcodeUsername", { timeout: 30_000 });
    await page.waitForTimeout(500);

    // Fill, then confirm both fields actually hold what we typed. Measured on
    // 2026-09-08: 1 live login in 6 came back "Please enter your barcode and PIN"
    // *while the barcode field still showed its value*, so `fill()` returning is
    // not proof the form is submittable. Re-fill until it reads back correctly.
    let filled = false;
    for (let i = 0; i < 3 && !filled; i++) {
      await page.fill("#textboxBarcodeUsername", cardNumber);
      await page.fill("#textboxPassword", pin);
      await page.waitForTimeout(250);
      const gotCard = await page.inputValue("#textboxBarcodeUsername").catch(() => "");
      const gotPin = await page.inputValue("#textboxPassword").catch(() => "");
      filled = gotCard === cardNumber && gotPin === pin;
    }
    if (!filled) {
      return { ok: false, retryable: true, detail: "login form would not accept the credentials" };
    }

    lastDocStatus.delete(page);
    await page.click("#buttonSubmit", { timeout: 45_000 });
    await page.waitForTimeout(2000);
    const submitErr = await detectServerError(page);
    if (submitErr) throw submitErr;
  } catch (e) {
    // Playwright timeouts / transient connection errors during a slow Polaris
    // load (observed on consecutive Friday 05:00/05:30 runs) must return a
    // retryable result rather than escaping `loginSession`'s retry loop.
    const msg = e instanceof Error ? e.message.split("\n")[0]! : String(e);
    if (/Timeout|ERR_ABORTED|ERR_TIMED_OUT|ERR_CONNECTION|interrupted by another navigation/i.test(String(e))) {
      return { ok: false, retryable: true, detail: msg };
    }
    throw e;
  }

  // PowerPAC re-renders the logon page with an error rather than redirecting,
  // so "still on logon.aspx" is the failure signal.
  if (!/logon\.aspx/i.test(page.url())) {
    // Landing off logon.aspx means the login took, but not that the browser is
    // done: PowerPAC chases it with its own redirects to default.aspx and a
    // `ctx` fix-up. Returning here while those are in flight hands the caller a
    // page that is still navigating, and its first `goto` gets killed with
    // ERR_ABORTED — which is exactly how the 2026-09-15 `history sync` died on
    // itemsout.aspx. Let the chain finish before calling the session ready.
    await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
    const postLoginErr = await detectServerError(page);
    if (postLoginErr) throw postLoginErr;
    return { ok: true, retryable: false, detail: "" };
  }

  const body = (await page.innerText("body").catch(() => "")).replace(/\s+/g, " ");

  // Distinguish the catalog's empty-form validator from an actual rejection.
  // Conflating them is what made this look like a credentials problem: the
  // message contains the word "barcode", the old handler matched on that and
  // told the user to re-check their card and PIN, and the credentials were
  // never wrong. `history sync` had authenticated fine 30 minutes earlier.
  const emptyForm = /please enter your (barcode|library card|pin)/i.test(body);
  if (emptyForm) {
    return { ok: false, retryable: true, detail: "catalog rejected the form as empty" };
  }

  const rejected = /invalid|incorrect|not recognized|no record|blocked|expired|barred/i.exec(body)?.[0];
  return {
    ok: false,
    retryable: false,
    detail: rejected ? `catalog said "${rejected}"` : "login page returned an unrecognised error",
  };
}

async function openSession(cfg: Config, name: string, cardNumber: string, pin: string): Promise<Session> {
  const existing = sessions.get(name);
  if (existing) return existing;
  const inFlight = opening.get(name);
  if (inFlight) return inFlight;

  const p = loginSession(cfg, name, cardNumber, pin);
  opening.set(name, p);
  try {
    return await p;
  } finally {
    opening.delete(name);
  }
}

/** One cold start: launch Chrome, log the card in, cache the session. */
async function loginSession(cfg: Config, name: string, cardNumber: string, pin: string): Promise<Session> {
  const browser = await chromium.launch({
    headless: process.env["POLARIS_HEADFUL"] ? false : true,
    channel: "chrome",
  });
  try {
    const page = await (await browser.newContext()).newPage();
    trackDocStatus(page);

    const ATTEMPTS = 4;
    let last = { ok: false, retryable: false, detail: "no attempt made" };
    for (let i = 1; i <= ATTEMPTS; i++) {
      last = await attemptLogin(page, cfg, cardNumber, pin);
      if (last.ok) break;
      if (!last.retryable) break;
      // Log it: a silent retry hides a flake that is getting worse over time.
      console.error(`  login attempt ${i}/${ATTEMPTS} for card "${name}" failed (${last.detail}) — retrying`);
      await page.waitForTimeout(3000 * i);
    }

    if (!last.ok) {
      const advice = last.retryable
        // Don't send anyone to `login` over a flake — that was the wrong advice
        // on 2026-09-08 and it cost a morning.
        ? "This is usually transient (slow catalog load or empty-form flake); re-run before touching credentials."
        : "Check the card number and PIN with `library-hold login`.";
      throw new Error(`Library login failed for card "${name}": ${last.detail}. ${advice}`);
    }

    const s: Session = { browser, page, lock: Promise.resolve() };
    sessions.set(name, s);
    return s;
  } catch (e) {
    await browser.close().catch(() => {});
    throw e;
  }
}

/** Session for the primary card. */
async function primarySession(cfg: Config): Promise<Session> {
  if (!cfg.cardNumber || !cfg.pin) {
    throw new Error("Not logged in. Run `library-hold login` first.");
  }
  return openSession(cfg, primaryCardName(cfg), cfg.cardNumber, cfg.pin);
}

async function cardSession(cfg: Config, card: LibraryCard): Promise<Session> {
  if (!card.cardNumber || !card.pin) {
    throw new Error(`Card "${card.name}" has no stored credentials. Run \`library-hold cards add\` again.`);
  }
  return openSession(cfg, card.name, card.cardNumber, card.pin);
}

/**
 * Check a card number + PIN, persisting nothing.
 *
 * `login()` writes what it gets to the *primary* slot, so it can't be used to
 * validate an additional card without clobbering the card holds are placed on.
 * Throws on bad credentials so `cards add` can refuse to save them.
 *
 * Returns an empty object rather than a token pair: the Vega client handed back
 * `{bearerToken, refreshToken}` to store on the card, and browser sessions have
 * no equivalent to persist. Callers spread it, so the shape is what matters.
 */
export async function verifyCard(
  cfg: Config,
  cardNumber: string,
  pin: string,
): Promise<Record<string, never>> {
  const name = `verify:${cardNumber}`;
  try {
    await openSession(cfg, name, cardNumber, pin);
    return {};
  } finally {
    const s = sessions.get(name);
    if (s) {
      await s.browser.close().catch(() => {});
      sessions.delete(name);
    }
  }
}

/** Log in and persist credentials. */
export async function login(
  cardNumber: string,
  pin: string,
  existingCfg?: Config,
): Promise<Config> {
  const cfg = existingCfg ?? loadConfig();
  await primarySession({ ...cfg, cardNumber, pin });
  const updated: Config = {
    ...cfg,
    cardNumber,
    pin,
    patronId: cardNumber,
  };
  saveConfig(updated);
  return updated;
}

/**
 * No-op kept so callers written against the Vega client still compile.
 * Browser sessions authenticate on first use, so there is no token to refresh.
 */
export async function ensureAuth(cfg: Config): Promise<Config> {
  await primarySession(cfg);
  return cfg;
}

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

function clean(s: string | null | undefined): string {
  return (s ?? "").replace(/\s+/g, " ").trim();
}

/** "by Emberley, Barbara." -> "Emberley, Barbara" */
function stripByPrefix(s: string): string {
  return clean(s).replace(/^by\s+/i, "").replace(/\.$/, "");
}

export function authorStr(agent: unknown): string {
  if (typeof agent === "string") return stripByPrefix(agent);
  if (Array.isArray(agent)) return stripByPrefix(String(agent[0] ?? ""));
  return "";
}

export function availStr(avail: Availability | undefined): string {
  if (!avail) return "";
  const total = avail.totalCopies ?? 0;
  const available = avail.availableCopies ?? 0;
  if (!total) return "availability unknown";
  return `${available}/${total} copies available`;
}

/**
 * PowerPAC's grids repeat a labelled value on several nested elements, so a
 * naive scrape returns the same string three times at different lengths. The
 * shortest match is the innermost — and therefore the one not polluted with a
 * neighbouring label such as "Target Audience Note:".
 */
function shortestLabelled(texts: string[], label: string): string | undefined {
  const re = new RegExp(`^${label}\\s*:\\s*`, "i");
  const hits = texts
    .filter((t) => re.test(t))
    .map((t) => t.replace(re, "").trim())
    // PowerPAC also renders the bare label with no value ("Description:") on a
    // separate node. Dropping empties matters: they are the shortest match, so
    // keeping them made every labelled field come back undefined.
    .filter(Boolean);
  if (!hits.length) return undefined;
  hits.sort((a, b) => a.length - b.length);
  return hits[0]!.split(/\s+(?:Target Audience Note|Call Number|ISBN|Publisher, Date)\s*:/i)[0]!.trim();
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

/**
 * Keyword search, optionally narrowed to a type-of-material code.
 *
 * Pass `tom` for anything you intend to place a hold on — see FORMAT_IDS.
 */
export async function search(cfg: Config, query: string, tom?: string): Promise<SearchResult[]> {
  const { page } = await primarySession(cfg);
  const url =
    `${base(cfg)}/polaris/search/searchresults.aspx?ctx=${ctx(cfg)}` +
    `&type=Keyword&term=${encodeURIComponent(query)}&by=KW&sort=RELEVANCE` +
    `&limit=TOM%3D${encodeURIComponent(tom ?? "*")}&query=&page=0`;
  await gotoStable(page, url);
  await page.waitForTimeout(1200);

  const raw = await page.$$eval(".c-title-detail", (blocks) =>
    blocks.map((d) => {
      const titleLink = d.querySelector("a.nsm-brief-action-link[href*='cn=']")
        ?? d.querySelector("a[href*='cn=']");
      const href = titleLink?.getAttribute("href") ?? "";
      const req = d.querySelector("a[href^='javascript:checkRequestLevel']")?.getAttribute("href") ?? "";
      const texts = [...d.querySelectorAll("*")]
        .map((e) => (e as HTMLElement).innerText ?? "")
        .map((t) => t.replace(/\s+/g, " ").trim())
        .filter(Boolean);
      return {
        id: /cn=(\d+)/.exec(href)?.[1] ?? "",
        title: (titleLink as HTMLElement | null)?.innerText ?? "",
        author: (d.querySelector(".nsm-brief-primary-author-group") as HTMLElement | null)?.innerText ?? "",
        texts,
        req,
      };
    }),
  );

  return raw
    .filter((r) => r.id)
    .map((r) => {
      const pubDate = shortestLabelled(r.texts, "Publisher, Date");
      const m = /checkRequestLevel\(\s*(\d+)\s*,/.exec(r.req);
      const out: SearchResult = {
        id: r.id,
        title: clean(r.title),
        primaryAgent: stripByPrefix(r.author),
      };
      const extent = shortestLabelled(r.texts, "Description");
      if (extent) out.physicalDescription = extent;
      const year = pubDate ? /(\d{4})/.exec(pubDate)?.[1] : undefined;
      if (year) out.publicationYear = year;
      if (m?.[1]) out.requestPos = Number(m[1]);
      return out;
    });
}

/**
 * Catalog detail for one BibID.
 *
 * Only needed when the results page didn't already carry what we want — holds
 * are read from the account grid and never pass through search. Memoised for
 * the life of the process because `history sync` revisits the same titles
 * across checkouts and holds.
 *
 * Two fields Vega supplied are simply not on PowerPAC's bib page, and their
 * absence here is expected rather than a parsing bug:
 *
 *   - **ISBN.** Vega leaked one through its Syndetics cover URL
 *     (…/index.aspx?isbn=…). PowerPAC serves no such URL and prints no ISBN, so
 *     history.ts falls back to title+author matching against Hardcover. That is
 *     a smaller loss than it looks: the author is now reliable, and a missing
 *     author on checkout payloads is the whole reason this function existed.
 *   - **Call numbers.** They live on the per-branch copies list behind the
 *     "Availability" control, not in the bib record. Not worth a click and a
 *     page load per title, because the Items Out grid already carries the call
 *     number inline for every checkout — which is where the picture-book
 *     classifier gets most of its signal. Holds fall back to the MARC 300
 *     extent, which this does return.
 */
const detailCache = new Map<string, ItemDetail | null>();

export async function getItemDetail(cfg: Config, bibId: string): Promise<ItemDetail | null> {
  if (detailCache.has(bibId)) return detailCache.get(bibId) ?? null;

  const session = await primarySession(cfg);
  return withPage(session, async () => {
    const { page } = session;
    try {
      // `search/title.aspx?cn=…` redirects to the blank search homepage when hit
      // directly; `view.aspx?cn=…` is the permalink Polaris itself puts on
      // requests.aspx / itemsout.aspx and redirects to the single-bib result
      // carrying `.nsm-brief-primary-author-group` and the MARC 300 Description.
      await gotoStable(page, `${base(cfg)}/polaris/view.aspx?cn=${bibId}`);
      await page.waitForTimeout(900);
    } catch {
      detailCache.set(bibId, null);
      return null;
    }

    const texts = await page.$$eval("*", (els) =>
      els.map((e) => ((e as HTMLElement).innerText ?? "").replace(/\s+/g, " ").trim()).filter(Boolean),
    );

    // Every caller already has a title from the grid or search result that got
    // it here, and history.ts only overrides its own when this is non-empty, so
    // returning "" is the correct answer rather than a gap.
    const title = "";
    const extent = shortestLabelled(texts, "Description");
    const callNumber = shortestLabelled(texts, "Call Number");
    const isbnRaw = shortestLabelled(texts, "ISBN");

    const detail: ItemDetail = {
      title,
      author: stripByPrefix(
        clean(await page.$eval(".nsm-brief-primary-author-group", (e) => (e as HTMLElement).innerText).catch(() => "")),
      ),
      isbn: isbnRaw ? (/([0-9]{9}[0-9Xx]|[0-9]{13})/.exec(isbnRaw)?.[1]?.toUpperCase() ?? null) : null,
      callNumbers: callNumber ? [callNumber] : [],
      physicalDescriptions: extent ? [extent] : [],
    };
    detailCache.set(bibId, detail);
    return detail;
  });
}

/** Scrape one of the two patron account grids. */
async function readGrid(
  session: Session,
  cfg: Config,
  path: string,
): Promise<Array<{ cells: string[]; bibId: string | null; format: string | undefined }>> {
  // Navigate and scrape as one unit: splitting them lets another caller's
  // `goto` land in between and hand us a grid from a different page.
  return withPage(session, async () => {
  const { page } = session;
  await gotoStable(page, `${base(cfg)}/polaris/patronaccount/${path}?ctx=${ctx(cfg)}`);
  await page.waitForTimeout(1200);
  return page.$$eval("table.patrongrid tr", (trs) =>
    trs
      .map((tr) => {
        // The Format column renders as an icon with an empty text cell, so the
        // material type only exists in that icon's alt/title ("Book", "Graphic
        // Novel", "Video Game", …). The row's first image is the cover art,
        // alt'd with the title, so the *last* one is the format.
        const alts = [...tr.querySelectorAll("img")]
          .map((i) => i.getAttribute("alt") || i.getAttribute("title") || "")
          .filter(Boolean);
        return {
          cells: [...(tr as HTMLTableRowElement).cells].map((c) =>
            (c.innerText ?? "").replace(/\s+/g, " ").trim(),
          ),
          bibId: /cn=(\d+)/.exec(tr.querySelector("a[href*='cn=']")?.getAttribute("href") ?? "")?.[1] ?? null,
          format: alts.length > 1 ? alts[alts.length - 1] : undefined,
        };
      })
      // Header rows carry no bib link and no useful cells.
      .filter((r) => r.cells.length > 2 && r.bibId),
  );
  });
}

/**
 * Holds ("Requests") on one card.
 *
 * Columns: [checkbox, cover, "Title by Author", status, ?, pickup branch, ...].
 * Status reads "Held (until 9/9/2026)" once an item is on the pickup shelf,
 * which is the Polaris equivalent of Vega's "#0 of 0 in queue".
 */
/**
 * Statuses that mean the request is over. Polaris does **not** drop a cancelled
 * hold from the Requests grid — it keeps the row with status "Cancelled (on
 * 9/5/2026)" and no cancel checkbox. Counting those as live inflates
 * `totalHolds` against the 15-hold cap (so topup under-requests) and makes
 * `cancelHold` unable to verify its own success.
 *
 * Deny-list, not allow-list: an unrecognised status stays live. Over-counting a
 * hold costs one slot; under-counting re-requests a book already on its way.
 */
const DEAD_HOLD_STATUS = /^(cancell?ed|expired|unclaimed|not supplied)\b/i;

async function holdsFor(cfg: Config, session: Session): Promise<Hold[]> {
  const rows = await readGrid(session, cfg, "requests.aspx");
  return rows.filter((r) => !DEAD_HOLD_STATUS.test(r.cells[3] ?? "")).map((r) => {
    const titleCell = r.cells[2] ?? "";
    const status = r.cells[3] ?? "";
    const hold: Hold = {
      // Polaris exposes no per-hold id in the PAC, so the BibID is the handle —
      // it is what `cancelHold` matches on and what `holds` must therefore print.
      id: r.bibId ?? undefined,
      resource: {
        id: r.bibId ?? undefined,
        title: clean(titleCell.replace(/\s+by\s+.*$/i, "")),
        materialType: r.format,
      },
      status,
      ready: /^held\b/i.test(status),
    };
    const branch = r.cells[5];
    if (branch) hold.location = branch;
    return hold;
  });
}

/**
 * Checkouts ("Items Out") on one card.
 *
 * Columns: [checkbox, cover, Title, Due Date, Renewals Left, Call Number,
 * Assigned Branch, Format, links]. The call number being in the grid is a real
 * win over Vega — the picture-book classifier's best signal, with no extra
 * request per title.
 */
async function checkoutsFor(cfg: Config, session: Session): Promise<Checkout[]> {
  const rows = await readGrid(session, cfg, "itemsout.aspx");
  return rows.map((r) => {
    const renewals = Number(r.cells[4]);
    const out: Checkout = {
      resource: {
        id: r.bibId ?? undefined,
        title: clean(r.cells[2] ?? ""),
        callNumber: r.cells[5] || undefined,
        materialType: r.format,
      },
      dueDate: r.cells[3] || undefined,
    };
    if (Number.isFinite(renewals)) out.renewalsRemaining = renewals;
    return out;
  });
}

export async function getHolds(cfg: Config): Promise<Hold[]> {
  return holdsFor(cfg, await primarySession(cfg));
}

export async function getCheckouts(cfg: Config): Promise<Checkout[]> {
  return checkoutsFor(cfg, await primarySession(cfg));
}

export interface CardItems<T> {
  card: string;
  items: T[];
}

/**
 * Run a patron-scoped read against the primary card and every extra card.
 *
 * Fails loudly, exactly as the Vega client did: a card we can't read is a card
 * whose books are invisible, and invisible books are what make topup re-request
 * something the household already has.
 */
async function forEachCard<T>(
  cfg: Config,
  fetchOne: (cfg: Config, s: Session) => Promise<T[]>,
): Promise<CardItems<T>[]> {
  const out: CardItems<T>[] = [
    { card: primaryCardName(cfg), items: await fetchOne(cfg, await primarySession(cfg)) },
  ];
  for (const card of cfg.extraCards ?? []) {
    out.push({ card: card.name, items: await fetchOne(cfg, await cardSession(cfg, card)) });
  }
  return out;
}

export function getHoldsAllCards(cfg: Config): Promise<CardItems<Hold>[]> {
  return forEachCard(cfg, holdsFor);
}

export function getCheckoutsAllCards(cfg: Config): Promise<CardItems<Checkout>[]> {
  return forEachCard(cfg, checkoutsFor);
}

export function flattenCards<T>(groups: CardItems<T>[]): Array<T & { card: string }> {
  return groups.flatMap((g) => g.items.map((it) => ({ ...it, card: g.card })));
}

/**
 * Pickup branches.
 *
 * The branch list only exists inside the request dialog — there is no standalone
 * page for it — so this opens that dialog for an arbitrary holdable title and
 * reads its dropdown. Nothing is submitted, and only `#buttonRequest` places a
 * hold, so opening the form is side-effect free.
 */
export async function getLocations(cfg: Config): Promise<PickupLocation[]> {
  const { page } = await primarySession(cfg);
  const hits = await search(cfg, "the", FORMAT_IDS["book"]);
  const withRequest = hits.find((h) => h.requestPos !== undefined);
  if (!withRequest) return [];

  const link = await page.$(`a[href^='javascript:checkRequestLevel'][href*=', ${withRequest.id},']`);
  if (!link) return [];
  await Promise.all([page.waitForLoadState("domcontentloaded"), link.click()]);
  await page.waitForTimeout(1200);

  const opts = await page
    .$$eval("#dropdownPickupOrgs option", (os) =>
      os.map((o) => ({ id: (o as HTMLOptionElement).value, name: (o as HTMLOptionElement).text.trim() })),
    )
    .catch(() => [] as Array<{ id: string; name: string }>);

  // Leave the form without submitting it.
  await gotoStable(page, `${base(cfg)}/polaris/patronaccount/default.aspx?ctx=${ctx(cfg)}`).catch(() => {});

  return opts.filter((o) => o.id && o.id !== "0");
}

export async function currentHoldCount(cfg: Config): Promise<number | null> {
  try {
    return (await getHolds(cfg)).length;
  } catch {
    return null;
  }
}

export async function checkHoldHeadroom(cfg: Config): Promise<void> {
  const count = await currentHoldCount(cfg);
  const limit = holdLimit(cfg);
  if (count !== null && count >= limit) {
    throw new Error(
      `Hold limit reached (${count}/${limit}). Pick up or cancel a hold before requesting more.`,
    );
  }
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/**
 * Place a hold on a BibID.
 *
 * PowerPAC has no addressable hold URL — /polaris/holds/hold.aspx?cn=… lands on
 * error.aspx?BadReq=1. The only way in is the results page's own control,
 * `checkRequestLevel(pos, bibId, level)`, which navigates to request.aspx.
 * So this re-runs the search, finds the row for `bibId`, and drives it.
 *
 * `dropdownPickupOrgs` already defaults to the configured branch (47), but it
 * is set explicitly so a library-side default change can't silently reroute
 * every hold to another branch.
 */
export async function placeHold(
  cfg: Config,
  bibId: string,
  pickup?: string,
  title?: string,
): Promise<boolean> {
  const session = await primarySession(cfg);
  const { page } = session;
  const want = pickup ?? cfg.pickupLocation;
  const titleStr = title ? ` "${title}"` : "";

  try {
    const link = await page.$(`a[href^='javascript:checkRequestLevel'][href*=', ${bibId},']`);
    if (!link) {
      console.error(`Failed to place hold${titleStr}: no request control for bib ${bibId} on this page`);
      return false;
    }

    // The control is a `javascript:` href, so there is no reliable load event to
    // await — `waitForLoadState` resolves instantly against the page we're
    // already on and would race the navigation. Wait for the form itself.
    lastDocStatus.delete(page);
    await link.click();
    const form = await page
      .waitForSelector("#buttonRequest", { timeout: 20_000 })
      .catch(() => null);
    if (!form) {
      const serverErr = await detectServerError(page);
      if (serverErr) throw serverErr;
      const body = clean(await page.innerText("body").catch(() => ""));
      const why = /already|limit|blocked|not permitted|cannot/i.exec(body)?.[0] ?? "no request form appeared";
      console.error(`Failed to place hold${titleStr}: ${why}`);
      return false;
    }

    if (want) {
      await page.selectOption("#dropdownPickupOrgs", want).catch(() => {});
    }
    lastDocStatus.delete(page);
    await page.click("#buttonRequest");
    await page.waitForTimeout(2500);
    const submitErr = await detectServerError(page);
    if (submitErr) throw submitErr;

    // One thing the grid cannot tell us: whether the hold we're about to find
    // is the one we just placed, or one that was already there. `holdsFor` only
    // answers "is bib X held", so re-requesting a held title returns true and
    // logs a placement that never happened — which is exactly how topup's
    // 2026-09-15 duplicate-request loop stayed invisible in the cron log.
    // PowerPAC does say so explicitly, so check for that one phrase first. This
    // is deliberately tighter than the broad regex below: matching loosely on
    // the confirmation page is what produced a false *failure* back on 09-05.
    const preBody = clean(await page.innerText("body").catch(() => ""));
    if (/you already have (a |an )?(hold|request)/i.test(preBody)) {
      console.error(`Failed to place hold${titleStr}: already on hold for this card`);
      return false;
    }

    // Confirm against the account, not against the confirmation page's wording.
    //
    // The first live placement (Once a Mouse, bib 1180912, 2026-09-05) went
    // through — the hold showed up as "Active (since 9/5/2026)" — while a regex
    // over the response text failed to match and reported failure. topup treats
    // a false return as "not found" and retries the title the next morning, so
    // trusting the wording would have meant duplicate requests and a permanently
    // wrong cron summary. Re-reading the requests grid is authoritative and
    // immune to the library rewording its own confirmation page.
    const held = (await holdsFor(cfg, session)).some((h) => h.resource?.id === bibId);
    if (held) {
      console.log(`Hold placed successfully${titleStr}!`);
      return true;
    }

    const body = clean(await page.innerText("body").catch(() => ""));
    const err = /(you already have|limit|blocked|unable|cannot|not permitted)[^.]{0,90}/i.exec(body)?.[0];
    console.error(`Failed to place hold${titleStr}: ${err ?? "hold did not appear in the account afterwards"}`);
    return false;
  } catch (e) {
    console.error(`Failed to place hold${titleStr}: ${String(e)}`);
    return false;
  }
}

/**
 * Cancel a hold by BibID, via the Requests grid's own checkbox + Cancel button.
 * Polaris has no stable per-hold id exposed in the PAC, so the bib link is the
 * handle — which means a duplicate hold on the same bib would be ambiguous.
 * That can't currently happen: the catalog refuses a second hold on one bib.
 */
export async function cancelHold(cfg: Config, bibId: string): Promise<void> {
  const { page } = await primarySession(cfg);
  await gotoStable(page, `${base(cfg)}/polaris/patronaccount/requests.aspx?ctx=${ctx(cfg)}`);
  await page.waitForTimeout(1200);

  // A row with no checkbox is one Polaris won't let you cancel — in practice an
  // already-cancelled or expired request it is still displaying. Report that
  // separately from "not on the page at all", because the two need opposite
  // responses and the old code collapsed them into "No hold found".
  const found = await page.evaluate((bib) => {
    const rows = [...document.querySelectorAll("table.patrongrid tr")];
    for (const tr of rows) {
      const href = tr.querySelector("a[href*='cn=']")?.getAttribute("href") ?? "";
      if (!href.includes(`cn=${bib}`)) continue;
      const box = tr.querySelector("input[type=checkbox]") as HTMLInputElement | null;
      if (!box) {
        const cell = (tr as HTMLTableRowElement).cells[3];
        return { row: true, status: ((cell?.innerText ?? "") as string).trim() };
      }
      box.click();
      return { row: true, status: null };
    }
    return { row: false, status: null };
  }, bibId);

  if (!found.row) throw new Error(`No hold found for bib ${bibId}`);
  if (found.status !== null) {
    throw new Error(`Hold for bib ${bibId} is not cancellable — status "${found.status}"`);
  }

  // `#linkbuttonCancel` by id, not by "an input whose value says Cancel".
  // requests.aspx also carries a *hidden* `input#modalBasic_CancelBtn_Text`
  // (value "Cancel") for the Bootstrap modal, and it precedes the real control
  // in DOM order — so a union selector handed back the invisible one and every
  // cancel died on a 30s "element is not visible" click timeout.
  const cancel = await page.$("a#linkbuttonCancel:visible, a:has-text('Cancel Selected'):visible");
  if (!cancel) throw new Error("Could not find the cancel control on the requests page");
  lastDocStatus.delete(page);
  await Promise.all([page.waitForLoadState("domcontentloaded"), cancel.click()]);
  await page.waitForTimeout(1500);
  const cancelErr = await detectServerError(page);
  if (cancelErr) throw cancelErr;

  // "Cancel Selected" does not cancel anything — it swaps requests.aspx into a
  // confirmation step (same URL, grid replaced by a review list plus
  // `#buttonCancelSubmit` / `#buttonCancelBack`). Without this second click the
  // first one is a no-op, which is exactly how the port's untested version
  // failed: no error, hold still live.
  const submit = await page.$("#buttonCancelSubmit:visible");
  if (!submit) {
    throw new Error("Cancel confirmation step did not appear (no #buttonCancelSubmit)");
  }
  lastDocStatus.delete(page);
  await Promise.all([page.waitForLoadState("domcontentloaded"), submit.click()]);
  await page.waitForTimeout(1500);
  const submitErr = await detectServerError(page);
  if (submitErr) throw submitErr;

  // Confirm by re-reading the grid, for the same reason `placeHold` does: the
  // page's own wording is not a contract, and a cancel that silently no-ops
  // leaves topup counting a hold that the library still thinks is live.
  //
  // Poll rather than read once. The grid lags the submit by a second or two —
  // a single immediate read reported a *successful* cancel as failed, which is
  // the more expensive direction to be wrong in: the caller retries, and the
  // retry is what would re-place the hold.
  for (let i = 0; ; i++) {
    const still = await holdsFor(cfg, await primarySession(cfg));
    if (!still.some((h) => h.id === bibId)) return;
    if (i === 3) {
      throw new Error(`Cancel did not take effect — bib ${bibId} is still on the requests page`);
    }
    await page.waitForTimeout(2000);
  }
}
