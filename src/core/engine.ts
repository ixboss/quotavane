import {
  acquireLock,
  isWithinCooldown,
  readCache,
  writeCacheAtomic,
  type CacheEnvelope,
} from "./cache.js";
import {
  collectSecrets,
  createSecretRedactor,
  getAppPaths,
  loadConfig,
} from "./config.js";
import { createCliProxyApiSources } from "./sources/cliproxyapi.js";
import { DeepSeekSource } from "./sources/deepseek.js";
import { OpenRouterSource } from "./sources/openrouter.js";
import {
  EXTERNAL_TIMEOUT_MS,
  LOCAL_TIMEOUT_MS,
  SCHEMA_VERSION,
  type AccountQuota,
  type HealthLevel,
  type InternalAccountQuota,
  type QuotaPool,
  type QuotaSnapshot,
  type QuotaSource,
  type QvaneConfig,
  type SourceError,
  type SourceKind,
} from "./types.js";

export interface EngineOptions {
  config?: QvaneConfig;
  configFile?: string;
  cacheFile?: string;
  lockFile?: string;
  env?: NodeJS.ProcessEnv;
  sources?: QuotaSource[];
  refresh?: boolean;
  reveal?: boolean;
  now?: () => number;
  fetchImpl?: typeof fetch;
  staleLockMs?: number;
}

export interface StatuslineResult {
  snapshot: QuotaSnapshot | null;
  stale: boolean;
}

export function buildSourcesFromConfig(config: QvaneConfig): QuotaSource[] {
  const sources: QuotaSource[] = [];
  sources.push(...createCliProxyApiSources(config.sources.cliproxyapi));

  if (
    config.sources.openrouter &&
    config.sources.openrouter.enabled !== false &&
    config.sources.openrouter.apiKey?.trim()
  ) {
    sources.push(new OpenRouterSource(config.sources.openrouter));
  }

  if (
    config.sources.deepseek &&
    config.sources.deepseek.enabled !== false &&
    config.sources.deepseek.apiKey?.trim()
  ) {
    sources.push(new DeepSeekSource(config.sources.deepseek));
  }

  return sources;
}

export function getHealthExitCode(health: HealthLevel): 0 | 1 | 2 {
  switch (health) {
    case "ok":
      return 0;
    case "warn":
      return 1;
    case "dead":
    case "error":
      return 2;
  }
}

function formatMoney(amount: number, currency?: string): string {
  const cur = (currency || "USD").toUpperCase();
  const formatted = amount.toFixed(2);
  if (cur === "USD") {
    return `$${formatted}`;
  }
  if (cur === "CNY") {
    return `¥${formatted}`;
  }
  if (cur === "EUR") {
    return `€${formatted}`;
  }
  return `${formatted} ${cur}`;
}

function derivePoolSummaryNote(accounts: AccountQuota[]): string | undefined {
  // Useful for balance-based providers (DeepSeek, OpenRouter)
  const buckets = accounts.flatMap((a) => a.buckets);
  const moneyBuckets = buckets.filter(
    (b) => (b.unit === "usd" || b.unit === "credits") && b.remaining !== null,
  );
  if (moneyBuckets.length === 0) {
    // Check OpenRouter unlimited key with usage only
    const usageBucket = buckets.find(
      (b) => b.unit === "usd" && b.used !== null && b.limit === null,
    );
    if (usageBucket && usageBucket.used !== null) {
      return `${formatMoney(usageBucket.used, usageBucket.currency)} used`;
    }
    return undefined;
  }
  const primary =
    moneyBuckets.find((b) => b.currency === "USD") ?? moneyBuckets[0];
  if (!primary || primary.remaining === null) {
    return undefined;
  }
  if (primary.limit !== null && primary.unit === "usd") {
    return `${formatMoney(primary.remaining, primary.currency)}/${formatMoney(primary.limit, primary.currency)}`;
  }
  return `${formatMoney(primary.remaining, primary.currency)} ${primary.currency || "USD"}`.trim();
}

