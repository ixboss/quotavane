import { hashManagementKey, resolveRateLimitRetryMs } from "../cache.js";
import { maskLabel } from "../config.js";
import type {
  AccountStatus,
  CliProxyApiSourceConfig,
  InternalAccountQuota,
  ModelCooldown,
  ModelGroup,
  QuotaBucket,
  QuotaSource,
  QuotaSourceContext,
  RoutingInfo,
  SourceError,
  SourceFetchResult,
  StaggerOptions,
  WindowKind,
} from "../types.js";

function isLocalUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function isAbortTimeout(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const name = (err as { name?: string }).name;
  return name === "TimeoutError" || name === "AbortError";
}

function toFiniteNumber(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) {
    return val;
  }
  if (typeof val === "string" && val.trim() !== "") {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return null;
}

function clampPct(pct: number): number {
  const clamped = Math.max(0, Math.min(100, pct));
  return Math.round(clamped * 10) / 10;
}

function toIsoDate(val: unknown): string | null {
  if (typeof val === "number" && Number.isFinite(val)) {
    // Support unix seconds or milliseconds
    const ms = val > 1e12 ? val : val * 1000;
    const d = new Date(ms);
    return Number.isFinite(d.getTime()) ? d.toISOString() : null;
  }
  if (typeof val === "string" && val.trim() !== "") {
    const ms = Date.parse(val.trim());
    if (Number.isFinite(ms)) {
      return new Date(ms).toISOString();
    }
  }
  return null;
}

const ANTIGRAVITY_PROD_QUOTA_URL =
  "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary";
const ANTIGRAVITY_DAILY_QUOTA_URL =
  "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary";
export const ANTIGRAVITY_USER_AGENT = "antigravity/hub/2.23.0 darwin/arm64";
export const DEFAULT_ACCOUNT_FETCH_CONCURRENCY = 2;
export const DEFAULT_BATCH_JITTER_MIN_MS = 250;
export const DEFAULT_BATCH_JITTER_MAX_MS = 600;
const TEN_MINUTES_MS = 10 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function runStaggeredBatches<T, R>(
  items: ReadonlyArray<T>,
  worker: (item: T) => Promise<R>,
  options?: StaggerOptions & { shouldStop?: (batch: PromiseSettledResult<R>[]) => boolean },
): Promise<PromiseSettledResult<R>[]> {
  if (items.length === 0) {
    return [];
  }
  const concurrency = Math.max(
    1,
    Math.floor(options?.concurrency ?? DEFAULT_ACCOUNT_FETCH_CONCURRENCY),
  );
  const jitterMinMs = Math.max(0, options?.jitterMinMs ?? DEFAULT_BATCH_JITTER_MIN_MS);
  const jitterMaxMs = Math.max(
    jitterMinMs,
    options?.jitterMaxMs ?? DEFAULT_BATCH_JITTER_MAX_MS,
  );
  const random = options?.random ?? Math.random;
  const sleep = options?.sleep ?? defaultSleep;

  const results: PromiseSettledResult<R>[] = [];
  for (let i = 0; i < items.length; i += concurrency) {
    if (i > 0 && jitterMaxMs > 0) {
      const span = jitterMaxMs - jitterMinMs;
      const delayMs = jitterMinMs + (span > 0 ? Math.floor(random() * (span + 1)) : 0);
      if (delayMs > 0) {
        await sleep(delayMs);
      }
    }
    const slice = items.slice(i, i + concurrency);
    const batch = await Promise.allSettled(slice.map((item) => worker(item)));
    results.push(...batch);
    if (options?.shouldStop?.(batch)) {
      break;
    }
  }
  return results;
}

const BUILTIN_APICALL_PROVIDERS = new Set([
  "antigravity",
  "claude",
  "anthropic",
  "codex",
  "openai",
  "kimi",
  "moonshot",
  "xai",
  "gemini",
  "google",
]);

function getFallbackQuotaUrl(provider: string): string {
  switch (provider.toLowerCase()) {
    case "codex":
    case "openai":
      return "https://chatgpt.com/backend-api/wham/usage";
    case "claude":
    case "anthropic":
      return "https://api.anthropic.com/api/oauth/usage";
    case "antigravity":
      return ANTIGRAVITY_DAILY_QUOTA_URL;
    case "gemini":
    case "google":
      return "https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels";
    default:
      return "https://api.quotavane.invalid/readonly-quota";
  }
}

function buildAntigravityApiCallPayload(
  authIndex: string | number,
  url: string,
  projectId: string | null,
): Record<string, unknown> {
  return {
    auth_index: authIndex,
    method: "POST",
    url,
    header: {
      Authorization: "Bearer $TOKEN$",
      "Content-Type": "application/json",
      "User-Agent": ANTIGRAVITY_USER_AGENT,
    },
    data: JSON.stringify(projectId ? { project: projectId } : {}),
  };
}

function buildFallbackApiCallPayload(file: RawAuthFile): Record<string, unknown> {
  switch (file.provider.toLowerCase()) {
    case "antigravity":
      return buildAntigravityApiCallPayload(
        file.authIndex,
        ANTIGRAVITY_DAILY_QUOTA_URL,
        file.projectId,
      );
    case "codex":
    case "openai":
      return {
        auth_index: file.authIndex,
        method: "GET",
        url: "https://chatgpt.com/backend-api/wham/usage",
        header: {
          Authorization: "Bearer $TOKEN$",
          Accept: "application/json",
        },
      };
    case "claude":
    case "anthropic":
      return {
        auth_index: file.authIndex,
        method: "GET",
        url: "https://api.anthropic.com/api/oauth/usage",
        header: {
          Authorization: "Bearer $TOKEN$",
          Accept: "application/json",
          "anthropic-beta": "oauth-2025-04-20",
        },
      };
    default:
      return {
        auth_index: file.authIndex,
        method: "GET",
        url: getFallbackQuotaUrl(file.provider),
      };
  }
}

function extractQuotaProviders(payload: unknown): Set<string> | null {
  let list: unknown[] | null = null;
  if (Array.isArray(payload)) {
    list = payload;
  } else if (
    typeof payload === "object" &&
    payload !== null &&
    Array.isArray((payload as Record<string, unknown>).providers)
  ) {
    list = (payload as Record<string, unknown>).providers as unknown[];
  }
  if (!list) {
    return null;
  }
  const providers = new Set<string>();
  for (const item of list) {
    if (typeof item === "string" && item.trim() !== "") {
      providers.add(item.trim().toLowerCase());
    } else if (typeof item === "object" && item !== null && !Array.isArray(item)) {
      const rec = item as Record<string, unknown>;
      const name = rec.id ?? rec.name ?? rec.provider;
      if (typeof name === "string" && name.trim() !== "") {
        providers.add(name.trim().toLowerCase());
      }
    }
  }
  return providers;
}

interface RecentRequestsStats {
  bucketsAgo: number;
  latestBucketCount: number;
  recentRequests10m: number;
  recentRequests1h: number;
  totalRequests: number;
  explicitTimestampMs: number | null;
}

interface RawAuthFile {
  authIndex: string | number;
  provider: string;
  rawLabel: string;
  disabled: boolean;
  projectId: string | null;
  lastActiveAt: string | null;
  activeModel: string | null;
  isActiveHint: boolean;
  recentRequests: RecentRequestsStats | null;
  recentRequests10m?: number;
  recentRequests1h?: number;
  cooldowns: ModelCooldown[];
}

function extractProjectId(rec: Record<string, unknown>): string | null {
  const pick = (obj: Record<string, unknown>): string | null => {
    const raw =
      obj.project_id ??
      obj.projectId ??
      obj.project ??
      obj.gcp_project_id ??
      obj.gcpProjectId;
    return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;
  };
  const direct = pick(rec);
  if (direct) {
    return direct;
  }
  for (const key of ["metadata", "attributes", "config", "extra", "oauth"]) {
    const nested = rec[key];
    if (typeof nested === "object" && nested !== null && !Array.isArray(nested)) {
      const found = pick(nested as Record<string, unknown>);
      if (found) {
        return found;
      }
    }
  }
  return null;
}

function parseRecentRequests(raw: unknown, nowMs: number): RecentRequestsStats | null {
  if (!Array.isArray(raw) || raw.length === 0) {
    return null;
  }

  let latestIdx = -1;
  let latestCount = 0;
  let totalRequests = 0;
  let recentRequests10m = 0;
  let recentRequests1h = 0;
  let bestTsMs: number | null = null;
  const lastBucketIdx = raw.length - 1;
  const oneHourStartIdx = Math.max(0, raw.length - 6);

  for (let i = 0; i < raw.length; i++) {
    const el = raw[i];
    if (typeof el === "number" || typeof el === "string") {
      const count = toFiniteNumber(el);
      if (count !== null && count > 0) {
        totalRequests += count;
        latestIdx = i;
        latestCount = count;
        if (i === lastBucketIdx) {
          recentRequests10m += count;
        }
        if (i >= oneHourStartIdx) {
          recentRequests1h += count;
        }
      }
      continue;
    }

    if (typeof el === "object" && el !== null && !Array.isArray(el)) {
      const obj = el as Record<string, unknown>;
      const directCount = toFiniteNumber(
        obj.count ?? obj.requests ?? obj.total ?? obj.value,
      );
      let effectiveCount: number;
      if (directCount !== null) {
        effectiveCount = directCount;
      } else if (
        obj.success !== undefined ||
        obj.failed !== undefined ||
        obj.success_count !== undefined ||
        obj.failure_count !== undefined
      ) {
        const succ = toFiniteNumber(obj.success ?? obj.success_count) ?? 0;
        const fail = toFiniteNumber(obj.failed ?? obj.failure_count) ?? 0;
        effectiveCount = succ + fail;
      } else {
        effectiveCount = 1;
      }

      if (effectiveCount <= 0) {
        continue;
      }
      totalRequests += effectiveCount;
      const tsIso = toIsoDate(
        obj.timestamp ?? obj.time ?? obj.at ?? obj.end ?? obj.start ?? obj.bucket_start,
      );
      const tsMs = tsIso ? Date.parse(tsIso) : null;
      if (tsMs !== null && Number.isFinite(tsMs)) {
        const ageMs = nowMs - tsMs;
        if (ageMs <= TEN_MINUTES_MS) {
          recentRequests10m += effectiveCount;
        }
        if (ageMs <= ONE_HOUR_MS) {
          recentRequests1h += effectiveCount;
        }
        if (
          bestTsMs === null ||
          tsMs > bestTsMs ||
          (tsMs === bestTsMs && effectiveCount > latestCount)
        ) {
          bestTsMs = tsMs;
          latestIdx = i;
          latestCount = effectiveCount;
        }
      } else {
        if (i === lastBucketIdx) {
          recentRequests10m += effectiveCount;
        }
        if (i >= oneHourStartIdx) {
          recentRequests1h += effectiveCount;
        }
        latestIdx = i;
        latestCount = effectiveCount;
      }
    }
  }

  if (latestIdx < 0 || totalRequests <= 0) {
    return null;
  }

  return {
    bucketsAgo: raw.length - 1 - latestIdx,
    latestBucketCount: latestCount,
    recentRequests10m,
    recentRequests1h,
    totalRequests,
    explicitTimestampMs: bestTsMs,
  };
}

