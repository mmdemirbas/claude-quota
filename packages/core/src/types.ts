/**
 * Types for the usage cache protocol, version 1.
 *
 * Two shapes matter and they are deliberately different:
 *
 *   - `Reading` / `CacheEntry` are the **on-disk** shapes. JSON-native: no Date
 *     objects, ISO strings for instants, an open map for quota buckets. These
 *     are the contract with any other program on the machine, so they change
 *     only with a schema version bump.
 *
 *   - `UsageData` is the **in-memory** shape callers render from. Flat, with
 *     real Dates. It may be reshaped freely; nothing outside this process
 *     depends on it.
 *
 * The mapping between them lives in cache.ts and nowhere else.
 */

/** Raw response from `GET /api/oauth/usage`. */
export interface UsageApiResponse {
  // Each may be sent as null: an Ultra account's five_hour is (2026-11-04).
  five_hour?: { utilization?: number; resets_at?: string } | null;
  seven_day?: { utilization?: number; resets_at?: string } | null;
  seven_day_sonnet?: { utilization?: number; resets_at?: string } | null;
  seven_day_opus?: { utilization?: number; resets_at?: string } | null;
  seven_day_oauth_apps?: { utilization?: number; resets_at?: string } | null;
  seven_day_cowork?: { utilization?: number; resets_at?: string } | null;
  seven_day_omelette?: { utilization?: number; resets_at?: string } | null;
  /**
   * The cloud-sessions bonus credit, under a codename. Inferred, like the other
   * codenames: read 2026-11-04 as limit_dollars 250 (the Max amount) with
   * resets_at 2026-11-05T07:59:00Z, which is the promotion's stated expiry
   * (November 4, 11:59 PM PT; support.claude.com article 17152539).
   */
  iguana_necktie?: {
    utilization?: number | null;
    resets_at?: string | null;
    limit_dollars?: number | null;
    used_dollars?: number | null;
    remaining_dollars?: number | null;
  } | null;
  extra_usage?: {
    is_enabled?: boolean;
    monthly_limit?: number;
    used_credits?: number;
    utilization?: number | null;
  };
  /**
   * The limit-reset program, under a codename. The plain path answers `null`;
   * `?cedar_ember=1` - the query Claude Code 2.1.318 sends for it - answers a
   * status block: `eligible`, `ineligible_reason`, `at_limit`, `exhausted`,
   * `grants[]`, `next_grant_id`, `weekly_resets_at`, `cooldown_until`. Read
   * 2026-11-09 with a Claude Code token: `eligible: false, ineligible_reason:
   * "surface"`, no grants - the help centre's "What is a limit reset?"
   * (article 17007452) says the feature is not in Claude Code yet. The grant
   * shape is the CLI's own parser's; see `parseResets`.
   */
  cedar_ember?: unknown;
  /**
   * Every limit as a row: `kind` (`weekly_all`, `weekly_scoped`), `percent`,
   * `resets_at`, `is_active`, and for a scoped row `scope.model.display_name`
   * ("Fable") or `scope.surface`. Read 2026-11-09.
   */
  limits?: unknown;
  /**
   * For each `weekly_scoped` row, by `limit_index`: `used_percent_of_weekly`
   * and `allowance_percent_of_weekly`. Read 2026-11-09: Fable had spent 2 of
   * the weekly 100 and may spend 50.
   */
  weekly_scoped_shares?: unknown;
}

export type ApiError = 'rate-limited' | 'network' | 'timeout' | 'parse' | `http-${number}`;

/** Current schema version of `usage.json`. Protocol §7. */
export const SCHEMA_VERSION = 1;

/**
 * Quota bucket keys defined by version 1 of the protocol.
 *
 * Anthropic ships new buckets under internal codenames without notice, which
 * is why the on-disk `buckets` field is an open map rather than a fixed record:
 * a newer participant can write a bucket an older one has never heard of, the
 * older one ignores it, and the file keeps it.
 */
