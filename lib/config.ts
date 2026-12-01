import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const CONFIG_DIR = path.join(os.homedir(), ".library-hold");
export const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");

export interface NytAccount {
  name: string;       // display name, also used as browser profile subdirectory
  email: string;
  password: string;
}

export interface WsjAccount {
  name: string;       // display name, also used as browser profile subdirectory
  // email/password are optional: the production path uses a seeded, already
  // logged-in browser profile, so credentials are never typed. They're kept for
  // a possible cold-profile login fallback and for logging which account ran.
  email?: string;
  password?: string;
}

/**
 * An additional library card in the household, beyond the primary one.
 *
 * Holds are only ever placed on the primary card (the hold limit is per
 * patron), but checkouts and holds are read from every card: a book picked up
 * on someone else's card is still a book we have, and topup must not re-request
 * it. Each card carries its own token pair — a bearer is scoped to one patron.
 */
export interface LibraryCard {
  name: string;              // label used in output and by `cards remove`
  cardNumber: string;
  pin: string;
  bearerToken?: string;
  refreshToken?: string;
}

/** Persisted configuration. */
export interface Config {
  // Library auth (Polaris PowerPAC)
  cardNumber?: string;
  pin?: string;
  bearerToken?: string;
  refreshToken?: string;
  patronId?: string;
  cardName?: string;         // label for the primary card (default: "primary")

  /**
   * Other household cards, read-only as far as holds go. See LibraryCard —
   * these exist so topup and history see the whole household's books.
   */
  extraCards?: LibraryCard[];

  // Library preferences
  pickupLocation?: string;
  libraryDomain?: string;    // e.g. "catalog.example-library.org" (Polaris PowerPAC host)
  libraryHomeCode?: string;  // Polaris ctx org ID, e.g. "1"
  holdLimit?: number;        // default: 15

  // Hardcover backend — source of the topup queue
  hardcoverToken?: string;   // Bearer token from https://hardcover.app/account/api
  hardcoverListId?: number;  // ID of the Hardcover list topup pulls from

  /**
   * How many of each topup run's placements to reserve for the newest end of
   * the queue. The queue is append-only (Hardcover ignores list position), so
   * without this a long seeded backlog starves everything added later.
   * Default 0 — drain strictly front-first.
   */
  topupMix?: number;

  // Checkout/hold history lists (populated by `history sync`)
  historyPictureBooksListId?: number; // picture books we've checked out/held
  historyBooksListId?: number;        // all other books we've checked out/held

  // NYT auto-renewal
  nytAccounts?: NytAccount[];
  nytRedeemUrls?: Partial<Record<"news" | "cooking" | "games", string>>;
  capsolverApiKey?: string;

  // WSJ auto-renewal
  wsjAccounts?: WsjAccount[];
  wsjRedeemUrl?: string;     // partner.wsj.com redemption link (library-specific)

  // Browser locale/timezone for NYT/WSJ Playwright contexts (e.g. "America/New_York")
  browserTimezone?: string;
}

/**
 * Load config, merging environment variables as defaults with the JSON file
 * taking precedence (so persisted credentials from the file win over env vars).
 *
 * Environment variables (useful for Docker deployments):
 *   LIBRARY_CARD        — library card number
 *   LIBRARY_PIN         — library PIN
 *   LIBRARY_EXTRA_CARDS — JSON [{"name":"...","cardNumber":"...","pin":"..."}]
 *   LIBRARY_DOMAIN      — Polaris PowerPAC host, e.g. "catalog.example-library.org"
 *   LIBRARY_HOME_CODE   — Polaris ctx org ID (default: "1")
 *   LIBRARY_PICKUP      — default pickup location id (optional; uses account default)
 *   HOLD_LIMIT          — per-patron hold cap
 *   HARDCOVER_TOKEN     — bearer token from hardcover.app/account/api
 *   HARDCOVER_LIST_ID   — Hardcover list id to use as the topup queue
 *   TOPUP_MIX           — holds per run reserved for the newest end of the queue
 *   HISTORY_PICTURE_LIST_ID — Hardcover list id for picture-book history
 *   HISTORY_BOOKS_LIST_ID   — Hardcover list id for other-book history
 *   NYT_ACCOUNTS        — JSON [{"name":"...","email":"...","password":"..."}]
 *   NYT_REDEEM_URLS     — JSON {"news":"https://...","cooking":"https://...","games":"https://..."}
 *   WSJ_ACCOUNTS        — JSON [{"name":"..."}]
 *   WSJ_REDEEM_URL      — library's partner.wsj.com redemption link
 *   BROWSER_TIMEZONE    — IANA timezone for NYT/WSJ browser contexts (falls back to TZ)
 */