function applyRecentRequestsActivity(authFiles: RawAuthFile[], nowMs: number): void {
  // 1. Copy 10m / 1h counts onto all accounts and mark EVERY account with
  //    activity in the latest 10-minute bucket as actively draining (supports
  //    round-robin + session-affinity where multiple emails run concurrently).
  let hasConcurrentActive = false;
  for (const f of authFiles) {
    if (f.disabled) {
      continue;
    }
    const rr = f.recentRequests;
    if (!rr) {
      continue;
    }
    if (rr.recentRequests10m > 0) {
      f.recentRequests10m = rr.recentRequests10m;
      f.recentRequests1h = rr.recentRequests1h;
      f.isActiveHint = true;
      hasConcurrentActive = true;
      if (!f.lastActiveAt) {
        const tsMs = rr.explicitTimestampMs ?? nowMs;
        f.lastActiveAt = new Date(tsMs).toISOString();
      }
    } else if (rr.recentRequests1h > 0) {
      f.recentRequests1h = rr.recentRequests1h;
    }
  }

  if (hasConcurrentActive) {
    return;
  }

  // 2. Fallback when no account has activity in the latest 10m bucket:
  //    pick the single most recently active account from older buckets.
  let maxExplicitActiveMs = -Infinity;
  for (const f of authFiles) {
    if (f.lastActiveAt) {
      const ts = Date.parse(f.lastActiveAt);
      if (Number.isFinite(ts) && ts > maxExplicitActiveMs) {
        maxExplicitActiveMs = ts;
      }
    }
  }

  let winner: RawAuthFile | null = null;
  for (const f of authFiles) {
    if (f.disabled || !f.recentRequests) {
      continue;
    }
    if (!winner || !winner.recentRequests) {
      winner = f;
      continue;
    }
    const a = f.recentRequests;
    const b = winner.recentRequests;

    if (a.explicitTimestampMs !== null && b.explicitTimestampMs !== null) {
      if (a.explicitTimestampMs !== b.explicitTimestampMs) {
        if (a.explicitTimestampMs > b.explicitTimestampMs) {
          winner = f;
        }
        continue;
      }
    } else if (a.bucketsAgo !== b.bucketsAgo) {
      if (a.bucketsAgo < b.bucketsAgo) {
        winner = f;
      }
      continue;
    }

    if (a.latestBucketCount !== b.latestBucketCount) {
      if (a.latestBucketCount > b.latestBucketCount) {
        winner = f;
      }
      continue;
    }

    if (a.totalRequests > b.totalRequests) {
      winner = f;
    }
  }

  if (!winner || !winner.recentRequests) {
    return;
  }

  const winnerTsMs =
    winner.recentRequests.explicitTimestampMs ??
    nowMs - winner.recentRequests.bucketsAgo * TEN_MINUTES_MS;

  if (maxExplicitActiveMs === -Infinity || winnerTsMs >= maxExplicitActiveMs) {
    winner.isActiveHint = true;
    if (!winner.lastActiveAt) {
      winner.lastActiveAt = new Date(winnerTsMs).toISOString();
    }
  }
}

function extractCooldownsFromRecord(
  rec: Record<string, unknown>,
  nowMs: number,
): ModelCooldown[] {
  let rawList: unknown[] | null = null;
  if (Array.isArray(rec.cooldowns)) {
    rawList = rec.cooldowns;
  } else if (
    rec.cooldown_snapshot &&
    typeof rec.cooldown_snapshot === "object" &&
    !Array.isArray(rec.cooldown_snapshot) &&
    Array.isArray((rec.cooldown_snapshot as Record<string, unknown>).records)
  ) {
    rawList = (rec.cooldown_snapshot as Record<string, unknown>).records as unknown[];
  } else if (
    rec.cooldownSnapshot &&
    typeof rec.cooldownSnapshot === "object" &&
    !Array.isArray(rec.cooldownSnapshot) &&
    Array.isArray((rec.cooldownSnapshot as Record<string, unknown>).records)
  ) {
    rawList = (rec.cooldownSnapshot as Record<string, unknown>).records as unknown[];
  }

  if (!rawList || rawList.length === 0) {
    return [];
  }

  const byModel = new Map<string, string>();
  for (const item of rawList) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      continue;
    }
    const obj = item as Record<string, unknown>;
    const rawModel =
      obj.model_key ??
      obj.modelKey ??
      obj.model ??
      obj.model_id ??
      obj.modelId;
    const scope = typeof obj.scope === "string" ? obj.scope.trim().toLowerCase() : "";
    const model =
      typeof rawModel === "string" && rawModel.trim() !== ""
        ? rawModel.trim()
        : scope === "credential"
          ? "all"
          : "";
    if (!model) {
      continue;
    }

    let resetsAt = toIsoDate(
      obj.resets_at ??
        obj.resetsAt ??
        obj.retry_at ??
        obj.retryAt ??
        obj.until ??
        obj.expires_at ??
        obj.expiresAt,
    );
    if (!resetsAt) {
      const remSec = toFiniteNumber(
        obj.remaining_seconds ?? obj.remainingSeconds ?? obj.ttl ?? obj.retry_in,
      );
      if (remSec !== null && remSec > 0) {
        resetsAt = new Date(nowMs + remSec * 1000).toISOString();
      }
    }
    if (!resetsAt) {
      continue;
    }
    const resetsMs = Date.parse(resetsAt);
    if (!Number.isFinite(resetsMs) || resetsMs <= nowMs) {
      continue;
    }

    const existing = byModel.get(model);
    if (!existing || Date.parse(existing) < resetsMs) {
      byModel.set(model, resetsAt);
    }
  }

  return [...byModel.entries()]
    .map(([model, resetsAt]) => ({ model, resetsAt }))
    .sort((a, b) => Date.parse(a.resetsAt) - Date.parse(b.resetsAt));
}

function normalizeDurationBadge(raw: unknown): string | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const secs = Math.round(raw);
    if (secs % 3600 === 0) return `${secs / 3600}h`;
    if (secs % 60 === 0) return `${secs / 60}m`;
    return `${secs}s`;
  }
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  // Normalize Go duration strings like "1h0m0s" -> "1h", "30m0s" -> "30m"
  const compact = trimmed
    .replace(/(\d+h)0m0s$/i, "$1")
    .replace(/(\d+h\d+m)0s$/i, "$1")
    .replace(/(\d+m)0s$/i, "$1");
  return compact;
}

export function parseRoutingFromConfig(payload: unknown): RoutingInfo | undefined {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return undefined;
  }
  const root = payload as Record<string, unknown>;
  const routing =
    root.routing && typeof root.routing === "object" && !Array.isArray(root.routing)
      ? (root.routing as Record<string, unknown>)
      : root;

  const rawStrategy =
    routing.strategy ??
    root["routing-strategy"] ??
    root.routingStrategy;
  const strategy =
    typeof rawStrategy === "string" && rawStrategy.trim() !== ""
      ? rawStrategy.trim()
      : undefined;

  const rawAffinity =
    routing["session-affinity"] ??
    routing.sessionAffinity ??
    root["session-affinity"] ??
    root.sessionAffinity;
  const sessionAffinity =
    rawAffinity === true ||
    (typeof rawAffinity === "string" && rawAffinity.trim().toLowerCase() === "true");

  const sessionAffinityTtl = normalizeDurationBadge(
    routing["session-affinity-ttl"] ??
      routing.sessionAffinityTtl ??
      root["session-affinity-ttl"] ??
      root.sessionAffinityTtl,
  );

  const parts: string[] = [];
  if (strategy) {
    parts.push(strategy);
  }
  if (sessionAffinity) {
    parts.push(sessionAffinityTtl ? `sticky ${sessionAffinityTtl}` : "sticky");
  }
  if (parts.length === 0) {
    return undefined;
  }

  return {
    ...(strategy ? { strategy } : {}),
    ...(sessionAffinity ? { sessionAffinity } : {}),
    ...(sessionAffinityTtl ? { sessionAffinityTtl } : {}),
    badge: parts.join(" · "),
  };
}