export const BUCKET_KEYS = [
  'fiveHour',
  'sevenDay',
  'sevenDaySonnet',
  'sevenDayOpus',
  'sevenDayDesign',
  'sevenDayRoutines',
  'sevenDayCode',
] as const;

export type BucketKey = (typeof BUCKET_KEYS)[number];

/** The API field each bucket is read from (protocol §2.1's table). */
export const BUCKET_API_FIELDS: Record<BucketKey, string> = {
  fiveHour: 'five_hour',
  sevenDay: 'seven_day',
  sevenDaySonnet: 'seven_day_sonnet',
  sevenDayOpus: 'seven_day_opus',
  sevenDayDesign: 'seven_day_cowork',
  sevenDayRoutines: 'seven_day_oauth_apps',
  sevenDayCode: 'seven_day_omelette',
};

/** Window length in ms for each bucket, for callers placing a reading on a timeline. */
export const BUCKET_WINDOW_MS: Record<BucketKey, number> = {
  fiveHour: 5 * 60 * 60_000,
  sevenDay: 7 * 24 * 60 * 60_000,
  sevenDaySonnet: 7 * 24 * 60 * 60_000,
  sevenDayOpus: 7 * 24 * 60 * 60_000,
  sevenDayDesign: 7 * 24 * 60 * 60_000,
  sevenDayRoutines: 7 * 24 * 60 * 60_000,
  sevenDayCode: 7 * 24 * 60 * 60_000,
};

/** One quota bucket as stored on disk. */
export interface BucketReading {
  /** Integer 0-100. */
  utilization: number | null;
  /** ISO 8601 instant, or null when the API omitted it. */
  resetsAt: string | null;
}

/** Extra-usage state. Dollars, not the API's minor units. */
export type ExtraUsageData =
  | { enabled: false }
  | {
      enabled: true;
      monthlyLimit: number;
      usedCredits: number;
      /** Total prepaid credit grant in dollars. null when unknown. */
      creditGrant: number | null;
    };

/**
 * The cloud-sessions bonus credit, as the usage API reports it. Dollars.
 *
 * A one-time promotional balance, not a window: it does not refill, and
 * `resetsAt` is when the promotion expires.
 */
export interface CloudCreditData {
  limitDollars: number;
  usedDollars: number;
  /** null when the API did not state it; `limitDollars - usedDollars` is not the same claim. */
  remainingDollars: number | null;
  /** ISO 8601 instant the credit expires, or null when not stated. */
  resetsAt: string | null;
}

/**
 * One limit reset the account holds, as `cedar_ember.grants[]` reports it.
 *
 * A reset is spent on claude.ai (Settings > Usage), never through this
 * package: it only reads. `clears` is the reset's scope in the API's own limit
 * ids (`five_hour`, `seven_day`, `seven_day_overage_included` - the Fable
 * limit in Claude Code's label table); unknown ids are kept as strings.
 */
export interface ResetGrant {
  id: string;
  /** The API's label for the grant; empty when it gave none. */
  label: string;
  clears: string[];
  /** Resets the grant was issued with, and how many are left. */
  total: number;
  left: number;
  /** ISO 8601 instants, or null when not stated. `endsAt` is when an unused reset expires. */
  startsAt: string | null;
  endsAt: string | null;
  /** `session`, `weekly` or `full` when the API says so; null otherwise. */
  type: string | null;
  /** A model-scoped reset: it gives back the weekly points that model spent. */
  givesBackWeekly: boolean;
  usableNow: boolean;
  paused: boolean;
  /** Per limit id, the points the reset would give back now, 0-100, when stated. */
  percentUsed: Record<string, number>;
  /**
   * Why the grant cannot be used now, in the API's own word ("unavailable" for
   * one already spent, 2026-11-11); null when it gave none. Absent in a block
   * written before the field was kept.
   */
  unavailableReason?: string | null;
  /** The grant can be used only once a limit it clears is reached. */
  useRequiresLimit?: boolean;
  /** What stands in the way, in the API's own ids; empty when nothing does. */
  blocking?: string[];
}

