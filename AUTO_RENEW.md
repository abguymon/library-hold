# Auto-Renewal (NYT & WSJ)

Many public libraries offer free digital passes to the **New York Times** and
**Wall Street Journal** that grant a fixed-length pass (typically 24h–7d) which
must be re-redeemed periodically. This documents the optional `nyt` and `wsj`
subcommands that automate re-redemption on a schedule.

| Publisher | Command | Typical Window | Cron |
|-----------|---------|----------------|------|
| NYT | `library-hold nyt` | 1–7 days | daily |
| WSJ | `library-hold wsj` | 72 hours | daily |

## How it works (shared design)

Both flows share the same core idea: a **seeded, already-logged-in browser
profile** navigates to your library's **redemption URL** and re-redeems. Once
the profile holds a logged-in session, the login/SSO flow is skipped, avoiding
anti-bot / CAPTCHA login walls.

- **Persistent per-account profile** via `rebrowser-playwright`
  (`launchPersistentContext`). Stored under `~/.library-hold/{nyt,wsj}-profiles/<account>`.
- **Library redemption URLs** configured via env vars or `config.json` — never
  hardcoded in source.
- **One Docker image** (`Dockerfile`): Node + real Chrome + Xvfb. The
  entrypoint selects the subcommand from `RENEW_CMD` for the `nyt`/`wsj`
  compose services.
- **Debug capture**: failed runs save screenshot + URL + HTML to
  `{nyt,wsj}-profile/<account>/_debug/` for inspection.
- **Verification (NYT)**: confirmation pages are not trusted alone. Each run
  reads `nytimes.com/account/subscription/overview` before and after, checking
  `included-benefit:<PRODUCT>` blocks. A signed-out profile fails up front, and
  a redemption without an active entitlement afterwards is reported as a failure.

Source layout:

- `lib/nyt.ts` / `lib/wsj.ts` — core automation (`renewNyt` / `renewWsj`)
- `lib/browser-profile.ts` — stale Chrome `SingletonLock` cleanup across Docker runs
- `lib/config.ts` — `nytAccounts`, `nytRedeemUrls`, `wsjAccounts`, `wsjRedeemUrl`, `browserTimezone`, `capsolverApiKey`
- `cli/index.ts` — `nyt` and `wsj` subcommands

## NYT

- **Redeem URLs**: configure one URL per product (`news`, `cooking`, `games`)
  via `NYT_REDEEM_URLS` or `nytRedeemUrls` in `~/.library-hold/config.json`,
  using the redemption links provided by your library's digital resources portal.
  If your library rotates its gift codes, update the URLs in `.env` / config.
- **Command**: `library-hold nyt [--account <name>] [--products news,cooking,games] [--headless]`
- **Bot detection note**: cold (unauthenticated) logins from headless/server IPs
  are commonly challenged by DataDome. Seeding a logged-in Chrome profile from a
  residential IP sidesteps the login flow entirely.

## WSJ

- **Redeem URL**: configure your library's `partner.wsj.com` redemption link via
  `WSJ_REDEEM_URL` or `wsjRedeemUrl` in `~/.library-hold/config.json`.
- **Command**: `library-hold wsj [--account <name>] [--headless]`

### WSJ-specific behaviors (differs from NYT)

- **No stealth, no UA spoof.** Unlike `lib/nyt.ts`, WSJ uses native Chrome's
  User-Agent and **no** stealth plugin. Dow Jones SSO validates the restored
  session against the real fingerprint; spoofing causes the session to appear
  logged out.
- **Session warm-up is required.** Going straight to the redeem URL can land
  logged-out on `/register`. `lib/wsj.ts` first loads `https://www.wsj.com/` to
  trigger Dow Jones' silent SSO (`prompt=none`), then navigates to the redeem URL
  (retried up to 4×).
- **Two terminal states:**
  - `…/register` (logged in) → unchecks marketing opt-in, checks the required
    Terms checkbox, clicks **REGISTER** → redirects to `www.wsj.com` (`renewed`).
  - `…/welcome-back` ("Looks like you already have a subscription") → access is
    already active → treated as success (`active`).