function extractActivityFromRecord(
  rec: Record<string, unknown>,
  nowMs: number,
): {
  lastActiveAt: string | null;
  activeModel: string | null;
  isActiveHint: boolean;
  recentRequests: RecentRequestsStats | null;
} {
  const nestedCandidates = [
    rec.recent_activity,
    rec.recentActivity,
    rec.activity,
    rec.stats,
    rec.usage,
  ].filter(
    (v): v is Record<string, unknown> =>
      typeof v === "object" && v !== null && !Array.isArray(v),
  );

  let lastActiveAt = toIsoDate(
    rec.last_used_at ??
      rec.lastUsedAt ??
      rec.last_used ??
      rec.lastUsed ??
      rec.last_active_at ??
      rec.lastActiveAt ??
      rec.last_active ??
      rec.lastActive ??
      rec.last_request_at ??
      rec.lastRequestAt ??
      rec.active_at ??
      rec.activeAt,
  );
  if (!lastActiveAt) {
    for (const nested of nestedCandidates) {
      lastActiveAt = toIsoDate(
        nested.last_used_at ??
          nested.lastUsedAt ??
          nested.last_used ??
          nested.lastUsed ??
          nested.last_active_at ??
          nested.lastActiveAt ??
          nested.last_request_at ??
          nested.lastRequestAt ??
          nested.timestamp,
      );
      if (lastActiveAt) {
        break;
      }
    }
  }

  let activeModel: string | null = null;
  const pickModel = (obj: Record<string, unknown>): string | null => {
    const raw =
      obj.last_model ??
      obj.lastModel ??
      obj.active_model ??
      obj.activeModel ??
      obj.current_model ??
      obj.currentModel ??
      obj.model;
    return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : null;
  };
  activeModel = pickModel(rec);
  if (!activeModel) {
    for (const nested of nestedCandidates) {
      activeModel = pickModel(nested);
      if (activeModel) {
        break;
      }
    }
  }

  let recentRequests = parseRecentRequests(
    rec.recent_requests ?? rec.recentRequests,
    nowMs,
  );
  if (!recentRequests) {
    for (const nested of nestedCandidates) {
      recentRequests = parseRecentRequests(
        nested.recent_requests ?? nested.recentRequests,
        nowMs,
      );
      if (recentRequests) {
        break;
      }
    }
  }

  const isActiveHint =
    rec.is_active === true ||
    rec.isActive === true ||
    rec.in_use === true ||
    rec.inUse === true ||
    rec.draining === true ||
    rec.is_draining === true ||
    rec.isDraining === true;

  return { lastActiveAt, activeModel, isActiveHint, recentRequests };
}

function extractAuthFiles(payload: unknown, nowMs: number): RawAuthFile[] | null {
  let list: unknown[] | null = null;
  if (Array.isArray(payload)) {
    list = payload;
  } else if (
    typeof payload === "object" &&
    payload !== null &&
    Array.isArray((payload as Record<string, unknown>).files)
  ) {
    list = (payload as Record<string, unknown>).files as unknown[];
  }

  if (!list) {
    return null;
  }

  const results: RawAuthFile[] = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const authIndexRaw =
      rec.auth_index ?? rec.authIndex ?? rec.index ?? rec.id ?? rec.name ?? rec.file;
    if (typeof authIndexRaw !== "string" && typeof authIndexRaw !== "number") {
      continue;
    }
    const providerRaw = rec.provider ?? rec.type ?? "unknown";
    const provider =
      typeof providerRaw === "string" && providerRaw.trim() !== ""
        ? providerRaw.trim().toLowerCase()
        : "unknown";
    const labelRaw =
      rec.email ?? rec.account ?? rec.label ?? rec.name ?? rec.file ?? String(authIndexRaw);
    const rawLabel =
      typeof labelRaw === "string" && labelRaw.trim() !== ""
        ? labelRaw.trim()
        : String(authIndexRaw);

    const disabled =
      rec.disabled === true ||
      rec.is_disabled === true ||
      rec.isDisabled === true ||
      rec.enabled === false;

    const projectId = extractProjectId(rec);
    const activity = disabled
      ? { lastActiveAt: null, activeModel: null, isActiveHint: false, recentRequests: null }
      : extractActivityFromRecord(rec, nowMs);
    const cooldowns = disabled ? [] : extractCooldownsFromRecord(rec, nowMs);

    results.push({
      authIndex: authIndexRaw,
      provider,
      rawLabel,
      disabled,
      projectId,
      cooldowns,
      ...activity,
    });
  }
  return results;
}

const TWELVE_HOURS_MS = 12 * 3600 * 1000;
const TWENTY_FOUR_HOURS_MS = 24 * 3600 * 1000;

export function classifyWindow(hints: {
  window?: string;
  id?: string;
  label?: string;
  durationSeconds?: number | null;
  resetAt?: string | null;
  nowMs: number;
}): WindowKind {
  const candidates = [hints.window, hints.id, hints.label]
    .filter((v): v is string => typeof v === "string" && v.trim() !== "")
    .map((v) => v.trim());

  const hasMonthlyLabel = candidates.some((text) =>
    /(?:^|[^a-z0-9])(monthly|month|30d|30days?|30-days?|30_days?)(?:[^a-z0-9]|$)/i.test(text),
  );
  const hasCreditLabel = candidates.some((text) =>
    /(?:^|[^a-z0-9])(credit|credits|balance|usd)(?:[^a-z0-9]|$)/i.test(text),
  );

  // 1. Strict reset time horizon (<=12h MUST map to 5h, >24h MUST map to 7d/monthly)
  //    Never attach a 4h59m reset to 7d or a 6d23h reset to 5h.
  if (hints.resetAt) {
    const resetMs = Date.parse(hints.resetAt);
    if (Number.isFinite(resetMs)) {
      const diffMs = resetMs - hints.nowMs;
      if (diffMs > 0 && diffMs <= TWELVE_HOURS_MS) {
        return "5h";
      }
      if (diffMs > TWENTY_FOUR_HOURS_MS) {
        return hasMonthlyLabel ? "monthly" : "7d";
      }
    }
  }

  // 2. Explicit window label match
  for (const text of candidates) {
    if (/(?:^|[^a-z0-9])(7d|7days?|7-days?|7_days?|seven_days?|seven-days?|weekly|week|168h|168[-_\s]?hours?)(?:[^a-z0-9]|$)/i.test(text)) {
      return "7d";
    }
    if (/(?:^|[^a-z0-9])(5h|5hrs?|5_hours?|5-hours?|five_hours?|five-hours?|hourly|hours?|session|burst)(?:[^a-z0-9]|$)/i.test(text)) {
      return "5h";
    }
    if (/5h|hour|session/i.test(text) && !/7d|week/i.test(text)) {
      return "5h";
    }
    if (/7d|week/i.test(text)) {
      return "7d";
    }
  }
  if (hasMonthlyLabel) {
    return "monthly";
  }
  if (hasCreditLabel) {
    return "credit";
  }

  // 3. Explicit duration seconds
  if (
    typeof hints.durationSeconds === "number" &&
    Number.isFinite(hints.durationSeconds) &&
    hints.durationSeconds > 0
  ) {
    if (hints.durationSeconds <= 12 * 3600) {
      return "5h";
    }
    if (hints.durationSeconds > 24 * 3600 && hints.durationSeconds <= 14 * 86400) {
      return "7d";
    }
    if (hints.durationSeconds > 14 * 86400) {
      return "monthly";
    }
  }

  // 4. Structural fallback (e.g. Codex primary_window / secondary_window without horizon)
  for (const text of candidates) {
    if (/(?:^|[^a-z0-9])(primary|primary_window|short)(?:[^a-z0-9]|$)/i.test(text)) {
      return "5h";
    }
    if (/(?:^|[^a-z0-9])(secondary|secondary_window|long)(?:[^a-z0-9]|$)/i.test(text)) {
      return "7d";
    }
  }

  return "unknown";
}

function capitalizeWord(raw: string): string {
  if (!raw) {
    return "Unknown";
  }
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

export function inferModelGroup(
  rawName: string | undefined,
  provider: string,
  allowCustomName = false,
): { id: string; name: string } {
  const check = (text: string): { id: string; name: string } | null => {
    const lower = text.trim().toLowerCase();
    if (!lower) {
      return null;
    }
    if (/gemini|imagen|veo/.test(lower)) {
      return {
        id: "gemini",
        name: /gemini\s+models?/i.test(lower) ? "Gemini Models" : "Gemini",
      };
    }
    if (/claude|sonnet|opus|haiku|anthropic/.test(lower)) {
      const hasGpt = /(?:^|[^a-z])gpt(?:[^a-z]|$)/i.test(lower);
      return {
        id: "claude",
        name: hasGpt ? "Claude & GPT" : "Claude",
      };
    }
    if (/codex|gpt-|o1|o3|o4|openai|chatgpt|(?:^|[^a-z])gpt(?:[^a-z]|$)/.test(lower)) {
      return { id: "codex", name: "Codex" };
    }
    if (/deepseek/.test(lower)) {
      return { id: "deepseek", name: "DeepSeek" };
    }
    if (/openrouter/.test(lower)) {
      return { id: "openrouter", name: "OpenRouter" };
    }
    if (/qwen/.test(lower)) {
      return { id: "qwen", name: "Qwen" };
    }
    if (/kimi|moonshot/.test(lower)) {
      return { id: "kimi", name: "Kimi" };
    }
    if (/glm|zhipu/.test(lower)) {
      return { id: "glm", name: "GLM" };
    }
    if (/antigravity/.test(lower)) {
      return { id: "antigravity", name: "Antigravity" };
    }
    return null;
  };

  if (rawName) {
    const matched = check(rawName);
    if (matched) {
      return matched;
    }
    if (allowCustomName) {
      const trimmed = rawName.trim();
      const isGenericWindow =
        /^(default|quota|primary|secondary|primary_window|secondary_window|5h|7d|five_hour|seven_day|session|weekly|monthly|credit|credits|window-\d+|model-\d+|w\d+)$/i.test(
          trimmed,
        );
      if (trimmed !== "" && !isGenericWindow) {
        const normalized = trimmed.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
        return { id: normalized || provider.toLowerCase(), name: capitalizeWord(trimmed) };
      }
    }
  }

  const fromProvider = check(provider);
  if (fromProvider) {
    return fromProvider;
  }
  const normalizedProv = provider.trim().toLowerCase() || "unknown";
  return { id: normalizedProv, name: capitalizeWord(normalizedProv) };
}

function windowSeverityRank(win: string | null | undefined): number {
  switch (win) {
    case "7d":
      return 4;
    case "monthly":
      return 3;
    case "5h":
      return 2;
    case "credit":
      return 1;
    default:
      return 0;
  }
}

function parseProtobufDurationSeconds(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) {
    return val;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    const match = /^(\d+(?:\.\d+)?)s$/i.exec(trimmed);
    if (match?.[1]) {
      const parsed = Number(match[1]);
      return Number.isFinite(parsed) ? parsed : null;
    }
    return toFiniteNumber(trimmed);
  }
  return null;
}

