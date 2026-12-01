import fs from "node:fs";
import path from "node:path";
import { chromium } from "rebrowser-playwright";
import { clearStaleSingletonLocks } from "./browser-profile.js";
import { type WsjAccount, CONFIG_DIR } from "./config.js";

// NOTE: unlike lib/nyt.ts, WSJ does NOT use the stealth plugin or a spoofed
// User-Agent. Dow Jones' SSO validates the session against the browser's real
// fingerprint/UA, so the stealth patches and the fake "Chrome/131" UA caused the
// silently-restored session to be rejected (page came back logged out). Present
// as the plain, native Chrome instead.

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const DEFAULT_WSJ_PROFILE_DIR = path.join(CONFIG_DIR, "wsj-profiles");

// ---------------------------------------------------------------------------
// Result type
// ---------------------------------------------------------------------------

export interface WsjResult {
  account: string;
  redeemed: boolean;
  /** "renewed" = clicked REGISTER; "active" = already-active welcome-back page. */
  status?: "renewed" | "active";
  error?: string;
}

// ---------------------------------------------------------------------------
// Core renewal logic
// ---------------------------------------------------------------------------

export async function renewWsj(opts: {
  account: WsjAccount;
  redeemUrl: string;
  // Default to headed mode (via xvfb on a server) to match the NYT setup —
  // headed Chrome has a cleaner fingerprint than headless.
  headless?: boolean;
  profileDir?: string;
  timezoneId?: string;
  onProgress?: (msg: string) => void;
}): Promise<WsjResult> {
  const {
    account,
    redeemUrl,
    headless = false,
    profileDir = DEFAULT_WSJ_PROFILE_DIR,
    timezoneId = process.env["BROWSER_TIMEZONE"] ||
      process.env["TZ"] ||
      Intl.DateTimeFormat().resolvedOptions().timeZone ||
      "UTC",
    onProgress,
  } = opts;
  const log = onProgress ?? (() => {});

  const accountProfileDir = path.join(profileDir, account.name);
  fs.mkdirSync(accountProfileDir, { recursive: true });
  clearStaleSingletonLocks(accountProfileDir, log);

  const result: WsjResult = { account: account.name, redeemed: false };

  log(`Launching browser for ${account.name}...`);
  const context = await chromium.launchPersistentContext(accountProfileDir, {
    headless,
    channel: "chrome",
    // Minimal args — no automation/stealth flags or UA override (see note above).
    args: ["--no-sandbox"],
    viewport: { width: 1920, height: 1080 },
    locale: "en-US",
    timezoneId,
  });

  try {
    result.status = await redeemWsj(context, redeemUrl, log, accountProfileDir);
    result.redeemed = true;
    log(`  success`);
  } catch (e) {
    result.error = e instanceof Error ? e.message : String(e);
    log(`  FAILED — ${result.error}`);
  } finally {
    await context.close();
  }

  return result;
}

// ---------------------------------------------------------------------------
// Redemption flow
// ---------------------------------------------------------------------------

type Ctx = Awaited<ReturnType<typeof chromium.launchPersistentContext>>;
type Pg = Awaited<ReturnType<Ctx["newPage"]>>;