export function aggregatePools(
  accounts: AccountQuota[],
  warnThresholdPct: number,
): QuotaPool[] {
  const byProvider = new Map<string, AccountQuota[]>();
  for (const acc of accounts) {
    const key = acc.provider.toLowerCase();
    const list = byProvider.get(key) ?? [];
    list.push(acc);
    byProvider.set(key, list);
  }

  const pools: QuotaPool[] = [];
  for (const [provider, group] of byProvider.entries()) {
    const sourceKinds = [...new Set(group.map((a) => a.sourceKind))] as SourceKind[];
    const totalAccounts = group.length;
    let healthyAccounts = 0;
    let warnAccounts = 0;
    let deadAccounts = 0;
    let errorAccounts = 0;

    for (const acc of group) {
      switch (acc.status) {
        case "OK":
          healthyAccounts++;
          break;
        case "WARN":
        case "EXHAUSTED":
        case "RATE_LIMITED":
          warnAccounts++;
          break;
        case "AUTH_DEAD":
          deadAccounts++;
          break;
        case "ERR":
        case "UNKNOWN":
          errorAccounts++;
          break;
      }
    }

    const numericPcts = group
      .map((a) => a.remainingPct)
      .filter((v): v is number => v !== null && Number.isFinite(v));

    const aggregateRemainingPct =
      numericPcts.length > 0
        ? Math.round(
            (numericPcts.reduce((sum, v) => sum + v, 0) / numericPcts.length) *
              10,
          ) / 10
        : null;

    const resetDates = group
      .map((a) => a.resetAt)
      .filter((v): v is string => v !== null && Number.isFinite(Date.parse(v)))
      .sort((a, b) => Date.parse(a) - Date.parse(b));
    const soonestResetAt = resetDates[0] ?? null;

    let health: HealthLevel;
    if (deadAccounts > 0) {
      health = "dead";
    } else if (errorAccounts > 0 && healthyAccounts === 0 && warnAccounts === 0) {
      health = "error";
    } else if (
      warnAccounts > 0 ||
      errorAccounts > 0 ||
      (aggregateRemainingPct !== null && aggregateRemainingPct < warnThresholdPct)
    ) {
      health = "warn";
    } else {
      health = "ok";
    }

    const summaryNote = derivePoolSummaryNote(group);

    pools.push({
      provider,
      sourceKinds,
      totalAccounts,
      healthyAccounts,
      warnAccounts,
      deadAccounts,
      errorAccounts,
      aggregateRemainingPct,
      soonestResetAt,
      health,
      ...(summaryNote ? { summaryNote } : {}),
      accounts: group,
    });
  }

  pools.sort((a, b) => a.provider.localeCompare(b.provider));
  return pools;
}

export function computeOverallHealth(
  pools: QuotaPool[],
  errors: SourceError[],
): HealthLevel {
  if (
    pools.some((p) => p.deadAccounts > 0 || p.health === "dead") ||
    errors.some((e) => e.code === "AUTH_FAILED")
  ) {
    return "dead";
  }
  if (
    pools.some((p) => p.health === "error") ||
    errors.some((e) => e.code !== "RATE_LIMITED")
  ) {
    return "error";
  }
  if (
    pools.some((p) => p.health === "warn") ||
    errors.some((e) => e.code === "RATE_LIMITED")
  ) {
    return "warn";
  }
  return "ok";
}

function formatCompactReset(iso: string | null, nowMs: number): string {
  if (!iso) {
    return "";
  }
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) {
    return "";
  }
  const diffSec = Math.max(0, Math.floor((targetMs - nowMs) / 1000));
  if (diffSec < 60) {
    return " rst <1m";
  }
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) {
    return ` rst ${mins}m`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) {
    return remMins > 0 ? ` rst ${hours}h${remMins}m` : ` rst ${hours}h`;
  }
  const days = Math.floor(hours / 24);
  return ` rst ${days}d`;
}