function extractBucketFromObject(
  rawObj: Record<string, unknown>,
  fallbackId: string,
  nowMs: number,
  parentDisabled = false,
): QuotaBucket | null {
  const obj =
    rawObj.quotaInfo &&
    typeof rawObj.quotaInfo === "object" &&
    !Array.isArray(rawObj.quotaInfo)
      ? { ...(rawObj.quotaInfo as Record<string, unknown>), ...rawObj }
      : rawObj;
  const disabled =
    parentDisabled ||
    obj.disabled === true ||
    obj.is_disabled === true ||
    obj.isDisabled === true;
  if (disabled) {
    return null;
  }

  const id =
    typeof obj.id === "string" && obj.id.trim() !== ""
      ? obj.id.trim()
      : typeof obj.name === "string" && obj.name.trim() !== ""
        ? obj.name.trim()
        : fallbackId;
  const label =
    typeof obj.label === "string" && obj.label.trim() !== ""
      ? obj.label.trim()
      : id;

  const used = toFiniteNumber(obj.used ?? obj.usage);
  const limit = toFiniteNumber(obj.limit ?? obj.total);
  const remaining = toFiniteNumber(obj.remaining ?? obj.left);

  let remainingPct: number | null = null;
  const directRemPct = toFiniteNumber(obj.remaining_pct ?? obj.remainingPct);
  const remFraction = toFiniteNumber(obj.remaining_fraction ?? obj.remainingFraction);
  const usedPct = toFiniteNumber(
    obj.used_pct ?? obj.usedPct ?? obj.used_percent ?? obj.utilization,
  );

  if (directRemPct !== null) {
    remainingPct = clampPct(directRemPct);
  } else if (remFraction !== null) {
    remainingPct = clampPct(remFraction <= 1 ? remFraction * 100 : remFraction);
  } else if (usedPct !== null) {
    remainingPct = clampPct(100 - usedPct);
  } else if (limit !== null && limit > 0) {
    if (remaining !== null) {
      remainingPct = clampPct((remaining / limit) * 100);
    } else if (used !== null) {
      remainingPct = clampPct(((limit - used) / limit) * 100);
    }
  }

  let resetAt = toIsoDate(
    obj.reset_at ??
      obj.resetAt ??
      obj.resets_at ??
      obj.resetsAt ??
      obj.reset_time ??
      obj.resetTime,
  );
  if (!resetAt) {
    const resetAfterSec = toFiniteNumber(obj.reset_after_seconds ?? obj.resetAfterSeconds);
    if (resetAfterSec !== null && resetAfterSec > 0) {
      resetAt = new Date(nowMs + resetAfterSec * 1000).toISOString();
    }
  }

  // Proto3 zero-omission law:
  // On a valid HTTP 200 bucket where disabled !== true and a valid future resetTime exists,
  // treat omitted remainingFraction as 0% exhausted instead of dropping the group.
  const hasFutureReset =
    resetAt !== null && Number.isFinite(Date.parse(resetAt)) && Date.parse(resetAt) > nowMs;
  if (
    remainingPct === null &&
    used === null &&
    limit === null &&
    remaining === null
  ) {
    if (hasFutureReset) {
      remainingPct = 0;
    } else {
      return null;
    }
  }

  const rawWindow =
    typeof obj.window === "string" && obj.window.trim() !== ""
      ? obj.window.trim()
      : typeof obj.window_type === "string" && obj.window_type.trim() !== ""
        ? obj.window_type.trim()
        : typeof obj.windowType === "string" && obj.windowType.trim() !== ""
          ? obj.windowType.trim()
          : typeof obj.period === "string" && obj.period.trim() !== ""
            ? obj.period.trim()
            : undefined;

  const durationSeconds =
    toFiniteNumber(
      obj.limit_window_seconds ??
        obj.window_seconds ??
        obj.windowSeconds ??
        obj.duration_seconds ??
        obj.durationSeconds,
    ) ??
    parseProtobufDurationSeconds(
      obj.windowDuration ?? obj.window_duration ?? obj.duration,
    );

  const windowKind = classifyWindow({
    window: rawWindow,
    id,
    label,
    durationSeconds,
    resetAt,
    nowMs,
  });

  const normalizedWindow =
    windowKind !== "unknown" ? windowKind : rawWindow;

  return {
    id,
    label,
    remainingPct,
    used,
    limit,
    remaining,
    unit: "pct",
    resetAt,
    ...(normalizedWindow ? { window: normalizedWindow } : {}),
    windowKind,
  };
}

function buildModelGroup(
  groupId: string,
  groupName: string,
  rawBuckets: QuotaBucket[],
  warnThresholdPct: number,
): ModelGroup {
  // Strictly key by windowKind so 5h and 7d NEVER overwrite each other,
  // while multiple models sharing the same (group, windowKind) fold via Bottleneck-First (min).
  const byWindowKey = new Map<string, QuotaBucket>();
  for (const bucket of rawBuckets) {
    const kind = bucket.windowKind ?? "unknown";
    const key = kind !== "unknown" ? kind : `unknown:${bucket.id}`;
    const existing = byWindowKey.get(key);
    if (!existing) {
      byWindowKey.set(key, { ...bucket });
      continue;
    }

    const nextPct =
      existing.remainingPct === null
        ? bucket.remainingPct
        : bucket.remainingPct === null
          ? existing.remainingPct
          : Math.min(existing.remainingPct, bucket.remainingPct);

    const existingResetMs = existing.resetAt ? Date.parse(existing.resetAt) : Number.NaN;
    const nextResetMs = bucket.resetAt ? Date.parse(bucket.resetAt) : Number.NaN;
    let soonestReset = existing.resetAt;
    if (Number.isFinite(nextResetMs)) {
      if (!Number.isFinite(existingResetMs) || nextResetMs < existingResetMs) {
        soonestReset = bucket.resetAt;
      }
    }

    byWindowKey.set(key, {
      ...existing,
      remainingPct: nextPct,
      resetAt: soonestReset,
    });
  }

  const buckets = [...byWindowKey.values()];
  buckets.sort((a, b) => {
    const order = (w?: WindowKind): number => {
      switch (w) {
        case "5h":
          return 0;
        case "7d":
          return 1;
        case "monthly":
          return 2;
        case "credit":
          return 3;
        default:
          return 4;
      }
    };
    return order(a.windowKind) - order(b.windowKind);
  });

  // Bottleneck-First Law: effectiveRemainingPct = min(bucket.remainingPct)
  let effectiveRemainingPct: number | null = null;
  let bottleneckWindow: string | null = null;
  for (const b of buckets) {
    if (b.remainingPct === null || !Number.isFinite(b.remainingPct)) {
      continue;
    }
    const candidateWin =
      b.windowKind && b.windowKind !== "unknown"
        ? b.windowKind
        : (b.window ?? b.id);
    if (effectiveRemainingPct === null || b.remainingPct < effectiveRemainingPct) {
      effectiveRemainingPct = b.remainingPct;
      bottleneckWindow = candidateWin;
    } else if (
      b.remainingPct === effectiveRemainingPct &&
      windowSeverityRank(candidateWin) > windowSeverityRank(bottleneckWindow)
    ) {
      bottleneckWindow = candidateWin;
    }
  }

  // Attach resetAt strictly matching the bottleneck window first so a 5h reset (e.g. 4h59m)
  // NEVER gets attached to a 7d bottleneck, and a 7d reset (6d23h) NEVER attaches to 5h.
  const bottleneckBucket = bottleneckWindow
    ? buckets.find(
        (b) =>
          ((b.windowKind && b.windowKind !== "unknown" ? b.windowKind : (b.window ?? b.id)) ===
            bottleneckWindow) &&
          b.resetAt !== null &&
          Number.isFinite(Date.parse(b.resetAt)),
      )
    : undefined;
  const resetDates = buckets
    .map((b) => b.resetAt)
    .filter((v): v is string => v !== null && Number.isFinite(Date.parse(v)))
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  const soonestResetAt = bottleneckBucket?.resetAt ?? resetDates[0] ?? null;

  let status: AccountStatus;
  if (effectiveRemainingPct === null) {
    status = "UNKNOWN";
  } else if (effectiveRemainingPct <= 0) {
    status = "EXHAUSTED";
  } else if (effectiveRemainingPct < warnThresholdPct) {
    status = "WARN";
  } else {
    status = "OK";
  }

  return {
    id: groupId,
    name: groupName,
    effectiveRemainingPct,
    bottleneckWindow,
    soonestResetAt,
    status,
    buckets,
  };
}

