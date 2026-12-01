import fs from "node:fs";
import path from "node:path";
import { addExtra } from "playwright-extra";
import StealthPlugin from "puppeteer-extra-plugin-stealth";
import { chromium as _baseChromium } from "rebrowser-playwright";
import { clearStaleSingletonLocks } from "./browser-profile.js";
import { type NytAccount, CONFIG_DIR } from "./config.js";

// Wrap rebrowser-playwright with stealth plugin for fingerprint evasion on top
// of rebrowser's existing CDP-leak patches.
const chromium = addExtra(_baseChromium as Parameters<typeof addExtra>[0]);
chromium.use(StealthPlugin());

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export type NytProduct = "news" | "cooking" | "games";

export type NytRedeemUrls = Partial<Record<NytProduct, string>>;

// NYT's account service renders one `included-benefit:<PRODUCT>` block per
// entitlement the account actually holds, which makes this page the cheapest
// authoritative answer to "did the redemption stick?".
const OVERVIEW_URL = "https://www.nytimes.com/account/subscription/overview";

const ALL_PRODUCTS: NytProduct[] = ["news", "cooking", "games"];

export const DEFAULT_PROFILE_DIR = path.join(CONFIG_DIR, "nyt-profiles");

// ---------------------------------------------------------------------------
// Result types
// ---------------------------------------------------------------------------

export interface NytResult {
  account: string;
  renewed: NytProduct[];
  failed: { product: NytProduct; error: string }[];
  /** Rejected as already-redeemed, but the entitlement is live — nothing to do. */
  alreadyActive: NytProduct[];
  /** Products the account actually held after the run, per NYT's account page. */
  entitled: NytProduct[];
}

// ---------------------------------------------------------------------------
// CAPTCHA solver (CapSolver)
// ---------------------------------------------------------------------------

interface CapSolverTaskResult {
  gRecaptchaResponse?: string;
}

async function solveCaptcha(
  pageUrl: string,
  siteKey: string,
  apiKey: string,
): Promise<string> {
  const createRes = await fetch("https://api.capsolver.com/createTask", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      clientKey: apiKey,
      task: {
        type: "HCaptchaTaskProxyLess",
        websiteURL: pageUrl,
        websiteKey: siteKey,
      },
    }),
  });
  const createData = (await createRes.json()) as { taskId?: string; errorId?: number; errorDescription?: string };
  if (!createData.taskId) {
    throw new Error(`CapSolver createTask failed: ${createData.errorDescription ?? "unknown error"}`);
  }

  const taskId = createData.taskId;
  const deadline = Date.now() + 120_000;

  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 3000));
    const pollRes = await fetch("https://api.capsolver.com/getTaskResult", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientKey: apiKey, taskId }),
    });
    const pollData = (await pollRes.json()) as {
      status?: string;
      solution?: CapSolverTaskResult;
      errorDescription?: string;
    };
    if (pollData.status === "ready") {
      const token = pollData.solution?.gRecaptchaResponse;
      if (!token) throw new Error("CapSolver returned ready but no token");
      return token;
    }
    if (pollData.status === "failed") {
      throw new Error(`CapSolver task failed: ${pollData.errorDescription ?? "unknown"}`);
    }
  }
  throw new Error("CapSolver timed out after 120s");
}

// ---------------------------------------------------------------------------
// Core renewal logic
// ---------------------------------------------------------------------------

