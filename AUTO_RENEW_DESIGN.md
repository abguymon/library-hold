# Auto-Renewal — Design Notes & Decisions

Companion to [`AUTO_RENEW.md`](AUTO_RENEW.md) (which is the *operational* guide:
how it works, how to seed a profile, how to deploy). This doc records the
*design* decisions and the alternatives we considered, so future-me doesn't
re-litigate them.

## TL;DR

- **Keep it scripted (Playwright), not agent-driven.** An LLM browser agent
  (Hermes / OpenClaw / browser-use / Skyvern) would not have solved the part that
  was actually hard (auth/session), and would add cost, non-determinism, and a
  dependency we don't want on an unattended daily cron.
- **The code is *mostly* as clean as it needs to be, but a light shared harness
  is worth extracting** if we add a third publisher. Don't build a heavyweight
  framework — the per-site logic is genuinely different and should stay separate.

## Decision 1: scripted Playwright, not an LLM agent

We evaluated making the renewers "agent-driven" with an LLM browser agent
(Hermes Agent from Nous Research, OpenClaw, or the underlying
browser-use / Stagehand / Skyvern). **Decision: no, stay with deterministic
Playwright scripts.**

Why:

1. **The hard part was auth, not DOM navigation.** Every painful problem in the
   WSJ bring-up was session/identity, not "find the button":
   - Dow Jones SSO rejecting a restored session because of a spoofed UA / stealth
     fingerprint.
   - Needing a `wsj.com` warm-up to trigger `prompt=none` silent auth.
   - The `djcs_auto` token rotating on each use (persistent-profile-only).
   - Cookie encryption portability (`--password-store=basic`).
   - PerimeterX flagging an automated login.

   An LLM agent reasons about *what's on the page*; none of the above is a
   page-comprehension problem. An agent would have hit the exact same logged-out
   `/register` page and been equally stuck. So the marquee benefit of agents
   (figuring out an unfamiliar UI) doesn't apply to our bottleneck.

