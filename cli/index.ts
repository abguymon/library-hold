#!/usr/bin/env node
import readline from "node:readline";
import fs from "node:fs";
import { Command } from "commander";
import { runTopup } from "../lib/topup.js";
import { syncHistory } from "../lib/history.js";
// Type-only: erased at compile time, so it pulls in no runtime dependency.
import type { NytProduct } from "../lib/nyt.js";

/**
 * Load a browser-automation module on demand, turning a missing playwright
 * install into an explanation. The slim CLI image ships without the browser
 * stack, so this is the error you get from running `nyt`/`wsj` in the wrong
 * image — worth saying so rather than surfacing ERR_MODULE_NOT_FOUND.
 */
async function loadBrowserModule<T>(name: string, load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/Cannot find (package|module)/i.test(msg)) {
      die(
        `\`${name}\` needs the browser stack (playwright + Chrome), which isn't installed here.\n` +
        `This is the slim CLI build; run ${name} from the browser image instead:\n` +
        `  docker compose --profile ${name} run --rm ${name}\n\n` +
        `Locally, \`npm install\` pulls in what's missing.`,
      );
    }
    throw e;
  }
}
// NOTE: lib/nyt.ts and lib/wsj.ts are imported dynamically inside cmdNyt/cmdWsj,
// not here. They pull in playwright and a real Chrome; importing them at module
// scope made *every* command — `topup`, `history sync` — fail to even start
// without the browser stack installed, which forced those commands to ship in a
// 2 GB Chrome image. Keep these lazy so the CLI runs from a plain node image.
import {
  loadConfig,
  saveConfig,
  type Config,
  type LibraryCard,
} from "../lib/config.js";
import {
  ensureAuth,
  login,
  search,
  getHolds,
  getCheckouts,
  getHoldsAllCards,
  getCheckoutsAllCards,
  primaryCardName,
  verifyCard,
  getLocations,
  currentHoldCount,
  placeHold,
  cancelHold,
  resolveFormat,
  authorStr,
  availStr,
  HttpError,
  DEFAULT_HOME_CODE,
  DEFAULT_HOLD_LIMIT,
  holdLimit,
  closeSessions,
} from "../lib/polaris.js";
import {
  getCurrentUser,
  listUserLists,
  findListByName,
  createList,
  getListBooks,
  addBookToList,
  matchBookByTitle,
  removeBookFromList,
  searchBooks,
  findAuthorsByName,
  findPublishersByName,
  findEditionsByIsbn,
  getAuthorBibliography,
  insertBook,
  getBookRecord,
  normalizeToken,
  STATUS_READ,
  STATUS_DNF,
  STATUS_IGNORED,
  HardcoverError,
} from "../lib/hardcover.js";
import type { HardcoverSearchHit, NewBookInput, BookContribution } from "../lib/hardcover.js";
import {
  loadPictureBooks,
  selectCollection,
  sortForSeeding,
  COLLECTIONS,
  type CollectionName,
} from "../lib/picture-books.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function die(msg: string): never {
  console.error(msg);
  process.exit(1);
}

function prompt(question: string): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function promptSecret(question: string): Promise<string> {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    process.stdout.write(question);
    process.stdin.resume();
    (process.stdin as NodeJS.ReadStream).setRawMode?.(true);
    let input = "";
    process.stdin.on("data", function handler(buf: Buffer) {
      const char = buf.toString();
      if (char === "\r" || char === "\n") {
        (process.stdin as NodeJS.ReadStream).setRawMode?.(false);
        process.stdin.removeListener("data", handler);
        process.stdout.write("\n");
        rl.close();
        resolve(input);
      } else if (char === "") {
        process.exit(0);
      } else if (char === "" || char === "\b") {
        input = input.slice(0, -1);
      } else {
        input += char;
      }
    });
  });
}

function printResults(query: string, results: Awaited<ReturnType<typeof search>>): void {
  console.log(`\nSearch results for "${query}":\n`);
  for (let i = 0; i < results.length; i++) {
    const item = results[i]!;
    const title = item.title ?? "Unknown title";
    const author = authorStr(item.primaryAgent);
    const year = item.publicationYear ?? "";
    const avail = availStr(item.availability);

    console.log(`  ${i + 1}. ${title}`);
    if (author) console.log(`     Author: ${author}`);
    if (year)   console.log(`     Year:   ${year}`);
    if (avail)  console.log(`     Avail:  ${avail}`);
    console.log(`     ID:     ${item.id}`);
    console.log();
  }
}

function hardcoverErrMsg(e: unknown): string {
  if (e instanceof HardcoverError) return `Hardcover API error: ${e.message}`;
  if (e instanceof Error) return e.message;
  return String(e);
}

// ---------------------------------------------------------------------------
// Library (Polaris PowerPAC) commands
// ---------------------------------------------------------------------------

async function cmdLogin(opts: { card?: string; pin?: string }): Promise<void> {
  const card = opts.card ?? await prompt("Library card number: ");
  const pin  = opts.pin  ?? await promptSecret("PIN: ");
  try {
    await login(card, pin);
    console.log("Logged in successfully.");
  } catch (e) {
    die(`Login failed: ${e instanceof HttpError ? `(${e.status}) ${e.message}` : String(e)}`);
  }
}

// ---------------------------------------------------------------------------
// Household cards
//
// Holds are only ever placed on the primary card, but every card is *read*.
// A book picked up on a second card leaves no trace on the primary one, so
// without this topup happily re-requests books the household already has —
// which is exactly what it did before these commands existed.
// ---------------------------------------------------------------------------

async function cmdCardsList(): Promise<void> {
  const cfg = loadConfig();
  const extras = cfg.extraCards ?? [];
  console.log("\nLibrary cards:\n");
  const primary = cfg.cardNumber
    ? `${primaryCardName(cfg)} — ${maskCard(cfg.cardNumber)}`
    : `${primaryCardName(cfg)} — not logged in (run \`library-hold login\`)`;
  console.log(`  ${primary}  [places holds]`);
  for (const c of extras) {
    console.log(`  ${c.name} — ${maskCard(c.cardNumber)}  [read only]`);
  }
  if (!extras.length) {
    console.log("\n  No extra cards. Add one with `library-hold cards add`.");
  }
  console.log();
}

function maskCard(card: string): string {
  return card.length <= 4 ? card : `${"•".repeat(card.length - 4)}${card.slice(-4)}`;
}

async function cmdCardsAdd(opts: { name?: string; card?: string; pin?: string }): Promise<void> {
  const cfg = loadConfig();
  const name = opts.name ?? await prompt("Name for this card (e.g. daughter): ");
  if (!name.trim()) die("A name is required — it's how `cards remove` finds the card.");
  if (name.trim() === primaryCardName(cfg)) {
    die(`"${name}" is the primary card's name. Pick another, or rename the primary in config.json.`);
  }
  const cardNumber = opts.card ?? await prompt("Library card number: ");
  const pin = opts.pin ?? await promptSecret("PIN: ");

  // Verify before saving: a card that can't authenticate makes every later
  // topup and history sync fail outright, and finding that out from a failed
  // cron run is worse than finding it out now. verifyCard (not login) because
  // login() would overwrite the primary card's stored credentials with these.
  const tokens = await verifyCard(cfg, cardNumber, pin).catch((e: unknown) => {
    die(`Could not authenticate that card: ${e instanceof HttpError ? `(${e.status}) ${e.message}` : String(e)}`);
  });

  const updated = { ...cfg };
  const extras = [...(updated.extraCards ?? [])];
  const entry: LibraryCard = { name: name.trim(), cardNumber, pin, ...tokens };
  const at = extras.findIndex((c) => c.name === entry.name);
  if (at >= 0) extras[at] = entry;
  else extras.push(entry);
  updated.extraCards = extras;
  saveConfig(updated);

  console.log(
    `\n${at >= 0 ? "Updated" : "Added"} card "${entry.name}". ` +
    `topup and history sync now read its holds and checkouts.`,
  );
}

async function cmdCardsRemove(name: string): Promise<void> {
  const cfg = loadConfig();
  const extras = cfg.extraCards ?? [];
  const remaining = extras.filter((c) => c.name !== name);
  if (remaining.length === extras.length) {
    die(`No extra card named "${name}". Run \`library-hold cards\` to see them.`);
  }
  saveConfig({ ...cfg, extraCards: remaining });
  console.log(
    `Removed card "${name}". Its books are invisible to topup again — ` +
    `queue entries it has checked out may get re-requested.`,
  );
}

