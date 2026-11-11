import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  assertReadOnly,
  carry,
  findLevent,
  leventCommand,
  organizationId,
  webUsageUrl,
  type CarryDeps,
  type Run,
} from '../src/carry-web-resets.js';

/**
 * The carrier reads one URL with one method, and the owner's rule is that a
 * limit reset must never be spent by mistake. So the command line is checked
 * here word by word: nothing that could make levent send anything but a GET of
 * the usage answer gets past `assertReadOnly`, and `carry` only ever hands
 * levent a command that passed it.
 */

const ORG = '0b5b8f0e-1c2d-4e3f-8a9b-0c1d2e3f4a5b';
const OUT = '/tmp/x/usage.json';
const URL_OK = `https://claude.ai/api/organizations/${ORG}/usage?cedar_ember=1`;

function repoFile(...parts: string[]): string {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 5; i++) {
    const candidate = path.join(dir, ...parts);
    if (fs.existsSync(candidate)) return candidate;
    dir = path.dirname(dir);
  }
  throw new Error(`${parts.join('/')} not found above this test`);
}

const WEB_ANSWER = (): string =>
  fs.readFileSync(repoFile('packages', 'core', 'test', 'fixtures', 'web-usage-cedar-ember-2026-11-11.json'), 'utf8');

describe('the levent command line', () => {
  test('is the one GET: fetch, the usage URL, --json, --out and a file', () => {
    const args = leventCommand(ORG, OUT);
    assert.deepEqual(args, ['fetch', URL_OK, '--json', '--out', OUT]);
    // The owner's rule, held literally: no method and no body, in any spelling.
    for (const word of args) {
      assert.doesNotMatch(word, /^--?(method|body|header|data|X)\b/i);
    }
    assert.ok(!args.includes('--method') && !args.includes('--body'));
  });

  test('refuses anything added, swapped or pointed elsewhere', () => {
    const refused: string[][] = [
      ['fetch', URL_OK, '--json', '--out', OUT, '--method', 'GET'],
      ['fetch', URL_OK, '--json', '--out', OUT, '--body', '{}'],
      ['fetch', URL_OK, '--method', 'POST', '--out', OUT],
      ['fetch', URL_OK, '--header', 'X:1', '--out', OUT],
      ['eval', URL_OK, '--json', '--out', OUT],
      ['press', URL_OK, '--json', '--out', OUT],
      ['fetch', `https://claude.ai/api/organizations/${ORG}/reset_rate_limits`, '--json', '--out', OUT],
      ['fetch', `https://claude.ai/api/organizations/${ORG}/usage`, '--json', '--out', OUT],
      ['fetch', `https://claude.ai/api/organizations/${ORG}/usage?cedar_ember=1&redeem=1`, '--json', '--out', OUT],
      ['fetch', `http://claude.ai/api/organizations/${ORG}/usage?cedar_ember=1`, '--json', '--out', OUT],
      ['fetch', `https://claude.ai.evil/api/organizations/${ORG}/usage?cedar_ember=1`, '--json', '--out', OUT],
      ['fetch', URL_OK.replace(ORG, '../../x'), '--json', '--out', OUT],
      ['fetch', URL_OK, '--json', '--out', 'relative.json'],
      ['fetch', URL_OK, '--json', '--out', '--method'],
      ['fetch', URL_OK, '--json'],
    ];
    for (const args of refused) {
      assert.throws(() => assertReadOnly(args), /refused/, args.join(' '));
    }
  });

  test('will not build a URL around anything but a UUID', () => {
    assert.equal(webUsageUrl(ORG), URL_OK);
    for (const bad of ['', '../x', `${ORG}/reset_rate_limits`, ORG.toUpperCase(), `${ORG}?a=1`]) {
      assert.throws(() => webUsageUrl(bad));
    }
  });
});