export function parseQuotaPayload(
  payload: unknown,
  options?: { provider?: string; nowMs?: number; warnThresholdPct?: number },
): {
  groups: ModelGroup[];
  buckets: QuotaBucket[];
  remainingPct: number | null;
  effectiveRemainingPct: number | null;
  bottleneckWindow: string | null;
  resetAt: string | null;
} {
  const provider = options?.provider ?? "unknown";
  const nowMs = options?.nowMs ?? Date.now();
  const warnThresholdPct = options?.warnThresholdPct ?? 15;

  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return {
      groups: [],
      buckets: [],
      remainingPct: null,
      effectiveRemainingPct: null,
      bottleneckWindow: null,
      resetAt: null,
    };
  }

  const rec = payload as Record<string, unknown>;
  const entries: Array<{ groupHint?: string; bucket: QuotaBucket }> = [];

  const extractGroupHint = (obj: Record<string, unknown>): string | undefined => {
    const raw =
      obj.displayName ??
      obj.display_name ??
      obj.model_group ??
      obj.modelGroup ??
      obj.group ??
      obj.family ??
      obj.model ??
      obj.model_id ??
      obj.modelId;
    return typeof raw === "string" && raw.trim() !== "" ? raw.trim() : undefined;
  };

  // 0. Explicit groups / model_groups / families array
  const groupsCandidate = rec.groups ?? rec.model_groups ?? rec.modelGroups ?? rec.families;
  if (Array.isArray(groupsCandidate)) {
    for (let i = 0; i < groupsCandidate.length; i++) {
      const gItem = groupsCandidate[i];
      if (typeof gItem !== "object" || gItem === null || Array.isArray(gItem)) {
        continue;
      }
      const gRec = gItem as Record<string, unknown>;
      if (gRec.disabled === true) {
        continue;
      }
      const gName =
        typeof gRec.displayName === "string" && gRec.displayName.trim() !== ""
          ? gRec.displayName.trim()
          : typeof gRec.display_name === "string" && gRec.display_name.trim() !== ""
            ? gRec.display_name.trim()
            : typeof gRec.name === "string" && gRec.name.trim() !== ""
              ? gRec.name.trim()
              : typeof gRec.id === "string" && gRec.id.trim() !== ""
                ? gRec.id.trim()
                : `group-${i + 1}`;
      const subBuckets = gRec.buckets ?? gRec.windows ?? gRec.quotas;
      if (Array.isArray(subBuckets)) {
        for (let j = 0; j < subBuckets.length; j++) {
          const item = subBuckets[j];
          if (typeof item === "object" && item !== null && !Array.isArray(item)) {
            const b = extractBucketFromObject(
              item as Record<string, unknown>,
              `window-${j + 1}`,
              nowMs,
            );
            if (b) {
              entries.push({ groupHint: gName, bucket: b });
            }
          }
        }
      } else {
        const b = extractBucketFromObject(gRec, gName, nowMs);
        if (b) {
          entries.push({ groupHint: gName, bucket: b });
        }
      }
    }
  }

  // 1. Array of buckets/windows/quotas
  const listCandidate = rec.buckets ?? rec.windows ?? rec.quotas;
  if (Array.isArray(listCandidate)) {
    for (let i = 0; i < listCandidate.length; i++) {
      const item = listCandidate[i];
      if (typeof item === "object" && item !== null && !Array.isArray(item)) {
        const itemRec = item as Record<string, unknown>;
        const b = extractBucketFromObject(itemRec, `window-${i + 1}`, nowMs);
        if (b) {
          entries.push({ groupHint: extractGroupHint(itemRec), bucket: b });
        }
      }
    }
  }

  // 2. Codex rate_limit shape
  if (
    rec.rate_limit &&
    typeof rec.rate_limit === "object" &&
    !Array.isArray(rec.rate_limit)
  ) {
    const rl = rec.rate_limit as Record<string, unknown>;
    for (const [key, label] of [
      ["primary_window", "primary"],
      ["secondary_window", "secondary"],
    ] as const) {
      const win = rl[key];
      if (win && typeof win === "object" && !Array.isArray(win)) {
        const b = extractBucketFromObject(win as Record<string, unknown>, label, nowMs);
        if (b) {
          entries.push({ groupHint: extractGroupHint(win as Record<string, unknown>), bucket: b });
        }
      }
    }
  }

  // 2b. Anthropic / Claude OAuth usage keys (five_hour, seven_day, seven_day_sonnet, seven_day_opus, monthly)
  for (const [key, fallbackWin] of [
    ["five_hour", "5h"],
    ["seven_day", "7d"],
    ["seven_day_sonnet", "7d"],
    ["seven_day_opus", "7d"],
    ["monthly", "monthly"],
  ] as const) {
    const win = rec[key];
    if (win && typeof win === "object" && !Array.isArray(win)) {
      const winRec = win as Record<string, unknown>;
      const b = extractBucketFromObject(
        { window: fallbackWin, ...winRec },
        key,
        nowMs,
      );
      if (b) {
        entries.push({ groupHint: extractGroupHint(winRec) ?? (key.includes("sonnet") || key.includes("opus") ? "claude" : undefined), bucket: b });
      }
    }
  }

  // 3. Models map or array (Antigravity / Gemini proto3 shape)
  if (rec.models && typeof rec.models === "object") {
    if (Array.isArray(rec.models)) {
      for (let i = 0; i < rec.models.length; i++) {
        const item = rec.models[i];
        if (typeof item === "object" && item !== null && !Array.isArray(item)) {
          const modelObj = item as Record<string, unknown>;
          const parentDisabled = modelObj.disabled === true;
          const modelHint =
            extractGroupHint(modelObj) ??
            (typeof modelObj.name === "string" ? modelObj.name : undefined) ??
            (typeof modelObj.id === "string" ? modelObj.id : undefined);
          const subList = modelObj.buckets ?? modelObj.windows;
          if (Array.isArray(subList) && !parentDisabled) {
            for (let j = 0; j < subList.length; j++) {
              const w = subList[j];
              if (typeof w === "object" && w !== null && !Array.isArray(w)) {
                const b = extractBucketFromObject(
                  w as Record<string, unknown>,
                  `window-${j + 1}`,
                  nowMs,
                  parentDisabled,
                );
                if (b) {
                  entries.push({ groupHint: modelHint, bucket: b });
                }
              }
            }
          } else {
            const quotaObj =
              modelObj.quotaInfo &&
              typeof modelObj.quotaInfo === "object" &&
              !Array.isArray(modelObj.quotaInfo)
                ? (modelObj.quotaInfo as Record<string, unknown>)
                : modelObj;
            const b = extractBucketFromObject(
              quotaObj,
              modelHint ?? `model-${i + 1}`,
              nowMs,
              parentDisabled,
            );
            if (b) {
              entries.push({ groupHint: modelHint, bucket: b });
            }
          }
        }
      }
    } else {
      for (const [modelName, val] of Object.entries(rec.models as Record<string, unknown>)) {
        if (val && typeof val === "object" && !Array.isArray(val)) {
          const modelObj = val as Record<string, unknown>;
          const parentDisabled = modelObj.disabled === true;
          const modelHint = extractGroupHint(modelObj) ?? modelName;
          const subList = modelObj.buckets ?? modelObj.windows;
          if (Array.isArray(subList) && !parentDisabled) {
            for (let j = 0; j < subList.length; j++) {
              const w = subList[j];
              if (typeof w === "object" && w !== null && !Array.isArray(w)) {
                const b = extractBucketFromObject(
                  w as Record<string, unknown>,
                  `window-${j + 1}`,
                  nowMs,
                  parentDisabled,
                );
                if (b) {
                  entries.push({ groupHint: modelHint, bucket: b });
                }
              }
            }
          } else {
            const quotaObj =
              modelObj.quotaInfo &&
              typeof modelObj.quotaInfo === "object" &&
              !Array.isArray(modelObj.quotaInfo)
                ? (modelObj.quotaInfo as Record<string, unknown>)
                : modelObj;
            const b = extractBucketFromObject(quotaObj, modelName, nowMs, parentDisabled);
            if (b) {
              entries.push({ groupHint: modelHint, bucket: b });
            }
          }
        }
      }
    }
  }

  // 4. Top-level fields fallback
  if (entries.length === 0) {
    const top = extractBucketFromObject(rec, "default", nowMs);
    if (top) {
      entries.push({ groupHint: extractGroupHint(rec), bucket: top });
    }
  }

  // Group entries into ModelGroups (Account -> groups[] -> buckets[])
  const byGroupId = new Map<string, { name: string; buckets: QuotaBucket[] }>();
  for (const { groupHint, bucket } of entries) {
    const inferred = inferModelGroup(
      groupHint ?? bucket.id,
      provider,
      Boolean(groupHint),
    );
    const existing = byGroupId.get(inferred.id);
    if (existing) {
      existing.buckets.push(bucket);
    } else {
      byGroupId.set(inferred.id, { name: inferred.name, buckets: [bucket] });
    }
  }

  const groups: ModelGroup[] = [];
  for (const [id, data] of byGroupId.entries()) {
    groups.push(buildModelGroup(id, data.name, data.buckets, warnThresholdPct));
  }
  groups.sort((a, b) => a.name.localeCompare(b.name));

  const buckets = groups.flatMap((g) => g.buckets);

  let effectiveRemainingPct: number | null = null;
  let bottleneckWindow: string | null = null;
  let bottleneckResetAt: string | null = null;
  for (const g of groups) {
    if (g.effectiveRemainingPct === null) {
      continue;
    }
    if (
      effectiveRemainingPct === null ||
      g.effectiveRemainingPct < effectiveRemainingPct
    ) {
      effectiveRemainingPct = g.effectiveRemainingPct;
      bottleneckWindow = g.bottleneckWindow;
      bottleneckResetAt = g.soonestResetAt;
    } else if (
      g.effectiveRemainingPct === effectiveRemainingPct &&
      windowSeverityRank(g.bottleneckWindow) > windowSeverityRank(bottleneckWindow)
    ) {
      bottleneckWindow = g.bottleneckWindow;
      bottleneckResetAt = g.soonestResetAt;
    }
  }

  const resetCandidates = groups
    .map((g) => g.soonestResetAt)
    .concat(toIsoDate(rec.reset_at ?? rec.resetAt))
    .filter((v): v is string => v !== null)
    .sort((a, b) => Date.parse(a) - Date.parse(b));

  return {
    groups,
    buckets,
    remainingPct: effectiveRemainingPct,
    effectiveRemainingPct,
    bottleneckWindow,
    resetAt: bottleneckResetAt ?? resetCandidates[0] ?? null,
  };
}

function extractHeaderValue(
  headerObj: unknown,
  headerName: string,
): string | null {
  if (typeof headerObj !== "object" || headerObj === null || Array.isArray(headerObj)) {
    return null;
  }
  const target = headerName.toLowerCase();
  for (const [k, v] of Object.entries(headerObj as Record<string, unknown>)) {
    if (k.toLowerCase() !== target) {
      continue;
    }
    if (typeof v === "string" && v.trim() !== "") {
      return v.trim();
    }
    if (typeof v === "number" && Number.isFinite(v)) {
      return String(v);
    }
    if (Array.isArray(v)) {
      const first = v.find(
        (item): item is string => typeof item === "string" && item.trim() !== "",
      );
      if (first) {
        return first.trim();
      }
    }
  }
  return null;
}