export function buildShortText(
  pools: QuotaPool[],
  errors: SourceError[],
  health: HealthLevel,
  nowMs: number,
): string {
  const lines: string[] = [];
  const totalDead = pools.reduce((acc, p) => acc + p.deadAccounts, 0);
  const headerTag =
    health === "ok"
      ? "OK"
      : health === "warn"
        ? "WARN"
        : totalDead > 0
          ? `${totalDead} DEAD`
          : health.toUpperCase();
  lines.push(`QuotaVane: ${headerTag}`);

  if (pools.length === 0 && errors.length > 0) {
    const firstErr = errors[0]!;
    lines.push(`${firstErr.sourceId}: ${firstErr.code}`);
    if (firstErr.hint) {
      lines.push(firstErr.hint.slice(0, 72));
    }
    return lines.slice(0, 4).join("\n");
  }

  const maxPoolLines = pools.length > 3 ? 2 : 3;
  for (const pool of pools.slice(0, maxPoolLines)) {
    const metric =
      pool.aggregateRemainingPct !== null
        ? `${Math.round(pool.aggregateRemainingPct)}%`
        : pool.summaryNote ?? (pool.deadAccounts > 0 ? "DEAD" : "N/A");
    const counts =
      pool.totalAccounts > 1
        ? ` (${pool.healthyAccounts}/${pool.totalAccounts}${pool.deadAccounts > 0 ? `, ${pool.deadAccounts} dead` : ""})`
        : pool.deadAccounts > 0
          ? " (dead)"
          : "";
    const rst = formatCompactReset(pool.soonestResetAt, nowMs);
    lines.push(`${pool.provider}: ${metric}${counts}${rst}`);
  }

  if (pools.length > maxPoolLines) {
    const rest = pools.slice(maxPoolLines);
    const restSummary = rest
      .map((p) => {
        const m =
          p.aggregateRemainingPct !== null
            ? `${Math.round(p.aggregateRemainingPct)}%`
            : p.summaryNote ?? "N/A";
        return `${p.provider}:${m}`;
      })
      .join(" ");
    lines.push(restSummary.slice(0, 72));
  } else if (errors.length > 0 && lines.length < 4) {
    const firstErr = errors[0]!;
    lines.push(`err: ${firstErr.sourceId} ${firstErr.code}`);
  }

  return lines.slice(0, 4).join("\n");
}

function projectSnapshot(
  snapshot: QuotaSnapshot,
  rawLabels: Record<string, string>,
  reveal: boolean,
  meta: { fromCache: boolean; stale: boolean; nowMs: number },
): QuotaSnapshot {
  const pools: QuotaPool[] = snapshot.pools.map((pool) => ({
    ...pool,
    accounts: pool.accounts.map((acc) => ({
      ...acc,
      label: reveal && rawLabels[acc.id] ? rawLabels[acc.id]! : acc.label,
    })),
  }));

  return {
    ...snapshot,
    generatedAt: new Date(meta.nowMs).toISOString(),
    fromCache: meta.fromCache,
    stale: meta.stale,
    pools,
  };
}

function stripRawLabel(acc: InternalAccountQuota): AccountQuota {
  const { rawLabel: _omitted, ...publicAcc } = acc;
  return publicAcc;
}

