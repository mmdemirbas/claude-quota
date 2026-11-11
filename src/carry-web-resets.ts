#!/usr/bin/env node
/**
 * The carrier: one read of the claude.ai web session's usage answer through
 * levent, piped to `claude-quota import-resets` (protocol §2.2).
 *
 * levent (github.com/mmdemirbas/levent) reaches a site through a logged-in
 * browser. It is one possible carrier, and optional: the shared cache's core
 * does not know its name, and with no levent on the machine this says so in one
 * line and exits 0.
 *
 * **Read-only, and built so it cannot be anything else.** The one request is a
 * GET of `https://claude.ai/api/organizations/<org>/usage?cedar_ember=1`. The
 * command line is built here with a fixed verb and URL shape, and
 * `assertReadOnly` refuses any other before levent is started: no `--method`,
 * no `--body`, no header, no other verb, no other path. A limit reset spent by
 * mistake cannot be given back; nothing here can spend one.
 *
 * It goes through levent's `jobs` instance, the browser kept apart for
 * unattended jobs, so no tab opens in the everyday browser once an hour.
 * Measured 2026-11-11 in the everyday one: a fetch with no claude.ai tab open
 * took 1.9 s and 8.4 s against 0.37 s into an open tab, which matches levent
 * opening its pinned worker tab at claude.ai/ (closed after 90 s idle).
 *
 * The org id comes from what Claude Code keeps about its OAuth account
 * (`.claude.json`) and is never printed: every line this writes is redacted.
 */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const URL_SHAPE =
  /^https:\/\/claude\.ai\/api\/organizations\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/usage\?cedar_ember=1$/;

/** levent's jobs instance: the values `levent/ctl`'s `levent_jobs` sets. */
export const JOBS_INSTANCE = { LEVENT_PORT: '8767', stateDir: '.config/levent-jobs' } as const;

/** The one URL this reads. */
export function webUsageUrl(org: string): string {
  if (!UUID.test(org)) throw new Error('the organization id is not a UUID');
  return `https://claude.ai/api/organizations/${org}/usage?cedar_ember=1`;
}

/** levent's argv for the one read: `fetch <url> --json --out <file>`, and nothing else. */
export function leventCommand(org: string, outFile: string): string[] {
  const args = ['fetch', webUsageUrl(org), '--json', '--out', outFile];
  assertReadOnly(args);
  return args;
}

/**
 * Refuse any levent command line but the one read.
 *
 * Exactly five words, in order: `fetch`, the usage URL for one org with the one
 * query, `--json` (an Accept header), `--out` and an absolute path. Anything
 * added - a method, a body, a header, another verb, another path - throws
 * before a process is started.
 */
export function assertReadOnly(args: readonly string[]): void {
  const [verb, url, json, out, file, ...rest] = args;
  const ok =
    args.length === 5 &&
    rest.length === 0 &&
    verb === 'fetch' &&
    typeof url === 'string' &&
    URL_SHAPE.test(url) &&
    json === '--json' &&
    out === '--out' &&
    typeof file === 'string' &&
    path.isAbsolute(file) &&
    !file.startsWith('-');
  if (!ok) throw new Error('refused: not the one read-only fetch of the web usage answer');
}

/**
 * The organization of Claude Code's OAuth account, from `.claude.json`: under
 * `CLAUDE_CONFIG_DIR` when that is set, as Claude Code itself resolves it, and
 * in the home directory otherwise. null when there is none, or it is not a UUID.
 */
export function organizationId(env: NodeJS.ProcessEnv, home: string): string | null {
  const file = env.CLAUDE_CONFIG_DIR
    ? path.join(env.CLAUDE_CONFIG_DIR, '.claude.json')
    : path.join(home, '.claude.json');
  try {
    const config = JSON.parse(fs.readFileSync(file, 'utf8')) as {
      oauthAccount?: { organizationUuid?: unknown };
    };
    const org = config.oauthAccount?.organizationUuid;
    return typeof org === 'string' && UUID.test(org) ? org : null;
  } catch {
    return null;
  }
}

/** levent's `ctl`: `LEVENT_CTL`, then `levent` on PATH, then a checkout beside this repo. */
export function findLevent(env: NodeJS.ProcessEnv, repoRoot: string): string | null {
  const executable = (file: string): boolean => {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  };
  if (env.LEVENT_CTL) return executable(env.LEVENT_CTL) ? env.LEVENT_CTL : null;
  for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const candidate = path.join(dir, 'levent');
    if (executable(candidate)) return candidate;
  }
  const sibling = path.resolve(repoRoot, '..', 'levent', 'ctl');
  return executable(sibling) ? sibling : null;
}

export interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface CarryDeps {
  env: NodeJS.ProcessEnv;
  home: string;
  repoRoot: string;
  /** Start a program with an argv (never a shell), optionally feeding stdin. */
  run: (file: string, args: string[], opts: { env: NodeJS.ProcessEnv; input?: string; timeoutMs: number }) => Promise<Run>;
  /** The `claude-quota` entry point `import-resets` is run from. */
  importer: string;
  now: () => number;
  say: (line: string) => void;
}

/** levent's exit codes (`./ctl help`), the ones this reacts to. */
const LOGIN = 3;
const REFUSED = 4;
const NOT_SENT = 5;

const LEVENT_TIMEOUT_MS = 120_000;
const IMPORT_TIMEOUT_MS = 60_000;

/** One run. Returns the exit code; every line goes through `say`, redacted. */
export async function carry(deps: CarryDeps): Promise<number> {
  const levent = findLevent(deps.env, deps.repoRoot);
  if (levent === null) {
    deps.say('carry-web-resets: no levent on this machine; the reset status is not read from claude.ai here');
    return 0;
  }
  const org = organizationId(deps.env, deps.home);
  if (org === null) {
    deps.say('carry-web-resets: no Claude Code OAuth account in .claude.json; nothing to read');
    return 0;
  }
  const redact = (text: string): string => text.split(org).join('<org>').replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<id>');
  const say = (line: string): void => deps.say(redact(line));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-quota-web-'));
  try {
    const out = path.join(dir, 'usage.json');
    const args = leventCommand(org, out);
    const env = {
      ...deps.env,
      LEVENT_PORT: JOBS_INSTANCE.LEVENT_PORT,
      LEVENT_STATE_DIR: path.join(deps.home, JOBS_INSTANCE.stateDir),
    };
    const fetched = await deps.run(levent, args, { env, timeoutMs: LEVENT_TIMEOUT_MS });
    const at = deps.now();
    const lastLine = (fetched.stderr.trim().split('\n').pop() ?? '').trim();

    if (fetched.code === LOGIN) {
      say("carry-web-resets: claude.ai needs a login in levent's jobs browser - a person's step; not retried");
      return 1;
    }
    if (fetched.code === REFUSED) {
      say(
        "carry-web-resets: levent's jobs browser refused claude.ai (add it in that browser's levent settings and log in there) - a person's step; not retried",
      );
      return 1;
    }
    if (fetched.code === NOT_SENT) {
      say("carry-web-resets: levent's jobs daemon or its browser is not up; nothing was read this time");
      return 0;
    }
    if (fetched.code !== 0) {
      say(`carry-web-resets: levent exited ${String(fetched.code)}: ${lastLine}`);
      return 1;
    }
    const status = /^status:\s+(\d+)/m.exec(fetched.stdout)?.[1];
    if (status !== '200') {
      say(`carry-web-resets: claude.ai answered HTTP ${status ?? '?'}; nothing merged`);
      return 1;
    }
    let body: string;
    try {
      body = fs.readFileSync(out, 'utf8');
    } catch {
      say('carry-web-resets: levent reported success but wrote no body; nothing merged');
      return 1;
    }
    const imported = await deps.run(
      process.execPath,
      [deps.importer, 'import-resets', '--fetched-at', String(at)],
      { env: deps.env, input: body, timeoutMs: IMPORT_TIMEOUT_MS },
    );
    for (const line of `${imported.stdout}${imported.stderr}`.trim().split('\n')) {
      if (line.trim() !== '') say(line.trim());
    }
    return imported.code === 0 ? 0 : 1;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** child_process.spawn with an argv, collected output, and a deadline. */
function runProcess(
  file: string,
  args: string[],
  opts: { env: NodeJS.ProcessEnv; input?: string; timeoutMs: number },
): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn(file, args, { env: opts.env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGTERM'), opts.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString('utf8')));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString('utf8')));
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ code: null, stdout, stderr: `${stderr}${error.message}\n` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(opts.input ?? '');
  });
}

const here = path.dirname(fileURLToPath(import.meta.url));
const invoked = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invoked) {
  void carry({
    env: process.env,
    home: os.homedir(),
    repoRoot: path.resolve(here, '..'),
    run: runProcess,
    importer: path.join(here, 'index.js'),
    now: Date.now,
    say: (line) => process.stdout.write(`${line}\n`),
  }).then((code) => {
    process.exitCode = code;
  });
}
