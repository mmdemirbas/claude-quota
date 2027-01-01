import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getUsage, readReadings, type FetchApiFn } from '../src/index.js';
import { usageCachePath, usageDir, readingsPath, legacyCachePath } from '../src/paths.js';
import type { CacheEntry, UsageApiResponse } from '../src/types.js';

// POSIX-only: we redirect HOME and CLAUDE_CONFIG_DIR to a tmp dir so the
// shared usage directory resolves under our control. Windows uses USERPROFILE
// the same way, but the 0o600 enforcement in secure-fs is POSIX-only.
const isPosix = process.platform !== 'win32';

describe('getUsage orchestration', { skip: !isPosix }, () => {
  let tmpHome: string;
  let cfgDir: string;
  let prevHome: string | undefined;
  let prevCfg: string | undefined;
  let prevSilent: string | undefined;
  let prevBase: string | undefined;
  let prevApiBase: string | undefined;

  before(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-quota-getUsage-'));
    cfgDir = path.join(tmpHome, '.claude');
    fs.mkdirSync(cfgDir, { recursive: true });

    prevHome = process.env.HOME;
    prevCfg = process.env.CLAUDE_CONFIG_DIR;
    prevSilent = process.env.CLAUDE_QUOTA_SILENT;
    prevBase = process.env.ANTHROPIC_BASE_URL;
    prevApiBase = process.env.ANTHROPIC_API_BASE_URL;
    process.env.HOME = tmpHome;
    process.env.CLAUDE_CONFIG_DIR = cfgDir;
    process.env.CLAUDE_QUOTA_SILENT = '1';
    // ANTHROPIC_BASE_URL may be set by the user's environment to a local
    // proxy. getUsage short-circuits to `none` for any non-api.anthropic.com
    // origin — clear both vars for the test scope.
    delete process.env.ANTHROPIC_BASE_URL;
    delete process.env.ANTHROPIC_API_BASE_URL;

    // Plant a credentials file. Using a custom CLAUDE_CONFIG_DIR makes
    // readFromKeychain compute a hashed service name that won't exist,
    // so the file path is consulted.
    const credPath = path.join(cfgDir, '.credentials.json');
    fs.writeFileSync(credPath, JSON.stringify({
      claudeAiOauth: {
        accessToken: 'test-tok',
        subscriptionType: 'claude_max_20',
        rateLimitTier: 'default_claude_max_20x',
        expiresAt: Date.now() + 24 * 3600_000,
      },
    }), { mode: 0o600 });
    fs.chmodSync(credPath, 0o600);
  });

  after(() => {
    const restore = (name: string, prev: string | undefined): void => {
      if (prev === undefined) delete process.env[name]; else process.env[name] = prev;
    };
    restore('HOME', prevHome);
    restore('CLAUDE_CONFIG_DIR', prevCfg);
    restore('CLAUDE_QUOTA_SILENT', prevSilent);
    restore('ANTHROPIC_BASE_URL', prevBase);
    restore('ANTHROPIC_API_BASE_URL', prevApiBase);
    try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  beforeEach(() => {
    // Wipe the whole shared directory plus any legacy cache, so each test
    // starts cold and no migration fires except where a test plants one. Both are named from
    // this test's own folder, never from usageDir(): that one follows the environment, and
    // without the lines in `before` it is the real ~/.claude.
    try { fs.rmSync(path.join(cfgDir, 'usage'), { recursive: true, force: true }); } catch { /* ignore */ }
    try { fs.rmSync(path.join(cfgDir, 'plugins', 'claude-quota'), { recursive: true, force: true }); } catch { /* ignore */ }
  });

  function readEntryFile(): CacheEntry {
    return JSON.parse(fs.readFileSync(usageCachePath(), 'utf8')) as CacheEntry;
  }

  function makeFetcher(response: { data: UsageApiResponse | null; error?: 'rate-limited' | 'network' | 'timeout' | 'parse' | `http-${number}`; retryAfterSec?: number }, calls?: { count: number }): FetchApiFn {
    return async (_token: string) => {
      if (calls) calls.count++;
      return response;
    };
  }

  const goodResponse: UsageApiResponse = {
    five_hour: { utilization: 25, resets_at: new Date(Date.now() + 3600_000).toISOString() },
    seven_day: { utilization: 17, resets_at: new Date(Date.now() + 86400_000).toISOString() },
  };

  // ── Cache-hit path ────────────────────────────────────────────────────────

  test('cache hit returns cached value without invoking the fetcher', async () => {
    const calls = { count: 0 };
    const fetcher = makeFetcher({ data: goodResponse }, calls);

    // Cold call writes the cache.
    const first = await getUsage({ fetcher });
    assert.equal(calls.count, 1);
    assert.equal(first.data?.fiveHour, 25);

    // Second call within hard TTL must serve cache, no second fetch.
    const second = await getUsage({ fetcher });
    assert.equal(calls.count, 1, 'cached response must not re-invoke the fetcher');
    assert.equal(second.data?.fiveHour, 25);
  });

  // ── Lock contention path ──────────────────────────────────────────────────

  test('peer holding the fetch lock yields without firing a duplicate fetch', async () => {
    // Plant a fresh peer-held lock.
    fs.mkdirSync(usageDir(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(usageDir(), '.fetch.lock'), '99999', { mode: 0o600 });

    const calls = { count: 0 };
    const fetcher = makeFetcher({ data: goodResponse }, calls);
    const result = await getUsage({ fetcher });

    assert.equal(calls.count, 0, 'must not fetch while peer holds the lock');
    // No cache exists either → returns none.
    assert.equal(result.data, null);
  });

  // ── 429 backoff path ──────────────────────────────────────────────────────

  test('429 stores backoff state; subsequent call within backoff returns last-good without re-fetching', async () => {
    const calls = { count: 0 };

    // Step 1: a successful fetch lands the cache (acts as last-good baseline).
    await getUsage({ fetcher: makeFetcher({ data: goodResponse }, calls) });
    assert.equal(calls.count, 1);

    // Step 2: a 429. Force re-fetch to bypass the cache TTL.
    const rl = await getUsage({ forceRefresh: true, fetcher: makeFetcher({ data: null, error: 'rate-limited', retryAfterSec: 60 }, calls) });
    assert.equal(calls.count, 2);
    assert.equal(rl.data?.apiError, 'rate-limited');
    assert.equal(rl.data?.fiveHour, 25, 'rate-limited display must show last-good values');

    // Step 3: another call inside the backoff window — must NOT fetch.
    const within = await getUsage({ fetcher: makeFetcher({ data: goodResponse }, calls) });
    assert.equal(calls.count, 2, 'inside backoff window the fetcher must not fire');
    assert.equal(within.data?.apiError, 'rate-limited');
  });

  // ── Non-429 failure preserves rate-limit state ────────────────────────────

  test('500 between two 429s preserves the backoff counter and last-good snapshot', async () => {
    const calls = { count: 0 };

    // Each failure has to happen *outside* an active backoff, because a
    // participant in backoff must not fetch at all — including on forceRefresh.
    // Expiring the window between attempts is what a real sequence of failures
    // separated by minutes looks like.
    const expireBackoff = (): void => {
      const entry = readEntryFile();
      entry.backoff.retryAfterUntil = Date.now() - 1;
      entry.timestamp = Date.now() - 25 * 3600_000; // past the 24h cap too
      fs.writeFileSync(usageCachePath(), JSON.stringify(entry), { mode: 0o600 });
      fs.chmodSync(usageCachePath(), 0o600);
    };

    await getUsage({ fetcher: makeFetcher({ data: goodResponse }, calls) });
    // First 429 → counter = 1, lastGood captured.
    await getUsage({ forceRefresh: true, fetcher: makeFetcher({ data: null, error: 'rate-limited' }, calls) });
    assert.equal(readEntryFile().backoff.rateLimitedCount, 1);

    expireBackoff();
    // Intervening 500 — must NOT wipe counter or lastGood.
    await getUsage({ forceRefresh: true, fetcher: makeFetcher({ data: null, error: 'http-500' }, calls) });

    expireBackoff();
    // Second 429 — the counter escalates rather than restarting.
    await getUsage({ forceRefresh: true, fetcher: makeFetcher({ data: null, error: 'rate-limited' }, calls) });

    const entry = readEntryFile();
    assert.equal(entry.backoff.rateLimitedCount, 2, 'counter must escalate across the 500');
    assert.ok(entry.lastGood, 'lastGood must survive the 500');
    assert.equal(entry.lastGood?.buckets.fiveHour?.utilization, 25);
  });

  test('an active backoff blocks forceRefresh too', async () => {
    const calls = { count: 0 };
    await getUsage({ fetcher: makeFetcher({ data: goodResponse }, calls) });
    await getUsage({
      forceRefresh: true,
      fetcher: makeFetcher({ data: null, error: 'rate-limited', retryAfterSec: 600 }, calls),
    });
    const after429 = calls.count;

    // The backoff check used to live only inside the cache read, which
    // forceRefresh skips — so a caller asking for a refresh fetched straight
    // through it and escalated the counter for everyone.
    const countBefore = readEntryFile().backoff.rateLimitedCount;
    const result = await getUsage({ forceRefresh: true, fetcher: makeFetcher({ data: goodResponse }, calls) });

    assert.equal(calls.count, after429, 'no request may be made inside a backoff');
    assert.equal(result.source, 'backoff');
    assert.equal(result.data?.fiveHour, 25, 'and last-good is still shown');
    assert.equal(readEntryFile().backoff.rateLimitedCount, countBefore, 'nor may the counter move');
  });

  test('a non-429 failure keeps showing the last good numbers', async () => {
    const calls = { count: 0 };
    await getUsage({ fetcher: makeFetcher({ data: goodResponse }, calls) });

    const result = await getUsage({
      forceRefresh: true,
      fetcher: makeFetcher({ data: null, error: 'http-500' }, calls),
    });

    // Blanking the display over one 500, with a fresh reading on disk, throws
    // away information we still hold. §2 says lastGood exists for this.
    assert.equal(result.data?.fiveHour, 25);
    assert.equal(result.data?.apiError, 'http-500');
    // ...and NOT apiUnavailable, which renderers read as "nothing to show, draw
    // a warning instead of the bars". Setting both is what hid the numbers.
    assert.equal(result.data?.apiUnavailable, undefined);
  });

  // ── Retry-After upper bound ───────────────────────────────────────────────
  //
  // A tampered cache (any same-user process can write data.js) — or a
  // server returning a pathological Retry-After — could plant a
  // retryAfterUntil far in the future and silence the plugin until the
  // file is manually deleted. The read-site cap (RETRY_AFTER_MAX_MS = 24h)
  // is the safety valve.
  test('cached retryAfterUntil is capped so a corrupt value cannot silence the plugin forever', async () => {
    const calls = { count: 0 };

    // Plant a cache that *claims* to be rate-limited until 99 years from
    // now, but whose timestamp is 25 hours in the past. With the cap, the
    // effective retryUntil is timestamp + 24h, which is already past — so
    // the read should fall through and the next getUsage must fetch.
    const ancient = Date.now() - 25 * 3600_000;
    const planted: CacheEntry = {
      schemaVersion: 1,
      timestamp: ancient,
      reading: {
        fetchedAt: ancient,
        planName: 'Max 20x',
        buckets: {},
        extraUsage: null,
        error: 'rate-limited',
      },
      lastGood: null,
      backoff: {
        rateLimitedCount: 1,
        retryAfterUntil: Date.now() + 99 * 365 * 24 * 3600_000,
      },
    };
    fs.mkdirSync(usageDir(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(usageCachePath(), JSON.stringify(planted), { mode: 0o600 });
    fs.chmodSync(usageCachePath(), 0o600);

    const result = await getUsage({ fetcher: makeFetcher({ data: goodResponse }, calls) });
    assert.equal(calls.count, 1, 'cap must let the read fall through after RETRY_AFTER_MAX_MS');
    assert.equal(result.data?.fiveHour, 25);
  });

  // ── Force refresh + lock ──────────────────────────────────────────────────

  test('forceRefresh re-invokes the fetcher even when the cache is fresh', async () => {
    const calls = { count: 0 };
    await getUsage({ fetcher: makeFetcher({ data: goodResponse }, calls) });
    assert.equal(calls.count, 1);
    await getUsage({ forceRefresh: true, fetcher: makeFetcher({ data: goodResponse }, calls) });
    assert.equal(calls.count, 2, 'forceRefresh must bypass the cache');
  });

  // ── The fetcher keeps the plan profile warm ───────────────────────────────
  //
  // Only the statusline refreshed the profile, so a machine whose sessions ran
  // from a board kept a six-week-old profile and a stale plan name.

  test('the participant that fetches usage refreshes a cold profile, and names the plan from it', async () => {
    const asked: string[] = [];
    const result = await getUsage({
      fetcher: makeFetcher({ data: goodResponse }),
      profileFetcher: async (token) => {
        asked.push(token);
        return {
          organization: {
            uuid: 'org-1',
            organization_type: 'claude_max',
            rate_limit_tier: 'default_claude_max_20x',
          },
        };
      },
    });
    assert.deepEqual(asked, ['test-tok']);
    assert.equal(result.data?.planName, 'Ultra');
    assert.ok(fs.existsSync(path.join(usageDir(), 'profile.json')), 'the profile is cached for every participant');

    // Warm now: the next fetch reads the file instead of asking again.
    await getUsage({ forceRefresh: true, fetcher: makeFetcher({ data: goodResponse }), profileFetcher: async (token) => {
      asked.push(token);
      return null;
    } });
    assert.equal(asked.length, 1);
  });

  test('reads the profile again at once when a window starts over before its reset', async () => {
    // A Pro account, read and cached.
    const asked: string[] = [];
    const pro = { organization: { uuid: 'org-1', organization_type: 'claude_pro', rate_limit_tier: 'default_claude_ai' } };
    const max = { organization: { uuid: 'org-1', organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_5x' } };
    const full: UsageApiResponse = {
      five_hour: { utilization: 100, resets_at: new Date(Date.now() + 2 * 3600_000).toISOString() },
      seven_day: { utilization: 16, resets_at: new Date(Date.now() + 6 * 86400_000).toISOString() },
    };
    await getUsage({ fetcher: makeFetcher({ data: full }), profileFetcher: async (token) => { asked.push(token); return pro; } });
    assert.equal(asked.length, 1);

    // Still climbing: nothing says the plan moved, and the warm profile is not asked again.
    const climbing: UsageApiResponse = { ...full, seven_day: { ...full.seven_day!, utilization: 18 } };
    await getUsage({ forceRefresh: true, fetcher: makeFetcher({ data: climbing }), profileFetcher: async (token) => { asked.push(token); return pro; } });
    assert.equal(asked.length, 1);

    // Upgraded: both windows start afresh hours before the five hours were due.
    const afresh: UsageApiResponse = {
      five_hour: { utilization: 3, resets_at: new Date(Date.now() + 5 * 3600_000).toISOString() },
      seven_day: { utilization: 0, resets_at: new Date(Date.now() + 7 * 86400_000).toISOString() },
    };
    const result = await getUsage({ forceRefresh: true, fetcher: makeFetcher({ data: afresh }), profileFetcher: async (token) => { asked.push(token); return max; } });
    assert.equal(asked.length, 2, 'the profile is read again on the start-over, warm or not');
    assert.equal(result.data?.planName, 'Max');
    assert.equal(readEntryFile().reading?.planName, 'Max', 'every participant reads the new name');
  });

  test('names the plan from the profile\'s own display name over the tier table', async () => {
    const result = await getUsage({
      fetcher: makeFetcher({ data: goodResponse }),
      profileFetcher: async () => ({
        organization: {
          uuid: 'org-1',
          organization_type: 'claude_max',
          // A multiplier the table does not list: only the display name is right.
          rate_limit_tier: 'default_claude_max_7x',
          plan_display_name: 'Ultra',
        },
      }),
    });
    assert.equal(result.data?.planName, 'Ultra');
  });

  test('a display name carrying control characters is dropped for the tier table', async () => {
    const result = await getUsage({
      fetcher: makeFetcher({ data: goodResponse }),
      profileFetcher: async () => ({
        organization: {
          uuid: 'org-1',
          organization_type: 'claude_max',
          rate_limit_tier: 'default_claude_max_20x',
          plan_display_name: 'Ultra\u001b[31m',
        },
      }),
    });
    assert.equal(result.data?.planName, 'Ultra');
    const cached = JSON.parse(fs.readFileSync(path.join(usageDir(), 'profile.json'), 'utf8')) as Record<string, unknown>;
    assert.equal(cached.planDisplayName, undefined);
  });

  test('a profile cache written before the display name was kept is still read', async () => {
    fs.mkdirSync(usageDir(), { recursive: true, mode: 0o700 });
    const file = path.join(usageDir(), 'profile.json');
    fs.writeFileSync(file, JSON.stringify({
      v: 2, orgUUID: 'org-1', rateLimitTier: 'default_claude_max_20x',
      organizationType: 'claude_max', timestamp: Date.now(),
    }), { mode: 0o600 });
    const asked: string[] = [];
    const result = await getUsage({
      fetcher: makeFetcher({ data: goodResponse }),
      profileFetcher: async (token) => { asked.push(token); return null; },
    });
    assert.deepEqual(asked, [], 'a warm v2 cache is not re-fetched');
    assert.equal(result.data?.planName, 'Ultra');
  });

  // A failed refresh used to leave nothing behind: the plan name silently
  // stopped being refreshed for as long as the failure lasted.
  test('a failed profile refresh is reported once per attempt, without the token', async () => {
    const lines: string[] = [];
    const original = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: unknown): boolean => {
      if (typeof chunk === 'string') lines.push(chunk);
      return true;
    }) as typeof process.stderr.write;
    delete process.env.CLAUDE_QUOTA_SILENT;
    try {
      await getUsage({ fetcher: makeFetcher({ data: goodResponse }), profileFetcher: async () => null });
      await getUsage({
        forceRefresh: true,
        fetcher: makeFetcher({ data: goodResponse }),
        profileFetcher: async () => ({ organization: {} }),
      });
      await getUsage({
        forceRefresh: true,
        fetcher: makeFetcher({ data: goodResponse }),
        profileFetcher: async () => { throw new Error('socket hang up'); },
      });
    } finally {
      process.stderr.write = original;
      process.env.CLAUDE_QUOTA_SILENT = '1';
    }
    const failures = lines.filter((line) => line.includes('profile refresh failed'));
    assert.equal(failures.length, 3, failures.join(''));
    assert.match(failures[0] ?? '', /no usable answer/);
    assert.match(failures[1] ?? '', /names no organization/);
    assert.match(failures[2] ?? '', /socket hang up/);
    assert.ok(failures.every((line) => !line.includes('test-tok')), 'the token never reaches the log');
  });

  // ── Which buckets the API sent, apart from their values ──────────────────
  //
  // `five_hour: null` and no five_hour at all both became a null bucket, so a
  // reader could not tell "the API says this plan has none" from "the API did
  // not say". The keys present are now recorded beside the values.

  test('records which bucket fields the response carried, null-valued or not', async () => {
    const result = await getUsage({
      fetcher: makeFetcher({
        data: {
          five_hour: null,
          seven_day: { utilization: 55, resets_at: new Date(Date.now() + 86400_000).toISOString() },
          seven_day_opus: null,
        },
      }),
    });
    assert.equal(result.data?.fiveHour, null);
    assert.deepEqual(result.data?.reported, ['fiveHour', 'sevenDay', 'sevenDayOpus']);
    assert.deepEqual(readEntryFile().reading?.reported, ['fiveHour', 'sevenDay', 'sevenDayOpus']);
    const log = readReadings();
    assert.deepEqual(log[log.length - 1]?.reported, ['fiveHour', 'sevenDay', 'sevenDayOpus']);
  });

  test('records the cloud credit the response carries, in dollars', async () => {
    const result = await getUsage({
      fetcher: makeFetcher({
        data: {
          ...goodResponse,
          iguana_necktie: {
            utilization: 100,
            resets_at: '2026-11-05T07:59:00+00:00',
            limit_dollars: 250,
            used_dollars: 250.107632,
            remaining_dollars: 0,
          },
        },
      }),
    });
    const expected = {
      limitDollars: 250,
      usedDollars: 250.107632,
      remainingDollars: 0,
      resetsAt: '2026-11-05T07:59:00.000Z',
    };
    assert.deepEqual(result.data?.cloudCredit, expected);
    assert.deepEqual(readEntryFile().reading?.cloudCredit, expected);
    // Served again from the cache, through the on-disk shape.
    const again = await getUsage({ fetcher: makeFetcher({ data: goodResponse }) });
    assert.deepEqual(again.data?.cloudCredit, expected);
  });

  test('keeps a null credit apart from an absent or unreadable one', async () => {
    const nulled = await getUsage({ fetcher: makeFetcher({ data: { ...goodResponse, iguana_necktie: null } }) });
    assert.equal(nulled.data?.cloudCredit, null);
    const absent = await getUsage({ forceRefresh: true, fetcher: makeFetcher({ data: goodResponse }) });
    assert.equal(absent.data?.cloudCredit, undefined);
    assert.equal('cloudCredit' in (readEntryFile().reading ?? {}), false);
    const garbled = await getUsage({
      forceRefresh: true,
      fetcher: makeFetcher({ data: { ...goodResponse, iguana_necktie: { limit_dollars: -1, used_dollars: 3 } } }),
    });
    assert.equal(garbled.data?.cloudCredit, undefined);
  });

  // ── Limit resets and scoped limits ────────────────────────────────────────

  /** A captured response under `test/fixtures/`, found from the compiled test's directory. */
  function fixture(name: string): UsageApiResponse {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 4; i++) {
      const candidate = path.join(dir, 'test', 'fixtures', name);
      if (fs.existsSync(candidate)) return JSON.parse(fs.readFileSync(candidate, 'utf8')) as UsageApiResponse;
      dir = path.dirname(dir);
    }
    throw new Error(`fixture ${name} not found above this test`);
  }

  test('records the limit-reset status and the scoped limits the response carries', async () => {
    // `GET /api/oauth/usage?cedar_ember=1`, answered 2026-11-09 to a Claude Code
    // token: the program does not answer on this surface, so no grants; the
    // Fable limit is at 4 of its own 100, having spent 2 of the weekly 100 and
    // allowed 50.
    const result = await getUsage({ fetcher: makeFetcher({ data: fixture('usage-cedar-ember-2026-11-09.json') }) });
    const resets = {
      eligible: false,
      ineligibleReason: 'surface',
      atLimit: false,
      grants: [],
      weeklyResetsAt: null,
      cooldownUntil: null,
    };
    const scoped = [{
      label: 'Fable',
      modelId: null,
      surface: null,
      percent: 4,
      resetsAt: '2026-11-15T15:00:00.192Z',
      active: false,
      usedPercentOfWeekly: 2,
      allowancePercentOfWeekly: 50,
    }];
    assert.deepEqual(result.data?.resets, resets);
    assert.deepEqual(result.data?.scoped, scoped);
    // The rest of the answer still reads as before the query was added.
    assert.equal(result.data?.sevenDay, 42);
    assert.equal(result.data?.fiveHour, null);
    assert.deepEqual(result.data?.extraUsage, { enabled: false });
    assert.ok(result.data?.reported?.includes('fiveHour'));
    // On disk, and back through the on-disk shape.
    assert.deepEqual(readEntryFile().reading?.resets, resets);
    assert.deepEqual(readEntryFile().reading?.scoped, scoped);
    const again = await getUsage({ fetcher: makeFetcher({ data: goodResponse }) });
    assert.equal(again.source, 'cache');
    assert.deepEqual(again.data?.resets, resets);
    assert.deepEqual(again.data?.scoped, scoped);
  });

  test('keeps a grant with its scope, count and expiry, and drops a malformed one', async () => {
    // Not a captured response: no grant has been seen through this surface yet.
    // The shape is the one Claude Code 2.1.318 validates its own answer against.
    const result = await getUsage({
      fetcher: makeFetcher({
        data: {
          ...goodResponse,
          cedar_ember: {
            eligible: true,
            at_limit: false,
            exhausted: [],
            grants: [
              {
                id: 'grant_fable', label: 'Fable reset', resets_total: 3, resets_left: 3,
                starts_at: '2026-11-01T00:00:00+00:00', ends_at: '2026-12-01T00:00:00+00:00',
                clears: ['seven_day_overage_included'], paused: false, usable_now: true,
                use_requires_limit: false, percent_used: { seven_day: 2, seven_day_overage_included: 4 },
                blocking: [], type: 'weekly', gives_back_weekly: true,
              },
              {
                id: 'grant_full', label: '', resets_total: 1, resets_left: 0,
                clears: ['five_hour', 'seven_day'], paused: false, usable_now: false,
                use_requires_limit: true, percent_used: {}, blocking: [], type: 'full',
                gives_back_weekly: false,
              },
              { label: 'no id, no count' },
            ],
            next_grant_id: 'grant_fable',
            weekly_resets_at: '2026-11-15T15:00:00+00:00',
            cooldown_until: null,
          },
        },
      }),
    });
    assert.deepEqual(result.data?.resets, {
      eligible: true,
      ineligibleReason: null,
      atLimit: false,
      grants: [
        {
          id: 'grant_fable', label: 'Fable reset', clears: ['seven_day_overage_included'],
          total: 3, left: 3, startsAt: '2026-11-01T00:00:00.000Z', endsAt: '2026-12-01T00:00:00.000Z',
          type: 'weekly', givesBackWeekly: true, usableNow: true, paused: false,
          percentUsed: { seven_day: 2, seven_day_overage_included: 4 },
          unavailableReason: null, useRequiresLimit: false, blocking: [],
        },
        {
          id: 'grant_full', label: '', clears: ['five_hour', 'seven_day'],
          total: 1, left: 0, startsAt: null, endsAt: null,
          type: 'full', givesBackWeekly: false, usableNow: false, paused: false,
          percentUsed: {},
          unavailableReason: null, useRequiresLimit: true, blocking: [],
        },
      ],
      weeklyResetsAt: '2026-11-15T15:00:00.000Z',
      cooldownUntil: null,
    });
    assert.deepEqual(readEntryFile().reading?.resets, result.data?.resets);
  });

  test('keeps a null reset status apart from an absent or unreadable one', async () => {
    const nulled = await getUsage({ fetcher: makeFetcher({ data: { ...goodResponse, cedar_ember: null } }) });
    assert.equal(nulled.data?.resets, null);
    assert.equal(readEntryFile().reading?.resets, null);
    const absent = await getUsage({ forceRefresh: true, fetcher: makeFetcher({ data: goodResponse }) });
    assert.equal(absent.data?.resets, undefined);
    assert.equal(absent.data?.scoped, undefined);
    assert.equal('resets' in (readEntryFile().reading ?? {}), false);
    assert.equal('scoped' in (readEntryFile().reading ?? {}), false);
    const garbled = await getUsage({
      forceRefresh: true,
      fetcher: makeFetcher({ data: { ...goodResponse, cedar_ember: { grants: [] }, limits: 'none' } }),
    });
    assert.equal(garbled.data?.resets, undefined);
    assert.equal(garbled.data?.scoped, undefined);
  });

  test('a reading written before the fields existed reads as unknown, not as none', async () => {
    fs.mkdirSync(usageDir(), { recursive: true, mode: 0o700 });
    const now = Date.now();
    const reading = {
      fetchedAt: now, planName: 'Ultra',
      buckets: { fiveHour: null, sevenDay: { utilization: 5, resetsAt: null } },
      extraUsage: null, error: null,
    };
    fs.writeFileSync(usageCachePath(), JSON.stringify({
      schemaVersion: 1, timestamp: now, reading, lastGood: reading,
      backoff: { rateLimitedCount: 0, retryAfterUntil: null },
    }), { mode: 0o600 });
    const result = await getUsage({ fetcher: makeFetcher({ data: goodResponse }) });
    assert.equal(result.source, 'cache');
    assert.equal(result.data?.reported, undefined);
    assert.equal(result.data?.cloudCredit, undefined);
    assert.equal(result.data?.resets, undefined);
    assert.equal(result.data?.scoped, undefined);
  });

  test('an injected usage transport asks for no profile unless one is injected too', async () => {
    await getUsage({ fetcher: makeFetcher({ data: goodResponse }) });
    assert.equal(fs.existsSync(path.join(usageDir(), 'profile.json')), false);
  });

  // ── ANTHROPIC_BASE_URL is honoured but does not block the fetch ───────────
  //
  // A user routing Claude Code through a local token-rewriting proxy
  // (RTK at http://127.0.0.1:3457, or a self-hosted gateway) used to see
  // an empty plan/quota line because getUsage short-circuited. The
  // request itself targets api.anthropic.com directly via api.ts, so
  // setting ANTHROPIC_BASE_URL must not prevent the call.
  test('non-anthropic ANTHROPIC_BASE_URL does not block the fetch', async () => {
    const restore = process.env.ANTHROPIC_BASE_URL;
    process.env.ANTHROPIC_BASE_URL = 'http://127.0.0.1:3457';
    try {
      const calls = { count: 0 };
      const result = await getUsage({ fetcher: makeFetcher({ data: goodResponse }, calls) });
      assert.equal(calls.count, 1, 'fetcher must run despite a non-anthropic base URL');
      assert.equal(result.data?.fiveHour, 25);
    } finally {
      if (restore === undefined) delete process.env.ANTHROPIC_BASE_URL;
      else process.env.ANTHROPIC_BASE_URL = restore;
    }
  });

  // ── The shared reading log ────────────────────────────────────────────────

  test('a successful fetch appends to the readings log; a failure does not', async () => {
    await getUsage({ fetcher: makeFetcher({ data: goodResponse }) });
    assert.equal(readReadings().length, 1);

    await getUsage({ forceRefresh: true, fetcher: makeFetcher({ data: null, error: 'http-500' }) });
    assert.equal(readReadings().length, 1, 'a failure is not a measurement');

    await getUsage({ forceRefresh: true, fetcher: makeFetcher({ data: goodResponse }) });
    assert.equal(readReadings().length, 2);
  });

  test('a torn final line does not cost the readings before it', async () => {
    await getUsage({ fetcher: makeFetcher({ data: goodResponse }) });
    fs.appendFileSync(readingsPath(), '{"fetchedAt":123,"buck');
    assert.equal(readReadings().length, 1);
  });

  // ── Legacy import ─────────────────────────────────────────────────────────

  test('a pre-protocol cache is adopted rather than discarded', async () => {
    const ts = Date.now();
    const legacy = {
      data: {
        planName: 'Max 20x',
        fiveHour: 33, fiveHourResetAt: new Date(ts + 3600_000).toISOString(),
        sevenDay: 11, sevenDayResetAt: null,
        sonnet: null, sonnetResetAt: null,
        opus: null, opusResetAt: null,
        design: null, designResetAt: null,
        routines: null, routinesResetAt: null,
        code: null, codeResetAt: null,
        extraUsage: null,
        fetchedAt: ts,
      },
      timestamp: ts,
      rateLimitedCount: 4,
    };
    fs.mkdirSync(path.dirname(legacyCachePath()), { recursive: true });
    fs.writeFileSync(legacyCachePath(), `var DATA=${JSON.stringify(legacy)};`, { mode: 0o600 });
    fs.chmodSync(legacyCachePath(), 0o600);

    const calls = { count: 0 };
    const result = await getUsage({ fetcher: makeFetcher({ data: goodResponse }, calls) });

    assert.equal(calls.count, 0, 'an adopted cache is still a cache hit');
    assert.equal(result.data?.fiveHour, 33);
    assert.equal(readEntryFile().backoff.rateLimitedCount, 4, 'the backoff counter must survive the import');
  });
});
