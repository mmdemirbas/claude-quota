import { test, describe, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  effectiveResets,
  getUsage,
  mergeWebResets,
  readCachedUsage,
  readResets,
  type FetchApiFn,
} from '../src/index.js';
import { fetchLockPath, usageCachePath, usageDir } from '../src/paths.js';
import { CACHE_TTL_MS, FETCH_COORDINATION_MS } from '../src/constants.js';
import type { CacheEntry, ResetsData, UsageApiResponse } from '../src/types.js';

/**
 * The reset status from the claude.ai web session, protocol §2.2.
 *
 * The fixture is the web session's real answer of 2026-11-11 to
 * `GET /api/organizations/<org>/usage?cedar_ember=1`, cut to the fields that
 * matter here and with the block's account description (`event_props`) taken
 * out: four grants, one of them already spent.
 */

const isPosix = process.platform !== 'win32';

function fixture(name: string): Record<string, unknown> {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 4; i++) {
    const candidate = path.join(dir, 'test', 'fixtures', name);
    if (fs.existsSync(candidate)) return JSON.parse(fs.readFileSync(candidate, 'utf8')) as Record<string, unknown>;
    dir = path.dirname(dir);
  }
  throw new Error(`fixture ${name} not found above this test`);
}

const WEB = 'web-usage-cedar-ember-2026-11-11.json';
const OAUTH = 'usage-cedar-ember-2026-11-09.json';

