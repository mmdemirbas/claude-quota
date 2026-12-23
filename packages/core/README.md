# @mmdemirbas/claude-usage

A shared cache for Claude subscription usage readings.

Several programs on one machine may want the same quota numbers: a statusline,
a dashboard, a script. If each one asks the API, you pay for the same request
many times and hit the rate limit sooner. With this package they share one
cached reading. Only one of them fetches when the reading gets old. The others
read what it wrote.

[claude-quota](https://github.com/mmdemirbas/claude-quota), a statusline, is
built on it.

## Install

```bash
npm install @mmdemirbas/claude-usage
```

Node.js 18 or newer. No runtime dependencies. ES modules only.

## Use

```ts
import { getUsage, readReadings } from '@mmdemirbas/claude-usage';

const { data, isStale, source } = await getUsage();
// source: 'cache' | 'fetch' | 'peer' | 'backoff' | 'none'

if (data) {
  console.log(data.planName, data.fiveHour, data.sevenDay);
}

const lastWeek = readReadings(Date.now() - 7 * 24 * 60 * 60_000);
```

| Function | What it does |
|---|---|
| `getUsage()` | Returns the cached reading. Fetches only if it is old and no other program is fetching. |
| `readCachedUsage()` | Returns the cached reading. Never uses the network. |
| `readReadings(sinceMs)` | Returns the reading history, oldest first. |
| `readCredentials()` | Returns the OAuth credential of the current config directory. Returns `null` if it has expired. |
| `readCredentialState()` | Says where that login stands: `valid`, `lapsed` (Claude Code renews it when it next runs), `signed_out` or `unknown`, and when it ends. Returns no token. |

## What it reads and writes

- It reads the OAuth token that Claude Code saved: from the Keychain on macOS,
  or from `.credentials.json` elsewhere. It does not refresh or change it.
- It sends that token only to `api.anthropic.com`.
- It writes the readings under `~/.claude/usage/`, with mode `0600`.
- `CLAUDE_CONFIG_DIR` moves both. Two config directories are two accounts.

The usage endpoint is not a documented public API. It can change without notice.

## Other languages

The files on disk follow a written
[protocol](https://github.com/mmdemirbas/claude-quota/blob/main/docs/usage-cache-protocol.md).
A program in any language can follow it and share the same cache.

## License

MIT
