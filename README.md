# library-hold

Manage library holds at any **Polaris PowerPAC** public library catalog from the terminal — with a [Hardcover](https://hardcover.app) list as the curation backend.

- **Hardcover-driven topup** — curate books in a Hardcover list; `library-hold topup` keeps a steady queue of holds active at your library.
- **Checkout & hold history** — `library-hold history sync` logs what passes through your household cards into Hardcover history lists and prunes checked-out books from the queue.
- **Multi-card household support** — reads holds and checkouts across every household library card so books picked up on another card are never re-requested.
- **Optional NYT / WSJ pass renewal** — scheduled Playwright automation for libraries that offer free digital passes (see [`AUTO_RENEW.md`](AUTO_RENEW.md)).
- **Runs from cron** — daily history sync and topup, in Docker or directly on the host.

---

## Why this exists

I love reading to my daughter. The picture book section at the library is hit or miss — a lot of low-quality books mixed in, and browsing the catalog manually every week got tedious fast. I wanted a way to always have a curated set of great picture books ready to pick up, without thinking about it.

The model: curate a Hardcover list of books I want from the library. The `topup` command places library holds for the queue, keeping the queue-derived hold count near a target (default 10). When a book is checked out (or marked Read/DNF/Ignored in Hardcover), it stops getting requested. Every library trip has something worth reading.

To get started, you can seed your Hardcover list from two bundled award lists with [`library-hold seed`](#library-hold-seed):

- [**Caldecott Medal and Honor**](https://en.wikipedia.org/wiki/Caldecott_Medal) titles (1938–), American librarians' picture-book canon.
- [**New York Times / New York Public Library Best Illustrated Children's Books**](https://www.nytimes.com/spotlight/best-illustrated-childrens-books) (2003–), judged on artistic merit alone and open to international and translated work.

---

## Contents

- [CLI](#cli)
  - [Install](#install)
  - [First-time setup](#first-time-setup)
  - [Hardcover commands](#hardcover-commands)
  - [Topup](#topup)
  - [History](#history)
  - [Catalog commands](#catalog-commands)
  - [Cron automation](#cron-automation)
- [Docker deployment](#docker-deployment)
- [Per-library configuration](#per-library-configuration)
- [Config file](#config-file)
- [Security](#security)

---

## CLI

### Install

Requires Node.js 18+ and Chrome (installed via Playwright, since Polaris PowerPAC is driven through Playwright).

```bash
git clone https://github.com/abguymon/library-hold.git
cd library-hold
npm install
npx playwright install chrome
npm run build              # compiles TypeScript to dist/
npm install -g .           # makes `library-hold` available globally
```

For development without a build step:
```bash
npm run dev -- --help
```

---

### First-time setup

Three connections to wire up: your Polaris library catalog, your Hardcover account, and an active Hardcover list to use as the topup queue.

**1. Configure your Polaris catalog & log in**

Find your library's Polaris PowerPAC hostname and org/home code by opening your catalog in a browser — the URL will look like:
`https://catalog.example-library.org/polaris/default.aspx?ctx=21.1033.0.0.5`
(Here the domain is `catalog.example-library.org` and the org/home code is `21`.)

```bash
library-hold configure
library-hold login
```

`login` prompts for your library card number and PIN, verifies them against PowerPAC, and saves them to `~/.library-hold/config.json` (`chmod 600`).

**2. Log in to Hardcover**

Grab a bearer token from <https://hardcover.app/account/api>, then:

```bash
library-hold hardcover login
```

**3. Pick a Hardcover list as the topup queue**

```bash
library-hold hardcover lists                              # browse your lists
library-hold hardcover list "Library queue" --create      # create + activate
```

**4. (Optional) Seed it from the bundled award lists**

```bash
library-hold seed --dry-run                    # preview Caldecott matches
library-hold seed                              # ~380 Caldecott medal/honor titles
library-hold seed --collection nyt             # ~220 NYT/NYPL Best Illustrated titles
library-hold seed --collection all             # both, deduped
```

The bundled lists are one-shot input — after seeding, Hardcover is the source of truth and you curate further from there.

Seed order is queue order (Hardcover ignores list position and orders by insertion), so seeding both puts Caldecott first, then NYT oldest-first. That leaves the most recent art books at the very back of the queue, where [`topup --mix`](#topup) pulls from first.

**5. (Optional, recommended for households) Add your other library cards**

```bash
library-hold cards add --name partner     # prompts for card number + PIN
library-hold cards                        # list them
```

Holds are only ever placed on the primary card — the hold limit is per patron. Every card you add is **read** by `topup` and `history sync`, so a book checked out on another household card won't be re-requested.

If an extra card fails to authenticate, `topup` and `history sync` fail loudly rather than running with a partial view.

---

### Hardcover commands

#### `library-hold hardcover login`
Store a Hardcover bearer token. Pass `--token <value>` to skip the prompt.

#### `library-hold hardcover lists`
Show your Hardcover lists with IDs and book counts. The active queue is marked.

#### `library-hold hardcover list <name|id>`
Set the active list that `topup` pulls from. Accepts a list name (case-insensitive) or numeric list ID. Pass `--create` to create it if missing.

#### `library-hold hardcover queue`
Show the books currently in the active list. Entries marked Read / DNF / Ignored in Hardcover are tagged and ignored by `topup`.

#### `library-hold hardcover add <title...>`
Find a book on Hardcover and add it to the active queue list.

```bash
library-hold hardcover add "The Snowy Day" --author "Ezra Jack Keats"
library-hold hardcover add "Ahab and the White Whale" --pick 2
```

Matching is strict — when ambiguous, it prints numbered candidates and adds nothing until you re-run with `--pick <n>`. `--dry-run` previews.

#### `library-hold hardcover remove <title...>`
Drop a book from the active queue list.

```bash
library-hold hardcover remove "The Snowy Day" --dry-run
library-hold hardcover remove "The Snowy Day"
```

#### `library-hold hardcover new-book <title...>`
Create a book that doesn't exist in Hardcover's public catalog yet (with strict ISBN and author-bibliography duplicate checks). Always test with `--dry-run` first.

```bash
library-hold hardcover new-book "Ahab and the White Whale" \
  --author "Manuel Marsol" --translator "Chloe Garcia Roberts" \
  --isbn 9798896230052 --also-isbn 9788426394613 \
  --pages 40 --released 2026-05-26 \
  --publisher "NYRB Kids" --format Hardcover \
  --add-to-list --dry-run
```

---

### Topup

#### `library-hold topup [--target 10] [--mix <n>] [--dry-run]`

Bring queue-derived library holds up to the target count. For each book in the Hardcover queue (excluding Read / DNF / Ignored) that isn't already on hold or checked out on any household card, `topup` searches Polaris (filtered to books, `TOM=bks`), verifies both title and author surname, and places a hold — stopping at the target or the library's hold limit.

```bash
library-hold topup
library-hold topup --target 8
library-hold topup --mix 5      # reserve up to 5 placements for the newest end of the queue
library-hold topup --dry-run
```

**`--mix <n>`** reserves up to `n` placements per run for the *newest* end of the queue before filling the rest from the front. Because Hardcover ignores list position and orders by insertion, `--mix` keeps recent additions from sitting behind a large seeded backlog. Set `TOPUP_MIX` (or `topupMix` in config) so cron uses it automatically.

```
Queue-derived holds: 6 / target 10
Hardcover queue size (active): 142
Total library holds: 7/15, headroom: 8

Topup complete. Placed 4 hold(s).

  Placed:
    + Wind Watchers  (newest)
    + Pencil  (newest)
    + Frog and Toad Are Friends
    + Where the Wild Things Are
```

The command is idempotent. When a book is checked out (pruned by `history sync`) or marked Read/DNF/Ignored in Hardcover, `topup` moves on to the next candidate.

#### `library-hold seed`

```bash
library-hold seed [--collection caldecott|nyt|all] [--dry-run]
```

One-shot: looks up each title in the bundled award list on Hardcover and adds it to your active queue list. Requires creator (author or illustrator) agreement so short titles aren't mismatched to unrelated adult books; expect ~10% misses to add manually with `hardcover add --pick` or `hardcover new-book`.

---

### History

#### `library-hold history sync [--dry-run]`

Snapshots current checkouts **and** holds across every household card into two Hardcover history lists — one for picture books, one for everything else — and prunes checked-out books from your topup queue.

- Filters out non-books (audio, music, DVDs, games, kits, puzzles, graphic novels).
- Fetches author and MARC 300 extent from Polaris (`view.aspx?cn=<bibId>`), matching to Hardcover via ISBN (when available) or title + author.
- Classifies picture books from the library's own cataloguing first (shelf call number → MARC 300 extent like `unpaged` / `<= 48 pages` → Hardcover page count as a last resort).
- **Prunes the queue** once a book is checked out (never while merely on hold, and never touching reading status).
- Idempotent — safe to run daily from cron before `topup`.

---

### Catalog commands

Day-to-day interactive use against Polaris PowerPAC:

- `library-hold search <query> [--format <fmt>]` — search the catalog; prints title, author, year, and Polaris BibID.
  - Format options: `book`, `audiobook`, `ebook`, `dvd`, `largeprint`, `musiccd`, `map`, `periodical`.
- `library-hold go <query> [--format <fmt>]` — search, pick a result interactively, and place a hold.
- `library-hold request <bibId> [--pickup <id>]` — place a hold by Polaris BibID.
- `library-hold batch [titles...] [-f <file>] [--format <fmt>]` — batch-request holds for multiple titles, stopping at the hold limit.
- `library-hold holds` / `library-hold checkouts` / `library-hold locations` — list holds (with BibIDs for `cancel`), checkouts (with due dates), or pickup branch IDs.
- `library-hold cancel <bibId> [-y]` — cancel a hold on the primary card.
- `library-hold cards [list | add | remove <name>]` — manage household library cards.

---

### Cron automation

Run `history sync` before `topup` so checked-out books are pruned from the queue before `topup` counts active holds:

```cron
0  7 * * * library-hold history sync
30 7 * * * library-hold topup --target 10
```

---

## Docker deployment

Running in Docker bundles Node, Playwright, Chrome, and Xvfb, and keeps config in a named volume. Every service is profile-gated — `docker compose up` intentionally starts nothing; invoke commands on demand.

### Quick start

1. Copy `.env.example` to `.env` and fill in your library and Hardcover settings:

```bash
cp .env.example .env
```

2. Build the image:

```bash
docker compose --profile cli build
```

3. Run commands:

```bash
docker compose run --rm cli holds
docker compose run --rm cli locations
docker compose run --rm cli topup --dry-run
docker compose run --rm cli history sync

# Optional newspaper pass renewals (see AUTO_RENEW.md)
docker compose --profile nyt run --rm nyt
docker compose --profile wsj run --rm wsj
```

### Environment variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `LIBRARY_DOMAIN` | Yes | — | Polaris PowerPAC hostname (e.g. `catalog.example-library.org`) |
| `LIBRARY_HOME_CODE` | No | `1` | Polaris `ctx` org ID (first number in `?ctx=<orgId>.1033.0.0.5`) |
| `LIBRARY_CARD` | Yes | — | Primary library card number |
| `LIBRARY_PIN` | Yes | — | Primary library PIN |
| `LIBRARY_PICKUP` | No | account default | Pickup branch ID (from `library-hold locations`) |
| `LIBRARY_EXTRA_CARDS` | No | — | JSON array of read-only household cards: `[{"name":"…","cardNumber":"…","pin":"…"}]` |
| `HOLD_LIMIT` | No | `15` | Per-patron hold cap |
| `HARDCOVER_TOKEN` | Yes (for Hardcover) | — | Bearer token from `hardcover.app/account/api` |
| `HARDCOVER_LIST_ID` | Yes (for `topup`) | — | Hardcover list ID used as the topup queue |
| `TOPUP_MIX` | No | `5` in compose, `0` in code | Holds per topup run reserved for the newest end of the queue |
| `HISTORY_PICTURE_LIST_ID` | No | auto-created | Hardcover list ID for picture-book history |
| `HISTORY_BOOKS_LIST_ID` | No | auto-created | Hardcover list ID for other-book history |
| `NYT_ACCOUNTS` | Optional | — | JSON array for `nyt` command (`AUTO_RENEW.md`) |
| `NYT_REDEEM_URLS` | Optional | — | JSON map of library NYT redeem URLs (`{"news":"…","cooking":"…","games":"…"}`) |
| `WSJ_ACCOUNTS` | Optional | — | JSON array for `wsj` command (`AUTO_RENEW.md`) |
| `WSJ_REDEEM_URL` | Optional | — | Library's `partner.wsj.com` redemption URL |
| `BROWSER_TIMEZONE` | No | system `TZ` / UTC | IANA timezone for NYT/WSJ browser contexts |

---

## Per-library configuration

Run `library-hold configure` to set your Polaris domain, org/home code, hold limit, and optional pickup branch ID. Run `library-hold locations` after logging in to inspect your library's pickup branch IDs.

---

## Config file

Located at `~/.library-hold/config.json`, created `chmod 600` on first login.

```json
{
  "cardNumber": "20000000001234",
  "pin": "1234",
  "patronId": "20000000001234",
  "libraryDomain": "catalog.example-library.org",
  "libraryHomeCode": "1",
  "pickupLocation": "1",
  "holdLimit": 15,
  "hardcoverToken": "hc_...",
  "hardcoverListId": 12345
}
```

---

## Security

Credentials are stored in plaintext in `~/.library-hold/config.json` (mode `600`) or `.env`. Never commit `.env` or `config.json` to version control.

There is no network-facing server: the Docker services listen on no ports and are invoked directly via `docker compose run`.