function getRawGroupMergeKey(
  groupRec: Record<string, unknown>,
  fallbackIndex: number,
): string {
  const raw =
    groupRec.displayName ??
    groupRec.display_name ??
    groupRec.name ??
    groupRec.id;
  if (typeof raw === "string" && raw.trim() !== "") {
    return raw.trim().toLowerCase();
  }
  return `__idx_${fallbackIndex}`;
}

function groupHasBuckets(groupRec: Record<string, unknown>): boolean {
  const list = groupRec.buckets ?? groupRec.windows ?? groupRec.quotas;
  return Array.isArray(list) && list.length > 0;
}

export function mergeAntigravityPayloads(
  primary: unknown,
  fallback: unknown,
): unknown {
  const pObj =
    typeof primary === "object" && primary !== null && !Array.isArray(primary)
      ? (primary as Record<string, unknown>)
      : null;
  const fObj =
    typeof fallback === "object" && fallback !== null && !Array.isArray(fallback)
      ? (fallback as Record<string, unknown>)
      : null;

  if (!pObj) {
    return fallback;
  }
  if (!fObj) {
    return primary;
  }

  const merged: Record<string, unknown> = { ...fObj, ...pObj };

  const pGroups = pObj.groups ?? pObj.model_groups ?? pObj.modelGroups;
  const fGroups = fObj.groups ?? fObj.model_groups ?? fObj.modelGroups;
  if (Array.isArray(pGroups) || Array.isArray(fGroups)) {
    const byDisplayName = new Map<string, Record<string, unknown>>();
    if (Array.isArray(pGroups)) {
      for (let i = 0; i < pGroups.length; i++) {
        const item = pGroups[i];
        if (typeof item === "object" && item !== null && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>;
          byDisplayName.set(getRawGroupMergeKey(rec, i), rec);
        }
      }
    }
    if (Array.isArray(fGroups)) {
      for (let i = 0; i < fGroups.length; i++) {
        const item = fGroups[i];
        if (typeof item === "object" && item !== null && !Array.isArray(item)) {
          const rec = item as Record<string, unknown>;
          const key = getRawGroupMergeKey(rec, i + 1000);
          const existing = byDisplayName.get(key);
          if (!existing) {
            byDisplayName.set(key, rec);
          } else if (!groupHasBuckets(existing) && groupHasBuckets(rec)) {
            byDisplayName.set(key, rec);
          }
        }
      }
    }
    merged.groups = [...byDisplayName.values()];
  }

  if (
    pObj.models &&
    typeof pObj.models === "object" &&
    !Array.isArray(pObj.models) &&
    fObj.models &&
    typeof fObj.models === "object" &&
    !Array.isArray(fObj.models)
  ) {
    merged.models = {
      ...(fObj.models as Record<string, unknown>),
      ...(pObj.models as Record<string, unknown>),
    };
  }

  return merged;
}

function hasCompleteAntigravityGroups(groups: ModelGroup[]): boolean {
  let hasGemini = false;
  let hasClaudeOrGpt = false;
  for (const g of groups) {
    if (g.id === "gemini") {
      hasGemini = true;
    } else if (g.id === "claude" || g.id === "codex") {
      hasClaudeOrGpt = true;
    }
  }
  return hasGemini && hasClaudeOrGpt;
}

type UnwrappedFetchOutcome =
  | { kind: "ok"; payload: unknown }
  | { kind: "halt"; error: SourceError }
  | {
      kind: "account_error";
      account: InternalAccountQuota;
      retryMs: number | null;
      terminal: boolean;
    };

function isManagementAuthErrorBody(text: string): boolean {
  return /management.*(key|auth|secret)|invalid management|unauthorized management/i.test(
    text,
  );
}

export class CliProxyApiSource implements QuotaSource {
  readonly id: string;
  readonly kind = "cliproxyapi" as const;
  readonly isLocal: boolean;
  readonly authKeyHash: string;
  private readonly baseUrl: string;
  private readonly managementKey?: string;

  constructor(config: CliProxyApiSourceConfig, index = 0) {
    this.id = config.id?.trim() || `cpa-${index + 1}`;
    this.baseUrl = config.url.trim().replace(/\/+$/, "");
    this.managementKey = config.managementKey?.trim() || undefined;
    this.authKeyHash = hashManagementKey(this.managementKey);
    this.isLocal = isLocalUrl(this.baseUrl);
  }