async function cmdConfigure(): Promise<void> {
  const cfg = loadConfig();
  console.log("\nConfigure library connection (Polaris PowerPAC)\n");
  console.log(`Current library domain: ${cfg.libraryDomain ?? "(not set)"}`);
  const domain = await prompt(
    `Library domain [${cfg.libraryDomain ?? "catalog.example-library.org"}]: `,
  );
  const homeCode = await prompt(
    `Polaris org/home code [${cfg.libraryHomeCode ?? DEFAULT_HOME_CODE}]: `,
  );
  const limitInput = await prompt(
    `Hold limit [${cfg.holdLimit ?? DEFAULT_HOLD_LIMIT}]: `,
  );
  const pickupInput = await prompt(
    `Default pickup location id (optional, blank = account default) [${cfg.pickupLocation ?? ""}]: `,
  );

  const resolvedDomain = (domain || cfg.libraryDomain || "").trim();
  if (!resolvedDomain) {
    die("A Polaris library domain is required (e.g. catalog.example-library.org).");
  }

  const updated: Config = {
    ...cfg,
    libraryDomain:   resolvedDomain,
    libraryHomeCode: homeCode || cfg.libraryHomeCode || DEFAULT_HOME_CODE,
  };
  if (pickupInput) updated.pickupLocation = pickupInput;
  const limit = parseInt(limitInput, 10);
  if (!isNaN(limit) && limit > 0) updated.holdLimit = limit;

  saveConfig(updated);
  console.log("Configuration saved.");
}

async function cmdSearch(query: string, opts: { format?: string }): Promise<void> {
  const cfg = await ensureAuth(loadConfig()).catch((e) => die(String(e)));
  let formatId: string | undefined;
  try {
    formatId = resolveFormat(opts.format);
  } catch (e) {
    die(String(e));
  }
  const results = await search(cfg, query, formatId).catch((e) => {
    die(`Search failed: ${e instanceof HttpError ? `(${e.status}) ${e.message}` : String(e)}`);
  });
  if (!results.length) {
    console.log("No results found.");
    return;
  }
  printResults(query, results);
}

async function cmdRequest(
  formatGroupId: string,
  opts: { pickup?: string },
): Promise<void> {
  const cfg = await ensureAuth(loadConfig()).catch((e) => die(String(e)));
  const count = await currentHoldCount(cfg);
  const limit = holdLimit(cfg);
  if (count !== null && count >= limit) {
    die(`Hold limit reached (${count}/${limit}). Pick up or cancel a hold before requesting more.`);
  }
  await placeHold(cfg, formatGroupId, opts.pickup);
}

async function cmdHolds(): Promise<void> {
  const cfg = await ensureAuth(loadConfig()).catch((e) => die(String(e)));
  const groups = await getHoldsAllCards(cfg).catch((e) => {
    die(`Failed to fetch holds: ${e instanceof HttpError ? `(${e.status}) ${e.message}` : String(e)}`);
  });
  if (!groups.some((g) => g.items.length)) {
    console.log("No current holds.");
    return;
  }

  const locNames: Record<string, string> = {};
  try {
    const locs = await getLocations(cfg);
    for (const loc of locs) {
      if (loc.id != null) locNames[String(loc.id)] = loc.name ?? "";
    }
  } catch {
    // non-fatal
  }

  const limit = holdLimit(cfg);
  const primary = primaryCardName(cfg);
  for (const group of groups) {
    // The limit is per patron, but it's only enforced by us on the card topup
    // places on — showing it against another card's holds would be misleading.
    const count =
      group.card === primary
        ? `${group.items.length}/${limit}`
        : `${group.items.length}`;
    console.log(`\nHolds on "${group.card}" (${count}):\n`);
    if (!group.items.length) {
      console.log("  (none)\n");
      continue;
    }
    for (let i = 0; i < group.items.length; i++) {
      const hold = group.items[i]!;
      const title = hold.resource?.title ?? "Unknown title";
      const fmt = hold.resource?.materialType ?? "";
      const fmtStr = fmt ? ` (${fmt})` : "";
      const locName = locNames[String(hold.location ?? "")] ?? String(hold.location ?? "");

      // Vega handed back a numeric status plus a queue position, which this
      // reassembled into a sentence. PowerPAC just prints its own — "Held
      // (until 9/9/2026)", "Pending" — so show that rather than re-deriving it.
      let statusStr: string;
      if (hold.frozen) {
        statusStr = "Frozen (paused)";
      } else if (hold.ready) {
        statusStr = `Ready for pickup! — ${hold.status ?? ""}`.trimEnd();
      } else {
        statusStr = hold.status || "Waiting";
      }

      console.log(`  ${i + 1}. ${title}${fmtStr}`);
      console.log(`     ${statusStr} — ${locName}`);
      // The id is what `cancel` takes, so it has to be visible here — it's the
      // only place you can get it. `cancel` only works on the primary card.
      console.log(`     id: ${hold.id ?? "—"}`);
      console.log();
    }
  }
}

/** Look up a hold by id so destructive commands can name what they're acting on. */
async function findHold(cfg: Config, holdId: string) {
  const holds = await getHolds(cfg).catch((e) => {
    die(`Failed to fetch holds: ${e instanceof HttpError ? `(${e.status}) ${e.message}` : String(e)}`);
  });
  return holds.find((h) => String(h.id) === holdId);
}

async function cmdCancel(holdId: string, opts: { yes?: boolean }): Promise<void> {
  const cfg = await ensureAuth(loadConfig()).catch((e) => die(String(e)));

  const hold = await findHold(cfg, holdId);
  if (!hold) die(`No hold with id ${holdId}. Run \`library-hold holds\` to list ids.`);
  const title = hold.resource?.title ?? "Unknown title";

  // Cancelling loses your queue position, so confirm when a human is watching.
  // --yes (or a non-interactive stdin) skips, so scripts aren't blocked.
  if (!opts.yes && process.stdin.isTTY) {
    const answer = await prompt(`Cancel hold on "${title}"? [y/N] `);
    if (!/^y(es)?$/i.test(answer)) {
      console.log("Cancelled nothing.");
      return;
    }
  }

  await cancelHold(cfg, holdId).catch((e: unknown) => {
    die(`Failed to cancel: ${e instanceof HttpError ? `(${e.status}) ${e.message}` : String(e)}`);
  });
  console.log(`Cancelled hold on "${title}".`);
}


async function cmdCheckouts(): Promise<void> {
  const cfg = await ensureAuth(loadConfig()).catch((e) => die(String(e)));
  const groups = await getCheckoutsAllCards(cfg).catch((e) => {
    die(`Failed to fetch checkouts: ${e instanceof HttpError ? `(${e.status}) ${e.message}` : String(e)}`);
  });
  if (!groups.some((g) => g.items.length)) {
    console.log("Nothing currently checked out.");
    return;
  }

  for (const group of groups) {
    console.log(`\nChecked out on "${group.card}" (${group.items.length}):\n`);
    if (!group.items.length) {
      console.log("  (none)\n");
      continue;
    }
    for (let i = 0; i < group.items.length; i++) {
      const item = group.items[i]!;
      const title = item.resource?.title ?? "Unknown title";
      const fmt = item.resource?.materialType ?? "";
      const fmtStr = fmt ? ` (${fmt})` : "";

      let due = item.dueDate ?? "";
      if (due.includes("T")) due = due.slice(0, 10);
      const dueStr = due ? `Due ${due}` : "Due date unknown";

      const renewals = item.renewalsRemaining;
      const renewalStr = renewals != null ? `, ${renewals} renewal(s) remaining` : "";

      console.log(`  ${i + 1}. ${title}${fmtStr}`);
      console.log(`     ${dueStr}${renewalStr}`);
      console.log();
    }
  }
}

async function cmdLocations(): Promise<void> {
  const cfg = await ensureAuth(loadConfig()).catch((e) => die(String(e)));
  const locations = await getLocations(cfg).catch((e) => {
    die(`Failed to get locations: ${e instanceof HttpError ? `(${e.status}) ${e.message}` : String(e)}`);
  });
  const current = cfg.pickupLocation ? String(cfg.pickupLocation) : "";

  console.log("\nPickup locations:\n");
  for (const loc of locations) {
    const id = String(loc.id ?? "?");
    const name = loc.name ?? "Unknown";
    const marker = id === current ? "  <-- your default" : "";
    console.log(`  ${id.padStart(5)}: ${name}${marker}`);
  }
  console.log();
}