export async function renewNyt(opts: {
  account: NytAccount;
  redeemUrls: NytRedeemUrls;
  products?: NytProduct[];
  headless?: boolean;
  profileDir?: string;
  timezoneId?: string;
  capsolverApiKey?: string;
  onProgress?: (msg: string) => void;
}): Promise<NytResult> {
  const {
    account,
    redeemUrls,
    products = ALL_PRODUCTS,
    // Default to headed mode — bot detection (DataDome, etc.) easily flags
    // headless Chrome. On a headless server, xvfb provides a virtual display.
    headless = false,
    profileDir = DEFAULT_PROFILE_DIR,
    timezoneId = process.env["BROWSER_TIMEZONE"] ||
      process.env["TZ"] ||
      Intl.DateTimeFormat().resolvedOptions().timeZone ||
      "UTC",
    capsolverApiKey,
    onProgress,
  } = opts;
  const log = onProgress ?? (() => {});

  const accountProfileDir = path.join(profileDir, account.name);
  fs.mkdirSync(accountProfileDir, { recursive: true });
  clearStaleSingletonLocks(accountProfileDir, log);

  const result: NytResult = {
    account: account.name,
    renewed: [],
    failed: [],
    alreadyActive: [],
    entitled: [],
  };

  log(`Launching browser for ${account.name}...`);
  const context = await chromium.launchPersistentContext(accountProfileDir, {
    headless,
    channel: "chrome",
    args: [
      "--disable-blink-features=AutomationControlled",
      "--no-sandbox",
      "--disable-features=IsolateOrigins,site-per-process",
    ],
    viewport: { width: 1920, height: 1080 },
    userAgent:
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 " +
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    locale: "en-US",
    timezoneId,
    extraHTTPHeaders: {
      "Accept-Language": "en-US,en;q=0.9",
    },
  });

  try {
    // The whole design rests on the profile already holding a logged-in
    // session. If that session is gone, every redemption below is a no-op, so
    // say so once here rather than reporting per-product success on nothing.
    const before = await readAccountState(context);
    if (!before.loggedIn) {
      throw new Error(
        `browser profile for ${account.name} is signed out of NYT — no redemption can apply. ` +
        "Re-seed it with a headed sign-in from a residential IP (see AUTO_RENEW.md).",
      );
    }
    log(`  entitlements before: ${before.entitled.join(", ") || "none"}`);

    for (const product of products) {
      const redeemUrl = redeemUrls[product];
      if (!redeemUrl) {
        const msg = `no redeem URL configured for "${product}" (set NYT_REDEEM_URLS / nytRedeemUrls)`;
        result.failed.push({ product, error: msg });
        log(`  ${product}: FAILED — ${msg}`);
        continue;
      }
      try {
        log(`Renewing ${product}...`);
        await redeemProduct(context, account, product, redeemUrl, capsolverApiKey, log, accountProfileDir);
        result.renewed.push(product);
        log(`  ${product}: redeemed`);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        result.failed.push({ product, error: msg });
        log(`  ${product}: FAILED — ${msg}`);
      }
    }

    // Confirmation pages have lied before. The account page is the arbiter.
    const after = await readAccountState(context);
    result.entitled = after.entitled;
    log(`  entitlements after: ${after.entitled.join(", ") || "none"}`);

    for (const product of [...result.renewed]) {
      if (!after.entitled.includes(product)) {
        result.renewed = result.renewed.filter((p) => p !== product);
        result.failed.push({
          product,
          error: `redemption reported success but the account holds no ${product} entitlement`,
        });
        log(`  ${product}: FAILED — no ${product} entitlement after redeeming`);
      }
    }

    // The other direction: NYT rejects a code as "already redeemed" both when it
    // is spent for good and when this account's pass from it is simply still
    // running. The entitlement tells the two apart, so a rejection with the
    // entitlement in hand is a no-op, not a failure worth waking up for.
    for (const f of [...result.failed]) {
      if (after.entitled.includes(f.product)) {
        result.failed = result.failed.filter((x) => x !== f);
        result.alreadyActive.push(f.product);
        log(`  ${f.product}: already active — code refused, entitlement live`);
      }
    }
  } finally {
    await context.close();
  }

  return result;
}

// ---------------------------------------------------------------------------
// Per-product redemption flow
// ---------------------------------------------------------------------------