describe('the reset status from the web session', { skip: !isPosix }, () => {
  let tmpHome: string;
  const saved: Record<string, string | undefined> = {};
  const ENV = ['HOME', 'CLAUDE_CONFIG_DIR', 'CLAUDE_QUOTA_SILENT', 'ANTHROPIC_BASE_URL'];

  before(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-usage-web-resets-'));
    const cfgDir = path.join(tmpHome, '.claude');
    fs.mkdirSync(cfgDir, { recursive: true });
    for (const k of ENV) saved[k] = process.env[k];
    process.env.HOME = tmpHome;
    process.env.CLAUDE_CONFIG_DIR = cfgDir;
    process.env.CLAUDE_QUOTA_SILENT = '1';
    delete process.env.ANTHROPIC_BASE_URL;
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
    for (const k of ENV) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  beforeEach(() => {
    fs.rmSync(usageDir(), { recursive: true, force: true });
  });

  const entryFile = (): CacheEntry => JSON.parse(fs.readFileSync(usageCachePath(), 'utf8')) as CacheEntry;
  const fetcher = (data: unknown): FetchApiFn => async () => ({ data: data as UsageApiResponse });

  test('takes the reset block alone, every grant with what stands in its way', async () => {
    const at = Date.now() - 5_000;
    const outcome = await mergeWebResets(fixture(WEB), { fetchedAt: at });
    assert.deepEqual(outcome, { ok: true, fetchedAt: at, eligible: true, grants: 4, left: 3 });

    const stored = entryFile().webResets as { fetchedAt: number; resets: ResetsData };
    assert.equal(stored.fetchedAt, at);
    assert.equal(stored.resets.eligible, true);
    assert.deepEqual(
      stored.resets.grants.map((g) => [g.id, g.left, g.total, g.usableNow, g.unavailableReason]),
      [
        ['full-reset-2611', 1, 1, true, null],
        ['launch-2610-fable', 0, 1, false, 'unavailable'],
        ['launch-2610-fable-12mo', 1, 1, true, null],
        ['launch-2610-fable-6mo', 1, 1, true, null],
      ],
    );
    const weekly = stored.resets.grants[0];
    assert.deepEqual(weekly.clears, ['seven_day', 'seven_day_overage_included']);
    assert.deepEqual(weekly.percentUsed, { seven_day: 75, seven_day_overage_included: 46 });
    assert.equal(weekly.endsAt, '2026-12-10T22:00:00.000Z');
    assert.equal(weekly.type, 'weekly');
    assert.equal(weekly.useRequiresLimit, false);
    assert.deepEqual(weekly.blocking, []);
    assert.equal(stored.resets.weeklyResetsAt, '2026-11-15T15:00:00.000Z');
    // Nothing else from the answer: the buckets and limits are the reading's business.
    assert.equal(entryFile().reading, null);
  });

  test('changes nothing but its own key: the timestamp, readings and backoff stay as they were', async () => {
    await getUsage({ fetcher: fetcher(fixture(OAUTH)) });
    const before = entryFile();
    await mergeWebResets(fixture(WEB));
    const after = entryFile();
    const { webResets, ...rest } = after;
    assert.ok(webResets);
    assert.deepEqual(rest, before);
  });

  test('an OAuth answer that says "surface" neither wipes the block nor shadows it', async () => {
    const at = Date.now() - 60_000;
    await mergeWebResets(fixture(WEB), { fetchedAt: at });
    // A newer fetch, through the OAuth endpoint: ineligible, no grants.
    const fetched = await getUsage({ fetcher: fetcher(fixture(OAUTH)) });
    assert.equal(fetched.data?.resets?.grants.length, 4);
    assert.deepEqual(fetched.data?.resetsOrigin, { source: 'web', fetchedAt: at });

    // The reading keeps what its own source said; the block is still beside it.
    assert.equal(entryFile().reading?.resets?.ineligibleReason, 'surface');
    assert.equal((entryFile().webResets as { fetchedAt: number }).fetchedAt, at);

    const cached = readCachedUsage();
    assert.equal(cached.data?.resets?.eligible, true);
    assert.deepEqual(cached.data?.resetsOrigin, { source: 'web', fetchedAt: at });
  });

  test('with no web block, a reader is told the OAuth answer and where it came from', async () => {
    const fetched = await getUsage({ fetcher: fetcher(fixture(OAUTH)) });
    assert.equal(fetched.data?.resets?.ineligibleReason, 'surface');
    assert.equal(fetched.data?.resetsOrigin?.source, 'oauth');
    assert.equal(fetched.data?.resetsOrigin?.fetchedAt, fetched.data?.fetchedAt);
  });

  test('the reading\'s own status wins only when it is eligible and newer', () => {
    const web = { fetchedAt: 1_000, resets: { eligible: true, ineligibleReason: null, atLimit: false, grants: [], weeklyResetsAt: null, cooldownUntil: null } };
    const eligible: ResetsData = { ...web.resets, atLimit: true };
    const surface: ResetsData = { ...web.resets, eligible: false, ineligibleReason: 'surface' };
    assert.equal(effectiveResets(eligible, 2_000, web)?.origin.source, 'oauth');
    assert.equal(effectiveResets(eligible, 500, web)?.origin.source, 'web');
    assert.equal(effectiveResets(surface, 2_000, web)?.origin.source, 'web');
    assert.equal(effectiveResets(null, 2_000, web)?.origin.source, 'web');
    assert.equal(effectiveResets(undefined, undefined, web)?.origin.source, 'web');
    assert.equal(effectiveResets(surface, 2_000, undefined)?.origin.source, 'oauth');
    assert.equal(effectiveResets(undefined, undefined, undefined), null);
  });

  test('the block stays readable after the reading has gone cold, with its age', async () => {
    const at = Date.now() - 3 * 3600_000;
    await getUsage({ fetcher: fetcher(fixture(OAUTH)) });
    await mergeWebResets(fixture(WEB), { fetchedAt: at });
    // Age the entry past the hard TTL: readCache serves nothing now.
    const entry = entryFile();
    entry.timestamp -= CACHE_TTL_MS * 10;
    fs.writeFileSync(usageCachePath(), JSON.stringify(entry), { mode: 0o600 });
    assert.equal(readCachedUsage().data, null);

    const resets = readResets();
    assert.equal(resets?.origin.source, 'web');
    assert.equal(resets?.origin.fetchedAt, at);
    assert.equal(resets?.resets?.grants.length, 4);
  });

  test('a block read at or before the stored one is refused, so a repeat ends where it began', async () => {
    const at = Date.now() - 10_000;
    assert.equal((await mergeWebResets(fixture(WEB), { fetchedAt: at })).ok, true);
    const first = fs.readFileSync(usageCachePath(), 'utf8');
    assert.deepEqual(await mergeWebResets(fixture(WEB), { fetchedAt: at }), { ok: false, reason: 'older-than-stored' });
    assert.deepEqual(await mergeWebResets(fixture(WEB), { fetchedAt: at - 1 }), { ok: false, reason: 'older-than-stored' });
    assert.equal(fs.readFileSync(usageCachePath(), 'utf8'), first);
  });

  test('refuses an answer with no block, a null one, and one that does not hold to the validator', async () => {
    const answer = fixture(WEB);
    const { cedar_ember: _block, ...withoutBlock } = answer;
    assert.deepEqual(await mergeWebResets(withoutBlock), { ok: false, reason: 'no-reset-block' });
    assert.deepEqual(await mergeWebResets({ ...answer, cedar_ember: null }), { ok: false, reason: 'no-reset-block' });
    assert.deepEqual(await mergeWebResets({ cedar_ember: { eligible: 'yes' } }), { ok: false, reason: 'unreadable' });
    assert.deepEqual(await mergeWebResets([answer]), { ok: false, reason: 'not-a-usage-answer' });
    assert.deepEqual(await mergeWebResets('{}'), { ok: false, reason: 'not-a-usage-answer' });
    assert.deepEqual(
      await mergeWebResets(answer, { fetchedAt: Date.now() + 3600_000 }),
      { ok: false, reason: 'bad-time' },
    );
    assert.equal(fs.existsSync(usageCachePath()), false);
  });

  test('waits for a peer\'s fetch, and writes nothing if the lock never comes free', async () => {
    fs.mkdirSync(usageDir(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(fetchLockPath(), 'peer.0000000000000000', { mode: 0o600 });
    let clock = Date.now();
    let waited = 0;
    const outcome = await mergeWebResets(fixture(WEB), {
      now: () => clock,
      // The lock file's mtime is real time, so the fake clock never makes it stale.
      sleep: async (ms) => {
        waited += ms;
        clock += ms;
        // Keep the peer's lock fresh, as a live holder's would be.
        fs.utimesSync(fetchLockPath(), new Date(clock), new Date(clock));
      },
    });
    assert.deepEqual(outcome, { ok: false, reason: 'busy' });
    assert.ok(waited > FETCH_COORDINATION_MS, `waited ${waited} ms`);
    assert.equal(fs.existsSync(usageCachePath()), false);
    assert.equal(fs.readFileSync(fetchLockPath(), 'utf8'), 'peer.0000000000000000');
  });

  test('takes the lock once the peer lets go, and releases it after', async () => {
    fs.mkdirSync(usageDir(), { recursive: true, mode: 0o700 });
    fs.writeFileSync(fetchLockPath(), 'peer.0000000000000000', { mode: 0o600 });
    let polls = 0;
    const outcome = await mergeWebResets(fixture(WEB), {
      sleep: async () => {
        polls += 1;
        if (polls === 2) fs.unlinkSync(fetchLockPath());
      },
    });
    assert.equal(outcome.ok, true);
    assert.equal(polls, 2);
    assert.equal(fs.existsSync(fetchLockPath()), false);
  });

  test('stands down on a file from a newer schema', async () => {
    fs.mkdirSync(usageDir(), { recursive: true, mode: 0o700 });
    const future = JSON.stringify({ schemaVersion: 99, timestamp: Date.now(), reading: null });
    fs.writeFileSync(usageCachePath(), future, { mode: 0o600 });
    assert.deepEqual(await mergeWebResets(fixture(WEB)), { ok: false, reason: 'newer-schema' });
    assert.equal(fs.readFileSync(usageCachePath(), 'utf8'), future);
  });
});