async function cmdGo(query: string, opts: { format?: string }): Promise<void> {
  const cfg = await ensureAuth(loadConfig()).catch((e) => die(String(e)));
  let formatId: string | undefined;
  try {
    formatId = resolveFormat(opts.format);
  } catch (e) {
    die(String(e));
  }
  const results = await search(cfg, query, formatId).catch((e) => {
    die(`Search failed: ${e instanceof HttpError ? `(${e.status}) ${e.message}` : String(e)}`);
  });

  if (!results.length) {
    console.log("No results found.");
    return;
  }
  printResults(query, results);

  while (true) {
    let choice: string;
    try {
      choice = await prompt(`Which would you like to request? (1-${results.length}, or q to quit): `);
    } catch {
      console.log("\nCancelled.");
      return;
    }
    if (choice.toLowerCase() === "q") {
      console.log("Cancelled.");
      return;
    }
    const idx = parseInt(choice, 10);
    if (!isNaN(idx) && idx >= 1 && idx <= results.length) {
      const item = results[idx - 1]!;
      const count = await currentHoldCount(cfg);
      const limit = holdLimit(cfg);
      if (count !== null && count >= limit) {
        die(`Hold limit reached (${count}/${limit}). Pick up or cancel a hold before requesting more.`);
      }
      await placeHold(cfg, item.id, undefined, item.title);
      return;
    }
    console.log(`Please enter a number between 1 and ${results.length}.`);
  }
}

async function cmdBatch(
  titles: string[],
  opts: { file?: string; format?: string },
): Promise<void> {
  const cfg = await ensureAuth(loadConfig()).catch((e) => die(String(e)));

  const allTitles = [...titles];
  if (opts.file) {
    try {
      const lines = fs.readFileSync(opts.file, "utf8").split("\n");
      for (const line of lines) {
        const t = line.trim();
        if (t && !t.startsWith("#")) allTitles.push(t);
      }
    } catch (e) {
      die(`Cannot read file: ${e}`);
    }
  }

  if (!allTitles.length) {
    die("No titles provided. Pass titles as arguments or use --file.");
  }

  let formatId: string | undefined;
  try {
    formatId = resolveFormat(opts.format);
  } catch (e) {
    die(String(e));
  }

  const count = await currentHoldCount(cfg);
  const limit = holdLimit(cfg);
  let remaining = limit;
  if (count !== null) {
    remaining = limit - count;
    if (remaining <= 0) {
      die(`Hold limit reached (${count}/${limit}). Pick up or cancel a hold before requesting more.`);
    }
    if (remaining < allTitles.length) {
      console.log(
        `Note: You have ${count}/${limit} holds. ` +
        `Will place up to ${remaining} more (stopping at the limit).\n`,
      );
    }
  }

  console.log(`\nBatch requesting ${allTitles.length} title(s)...\n`);

  const succeeded: Array<[string, string]> = [];
  const failed: Array<[string, string]> = [];
  const skipped: string[] = [];
  let placedThisRun = 0;

  for (let i = 0; i < allTitles.length; i++) {
    const title = allTitles[i]!;
    if (placedThisRun >= remaining) {
      console.log(`  Hold limit reached (${limit}/${limit}) — stopping early.`);
      skipped.push(...allTitles.slice(i));
      break;
    }

    console.log(`  Searching: ${title}`);
    let results: Awaited<ReturnType<typeof search>>;
    try {
      results = await search(cfg, title, formatId);
    } catch {
      console.log("    Search error — skipping.\n");
      skipped.push(title);
      continue;
    }

    if (!results.length) {
      console.log("    No results found — skipping.\n");
      skipped.push(title);
      continue;
    }

    const top = results[0]!;
    const foundTitle = top.title ?? title;
    const author = authorStr(top.primaryAgent);
    const authorSuffix = author ? ` by ${author}` : "";
    console.log(`    Top result: ${foundTitle}${authorSuffix}`);

    const ok = await placeHold(cfg, top.id, undefined, foundTitle);
    if (ok) {
      succeeded.push([title, foundTitle]);
      placedThisRun++;
    } else {
      failed.push([title, foundTitle]);
    }
    console.log();
  }

  const finalCount = (count ?? 0) + placedThisRun;
  const total = allTitles.length;
  console.log("=".repeat(50));
  console.log(`Done. ${succeeded.length}/${total} holds placed (${finalCount}/${limit} total).\n`);
  if (succeeded.length) {
    console.log(`  Placed (${succeeded.length}):`);
    for (const [, found] of succeeded) console.log(`    + ${found}`);
  }
  if (failed.length) {
    console.log(`\n  Failed (${failed.length}):`);
    for (const [query, found] of failed) console.log(`    x ${found}  (searched: "${query}")`);
  }
  if (skipped.length) {
    console.log(`\n  No results / not placed (${skipped.length}):`);
    for (const q of skipped) console.log(`    ? "${q}"`);
  }
  console.log();
}

// ---------------------------------------------------------------------------
// Hardcover commands
// ---------------------------------------------------------------------------

async function cmdHardcoverLogin(opts: { token?: string }): Promise<void> {
  const rawToken = opts.token ?? await promptSecret(
    "Hardcover API token (from https://hardcover.app/account/api): ",
  );
  const token = normalizeToken(rawToken);
  if (!token) die("No token provided.");

  const trial: Config = { ...loadConfig(), hardcoverToken: token };
  try {
    const user = await getCurrentUser(trial);
    saveConfig(trial);
    console.log(`Logged in to Hardcover as @${user.username} (id ${user.id}).`);
  } catch (e) {
    die(`Hardcover login failed: ${hardcoverErrMsg(e)}`);
  }
}

async function cmdHardcoverLists(): Promise<void> {
  const cfg = loadConfig();
  if (!cfg.hardcoverToken) die("Run `library-hold hardcover login` first.");
  try {
    const me = await getCurrentUser(cfg);
    const lists = await listUserLists(cfg, me.id);
    if (!lists.length) {
      console.log("No Hardcover lists yet. Create one with `library-hold hardcover list <name> --create`.");
      return;
    }
    const activeId = cfg.hardcoverListId;
    console.log(`\nYour Hardcover lists (@${me.username}):\n`);
    for (const l of lists) {
      const marker = l.id === activeId ? "  <-- active queue" : "";
      console.log(`  ${String(l.id).padStart(6)}  ${l.name} (${l.booksCount} books)${marker}`);
    }
    console.log();
  } catch (e) {
    die(hardcoverErrMsg(e));
  }
}

async function cmdHardcoverList(
  name: string,
  opts: { create?: boolean },
): Promise<void> {
  const cfg = loadConfig();
  if (!cfg.hardcoverToken) die("Run `library-hold hardcover login` first.");
  try {
    const me = await getCurrentUser(cfg);
    let list;
    if (/^\d+$/.test(name)) {
      // Numeric argument — select an existing list by id.
      const lists = await listUserLists(cfg, me.id);
      list = lists.find((l) => l.id === Number(name)) ?? null;
      if (!list) die(`No Hardcover list with id ${name}. Run \`library-hold hardcover lists\`.`);
    } else {
      list = await findListByName(cfg, me.id, name);
      if (!list) {
        if (!opts.create) {
          die(`No list named "${name}". Add --create to create it.`);
        }
        list = await createList(cfg, name, "Library queue — books library-hold will request");
        console.log(`Created list "${list.name}" (id ${list.id}).`);
      }
    }
    saveConfig({ ...cfg, hardcoverListId: list.id });
    console.log(`Active topup queue is now "${list.name}" (id ${list.id}, ${list.booksCount} books).`);
  } catch (e) {
    die(hardcoverErrMsg(e));
  }
}