async function redeemProduct(
  context: Awaited<ReturnType<typeof chromium.launchPersistentContext>>,
  account: NytAccount,
  product: NytProduct,
  redeemUrl: string,
  capsolverApiKey: string | undefined,
  log: (msg: string) => void,
  accountProfileDir: string,
): Promise<void> {
  const page = await context.newPage();

  try {
    // Dismiss cookie/compliance overlays whenever they appear
    page.addLocatorHandler(page.locator("#complianceOverlay"), async (overlay) => {
      const btn = overlay.getByRole("button", { name: /continue|accept|agree/i });
      if (await btn.isVisible({ timeout: 1000 }).catch(() => false)) {
        await btn.click();
      }
    });

    await page.goto(redeemUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => {});
    log(`  landed on ${page.url()}`);

    // Detect DataDome bot challenge before doing anything else
    const html = await page.content();
    if (html.includes("captcha-delivery.com") || html.includes("DataDome")) {
      await saveDebug(page, accountProfileDir, product, log);
      throw new Error(
        "DataDome bot challenge detected. The server IP is flagged as a bot. " +
        "Fixes: (1) seed the browser profile from a trusted machine first, " +
        "(2) route through a residential proxy, " +
        "(3) use CapSolver's DataDome solver (requires proxy).",
      );
    }

    // Check if we need to log in
    const needsLogin = await detectLoginRequired(page);
    if (needsLogin) {
      log(`  Logging in as ${account.email}...`);
      await performLogin(page, account, capsolverApiKey, log);
      log(`  after login: ${page.url()}`);
    } else {
      log(`  no login required`);
    }

    // After login (or if already logged in), wait for redemption confirmation
    try {
      await waitForRedemptionConfirm(page, product);
    } catch (e) {
      await saveDebug(page, accountProfileDir, product, log);
      throw e;
    }
  } finally {
    await page.close().catch(() => {});
  }
}

