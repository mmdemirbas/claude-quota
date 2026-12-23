import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { canonicalPlanName, credentialStateOf, getPlanName, MAX_TIER_UNKNOWN, parseCredentials, readFromFile, type CredentialsFile, keychainServiceName, keychainReader, KEYCHAIN_RECHECK_MS, type KeychainDeps } from '../src/credentials.js';

const NOW = 1_700_000_000_000; // fixed reference timestamp (ms)

describe('parseCredentials', () => {
  test('returns null when accessToken is missing', () => {
    assert.equal(parseCredentials({}, NOW), null);
    assert.equal(parseCredentials({ claudeAiOauth: {} }, NOW), null);
  });

  test('returns credentials when token is present and not expired', () => {
    const data: CredentialsFile = {
      claudeAiOauth: {
        accessToken: 'tok',
        subscriptionType: 'claude_max_20',
        expiresAt: NOW + 3_600_000,
      },
    };
    const creds = parseCredentials(data, NOW);
    assert.ok(creds);
    assert.equal(creds.accessToken, 'tok');
    assert.equal(creds.subscriptionType, 'claude_max_20');
  });

  test('returns null when token is numerically expired', () => {
    const data: CredentialsFile = {
      claudeAiOauth: { accessToken: 'tok', expiresAt: NOW - 1 },
    };
    assert.equal(parseCredentials(data, NOW), null);
  });

  // Finding 4: type confusion — string expiresAt produces NaN comparison, bypassing expiry
  test('returns null when expiresAt is a string (type confusion)', () => {
    const data = {
      claudeAiOauth: {
        accessToken: 'tok',
        subscriptionType: 'claude_max_20',
        expiresAt: '2000-01-01T00:00:00Z' as unknown as number, // expired date as string
      },
    } satisfies CredentialsFile;
    assert.equal(parseCredentials(data, NOW), null);
  });

  // Finding 1: CRLF injection — newlines in token must be stripped before use in HTTP headers
  test('strips CR and LF from accessToken', () => {
    const data: CredentialsFile = {
      claudeAiOauth: { accessToken: 'tok\r\nX-Evil: injected', subscriptionType: 'claude_max_20' },
    };
    const creds = parseCredentials(data, NOW);
    assert.ok(creds);
    assert.equal(creds.accessToken, 'tokX-Evil: injected');
    assert.ok(!creds.accessToken.includes('\r'));
    assert.ok(!creds.accessToken.includes('\n'));
  });

  test('returns null when token is empty after stripping CRLF', () => {
    const data: CredentialsFile = {
      claudeAiOauth: { accessToken: '\r\n', subscriptionType: 'claude_max_20' },
    };
    assert.equal(parseCredentials(data, NOW), null);
  });
});

// readFromFile bypasses Keychain, so we can exercise the permission
// guard deterministically without interference from the host's macOS
// Keychain entries. POSIX-only.
const isPosix = process.platform !== 'win32';
describe('readFromFile permission guard', { skip: !isPosix }, () => {
  let tmpDir: string;
  let prevCfg: string | undefined;
  let prevSilent: string | undefined;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-quota-creds-'));
    prevCfg = process.env['CLAUDE_CONFIG_DIR'];
    prevSilent = process.env['CLAUDE_QUOTA_SILENT'];
    process.env['CLAUDE_CONFIG_DIR'] = tmpDir;
    process.env['CLAUDE_QUOTA_SILENT'] = '1';
  });

  after(() => {
    if (prevCfg === undefined) delete process.env['CLAUDE_CONFIG_DIR'];
    else process.env['CLAUDE_CONFIG_DIR'] = prevCfg;
    if (prevSilent === undefined) delete process.env['CLAUDE_QUOTA_SILENT'];
    else process.env['CLAUDE_QUOTA_SILENT'] = prevSilent;
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  function writeCreds(mode: number, expiresAt: number): void {
    const credPath = path.join(tmpDir, '.credentials.json');
    const body = JSON.stringify({
      claudeAiOauth: {
        accessToken: 'planted-tok',
        subscriptionType: 'claude_max_20',
        expiresAt,
      },
    });
    fs.writeFileSync(credPath, body);
    fs.chmodSync(credPath, mode);
  }

  test('returns credentials when file is 0o600', () => {
    writeCreds(0o600, Date.now() + 3_600_000);
    const result = readFromFile(Date.now());
    assert.ok(result);
    assert.equal(result.accessToken, 'planted-tok');
  });

  test('refuses to read a world-readable credentials file', () => {
    writeCreds(0o644, Date.now() + 3_600_000);
    const result = readFromFile(Date.now());
    assert.equal(result, null, 'permissive credentials file leaked a token');
  });

  test('refuses to read a group-readable credentials file', () => {
    writeCreds(0o640, Date.now() + 3_600_000);
    const result = readFromFile(Date.now());
    assert.equal(result, null);
  });

  test('refuses to read a symlinked credentials file', () => {
    const real = path.join(tmpDir, 'real-creds.json');
    fs.writeFileSync(real, JSON.stringify({
      claudeAiOauth: { accessToken: 'via-link', subscriptionType: 'x', expiresAt: Date.now() + 60_000 },
    }));
    fs.chmodSync(real, 0o600);
    const credPath = path.join(tmpDir, '.credentials.json');
    try { fs.unlinkSync(credPath); } catch { /* ignore */ }
    fs.symlinkSync(real, credPath);

    const result = readFromFile(Date.now());
    assert.equal(result, null, 'symlinked credentials file must not be followed');
  });
});