async function cmdHardcoverQueue(): Promise<void> {
  const cfg = loadConfig();
  if (!cfg.hardcoverToken) die("Run `library-hold hardcover login` first.");
  if (!cfg.hardcoverListId) die("Run `library-hold hardcover list <name>` to pick a queue.");
  try {
    const me = await getCurrentUser(cfg);
    const books = await getListBooks(cfg, cfg.hardcoverListId, me.id);
    if (!books.length) {
      console.log("Queue is empty. Add picture books to the list in Hardcover.");
      return;
    }
    const retired = new Set<number>([STATUS_READ, STATUS_DNF, STATUS_IGNORED]);
    const active = books.filter(
      (b) => b.userBookStatus === null || !retired.has(b.userBookStatus),
    );
    console.log(`\nHardcover queue (${active.length} active / ${books.length} total):\n`);
    for (const b of books) {
      const status =
        b.userBookStatus === STATUS_READ     ? " [read]" :
        b.userBookStatus === STATUS_DNF      ? " [dnf]" :
        b.userBookStatus === STATUS_IGNORED  ? " [ignored]" :
        "";
      const authorStr2 = b.author ? ` — ${b.author}` : "";
      console.log(`  ${b.title}${authorStr2}${status}`);
    }
    console.log();
  } catch (e) {
    die(hardcoverErrMsg(e));
  }
}

/** commander collector for repeatable --also-isbn flags. */
function collectIsbn(value: string, previous: string[]): string[] {
  return [...previous, value];
}

/** Loose title key: lowercase, punctuation stripped, whitespace collapsed. */
function titleKey(s: string): string {
  return (s ?? "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Pick a hit we're confident enough to add without asking.
 *
 * Deliberately stricter than `matchBookByTitle`: that one is tuned for the
 * Caldecott seed, where every title is known to exist and a near-miss is
 * better than a gap. Here the user typed a title by hand and a wrong add is
 * silent, so require the title to match outright (allowing a trailing
 * subtitle) and, when an author was given, require the surname to appear.
 */
function pickConfidentHit(
  hits: HardcoverSearchHit[],
  title: string,
  author?: string,
): HardcoverSearchHit | null {
  const want = titleKey(title);
  const wantAuthor = author ? titleKey(author).split(" ").pop() ?? "" : "";
  for (const h of hits) {
    const got = titleKey(h.title);
    if (got !== want && !got.startsWith(want + " ")) continue;
    if (wantAuthor && !h.authors.some((a) => titleKey(a).includes(wantAuthor))) continue;
    return h;
  }
  return null;
}

function describeHit(h: HardcoverSearchHit): string {
  // Hardcover's `title` often already carries the subtitle, so appending it
  // unconditionally prints it twice.
  const hasSub = h.subtitle && titleKey(h.title).includes(titleKey(h.subtitle));
  const sub = h.subtitle && !hasSub ? `: ${h.subtitle}` : "";
  const who = h.authors.length ? ` — ${h.authors.join(", ")}` : "";
  return `${h.title}${sub}${who} (${h.pages ?? "?"}p, book_id ${h.id})`;
}

/**
 * Drop a book from the active queue list. The counterpart to `hardcover add` —
 * without it the only way to undo a bad add (a fuzzy match that resolved to the
 * wrong book, say) is the Hardcover web UI.
 *
 * Matching is on the list itself, not a search: exact title first, then a
 * unique case-insensitive substring. Ambiguity prints the candidates and
 * removes nothing, because removing the wrong entry is silent data loss.
 */
async function cmdHardcoverRemove(
  titleParts: string[],
  opts: { dryRun?: boolean },
): Promise<void> {
  const cfg = loadConfig();
  if (!cfg.hardcoverToken) die("Run `library-hold hardcover login` first.");
  if (!cfg.hardcoverListId) die("Run `library-hold hardcover list <name>` to pick a queue.");

  const title = titleParts.join(" ").trim();
  if (!title) die('Give a title, e.g. `library-hold hardcover remove "The Snowy Day"`.');

  try {
    const me = await getCurrentUser(cfg);
    const list = await getListBooks(cfg, cfg.hardcoverListId, me.id);

    const exact = list.filter((b) => titleKey(b.title) === titleKey(title));
    const matches = exact.length
      ? exact
      : list.filter((b) => titleKey(b.title).includes(titleKey(title)));

    if (!matches.length) {
      console.log(`Not in the queue: "${title}"`);
      return;
    }
    if (matches.length > 1) {
      console.log(`"${title}" matches ${matches.length} queue entries — be more specific:\n`);
      for (const m of matches) console.log(`  ${m.title} — ${m.author} (book_id ${m.bookId})`);
      console.log();
      return;
    }

    const [book] = matches as [(typeof matches)[number]];
    if (opts.dryRun) {
      console.log(`Would remove: ${book.title} — ${book.author} (book_id ${book.bookId})`);
      return;
    }
    await removeBookFromList(cfg, book.entryId);
    console.log(`Removed: ${book.title} — ${book.author}`);
  } catch (e) {
    die(hardcoverErrMsg(e));
  }
}

async function cmdHardcoverAdd(
  titleParts: string[],
  opts: { author?: string; dryRun?: boolean; pick?: string },
): Promise<void> {
  const cfg = loadConfig();
  if (!cfg.hardcoverToken) die("Run `library-hold hardcover login` first.");
  if (!cfg.hardcoverListId) die("Run `library-hold hardcover list <name>` to pick a queue.");

  const title = titleParts.join(" ").trim();
  if (!title) die('Give a title, e.g. `library-hold hardcover add "The Snowy Day"`.');

  try {
    const me = await getCurrentUser(cfg);
    const existing = await getListBooks(cfg, cfg.hardcoverListId, me.id);
    const existingIds = new Set(existing.map((b) => b.bookId));
    const existingTitles = new Set(existing.map((b) => titleKey(b.title)));

    const hits = await searchBooks(cfg, opts.author ? `${title} ${opts.author}` : title, 10);
    if (!hits.length) {
      console.log(`No Hardcover results for "${title}".`);
      return;
    }

    let chosen: HardcoverSearchHit | null;
    if (opts.pick) {
      const n = Number(opts.pick);
      if (!Number.isInteger(n) || n < 1 || n > hits.length) {
        die(`--pick must be between 1 and ${hits.length}.`);
      }
      chosen = hits[n - 1] ?? null;
    } else {
      chosen = pickConfidentHit(hits, title, opts.author);
    }

    if (!chosen) {
      console.log(`\nNo confident match for "${title}". Candidates:\n`);
      hits.forEach((h, i) => console.log(`  ${i + 1}. ${describeHit(h)}`));
      console.log("\nRe-run with --pick <n> to choose, or --author <name> to narrow the search.\n");
      return;
    }

    if (existingIds.has(chosen.id) || existingTitles.has(titleKey(chosen.title))) {
      console.log(`Already in the queue: ${describeHit(chosen)}`);
      return;
    }

    if (opts.dryRun) {
      console.log(`Would add: ${describeHit(chosen)}`);
      return;
    }

    const entryId = await addBookToList(cfg, cfg.hardcoverListId, chosen.id).catch(() => null);
    if (entryId === null) {
      console.log(`Could not add (likely already present): ${describeHit(chosen)}`);
      return;
    }
    console.log(`Added to queue: ${describeHit(chosen)}`);

    // Hardcover stores list_books.position but ignores it when ordering, so a new
    // entry always reads back last and topup — which only ever works the front of
    // the queue — will not reach it for a long time. Say so rather than implying
    // the book is now scheduled.
    console.log(
      `\nNote: it goes to the BACK of the ${existing.length + 1}-book queue, so topup ` +
        `won't reach it soon. To borrow it now: \`library-hold go "${chosen.title}"\`.`,
    );
  } catch (e) {
    die(hardcoverErrMsg(e));
  }
}

interface NewBookOpts {
  author?: string;
  authorId?: string;
  isbn?: string;
  pages?: string;
  released?: string;
  publisher?: string;
  publisherId?: string;
  format?: string;
  subtitle?: string;
  translator?: string;
  alsoIsbn?: string[];
  addToList?: boolean;
  dryRun?: boolean;
}

/** Resolve `--author`/`--author-id` style pairs to a single id, or die trying. */
async function resolveRef(
  cfg: ReturnType<typeof loadConfig>,
  kind: "author" | "publisher",
  name: string | undefined,
  id: string | undefined,
  lookup: (c: typeof cfg, n: string) => Promise<Array<{ id: number; name: string }>>,
): Promise<number | undefined> {
  if (id) {
    const n = Number(id);
    if (!Number.isInteger(n) || n <= 0) die(`--${kind}-id must be a positive integer.`);
    return n;
  }
  if (!name) return undefined;
  const hits = await lookup(cfg, name);
  if (hits.length === 1) {
    console.log(`  ${kind}: "${hits[0]!.name}" → id ${hits[0]!.id}`);
    return hits[0]!.id;
  }
  if (hits.length > 1) {
    console.error(`Multiple ${kind}s named "${name}":`);
    for (const h of hits) console.error(`   ${h.id}  ${h.name}`);
    die(`Pass --${kind}-id <n> to choose.`);
  }
  // Name lookups are exact — `_ilike` is rejected server-wide — so a miss here
  // is usually a spelling/imprint difference, not a genuinely absent record.
  die(
    `No ${kind} exactly named "${name}". Matching is exact (the server rejects ` +
    `fuzzy matching), so check spelling and imprint, or pass --${kind}-id <n>.`,
  );
}

async function cmdHardcoverNewBook(titleParts: string[], opts: NewBookOpts): Promise<void> {
  const cfg = loadConfig();
  if (!cfg.hardcoverToken) die("Run `library-hold hardcover login` first.");

  const title = titleParts.join(" ").trim();
  if (!title) die('Give a title, e.g. `library-hold hardcover new-book "Ahab and the White Whale" …`.');
  if (!opts.author && !opts.authorId) die("An author is required: --author <exact name> or --author-id <n>.");

  try {
    console.log(`
Resolving references…`);
    const authorId = await resolveRef(cfg, "author", opts.author, opts.authorId, findAuthorsByName);
    const publisherId = await resolveRef(cfg, "publisher", opts.publisher, opts.publisherId, findPublishersByName);
    let translatorId: number | undefined;
    if (opts.translator) {
      translatorId = await resolveRef(cfg, "author", opts.translator, undefined, findAuthorsByName);
    }

    // --- Dedupe. The web form does this for you; the API does not. ----------
    console.log(`
Checking for duplicates…`);
    const isbns = [opts.isbn, ...(opts.alsoIsbn ?? [])].filter((x): x is string => !!x);
    for (const isbn of isbns) {
      const hits = await findEditionsByIsbn(cfg, isbn);
      if (hits.length) {
        console.error(`
ISBN ${isbn} already exists on Hardcover:`);
        for (const h of hits) {
          console.error(`   edition ${h.editionId} → book ${h.bookId ?? "?"} "${h.bookTitle ?? h.editionTitle}"`);
        }
        die(
          "Refusing to create a duplicate. If the work exists but this edition " +
          "doesn't, add an edition to that book instead of creating a new one.",
        );
      }
      console.log(`  ISBN ${isbn}: not present`);
    }

    const biblio = await getAuthorBibliography(cfg, authorId!);
    const key = (x: string) => x.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
    const clash = biblio.find((b) => key(b.title) === key(title));
    if (clash) {
      die(
        `That author already has "${clash.title}" (book ${clash.bookId}) on Hardcover. ` +
        `Refusing to create a duplicate.`,
      );
    }
    console.log(`  author bibliography: ${biblio.length} book(s), no title clash`);

    // --- Build payload ------------------------------------------------------
    const contributions: BookContribution[] = [{ author_id: authorId! }];
    if (translatorId) contributions.push({ author_id: translatorId, contribution: "Translator" });

    const dto: NewBookInput = { title, contributions };
    if (opts.subtitle) dto.subtitle = opts.subtitle;
    if (opts.isbn) dto[opts.isbn.replace(/[^0-9Xx]/g, "").length === 10 ? "isbn_10" : "isbn_13"] = opts.isbn;
    if (opts.pages) {
      const n = Number(opts.pages);
      if (!Number.isInteger(n) || n <= 0) die("--pages must be a positive integer.");
      dto.page_count = n;
    }
    if (opts.released) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(opts.released)) die("--released must be YYYY-MM-DD.");
      dto.release_date = opts.released;
    }
    if (opts.format) dto.edition_format = opts.format;
    if (publisherId) dto.publisher_id = publisherId;
    dto.language_id = 1;   // English
    dto.country_id = 1;    // United States of America

    console.log(`
Payload:\n${JSON.stringify(dto, null, 2)}`);

    if (opts.dryRun) {
      console.log("\nDry run — nothing was written.");
      return;
    }

    const created = await insertBook(cfg, dto);
    console.log(`\nCreated book ${created.bookId} (edition ${created.editionId}).`);

    // Read it back: the mutation response is not proof the fields landed.
    const rec = await getBookRecord(cfg, created.bookId);
    if (rec) {
      console.log(`\nVerified:`);
      console.log(`  ${rec.title}  [${rec.slug ?? "no slug"}]`);
      console.log(`  ${rec.pages ?? "?"}p, released ${rec.releaseDate ?? "?"}`);
      for (const c of rec.contributions) console.log(`  ${c.contribution ?? "author"}: ${c.author}`);
      for (const e of rec.editions) {
        console.log(`  edition ${e.id}: ${e.format ?? "?"}, ISBN ${e.isbn13 ?? "—"}, ${e.publisher ?? "no publisher"}, ${e.language ?? "?"}`);
      }
    }

    if (opts.addToList) {
      if (!cfg.hardcoverListId) {
        console.log("\nNo active list set — skipping --add-to-list.");
      } else {
        // By id, deliberately: search indexing lags up to a day, so a title
        // lookup won't find a book we just created.
        const entryId = await addBookToList(cfg, cfg.hardcoverListId, created.bookId).catch(() => null);
        console.log(
          entryId === null
            ? `\nCould not add to list ${cfg.hardcoverListId}.`
            : `\nAdded to queue list ${cfg.hardcoverListId} (entry ${entryId}).`,
        );
      }
    }

    console.log(
      `\nhttps://hardcover.app/books/${rec?.slug ?? created.bookId}\n` +
      `Note: search indexing can lag ~a day, so \`hardcover add\` won't find it yet.`,
    );
  } catch (e) {
    die(hardcoverErrMsg(e));
  }
}

