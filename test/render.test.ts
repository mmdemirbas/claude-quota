import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { render, modelDisplay, calcPace, formatBalance, TIER_SEGMENT_WIDTH } from '../src/render.js';
import type { RenderInput } from '../src/render.js';
import type { UsageData } from '../src/types.js';
import { visibleLength } from '../src/ansi.js';

/** Visible character count (strip ANSI SGR + OSC 8 frames, then measure length). */
const vlen = (s: string) => visibleLength(s);

/**
 * Strip all supported ANSI escape sequences (SGR colours + OSC 8
 * hyperlinks) for plain-text assertions. OSC 8 frames are removed
 * wholesale, leaving only the clickable text visible to substring
 * checks like line.includes('main').
 */
const strip = (s: string) =>
  s.replace(/\x1b\[[0-9;]*m/g, '')
   .replace(/\x1b\]8;[^\x07\x1b]*(?:\x07|\x1b\\)/g, '');

function capture(input: Omit<RenderInput, 'now'> & { now?: number }): { line1: string; line2: string; line3: string; full: string } {
  const lines = renderLines(input);
  const stripped = lines.map(strip);
  return { line1: stripped[0] ?? '', line2: stripped[1] ?? '', line3: stripped[2] ?? '', full: stripped.join('\n') };
}

/**
 * Capture raw render output (ANSI bytes intact). try/finally so a
 * thrown render can't leave console.log patched and contaminate
 * every test that runs after it.
 */
function renderLines(input: Omit<RenderInput, 'now'> & { now?: number }): string[] {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => lines.push(args.join(' '));
  try {
    render(input);
  } finally {
    console.log = orig;
  }
  return lines;
}

const now = Date.now();
const in3h = new Date(now + 3 * 60 * 60 * 1000);       // 3h remaining of 5h → 2h elapsed (40%)
const in3d = new Date(now + 3 * 24 * 60 * 60 * 1000);   // 3d remaining of 7d → 4d elapsed (~57%)

const baseStdin = {
  model: { display_name: 'Claude Sonnet 4.6' },
  effort_level: 'high',
  context_window: {
    current_usage: { input_tokens: 40_000 },
    context_window_size: 200_000,
  },
  cwd: '/home/user/my-project',
};

const baseUsage: UsageData = {
  planName: 'Max',
  fiveHour: 36,
  fiveHourResetAt: in3h,
  sevenDay: 18,
  sevenDayResetAt: in3d,
  sonnet: 56,
  sonnetResetAt: in3d,
  opus: null,
  opusResetAt: null,
  design: null,
  designResetAt: null,
  routines: null,
  routinesResetAt: null,
  code: null,
  codeResetAt: null,
  extraUsage: null,
};

// ── modelDisplay ──────────────────────────────────────────────────────────

describe('modelDisplay', () => {
  test('shows family + effort when both are present', () => {
    assert.equal(modelDisplay('Claude Sonnet 4.6', 'high'),   'sonnet high');
    assert.equal(modelDisplay('Claude Opus 4.6',   'medium'), 'opus medium');
    assert.equal(modelDisplay('Claude Haiku 4.5',  'low'),    'haiku low');
  });

  test('lowercases effort', () => {
    assert.equal(modelDisplay('Claude Sonnet 4.6', 'High'), 'sonnet high');
  });

  test('shows only family when effort is absent', () => {
    assert.equal(modelDisplay('Claude Sonnet 4.6', null),      'sonnet');
    assert.equal(modelDisplay('Claude Sonnet 4.6', undefined), 'sonnet');
  });

  test('handles input without "Claude " prefix', () => {
    assert.equal(modelDisplay('Sonnet 4.6', 'high'), 'sonnet high');
  });

  test('handles legacy "Major.Minor Family" format', () => {
    assert.equal(modelDisplay('Claude 3.5 Sonnet', 'high'), 'sonnet high');
  });

  // Regression: Claude Code on Windows passed a non-string `effort` and
  // `effort.toLowerCase()` threw, blanking the entire status line.
  test('does not throw on non-string effort', () => {
    assert.doesNotThrow(() => modelDisplay('Claude Sonnet 4.6', { level: 'high' }));
    assert.doesNotThrow(() => modelDisplay('Claude Sonnet 4.6', 7));
    assert.doesNotThrow(() => modelDisplay('Claude Sonnet 4.6', true));
    // Coerces to family-only output — non-string effort is treated as absent.
    assert.equal(modelDisplay('Claude Sonnet 4.6', { level: 'high' }), 'sonnet');
  });

  test('does not throw on non-string displayName', () => {
    assert.doesNotThrow(() => modelDisplay(42, 'high'));
    assert.doesNotThrow(() => modelDisplay({ name: 'Sonnet' }, 'high'));
    assert.doesNotThrow(() => modelDisplay(null, 'high'));
    // Falls back to "claude" family when name is unparseable.
    assert.equal(modelDisplay(null, 'high'), 'claude high');
  });
});

// ── calcPace ─────────────────────────────────────────────���──────────────────

describe('calcPace', () => {
  const SEVEN_DAY_MS = 7 * 24 * 60 * 60 * 1000;

  test('returns null when resetAt is null', () => {
    assert.equal(calcPace(50, null, SEVEN_DAY_MS, now), null);
  });

  test('returns null when window just started (< 2% elapsed)', () => {
    const almostFull = new Date(now + SEVEN_DAY_MS - 1000); // 1s elapsed
    assert.equal(calcPace(1, almostFull, SEVEN_DAY_MS, now), null);
  });

  test('returns null when reset is in the past', () => {
    const past = new Date(now - 1000);
    assert.equal(calcPace(50, past, SEVEN_DAY_MS, now), null);
  });

  test('under-pace gives ↘ glyph', () => {
    // 4d elapsed of 7d (57%), used only 18% → paceRatio = 0.18/0.57 = 0.32 < 0.85
    const result = calcPace(18, in3d, SEVEN_DAY_MS, now);
    assert.ok(result, 'expected a result');
    assert.equal(result.glyph, '↘');
  });

  test('on-pace gives → glyph', () => {
    // 4d elapsed (~57%), used ~57% → paceRatio ≈ 1.0
    const pct = Math.round(0.57 * 100); // 57%
    const result = calcPace(pct, in3d, SEVEN_DAY_MS, now);
    assert.ok(result, 'expected a result');
    assert.equal(result.glyph, '→');
  });

  test('over-pace gives ↗ glyph', () => {
    // 4d elapsed (~57%), used 80% → paceRatio = 0.80/0.57 = 1.40 > 1.15
    const result = calcPace(80, in3d, SEVEN_DAY_MS, now);
    assert.ok(result, 'expected a result');
    assert.equal(result.glyph, '↗');
  });

  test('calculates projected end-of-window utilization', () => {
    // 4d elapsed of 7d (4/7 ≈ 57.14%), used 18% → projected = round(18/0.5714) = 32%
    const result = calcPace(18, in3d, SEVEN_DAY_MS, now);
    assert.equal(result?.projected, 32);
  });
});

