import type { Reading, UsageData, UsageResult } from './types.js';
import { BUCKET_API_FIELDS } from './types.js';
import { readCredentials, getPlanName } from './credentials.js';
import {
  clamp,
  parseCloudCredit,
  parseDate,
  parseExtraUsage,
  parseResets,
  parseScopedLimits,
  jitteredBackoff,
  reportedBuckets,
} from './parse.js';
import {
  backoffUntil,
  bumpTimestamp,
  migrateLegacyCache,
  priorBuckets,
  readCache,
  readEntry,
  readEntryStatus,
  toReading,
  toUsageData,
  updateEntry,
} from './cache.js';
import { acquireFetchLock } from './lock.js';
import { fetchApi } from './api.js';
import { ensureProfileCached, readProfileCache, warnProfileRefreshFailed, type FetchProfileFn } from './profile.js';
import { appendReading } from './readings.js';
import { writeFileSecure } from './secure-fs.js';
import { debugPath } from './paths.js';

/** Test seam: callers can inject a fake fetcher without standing up an HTTP server. */
export type FetchApiFn = typeof fetchApi;

export interface GetUsageOpts {
  forceRefresh?: boolean;
  fetcher?: FetchApiFn;
  /**
   * How the participant that fetches usage refreshes the plan profile. Defaults
   * to the real endpoint; a caller that injects `fetcher` gets no profile
   * refresh unless it injects this too, so a test never reaches the network.
   */
  profileFetcher?: FetchProfileFn;
}

function debugEnabled(): boolean {
  return process.env.CLAUDE_USAGE_DEBUG === '1' || process.env.CLAUDE_QUOTA_DEBUG === '1';
}

/**
 * The plan name is a label, not a measurement.
 *
 * The profile API's `plan_display_name` is the name itself, and its
 * `rate_limit_tier` the next best thing; the credential's copy
 * can be stale after a plan change until Claude Code refreshes the OAuth
 * token. `skipCreds` matters on the cache-hit path: reading the credential
 * costs a Keychain invocation (~50-200 ms), which is not worth paying on every
 * statusline tick just to re-confirm a name we already have.
 */
function livePlanName(now: number, skipCreds = false): string | null {
  const profile = readProfileCache(now);
  if (profile?.rateLimitTier || profile?.organizationType) {
    const fromProfile = getPlanName(profile.organizationType ?? '', profile.rateLimitTier);
    // The ids decide whether this is a subscription at all; given that it is,
    // the profile's own name for the plan wins over the tier table.
    if (fromProfile) return profile.planDisplayName ?? fromProfile;
  }
  if (skipCreds) return null;
  const creds = readCredentials(now);
  return creds ? getPlanName(creds.subscriptionType, creds.rateLimitTier) : null;
}

/**
 * Read whatever is cached. Never fetches, never writes, never spawns.
 *
 * For callers that want to render the current number without becoming
 * responsible for keeping it fresh.
 */
export function readCachedUsage(now: number = Date.now()): UsageResult {
  const cached = readCache(now);
  if (!cached) return { data: null, isStale: false, source: 'none' };
  const fresh = livePlanName(now, /* skipCreds */ true);
  const data = fresh ? { ...cached.data, planName: fresh } : cached.data;
  return { data, isStale: cached.isStale, source: cached.source };
}

/**
 * The whole point of the package: a usage reading, fetched only if nobody else
 * already did.
 *
 * Every participant on the machine calls this. Whoever finds the shared entry
 * stale and wins the lock pays for one request; everyone else reads what that
 * one wrote. A participant that is the only one running still gets a number,
 * because it is also the one that fetches.
 */
/**
 * How far a window's share must fall, in points, before the fall is a start-over
 * rather than the API's rounding.
 */
const START_OVER_POINTS = 2;

/**
 * Whether the five hours or the week started over before the reset the last good
 * reading named: its share fell while that reset was still ahead. A scheduled
 * reset is not this - by then `now` is past the moment the prior reading gave.
 */