const COLLECTION_LABELS: Record<CollectionName, string> = {
  caldecott: "Caldecott Medal/Honor",
  nyt: "NYT/NYPL Best Illustrated",
  all: "Caldecott + NYT/NYPL Best Illustrated",
};

async function cmdSeed(opts: { collection?: string; dryRun?: boolean }): Promise<void> {
  const collection = (opts.collection ?? "caldecott") as CollectionName;
  if (collection !== "all" && !(collection in COLLECTIONS)) {
    die(`Unknown collection "${collection}". Choose one of: ${Object.keys(COLLECTIONS).join(", ")}, all.`);
  }

  const cfg = loadConfig();
  if (!cfg.hardcoverToken) die("Run `library-hold hardcover login` first.");
  if (!cfg.hardcoverListId) die("Run `library-hold hardcover list <name> --create` to pick a queue.");

  const seeds = sortForSeeding(selectCollection(loadPictureBooks(), collection));
  console.log(`\nSeeding ${seeds.length} ${COLLECTION_LABELS[collection]} books into Hardcover list ${cfg.hardcoverListId}…\n`);

  let me;
  try {
    me = await getCurrentUser(cfg);
  } catch (e) {
    die(hardcoverErrMsg(e));
  }

  // Build set of book_ids already in the list to skip duplicates
  let existing;
  try {
    existing = await getListBooks(cfg, cfg.hardcoverListId, me.id);
  } catch (e) {
    die(hardcoverErrMsg(e));
  }
  const existingBookIds = new Set(existing.map((b) => b.bookId));
  const existingTitlesLower = new Set(existing.map((b) => b.title.toLowerCase()));

  const added: string[] = [];
  const skipped: string[] = [];
  const missing: string[] = [];

  for (let i = 0; i < seeds.length; i++) {
    const book = seeds[i]!;
    const prefix = `[${i + 1}/${seeds.length}]`;
    if (existingTitlesLower.has(book.title.toLowerCase())) {
      skipped.push(book.title);
      process.stdout.write(`  ${prefix} ${book.title} — already in list\n`);
      continue;
    }

    let match;
    try {
      // Pass the illustrator too — Hardcover's primary author for a picture
      // book is as often the illustrator or translator as the writer — and
      // refuse to guess. Seeding hundreds of short titles is exactly where a
      // fuzzy prefix match quietly lands on the wrong book.
      match = await matchBookByTitle(cfg, book.title, book.author, {
        alsoBy: book.illustrator ? [book.illustrator] : [],
        requireCreatorMatch: true,
      });
    } catch (e) {
      process.stdout.write(`  ${prefix} ${book.title} — lookup error: ${hardcoverErrMsg(e)}\n`);
      missing.push(book.title);
      continue;
    }

    if (!match) {
      missing.push(book.title);
      process.stdout.write(`  ${prefix} ${book.title} — no Hardcover match\n`);
      continue;
    }

    if (existingBookIds.has(match.id)) {
      skipped.push(book.title);
      process.stdout.write(`  ${prefix} ${book.title} — already in list\n`);
      continue;
    }

    if (opts.dryRun) {
      process.stdout.write(`  ${prefix} ${book.title} → would add (book_id ${match.id}: "${match.title}")\n`);
      added.push(book.title);
      continue;
    }

    const entryId = await addBookToList(cfg, cfg.hardcoverListId, match.id).catch(() => null);
    if (entryId === null) {
      skipped.push(book.title);
      process.stdout.write(`  ${prefix} ${book.title} — could not add (likely duplicate)\n`);
      continue;
    }
    added.push(book.title);
    existingBookIds.add(match.id);
    existingTitlesLower.add(book.title.toLowerCase());
    process.stdout.write(`  ${prefix} ${book.title} — added\n`);
    // Light rate limit so we're a polite Hardcover client
    await new Promise((r) => setTimeout(r, 120));
  }

  console.log("\n" + "=".repeat(50));
  console.log(`${opts.dryRun ? "DRY RUN — would add" : "Added"}: ${added.length}`);
  console.log(`Already in list: ${skipped.length}`);
  console.log(`No Hardcover match: ${missing.length}`);
  if (missing.length) {
    console.log("\nUnmatched titles (add manually in Hardcover if you want them):");
    for (const t of missing) console.log(`  - ${t}`);
  }
  console.log();
}