export async function getQuotaSnapshot(
  options?: EngineOptions,
): Promise<QuotaSnapshot> {
  const env = options?.env ?? process.env;
  const now = options?.now ?? Date.now;
  const fetchImpl = options?.fetchImpl ?? globalThis.fetch;
  const reveal = Boolean(options?.reveal);
  const refresh = Boolean(options?.refresh);

  const paths = getAppPaths(env);
  const cacheFile = options?.cacheFile ?? paths.cacheFile;
  const lockFile = options?.lockFile ?? paths.lockFile;
  const config =
    options?.config ??
    loadConfig({ configFile: options?.configFile ?? paths.configFile, env });

  const redact = createSecretRedactor(collectSecrets(config, env));
  const sources = options?.sources ?? buildSourcesFromConfig(config);

  // Fast path: cooldown cache hit without taking lock or hitting network
  const initialCache = readCache(cacheFile);
  if (
    !refresh &&
    initialCache.snapshot &&
    isWithinCooldown(initialCache.snapshot, config.cooldownSeconds, now())
  ) {
    return projectSnapshot(initialCache.snapshot, initialCache.rawLabels, reveal, {
      fromCache: true,
      stale: false,
      nowMs: now(),
    });
  }

  const lock = await acquireLock(lockFile, {
    now,
    staleMs: options?.staleLockMs,
  });

  if (!lock) {
    if (initialCache.snapshot) {
      return projectSnapshot(
        initialCache.snapshot,
        initialCache.rawLabels,
        reveal,
        {
          fromCache: true,
          stale: true,
          nowMs: now(),
        },
      );
    }
    const nowIso = new Date(now()).toISOString();
    const err: SourceError = {
      sourceId: "cache",
      sourceKind: "cliproxyapi",
      code: "TIMEOUT",
      message: "Another QuotaVane refresh is currently in progress",
    };
    return {
      schemaVersion: SCHEMA_VERSION,
      generatedAt: nowIso,
      fetchedAt: nowIso,
      fromCache: false,
      stale: true,
      health: "error",
      pools: [],
      errors: [err],
      shortText: buildShortText([], [err], "error", now()),
    };
  }

  try {
    // Double-check cache after acquiring lock
    const latestCache = readCache(cacheFile);
    const nowMs = now();
    if (
      !refresh &&
      latestCache.snapshot &&
      isWithinCooldown(latestCache.snapshot, config.cooldownSeconds, nowMs)
    ) {
      return projectSnapshot(latestCache.snapshot, latestCache.rawLabels, reveal, {
        fromCache: true,
        stale: false,
        nowMs,
      });
    }

    // Prune expired Retry-After entries and partition sources
    const nextRetryAfter: Record<string, number> = {};
    for (const [srcId, deadline] of Object.entries(
      latestCache.retryAfterBySource,
    )) {
      if (deadline > nowMs) {
        nextRetryAfter[srcId] = deadline;
      }
    }

    const activeSources: QuotaSource[] = [];
    const blockedErrors: SourceError[] = [];
    const preservedAccounts: InternalAccountQuota[] = [];

    const cachedAccountsBySource = new Map<string, AccountQuota[]>();
    if (latestCache.snapshot) {
      for (const pool of latestCache.snapshot.pools) {
        for (const acc of pool.accounts) {
          const list = cachedAccountsBySource.get(acc.sourceId) ?? [];
          list.push(acc);
          cachedAccountsBySource.set(acc.sourceId, list);
        }
      }
    }

    for (const src of sources) {
      const deadline = nextRetryAfter[src.id];
      if (deadline && deadline > nowMs) {
        const isoDeadline = new Date(deadline).toISOString();
        blockedErrors.push({
          sourceId: src.id,
          sourceKind: src.kind,
          code: "RATE_LIMITED",
          httpStatus: 429,
          retryAfterAt: isoDeadline,
          message: `Server Retry-After circuit breaker active for ${src.id} until ${isoDeadline} (--refresh cannot bypass)`,
        });
        const prev = cachedAccountsBySource.get(src.id) ?? [];
        for (const acc of prev) {
          preservedAccounts.push({
            ...acc,
            rawLabel: latestCache.rawLabels[acc.id] ?? acc.label,
          });
        }
      } else {
        activeSources.push(src);
      }
    }

    const settled = await Promise.allSettled(
      activeSources.map((src) =>
        src.fetchQuota({
          redact,
          timeoutMs: src.isLocal ? LOCAL_TIMEOUT_MS : EXTERNAL_TIMEOUT_MS,
          warnThresholdPct: config.warnThresholdPct,
          now,
          fetchImpl,
        }),
      ),
    );

    const allInternalAccounts: InternalAccountQuota[] = [...preservedAccounts];
    const allErrors: SourceError[] = [...blockedErrors];

    for (let i = 0; i < settled.length; i++) {
      const outcome = settled[i]!;
      const src = activeSources[i]!;
      if (outcome.status === "rejected") {
        const msg =
          outcome.reason instanceof Error
            ? outcome.reason.message
            : String(outcome.reason);
        allErrors.push({
          sourceId: src.id,
          sourceKind: src.kind,
          code: "UNKNOWN_ERROR",
          message: redact(msg),
        });
        continue;
      }

      const result = outcome.value;
      allInternalAccounts.push(...result.accounts);
      allErrors.push(...result.errors);

      if (result.retryAfterAt) {
        const retryMs = Date.parse(result.retryAfterAt);
        if (Number.isFinite(retryMs) && retryMs > now()) {
          nextRetryAfter[src.id] = retryMs;
        }
      }
    }

    const rawLabels: Record<string, string> = {};
    const publicAccounts: AccountQuota[] = [];
    for (const acc of allInternalAccounts) {
      rawLabels[acc.id] = acc.rawLabel;
      publicAccounts.push(stripRawLabel(acc));
    }

    const fetchedAtMs = now();
    const fetchedAtIso = new Date(fetchedAtMs).toISOString();
    const pools = aggregatePools(publicAccounts, config.warnThresholdPct);
    const health = computeOverallHealth(pools, allErrors);
    const shortText = buildShortText(pools, allErrors, health, fetchedAtMs);

    const maskedSnapshot: QuotaSnapshot = {
      schemaVersion: SCHEMA_VERSION,
      generatedAt: fetchedAtIso,
      fetchedAt: fetchedAtIso,
      fromCache: false,
      stale: false,
      health,
      pools,
      errors: allErrors,
      shortText,
    };

    const nextEnvelope: CacheEnvelope = {
      cacheVersion: 1,
      snapshot: maskedSnapshot,
      rawLabels,
      retryAfterBySource: nextRetryAfter,
    };
    writeCacheAtomic(cacheFile, nextEnvelope);

    return projectSnapshot(maskedSnapshot, rawLabels, reveal, {
      fromCache: false,
      stale: false,
      nowMs: fetchedAtMs,
    });
  } finally {
    lock.release();
  }
}

export function getStatuslineSnapshot(options?: {
  config?: QvaneConfig;
  configFile?: string;
  cacheFile?: string;
  env?: NodeJS.ProcessEnv;
  reveal?: boolean;
  now?: () => number;
}): StatuslineResult {
  const env = options?.env ?? process.env;
  const now = options?.now ?? Date.now;
  const paths = getAppPaths(env);
  const cacheFile = options?.cacheFile ?? paths.cacheFile;

  let cooldownSeconds = 90;
  try {
    const config =
      options?.config ??
      loadConfig({ configFile: options?.configFile ?? paths.configFile, env });
    cooldownSeconds = config.cooldownSeconds;
  } catch {
    // Statusline must never crash on config error; fall back to default cooldown
  }

  const envelope = readCache(cacheFile);
  const nowMs = now();
  if (!envelope.snapshot) {
    return { snapshot: null, stale: true };
  }

  const stale = !isWithinCooldown(envelope.snapshot, cooldownSeconds, nowMs);
  return {
    snapshot: projectSnapshot(
      envelope.snapshot,
      envelope.rawLabels,
      Boolean(options?.reveal),
      {
        fromCache: true,
        stale,
        nowMs,
      },
    ),
    stale,
  };
}
