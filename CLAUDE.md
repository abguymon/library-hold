# CLAUDE.md

This file provides guidance to coding agents working in this repository.

## What this project is

A TypeScript CLI for managing library holds at **Polaris PowerPAC** public library catalogs, with a [Hardcover](https://hardcover.app) list as the curation backend. The signature feature is `topup`: keep ~10 library holds active from a curated Hardcover reading queue, paired with `history sync` to track checkouts/holds and prune checked-out books from the queue.

**CLI-only.** Everything is driven through the terminal and cron (no web UI or listening ports).

## Install & dev

```bash
npm install               # deps (commander, playwright, tsx, tsc)
npx playwright install chrome
npm run dev -- --help     # run CLI from source (tsx)
npm run build             # compile CLI to dist/
npm install -g .          # install the global `library-hold` binary
```

Node ≥ 18.

## Top-level layout

```
cli/index.ts            # CLI entry point (commander)
lib/
  config.ts             # ~/.library-hold/config.json + env var loader (chmod 600)
  polaris.ts            # Polaris PowerPAC client, driven through Playwright
  hardcover.ts          # Hardcover GraphQL client (queue, lists, mutations)
  topup.ts              # Core topup engine: Hardcover queue → library holds
  history.ts            # Checkout/hold history engine (→ Hardcover history lists + queue prune)
  picture-books.ts      # Loader/filter for data/picture-books.json (seed only)
  nyt.ts                # Optional NYT library pass auto-renewal
  wsj.ts                # Optional WSJ library pass auto-renewal
  browser-profile.ts    # Stale Chrome SingletonLock cleanup for Docker profiles
data/picture-books.json # Bundled Caldecott + NYT Best Illustrated titles (seed input)
Dockerfile              # Unified Node + Playwright + Chrome + Xvfb image
docker-compose.yml      # On-demand cli/nyt/wsj services (compose profiles)
```

## Architecture

### Config

Single JSON file at `~/.library-hold/config.json` (mode 600). Loaded once per CLI invocation via `loadConfig()`. Environment variables (`LIBRARY_*`, `HARDCOVER_*`, `HISTORY_*`, `NYT_*`, `WSJ_*`, `BROWSER_TIMEZONE`) act as defaults; the JSON file takes precedence for persisted credentials.

### Household cards

`cfg.extraCards: LibraryCard[]` holds additional patron cards.

- **Writes go to the primary card only.** `placeHold`/`cancelHold` and `holdLimit` apply only to the primary card.
- **Reads span every card.** `getHoldsAllCards` / `getCheckoutsAllCards` return `CardItems<T>[]`; `flattenCards` tags each item with its `card` name. `forEachCard` deliberately throws if any card fails to authenticate so `topup` never runs with a partial view of household books.

### Polaris ([lib/polaris.ts](lib/polaris.ts))

PowerPAC is classic ASP.NET WebForms, so this client drives Chrome via Playwright.

- **Sessions.** `openSession` logs in per card (with retry on empty-form flakes and Playwright timeouts) and caches the browser for the process; `cli/index.ts` calls `closeSessions()` on every exit path and exits cleanly after stdout flushes.
- **Serialized page ops.** Each session has one tab; `readGrid` and `getItemDetail` serialize through `withPage()` so concurrent reads never abort each other's navigations.
- **IDs are Polaris BibIDs** (integers per edition), so `topup` checks both title and author surname before placing a hold, and filters searches to books (`FORMAT_IDS.book = "bks"`).
- **`placeHold` reuses the current search results page** via `checkRequestLevel(pos, bibId, 1)` and confirms placement by re-reading `requests.aspx`.
- **Cancelled/expired holds stay in `requests.aspx`.** `holdsFor` filters `DEAD_HOLD_STATUS` (`cancelled|expired|unclaimed|not supplied`) as a deny-list so dead holds don't inflate `totalHolds`.
- **`getItemDetail` navigates to `/polaris/view.aspx?cn=<bibId>`** (not `search/title.aspx`, which redirects to the blank search page) to scrape `.nsm-brief-primary-author-group` and the MARC 300 `Description:`.

### Hardcover ([lib/hardcover.ts](lib/hardcover.ts))

GraphQL client against `https://api.hardcover.app/v1/graphql` with request pacing (`pace()`) and retry/backoff on 429/5xx (failing fast if `Retry-After` exceeds 60s, i.e., daily quota exhausted).

- Hardcover rejects `_ilike` server-wide (HTTP 403): title lookups use Typesense `search`, list lookups match client-side, and author/publisher lookups in `new-book` use `_eq`.
- Hardcover ignores `list_books.position` when ordering; `topup --mix <n>` mitigates this by pulling from both the newest and oldest ends of the queue.
- Status IDs retiring a book from the queue: `3` (Read), `5` (DNF), `6` (Ignored).
- `normalizeTitle` strips diacritics (`NFKD`), splits on both `:` and `;`, normalizes `&` → `and`, drops leading articles, and collapses punctuation.

### History engine ([lib/history.ts](lib/history.ts))

1. Pulls current checkouts + holds across every household card.
2. Filters non-books via `isBookItem` (deny-list before allow-list, checking shelf call number first and format icon `alt` second). Checked-out items that match an entry in the Hardcover queue are still kept solely for queue pruning even if Polaris mis-tags their format icon.
3. Fetches catalog detail (`view.aspx`) for author and MARC 300 extent, then matches Hardcover via ISBN → title + cleaned author (with main-title fallback).
4. Classifies picture book vs. other in strict order: **call number** → **MARC 300 extent** → **Hardcover page count/tags**.
5. Adds matched books to the two history lists (idempotent) and prunes **checked-out** books from the topup queue (by `bookId`, falling back to normalized/prefix title match).

## Build & deployment

```bash
docker compose --profile cli build
docker compose run --rm cli topup --dry-run
docker compose run --rm cli history sync
docker compose --profile nyt run --rm nyt
docker compose --profile wsj run --rm wsj
```

## Notes for changes

- **Don't reintroduce a local book-tracking file** — Hardcover is the source of truth.
- **Keep `data/picture-books.json` seed-only** — runtime commands must not import it.
- **Never hardcode personal library domains, branch IDs, card numbers, or institutional NYT/WSJ redemption codes** — everything library-specific belongs in `.env` or `~/.library-hold/config.json`.
- **Keep `isBookItem` deny-list before allow-list** — catalogs label audio read-alongs as "Audio-Enabled Book", which `/book/i` would otherwise match.
- **Never lower `new-book` duplicate guards** — `insert_book` writes directly to Hardcover's public catalog without server-side deduplication.