// ── two-line layout ──────────────────────────��─────────────────────────────

describe('two-line layout', () => {
  test('line 1 shows "family effort" model format', () => {
    const { line1 } = capture({ stdin: baseStdin, usage: baseUsage, git: null, now });
    assert.ok(line1.includes('sonnet high'), 'model display missing');
    assert.ok(!line1.includes('['), 'no brackets expected');
    assert.ok(!line1.includes('Claude'), '"Claude" prefix should be stripped');
  });

  test('line 1 has context bar and percentage', () => {
    const { line1 } = capture({ stdin: baseStdin, usage: baseUsage, git: null, now });
    assert.ok(line1.includes('20%'), 'context percentage missing');
    assert.ok(line1.includes('█'), 'context bar missing');
  });

  test('line 1 has project name', () => {
    const { line1 } = capture({ stdin: baseStdin, usage: baseUsage, git: null, now });
    assert.ok(line1.includes('my-project'), 'project name missing');
  });

  test('line 1 has git branch', () => {
    const { line1 } = capture({
      stdin: baseStdin, usage: baseUsage,
      git: { branch: 'main', isDirty: false }, now,
    });
    assert.ok(line1.includes('main'), 'branch missing');
    assert.ok(!line1.includes('main*'), 'should not be dirty');
  });

  test('dirty git repo shows asterisk on line 1', () => {
    const { line1 } = capture({
      stdin: baseStdin, usage: baseUsage,
      git: { branch: 'feature', isDirty: true }, now,
    });
    assert.ok(line1.includes('feature*'), 'dirty marker missing');
  });

  test('line 2 has plan name in lowercase', () => {
    const { line2 } = capture({ stdin: baseStdin, usage: baseUsage, git: null, now });
    assert.ok(line2.includes('max'), 'lowercase plan missing from line 2');
    assert.ok(!line2.includes('Max'), 'plan should be lowercase');
  });

  test('plan name is not on line 1', () => {
    const { line1 } = capture({ stdin: baseStdin, usage: baseUsage, git: null, now });
    assert.ok(!line1.includes('max') && !line1.includes('Max'), 'plan should not be on line 1');
  });

  test('no line 2 when usage is null', () => {
    const { line2 } = capture({ stdin: baseStdin, usage: null, git: null, now });
    assert.equal(line2, '');
  });
});

// ── quota bars and pace ────────────────────────────────────────────────────

describe('quota rendering', () => {
  test('line 2 has mini bar for each quota', () => {
    const { line2 } = capture({ stdin: baseStdin, usage: baseUsage, git: null, now });
    assert.ok(line2.includes('░') || line2.includes('█'), 'bar chars missing from quota line');
  });

  test('quota metrics are separated by │', () => {
    const { line2 } = capture({ stdin: baseStdin, usage: baseUsage, git: null, now });
    assert.ok(line2.includes('│'), 'separator missing between metrics');
  });

  test('reset timer uses a filled-circle glyph (○◔◑◕●)', () => {
    const { line2 } = capture({ stdin: baseStdin, usage: baseUsage, git: null, now });
    const hasCircle = /[○◔◑◕●]/.test(line2);
    assert.ok(hasCircle, 'filled-circle reset glyph missing from line2');
    assert.ok(!line2.includes('↺'), '↺ should no longer appear');
    assert.ok(!line2.includes('↻'), 'old ↻ symbol should not appear');
  });

  test('line 2 has 5h and snt labels and values', () => {
    const { line2 } = capture({ stdin: baseStdin, usage: baseUsage, git: null, now });
    assert.ok(line2.includes('5h:'), '5h label missing from line2');
    assert.ok(line2.includes('36%'), '5h value missing from line2');
    assert.ok(line2.includes('snt:'), 'snt label missing from line2');
    assert.ok(line2.includes('56%'), 'snt value missing from line2');
  });

  test('line 3 has 7d label and value', () => {
    const { line3 } = capture({ stdin: baseStdin, usage: baseUsage, git: null, now });
    assert.ok(line3.includes('7d:'), '7d label missing from line3');
    assert.ok(line3.includes('18%'), '7d value missing from line3');
  });

  test('pace glyph and projected value appear after usage %', () => {
    const { line2, line3 } = capture({ stdin: baseStdin, usage: baseUsage, git: null, now });
    // 5h: 36% used, 2h elapsed of 5h (40%) → projected = round(36/0.4) = 90%
    //     paceRatio = 36/(0.40×100) = 0.90 → on-pace band → →
    // projected "90%" is padded to " 90%" so it appears as "→ 90%"
    assert.ok(line2.includes('→ 90%'), '5h pace+projected missing');
    // snt: 56% used, 4d elapsed of 7d (~57%) → projected = round(56/0.5714) = 98%
    //      paceRatio = 56/(0.57×100) = 0.98 → on-pace → →
    assert.ok(line2.includes('→ 98%'), 'snt pace+projected missing');
    // 7d: 18% used, 4d elapsed of 7d (~57%) → projected = 32%
    //     paceRatio = 18/(0.57×100) = 0.32 → under pace → ↘
    // projected "32%" is padded to " 32%" so it appears as "↘ 32%"
    assert.ok(line3.includes('↘ 32%'), '7d pace+projected missing');
  });

  test('over-pace shows ↗ and projected > 100%', () => {
    const overPace: UsageData = { ...baseUsage, sevenDay: 80, sevenDayResetAt: in3d };
    const { line3 } = capture({ stdin: baseStdin, usage: overPace, git: null, now });
    // 80% used, 4d/7d elapsed → projected = round(80/0.571) = 140%
    // "140%" is already 4 chars, no extra padding needed → "↗140%"
    assert.ok(line3.includes('↗140%'), 'over-pace indicator missing');
  });

  test('no pace glyph when window just started', () => {
    const justReset: UsageData = {
      ...baseUsage,
      fiveHour: 1,
      fiveHourResetAt: new Date(now + 5 * 60 * 60 * 1000 - 3000), // 3s elapsed
    };
    const { line2 } = capture({ stdin: baseStdin, usage: justReset, git: null, now });
    const fhSection = line2.split('snt:')[0];
    assert.ok(!fhSection.includes('↘') && !fhSection.includes('↗'), 'no pace expected this early');
  });

  test('no pace glyph when resetAt is null', () => {
    const noReset: UsageData = {
      ...baseUsage,
      fiveHourResetAt: null,
      sevenDayResetAt: null,
      sonnetResetAt: null,
    };
    const { full } = capture({ stdin: baseStdin, usage: noReset, git: null, now });
    // Strip line 1 which has the context bar (no pace glyphs expected there)
    const accountLines = full.split('\n').slice(1).join('\n');
    assert.ok(!accountLines.includes('↘') && !accountLines.includes('↗') && !accountLines.includes('→'), 'no pace without resetAt');
  });
});