export function loadConfig(): Config {
  const fromEnv: Config = {};
  if (process.env["LIBRARY_CARD"])      fromEnv.cardNumber      = process.env["LIBRARY_CARD"];
  if (process.env["LIBRARY_PIN"])       fromEnv.pin             = process.env["LIBRARY_PIN"];
  if (process.env["LIBRARY_DOMAIN"])    fromEnv.libraryDomain   = process.env["LIBRARY_DOMAIN"];
  if (process.env["LIBRARY_HOME_CODE"]) fromEnv.libraryHomeCode = process.env["LIBRARY_HOME_CODE"];
  if (process.env["LIBRARY_PICKUP"])    fromEnv.pickupLocation  = process.env["LIBRARY_PICKUP"];
  if (process.env["HARDCOVER_TOKEN"])   fromEnv.hardcoverToken  = process.env["HARDCOVER_TOKEN"];
  const limit = parseInt(process.env["HOLD_LIMIT"] ?? "", 10);
  if (!isNaN(limit) && limit > 0)       fromEnv.holdLimit       = limit;
  const listId = parseInt(process.env["HARDCOVER_LIST_ID"] ?? "", 10);
  if (!isNaN(listId) && listId > 0)     fromEnv.hardcoverListId = listId;
  const mix = parseInt(process.env["TOPUP_MIX"] ?? "", 10);
  if (!isNaN(mix) && mix >= 0)          fromEnv.topupMix        = mix;
  const picId = parseInt(process.env["HISTORY_PICTURE_LIST_ID"] ?? "", 10);
  if (!isNaN(picId) && picId > 0)       fromEnv.historyPictureBooksListId = picId;
  const histBkId = parseInt(process.env["HISTORY_BOOKS_LIST_ID"] ?? "", 10);
  if (!isNaN(histBkId) && histBkId > 0) fromEnv.historyBooksListId = histBkId;

  if (process.env["LIBRARY_EXTRA_CARDS"]) {
    try {
      const parsed = JSON.parse(process.env["LIBRARY_EXTRA_CARDS"]) as LibraryCard[];
      // Drop malformed entries rather than letting a typo silently become a
      // card that can never authenticate — a missing card means topup stops
      // seeing that patron's books, which is the bug this whole thing prevents.
      const cards = (Array.isArray(parsed) ? parsed : []).filter(
        (c) => c && typeof c.name === "string" && c.cardNumber && c.pin,
      );
      if (cards.length) fromEnv.extraCards = cards;
    } catch { /* invalid JSON — skip */ }
  }

  if (process.env["CAPSOLVER_API_KEY"]) fromEnv.capsolverApiKey = process.env["CAPSOLVER_API_KEY"];
  if (process.env["NYT_ACCOUNTS"]) {
    try {
      fromEnv.nytAccounts = JSON.parse(process.env["NYT_ACCOUNTS"]) as NytAccount[];
    } catch { /* invalid JSON — skip */ }
  }
  if (process.env["NYT_REDEEM_URLS"]) {
    try {
      fromEnv.nytRedeemUrls = JSON.parse(process.env["NYT_REDEEM_URLS"]) as Partial<
        Record<"news" | "cooking" | "games", string>
      >;
    } catch { /* invalid JSON — skip */ }
  }

  if (process.env["WSJ_REDEEM_URL"]) fromEnv.wsjRedeemUrl = process.env["WSJ_REDEEM_URL"];
  if (process.env["WSJ_ACCOUNTS"]) {
    try {
      fromEnv.wsjAccounts = JSON.parse(process.env["WSJ_ACCOUNTS"]) as WsjAccount[];
    } catch { /* invalid JSON — skip */ }
  }

  if (process.env["BROWSER_TIMEZONE"] || process.env["TZ"]) {
    fromEnv.browserTimezone = process.env["BROWSER_TIMEZONE"] || process.env["TZ"];
  }

  if (!fs.existsSync(CONFIG_PATH)) return fromEnv;
  try {
    const fromFile = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as Config;
    // File wins for persisted credentials; fall back to env vars for unset keys.
    return { ...fromEnv, ...fromFile };
  } catch {
    return fromEnv;
  }
}

export function saveConfig(cfg: Config): void {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), { mode: 0o600 });
}