async function redeemWsj(
  context: Ctx,
  redeemUrl: string,
  log: (msg: string) => void,
  accountProfileDir: string,
): Promise<"renewed" | "active"> {
  const page = await context.newPage();

  try {
    // Best-effort: dismiss a cookie/consent banner, choosing the most
    // privacy-preserving option (reject non-essential) if one appears.
    page.addLocatorHandler(
      page.getByRole("button", { name: /reject all|decline|necessary only|reject/i }),
      async (btn) => {
        await btn.click({ timeout: 1000 }).catch(() => {});
      },
    );

    // Going straight to the redeem URL lands on /p/<id>/register in a logged-out
    // state — partner.wsj.com doesn't trigger the silent SSO on its own. We must
    // first hit www.wsj.com, which kicks off Dow Jones' `prompt=none` silent
    // auth (using the seeded session cookies) and lands back logged in. The
    // round-trip timing varies, so retry until the redeem page shows the
    // logged-in form (no email/password fields).
    const credFields = page.locator(
      'input[type="password"], input[type="email"], input[name*="email" i]',
    );
    let loggedIn = false;
    for (let attempt = 1; attempt <= 4 && !loggedIn; attempt++) {
      await page.goto("https://www.wsj.com/", { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
      await page.waitForLoadState("networkidle", { timeout: 20_000 }).catch(() => {});
      await page.waitForTimeout(4000); // let the prompt=none redirect chain settle
      await page.goto(redeemUrl, { waitUntil: "domcontentloaded", timeout: 60_000 }).catch(() => {});
      await page.waitForLoadState("networkidle", { timeout: 20_000 }).catch(() => {});
      const out = await credFields.first().isVisible({ timeout: 2000 }).catch(() => false);
      loggedIn = !out;
      log(`  warm-up attempt ${attempt}: ${loggedIn ? "logged in" : "still logged out"} (${page.url()})`);
    }

    if (!loggedIn) {
      await saveDebug(page, accountProfileDir, log);
      throw new Error(
        "WSJ register page stayed logged out after warm-up — the seeded session " +
        "has expired or was invalidated. Re-seed the profile (log in once in a " +
        "real browser and re-transfer).",
      );
    }

    // When access is already active, partner.wsj.com shows a "Welcome Back" page
    // ("Looks like you already have a subscription", button "OK, LET'S GO")
    // instead of the register form — there's nothing to redeem. Access is live,
    // so this is a success: a later run (once the window lapses) gets the
    // register form again and renews.
    const welcomeBack =
      /welcome-back/i.test(page.url()) ||
      (await page
        .getByText(/welcome back|already have a subscription/i)
        .first()
        .isVisible({ timeout: 1500 })
        .catch(() => false));
    if (welcomeBack) {
      log("  access already active (welcome-back) — no renewal needed");
      return "active";
    }

    // Uncheck the marketing opt-in (privacy-preserving). It's pre-checked.
    await setMarketingOptOut(page, log);

    // Check the required Terms-of-Use agreement checkbox.
    await checkTermsBox(page, log);

    // Submit: the REGISTER button (re-)grants the 3-day access window.
    const registerBtn = page
      .getByRole("button", { name: /^\s*register\s*$/i })
      .or(page.locator('button[type="submit"], input[type="submit"]'))
      .first();
    await registerBtn.waitFor({ state: "visible", timeout: 15_000 });
    log(`  clicking REGISTER`);
    await registerBtn.click();

    await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => {});

    try {
      await waitForRedemptionConfirm(page);
    } catch (e) {
      await saveDebug(page, accountProfileDir, log);
      throw e;
    }
    return "renewed";
  } finally {
    await page.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Checkbox handling
// ---------------------------------------------------------------------------

// The WSJ checkboxes are custom-styled: the real <input> is visually hidden, so
// Playwright's .check()/.click() fail with "element not visible". We drive them
// with a native in-page click (which fires the component's handler regardless of
// visibility), falling back to a label click, then to forcing the state — and we
// verify the resulting checked state. Located by id, then by surrounding text.
async function setCheckboxState(
  page: Pg,
  id: string,
  want: boolean,
  textReSrc: string,
): Promise<{ found: boolean; checked: boolean | null }> {
  return page.evaluate(
    ({ id, want, textReSrc }) => {
      const textRe = new RegExp(textReSrc, "i");
      let el = document.getElementById(id) as HTMLInputElement | null;
      if (!el || el.type !== "checkbox") {
        el =
          [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].find((b) => {
            const ctx = (b.closest("div,li,p,label,tr,form") as HTMLElement | null)?.innerText ?? "";
            return textRe.test(ctx);
          }) ?? null;
      }
      if (!el) return { found: false, checked: null };
      if (el.checked !== want) {
        const lbl = el.id ? document.querySelector<HTMLElement>(`label[for="${el.id}"]`) : null;
        if (lbl) lbl.click();
        if (el.checked !== want) el.click();
        if (el.checked !== want) {
          el.checked = want;
          el.dispatchEvent(new Event("click", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        }
      }
      return { found: true, checked: el.checked };
    },
    { id, want, textReSrc },
  );
}

/** Uncheck the "receive updates and special offers" marketing checkbox. */
async function setMarketingOptOut(page: Pg, log: (m: string) => void): Promise<void> {
  const r = await setCheckboxState(page, "default-0", false, "updates|special offers|unsubscribe");
  if (r.found) log(`  marketing opt-in: ${r.checked ? "still checked" : "unchecked"}`);
}

/** Check the required Terms-of-Use agreement checkbox. */
async function checkTermsBox(page: Pg, log: (m: string) => void): Promise<void> {
  const r = await setCheckboxState(
    page,
    "multiplePrivacyPolicy-0",
    true,
    "i agree|terms of use|subscriber agreement|privacy notice",
  );
  if (!r.found || r.checked !== true) {
    throw new Error("Could not check the required Terms-of-Use checkbox on the WSJ register page.");
  }
  log("  checked Terms-of-Use agreement");
}

// ---------------------------------------------------------------------------
// Redemption confirmation
// ---------------------------------------------------------------------------

async function waitForRedemptionConfirm(page: Pg): Promise<void> {
  // Observed success (verified on a real run): after REGISTER, partner.wsj.com
  // redeems and redirects to https://www.wsj.com/ logged in. A *failed* REGISTER
  // instead bounces to sso.accounts.dowjones.com/authorize, so we must NOT treat
  // "off /register" alone as success — require landing on a real wsj.com page
  // that isn't the SSO/authorize flow. Text-based confirmations are kept as
  // fallbacks ("already have access" counts as success — re-registering within
  // an active window).
  const onWsjLoggedIn = () => {
    const u = page.url();
    return (
      /\bwsj\.com\//.test(u) &&
      !/\/register(\b|\/|$)/.test(u) &&
      !/enter-redemption-code/.test(u) &&
      !/sso\.accounts\.dowjones\.com|\/authorize/i.test(u)
    );
  };
  const successIndicators: Array<() => boolean | Promise<boolean>> = [
    onWsjLoggedIn,
    () => /confirm|thank|success|activate/i.test(page.url()),
    () => page.getByText(/thank you/i).first().isVisible({ timeout: 500 }).catch(() => false),
    () => page.getByText(/you now have|your access (is|has)/i).first().isVisible({ timeout: 500 }).catch(() => false),
    () => page.getByText(/access (is|will be) (available|active)/i).first().isVisible({ timeout: 500 }).catch(() => false),
    () => page.getByText(/next 3 days|3-day|three days/i).first().isVisible({ timeout: 500 }).catch(() => false),
    () => page.getByText(/already (have|registered|redeemed)/i).first().isVisible({ timeout: 500 }).catch(() => false),
  ];

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    for (const check of successIndicators) {
      if (await check()) return;
    }
    await page.waitForTimeout(1000);
  }

  throw new Error("No WSJ redemption confirmation found within 30s");
}

// ---------------------------------------------------------------------------
// Debug capture (mirrors lib/nyt.ts)
// ---------------------------------------------------------------------------

async function saveDebug(
  page: Pg,
  accountProfileDir: string,
  log: (msg: string) => void,
): Promise<void> {
  try {
    const debugDir = path.join(accountProfileDir, "_debug");
    fs.mkdirSync(debugDir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const base = path.join(debugDir, `wsj-${ts}`);
    await page.screenshot({ path: `${base}.png`, fullPage: true });
    fs.writeFileSync(`${base}.url`, page.url());
    try {
      const html = await page.content();
      fs.writeFileSync(`${base}.html`, html);
    } catch { /* page might be closed */ }
    log(`    debug: ${base}.{png,url,html}`);
  } catch { /* best-effort */ }
}