// ---------------------------------------------------------------------------
// History (checkout/hold tracking)
// ---------------------------------------------------------------------------

/**
 * Resolve the two history list ids, creating + persisting them on first use so
 * the cron has nothing to set up. In --dry-run we don't create anything; if the
 * lists don't exist yet we report against empty ones.
 */
async function ensureHistoryLists(
  cfg: Config,
  dryRun: boolean,
): Promise<{ cfg: Config; pictureListId: number; booksListId: number }> {
  let pictureListId = cfg.historyPictureBooksListId;
  let booksListId = cfg.historyBooksListId;
  if (pictureListId && booksListId) return { cfg, pictureListId, booksListId };

  if (dryRun) {
    if (!pictureListId || !booksListId) {
      console.log("(dry run — history lists not created yet; reporting against empty lists)\n");
    }
    // 0 means "treat as empty" downstream (getListBooks on 0 returns nothing).
    return { cfg, pictureListId: pictureListId ?? 0, booksListId: booksListId ?? 0 };
  }

  let next = { ...cfg };
  if (!pictureListId) {
    const l = await createList(cfg, "Picture Book History", "Picture books I've checked out or held (auto-tracked by library-hold)");
    pictureListId = l.id;
    next.historyPictureBooksListId = l.id;
    console.log(`Created history list "Picture Book History" (id ${l.id}).`);
  }
  if (!booksListId) {
    const l = await createList(cfg, "Book History", "Non-picture books I've checked out or held (auto-tracked by library-hold)");
    booksListId = l.id;
    next.historyBooksListId = l.id;
    console.log(`Created history list "Book History" (id ${l.id}).`);
  }
  saveConfig(next);
  return { cfg: next, pictureListId, booksListId };
}

async function cmdHistorySync(opts: { dryRun?: boolean }): Promise<void> {
  let cfg = await ensureAuth(loadConfig()).catch((e) => die(String(e)));
  if (!cfg.hardcoverToken) {
    die("Hardcover not configured. Run `library-hold hardcover login` first.");
  }

  const ensured = await ensureHistoryLists(cfg, !!opts.dryRun).catch((e) =>
    die(hardcoverErrMsg(e)),
  );
  cfg = ensured.cfg;

  console.log(
    `\n${opts.dryRun ? "DRY RUN — " : ""}Syncing checkouts + holds into Hardcover history ` +
    `(picture → ${ensured.pictureListId || "—"}, other → ${ensured.booksListId || "—"})…\n`,
  );

  const res = await syncHistory(
    cfg,
    ensured.pictureListId,
    ensured.booksListId,
    { dryRun: opts.dryRun },
    (msg) => process.stdout.write(`  ${msg}\n`),
  ).catch((e: unknown) => {
    die(`History sync failed: ${e instanceof HttpError ? `(${e.status}) ${e.message}` : hardcoverErrMsg(e)}`);
  });

  console.log("\n" + "=".repeat(50));
  console.log(`Scanned ${res.scanned} book title(s); skipped ${res.skippedNonBook} non-book item(s).`);
  console.log(`${opts.dryRun ? "Would add" : "Added"} — picture books: ${res.addedPicture.length}, other books: ${res.addedOther.length}`);
  console.log(`Already tracked: ${res.alreadyTracked}`);
  if (res.prunedFromQueue.length) {
    console.log(`${opts.dryRun ? "Would remove" : "Removed"} from queue (checked out): ${res.prunedFromQueue.length}`);
  }
  if (res.addedPicture.length) {
    console.log(`\n  Picture books (${res.addedPicture.length}):`);
    for (const t of res.addedPicture) console.log(`    + ${t}`);
  }
  if (res.addedOther.length) {
    console.log(`\n  Other books (${res.addedOther.length}):`);
    for (const t of res.addedOther) console.log(`    + ${t}`);
  }
  if (res.prunedFromQueue.length) {
    console.log(`\n  ${opts.dryRun ? "Would remove" : "Removed"} from queue (now checked out) (${res.prunedFromQueue.length}):`);
    for (const t of res.prunedFromQueue) console.log(`    - ${t}`);
  }
  if (res.unmatched.length) {
    console.log(`\n  No Hardcover match (${res.unmatched.length}):`);
    for (const t of res.unmatched) console.log(`    ? ${t}`);
  }
  if (res.undetermined.length) {
    console.log(`\n  Hardcover lookup failed — not recorded, will retry next run (${res.undetermined.length}):`);
    for (const t of res.undetermined) console.log(`    ! ${t}`);
  }
  console.log();

  // Exit non-zero so a scheduled run surfaces the gap instead of looking clean.
  // Code 2, not 1: die() uses 1 for real failures (bad credentials, unreachable
  // API), and those need attention, whereas undetermined titles are transient
  // and the next run retries them. A cron wrapper can't tell the two apart if
  // they share an exit code.
  if (res.undetermined.length) {
    console.error(
      `${res.undetermined.length} title(s) could not be checked against Hardcover. ` +
      `Nothing was recorded for them; re-run to pick them up.`,
    );
    process.exitCode = 2;
  }
}

async function cmdTopup(opts: {
  target?: string;
  pickup?: string;
  mix?: string;
  dryRun?: boolean;
}): Promise<void> {
  const target = parseInt(opts.target ?? "10", 10);
  if (isNaN(target) || target < 1) die("--target must be a positive integer.");

  let mix: number | undefined;
  if (opts.mix !== undefined) {
    mix = parseInt(opts.mix, 10);
    if (isNaN(mix) || mix < 0) die("--mix must be a non-negative integer.");
  }

  const cfg = await ensureAuth(loadConfig()).catch((e) => die(String(e)));

  const result = await runTopup(
    cfg,
    target,
    opts.pickup,
    { dryRun: opts.dryRun ?? false, ...(mix === undefined ? {} : { mix }) },
    (msg) => process.stdout.write(`  ${msg}\n`),
  ).catch((e: unknown) => {
    die(`Topup failed: ${e instanceof HttpError ? `(${e.status}) ${e.message}` : hardcoverErrMsg(e)}`);
  });

  const { queueSize, queueOnHold, queueCheckedOut, placed, placedFromNewest, notFound,
    totalHolds, limit, dryRun } = result;
  const fromNewest = new Set(placedFromNewest);
  const headroom = limit - totalHolds;

  if (dryRun) console.log("\n(dry run — no holds were placed)");
  console.log(`\nQueue-derived holds: ${queueOnHold} / target ${target}`);
  console.log(`Hardcover queue size (active): ${queueSize}`);
  if (queueCheckedOut) {
    console.log(`Queue books already checked out (skipped): ${queueCheckedOut}`);
  }
  console.log(`Total library holds: ${totalHolds}/${limit}, headroom: ${headroom}`);

  if (placed.length === 0 && notFound.length === 0) {
    if (queueOnHold >= target) {
      console.log("Already at or above target. Nothing to do.");
    } else if (headroom <= 0) {
      console.log("Hold limit reached — can't place more holds right now.");
    } else if (queueSize === 0) {
      console.log("Hardcover queue is empty (or all entries marked Read/DNF/Ignored). Add picture books in Hardcover.");
    } else {
      console.log("Nothing to place.");
    }
    return;
  }

  console.log("\n" + "=".repeat(50));
  console.log(
    dryRun
      ? `Dry run complete. Would place ${placed.length} hold(s).\n`
      : `Topup complete. Placed ${placed.length} hold(s).\n`,
  );
  if (placed.length) {
    console.log(dryRun ? "  Would place:" : "  Placed:");
    // Tag the ones the mix pulled from the newest end, so the cron log answers
    // "are recent additions actually surfacing?" without reading the queue.
    for (const t of placed) {
      console.log(`    + ${t}${fromNewest.has(t) ? "  (newest)" : ""}`);
    }
  }
  if (notFound.length) {
    // Covers both "the catalog doesn't have it" and "the only title matches
    // were by a different author" — see the per-book reason logged above.
    console.log(`\n  No usable catalog match (${notFound.length}):`);
    for (const t of notFound) console.log(`    ? ${t}`);
  }
  console.log();
}