/** The limit-reset status, as seen from the credential's surface. */
export interface ResetsData {
  /**
   * False when the program does not answer on this surface, and
   * `ineligibleReason` says why: "surface" for a Claude Code token (2026-11-09).
   * The grants then stay hidden, whatever the account holds on claude.ai.
   */
  eligible: boolean;
  ineligibleReason: string | null;
  atLimit: boolean;
  grants: ResetGrant[];
  /** ISO 8601 instants, or null. */
  weeklyResetsAt: string | null;
  cooldownUntil: string | null;
}

/**
 * The reset status as the claude.ai web session read it, kept beside the
 * readings rather than in one (protocol §2.2).
 *
 * The OAuth endpoint answers every client but Claude Code's interactive CLI
 * with `ineligible_reason: "surface"`; the web session answers the same
 * question in full. A program that can reach that session feeds its answer in
 * through `mergeWebResets`, and every reader picks between the two by the
 * precedence rule in `effectiveResets`.
 */
export interface WebResets {
  /** Unix ms at which the web session answered. */
  fetchedAt: number;
  resets: ResetsData;
}

/** Where the reset status a reader is shown came from, and when it was read there. */
export interface ResetsOrigin {
  /** `oauth`: the reading's own answer (§6). `web`: the claude.ai session's (§2.2). */
  source: 'oauth' | 'web';
  /** Unix ms. */
  fetchedAt: number;
}

/** A limit scoped to a model family or a surface, with its share of the weekly allowance. */
export interface ScopedLimit {
  /** The API's display name for the scope ("Fable"), or its surface id. */
  label: string;
  modelId: string | null;
  surface: string | null;
  /** Integer 0-100 of the scope's own allowance. */
  percent: number | null;
  /** ISO 8601 instant, or null. */
  resetsAt: string | null;
  /** Whether the API counts this limit as in force right now. */
  active: boolean;
  /** Points of the weekly 100 this scope has spent, and how many it may spend. */
  usedPercentOfWeekly: number | null;
  allowancePercentOfWeekly: number | null;
}

/** A single measurement, as stored in `usage.json` and `readings.jsonl`. */
export interface Reading {
  /** Unix ms at which the API answered. */
  fetchedAt: number;
  planName: string | null;
  /** Open map — unknown keys are preserved, never dropped. */
  buckets: Record<string, BucketReading | null>;
  extraUsage: ExtraUsageData | null;
  /** null on success. */
  error: ApiError | null;
  /**
   * Bucket keys whose API field was present in the response, whatever its value.
   *
   * A bucket value of null cannot say which of two things happened: the API
   * sent the field as `null`, or did not send it. This records the first.
   * Absent (undefined) means unknown: a failure, or a reading written before
   * the field existed. Additive and optional, so `schemaVersion` stays 1.
   */
  reported?: string[];
  /**
   * The cloud-sessions bonus credit. null when the API sent the field as null;
   * absent when it did not send it, or the reading predates the field.
   */
  cloudCredit?: CloudCreditData | null;
  /**
   * The limit-reset status. null when the API sent its field as null (the
   * plain path does); absent when the response had no such field, it could not
   * be read, or the reading predates it.
   */
  resets?: ResetsData | null;
  /** The scoped limits, in the API's order. Absent when the response carried no `limits`. */
  scoped?: ScopedLimit[];
}

