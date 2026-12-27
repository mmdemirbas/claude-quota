import type {
  CloudCreditData,
  ExtraUsageData,
  ResetGrant,
  ResetsData,
  ScopedLimit,
  UsageApiResponse,
  UsageData,
} from './types.js';
import {
  CACHE_RATE_LIMITED_BASE_MS,
  CACHE_RATE_LIMITED_JITTER,
  CACHE_RATE_LIMITED_MAX_MS,
} from './constants.js';

/**
 * Coerce a JSON-deserialized date value (string from the on-disk cache,
 * or already-a-Date if hydrateDates is called twice) back to a Date.
 * Returns null on a malformed or non-parseable value so the renderer
 * never sees an Invalid Date — that previously leaked NaN/undefined into
 * the bar/glyph rendering.
 */
export function rehydrateDate(v: unknown): Date | null {
  if (v == null) return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v;
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const d = new Date(v);
  return isNaN(d.getTime()) ? null : d;
}

export function hydrateDates(data: UsageData): UsageData {
  return {
    ...data,
    fiveHourResetAt: rehydrateDate(data.fiveHourResetAt),
    sevenDayResetAt: rehydrateDate(data.sevenDayResetAt),
    sonnetResetAt: rehydrateDate(data.sonnetResetAt),
    opusResetAt: rehydrateDate(data.opusResetAt),
    designResetAt: rehydrateDate(data.designResetAt),
    routinesResetAt: rehydrateDate(data.routinesResetAt),
    codeResetAt: rehydrateDate(data.codeResetAt),
  };
}

/**
 * 429 backoff with multiplicative jitter.
 *
 * Without jitter, every instance with the same `rateLimitedCount`
 * computes the same retry boundary — they wake up together, fetch
 * together, and re-trigger the same 429 in lockstep. Multiplying the
 * deterministic backoff by a uniform value in [1 - J, 1 + J] keeps
 * concurrent retriers desynchronised.
 */
export function jitteredBackoff(rateLimitedCount: number, rng: () => number = Math.random): number {
  const exp = Math.pow(2, Math.max(0, rateLimitedCount - 1));
  const base = Math.min(CACHE_RATE_LIMITED_BASE_MS * exp, CACHE_RATE_LIMITED_MAX_MS);
  const factor = 1 + (rng() * 2 - 1) * CACHE_RATE_LIMITED_JITTER;
  return Math.round(base * factor);
}

/**
 * Clamp API utilization to integer 0-100.
 * The API returns values in the 0-100 range (not 0-1).
 */
export function clamp(v: number | undefined | null): number | null {
  if (v == null || !Number.isFinite(v)) return null;
  return Math.round(Math.max(0, Math.min(100, v)));
}

/**
 * Parse a `Retry-After` header value (RFC 7231 §7.1.3).
 *
 * Two accepted formats:
 *   - delta-seconds   →   "120"
 *   - HTTP-date       →   "Wed, 21 Oct 2026 07:28:00 GMT"
 *
 * Returns the delay in seconds (rounded to integer, never negative)
 * or undefined for missing/malformed values.
 */
export function parseRetryAfter(raw: string | undefined, now: number): number | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  // Integer-seconds form. Reject non-numeric strings explicitly so
  // "Wed, 21 Oct 2026..." doesn't parse as 0 via parseInt's prefix
  // tolerance — it would, since "21" is a valid prefix of "21 Oct".
  if (/^\d+$/.test(trimmed)) {
    const sec = parseInt(trimmed, 10);
    return Number.isFinite(sec) ? sec : undefined;
  }

  // HTTP-date form. Date.parse handles RFC 1123 / RFC 850 / asctime
  // shapes. Convert to seconds-from-now, clamped to ≥ 0 (a date in
  // the past means "you can retry now").
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.max(0, Math.round((parsed - now) / 1000));
}