async function cmdNyt(opts: {
  products?: string;
  account?: string;
  headless: boolean;
}): Promise<void> {
  const cfg = loadConfig();
  const accounts = cfg.nytAccounts;
  if (!accounts?.length) {
    die(
      "No NYT accounts configured. Add nytAccounts to ~/.library-hold/config.json " +
      "or set NYT_ACCOUNTS env var.\n\n" +
      'Example: NYT_ACCOUNTS=\'[{"name":"me","email":"me@example.com","password":"..."}]\'',
    );
  }

  const redeemUrls = cfg.nytRedeemUrls;
  if (!redeemUrls || !Object.keys(redeemUrls).length) {
    die(
      "No NYT redemption URLs configured. Add nytRedeemUrls to ~/.library-hold/config.json " +
      "or set NYT_REDEEM_URLS env var.\n\n" +
      'Example: NYT_REDEEM_URLS=\'{"news":"https://www.nytimes.com/subscription/redeem?..."}\'',
    );
  }

  // Loaded here rather than at module scope — see the note by the imports.
  const { renewNyt, DEFAULT_PROFILE_DIR } = await loadBrowserModule("nyt", () => import("../lib/nyt.js"));

  const products = (opts.products?.split(",") ?? ["news", "cooking", "games"]) as NytProduct[];
  const profileDir = process.env["NYT_BROWSER_PROFILE"] ?? DEFAULT_PROFILE_DIR;

  // Filter to a single account if --account specified
  const targets = opts.account
    ? accounts.filter((a) => a.name === opts.account)
    : accounts;

  if (opts.account && !targets.length) {
    die(`No account named "${opts.account}". Available: ${accounts.map((a) => a.name).join(", ")}`);
  }

  let anyFailed = false;
  for (const account of targets) {
    console.log(`\n— ${account.name} (${account.email}) —`);

    const result = await renewNyt({
      account,
      redeemUrls,
      products,
      headless: opts.headless,
      profileDir,
      timezoneId: cfg.browserTimezone,
      capsolverApiKey: cfg.capsolverApiKey,
      onProgress: (msg) => process.stdout.write(`  ${msg}\n`),
    }).catch((e: unknown) => {
      console.error(`  Fatal error: ${e instanceof Error ? e.message : String(e)}`);
      anyFailed = true;
      return null;
    });

    if (!result) continue;

    if (result.renewed.length) {
      console.log(`  Renewed: ${result.renewed.join(", ")}`);
    }
    if (result.alreadyActive.length) {
      console.log(`  Already active (code refused, no action): ${result.alreadyActive.join(", ")}`);
    }
    console.log(`  Entitlements now: ${result.entitled.join(", ") || "NONE"}`);
    if (result.failed.length) {
      anyFailed = true;
      for (const f of result.failed) {
        console.error(`  Failed ${f.product}: ${f.error}`);
      }
    }
  }

  console.log();
  if (anyFailed) process.exit(1);
}

async function cmdWsj(opts: {
  account?: string;
  headless: boolean;
}): Promise<void> {
  const cfg = loadConfig();
  const accounts = cfg.wsjAccounts;
  if (!accounts?.length) {
    die(
      "No WSJ accounts configured. Add wsjAccounts to ~/.library-hold/config.json " +
      "or set WSJ_ACCOUNTS env var.\n\n" +
      'Example: WSJ_ACCOUNTS=\'[{"name":"me"}]\'\n\n' +
      "The browser profile for each account must already be signed in to WSJ " +
      "(seed it once in headed mode).",
    );
  }

  const redeemUrl = cfg.wsjRedeemUrl;
  if (!redeemUrl) {
    die(
      "No WSJ redemption URL configured. Add wsjRedeemUrl to ~/.library-hold/config.json " +
      "or set WSJ_REDEEM_URL env var.\n\n" +
      'Example: WSJ_REDEEM_URL="https://partner.wsj.com/p/<partner-id>/enter-redemption-code/<CODE>"',
    );
  }

  // Loaded here rather than at module scope — see the note by the imports.
  const { renewWsj, DEFAULT_WSJ_PROFILE_DIR } =
    await loadBrowserModule("wsj", () => import("../lib/wsj.js"));

  const profileDir = process.env["WSJ_BROWSER_PROFILE"] ?? DEFAULT_WSJ_PROFILE_DIR;

  const targets = opts.account
    ? accounts.filter((a) => a.name === opts.account)
    : accounts;

  if (opts.account && !targets.length) {
    die(`No account named "${opts.account}". Available: ${accounts.map((a) => a.name).join(", ")}`);
  }

  let anyFailed = false;
  for (const account of targets) {
    const who = account.email ? `${account.name} (${account.email})` : account.name;
    console.log(`\n— ${who} —`);

    const result = await renewWsj({
      account,
      redeemUrl,
      headless: opts.headless,
      profileDir,
      timezoneId: cfg.browserTimezone,
      onProgress: (msg) => process.stdout.write(`  ${msg}\n`),
    }).catch((e: unknown) => {
      console.error(`  Fatal error: ${e instanceof Error ? e.message : String(e)}`);
      anyFailed = true;
      return null;
    });

    if (!result) continue;

    if (result.redeemed) {
      console.log(
        result.status === "active"
          ? `  WSJ access already active — nothing to renew`
          : `  Renewed WSJ access (3-day window)`,
      );
    } else {
      anyFailed = true;
      console.error(`  Failed: ${result.error ?? "unknown error"}`);
    }
  }

  console.log();
  if (anyFailed) process.exit(1);
}

// ---------------------------------------------------------------------------
// CLI setup
// ---------------------------------------------------------------------------

const program = new Command();

program
  .name("library-hold")
  .description("Place holds at Polaris PowerPAC public libraries, driven by a Hardcover queue")
  .version("2.0.0");

program
  .command("login")
  .description("Authenticate with your library card")
  .option("--card <number>", "Library card / barcode number")
  .option("--pin <pin>", "Library PIN")
  .action((opts: { card?: string; pin?: string }) => cmdLogin(opts));

// ── Household cards ────────────────────────────────────────────────────
const cards = program
  .command("cards")
  .description(
    "Manage additional household library cards. Holds are always placed on the " +
    "primary card, but every card's holds and checkouts are read, so topup " +
    "won't re-request a book someone picked up on another card.",
  );

cards
  .command("list", { isDefault: true })
  .description("Show the primary card and any extra cards")
  .action(() => cmdCardsList());

cards
  .command("add")
  .description("Add (or update) an extra card that topup and history should read")
  .option("--name <name>", "Label for the card, e.g. daughter")
  .option("--card <number>", "Library card / barcode number")
  .option("--pin <pin>", "Library PIN")
  .action((opts: { name?: string; card?: string; pin?: string }) => cmdCardsAdd(opts));

cards
  .command("remove <name>")
  .description("Stop reading an extra card")
  .action((name: string) => cmdCardsRemove(name));

program
  .command("configure")
  .description("Set library domain, home code, hold limit, and default pickup location")
  .action(() => cmdConfigure());