/** The whole of `usage.json`. */
export interface CacheEntry {
  schemaVersion: number;
  /** Unix ms. Not always `reading.fetchedAt` — see the bump-before-fetch rule. */
  timestamp: number;
  reading: Reading | null;
  lastGood: Reading | null;
  backoff: {
    rateLimitedCount: number;
    retryAfterUntil: number | null;
  };
  /**
   * The reset status from the claude.ai web session (§2.2). Written only by
   * `mergeWebResets`; every other write carries it forward untouched, since it
   * is a top-level key and those survive any participant's write (§2).
   */
  webResets?: unknown;
  /** Anything a newer participant wrote that this one does not understand. */
  [unknown: string]: unknown;
}

/** In-memory shape callers render from. Flat, with real Dates. */
export interface UsageData {
  planName: string;
  /** 5-hour session utilization 0-100 */
  fiveHour: number | null;
  fiveHourResetAt: Date | null;
  /** 7-day all-models utilization 0-100 */
  sevenDay: number | null;
  sevenDayResetAt: Date | null;
  /** 7-day sonnet-only utilization 0-100 */
  sonnet: number | null;
  sonnetResetAt: Date | null;
  /** 7-day opus-only utilization 0-100 */
  opus: number | null;
  opusResetAt: Date | null;
  /** 7-day Claude Design (cowork) utilization 0-100 */
  design: number | null;
  designResetAt: Date | null;
  /** 7-day Claude Routines (oauth apps) utilization 0-100 */
  routines: number | null;
  routinesResetAt: Date | null;
  /** 7-day Claude Code (omelette) utilization 0-100 */
  code: number | null;
  codeResetAt: Date | null;
  extraUsage: ExtraUsageData | null;
  apiUnavailable?: boolean;
  apiError?: ApiError;
  /** Unix ms when this data was fetched from the API (or loaded from cache). */
  fetchedAt?: number;
  /**
   * Buckets exactly as stored, including any this build has no flat field for.
   * Present so a caller can iterate everything the file holds without waiting
   * for a release that names the newest codename.
   */
  buckets?: Record<string, BucketReading | null>;
  /** See `Reading.reported`: which bucket fields the API sent, null-valued or not. */
  reported?: string[];
  /** See `Reading.cloudCredit`. */
  cloudCredit?: CloudCreditData | null;
  /**
   * The reset status a reader should show: the reading's own (`Reading.resets`)
   * or the web session's (§2.2), whichever the precedence rule picks. Read it
   * together with `resetsOrigin`.
   */
  resets?: ResetsData | null;
  /** Where `resets` came from and how old it is. Absent when `resets` is. */
  resetsOrigin?: ResetsOrigin;
  /** See `Reading.scoped`. */
  scoped?: ScopedLimit[];
}

/** Profile API response from `/api/oauth/profile`. */
export interface ProfileApiResponse {
  organization?: {
    uuid?: string;
    organization_type?: string;
    rate_limit_tier?: string;
    /** The plan as Anthropic names it ("Ultra"). Absent on older responses. */
    plan_display_name?: string;
  };
}

/** Credit grant API response. */
export interface CreditGrantApiResponse {
  available?: boolean;
  granted?: boolean;
  amount_minor_units?: number;
  currency?: string;
}

export interface ProfileCacheFile {
  /** Cache-shape marker. Present means the tier fields were stored deliberately. */
  v?: number;
  orgUUID: string;
  rateLimitTier?: string;
  organizationType?: string;
  /** `plan_display_name` from the profile. Absent in caches written before it was kept. */
  planDisplayName?: string;
  timestamp: number;
}

export interface CreditGrantCacheFile {
  /** Credit grant in dollars (null if unavailable). */
  creditGrant: number | null;
  timestamp: number;
}

/** What `getUsage` and `readCachedUsage` resolve to. */
export interface UsageResult {
  data: UsageData | null;
  /** Past the soft TTL: worth serving, worth refreshing soon. */
  isStale: boolean;
  /**
   * Where the answer came from. `peer` means another process held the fetch
   * lock, so this call deliberately did not hit the API.
   */
  source: 'cache' | 'fetch' | 'peer' | 'backoff' | 'none';
}