async function saveDebug(
  page: Awaited<ReturnType<Awaited<ReturnType<typeof chromium.launchPersistentContext>>["newPage"]>>,
  accountProfileDir: string,
  product: NytProduct,
  log: (msg: string) => void,
): Promise<void> {
  try {
    const debugDir = path.join(accountProfileDir, "_debug");
    fs.mkdirSync(debugDir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const base = path.join(debugDir, `${product}-${ts}`);
    await page.screenshot({ path: `${base}.png`, fullPage: true });
    fs.writeFileSync(`${base}.url`, page.url());
    try {
      const html = await page.content();
      fs.writeFileSync(`${base}.html`, html);
    } catch { /* page might be closed */ }
    log(`    debug: ${base}.{png,url,html}`);
  } catch { /* best-effort */ }
}

// ---------------------------------------------------------------------------
// Login detection
// ---------------------------------------------------------------------------

async function detectLoginRequired(page: Awaited<ReturnType<Awaited<ReturnType<typeof chromium.launchPersistentContext>>["newPage"]>>): Promise<boolean> {
  // Look for indicators that login is needed
  const loginLink = page.locator('[data-testid="login-lnk"], a[href*="login"], a[href*="myaccount"]');
  const emailInput = page.locator('input[name="email"], input#email, input[type="email"]');
  const redeemButton = page.locator('button:has-text("Redeem"), a:has-text("Redeem")');

  // If there's a redeem button or login link, we may need to click through
  if (await loginLink.first().isVisible({ timeout: 3000 }).catch(() => false)) {
    await loginLink.first().click();
    await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
    return true;
  }

  if (await emailInput.first().isVisible({ timeout: 3000 }).catch(() => false)) {
    return true;
  }

  if (await redeemButton.first().isVisible({ timeout: 3000 }).catch(() => false)) {
    await redeemButton.first().click();
    await page.waitForLoadState("networkidle", { timeout: 15_000 }).catch(() => {});
    // Check again if we landed on a login page
    return emailInput.first().isVisible({ timeout: 5000 }).catch(() => false);
  }

  return false;
}

// ---------------------------------------------------------------------------
// NYT login flow
// ---------------------------------------------------------------------------

async function performLogin(
  page: Awaited<ReturnType<Awaited<ReturnType<typeof chromium.launchPersistentContext>>["newPage"]>>,
  account: NytAccount,
  capsolverApiKey: string | undefined,
  log: (msg: string) => void,
): Promise<void> {
  // Wait for email field
  const emailInput = page.locator('input[name="email"], input#email, input[type="email"]').first();
  await emailInput.waitFor({ state: "visible", timeout: 15_000 });

  // Type email with human-like delays
  await emailInput.pressSequentially(account.email, { delay: 80 });

  // Submit email
  const emailSubmit = page.locator(
    'button[data-testid="submit-email"], button[type="submit"]',
  ).first();
  await emailSubmit.click();

  // Wait for password field or CAPTCHA
  await page.waitForTimeout(2000);

  // Check for CAPTCHA before password
  await handleCaptchaIfPresent(page, capsolverApiKey, log);

  // Wait for password field
  const passwordInput = page.locator(
    'input[name="password"], input#password, input[type="password"]',
  ).first();
  await passwordInput.waitFor({ state: "visible", timeout: 15_000 });

  // Type password with human-like delays
  await passwordInput.pressSequentially(account.password, { delay: 80 });

  // Submit login
  const loginSubmit = page.locator(
    'button[data-testid="login-button"], button[type="submit"]',
  ).first();
  await loginSubmit.click();

  // Wait for navigation away from login
  await page.waitForLoadState("networkidle", { timeout: 30_000 }).catch(() => {});
  await page.waitForTimeout(2000);

  // Check for CAPTCHA after login submit
  await handleCaptchaIfPresent(page, capsolverApiKey, log);
}

// ---------------------------------------------------------------------------
// CAPTCHA handling
// ---------------------------------------------------------------------------

async function handleCaptchaIfPresent(
  page: Awaited<ReturnType<Awaited<ReturnType<typeof chromium.launchPersistentContext>>["newPage"]>>,
  capsolverApiKey: string | undefined,
  log: (msg: string) => void,
): Promise<void> {
  const captchaFrame = page.locator('iframe[src*="hcaptcha.com"]').first();
  const hasCaptcha = await captchaFrame.isVisible({ timeout: 3000 }).catch(() => false);

  if (!hasCaptcha) return;

  log("  hCaptcha detected");

  if (!capsolverApiKey) {
    throw new Error(
      "hCaptcha challenge appeared. Run with --no-headless to solve manually, " +
      "or set CAPSOLVER_API_KEY for automatic solving.",
    );
  }

  log("  Solving via CapSolver...");

  // Extract sitekey from the iframe src
  const src = await captchaFrame.getAttribute("src") ?? "";
  const siteKeyMatch = src.match(/sitekey=([a-f0-9-]+)/i);
  if (!siteKeyMatch?.[1]) {
    throw new Error("Could not extract hCaptcha sitekey from iframe");
  }

  const token = await solveCaptcha(page.url(), siteKeyMatch[1], capsolverApiKey);

  // Inject the solution token
  await page.evaluate((t: string) => {
    const textarea = document.querySelector<HTMLTextAreaElement>(
      'textarea[name="h-captcha-response"], textarea[name="g-recaptcha-response"]',
    );
    if (textarea) {
      textarea.value = t;
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    }
    // Also try setting via the hcaptcha callback
    const w = window as unknown as Record<string, unknown>;
    if (typeof w["hcaptcha"] === "object" && w["hcaptcha"] !== null) {
      const hc = w["hcaptcha"] as Record<string, unknown>;
      if (typeof hc["submit"] === "function") {
        (hc["submit"] as () => void)();
      }
    }
  }, token);

  // Wait for CAPTCHA to clear
  await page.waitForTimeout(3000);
  log("  CAPTCHA solved");
}

// ---------------------------------------------------------------------------
// Account state
// ---------------------------------------------------------------------------

/**
 * What NYT itself thinks this profile is and holds. Used both as a
 * precondition (a signed-out profile cannot redeem anything) and as the
 * post-run check that a redemption actually landed.
 */
async function readAccountState(
  context: Awaited<ReturnType<typeof chromium.launchPersistentContext>>,
): Promise<{ loggedIn: boolean; entitled: NytProduct[] }> {
  const page = await context.newPage();
  try {
    await page.goto(OVERVIEW_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
    await page.waitForLoadState("networkidle", { timeout: 20_000 }).catch(() => {});

    // A signed-out profile is bounced to myaccount.nytimes.com/auth/login.
    if (page.url().includes("myaccount.nytimes.com")) {
      return { loggedIn: false, entitled: [] };
    }

    // Absent on an account with no entitlements at all, hence the swallowed wait.
    await page
      .locator('[data-testid="included-benefits"]')
      .waitFor({ state: "attached", timeout: 20_000 })
      .catch(() => {});

    const testIds = await page
      .locator("[data-testid^='included-benefit:']")
      .evaluateAll((els) =>
        els.map((el) => (el.getAttribute("data-testid") ?? "").split(":")[1]?.toLowerCase() ?? ""),
      );

    return { loggedIn: true, entitled: ALL_PRODUCTS.filter((p) => testIds.includes(p)) };
  } finally {
    await page.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Redemption confirmation
// ---------------------------------------------------------------------------

async function waitForRedemptionConfirm(
  page: Awaited<ReturnType<Awaited<ReturnType<typeof chromium.launchPersistentContext>>["newPage"]>>,
  product: NytProduct,
): Promise<void> {
  // An `activate-access` URL used to count as success here. It does not: a
  // signed-out profile that clicks REDEEM is bounced straight to activate-access
  // to register or log in, so that check reported success for accounts which had
  // redeemed nothing at all. Only a real confirmation counts now, and
  // verifyEntitlement (below) is the backstop.
  const successIndicators = [
    // URL-based: landing on purchase-confirmation is definitive
    () => page.url().includes("purchase-confirmation"),
    // Text-based fallbacks
    () => page.getByText(/thank you for becoming a subscriber/i).first().isVisible({ timeout: 500 }).catch(() => false),
    () => page.getByText(/you now have.*access/i).first().isVisible({ timeout: 500 }).catch(() => false),
    () => page.getByText(/get started with/i).first().isVisible({ timeout: 500 }).catch(() => false),
    () => page.getByText(/set a calendar reminder/i).first().isVisible({ timeout: 500 }).catch(() => false),
    () => page.getByText(/successfully/i).first().isVisible({ timeout: 500 }).catch(() => false),
    () => page.getByText(/your .* access has been/i).first().isVisible({ timeout: 500 }).catch(() => false),
    () => page.getByText(/redemption.*confirmed/i).first().isVisible({ timeout: 500 }).catch(() => false),
    () => page.getByText(/enjoy your/i).first().isVisible({ timeout: 500 }).catch(() => false),
    () => page.getByText(/already have.*access/i).first().isVisible({ timeout: 500 }).catch(() => false),
    () => page.getByText(/access is active/i).first().isVisible({ timeout: 500 }).catch(() => false),
  ];

  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    for (const check of successIndicators) {
      if (await check()) return;
    }
    // A rotated/expired code says so outright — no point waiting out the 30s.
    const burned = await page
      .getByText(/code has already been redeemed|code is not valid|code has expired/i)
      .first()
      .isVisible({ timeout: 500 })
      .catch(() => false);
    if (burned) {
      throw new Error(
        `${product} code rejected by NYT ("already redeemed" / invalid). ` +
        "Benign if this account's pass is still running — the entitlement check " +
        "downgrades it. Otherwise the code has rotated: update NYT_REDEEM_URLS / nytRedeemUrls.",
      );
    }
    await page.waitForTimeout(1000);
  }

  throw new Error(`No redemption confirmation found for ${product} within 30s`);
}