export function parseDate(s: string | undefined): Date | null {
  if (!s) return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

/** Coerce an API monetary field to a non-negative finite dollar amount, or null when unparseable. */
function parseMinorUnits(v: unknown): number | null {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return null;
  return v / 100;
}

export function parseExtraUsage(raw: UsageApiResponse['extra_usage']): ExtraUsageData | null {
  if (raw == null) return null; // API didn't return extra_usage at all
  if (!raw.is_enabled) return { enabled: false };

  // API returns values in cents; convert to dollars. A non-numeric field
  // (e.g. schema drift or MITM-injected garbage) must not produce NaN
  // percentages in the renderer, so a limit that is missing, zero or
  // unreadable is null. The answer stays "on": a program that guards against
  // spending real money must not read this as "no answer".
  const monthlyLimit = parseMinorUnits(raw.monthly_limit) || null;

  const usedRaw = raw.used_credits ?? 0;
  const usedCredits = parseMinorUnits(usedRaw) ?? 0;

  return {
    enabled: true,
    monthlyLimit,
    usedCredits,
    creditGrant: null, // filled later by getCreditGrant()
  };
}

/**
 * The cloud credit, every field checked.
 *
 * null when the value is null (the API says there is none); undefined when the
 * value is there but unreadable, which says nothing either way and must not be
 * recorded as "no credit".
 */
export function parseCloudCredit(raw: unknown): CloudCreditData | null | undefined {
  if (raw === null) return null;
  if (typeof raw !== 'object') return undefined;
  const o = raw as Record<string, unknown>;
  const dollars = (x: unknown): number | null =>
    typeof x === 'number' && Number.isFinite(x) && x >= 0 ? x : null;
  const limitDollars = dollars(o.limit_dollars);
  const usedDollars = dollars(o.used_dollars);
  if (limitDollars === null || limitDollars === 0 || usedDollars === null) return undefined;
  const resets = typeof o.resets_at === 'string' ? parseDate(o.resets_at) : null;
  return {
    limitDollars,
    usedDollars,
    remainingDollars: dollars(o.remaining_dollars),
    resetsAt: resets === null ? null : resets.toISOString(),
  };
}

// ── Limit resets and scoped limits ─────────────────────────────────────────
//
// Both arrive from the API in snake_case and live on disk in camelCase. The
// rules - which fields are required, what a date or a percentage must look like
// - are written once, in the `*Of` validators below, and the API parsers only
// rename keys before handing over. A peer's hand-edited file and the API's own
// answer are then held to the same standard.

const stringOf = (x: unknown): string | null => (typeof x === 'string' && x !== '' ? x : null);

const isoOf = (x: unknown): string | null => {
  const d = typeof x === 'string' ? parseDate(x) : null;
  return d === null ? null : d.toISOString();
};

const countOf = (x: unknown): number | null =>
  typeof x === 'number' && Number.isInteger(x) && x >= 0 ? x : null;

const stringsOf = (x: unknown): string[] =>
  Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string') : [];

const objectOf = (x: unknown): Record<string, unknown> | null =>
  x !== null && typeof x === 'object' && !Array.isArray(x) ? (x as Record<string, unknown>) : null;

/** One grant in the on-disk shape; null when it lacks an id or a count. */
function grantOf(v: unknown): ResetGrant | null {
  const o = objectOf(v);
  if (o === null) return null;
  const id = stringOf(o.id);
  const left = countOf(o.left);
  if (id === null || left === null) return null;
  const percentUsed: Record<string, number> = {};
  for (const [limit, value] of Object.entries(objectOf(o.percentUsed) ?? {})) {
    const p = clamp(typeof value === 'number' ? value : null);
    if (p !== null) percentUsed[limit] = p;
  }
  return {
    id,
    label: typeof o.label === 'string' ? o.label : '',
    clears: stringsOf(o.clears),
    total: countOf(o.total) ?? left,
    left,
    startsAt: isoOf(o.startsAt),
    endsAt: isoOf(o.endsAt),
    type: stringOf(o.type),
    givesBackWeekly: o.givesBackWeekly === true,
    usableNow: o.usableNow === true,
    paused: o.paused === true,
    percentUsed,
    unavailableReason: stringOf(o.unavailableReason),
    useRequiresLimit: o.useRequiresLimit === true,
    blocking: stringsOf(o.blocking),
  };
}

/**
 * The reset status in the on-disk shape, every field checked.
 *
 * null when the value is null (the API said nothing is there to read); undefined
 * when it is unreadable, which says nothing either way. A malformed grant is
 * dropped on its own, as Claude Code's parser drops it, so one bad entry does
 * not hide the rest.
 */
export function resetsOf(v: unknown): ResetsData | null | undefined {
  if (v === null) return null;
  const o = objectOf(v);
  if (o === null || typeof o.eligible !== 'boolean') return undefined;
  const grants = Array.isArray(o.grants)
    ? o.grants.map(grantOf).filter((g): g is ResetGrant => g !== null)
    : [];
  return {
    eligible: o.eligible,
    ineligibleReason: stringOf(o.ineligibleReason),
    atLimit: o.atLimit === true,
    grants,
    weeklyResetsAt: isoOf(o.weeklyResetsAt),
    cooldownUntil: isoOf(o.cooldownUntil),
  };
}

/** The scoped limits in the on-disk shape; undefined when not a list. A row without a label is dropped. */
export function scopedOf(v: unknown): ScopedLimit[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: ScopedLimit[] = [];
  for (const row of v) {
    const o = objectOf(row);
    const label = o === null ? null : stringOf(o.label);
    if (o === null || label === null) continue;
    out.push({
      label,
      modelId: stringOf(o.modelId),
      surface: stringOf(o.surface),
      percent: clamp(typeof o.percent === 'number' ? o.percent : null),
      resetsAt: isoOf(o.resetsAt),
      active: o.active === true,
      usedPercentOfWeekly: clamp(typeof o.usedPercentOfWeekly === 'number' ? o.usedPercentOfWeekly : null),
      allowancePercentOfWeekly: clamp(
        typeof o.allowancePercentOfWeekly === 'number' ? o.allowancePercentOfWeekly : null,
      ),
    });
  }
  return out;
}

/**
 * `cedar_ember` from the API: its keys renamed, then held to `resetsOf`.
 *
 * The field names are the ones Claude Code 2.1.318 reads (`resets_total`,
 * `resets_left`, `starts_at`, `ends_at`, `clears`, `paused`, `usable_now`,
 * `percent_used`, `type`, `gives_back_weekly`, `unavailable_reason`,
 * `use_requires_limit`, `blocking`); the block's own are `eligible`,
 * `ineligible_reason`, `at_limit`, `grants`, `weekly_resets_at`, `cooldown_until`.
 * The claude.ai web session answers with the same names (read 2026-11-11), so
 * this one parser serves both sources.
 */
export function parseResets(raw: unknown): ResetsData | null | undefined {
  if (raw === null) return null;
  const o = objectOf(raw);
  if (o === null) return undefined;
  const grants = Array.isArray(o.grants)
    ? o.grants.map((g) => {
        const grant = objectOf(g);
        return grant === null
          ? g
          : {
              id: grant.id,
              label: grant.label,
              clears: grant.clears,
              total: grant.resets_total,
              left: grant.resets_left,
              startsAt: grant.starts_at,
              endsAt: grant.ends_at,
              type: grant.type,
              givesBackWeekly: grant.gives_back_weekly,
              usableNow: grant.usable_now,
              paused: grant.paused,
              percentUsed: grant.percent_used,
              unavailableReason: grant.unavailable_reason,
              useRequiresLimit: grant.use_requires_limit,
              blocking: grant.blocking,
            };
      })
    : o.grants;
  return resetsOf({
    eligible: o.eligible,
    ineligibleReason: o.ineligible_reason,
    atLimit: o.at_limit,
    grants,
    weeklyResetsAt: o.weekly_resets_at,
    cooldownUntil: o.cooldown_until,
  });
}

/**
 * The `weekly_scoped` rows of `limits`, each joined to its `weekly_scoped_shares`
 * entry by `limit_index`, then held to `scopedOf`. The `weekly_all` row is the
 * `seven_day` bucket again and is not repeated here.
 */
export function parseScopedLimits(limits: unknown, shares: unknown): ScopedLimit[] | undefined {
  if (!Array.isArray(limits)) return undefined;
  const shareAt = new Map<number, Record<string, unknown>>();
  for (const share of Array.isArray(shares) ? shares : []) {
    const s = objectOf(share);
    if (s !== null && typeof s.limit_index === 'number') shareAt.set(s.limit_index, s);
  }
  const rows: unknown[] = [];
  limits.forEach((row, index) => {
    const o = objectOf(row);
    if (o === null || o.kind !== 'weekly_scoped') return;
    const scope = objectOf(o.scope);
    const model = objectOf(scope?.model);
    const share = shareAt.get(index);
    rows.push({
      label: model?.display_name ?? scope?.surface,
      modelId: model?.id,
      surface: scope?.surface,
      percent: o.percent,
      resetsAt: o.resets_at,
      active: o.is_active,
      usedPercentOfWeekly: share?.used_percent_of_weekly,
      allowancePercentOfWeekly: share?.allowance_percent_of_weekly,
    });
  });
  return scopedOf(rows);
}

/** Which bucket fields the response carried as keys, null-valued or not. */
export function reportedBuckets(
  response: object,
  fields: Readonly<Record<string, string>>,
): string[] {
  return Object.entries(fields)
    .filter(([, field]) => Object.prototype.hasOwnProperty.call(response, field))
    .map(([key]) => key);
}