2. **Cost & determinism for an unattended cron.** Agentic browsing runs ~$0.02–0.50
   per task and is non-deterministic (≈70–85% success on novel tasks), vs. scripted
   Playwright at ≈$0 and ≈100% on known pages. This runs unattended, daily, per
   publisher, on a home server — predictability and zero marginal cost matter more
   than adaptability. ([digitalapplied](https://www.digitalapplied.com/blog/browser-automation-ai-agents-playwright-stagehand-2026),
   [dev.to framework wars](https://dev.to/stevengonsalvez/browser-tools-for-ai-agents-part-2-the-framework-wars-browser-use-stagehand-skyvern-4gn))

3. **Debuggability.** When a script breaks it fails loudly and `saveDebug` dumps a
   screenshot + HTML + URL — that's how the WSJ flow got fixed quickly. An agent's
   failure ("I couldn't complete the task") is opaque and slow to diagnose.

4. **Right-sizing.** Hermes and OpenClaw are full agent *platforms* (chat-app
   gateways, persistent memory, skill libraries, multi-model routing). Adopting one
   to "click REGISTER once a day" is enormous overkill and a large new dependency
   surface.

**When to revisit:** if a publisher starts changing its redemption UI often enough
that selector maintenance becomes a real burden. The measured middle ground then
is **not** a full agent but a Stagehand-style *cached-selector* approach: resolve
selectors with an LLM only on a cache miss, then replay deterministically. That
keeps cost/determinism while self-healing on layout changes. We're nowhere near
needing it — the redemption pages are stable; the churn is in auth, which caching
wouldn't help either.

## Decision 2: how much to abstract NYT vs WSJ

Today `lib/nyt.ts` (~425 lines) and `lib/wsj.ts` (~317 lines) are independent, with
some duplicated mechanics. **Assessment: the duplication is real but moderate; a
light refactor is worth it mainly as insurance for a third publisher.**

### What's genuinely shared (worth extracting)

- Persistent-profile launch + `mkdir` of the per-account profile dir.
- `saveDebug` (screenshot + URL + HTML) — nearly identical in both.
- The per-account loop + result/error aggregation in `renew*()`.
- The "poll a list of success indicators until timeout" confirmation helper.
- The CLI command shape (`cmd*` + `program.command(...)`) — `cmdNyt`/`cmdWsj` are
  near-twins.
- Docker is *already* shared (one image, `RENEW_CMD` selects the subcommand).

### What is genuinely different (must stay per-site)

- **Browser config:** NYT uses the stealth plugin + a spoofed UA; WSJ must use
  neither (Dow Jones validates the real fingerprint). This is a real divergence,
  not incidental — so launch options must be *parameters*, not a shared constant.
- **The redeem flow:** NYT = optional login (email/password + CapSolver) over
  per-product gift-code URLs; WSJ = `wsj.com` warm-up → `/register` vs
  `/welcome-back` branch → custom checkboxes → REGISTER. These share no meaningful
  steps.
- **Success indicators.**

### Recommended shape (if/when we refactor)

A small **harness + strategy** split (the same pattern the multi-store
"free-game-claimer" projects use, and the Page Object / Strategy patterns from test
automation):

```
lib/renew/
  harness.ts     // launchProfile(account, browserCfg), saveDebug,
                 // pollForConfirmation(checks, timeout), runForAccounts(...)
  cli.ts         // makeRenewCommand(name, description, renewer) factory
  nyt.ts         // exports a Renewer: { browserCfg, redeem(ctx, account, log) }
  wsj.ts         // exports a Renewer: { browserCfg, redeem(ctx, account, log) }
```

A `Renewer` declares its `browserCfg` (stealth? UA? args?) and implements
`redeem()`; the harness owns launch, profile, debug, the account loop, and
confirmation polling. This removes ~120–150 lines of duplication and makes adding
a publisher a single small file.

**Caveat — don't over-abstract.** Resist forcing NYT's login flow and WSJ's
warm-up into one "unified" flow; they're different on purpose. The shared layer
should be the *mechanics* (launch/profile/debug/poll/CLI), not the *redemption
logic*.

### Priority

**Low, until there's a third publisher.** With two implementations the duplication
is tolerable and the code is readable. The moment we add a third (the library
offers other databases too), do the harness extraction first so the third one is a
~50-line strategy rather than a third 300-line copy.

## Prior art / references

- **[StevanFreeborn/nytimes-sub-renewal](https://github.com/StevanFreeborn/nytimes-sub-renewal)**
  — the closest direct comparable: Playwright automating NYT renewal via a library
  card. Confirms the scripted-Playwright approach is the norm for this exact task.
- **"Free game claimer" projects** (Epic/Prime/GOG/Steam auto-claim on a schedule,
  Docker + Playwright + Discord notifications) — the best architectural analog for
  *multi-target scheduled claiming*; they use a per-store plugin/strategy layout,
  which is what "Decision 2" recommends.
- **[Camoufox](https://camoufox.com/)** — anti-detection Firefox build some of
  these projects use. Not needed for us: the seeded-profile approach means we never
  hit the bot-detection wall (we don't run the login flow in automation).
- **Agent framework comparisons:**
  [Playwright vs Stagehand](https://www.digitalapplied.com/blog/browser-automation-ai-agents-playwright-stagehand-2026),
  [framework wars (browser-use / Stagehand / Skyvern)](https://dev.to/stevengonsalvez/browser-tools-for-ai-agents-part-2-the-framework-wars-browser-use-stagehand-skyvern-4gn),
  [Hermes Agent](https://hermes-agent.nousresearch.com/),
  [OpenClaw](https://docs.openclaw.ai/tools/browser).
- **Patterns:** Page Object Model + Strategy pattern for multi-site automation
  ([BrowserStack](https://www.browserstack.com/guide/design-patterns-in-automation-framework)).