- **Custom checkboxes.** The Terms/marketing `<input>` elements are visually
  hidden behind styled controls, so `lib/wsj.ts` drives them via in-page clicks
  and verifies their resulting `.checked` state.
- **Persistent profile only.** Dow Jones rotates session tokens (`djcs_auto`) on
  each silent auth. Always run against the persistent profile volume — running
  against a throwaway copy consumes a rotation and invalidates the saved seed.

## Config

`~/.library-hold/config.json`:

```json
{
  "nytAccounts": [
    { "name": "alice", "email": "alice@example.com", "password": "..." }
  ],
  "nytRedeemUrls": {
    "news": "https://www.nytimes.com/subscription/redeem?...",
    "cooking": "https://www.nytimes.com/subscription/redeem/cooking?...",
    "games": "https://www.nytimes.com/subscription/redeem/games?..."
  },
  "wsjAccounts": [
    { "name": "alice" }
  ],
  "wsjRedeemUrl": "https://partner.wsj.com/p/<partner-id>/enter-redemption-code/<CODE>",
  "browserTimezone": "America/New_York"
}
```

Or via `.env` / environment variables:

```env
NYT_ACCOUNTS='[{"name":"alice","email":"alice@example.com","password":"..."}]'
NYT_REDEEM_URLS='{"news":"https://www.nytimes.com/subscription/redeem?...","cooking":"...","games":"..."}'
WSJ_ACCOUNTS='[{"name":"alice"}]'
WSJ_REDEEM_URL=https://partner.wsj.com/p/<partner-id>/enter-redemption-code/<CODE>
BROWSER_TIMEZONE=America/New_York
```

## One-time profile seeding

The persistent browser profile must hold a logged-in session first. Do this once
per account on a desktop machine (residential IP, real Chrome), then transfer
the profile into the server's Docker volume.

```bash
# On a desktop machine
git clone https://github.com/abguymon/library-hold.git && cd library-hold
npm install
npx playwright install chrome

# --- NYT ---
export NYT_ACCOUNTS='[{"name":"alice","email":"alice@example.com","password":"..."}]'
export NYT_REDEEM_URLS='{"news":"https://www.nytimes.com/subscription/redeem?..."}'
npm run dev -- nyt --account alice --products news
# A real Chrome window opens. Sign in if prompted and complete one redemption.

# --- WSJ ---
# Seed WSJ in a plain, non-automated browser window with `--password-store=basic`
# so cookies are portable to a headless Linux container without a system keyring.
mkdir -p ~/.library-hold/wsj-profiles/alice
chromium --user-data-dir="$HOME/.library-hold/wsj-profiles/alice" \
    --password-store=basic --no-first-run --no-default-browser-check \
    https://accounts.wsj.com/login
# Sign in to WSJ, then fully close the browser so cookies flush.

# Bundle and transfer the profiles
rm -f ~/.library-hold/wsj-profiles/alice/Singleton*
tar czf nyt-profile-alice.tar.gz -C ~/.library-hold/nyt-profiles alice
tar czf wsj-profile-alice.tar.gz -C ~/.library-hold/wsj-profiles alice
scp nyt-profile-alice.tar.gz wsj-profile-alice.tar.gz server:~/

# On the server — unpack into the Docker volumes and fix ownership (uid 1000)
docker run --rm -v library-hold_nyt-profile:/data \
    -v ~/nyt-profile-alice.tar.gz:/in.tgz:ro \
    alpine sh -c 'cd /data && tar xzf /in.tgz && chown -R 1000:1000 /data'
docker run --rm -v library-hold_wsj-profile:/data \
    -v ~/wsj-profile-alice.tar.gz:/in.tgz:ro \
    alpine sh -c 'rm -rf /data/alice && cd /data && tar xzf /in.tgz && chown -R 1000:1000 /data'
```

## Deploy

Run via cron (services are profile-gated so `docker compose up` starts nothing):

```bash
docker compose --profile nyt run --rm nyt
docker compose --profile wsj run --rm wsj

# Single account / subset
docker compose --profile nyt run --rm nyt --account alice --products news
docker compose --profile wsj run --rm wsj --account alice
```

A non-zero exit code means at least one renewal failed; check stdout/stderr and
the `_debug/` capture in the relevant profile volume.
