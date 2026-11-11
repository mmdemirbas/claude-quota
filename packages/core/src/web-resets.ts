import { readEntryStatus, migrateLegacyCache, updateEntry, webResetsOf } from './cache.js';
import { acquireFetchLock } from './lock.js';
import { parseResets } from './parse.js';
import { FETCH_COORDINATION_MS } from './constants.js';

/**
 * The way in for the reset status as the claude.ai web session reads it.
 * Protocol §2.2.
 *
 * The OAuth endpoint this package fetches answers the reset question with
 * `ineligible_reason: "surface"` for any client but Claude Code's interactive
 * CLI (read 2026-11-11). The claude.ai web session answers it in full, from
 * `GET /api/organizations/<org>/usage?cedar_ember=1`. This package cannot reach
 * that session and does not try: a program that can hands the session's answer
 * to this function, which takes only the reset block out of it, holds it to the
 * same validator as the OAuth answer, and keeps it beside the readings.
 *
 * Nothing here reaches the network, and nothing here spends a reset.
 */

export type MergeRefusal =
  /** Not a JSON object: not the usage endpoint's answer at all. */
  | 'not-a-usage-answer'
  /** No `cedar_ember`, or `null`: the web endpoint states it only when asked with `?cedar_ember=1`. */
  | 'no-reset-block'
  /** A block that does not hold to the validator; it says nothing either way. */
  | 'unreadable'
  /** A fetch time that is not a time, or lies in the future. */
  | 'bad-time'
  /** The stored block was read at or after this one; it stands. Not a failure. */
  | 'older-than-stored'
  /** Another participant held the fetch lock for longer than a fetch can take. */
  | 'busy'
  /** `usage.json` belongs to a newer schema (§7): not ours to write. */
  | 'newer-schema'
  /** The write failed; the file is as it was. */
  | 'write-failed';

export type MergeOutcome =
  | { ok: true; fetchedAt: number; eligible: boolean; grants: number; left: number }
  | { ok: false; reason: MergeRefusal };

export interface MergeOpts {
  /** Unix ms at which the web session answered. Defaults to now. */
  fetchedAt?: number;
  /** Test seams. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** How far ahead of this clock a stated fetch time may lie: one minute of skew between two processes. */
const FUTURE_SLACK_MS = 60_000;
/** How often a merge that found the lock held looks again. */
const LOCK_POLL_MS = 250;

/**
 * Merge the reset block of a web usage answer into the shared cache.
 *
 * Holds the cache's rules: the write happens under the fetch lock, as every
 * write of `usage.json` does (§4), and changes the `webResets` key and nothing
 * else - not the timestamp, the reading, the last good reading or the backoff,
 * so no peer is told a quota number was measured when none was. A block read
 * at or before the stored one is refused, which makes the merge idempotent: run
 * twice, or again after a crash, it ends in the same state.
 *
 * The lock is waited for, not raced: a fetch holds it for at most the API
 * timeout, and a holder that died is reclaimed once the lock is older than
 * the staleness threshold. So the wait is bounded by that threshold plus one
 * poll, and a merge that still cannot take it reports `busy` and writes
 * nothing.
 */
export async function mergeWebResets(answer: unknown, opts: MergeOpts = {}): Promise<MergeOutcome> {
  const clock = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));

  if (answer === null || typeof answer !== 'object' || Array.isArray(answer)) {
    return { ok: false, reason: 'not-a-usage-answer' };
  }
  const block = (answer as Record<string, unknown>).cedar_ember;
  if (block === undefined || block === null) return { ok: false, reason: 'no-reset-block' };
  const resets = parseResets(block);
  if (resets === null || resets === undefined) return { ok: false, reason: 'unreadable' };

  const started = clock();
  const fetchedAt = opts.fetchedAt ?? started;
  if (!Number.isFinite(fetchedAt) || fetchedAt <= 0 || fetchedAt > started + FUTURE_SLACK_MS) {
    return { ok: false, reason: 'bad-time' };
  }

  let lock = acquireFetchLock(started);
  while (lock === null && clock() - started <= FETCH_COORDINATION_MS + LOCK_POLL_MS) {
    await sleep(LOCK_POLL_MS);
    lock = acquireFetchLock(clock());
  }
  if (lock === null) return { ok: false, reason: 'busy' };

  try {
    const now = clock();
    const read = readEntryStatus();
    if (read.kind === 'future') return { ok: false, reason: 'newer-schema' };
    if (read.kind === 'entry') {
      const stored = webResetsOf(read.entry.webResets);
      if (stored !== undefined && stored.fetchedAt >= fetchedAt) {
        return { ok: false, reason: 'older-than-stored' };
      }
    } else {
      // The first write on a machine that still holds the pre-protocol cache
      // would otherwise make `usage.json` exist, and the one-shot import of the
      // old backoff state and last good reading would never run.
      migrateLegacyCache(now);
    }
    const written = updateEntry(now, (entry) => {
      entry.webResets = { fetchedAt, resets };
    });
    if (written === null) return { ok: false, reason: 'write-failed' };
    return {
      ok: true,
      fetchedAt,
      eligible: resets.eligible,
      grants: resets.grants.length,
      left: resets.grants.reduce((sum, grant) => sum + grant.left, 0),
    };
  } finally {
    lock.release();
  }
}