export function startedOverEarly(prior: Reading | null, usage: UsageData, now: number): boolean {
  if (prior === null) return false;
  const windows: Array<[string, number | null]> = [
    ['fiveHour', usage.fiveHour],
    ['sevenDay', usage.sevenDay],
  ];
  for (const [key, share] of windows) {
    const before = prior.buckets[key];
    if (before == null || before.utilization == null || share == null) continue;
    const due = before.resetsAt === null ? Number.NaN : Date.parse(before.resetsAt);
    if (Number.isFinite(due) && now < due && share <= before.utilization - START_OVER_POINTS) return true;
  }
  return false;
}

export async function getUsage(opts?: GetUsageOpts): Promise<UsageResult> {
  const now = Date.now();

  if (!opts?.forceRefresh) {
    const cached = readCache(now);
    if (cached) {
      // Re-derive the plan name from the profile cache only — see livePlanName.
      const fresh = livePlanName(now, /* skipCreds */ true);
      let data = cached.data;
      if (fresh) data = { ...data, planName: fresh };
      else if (!data.planName) {
        const full = livePlanName(now);
        if (full) data = { ...data, planName: full };
      }
      return { data, isStale: cached.isStale, source: cached.source };
    }
  }

  // Nothing usable in the shared entry. If this machine has a pre-protocol
  // claude-quota cache, adopt it rather than discarding a live backoff counter
  // and the last good reading — which is exactly what a rate-limited account
  // can least afford to lose.
  if (migrateLegacyCache(now) && !opts?.forceRefresh) {
    const cached = readCache(now);
    if (cached) {
      const fresh = livePlanName(now, /* skipCreds */ true);
      return {
        data: fresh ? { ...cached.data, planName: fresh } : cached.data,
        isStale: cached.isStale,
        source: cached.source,
      };
    }
  }

  const none: UsageResult = { data: null, isStale: false, source: 'none' };

  /*
   * A 429 backoff binds `forceRefresh` too.
   *
   * The backoff check lived only inside `readCache`, which `forceRefresh`
   * skips — so a caller asking for a refresh fetched straight through an
   * active backoff and drove `rateLimitedCount` up another doubling for every
   * participant on the machine. §5 says a participant in backoff never
   * fetches, with no exception for who is asking. `--background` is reachable
   * by anything on the machine, so this cannot rely on callers being careful.
   */
  if (opts?.forceRefresh) {
    const entry = readEntry();
    if (
      entry !== null &&
      entry.reading?.error === 'rate-limited' &&
      entry.backoff.rateLimitedCount > 0 &&
      now < backoffUntil(entry)
    ) {
      const display = entry.lastGood
        ? { ...toUsageData(entry.lastGood), apiError: 'rate-limited' as const }
        : null;
      return { data: display, isStale: false, source: 'backoff' };
    }
  }

  // A newer participant owns this file (§7). It is keeping the reading current
  // and this build cannot store what it would fetch, so stand down rather than
  // spend a request and then overwrite a file we do not understand. Recovering
  // from a stale future-schema file — the newer tool having been removed — is a
  // matter of deleting it, which is why this warns rather than failing silently.
  if (readEntryStatus().kind === 'future') return none;

  // ANTHROPIC_BASE_URL is deliberately ignored: the OAuth usage endpoint is
  // tied to anthropic.com and does not exist behind a proxy or gateway. A user
  // on a Bedrock-only setup simply has no Claude OAuth token, readCredentials
  // returns null, and we do nothing. That is not an error state.
  const creds = readCredentials(now);
  if (!creds) return none;

  let planName = livePlanName(now);
  if (!planName) return none; // API-key user, not a subscription

  const lock = acquireFetchLock(now);
  if (!lock) {
    // A peer is fetching. Re-read — their write may have just landed — and
    // otherwise yield rather than fire a duplicate request.
    const cached = readCache(now);
    if (cached) {
      return { data: cached.data, isStale: cached.isStale, source: 'peer' };
    }
    return { data: null, isStale: false, source: 'peer' };
  }

  // Holding the lock. Mark the entry fresh before the request so peers reading
  // mid-flight do not queue refreshes of their own. The reading is untouched:
  // nobody is shown a number that was not measured.
  bumpTimestamp(now);

  /*
   * The participant that fetches usage also keeps the plan profile warm.
   *
   * Only the statusline used to, so a machine where the statusline stopped
   * running - its sessions driven from a board instead - kept a profile from
   * 2026-09-21 for six weeks with a 24-hour TTL, and the plan name fell back to
   * the credential's copy. Here it rides the one fetch a few minutes, under its
   * own lock, and costs a file read when the profile is fresh. A failure leaves
   * the old name - it is a label, not a measurement - and is reported
   * (`warnProfileRefreshFailed`), so a name that has stopped being refreshed is
   * visible rather than silent.
   */
  const realTransport = opts?.fetcher === undefined;
  if (realTransport || opts?.profileFetcher !== undefined) {
    try {
      await ensureProfileCached(opts?.profileFetcher);
      planName = livePlanName(now) ?? planName;
    } catch (error) {
      // The name already in hand stands. Not a token: the class and message only.
      warnProfileRefreshFailed(error instanceof Error ? `${error.name}: ${error.message}` : 'unexpected failure');
    }
  }

  let result;
  try {
    /*
     * A synchronous throw out of the transport is a failed fetch, not an
     * exception for the caller to deal with.
     *
     * `https.request` throws ERR_INVALID_CHAR on a token carrying a control
     * character, and that rejection used to propagate out of getUsage. The
     * statusline's own catch then wrote to stderr, leaving stdout — which *is*
     * the statusline — empty: no model, no git, no quota, no error. And because
     * the entry had already been bumped, every peer stood down for two minutes
     * over a fetch that never happened. Recording it as a network failure gets
     * the failure TTL, the last-good display, and a legible ⚠ instead.
     */
    try {
      result = await (opts?.fetcher ?? fetchApi)(creds.accessToken);
    } catch {
      return {
        data: writeFailure(now, planName, 'network', undefined),
        isStale: false,
        source: 'fetch',
      };
    }

    if (!result.data) {
      return { data: writeFailure(now, planName, result.error, result.retryAfterSec), isStale: false, source: 'fetch' };
    }

    if (debugEnabled()) {
      try {
        writeFileSecure(
          debugPath('.debug-api.json'),
          JSON.stringify({ fetchedAt: now, raw: result.data }, null, 2),
        );
      } catch { /* ignore */ }
    }

    const usage: UsageData = {
      planName,
      fetchedAt: now,
      fiveHour: clamp(result.data.five_hour?.utilization),
      fiveHourResetAt: parseDate(result.data.five_hour?.resets_at),
      sevenDay: clamp(result.data.seven_day?.utilization),
      sevenDayResetAt: parseDate(result.data.seven_day?.resets_at),
      sonnet: clamp(result.data.seven_day_sonnet?.utilization),
      sonnetResetAt: parseDate(result.data.seven_day_sonnet?.resets_at),
      opus: clamp(result.data.seven_day_opus?.utilization),
      opusResetAt: parseDate(result.data.seven_day_opus?.resets_at),
      // Codenames are Anthropic-internal; the mapping is inferred from the
      // labels on claude.ai/settings/usage. Run with CLAUDE_USAGE_DEBUG=1 to
      // dump the raw response when a bucket that should be there is missing.
      //   cowork     → Claude Design
      //   oauth_apps → Claude Routines
      //   omelette   → Claude Code
      design: clamp(result.data.seven_day_cowork?.utilization),
      designResetAt: parseDate(result.data.seven_day_cowork?.resets_at),
      routines: clamp(result.data.seven_day_oauth_apps?.utilization),
      routinesResetAt: parseDate(result.data.seven_day_oauth_apps?.resets_at),
      code: clamp(result.data.seven_day_omelette?.utilization),
      codeResetAt: parseDate(result.data.seven_day_omelette?.resets_at),
      extraUsage: parseExtraUsage(result.data.extra_usage),
      // Present-but-null and omitted both clamp to null above; this keeps them apart.
      reported: reportedBuckets(result.data, BUCKET_API_FIELDS),
      cloudCredit: Object.prototype.hasOwnProperty.call(result.data, 'iguana_necktie')
        ? parseCloudCredit(result.data.iguana_necktie)
        : undefined,
      // Read-only, like everything here: the status says what the account holds;
      // spending one is a step a person takes on claude.ai.
      resets: Object.prototype.hasOwnProperty.call(result.data, 'cedar_ember')
        ? parseResets(result.data.cedar_ember)
        : undefined,
      scoped: parseScopedLimits(result.data.limits, result.data.weekly_scoped_shares),
    };

    /*
     * A window that started over before its reset was due says the account
     * changed under the cached profile: an upgrade starts both windows afresh
     * (2026-11-26: a Pro account moved to Max read "Pro" for a day, because the
     * profile is kept 24 hours and the CLI's credential keeps the plan it was
     * issued with). A reset spent on claude.ai looks the same and costs the same
     * one request. Only here, on a fetch, and only on that change: the next
     * reading compares with this one and finds nothing to re-read for.
     */
    if (realTransport || opts?.profileFetcher !== undefined) {
      if (startedOverEarly(readEntry()?.lastGood ?? null, usage, now)) {
        try {
          await ensureProfileCached(opts?.profileFetcher, { force: true });
          usage.planName = livePlanName(now) ?? usage.planName;
        } catch (error) {
          warnProfileRefreshFailed(error instanceof Error ? `${error.name}: ${error.message}` : 'unexpected failure');
        }
      }
    }

    const reading = toReading(usage, now, priorBuckets());
    updateEntry(now, (entry) => {
      entry.timestamp = now;
      entry.reading = reading;
      entry.lastGood = reading;
      entry.backoff = { rateLimitedCount: 0, retryAfterUntil: null };
    });
    appendReading(reading);

    return { data: { ...usage, buckets: reading.buckets }, isStale: false, source: 'fetch' };
  } finally {
    lock.release();
  }
}