program
  .command("search <query>")
  .description("Search the catalog")
  .option("--format <fmt>", "Filter by format: book, audiobook, ebook, dvd, largeprint, musiccd, map, periodical")
  .action((query: string, opts: { format?: string }) => cmdSearch(query, opts));

program
  .command("request <bibId>")
  .description("Place a hold by Polaris BibID (from search results)")
  .option("--pickup <id>", "Pickup location id")
  .action((id: string, opts: { pickup?: string }) => cmdRequest(id, opts));

program
  .command("holds")
  .description("List your current holds, queue positions, and hold ids")
  .action(() => cmdHolds());

program
  .command("cancel <holdId>")
  .description("Cancel a hold (id comes from `holds`)")
  .option("-y, --yes", "Skip the confirmation prompt")
  .action((holdId: string, opts: { yes?: boolean }) => cmdCancel(holdId, opts));

// No `freeze` / `unfreeze` commands yet. Vega's freeze endpoint never worked
// (see PORT_TO_POLARIS.md); Polaris does support suspending a hold, so this is
// now a missing feature rather than an impossible one.

program
  .command("checkouts")
  .description("List what you have checked out with due dates")
  .action(() => cmdCheckouts());

program
  .command("locations")
  .description("List all pickup locations and their ids")
  .action(() => cmdLocations());

program
  .command("go <query>")
  .description("Search then interactively request a hold")
  .option("--format <fmt>", "Filter by format: book, audiobook, ebook, dvd, largeprint, musiccd, map, periodical")
  .action((query: string, opts: { format?: string }) => cmdGo(query, opts));

program
  .command("batch [titles...]")
  .description(
    "Request holds for multiple titles, auto-picking the top result each. " +
    "Titles can be passed as arguments, read from a file (one per line), or both.",
  )
  .option("-f, --file <path>", "Text file with one title per line (# lines are ignored)")
  .option("--format <fmt>", "Filter all searches by format: book, audiobook, ebook, dvd, largeprint, musiccd, map, periodical")
  .action((titles: string[], opts: { file?: string; format?: string }) =>
    cmdBatch(titles, opts),
  );

// --- Hardcover subcommands -------------------------------------------------

const hardcover = program
  .command("hardcover")
  .description("Manage the Hardcover connection (token, active list, queue contents)");

hardcover
  .command("login")
  .description("Store a Hardcover bearer token (from https://hardcover.app/account/api)")
  .option("--token <token>", "Token (otherwise prompted interactively)")
  .action((opts: { token?: string }) => cmdHardcoverLogin(opts));

hardcover
  .command("lists")
  .description("List your Hardcover lists with ids and book counts")
  .action(() => cmdHardcoverLists());

hardcover
  .command("list <name>")
  .description("Set the active Hardcover list that topup will pull from")
  .option("--create", "Create the list if it doesn't already exist")
  .action((name: string, opts: { create?: boolean }) => cmdHardcoverList(name, opts));

hardcover
  .command("queue")
  .description("Show the books currently in the active Hardcover queue")
  .action(() => cmdHardcoverQueue());

hardcover
  .command("add")
  .argument("<title...>", "Book title to look up on Hardcover")
  .description("Find a book on Hardcover and add it to the active queue list")
  .option("--author <name>", "Author, to disambiguate the search")
  .option("--pick <n>", "Choose the nth candidate instead of auto-matching")
  .option("--dry-run", "Show what would be added without writing to Hardcover")
  .action((title: string[], opts: { author?: string; pick?: string; dryRun?: boolean }) =>
    cmdHardcoverAdd(title, opts));

hardcover
  .command("remove")
  .argument("<title...>", "Title of the queue entry to drop")
  .description("Remove a book from the active queue list")
  .option("--dry-run", "Show what would be removed without writing to Hardcover")
  .action((title: string[], opts: { dryRun?: boolean }) => cmdHardcoverRemove(title, opts));

hardcover
  .command("new-book")
  .argument("<title...>", "Title of the book to create")
  .description("Create a book that doesn't exist in Hardcover's public catalog yet")
  .option("--author <name>", "Author's exact name on Hardcover")
  .option("--author-id <n>", "Author id (skips the name lookup)")
  .option("--translator <name>", "Translator's exact name, credited as Translator")
  .option("--isbn <isbn>", "ISBN-13 or ISBN-10 of the edition being added")
  .option("--also-isbn <isbn>", "Extra ISBN to dedupe against (e.g. the original-language edition)", collectIsbn, [])
  .option("--pages <n>", "Page count")
  .option("--released <date>", "Release date, YYYY-MM-DD")
  .option("--publisher <name>", "Publisher's exact name on Hardcover (imprints are separate)")
  .option("--publisher-id <n>", "Publisher id (skips the name lookup)")
  .option("--format <format>", "Edition format, e.g. Hardcover")
  .option("--subtitle <text>", "Subtitle")
  .option("--add-to-list", "Also add the new book to the active queue list")
  .option("--dry-run", "Resolve and dedupe, print the payload, write nothing")
  .action((title: string[], opts: NewBookOpts) => cmdHardcoverNewBook(title, opts));

// --- Seeding & topup -------------------------------------------------------

program
  .command("seed")
  .description("One-shot: add a bundled award list (caldecott | nyt | all) to your Hardcover queue")
  .option("--collection <name>", "caldecott, nyt, or all", "caldecott")
  .option("--dry-run", "Show what would be added without writing to Hardcover")
  .action((opts: { collection?: string; dryRun?: boolean }) => cmdSeed(opts));

// Kept so the documented first-run command and any existing scripts still work.
program
  .command("seed-caldecott")
  .description("Alias for `seed --collection caldecott`")
  .option("--dry-run", "Show what would be added without writing to Hardcover")
  .action((opts: { dryRun?: boolean }) => cmdSeed({ ...opts, collection: "caldecott" }));

program
  .command("topup")
  .description("Bring queue-derived library holds up to target count (default: 10)")
  .option("--target <n>", "Target number of queue-derived holds", "10")
  .option("--pickup <id>", "Pickup location id (overrides default)")
  .option("--mix <n>", "Holds per run reserved for the newest end of the queue (default: config topupMix / TOPUP_MIX, else 0)")
  .option("--dry-run", "Show which holds would be placed without placing them")
  .action((opts: { target?: string; pickup?: string; mix?: string; dryRun?: boolean }) =>
    cmdTopup(opts),
  );

// --- History (checkout/hold tracking) --------------------------------------

const history = program
  .command("history")
  .description("Track the books you check out / hold into Hardcover history lists");

history
  .command("sync")
  .description(
    "Add current checkouts + holds (books only) to your Hardcover history, " +
    "split into picture books vs other books. Idempotent — safe to run daily.",
  )
  .option("--dry-run", "Show what would be added without writing to Hardcover")
  .action((opts: { dryRun?: boolean }) => cmdHistorySync(opts));

program
  .command("nyt")
  .description("Renew NYT News, Cooking, and Games via library redemption codes")
  .option("--products <list>", "comma-separated: news,cooking,games (default: all)")
  .option("--account <name>", "renew only this account (default: all)")
  .option("--headless", "force headless mode (default: headed via xvfb to evade bot detection)", false)
  .action((opts: { products?: string; account?: string; headless: boolean }) =>
    cmdNyt(opts),
  );

program
  .command("wsj")
  .description("Renew Wall Street Journal access via the library redemption link")
  .option("--account <name>", "renew only this account (default: all)")
  .option("--headless", "force headless mode (default: headed via xvfb to evade bot detection)", false)
  .action((opts: { account?: string; headless: boolean }) => cmdWsj(opts));

// The Polaris client keeps Chrome alive between calls, so the process will not
// exit on its own once any library command has run. Tear it down on every path.
/**
 * Closing the browser is not enough to end the process: Chrome's child process
 * and undici's keep-alive sockets to Hardcover both leave the event loop
 * non-empty, and a `topup` that never exits hangs a cron run forever rather
 * than failing it. So exit explicitly — but only from the callback of a flushing
 * write, because `process.exit()` with a pending pipe write truncates output,
 * and cron wrappers read that output for summaries.
 */
function exitWhenFlushed(code: number): void {
  process.stdout.write("", () => process.exit(code));
}

program
  .parseAsync(process.argv)
  .then(async () => {
    await closeSessions();
    exitWhenFlushed(0);
  })
  .catch(async (e) => {
    await closeSessions().catch(() => {});
    console.error(String(e));
    exitWhenFlushed(1);
  });