describe('getPlanName', () => {
  // "Max" is the 5x tier's name since the rename: a Max-family type with no
  // multiplier must not claim it, or an Ultra account reads as the smaller plan.
  test('does not name the tier of a Max plan whose multiplier is unknown', () => {
    assert.equal(getPlanName('claude_max_20'), MAX_TIER_UNKNOWN);
    assert.equal(getPlanName('MAX'), MAX_TIER_UNKNOWN);
    assert.equal(getPlanName('claude_max'), MAX_TIER_UNKNOWN);
    assert.equal(getPlanName('claude_max', ''), MAX_TIER_UNKNOWN);
    assert.notEqual(getPlanName('claude_max'), null, 'still a subscriber');
  });

  // Renamed in November 2026; the tier ids stayed as they were.
  test('names the Max tiers as they are sold now', () => {
    assert.equal(getPlanName('claude_max', 'default_claude_max_5x'), 'Max');
    assert.equal(getPlanName('claude_max', 'default_claude_max_20x'), 'Ultra');
    assert.equal(getPlanName('max', 'default_claude_ultra'), 'Ultra');
  });

  test('keeps an unlisted multiplier visible rather than dropping it', () => {
    assert.equal(getPlanName('claude_max', 'default_claude_max_10x'), 'Max 10x');
  });

  test('recognises Pro plan', () => {
    assert.equal(getPlanName('claude_pro'), 'Pro');
    assert.equal(getPlanName('PRO'), 'Pro');
  });

  test('recognises Team plan', () => {
    assert.equal(getPlanName('claude_team'), 'Team');
  });

  test('returns null for API users', () => {
    assert.equal(getPlanName('api_user'), null);
    assert.equal(getPlanName('api'), null);
    assert.equal(getPlanName('claude_api'), null);
    assert.equal(getPlanName(''), null);
  });

  test('does not false-positive on subscription types containing "api" as substring', () => {
    // 'rapid' contains the substring 'api' but is not an API user
    assert.notEqual(getPlanName('rapid_plan'), null);
  });

  test('capitalises unknown plan types', () => {
    // Unknown subscription types are returned title-cased rather than rejected,
    // so new plan tiers surface in the UI before the code is updated.
    assert.equal(getPlanName('enterprise'), 'Enterprise');
  });
});

/**
 * A custom CLAUDE_CONFIG_DIR is how a second Claude account is configured, so
 * the keychain lookup for one config directory must never reach another's
 * credential. It used to: a custom directory whose hashed entry was missing
 * fell back to the bare service name — which is the *default* account's — and
 * the caller then fetched that account's usage and, because the shared cache is
 * keyed by config directory, filed it under the second account.
 */