// ── extra usage ────────────────────────────────────────────────────────────

describe('extra usage rendering', () => {
  test('shows ●$: label, bar, current, projected, limit', () => {
    const withExtra: UsageData = {
      ...baseUsage,
      extraUsage: { enabled: true, monthlyLimit: 500, usedCredits: 50, creditGrant: null },
    };
    const { line3 } = capture({ stdin: baseStdin, usage: withExtra, git: null, now });
    assert.ok(line3.includes('●$:'), '●$: label missing');
    assert.ok(line3.includes('$50'), 'current spend missing');
    assert.ok(line3.includes('$500'), 'limit missing');
  });

  test('shows pace glyph and projected spend', () => {
    const withExtra: UsageData = {
      ...baseUsage,
      extraUsage: { enabled: true, monthlyLimit: 500, usedCredits: 50, creditGrant: null },
    };
    const { line3 } = capture({ stdin: baseStdin, usage: withExtra, git: null, now });
    const afterDollar = line3.split('$:')[1] ?? '';
    const hasGlyph = afterDollar.includes('↘') || afterDollar.includes('→') || afterDollar.includes('↗');
    assert.ok(hasGlyph, 'pace glyph missing from extra usage');
  });

  test('on without a limit: the spend alone, no bar and no share of a limit', () => {
    const noLimit: UsageData = {
      ...baseUsage,
      extraUsage: { enabled: true, monthlyLimit: null, usedCredits: 50, creditGrant: null },
    };
    const { line3 } = capture({ stdin: baseStdin, usage: noLimit, git: null, now });
    const extra = line3.split('●$:')[1] ?? '';
    assert.ok(extra.includes('$50'), 'current spend missing');
    assert.doesNotMatch(line3, /NaN|Infinity|null/);
    assert.doesNotMatch(extra, /[↘→↗/]/);
  });

  test('$0 spent still shows pace (projected $0)', () => {
    const zeroed: UsageData = {
      ...baseUsage,
      extraUsage: { enabled: true, monthlyLimit: 500, usedCredits: 0, creditGrant: null },
    };
    const { line3 } = capture({ stdin: baseStdin, usage: zeroed, git: null, now });
    assert.ok(line3.includes('●$:'), '●$: label missing');
    assert.ok(line3.includes('$0'), '$0 spend missing');
  });

  // U1: the disabled placeholder used to be 4 visible chars (' ○$:'),
  // then 9 (added " off"). At full tier neighbouring quota segments
  // are 32 visible chars, so the disabled stub left an obvious gap.
  // Now padded to the active tier's width so all segments align.
  test('the disabled extras placeholder does not pad off the end of the line', () => {
    const disabled: UsageData = {
      ...baseUsage,
      // Force line 3 to render: opus is non-null so hasLine3 is true.
      opus: 5, opusResetAt: in3d,
      extraUsage: { enabled: false },
    };
    const { line3 } = capture({ stdin: baseStdin, usage: disabled, git: null, now, columns: 200 });
    assert.ok(line3.includes('○$:'), 'disabled label still rendered');
    assert.ok(line3.includes('off'), 'off marker still rendered');

    /*
     * This segment is last on its line, so padding it to the tier width put
     * twenty-three spaces past the final character. Invisible, but measured:
     * the line claimed seventy-seven columns while drawing fifty-four, and
     * fitLine dropped to a narrower tier — hiding reset times — on every
     * terminal between those two widths.
     */
    const tail = line3.slice(line3.lastIndexOf('off') + 3);
    assert.equal(tail.replace(/\x1b\[[0-9;]*m/g, ''), '',
      `nothing may follow the marker but colour resets, got: ${JSON.stringify(tail)}`);
  });

  test('a narrower terminal keeps the reset slot the padding used to cost it', () => {
    // The width between what the line draws and what it measured. At 60
    // columns the full tier fits the drawn content and did not fit the padded
    // measurement, so this is the tier the padding was silently buying.
    const disabled: UsageData = {
      ...baseUsage,
      opus: 5, opusResetAt: in3d,
      extraUsage: { enabled: false },
    };
    const { line3 } = capture({ stdin: baseStdin, usage: disabled, git: null, now, columns: 60 });
    assert.ok(vlen(line3) <= 60, `line must fit: ${vlen(line3)} > 60`);
    assert.ok(/[◑◔◕●○]/.test(line3), 'the reset slot survives at 60 columns');
  });
});

// ── credit grant balance ──────────────────────────────────────────────────

describe('credit grant balance', () => {
  test('shows balance when creditGrant is present', () => {
    const withGrant: UsageData = {
      ...baseUsage,
      extraUsage: { enabled: true, monthlyLimit: 500, usedCredits: 50, creditGrant: 1000 },
    };
    const { line3 } = capture({ stdin: baseStdin, usage: withGrant, git: null, now });
    assert.ok(line3.includes('$950'), 'balance $950 should appear');
  });

  test('hides balance when creditGrant is null', () => {
    const noGrant: UsageData = {
      ...baseUsage,
      extraUsage: { enabled: true, monthlyLimit: 500, usedCredits: 50, creditGrant: null },
    };
    const { line3 } = capture({ stdin: baseStdin, usage: noGrant, git: null, now });
    assert.ok(!line3.includes('('), 'no balance parens when creditGrant is null');
  });

  test('shows cents for small balances', () => {
    const smallGrant: UsageData = {
      ...baseUsage,
      extraUsage: { enabled: true, monthlyLimit: 500, usedCredits: 495, creditGrant: 500 },
    };
    const { line3 } = capture({ stdin: baseStdin, usage: smallGrant, git: null, now });
    assert.ok(line3.includes('$5.00'), 'should show $5.00 balance with cents');
  });
});

describe('formatBalance', () => {
  test('returns $0 when fully spent', () => {
    assert.equal(formatBalance(100, 100), '$0');
  });

  test('returns $0 when overspent', () => {
    assert.equal(formatBalance(100, 150), '$0');
  });

  test('shows cents for balances under $10', () => {
    assert.equal(formatBalance(10, 1.42), '$8.58');
  });

  test('shows whole dollars for balances $10–$99', () => {
    assert.equal(formatBalance(100, 5.42), '$95');
  });

  test('uses formatMoney for balances >= $100', () => {
    assert.equal(formatBalance(1000, 5), '$995');
  });

  test('shows cents for small balances', () => {
    assert.equal(formatBalance(100, 99.50), '$0.50');
  });
});

// ── error states ───────────────────────────────────────────────────────────

describe('error states', () => {
  test('rate-limited indicator shown when quotas have values', () => {
    const rateLimited: UsageData = { ...baseUsage, apiError: 'rate-limited' };
    const { full } = capture({ stdin: baseStdin, usage: rateLimited, git: null, now });
    assert.ok(full.includes('⟳'), 'rate-limited indicator missing');
  });

  test('rate-limited indicator shown when all quotas are null', () => {
    const rateLimited: UsageData = {
      ...baseUsage,
      fiveHour: null, sevenDay: null, sonnet: null, opus: null,
      apiError: 'rate-limited',
    };
    const { full } = capture({ stdin: baseStdin, usage: rateLimited, git: null, now });
    assert.ok(full.includes('⟳'), 'rate-limited indicator missing with null quotas');
  });

  test('API unavailable shows warning', () => {
    const unavailable: UsageData = {
      ...baseUsage,
      fiveHour: null, sevenDay: null, sonnet: null, opus: null,
      apiUnavailable: true, apiError: 'network',
    };
    const { line2 } = capture({ stdin: baseStdin, usage: unavailable, git: null, now });
    // Bare ⚠ glyph — same presentation as rows=1 and the syncHint path.
    assert.ok(line2.includes('⚠'), 'unavailable indicator missing');
    assert.ok(!line2.includes('usage:'), '"usage:" prefix removed for consistency');
    assert.ok(line2.includes('max'), 'plan name missing from unavailable line');
  });
});

// ── height-adaptive rendering ──────────────────────────────────────────────

describe('height-adaptive rendering', () => {
  test('rows=3 produces three lines', () => {
    const { line1, line2, line3 } = capture({ stdin: baseStdin, usage: baseUsage, git: null, now, rows: 3 });
    assert.ok(line1 !== '', 'line 1 must be present');
    assert.ok(line2 !== '', 'line 2 must be present');
    assert.ok(line3 !== '', 'line 3 must be present');
  });

  test('rows=3 line 2 has 5h and snt only; line 3 has 7d', () => {
    const { line2, line3 } = capture({ stdin: baseStdin, usage: baseUsage, git: null, now, rows: 3 });
    assert.ok(line2.includes('5h:'), '5h should be on line 2');
    assert.ok(line2.includes('snt:'), 'snt should be on line 2');
    assert.ok(!line2.includes('7d:'), '7d should not be on line 2 at rows=3');
    assert.ok(line3.includes('7d:'), '7d should be on line 3 at rows=3');
  });

  test('rows=2 produces exactly two lines', () => {
    const lines = renderLines({ stdin: baseStdin, usage: baseUsage, git: null, now, rows: 2 });
    assert.equal(lines.length, 2, 'rows=2 must produce exactly 2 lines');
  });

  test('rows=2 line 2 contains all quotas (5h, 7d, snt) on one line', () => {
    const lines = renderLines({ stdin: baseStdin, usage: baseUsage, git: null, now, rows: 2 });
    const line2 = lines[1]?.replace(/\x1b\[[0-9;]*m/g, '') ?? '';
    assert.ok(line2.includes('5h:'), '5h missing from rows=2 line 2');
    assert.ok(line2.includes('7d:'), '7d missing from rows=2 line 2');
    assert.ok(line2.includes('snt:'), 'snt missing from rows=2 line 2 (should be merged)');
  });

  test('rows=1 produces exactly one line', () => {
    const lines = renderLines({ stdin: baseStdin, usage: baseUsage, git: null, now, rows: 1 });
    assert.equal(lines.length, 1, 'rows=1 must produce exactly 1 line');
  });

  test('rows=1 line shows model, ctx, and quota percentages', () => {
    const { line1 } = capture({ stdin: baseStdin, usage: baseUsage, git: null, now, rows: 1 });
    assert.ok(line1.includes('sonnet'), 'model name missing from rows=1');
    assert.ok(line1.includes('ctx:'), 'ctx label missing from rows=1');
    assert.ok(line1.includes('5h:'), '5h label missing from rows=1');
    assert.ok(line1.includes('7d:'), '7d label missing from rows=1');
  });

  test('rows=1 line does not include git branch (quota info takes priority)', () => {
    const { line1 } = capture({
      stdin: baseStdin, usage: baseUsage,
      git: { branch: 'feature-xyz', isDirty: false }, now, rows: 1,
    });
    assert.ok(!line1.includes('feature-xyz'), 'git branch should not appear in rows=1');
  });

  test('rows=1 line does not contain ctx bar chars', () => {
    const { line1 } = capture({ stdin: baseStdin, usage: baseUsage, git: null, now, rows: 1 });
    // At rows=1, ctx uses compact form (label + pct, no bar)
    assert.ok(!line1.includes('█'), 'ctx bar should not appear in rows=1');
  });

  test('rows=1 line never exceeds column width', () => {
    const widths = [20, 33, 47, 57, 80, 120];
    for (const columns of widths) {
      const lines = renderLines({ stdin: baseStdin, usage: baseUsage, git: baseGit, now, rows: 1, columns });
      assert.equal(lines.length, 1, `rows=1 must produce 1 line at columns=${columns}`);
      const visible = vlen(lines[0] ?? '');
      assert.ok(visible <= columns, `visible length ${visible} exceeds columns=${columns}`);
    }
  });
});

// ── width-adaptive rendering ───────────────────────────────────────────────
//
// Tier-boundary widths derived from the baseStdin + baseUsage fixture.
// Tests reference WIDTHS rather than pinning column numbers, so a layout
// change that shifts col0 or any segment width updates every test in
// lockstep. The renderer's TIER_SEGMENT_WIDTH and the col0 formula are
// the source of truth here; the test mirrors them.

const SEP = 3; // " │ "
// Imported from render.ts so the test never drifts from the renderer's
// per-tier widths. Aliased to QUOTA_TIER_WIDTH for backward-compat with
// the existing test-block names.
const QUOTA_TIER_WIDTH = TIER_SEGMENT_WIDTH;
const CTX_BARE_WIDTH = 19;         // dim("ctx:") + bar(10) + sp + pct(4)
const LINK_WIDTH = 10;             // " dashboard"
const CTX_BAR_WIDTH = CTX_BARE_WIDTH + LINK_WIDTH; // ctx + link in non-compact tiers
const FETCH_TIME_WIDTH = 6;        // "⟳HH:MM"

// modelText "sonnet high" (11); planText "max" (3); fetchTime 6.
// Link is no longer in col-0 — it travels with the ctx segment.
const COL0 = Math.max('sonnet high'.length, 'max'.length, FETCH_TIME_WIDTH);

// Line 1 (model │ ctx[+link] │ git):
//   full / no-reset: COL0 + SEP + 29 + SEP + 21  (git = "my-project git:(main)")
//   no-pace:         COL0 + SEP + 29 + SEP + 10  (git = "my-project")
//   compact:         COL0 + SEP + 19             (git + link both omitted)
const LINE1 = {
  fullWithBranch: COL0 + SEP + CTX_BAR_WIDTH + SEP + 'my-project git:(main)'.length,
  noPace:         COL0 + SEP + CTX_BAR_WIDTH + SEP + 'my-project'.length,
  compact:        COL0 + SEP + CTX_BARE_WIDTH,
};

// Line 2 (plan │ 5h │ snt), each quota at the named tier.
const LINE2 = {
  full:     COL0 + SEP + QUOTA_TIER_WIDTH.full       + SEP + QUOTA_TIER_WIDTH.full,
  noReset:  COL0 + SEP + QUOTA_TIER_WIDTH['no-reset'] + SEP + QUOTA_TIER_WIDTH['no-reset'],
  noPace:   COL0 + SEP + QUOTA_TIER_WIDTH['no-pace']  + SEP + QUOTA_TIER_WIDTH['no-pace'],
  compact:  COL0 + SEP + QUOTA_TIER_WIDTH.compact     + SEP + QUOTA_TIER_WIDTH.compact,
};

const baseGit = { branch: 'main', isDirty: false };

describe('width-adaptive rendering', () => {
  // ── line 2 tier boundaries ──────────────────────────────────────────────

  test('line 2 shows reset timer at exactly the full-tier width', () => {
    const { line2 } = capture({ stdin: baseStdin, usage: baseUsage, git: null, now, columns: LINE2.full });
    assert.ok(/[○◔◑◕●]/.test(line2), 'reset circle glyph should be present at full width');
  });

  test('line 2 drops reset timer one column below full-tier width', () => {
    const { line2 } = capture({ stdin: baseStdin, usage: baseUsage, git: null, now, columns: LINE2.full - 1 });
    assert.ok(!/[○◔◑◕●]/.test(line2), 'reset circle glyph should be dropped below full-tier width');
    const hasGlyph = line2.includes('↘') || line2.includes('→') || line2.includes('↗');
    assert.ok(hasGlyph, 'pace glyph should still be present in no-reset tier');
  });

  test('line 2 shows pace glyph at exactly the no-reset-tier width', () => {
    const { line2 } = capture({ stdin: baseStdin, usage: baseUsage, git: null, now, columns: LINE2.noReset });
    const hasGlyph = line2.includes('↘') || line2.includes('→') || line2.includes('↗');
    assert.ok(hasGlyph, 'pace glyph should be present at no-reset-tier width');
  });

  test('line 2 drops pace glyph one column below no-reset-tier width', () => {
    const { line2 } = capture({ stdin: baseStdin, usage: baseUsage, git: null, now, columns: LINE2.noReset - 1 });
    assert.ok(!/[○◔◑◕●]/.test(line2), 'reset circle glyph should be absent');
    const hasGlyph = line2.includes('↘') || line2.includes('→') || line2.includes('↗');
    assert.ok(!hasGlyph, 'pace glyph should be dropped below no-reset-tier width');
    assert.ok(line2.includes('█') || line2.includes('░'), 'bar chars should still be present');
  });

  test('line 2 drops bars in compact tier', () => {
    // compact tier renders LINE2.compact visible chars exactly; use that to
    // avoid hard truncation.
    const { line2 } = capture({ stdin: baseStdin, usage: baseUsage, git: null, now, columns: LINE2.compact });
    assert.ok(!line2.includes('█') && !line2.includes('░'), 'bar chars should be absent in compact tier');
    assert.ok(line2.includes('36%'), '5h percentage must still be visible');
    assert.ok(line2.includes('56%'), 'snt percentage must still be visible');
  });

  // ── line 1 git degradation ──────────────────────────────────────────────

  test('line 1 shows branch at exactly the full-tier width', () => {
    const { line1 } = capture({ stdin: baseStdin, usage: baseUsage, git: baseGit, now, columns: LINE1.fullWithBranch });
    assert.ok(line1.includes('main'), 'branch should be present at full-tier width');
  });

  test('line 1 drops branch one column below full-tier width', () => {
    const { line1 } = capture({ stdin: baseStdin, usage: baseUsage, git: baseGit, now, columns: LINE1.fullWithBranch - 1 });
    assert.ok(!line1.includes('main'), 'branch should be dropped below full-tier width');
    assert.ok(line1.includes('my-project'), 'project name should still be present');
  });

  test('line 1 drops project name below no-pace-tier width', () => {
    const { line1 } = capture({ stdin: baseStdin, usage: baseUsage, git: baseGit, now, columns: LINE1.noPace - 1 });
    assert.ok(!line1.includes('my-project'), 'project should be dropped below no-pace-tier width');
    assert.ok(line1.includes('sonnet'), 'model name must remain');
  });

  // ── dashboard link segment ───────────────────────────────────────────────

  test('line 1 shows the dashboard OSC 8 link at a wide terminal', () => {
    // Wide terminal → full tier → link rendered after the model prefix.
    const lines = renderLines({ stdin: baseStdin, usage: baseUsage, git: baseGit, now, columns: 120 });
    const rawLine1 = lines[0] ?? '';
    assert.ok(rawLine1.includes('\x1b]8;;file://'),
      'OSC 8 hyperlink opener should appear on line 1 at 120 cols');
    assert.ok(rawLine1.includes('dashboard.html'),
      'link target should be dashboard.html');
    assert.ok(rawLine1.includes('\x1b]8;;\x1b\\'),
      'OSC 8 link closer must be present');
  });

  test('line 1 keeps the dashboard link visible at widths that fit the no-pace tier', () => {
    // The link rides with the ctx segment in non-compact tiers. The
    // narrowest tier that retains the link is no-pace (ctx+link +
    // project, no branch) — LINE1.noPace columns wide.
    for (const columns of [120, 80, LINE1.fullWithBranch, LINE1.noPace]) {
      const lines = renderLines({ stdin: baseStdin, usage: baseUsage, git: baseGit, now, columns });
      const rawLine1 = lines[0] ?? '';
      assert.ok(rawLine1.includes('\x1b]8;;file://'),
        `link must remain visible at columns=${columns}; got: ${strip(rawLine1)}`);
      assert.ok(strip(rawLine1).includes('dashboard'),
        `link text must remain visible at columns=${columns}; got: ${strip(rawLine1)}`);
    }
  });

  test('line 1 drops the dashboard link at compact tier (narrow terminals)', () => {
    // One column below no-pace falls through to compact, which drops
    // the 10-char " dashboard" suffix so the percentage still fits.
    const lines = renderLines({ stdin: baseStdin, usage: baseUsage, git: baseGit, now, columns: LINE1.noPace - 1 });
    const rawLine1 = lines[0] ?? '';
    assert.ok(!strip(rawLine1).includes('dashboard'),
      `link should be dropped below no-pace tier; got: ${strip(rawLine1)}`);
    assert.ok(strip(rawLine1).includes('20%'), 'ctx percentage must remain');
  });

  test('line 1 visible length still respects column width with link present', () => {
    // Regression: forgetting to strip OSC 8 in visibleLength would blow
    // past the width cap without fitLine noticing.
    const lines = renderLines({ stdin: baseStdin, usage: baseUsage, git: baseGit, now, columns: 120 });
    const v = vlen(lines[0] ?? '');
    assert.ok(v <= 120, `line 1 visible length ${v} must not exceed 120`);
  });

  // ── line length invariant ───────────────────────────────────────────────

  test('no line exceeds the specified column width (invariant across many widths)', () => {
    const widths = [20, 33, 35, 45, 46, 55, 57, 67, 80, 81, 120, 200];
    for (const columns of widths) {
      const lines = renderLines({ stdin: baseStdin, usage: baseUsage, git: baseGit, now, columns });
      for (const line of lines) {
        const visible = vlen(line);
        assert.ok(
          visible <= columns,
          `line visible length ${visible} exceeds columns=${columns}: "${line.replace(/\x1b\[[0-9;]*m/g, '')}"`,
        );
      }
    }
  });
});

// ── line 3 width-adaptive rendering ───────────────────────────────────────
//
// Thresholds for line 3 with 7d + extra usage (opus=null):
//   col0Width = 11, each quota tier width: full=32, no-reset=25, no-pace=19, compact=9
//   SEP = 3
//
//   full:      11+3+32+3+32 = 81  (7d full + extra full; includes /$limit)
//   no-reset:  11+3+25+3+25 = 67  (/$limit dropped; pace glyph kept)
//   no-pace:   11+3+19+3+19 = 55  (pace glyph dropped; bars kept)
//   compact:   11+3+ 9+3+ 9 = 35  (bars dropped; label+value only)

const usageWithExtra: UsageData = {
  ...baseUsage,
  extraUsage: { enabled: true, monthlyLimit: 500, usedCredits: 50, creditGrant: null },
  fetchedAt: now,
};

describe('line 3 width-adaptive rendering', () => {
  test('shows monthly limit in line 3 at exactly the full-tier width', () => {
    const { line3 } = capture({ stdin: baseStdin, usage: usageWithExtra, git: null, now, columns: LINE2.full });
    assert.ok(line3.includes('/$500'), 'monthly limit should be present at full-tier width');
  });

  test('drops monthly limit in line 3 one column below full-tier width', () => {
    const { line3 } = capture({ stdin: baseStdin, usage: usageWithExtra, git: null, now, columns: LINE2.full - 1 });
    assert.ok(!line3.includes('/$500'), 'monthly limit should be dropped below full-tier width');
    const hasGlyph = line3.includes('↘') || line3.includes('→') || line3.includes('↗');
    assert.ok(hasGlyph, 'pace glyph should still be present in no-reset tier');
  });

  test('shows pace glyph in line 3 at exactly the no-reset-tier width', () => {
    const { line3 } = capture({ stdin: baseStdin, usage: usageWithExtra, git: null, now, columns: LINE2.noReset });
    const hasGlyph = line3.includes('↘') || line3.includes('→') || line3.includes('↗');
    assert.ok(hasGlyph, 'pace glyph should be present at no-reset-tier width');
  });

  test('drops pace glyph in line 3 one column below no-reset-tier width', () => {
    const { line3 } = capture({ stdin: baseStdin, usage: usageWithExtra, git: null, now, columns: LINE2.noReset - 1 });
    const hasGlyph = line3.includes('↘') || line3.includes('→') || line3.includes('↗');
    assert.ok(!hasGlyph, 'pace glyph should be dropped below no-reset-tier width');
    assert.ok(line3.includes('█') || line3.includes('░'), 'bar chars should still be present');
  });

  test('no line 3 exceeds column width (invariant with extra usage enabled)', () => {
    const widths = [20, 35, 55, 66, 67, 80, 81, 120];
    for (const columns of widths) {
      const lines = renderLines({ stdin: baseStdin, usage: usageWithExtra, git: null, now, columns });
      for (const line of lines) {
        const visible = vlen(line);
        assert.ok(
          visible <= columns,
          `line visible length ${visible} exceeds columns=${columns}: "${line.replace(/\x1b\[[0-9;]*m/g, '')}"`,
        );
      }
    }
  });

  test('no line exceeds column width when credit grant balance is shown', () => {
    const withGrant: UsageData = {
      ...baseUsage,
      extraUsage: { enabled: true, monthlyLimit: 500, usedCredits: 50, creditGrant: 1000 },
      fetchedAt: now,
    };
    const widths = [20, 35, 55, 66, 67, 80, 81, 95, 120];
    for (const columns of widths) {
      const lines = renderLines({ stdin: baseStdin, usage: withGrant, git: null, now, columns });
      for (const line of lines) {
        const visible = vlen(line);
        assert.ok(
          visible <= columns,
          `line visible length ${visible} exceeds columns=${columns}: "${line.replace(/\x1b\[[0-9;]*m/g, '')}"`,
        );
      }
    }
  });
});

// ── git dirty-marker degradation ──────────────────────────────────────────
//
// With git { branch: 'main', isDirty: true }:
//   renderGit full:    "my-project git:(main*)"  = 22 visible chars
//   renderGit no-pace: "my-project"              = 10 visible chars
// One char wider than the clean-branch boundaries because of the asterisk.

const LINE1_DIRTY_FULL = COL0 + SEP + CTX_BAR_WIDTH + SEP + 'my-project git:(main*)'.length;

describe('git dirty-marker degradation', () => {
  const dirtyGit = { branch: 'main', isDirty: true };

  test('dirty marker and branch present at full-tier width', () => {
    const { line1 } = capture({ stdin: baseStdin, usage: baseUsage, git: dirtyGit, now, columns: LINE1_DIRTY_FULL });
    assert.ok(line1.includes('main*'), 'dirty branch should appear at full-tier width');
  });

  test('dirty marker absent when branch is dropped at no-pace tier', () => {
    // One col below full → no-reset has the same content as full → both
    // overflow → falls through to no-pace, which renders project only.
    const { line1 } = capture({ stdin: baseStdin, usage: baseUsage, git: dirtyGit, now, columns: LINE1_DIRTY_FULL - 1 });
    assert.ok(line1.includes('my-project'), 'project should still appear');
    assert.ok(!line1.includes('main'), 'branch should not appear at no-pace tier');
    assert.ok(!line1.includes('*'), 'dirty marker must not appear without branch');
  });
});

// ── height-adaptive edge cases ─────────────────────────────────────────────

describe('height-adaptive edge cases', () => {
  test('rows=1 omits 5h when fiveHour is null, keeps 7d', () => {
    const noFiveHour: UsageData = { ...baseUsage, fiveHour: null, fiveHourResetAt: null };
    const { line1 } = capture({ stdin: baseStdin, usage: noFiveHour, git: null, now, rows: 1 });
    assert.ok(!line1.includes('5h:'), '5h segment should be absent when null');
    assert.ok(line1.includes('7d:'), '7d segment should still be present');
  });

  test('rows=1 shows only model and ctx when both quotas are null', () => {
    const noQuotas: UsageData = {
      ...baseUsage, fiveHour: null, fiveHourResetAt: null,
      sevenDay: null, sevenDayResetAt: null,
    };
    const { line1 } = capture({ stdin: baseStdin, usage: noQuotas, git: null, now, rows: 1 });
    assert.ok(line1.includes('sonnet'), 'model name must appear');
    assert.ok(line1.includes('ctx:'), 'ctx label must appear');
    assert.ok(!line1.includes('5h:'), '5h should not appear');
    assert.ok(!line1.includes('7d:'), '7d should not appear');
  });

  test('rows=1 with usage=null collapses to compact model + ctx (no bar, no git)', () => {
    // CLAUDE.md spec: rows=1 emits model + compact ctx% + 5h% + 7d%, never
    // a bar or git block. The previous fallback path delegated to the
    // multi-row builder when usage was null, leaking a bar onto line 1.
    const { line1 } = capture({ stdin: baseStdin, usage: null, git: { branch: 'main', isDirty: false }, now, rows: 1 });
    assert.ok(line1.includes('sonnet'), 'model name must appear');
    assert.ok(line1.includes('ctx:'), 'ctx label must appear');
    assert.ok(!line1.includes('█'), 'ctx bar must NOT appear at rows=1 (compact only)');
    assert.ok(!line1.includes('5h:'), '5h should not appear without usage');
    assert.ok(!line1.includes('git:'), 'git block must not appear at rows=1');
  });

  test('rows=1 with apiUnavailable usage also stays compact (no bar)', () => {
    const failed: UsageData = {
      ...baseUsage,
      fiveHour: null, fiveHourResetAt: null,
      sevenDay: null, sevenDayResetAt: null,
      sonnet: null, sonnetResetAt: null,
      apiUnavailable: true,
    };
    const { line1 } = capture({ stdin: baseStdin, usage: failed, git: null, now, rows: 1 });
    assert.ok(!line1.includes('█'), 'ctx bar must not appear when API is unavailable at rows=1');
  });

  // Consistency: at rows=1 the user should see the same API-status indicator
  // they'd get at rows=3, so a rate-limit incident isn't invisible just
  // because the terminal is short.
  test('rows=1 surfaces ⟳ when the API is rate-limited', () => {
    const rateLimited: UsageData = { ...baseUsage, apiError: 'rate-limited' };
    const { line1 } = capture({ stdin: baseStdin, usage: rateLimited, git: null, now, rows: 1 });
    assert.ok(line1.includes('⟳'), 'rate-limit indicator must appear on rows=1');
  });

  test('rows=1 surfaces ⚠ when the API is otherwise unavailable', () => {
    const failed: UsageData = {
      ...baseUsage,
      fiveHour: null, sevenDay: null, sonnet: null,
      apiUnavailable: true,
      apiError: 'http-500',
    };
    const { line1 } = capture({ stdin: baseStdin, usage: failed, git: null, now, rows: 1 });
    assert.ok(line1.includes('⚠'), 'failure indicator must appear on rows=1');
  });

  test('rows=1 with API hint never exceeds column width', () => {
    const rateLimited: UsageData = { ...baseUsage, apiError: 'rate-limited' };
    for (const columns of [25, 35, 47, 80, 120]) {
      const lines = renderLines({ stdin: baseStdin, usage: rateLimited, git: null, now, rows: 1, columns });
      const v = vlen(lines[0] ?? '');
      assert.ok(v <= columns, `rows=1 + ⟳ hint visible ${v} > ${columns}: "${lines[0]?.replace(/\x1b\[[0-9;]*m/g, '')}"`);
    }
  });

  test('rows=2 appends rate-limited indicator to the merged quota line', () => {
    const rateLimited: UsageData = { ...baseUsage, apiError: 'rate-limited' };
    const lines = renderLines({ stdin: baseStdin, usage: rateLimited, git: null, now, rows: 2 });
    assert.equal(lines.length, 2, 'should produce exactly 2 lines');
    const line2 = lines[1]?.replace(/\x1b\[[0-9;]*m/g, '') ?? '';
    assert.ok(line2.includes('⟳'), 'rate-limited indicator must be on line 2 at rows=2');
  });

  test('rows=2 width invariant (merged line never exceeds columns)', () => {
    // rows=2 merged line: plan + 5h + 7d + snt — three quotas + col0.
    // Compute boundaries from the same widths the renderer uses.
    const merged = (qw: number): number => COL0 + SEP + qw + SEP + qw + SEP + qw;
    const widths = [
      20,                              // below compact, hard-truncate path
      merged(QUOTA_TIER_WIDTH.compact),
      55,                              // between compact and no-pace
      merged(QUOTA_TIER_WIDTH['no-pace']),
      80,
      merged(QUOTA_TIER_WIDTH['no-reset']),
      merged(QUOTA_TIER_WIDTH.full),
      120,
    ];
    for (const columns of widths) {
      const lines = renderLines({ stdin: baseStdin, usage: baseUsage, git: null, now, rows: 2, columns });
      for (const line of lines) {
        const visible = vlen(line);
        assert.ok(
          visible <= columns,
          `rows=2 line visible length ${visible} exceeds columns=${columns}: "${line.replace(/\x1b\[[0-9;]*m/g, '')}"`,
        );
      }
    }
  });

  // Regression: pad0 used to do ' '.repeat(col0Width - text.length) without
  // clamping to 0. When the model display ("opus") and plan ("Max") were both
  // shorter than the 6-char fetchTime stamp, line 3 attempted ' '.repeat(-2)
  // and threw RangeError — caught by main()'s try/catch, so the user saw an
  // empty statusline.
  test('does not crash when col0Width is shorter than the fetch-time stamp', () => {
    const shortStdin = {
      model: { display_name: 'Claude Opus 4.6' }, // family "opus" = 4 chars
      // no effort_level — keeps modelText at 4 chars
      context_window: { current_usage: { input_tokens: 40_000 }, context_window_size: 200_000 },
      cwd: '/home/user/p',
    };
    const usage: UsageData = {
      ...baseUsage,
      planName: 'Max', // 3 chars → col0Width = max(4, 3) = 4 < 6 (fetch-time width)
      fetchedAt: now,
    };
    let lines: string[] = [];
    assert.doesNotThrow(
      () => { lines = renderLines({ stdin: shortStdin, usage, git: null, now, rows: 3 }); },
      'render must not throw RangeError when col0Width < fetch-time length',
    );
    // Sanity: 3 lines should still be produced.
    assert.equal(lines.length, 3, 'expected three lines at rows=3');
  });

  test('rate-limited indicator never pushes any line past the terminal width', () => {
    // Before the syncHint fix, fitLine sized the line to `cols` and then
    // syncHint (' ⟳', 2 visible chars) was appended — causing overflow.
    const rateLimited: UsageData = { ...baseUsage, apiError: 'rate-limited' };
    const widths = [35, 55, 67, 81, 95, 120];
    for (const columns of widths) {
      for (const rows of [2, 3] as const) {
        const lines = renderLines({ stdin: baseStdin, usage: rateLimited, git: null, now, columns, rows });
        for (const line of lines) {
          const visible = vlen(line);
          assert.ok(
            visible <= columns,
            `rate-limited line visible length ${visible} exceeds columns=${columns} at rows=${rows}: "${line.replace(/\x1b\[[0-9;]*m/g, '')}"`,
          );
        }
      }
    }
  });
});

// ── Render resilience ─────────────────────────────────────────────────────
//
// One bad value (a non-string from a future stdin schema, a corrupt
// cache field, an Invalid Date that slipped past hydrateDates) must
// not blank the entire status line. Each row is built inside a
// safeEmit guard so a throw drops just that row.

describe('render resilience', () => {
  const prevSilent = process.env.CLAUDE_QUOTA_SILENT;

  // Quiet the warn() that fires when a row throws — the renderer routes
  // it to stderr, which would otherwise pollute test output.
  before(() => { process.env.CLAUDE_QUOTA_SILENT = '1'; });
  after(() => {
    if (prevSilent === undefined) delete process.env.CLAUDE_QUOTA_SILENT;
    else process.env.CLAUDE_QUOTA_SILENT = prevSilent;
  });

  test('non-string effort_level does not blank the status line', () => {
    // Reproduces the Windows crash: `effort.toLowerCase is not a function`.
    // Pre-fix this throw was caught by the outer try/catch in index.ts,
    // producing zero output. Post-fix we still get all rows.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stdin = { ...baseStdin, effort_level: { level: 'high' } as any };
    const lines = renderLines({ stdin, usage: baseUsage, git: null, now, rows: 3 });
    assert.ok(lines.length >= 1, 'expected at least line 1');
    // The model name should still surface (effort just gets dropped).
    assert.ok(strip(lines[0]).includes('sonnet'), 'family name should still render');
  });

  test('non-string display_name does not blank the status line', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const stdin = { ...baseStdin, model: { display_name: { x: 1 } as any } };
    const lines = renderLines({ stdin, usage: baseUsage, git: null, now, rows: 3 });
    assert.ok(lines.length >= 1, 'expected at least line 1');
    // Falls back to the literal "claude" family.
    assert.ok(strip(lines[0]).includes('claude'), 'fallback family name missing');
  });

  test('non-string planName does not blank the status line', () => {
    // A corrupt or forward-incompatible cache could produce this; before
    // the asString fix, .toLowerCase() in render() threw.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const usage = { ...baseUsage, planName: { tier: 'Max' } as any };
    const lines = renderLines({ stdin: baseStdin, usage, git: null, now, rows: 3 });
    assert.ok(lines.length >= 1, 'expected at least line 1');
  });
});

/**
 * The two failure flags mean different things, and the statusline is where
 * confusing them shows up.
 *
 * `apiUnavailable` says "there are no numbers" and makes the renderer draw a
 * warning glyph *instead of* the bars. `apiError` says "the most recent attempt
 * failed". A reading substituted from last-good has real numbers, so only the
 * second is true of it — and setting both replaced a full quota display with a
 * bare ⚠, including for the rate-limited case that had always worked.
 *
 * Every unit test in the core package passed while this was broken, because
 * none of them render. That is the gap this closes.
 */
describe('a failure that still carries numbers', () => {
  function drawn(usage: UsageData): string {
    const lines: string[] = [];
    const original = console.log;
    console.log = (s: string) => { lines.push(s); };
    try {
      render({ stdin: baseStdin, usage, git: null, columns: 120, rows: 3 } as RenderInput);
    } finally {
      console.log = original;
    }
    return lines.join('\n').replace(/\x1b\[[0-9;]*m/g, '').replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, '');
  }

  for (const error of ['rate-limited', 'http-500', 'timeout', 'network'] as const) {
    test(`still draws the bars when the error is ${error}`, () => {
      const out = drawn({ ...baseUsage, apiError: error });
      assert.match(out, /36%/, 'the five-hour number must survive a failed refresh');
      assert.match(out, /18%/, 'and so must the seven-day one');
    });
  }

  test('draws the warning only when there is genuinely nothing to show', () => {
    const out = drawn({
      ...baseUsage,
      fiveHour: null, sevenDay: null, sonnet: null,
      apiUnavailable: true, apiError: 'http-500',
    });
    assert.doesNotMatch(out, /36%/);
    assert.match(out, /⚠/);
  });
});

// ── wide characters in the values that come from outside ──────────────────

describe('a project or model name that is not ASCII', () => {
  /**
   * An independent column count, so the assertion does not lean on the same
   * function it is checking. Only the CJK block is recognised, which is all
   * these cases contain — a test oracle that agreed with `visibleLength` by
   * calling it would pass no matter how wrong both were.
   */
  const WIDE: [number, number][] = [
    [0x3040, 0x30ff],   // Hiragana and Katakana
    [0x4e00, 0x9fff],   // CJK unified ideographs
    [0xac00, 0xd7a3],   // Hangul syllables
    [0xff01, 0xff60],   // Fullwidth forms
    [0x1f300, 0x1f9ff], // Emoji
  ];

  function columnsOf(plain: string): number {
    let n = 0;
    for (const ch of plain) {
      const cp = ch.codePointAt(0) ?? 0;
      n += WIDE.some(([lo, hi]) => cp >= lo && cp <= hi) ? 2 : 1;
    }
    return n;
  }

  test('a CJK project name does not push line 1 past the terminal width', () => {
    /*
     * The reason the width table exists. `日本語プロジェクト` is nine code
     * units and eighteen columns; measured as nine, the line was built as if
     * it had nine columns to spare that it did not have, and the terminal
     * wrapped it onto a second row. On a statusline a wrap is not cosmetic —
     * Claude Code allots the rows, so the overflow lands wherever it lands.
     */
    for (const columns of [40, 60, 80, 120]) {
      const { line1 } = capture({
        stdin: { ...baseStdin, cwd: '/home/user/日本語プロジェクト' },
        usage: baseUsage,
        git: { branch: 'main', isDirty: false },
        now,
        columns,
        rows: 3,
      });
      assert.ok(columnsOf(line1) <= columns,
        `at ${columns} columns the line drew ${columnsOf(line1)}: ${line1}`);
    }
  });

  test('an emoji in the project name is not cut in half', () => {
    const { line1 } = capture({
      stdin: { ...baseStdin, cwd: '/home/user/proj-🚀-name' },
      usage: baseUsage,
      git: { branch: 'main', isDirty: false },
      now,
      columns: 46,
      rows: 3,
    });
    assert.doesNotMatch(line1, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/, 'no lone high surrogate');
    assert.doesNotMatch(line1, /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/, 'no lone low surrogate');
  });
});