/**
 * Record a failed fetch and return what the caller should show.
 *
 * `lastGood` and `rateLimitedCount` are preserved across *every* failure kind,
 * not just 429s. Without that, a single intermittent 500 between two 429s
 * wiped the last good reading (so the user saw "no data" instead of real
 * numbers) and reset the counter, defeating the exponential escalation.
 */
function writeFailure(
  now: number,
  planName: string,
  error: UsageData['apiError'],
  retryAfterSec: number | undefined,
): UsageData {
  const isRateLimit = error === 'rate-limited';
  const failure: UsageData = {
    planName,
    fiveHour: null, fiveHourResetAt: null,
    sevenDay: null, sevenDayResetAt: null,
    sonnet: null, sonnetResetAt: null,
    opus: null, opusResetAt: null,
    design: null, designResetAt: null,
    routines: null, routinesResetAt: null,
    code: null, codeResetAt: null,
    extraUsage: null,
    apiUnavailable: true,
    apiError: error,
  };

  // Read last-good before the update rather than inside the callback. The
  // callback does not run when updateEntry declines or fails to write, and the
  // assignment-inside-a-callback pattern also forced a cast that switched off
  // type checking on the return value below.
  const priorEntry = readEntry();
  const lastGood: UsageData | null = priorEntry?.lastGood ? toUsageData(priorEntry.lastGood) : null;

  updateEntry(now, (entry) => {
    entry.timestamp = now;
    entry.reading = toReading(failure, now, entry.reading?.buckets ?? entry.lastGood?.buckets);
    if (isRateLimit) {
      const count = entry.backoff.rateLimitedCount + 1;
      entry.backoff = {
        rateLimitedCount: count,
        // The server's Retry-After when it sent one; otherwise a jittered
        // backoff, so peers coming off the same count do not all retry at the
        // same instant and re-trigger the 429 in lockstep.
        retryAfterUntil: retryAfterSec ? now + retryAfterSec * 1000 : now + jitteredBackoff(count),
      };
    }
  });

  /*
   * Show the numbers we have, whatever kind of failure this was.
   *
   * Last-good used to be substituted only for a 429, so a single HTTP 500 or
   * one timeout blanked the whole quota display for the failure TTL even with a
   * twenty-second-old reading on disk. §2 says last-good exists precisely so a
   * participant can keep showing real numbers during an outage instead of
   * blanking, and the dashboard already honoured that; the statusline path was
   * the odd one out.
   */
  // Only `apiError`: these are real numbers, so `apiUnavailable` — which
  // renderers read as "nothing to show, draw a warning instead" — is false of
  // them. See the note in cache.ts readCache.
  if (lastGood) {
    return { ...lastGood, apiError: error };
  }
  return failure;
}