describe('keychain service scoping', () => {
  let saved: string | undefined;

  before(() => { saved = process.env.CLAUDE_CONFIG_DIR; });
  after(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
  });

  test('the default config dir uses the bare service name', () => {
    process.env.CLAUDE_CONFIG_DIR = path.join(os.homedir(), '.claude');
    assert.equal(keychainServiceName(), 'Claude Code-credentials');
  });

  test('an unset config dir resolves to the same default', () => {
    delete process.env.CLAUDE_CONFIG_DIR;
    assert.equal(keychainServiceName(), 'Claude Code-credentials');
  });

  test('a custom config dir uses a hashed name and never the bare one', () => {
    process.env.CLAUDE_CONFIG_DIR = '/tmp/some-other-account/.claude';
    const name = keychainServiceName();
    assert.notEqual(name, 'Claude Code-credentials', 'must not reach the default account');
    assert.match(name, /^Claude Code-credentials-[0-9a-f]{8}$/);
  });

  test('the mapping is one-to-one: different dirs, different names', () => {
    process.env.CLAUDE_CONFIG_DIR = '/tmp/account-a/.claude';
    const a = keychainServiceName();
    process.env.CLAUDE_CONFIG_DIR = '/tmp/account-b/.claude';
    const b = keychainServiceName();
    assert.notEqual(a, b);
  });

  test('the name is stable across equivalent spellings of one path', () => {
    process.env.CLAUDE_CONFIG_DIR = '/tmp/account-a/.claude';
    const plain = keychainServiceName();
    process.env.CLAUDE_CONFIG_DIR = '/tmp/account-a/./sub/../.claude';
    assert.equal(keychainServiceName(), plain, 'normalisation must not split one account in two');
    process.env.CLAUDE_CONFIG_DIR = '/tmp/account-a/.claude/';
    assert.equal(keychainServiceName(), plain, 'a trailing slash is the same directory');
  });
});

describe('canonicalPlanName', () => {
  // Readers of a record spanning the November 2026 rename see both labels.
  test('maps the labels a tier was sold under before the rename to its current one', () => {
    assert.equal(canonicalPlanName('Max 20x'), 'Ultra');
    assert.equal(canonicalPlanName('Max 5x'), 'Max');
    assert.equal(canonicalPlanName('Ultra'), 'Ultra');
    assert.equal(canonicalPlanName('Pro'), 'Pro');
    assert.equal(canonicalPlanName(' Max 20x '), 'Ultra');
  });
});

/**
 * The board reads the credential on a 30-second timer, and each read used to
 * spawn `security` synchronously on its main thread. The reader now holds a
 * lookup until the keychain changes; these pin down what "changes" means.
 */
describe('keychainReader holds a lookup until the keychain changes', () => {
  const secret = (accessToken: string, expiresAt = NOW + 3_600_000) =>
    JSON.stringify({ claudeAiOauth: { accessToken, subscriptionType: 'max', expiresAt } });

  /** A keychain with one item per lookup shape: `withAccount` answers `-a`, `bare` the other. */
  function fakeKeychain(items: { withAccount?: string | null | Error; bare?: string | null | Error }) {
    const state = { signature: 'v1' as string | null, clock: NOW, calls: 0, items };
    const deps: KeychainDeps = {
      find(args) {
        state.calls++;
        const answer = args.includes('-a') ? state.items.withAccount : state.items.bare;
        if (answer instanceof Error) throw answer;
        return answer ?? null;
      },
      signature: () => state.signature,
      clock: () => state.clock,
    };
    return { state, read: keychainReader(deps) };
  }

  test('a second read of an unchanged keychain spawns nothing', () => {
    const { state, read } = fakeKeychain({ withAccount: secret('a') });
    assert.equal(read(NOW)?.accessToken, 'a');
    assert.equal(read(NOW)?.accessToken, 'a');
    assert.equal(state.calls, 1);
  });

  test('a write to the keychain is read on the next call', () => {
    const { state, read } = fakeKeychain({ withAccount: secret('a') });
    read(NOW);
    state.items.withAccount = secret('renewed');
    state.signature = 'v2';
    assert.equal(read(NOW)?.accessToken, 'renewed');
    assert.equal(state.calls, 2);
  });

  test('a missing item is an answer: held, and both attempts made once', () => {
    const { state, read } = fakeKeychain({ withAccount: null, bare: null });
    assert.equal(read(NOW), null);
    assert.equal(read(NOW), null);
    assert.equal(state.calls, 2, 'one per attempt, then nothing');
    state.items.withAccount = secret('signed-in');
    state.signature = 'v2';
    assert.equal(read(NOW)?.accessToken, 'signed-in');
  });

  test('a failed lookup is not held: the next call tries again', () => {
    const { state, read } = fakeKeychain({ withAccount: new Error('timed out'), bare: null });
    assert.equal(read(NOW), null);
    state.items.withAccount = secret('a');
    assert.equal(read(NOW)?.accessToken, 'a', 'same signature, yet asked again');
  });

  test('a held credential expires at its expiresAt, as a fresh read would', () => {
    const { state, read } = fakeKeychain({ withAccount: secret('a', NOW + 1000), bare: null });
    assert.equal(read(NOW)?.accessToken, 'a');
    assert.equal(read(NOW + 1000), null);
    assert.equal(state.calls, 2, 'expiry is judged from the held secret, the bare attempt read once');
  });

  test('the account-less attempt answers when the account-qualified one has nothing', () => {
    const { read } = fakeKeychain({ withAccount: null, bare: secret('bare') });
    assert.equal(read(NOW)?.accessToken, 'bare');
  });

  test('an unchanged signature is trusted only for KEYCHAIN_RECHECK_MS', () => {
    const { state, read } = fakeKeychain({ withAccount: secret('a') });
    read(NOW);
    state.clock = NOW + KEYCHAIN_RECHECK_MS - 1;
    read(NOW);
    assert.equal(state.calls, 1);
    state.items.withAccount = secret('elsewhere');
    state.clock = NOW + KEYCHAIN_RECHECK_MS;
    assert.equal(read(NOW)?.accessToken, 'elsewhere', 'a keychain the signature cannot see is still re-read');
  });

  test('a signature that cannot be read holds nothing', () => {
    const { state, read } = fakeKeychain({ withAccount: secret('a') });
    state.signature = null;
    read(NOW);
    read(NOW);
    assert.equal(state.calls, 2);
  });
});