describe('the carrier', () => {
  let tmp: string;
  let fakeLevent: string;

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-quota-carry-'));
    fakeLevent = path.join(tmp, 'levent-ctl');
    // Never run: the tests inject `run`. It only has to exist and be executable.
    fs.writeFileSync(fakeLevent, '#!/bin/sh\nexit 99\n', { mode: 0o700 });
    fs.writeFileSync(path.join(tmp, '.claude.json'), JSON.stringify({ oauthAccount: { organizationUuid: ORG } }));
  });

  after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  function deps(run: CarryDeps['run'], lines: string[], env: NodeJS.ProcessEnv = {}): CarryDeps {
    return {
      env: { LEVENT_CTL: fakeLevent, ...env },
      home: tmp,
      repoRoot: tmp,
      run,
      importer: '/nowhere/index.js',
      now: () => 1_794_405_600_000,
      say: (line) => lines.push(line),
    };
  }

  test('reads the org from .claude.json, under CLAUDE_CONFIG_DIR when set', () => {
    assert.equal(organizationId({}, tmp), ORG);
    const other = fs.mkdtempSync(path.join(tmp, 'cfg-'));
    assert.equal(organizationId({ CLAUDE_CONFIG_DIR: other }, tmp), null);
    fs.writeFileSync(path.join(other, '.claude.json'), JSON.stringify({ oauthAccount: { organizationUuid: 'not-a-uuid' } }));
    assert.equal(organizationId({ CLAUDE_CONFIG_DIR: other }, tmp), null);
  });

  test('with no levent it says so in one line and exits 0', async () => {
    const lines: string[] = [];
    const code = await carry({ ...deps(async () => assert.fail('nothing runs'), lines), env: { PATH: '' }, repoRoot: path.join(tmp, 'nowhere', 'repo') });
    assert.equal(code, 0);
    assert.equal(lines.length, 1);
    assert.match(lines[0], /no levent on this machine/);
    assert.equal(findLevent({ PATH: '' }, path.join(tmp, 'nowhere', 'repo')), null);
  });

  test('fetches through the jobs instance with the read-only command, and pipes the body to import-resets', async () => {
    const lines: string[] = [];
    const calls: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv; input?: string }> = [];
    const run: CarryDeps['run'] = async (file, args, opts) => {
      calls.push({ file, args, env: opts.env, input: opts.input });
      if (file === fakeLevent) {
        fs.writeFileSync(args[4], WEB_ANSWER());
        return { code: 0, stdout: `verdict: OK\nstatus:       200\nfinal url: ${URL_OK}\n`, stderr: '' } satisfies Run;
      }
      return { code: 0, stdout: 'import-resets: merged the web reset status: 4 grant(s), 3 reset(s) left\n', stderr: '' };
    };
    const code = await carry(deps(run, lines));
    assert.equal(code, 0);
    assert.equal(calls.length, 2);

    const [fetch, imported] = calls;
    assert.doesNotThrow(() => assertReadOnly(fetch.args));
    assert.ok(!fetch.args.includes('--method') && !fetch.args.includes('--body'));
    assert.equal(fetch.env.LEVENT_PORT, '8767');
    assert.equal(fetch.env.LEVENT_STATE_DIR, path.join(tmp, '.config', 'levent-jobs'));

    assert.equal(imported.file, process.execPath);
    assert.deepEqual(imported.args, ['/nowhere/index.js', 'import-resets', '--fetched-at', '1794405600000']);
    assert.equal(imported.input, WEB_ANSWER());
    // The body's temporary home is gone once the run ends.
    assert.equal(fs.existsSync(path.dirname(fetch.args[4])), false);
    assert.deepEqual(lines, ['import-resets: merged the web reset status: 4 grant(s), 3 reset(s) left']);
  });

  test('a login or a missing grant is a person\'s step: reported once, nothing imported', async () => {
    for (const code of [3, 4]) {
      const lines: string[] = [];
      let imports = 0;
      const result = await carry(deps(async (file) => {
        if (file !== fakeLevent) imports += 1;
        return { code, stdout: `final url: ${URL_OK}\n`, stderr: `fetch failed for ${URL_OK}\nlevent: exit ${code}\n` };
      }, lines));
      assert.equal(result, 1);
      assert.equal(imports, 0);
      assert.equal(lines.length, 1);
      assert.match(lines[0], /a person's step; not retried/);
      assert.ok(!lines[0].includes(ORG));
    }
  });

  test('levent down is quiet; any other failure says why without the org id', async () => {
    const quiet: string[] = [];
    assert.equal(await carry(deps(async () => ({ code: 5, stdout: '', stderr: 'x\n' }), quiet)), 0);
    assert.match(quiet[0], /not up; nothing was read/);

    const failed: string[] = [];
    assert.equal(
      await carry(deps(async () => ({ code: 1, stdout: '', stderr: `could not reach ${URL_OK}\n` }), failed)),
      1,
    );
    assert.match(failed[0], /levent exited 1/);
    assert.ok(!failed[0].includes(ORG));
    assert.match(failed[0], /organizations\/<org>\/usage/);

    const http: string[] = [];
    assert.equal(await carry(deps(async () => ({ code: 0, stdout: 'status:       403\n', stderr: '' }), http)), 1);
    assert.match(http[0], /HTTP 403; nothing merged/);
  });
});

describe('import-resets, the command the carrier pipes to', () => {
  test('merges the block from stdin into the shared cache and says so in one line', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-quota-import-'));
    try {
      const cfg = path.join(home, '.claude');
      fs.mkdirSync(cfg, { recursive: true });
      const entry = repoFile('dist-test', 'src', 'index.js');
      const run = (input: string, extra: string[] = []) =>
        spawnSync(process.execPath, [entry, 'import-resets', ...extra], {
          input,
          encoding: 'utf8',
          env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: cfg, CLAUDE_QUOTA_SILENT: '1' },
        });

      const first = run(WEB_ANSWER(), ['--fetched-at', String(Date.now() - 1000)]);
      assert.equal(first.status, 0, first.stderr);
      assert.match(first.stdout, /4 grant\(s\), 3 reset\(s\) left/);
      const stored = JSON.parse(fs.readFileSync(path.join(cfg, 'usage', 'usage.json'), 'utf8')) as {
        webResets?: { resets: { grants: unknown[] } };
      };
      assert.equal(stored.webResets?.resets.grants.length, 4);

      const nulled = run(JSON.stringify({ cedar_ember: null }));
      assert.equal(nulled.status, 1);
      assert.match(nulled.stderr, /cedar_ember=1/);

      const junk = run('not json');
      assert.equal(junk.status, 1);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
