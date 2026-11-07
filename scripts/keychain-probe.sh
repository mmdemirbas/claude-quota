#!/bin/bash
#
# The two facts the keychain reader in packages/core/src/credentials.ts rests on.
#
# 1. Timing: how long one synchronous `security` lookup blocks its caller, for a
#    hit on the real credential and for a miss. Durations only; the secret is
#    read into the process and never printed.
# 2. Invalidation: every write to a keychain item replaces the keychain file
#    (a new inode) and bumps its directory's mtime, and a read changes neither.
#    Shown on a throwaway keychain under tmp/, never the login keychain. If
#    create-keychain touches the user search list, it is put back.
#
# If a macOS release breaks fact 2, the reader would hold a stale lookup for up
# to KEYCHAIN_RECHECK_MS. Re-run after an OS upgrade:
#
#   scripts/keychain-probe.sh [lookups per case, default 20]
set -u
n=${1:-20}

echo "1. timing (ms)"
node --input-type=module - "$n" <<'EOF'
import { execFileSync } from 'node:child_process';
import os from 'node:os';
const n = Number(process.argv[2]);
const acct = os.userInfo().username;
const cases = [
  ['hit, with account', ['-s', 'Claude Code-credentials', '-a', acct]],
  ['miss, with account', ['-s', 'Claude Code-credentials-00000000', '-a', acct]],
  ['miss, service only', ['-s', 'Claude Code-credentials-00000000']],
];
for (const [label, args] of cases) {
  const ms = [];
  let status = 0;
  for (let i = 0; i < n; i++) {
    const t = process.hrtime.bigint();
    try {
      execFileSync('/usr/bin/security', ['find-generic-password', ...args, '-w'], { stdio: 'pipe', timeout: 3000 });
    } catch (e) { status = e.status; }
    ms.push(Number(process.hrtime.bigint() - t) / 1e6);
  }
  ms.sort((a, b) => a - b);
  const q = (p) => ms[Math.min(n - 1, Math.floor(p * n))].toFixed(1);
  console.log(`   ${label.padEnd(20)} n=${n} min=${q(0)} p50=${q(0.5)} p90=${q(0.9)} max=${q(1)} exit=${status}`);
}
EOF

echo "2. keychain stat across writes"
dir="$(cd "$(dirname "$0")/.." && pwd)/tmp/keychain-probe"
mkdir -p "$dir"
kc="$dir/probe.keychain-db"
rm -f "$kc"
before=$(security list-keychains -d user | tr -d ' "' | tr '\n' ' ')
sig() { printf '   %-22s file=%s dir=%s\n' "$1" "$(stat -f '%i/%z/%Fm' "$kc" 2>/dev/null || echo absent)" "$(stat -f '%i/%Fm' "$dir")"; }
security create-keychain -p probe "$kc"
after=$(security list-keychains -d user | tr -d ' "' | tr '\n' ' ')
if [ "$before" != "$after" ]; then
  echo "   create-keychain changed the search list; restoring it"
  # shellcheck disable=SC2086 # one argument per keychain path
  security list-keychains -d user -s $before
fi
sig created
sleep 0.2; security add-generic-password -s probe-svc -a probe -w v1 "$kc"; sig add
sleep 0.2; security find-generic-password -s probe-svc -a probe -w "$kc" >/dev/null; sig "read (no write)"
sleep 0.2; security add-generic-password -U -s probe-svc -a probe -w v2 "$kc"; sig "update, same length"
sleep 0.2; security add-generic-password -U -s probe-svc -a probe -w v3-longer "$kc"; sig "update, longer"
sleep 0.2; security delete-generic-password -s probe-svc -a probe "$kc" >/dev/null 2>&1; sig delete
security delete-keychain "$kc"
final=$(security list-keychains -d user | tr -d ' "' | tr '\n' ' ')
[ "$before" = "$final" ] && echo "   search list as it was: $final" || echo "   SEARCH LIST DIFFERS: was $before, now $final"