/*
 * `readCredentials` answers null for a login whose time is over and for no login
 * at all. A reader that draws quota says different things for the two, and only
 * one of them can be mended without a person.
 */
describe('credentialStateOf tells a lapsed login from none', () => {
  const login = (over: Record<string, unknown> = {}) =>
    ({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt: NOW + 1, ...over } }) as CredentialsFile;

  test('valid until the moment it names', () => {
    assert.deepEqual(credentialStateOf(login(), NOW), { state: 'valid', expiresAt: NOW + 1 });
  });

  test('lapsed at that moment, and says when', () => {
    assert.deepEqual(credentialStateOf(login({ expiresAt: NOW }), NOW), { state: 'lapsed', expiresAt: NOW });
  });

  test('a time that is not a number is lapsed, as readCredentials treats it', () => {
    assert.deepEqual(credentialStateOf(login({ expiresAt: 'soon' }), NOW), { state: 'lapsed', expiresAt: null });
  });

  // What Claude Code leaves behind when the server refuses the renewal (2.1.357).
  test('a login with its tokens blanked is signed out', () => {
    assert.equal(credentialStateOf(login({ accessToken: '', refreshToken: '', expiresAt: 0 }), NOW).state, 'signed_out');
  });

  test('nothing to renew it with is signed out', () => {
    assert.equal(credentialStateOf(login({ refreshToken: undefined, expiresAt: 0 }), NOW).state, 'signed_out');
    assert.equal(credentialStateOf({}, NOW).state, 'signed_out');
  });

  test('the answer carries no token', () => {
    assert.deepEqual(Object.keys(credentialStateOf(login(), NOW)).sort(), ['expiresAt', 'state']);
  });
});

describe('keychainReader.state', () => {
  const secret = (expiresAt: number) =>
    JSON.stringify({ claudeAiOauth: { accessToken: 'a', refreshToken: 'r', expiresAt } });
  const reader = (answer: (args: readonly string[]) => string | null) =>
    keychainReader({ find: answer, signature: () => 'v1', clock: () => NOW });

  test('no item in either shape is signed out', () => {
    assert.equal(reader(() => null).state(NOW).state, 'signed_out');
  });

  test('a keychain that did not answer is unknown, never signed out', () => {
    assert.equal(
      reader(() => {
        throw new Error('locked');
      }).state(NOW).state,
      'unknown',
    );
  });

  test('a lapsed item stands although the other lookup failed', () => {
    const read = reader((args) => {
      if (args.includes('-a')) return secret(NOW - 5);
      throw new Error('timeout');
    });
    assert.deepEqual(read.state(NOW), { state: 'lapsed', expiresAt: NOW - 5 });
  });

  test('a valid item under the second shape wins over a lapsed first', () => {
    const read = reader((args) => secret(args.includes('-a') ? NOW - 5 : NOW + 5));
    assert.equal(read.state(NOW).state, 'valid');
  });
});