  private buildHeaders(includeJson = false): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };
    if (includeJson) {
      headers["Content-Type"] = "application/json";
    }
    if (this.managementKey) {
      headers.Authorization = `Bearer ${this.managementKey}`;
      headers["X-Management-Key"] = this.managementKey;
    }
    return headers;
  }

  private makeError(
    ctx: QuotaSourceContext,
    code: SourceError["code"],
    message: string,
    extra?: Partial<Pick<SourceError, "hint" | "httpStatus" | "retryAfterAt">>,
  ): SourceError {
    return {
      sourceId: this.id,
      sourceKind: this.kind,
      code,
      message: ctx.redact(message),
      ...(extra?.hint ? { hint: extra.hint } : {}),
      ...(extra?.httpStatus !== undefined ? { httpStatus: extra.httpStatus } : {}),
      ...(extra?.retryAfterAt !== undefined
        ? { retryAfterAt: extra.retryAfterAt }
        : {}),
    };
  }

  async fetchQuota(ctx: QuotaSourceContext): Promise<SourceFetchResult> {
    const headers = this.buildHeaders(false);

    // Step 1: GET /v0/management/auth-files
    let authFilesRes: Response;
    try {
      authFilesRes = await ctx.fetchImpl(
        `${this.baseUrl}/v0/management/auth-files`,
        {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(ctx.timeoutMs),
        },
      );
    } catch (err) {
      const code = isAbortTimeout(err) ? "TIMEOUT" : "UNREACHABLE";
      const detail = err instanceof Error ? err.message : String(err);
      return {
        sourceId: this.id,
        sourceKind: this.kind,
        accounts: [],
        errors: [
          this.makeError(
            ctx,
            code,
            `Failed to reach CLIProxyAPI at ${this.baseUrl}: ${detail}`,
          ),
        ],
      };
    }

    if (authFilesRes.status === 404) {
      return {
        sourceId: this.id,
        sourceKind: this.kind,
        accounts: [],
        errors: [
          this.makeError(
            ctx,
            "MANAGEMENT_DISABLED",
            `CLIProxyAPI management API returned 404 at ${this.baseUrl}/v0/management/auth-files`,
            {
              httpStatus: 404,
              hint: "Set remote-management.secret-key in CLIProxyAPI config.yaml and restart CLIProxyAPI.",
            },
          ),
        ],
      };
    }

    if (authFilesRes.status === 401 || authFilesRes.status === 403) {
      return {
        sourceId: this.id,
        sourceKind: this.kind,
        accounts: [],
        managementAuthRejected: {
          httpStatus: authFilesRes.status,
          keyHash: this.authKeyHash,
        },
        errors: [
          this.makeError(
            ctx,
            "AUTH_FAILED",
            `CLIProxyAPI management authentication failed (HTTP ${authFilesRes.status})`,
            {
              httpStatus: authFilesRes.status,
              hint: "Check QVANE_CPA_KEY or managementKey in config.json.",
            },
          ),
        ],
      };
    }

    if (authFilesRes.status === 429) {
      const retryMs = resolveRateLimitRetryMs(
        authFilesRes.headers.get("retry-after"),
        ctx.now(),
        ctx.cooldownSeconds,
      );
      const retryAfterAt = new Date(retryMs).toISOString();
      return {
        sourceId: this.id,
        sourceKind: this.kind,
        accounts: [],
        retryAfterAt,
        errors: [
          this.makeError(
            ctx,
            "RATE_LIMITED",
            "CLIProxyAPI management API rate-limited (HTTP 429)",
            { httpStatus: 429, retryAfterAt },
          ),
        ],
      };
    }

    if (!authFilesRes.ok) {
      return {
        sourceId: this.id,
        sourceKind: this.kind,
        accounts: [],
        errors: [
          this.makeError(
            ctx,
            "HTTP_ERROR",
            `CLIProxyAPI /v0/management/auth-files returned HTTP ${authFilesRes.status}`,
            { httpStatus: authFilesRes.status },
          ),
        ],
      };
    }

    let authFilesPayload: unknown;
    try {
      authFilesPayload = await authFilesRes.json();
    } catch {
      return {
        sourceId: this.id,
        sourceKind: this.kind,
        accounts: [],
        errors: [
          this.makeError(
            ctx,
            "INVALID_RESPONSE",
            "CLIProxyAPI /v0/management/auth-files returned invalid JSON",
          ),
        ],
      };
    }

    const nowMs = ctx.now();
    const authFiles = extractAuthFiles(authFilesPayload, nowMs);
    if (!authFiles) {
      return {
        sourceId: this.id,
        sourceKind: this.kind,
        accounts: [],
        errors: [
          this.makeError(
            ctx,
            "INVALID_RESPONSE",
            "CLIProxyAPI /v0/management/auth-files payload missing files array",
          ),
        ],
      };
    }

    // Non-destructively detect all concurrently active accounts from local recent_requests buckets
    applyRecentRequestsActivity(authFiles, nowMs);

    // Optional non-fatal read of local GET /v0/management/config for routing badge
    const routingPromise: Promise<RoutingInfo | undefined> = (async () => {
      try {
        const cfgRes = await ctx.fetchImpl(`${this.baseUrl}/v0/management/config`, {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(Math.min(ctx.timeoutMs, 2_500)),
        });
        if (!cfgRes.ok) {
          return undefined;
        }
        const cfgPayload = await cfgRes.json().catch(() => null);
        return parseRoutingFromConfig(cfgPayload);
      } catch {
        return undefined;
      }
    })();

    // Step 2: Capability probe GET /v0/management/quota/providers
    let useApiCallFallback = false;
    let quotaFetchProviders: Set<string> | null = null;
    try {
      const providersRes = await ctx.fetchImpl(
        `${this.baseUrl}/v0/management/quota/providers`,
        {
          method: "GET",
          headers,
          signal: AbortSignal.timeout(ctx.timeoutMs),
        },
      );
      if (providersRes.status === 404 || providersRes.status === 501) {
        useApiCallFallback = true;
      } else if (providersRes.status === 401 || providersRes.status === 403) {
        return {
          sourceId: this.id,
          sourceKind: this.kind,
          accounts: [],
          managementAuthRejected: {
            httpStatus: providersRes.status,
            keyHash: this.authKeyHash,
          },
          errors: [
            this.makeError(
              ctx,
              "AUTH_FAILED",
              `CLIProxyAPI management authentication failed on /quota/providers (HTTP ${providersRes.status})`,
              { httpStatus: providersRes.status },
            ),
          ],
        };
      } else if (providersRes.status === 429) {
        const retryMs = resolveRateLimitRetryMs(
          providersRes.headers.get("retry-after"),
          ctx.now(),
          ctx.cooldownSeconds,
        );
        const retryAfterAt = new Date(retryMs).toISOString();
        return {
          sourceId: this.id,
          sourceKind: this.kind,
          accounts: [],
          retryAfterAt,
          errors: [
            this.makeError(
              ctx,
              "RATE_LIMITED",
              "CLIProxyAPI /quota/providers rate-limited (HTTP 429)",
              { httpStatus: 429, retryAfterAt },
            ),
          ],
        };
      } else if (providersRes.ok) {
        const provPayload = await providersRes.json().catch(() => null);
        const extracted = extractQuotaProviders(provPayload);
        if (extracted !== null) {
          quotaFetchProviders = extracted;
        }
      }
    } catch {
      // If capability probe fails transiently, still try primary endpoint with fallback
    }

    // Step 3: Per-account quota fetch (disabled skip + anti-burst staggered batches!)
    const providerCounters = new Map<string, number>();
    const disabledAccounts: InternalAccountQuota[] = [];
    const activeFiles: Array<{
      file: RawAuthFile;
      providerIndex: number;
      routeDirectlyToApiCall: boolean;
    }> = [];

    for (const file of authFiles) {
      const count = providerCounters.get(file.provider) ?? 0;
      providerCounters.set(file.provider, count + 1);
      if (file.disabled) {
        const accountId = `${this.id}:${file.provider}:${String(file.authIndex)}`;
        const maskedLabel = maskLabel(file.rawLabel, file.provider, count);
        disabledAccounts.push({
          id: accountId,
          sourceId: this.id,
          sourceKind: this.kind,
          provider: file.provider,
          label: maskedLabel,
          rawLabel: file.rawLabel,
          status: "DISABLED",
          disabled: true,
          remainingPct: null,
          effectiveRemainingPct: null,
          resetAt: null,
          buckets: [],
        });
        continue;
      }
      const routeDirectlyToApiCall =
        useApiCallFallback ||
        (quotaFetchProviders !== null &&
          !quotaFetchProviders.has(file.provider) &&
          BUILTIN_APICALL_PROVIDERS.has(file.provider));
      activeFiles.push({ file, providerIndex: count, routeDirectlyToApiCall });
    }

    const [settled, routing] = await Promise.all([
      runStaggeredBatches(
        activeFiles,
        ({ file, providerIndex, routeDirectlyToApiCall }) =>
          this.fetchAccountQuota(ctx, file, providerIndex, routeDirectlyToApiCall),
        {
          ...ctx.stagger,
          shouldStop: (batch) =>
            batch.some(
              (r) => r.status === "fulfilled" && r.value.haltInstanceError !== undefined,
            ),
        },
      ),
      routingPromise,
    ]);

    const accounts: InternalAccountQuota[] = [...disabledAccounts];
    const errors: SourceError[] = [];
    let maxRetryMs: number | null = null;

    for (const outcome of settled) {
      if (outcome.status === "rejected") {
        const msg =
          outcome.reason instanceof Error
            ? outcome.reason.message
            : String(outcome.reason);
        errors.push(this.makeError(ctx, "UNKNOWN_ERROR", msg));
        continue;
      }

      const item = outcome.value;
      if (item.haltInstanceError) {
        return {
          sourceId: this.id,
          sourceKind: this.kind,
          accounts: [],
          ...(item.haltInstanceError.httpStatus === 401 ||
          item.haltInstanceError.httpStatus === 403
            ? {
                managementAuthRejected: {
                  httpStatus: item.haltInstanceError.httpStatus,
                  keyHash: this.authKeyHash,
                },
              }
            : {}),
          errors: [item.haltInstanceError],
        };
      }

      if (item.retryMs !== null) {
        maxRetryMs = maxRetryMs === null ? item.retryMs : Math.max(maxRetryMs, item.retryMs);
      }
      if (item.account) {
        accounts.push(item.account);
      }
    }

    return {
      sourceId: this.id,
      sourceKind: this.kind,
      accounts,
      errors,
      ...(routing ? { routing } : {}),
      ...(maxRetryMs !== null
        ? { retryAfterAt: new Date(maxRetryMs).toISOString() }
        : {}),
    };
  }

  private async unwrapQuotaResponse(
    ctx: QuotaSourceContext,
    res: Response,
    accountId: string,
    maskedLabel: string,
    file: RawAuthFile,
  ): Promise<UnwrappedFetchOutcome> {
    const rawText = await res.text().catch(() => "");

    // Isolate management-level 401/403 vs per-account 401/403/426
    if (res.status === 401 || res.status === 403) {
      if (isManagementAuthErrorBody(rawText)) {
        return {
          kind: "halt",
          error: this.makeError(
            ctx,
            "AUTH_FAILED",
            `CLIProxyAPI management authentication rejected (HTTP ${res.status})`,
            { httpStatus: res.status },
          ),
        };
      }
      return {
        kind: "account_error",
        retryMs: null,
        terminal: true,
        account: {
          id: accountId,
          sourceId: this.id,
          sourceKind: this.kind,
          provider: file.provider,
          label: maskedLabel,
          rawLabel: file.rawLabel,
          status: "AUTH_DEAD",
          remainingPct: null,
          resetAt: null,
          buckets: [],
          error: this.makeError(
            ctx,
            "AUTH_FAILED",
            `Account auth rejected (HTTP ${res.status})`,
            { httpStatus: res.status },
          ),
        },
      };
    }

    if (res.status === 426) {
      return {
        kind: "account_error",
        retryMs: null,
        terminal: true,
        account: {
          id: accountId,
          sourceId: this.id,
          sourceKind: this.kind,
          provider: file.provider,
          label: maskedLabel,
          rawLabel: file.rawLabel,
          status: "AUTH_DEAD",
          remainingPct: null,
          resetAt: null,
          buckets: [],
          error: this.makeError(
            ctx,
            "AUTH_FAILED",
            "Account requires upgrade/re-authentication (HTTP 426)",
            { httpStatus: 426 },
          ),
        },
      };
    }

    if (res.status === 429) {
      const retryMs = resolveRateLimitRetryMs(
        res.headers.get("retry-after"),
        ctx.now(),
        ctx.cooldownSeconds,
      );
      const retryAfterAt = new Date(retryMs).toISOString();
      return {
        kind: "account_error",
        retryMs,
        terminal: true,
        account: {
          id: accountId,
          sourceId: this.id,
          sourceKind: this.kind,
          provider: file.provider,
          label: maskedLabel,
          rawLabel: file.rawLabel,
          status: "RATE_LIMITED",
          remainingPct: null,
          resetAt: retryAfterAt,
          buckets: [],
          error: this.makeError(
            ctx,
            "RATE_LIMITED",
            "Account quota endpoint rate-limited (HTTP 429)",
            { httpStatus: 429, retryAfterAt },
          ),
        },
      };
    }

    if (!res.ok) {
      return {
        kind: "account_error",
        retryMs: null,
        terminal: false,
        account: {
          id: accountId,
          sourceId: this.id,
          sourceKind: this.kind,
          provider: file.provider,
          label: maskedLabel,
          rawLabel: file.rawLabel,
          status: "ERR",
          remainingPct: null,
          resetAt: null,
          buckets: [],
          error: this.makeError(
            ctx,
            "HTTP_ERROR",
            `Account quota endpoint returned HTTP ${res.status}`,
            { httpStatus: res.status },
          ),
        },
      };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return {
        kind: "account_error",
        retryMs: null,
        terminal: false,
        account: {
          id: accountId,
          sourceId: this.id,
          sourceKind: this.kind,
          provider: file.provider,
          label: maskedLabel,
          rawLabel: file.rawLabel,
          status: "ERR",
          remainingPct: null,
          resetAt: null,
          buckets: [],
          error: this.makeError(
            ctx,
            "INVALID_RESPONSE",
            "Account quota endpoint returned invalid JSON",
          ),
        },
      };
    }

    // Check wrapped upstream status (e.g. from /v0/management/api-call or wrapped /quota/fetch)
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      const upstreamStatus = toFiniteNumber(
        rec.status_code ?? rec.statusCode ?? rec.upstream_status,
      );

      if (upstreamStatus === 401 || upstreamStatus === 403 || upstreamStatus === 426) {
        return {
          kind: "account_error",
          retryMs: null,
          terminal: true,
          account: {
            id: accountId,
            sourceId: this.id,
            sourceKind: this.kind,
            provider: file.provider,
            label: maskedLabel,
            rawLabel: file.rawLabel,
            status: "AUTH_DEAD",
            remainingPct: null,
            resetAt: null,
            buckets: [],
            error: this.makeError(
              ctx,
              "AUTH_FAILED",
              `Upstream provider rejected account credentials (HTTP ${upstreamStatus})`,
              { httpStatus: upstreamStatus },
            ),
          },
        };
      }

      if (upstreamStatus === 429) {
        const retryHeader =
          typeof rec.retry_after === "string" || typeof rec.retry_after === "number"
            ? String(rec.retry_after)
            : (extractHeaderValue(rec.header ?? rec.headers, "retry-after") ?? null);
        const retryMs = resolveRateLimitRetryMs(
          retryHeader,
          ctx.now(),
          ctx.cooldownSeconds,
        );
        const retryAfterAt = new Date(retryMs).toISOString();
        return {
          kind: "account_error",
          retryMs,
          terminal: true,
          account: {
            id: accountId,
            sourceId: this.id,
            sourceKind: this.kind,
            provider: file.provider,
            label: maskedLabel,
            rawLabel: file.rawLabel,
            status: "RATE_LIMITED",
            remainingPct: null,
            resetAt: retryAfterAt,
            buckets: [],
            error: this.makeError(
              ctx,
              "RATE_LIMITED",
              "Upstream provider rate-limited account (HTTP 429)",
              { httpStatus: 429, retryAfterAt },
            ),
          },
        };
      }

      if (upstreamStatus !== null && upstreamStatus >= 400) {
        return {
          kind: "account_error",
          retryMs: null,
          terminal: false,
          account: {
            id: accountId,
            sourceId: this.id,
            sourceKind: this.kind,
            provider: file.provider,
            label: maskedLabel,
            rawLabel: file.rawLabel,
            status: "ERR",
            remainingPct: null,
            resetAt: null,
            buckets: [],
            error: this.makeError(
              ctx,
              "HTTP_ERROR",
              `Upstream provider returned HTTP ${upstreamStatus}`,
              { httpStatus: upstreamStatus },
            ),
          },
        };
      }

      // Unwrap api-call { status_code: 200, body: "..." } or { body: { ... } } or { data: { ... } }
      if (typeof rec.body === "string") {
        try {
          parsed = JSON.parse(rec.body);
        } catch {
          return {
            kind: "account_error",
            retryMs: null,
            terminal: false,
            account: {
              id: accountId,
              sourceId: this.id,
              sourceKind: this.kind,
              provider: file.provider,
              label: maskedLabel,
              rawLabel: file.rawLabel,
              status: "ERR",
              remainingPct: null,
              resetAt: null,
              buckets: [],
              error: this.makeError(
                ctx,
                "INVALID_RESPONSE",
                "Upstream api-call body is not valid JSON",
              ),
            },
          };
        }
      } else if (
        rec.body &&
        typeof rec.body === "object" &&
        !Array.isArray(rec.body)
      ) {
        parsed = rec.body;
      } else if (
        rec.data &&
        typeof rec.data === "object" &&
        !Array.isArray(rec.data)
      ) {
        parsed = rec.data;
      }
    }

    return { kind: "ok", payload: parsed };
  }

  private async executeApiCall(
    ctx: QuotaSourceContext,
    jsonHeaders: Record<string, string>,
    payload: Record<string, unknown>,
    accountId: string,
    maskedLabel: string,
    file: RawAuthFile,
  ): Promise<UnwrappedFetchOutcome> {
    let res: Response;
    try {
      res = await ctx.fetchImpl(`${this.baseUrl}/v0/management/api-call`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(ctx.timeoutMs),
      });
    } catch (err) {
      const code = isAbortTimeout(err) ? "TIMEOUT" : "UNREACHABLE";
      const detail = err instanceof Error ? err.message : String(err);
      return {
        kind: "account_error",
        retryMs: null,
        terminal: false,
        account: {
          id: accountId,
          sourceId: this.id,
          sourceKind: this.kind,
          provider: file.provider,
          label: maskedLabel,
          rawLabel: file.rawLabel,
          status: "ERR",
          remainingPct: null,
          resetAt: null,
          buckets: [],
          error: this.makeError(
            ctx,
            code,
            `Account quota request failed: ${detail}`,
          ),
        },
      };
    }

    return this.unwrapQuotaResponse(ctx, res, accountId, maskedLabel, file);
  }

  private async fetchAntigravityViaApiCall(
    ctx: QuotaSourceContext,
    jsonHeaders: Record<string, string>,
    accountId: string,
    maskedLabel: string,
    file: RawAuthFile,
  ): Promise<UnwrappedFetchOutcome> {
    // Query daily-cloudcode-pa FIRST (returns real metered quota; cloudcode-pa returns 1.0 placeholders)
    const dailyOutcome = await this.executeApiCall(
      ctx,
      jsonHeaders,
      buildAntigravityApiCallPayload(
        file.authIndex,
        ANTIGRAVITY_DAILY_QUOTA_URL,
        file.projectId,
      ),
      accountId,
      maskedLabel,
      file,
    );

    if (dailyOutcome.kind === "halt") {
      return dailyOutcome;
    }
    if (dailyOutcome.kind === "account_error" && dailyOutcome.terminal) {
      return dailyOutcome;
    }

    if (dailyOutcome.kind === "ok") {
      const dailyParsed = parseQuotaPayload(dailyOutcome.payload, {
        provider: file.provider,
        nowMs: ctx.now(),
        warnThresholdPct: ctx.warnThresholdPct,
      });
      if (hasCompleteAntigravityGroups(dailyParsed.groups)) {
        return dailyOutcome;
      }
    }

    // Fallback to cloudcode-pa ONLY when daily failed or omitted a group (e.g. missing Gemini)
    const prodOutcome = await this.executeApiCall(
      ctx,
      jsonHeaders,
      buildAntigravityApiCallPayload(
        file.authIndex,
        ANTIGRAVITY_PROD_QUOTA_URL,
        file.projectId,
      ),
      accountId,
      maskedLabel,
      file,
    );

    if (prodOutcome.kind === "halt") {
      return prodOutcome;
    }

    if (dailyOutcome.kind === "ok" && prodOutcome.kind === "ok") {
      // daily ALWAYS takes precedence so cloudcode-pa 1.0 placeholders never overwrite real readings
      return {
        kind: "ok",
        payload: mergeAntigravityPayloads(dailyOutcome.payload, prodOutcome.payload),
      };
    }
    if (dailyOutcome.kind === "ok") {
      return dailyOutcome;
    }
    if (prodOutcome.kind === "ok") {
      return prodOutcome;
    }
    if (prodOutcome.kind === "account_error" && prodOutcome.terminal) {
      return prodOutcome;
    }
    return dailyOutcome;
  }

  private async fetchAccountQuota(
    ctx: QuotaSourceContext,
    file: RawAuthFile,
    providerIndex: number,
    initialFallback: boolean,
  ): Promise<{
    account: InternalAccountQuota | null;
    haltInstanceError?: SourceError;
    retryMs: number | null;
  }> {
    const accountId = `${this.id}:${file.provider}:${String(file.authIndex)}`;
    const maskedLabel = maskLabel(file.rawLabel, file.provider, providerIndex);
    const jsonHeaders = this.buildHeaders(true);

    const runApiCallPath = (): Promise<UnwrappedFetchOutcome> =>
      file.provider === "antigravity"
        ? this.fetchAntigravityViaApiCall(
            ctx,
            jsonHeaders,
            accountId,
            maskedLabel,
            file,
          )
        : this.executeApiCall(
            ctx,
            jsonHeaders,
            buildFallbackApiCallPayload(file),
            accountId,
            maskedLabel,
            file,
          );

    let outcome: UnwrappedFetchOutcome;
    if (initialFallback) {
      outcome = await runApiCallPath();
    } else {
      let primaryRes: Response;
      try {
        primaryRes = await ctx.fetchImpl(`${this.baseUrl}/v0/management/quota/fetch`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ auth_index: file.authIndex }),
          signal: AbortSignal.timeout(ctx.timeoutMs),
        });
      } catch (err) {
        const code = isAbortTimeout(err) ? "TIMEOUT" : "UNREACHABLE";
        const detail = err instanceof Error ? err.message : String(err);
        return {
          retryMs: null,
          account: {
            id: accountId,
            sourceId: this.id,
            sourceKind: this.kind,
            provider: file.provider,
            label: maskedLabel,
            rawLabel: file.rawLabel,
            status: "ERR",
            remainingPct: null,
            resetAt: null,
            buckets: [],
            error: this.makeError(
              ctx,
              code,
              `Account quota request failed: ${detail}`,
            ),
          },
        };
      }

      if (primaryRes.status === 404 || primaryRes.status === 501) {
        outcome = await runApiCallPath();
      } else {
        outcome = await this.unwrapQuotaResponse(
          ctx,
          primaryRes,
          accountId,
          maskedLabel,
          file,
        );
      }
    }

    if (outcome.kind === "halt") {
      return {
        retryMs: null,
        account: null,
        haltInstanceError: outcome.error,
      };
    }

    if (outcome.kind === "account_error") {
      return {
        retryMs: outcome.retryMs,
        account: outcome.account,
      };
    }

    const {
      groups,
      buckets,
      remainingPct,
      effectiveRemainingPct,
      bottleneckWindow,
      resetAt,
    } = parseQuotaPayload(outcome.payload, {
      provider: file.provider,
      nowMs: ctx.now(),
      warnThresholdPct: ctx.warnThresholdPct,
    });

    let status: AccountStatus;
    if (effectiveRemainingPct === null) {
      status = "UNKNOWN";
    } else if (effectiveRemainingPct <= 0) {
      status = "EXHAUSTED";
    } else if (effectiveRemainingPct < ctx.warnThresholdPct) {
      status = "WARN";
    } else {
      status = "OK";
    }

    return {
      retryMs: null,
      account: {
        id: accountId,
        sourceId: this.id,
        sourceKind: this.kind,
        provider: file.provider,
        label: maskedLabel,
        rawLabel: file.rawLabel,
        status,
        remainingPct,
        effectiveRemainingPct,
        bottleneckWindow,
        resetAt,
        buckets,
        groups,
        ...(file.isActiveHint ? { isActiveDraining: true } : {}),
        ...(file.lastActiveAt ? { lastActiveAt: file.lastActiveAt } : {}),
        ...(file.activeModel ? { activeModel: file.activeModel } : {}),
        ...(file.recentRequests10m !== undefined
          ? { recentRequests10m: file.recentRequests10m }
          : {}),
        ...(file.recentRequests1h !== undefined
          ? { recentRequests1h: file.recentRequests1h }
          : {}),
        ...(file.cooldowns.length > 0 ? { cooldowns: file.cooldowns } : {}),
      },
    };
  }
}

export function createCliProxyApiSources(
  configs: CliProxyApiSourceConfig[],
): CliProxyApiSource[] {
  return configs
    .filter((c) => c.enabled !== false && c.url.trim() !== "")
    .map((c, idx) => new CliProxyApiSource(c, idx));
}
