import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// ---------------------------------------------------------------------------
// Persistent Chrome profile hygiene, shared by the nyt and wsj renewers.
//
// Deliberately narrow: this is *not* the launch/redeem/poll harness that
// AUTO_RENEW_DESIGN.md defers until a third publisher exists. It's one piece of
// profile bookkeeping that both renewers need and that neither should own.
// ---------------------------------------------------------------------------

const SINGLETON_FILES = ["SingletonLock", "SingletonSocket", "SingletonCookie"];

function processIsAlive(pid: number): boolean {
  try {
    // Signal 0 performs the permission/existence check without delivering.
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove an orphaned Chrome singleton lock from a persistent profile.
 *
 * Chrome writes `SingletonLock` as a symlink whose target is `hostname-pid`,
 * and refuses to start if it can't prove the owner is gone. In Docker every
 * run gets a fresh container hostname, so a lock left behind by a crashed run
 * looks to Chrome like a live process "on another computer" — and it never
 * expires. One crash therefore wedges that profile permanently until the stale
 * lock is removed.
 *
 * The guard keeps this safe rather than merely lucky: a lock owned by a live
 * pid *on this same host* is left alone, so we can never yank the profile out
 * from under a concurrent run. Anything else — a different hostname, or a pid
 * that no longer exists — is by definition unrecoverable and safe to clear.
 */
export function clearStaleSingletonLocks(
  profileDir: string,
  log: (msg: string) => void = () => {},
): void {
  let target: string | undefined;
  try {
    target = fs.readlinkSync(path.join(profileDir, "SingletonLock"));
  } catch {
    // Absent, or a plain file rather than a symlink. Fall through and sweep.
  }

  if (target) {
    const match = /^(.*)-(\d+)$/.exec(target);
    const host = match?.[1];
    const pid = match?.[2] ? Number(match[2]) : undefined;
    if (host && pid && host === os.hostname() && processIsAlive(pid)) {
      log(`  Chrome profile lock held by live pid ${pid} — leaving it alone`);
      return;
    }
  }

  for (const name of SINGLETON_FILES) {
    fs.rmSync(path.join(profileDir, name), { force: true });
  }
  if (target) log(`  cleared stale Chrome profile lock (${target})`);
}
