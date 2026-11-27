import {
  acquireLock,
  isAuthLatched,
  isWithinCooldown,
  readCache,
  writeCacheAtomic,
  type AuthLatchEntry,
  type BurnBaselineEntry,
  type CacheEnvelope,
} from "./cache.js";
import {
  collectSecrets,
  createSecretRedactor,
  disambiguateAccountLabels,
  getAppPaths,
  loadConfig,
} from "./config.js";
import {
  createCliProxyApiSources,
  inferModelGroup,
} from "./sources/cliproxyapi.js";
import { DeepSeekSource } from "./sources/deepseek.js";
import { OpenRouterSource } from "./sources/openrouter.js";
import {
  EXTERNAL_TIMEOUT_MS,
  LOCAL_TIMEOUT_MS,
  SCHEMA_VERSION,
  type AccountQuota,
  type AccountStatus,
  type ActiveUsage,
  type HealthLevel,
  type InternalAccountQuota,
  type ModelGroup,
  type QuotaPool,
  type QuotaSnapshot,
  type QuotaSource,
  type QvaneConfig,
  type RoutingInfo,
  type SourceError,
  type SourceKind,
  type StaggerOptions,
  type WindowSummary,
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
  stagger?: StaggerOptions;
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

export interface AccountHealthCounts {
  total: number;
  reachable: number;
  low: number;
  dead: number;
  authDead: number;
  error: number;
}

export function accountSortTier(acc: {
  status: AccountStatus;
  isActiveDraining?: boolean;
}): number {
  if (acc.status === "AUTH_DEAD") {
    return 0;
  }
  if (acc.status === "ERR" || acc.status === "UNKNOWN") {
    return 1;
  }
  if (acc.status === "DISABLED") {
    return 4;
  }
  if (acc.isActiveDraining === true) {
    return 2;
  }
  return 3;
}

export function compareAccountPriority(
  a: {
    status: AccountStatus;
    isActiveDraining?: boolean;
    recentRequests10m?: number;
  },
  b: {
    status: AccountStatus;
    isActiveDraining?: boolean;
    recentRequests10m?: number;
  },
): number {
  const tierDiff = accountSortTier(a) - accountSortTier(b);
  if (tierDiff !== 0) {
    return tierDiff;
  }
  if (a.isActiveDraining === true && b.isActiveDraining === true) {
    const reqDiff = (b.recentRequests10m ?? 0) - (a.recentRequests10m ?? 0);
    if (reqDiff !== 0) {
      return reqDiff;
    }
  }
  return 0;
}

export function summarizeAccountHealth(pools: QuotaPool[]): AccountHealthCounts {
  const byId = new Map<
    string,
    { hasAuthDead: boolean; hasError: boolean; hasLow: boolean }
  >();

  for (const pool of pools) {
    for (const acc of pool.accounts) {
      if (acc.status === "DISABLED" || acc.disabled === true) {
        continue;
      }
      const entry = byId.get(acc.id) ?? {
        hasAuthDead: false,
        hasError: false,
        hasLow: false,
      };
      if (acc.status === "AUTH_DEAD") {
        entry.hasAuthDead = true;
      } else if (acc.status === "ERR" || acc.status === "UNKNOWN") {
        entry.hasError = true;
      } else if (
        acc.status === "WARN" ||
        acc.status === "EXHAUSTED" ||
        acc.status === "RATE_LIMITED"
      ) {
        entry.hasLow = true;
      }
      byId.set(acc.id, entry);
    }
  }

  let reachable = 0;
  let low = 0;
  let dead = 0;
  let authDead = 0;
  let error = 0;

  for (const state of byId.values()) {
    if (state.hasAuthDead) {
      authDead++;
      dead++;
    } else if (state.hasError) {
      error++;
      dead++;
    } else {
      reachable++;
      if (state.hasLow) {
        low++;
      }
    }
  }

  return {
    total: byId.size,
    reachable,
    low,
    dead,
    authDead,
    error,
  };
}

export function formatLogicalHealthSummary(
  counts: AccountHealthCounts,
  fallbackHealth: HealthLevel,
  separator = " · ",
): string {
  if (counts.total === 0) {
    switch (fallbackHealth) {
      case "ok":
        return "OK";
      case "warn":
        return "WARN";
      case "dead":
        return "DEAD";
      case "error":
        return "ERR";
    }
  }

  const parts: string[] = [`${counts.reachable}/${counts.total} OK`];
  if (counts.dead > 0) {
    parts.push(`${counts.dead} DEAD`);
  }
  if (counts.low > 0) {
    parts.push(`${counts.low} LOW`);
  }
  return parts.join(separator);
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

function windowOrderRank(windowName: string): number {
  switch (windowName) {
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
}

function windowSeverityRank(windowName: string | null | undefined): number {
  switch (windowName) {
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

function normalizeAccountGroups(
  acc: AccountQuota,
  warnThresholdPct: number,
): ModelGroup[] {
  if (acc.groups && acc.groups.length > 0) {
    return acc.groups;
  }
  if (acc.buckets.length === 0) {
    return [];
  }
  const inferred = inferModelGroup(undefined, acc.provider);
  let effectiveRemainingPct: number | null = null;
  let bottleneckWindow: string | null = null;
  for (const b of acc.buckets) {
    if (b.remainingPct === null || !Number.isFinite(b.remainingPct)) {
      continue;
    }
    const win =
      b.windowKind && b.windowKind !== "unknown"
        ? b.windowKind
        : (b.window ?? (b.unit === "usd" || b.unit === "credits" ? "credit" : b.id));
    if (effectiveRemainingPct === null || b.remainingPct < effectiveRemainingPct) {
      effectiveRemainingPct = b.remainingPct;
      bottleneckWindow = win;
    } else if (
      b.remainingPct === effectiveRemainingPct &&
      windowSeverityRank(win) > windowSeverityRank(bottleneckWindow)
    ) {
      bottleneckWindow = win;
    }
  }
  if (effectiveRemainingPct === null && acc.remainingPct !== null) {
    effectiveRemainingPct = acc.remainingPct;
  }
  const bottleneckBucket = bottleneckWindow
    ? acc.buckets.find(
        (b) =>
          ((b.windowKind && b.windowKind !== "unknown"
            ? b.windowKind
            : (b.window ?? b.id)) === bottleneckWindow) &&
          b.resetAt !== null &&
          Number.isFinite(Date.parse(b.resetAt)),
      )
    : undefined;
  const resetDates = acc.buckets
    .map((b) => b.resetAt)
    .concat(acc.resetAt)
    .filter((v): v is string => v !== null && Number.isFinite(Date.parse(v)))
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  const status =
    acc.status !== "OK" && acc.status !== "WARN" && acc.status !== "EXHAUSTED"
      ? acc.status
      : effectiveRemainingPct === null
        ? acc.status
        : effectiveRemainingPct <= 0
          ? "EXHAUSTED"
          : effectiveRemainingPct < warnThresholdPct
            ? "WARN"
            : "OK";
  return [
    {
      id: inferred.id,
      name: inferred.name,
      effectiveRemainingPct,
      bottleneckWindow,
      soonestResetAt: bottleneckBucket?.resetAt ?? resetDates[0] ?? null,
      status,
      ...(acc.deltaPct !== undefined ? { deltaPct: acc.deltaPct } : {}),
      ...(acc.deltaWindowMin !== undefined ? { deltaWindowMin: acc.deltaWindowMin } : {}),
      buckets: acc.buckets,
    },
  ];
}

function computeWindowSummaries(accounts: AccountQuota[]): WindowSummary[] {
  const byWindow = new Map<
    string,
    { pcts: number[]; resets: string[]; count: number }
  >();

  for (const acc of accounts) {
    const seenInAccount = new Set<string>();
    for (const b of acc.buckets) {
      const win =
        b.windowKind && b.windowKind !== "unknown"
          ? b.windowKind
          : b.window
            ? b.window
            : b.unit === "usd" || b.unit === "credits"
              ? "credit"
              : null;
      if (!win || seenInAccount.has(win)) {
        continue;
      }
      seenInAccount.add(win);
      const entry = byWindow.get(win) ?? { pcts: [], resets: [], count: 0 };
      entry.count++;
      if (b.remainingPct !== null && Number.isFinite(b.remainingPct)) {
        entry.pcts.push(b.remainingPct);
      }
      if (b.resetAt && Number.isFinite(Date.parse(b.resetAt))) {
        entry.resets.push(b.resetAt);
      }
      byWindow.set(win, entry);
    }
  }

  const summaries: WindowSummary[] = [];
  for (const [window, data] of byWindow.entries()) {
    const averageRemainingPct =
      data.pcts.length > 0
        ? Math.round(
            (data.pcts.reduce((sum, v) => sum + v, 0) / data.pcts.length) * 10,
          ) / 10
        : null;
    const minRemainingPct =
      data.pcts.length > 0 ? Math.min(...data.pcts) : null;
    data.resets.sort((a, b) => Date.parse(a) - Date.parse(b));
    summaries.push({
      window,
      averageRemainingPct,
      minRemainingPct,
      soonestResetAt: data.resets[0] ?? null,
      accountCount: data.count,
    });
  }

  summaries.sort(
    (a, b) =>
      windowOrderRank(a.window) - windowOrderRank(b.window) ||
      a.window.localeCompare(b.window),
  );
  return summaries;
}

export function resolveActiveUsage(accounts: AccountQuota[]): ActiveUsage | null {
  let winner: AccountQuota | null = null;
  let winnerReq10m = -1;
  let winnerMs = -Infinity;
  let winnerReq1h = -1;

  for (const acc of accounts) {
    const req10m = acc.recentRequests10m ?? 0;
    const req1h = acc.recentRequests1h ?? 0;
    const ts = acc.lastActiveAt ? Date.parse(acc.lastActiveAt) : Number.NaN;
    const hasSignal =
      req10m > 0 ||
      acc.isActiveDraining === true ||
      Number.isFinite(ts);
    if (!hasSignal) {
      continue;
    }

    if (!winner) {
      winner = acc;
      winnerReq10m = req10m;
      winnerMs = Number.isFinite(ts) ? ts : -Infinity;
      winnerReq1h = req1h;
      continue;
    }

    // Prefer accounts with live 10m traffic (highest 10m count wins)
    if (req10m !== winnerReq10m) {
      if (req10m > winnerReq10m) {
        winner = acc;
        winnerReq10m = req10m;
        winnerMs = Number.isFinite(ts) ? ts : -Infinity;
        winnerReq1h = req1h;
      }
      continue;
    }

    // Next compare explicit lastActiveAt timestamp
    const curMs = Number.isFinite(ts) ? ts : -Infinity;
    if (curMs !== winnerMs) {
      if (curMs > winnerMs) {
        winner = acc;
        winnerReq10m = req10m;
        winnerMs = curMs;
        winnerReq1h = req1h;
      }
      continue;
    }

    // Next compare 1h traffic
    if (req1h > winnerReq1h) {
      winner = acc;
      winnerReq10m = req10m;
      winnerMs = curMs;
      winnerReq1h = req1h;
    }
  }

  if (!winner) {
    return null;
  }

  winner.isActiveDraining = true;

  const inferredGroup = winner.activeModel
    ? inferModelGroup(winner.activeModel, winner.provider).name
    : (winner.groups?.[0]?.name ?? inferModelGroup(undefined, winner.provider).name);

  return {
    accountId: winner.id,
    provider: winner.provider,
    modelGroup: inferredGroup,
    ...(winner.activeModel ? { model: winner.activeModel } : {}),
    label: winner.label,
    ...(winner.lastActiveAt ? { lastActiveAt: winner.lastActiveAt } : {}),
    source: "auth-files",
  };
}

export function aggregatePools(
  accounts: AccountQuota[],
  warnThresholdPct: number,
): QuotaPool[] {
  // 1. Discover (provider, modelGroup) buckets from grouped accounts
  const poolEntries = new Map<
    string,
    {
      provider: string;
      modelGroup: string;
      modelGroupLabel: string;
      accounts: AccountQuota[];
    }
  >();
  const groupsByProvider = new Map<string, Set<string>>();
  const ungroupedByProvider = new Map<string, AccountQuota[]>();

  for (const acc of accounts) {
    const provider = acc.provider.toLowerCase();
    const groups = normalizeAccountGroups(acc, warnThresholdPct);

    if (groups.length === 0) {
      const list = ungroupedByProvider.get(provider) ?? [];
      list.push(acc);
      ungroupedByProvider.set(provider, list);
      continue;
    }

    const activeGroupId =
      acc.isActiveDraining && acc.activeModel
        ? inferModelGroup(acc.activeModel, provider).id
        : null;

    for (const grp of groups) {
      const key = `${provider}::${grp.id}`;
      let entry = poolEntries.get(key);
      if (!entry) {
        entry = {
          provider,
          modelGroup: grp.id,
          modelGroupLabel: grp.name,
          accounts: [],
        };
        poolEntries.set(key, entry);
      }
      const pSet = groupsByProvider.get(provider) ?? new Set<string>();
      pSet.add(key);
      groupsByProvider.set(provider, pSet);

      const isTerminalAccStatus =
        acc.status === "AUTH_DEAD" ||
        acc.status === "DISABLED" ||
        acc.status === "RATE_LIMITED" ||
        acc.status === "ERR";

      const isDrainingInGroup =
        acc.isActiveDraining === true &&
        (activeGroupId === null || activeGroupId === grp.id);

      entry.accounts.push({
        ...acc,
        status: isTerminalAccStatus ? acc.status : grp.status,
        remainingPct: grp.effectiveRemainingPct,
        effectiveRemainingPct: grp.effectiveRemainingPct,
        bottleneckWindow: grp.bottleneckWindow,
        resetAt: grp.soonestResetAt ?? acc.resetAt,
        buckets: grp.buckets,
        groups: [grp],
        ...(grp.deltaPct !== undefined ? { deltaPct: grp.deltaPct } : {}),
        ...(grp.deltaWindowMin !== undefined ? { deltaWindowMin: grp.deltaWindowMin } : {}),
        ...(isDrainingInGroup ? { isActiveDraining: true } : { isActiveDraining: undefined }),
      });
    }
  }

  // 2. Attach ungrouped accounts (e.g. AUTH_DEAD/ERR/legacy) to their provider's pools
  for (const [provider, ungrouped] of ungroupedByProvider.entries()) {
    const existingKeys = groupsByProvider.get(provider);
    if (existingKeys && existingKeys.size > 0) {
      for (const key of existingKeys) {
        const entry = poolEntries.get(key)!;
        for (const acc of ungrouped) {
          entry.accounts.push({ ...acc });
        }
      }
    } else {
      const inferred = inferModelGroup(undefined, provider);
      const key = `${provider}::${inferred.id}`;
      const entry = {
        provider,
        modelGroup: inferred.id,
        modelGroupLabel: inferred.name,
        accounts: ungrouped.map((a) => ({ ...a })),
      };
      poolEntries.set(key, entry);
    }
  }

  // 3. Aggregate metrics per (provider, modelGroup) pool
  const pools: QuotaPool[] = [];
  for (const entry of poolEntries.values()) {
    entry.accounts.sort(compareAccountPriority);
    const group = entry.accounts;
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
        case "DISABLED":
          break;
        case "ERR":
        case "UNKNOWN":
          errorAccounts++;
          break;
      }
    }

    const numericPcts = group
      .map((a) => a.effectiveRemainingPct ?? a.remainingPct)
      .filter((v): v is number => v !== null && v !== undefined && Number.isFinite(v));

    const effectiveRemainingPct =
      numericPcts.length > 0
        ? Math.round(
            (numericPcts.reduce((sum, v) => sum + v, 0) / numericPcts.length) *
              10,
          ) / 10
        : null;

    const windowSummaries = computeWindowSummaries(group);

    // Derive pool bottleneckWindow from most constrained account (or lowest window summary)
    let bottleneckWindow: string | null = null;
    let lowestAccPct: number | null = null;
    for (const acc of group) {
      const pct = acc.effectiveRemainingPct ?? acc.remainingPct;
      if (pct === null || pct === undefined || !Number.isFinite(pct) || !acc.bottleneckWindow) {
        continue;
      }
      if (lowestAccPct === null || pct < lowestAccPct) {
        lowestAccPct = pct;
        bottleneckWindow = acc.bottleneckWindow;
      } else if (
        pct === lowestAccPct &&
        windowSeverityRank(acc.bottleneckWindow) > windowSeverityRank(bottleneckWindow)
      ) {
        bottleneckWindow = acc.bottleneckWindow;
      }
    }
    if (!bottleneckWindow && windowSummaries.length > 0) {
      let minWinPct: number | null = null;
      for (const ws of windowSummaries) {
        if (ws.averageRemainingPct === null) {
          continue;
        }
        if (minWinPct === null || ws.averageRemainingPct < minWinPct) {
          minWinPct = ws.averageRemainingPct;
          bottleneckWindow = ws.window;
        } else if (
          ws.averageRemainingPct === minWinPct &&
          windowSeverityRank(ws.window) > windowSeverityRank(bottleneckWindow)
        ) {
          bottleneckWindow = ws.window;
        }
      }
    }

    const bottleneckSummary = bottleneckWindow
      ? windowSummaries.find((w) => w.window === bottleneckWindow)
      : undefined;
    const resetDates = group
      .map((a) => a.resetAt)
      .concat(windowSummaries.map((w) => w.soonestResetAt))
      .filter((v): v is string => v !== null && Number.isFinite(Date.parse(v)))
      .sort((a, b) => Date.parse(a) - Date.parse(b));
    const soonestResetAt = bottleneckSummary?.soonestResetAt ?? resetDates[0] ?? null;

    let health: HealthLevel;
    if (deadAccounts > 0) {
      health = "dead";
    } else if (errorAccounts > 0 && healthyAccounts === 0 && warnAccounts === 0) {
      health = "error";
    } else if (
      warnAccounts > 0 ||
      errorAccounts > 0 ||
      (effectiveRemainingPct !== null && effectiveRemainingPct < warnThresholdPct)
    ) {
      health = "warn";
    } else {
      health = "ok";
    }

    const summaryNote = derivePoolSummaryNote(group);

    pools.push({
      provider: entry.provider,
      modelGroup: entry.modelGroup,
      modelGroupLabel: entry.modelGroupLabel,
      sourceKinds,
      totalAccounts,
      healthyAccounts,
      warnAccounts,
      deadAccounts,
      errorAccounts,
      aggregateRemainingPct: effectiveRemainingPct,
      effectiveRemainingPct,
      bottleneckWindow,
      soonestResetAt,
      ...(windowSummaries.length > 0 ? { windowSummaries } : {}),
      health,
      ...(summaryNote ? { summaryNote } : {}),
      accounts: group,
    });
  }

  pools.sort(
    (a, b) =>
      a.provider.localeCompare(b.provider) ||
      (a.modelGroup ?? "").localeCompare(b.modelGroup ?? ""),
  );
  return pools;
}

export function computeOverallHealth(
  pools: QuotaPool[],
  errors: SourceError[],
): HealthLevel {
  if (
    pools.some((p) => p.deadAccounts > 0 || p.health === "dead") ||
    errors.some((e) => e.code === "AUTH_FAILED" || e.code === "AUTH_LATCHED")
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
  const counts = summarizeAccountHealth(pools);
  const headerTag = formatLogicalHealthSummary(counts, health, " · ");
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
    const poolName = pool.modelGroupLabel ?? pool.provider;
    const eff = pool.effectiveRemainingPct ?? pool.aggregateRemainingPct;
    const metric =
      eff !== null
        ? `${Math.round(eff)}%`
        : pool.summaryNote ?? (pool.deadAccounts > 0 ? "DEAD" : "N/A");
    const counts =
      pool.totalAccounts > 1
        ? ` (${pool.healthyAccounts}/${pool.totalAccounts}${pool.deadAccounts > 0 ? `, ${pool.deadAccounts} dead` : ""})`
        : pool.deadAccounts > 0
          ? " (dead)"
          : "";
    const rst = formatCompactReset(pool.soonestResetAt, nowMs);
    lines.push(`${poolName}: ${metric}${counts}${rst}`);
  }

  if (pools.length > maxPoolLines) {
    const rest = pools.slice(maxPoolLines);
    const restSummary = rest
      .map((p) => {
        const eff = p.effectiveRemainingPct ?? p.aggregateRemainingPct;
        const m =
          eff !== null
            ? `${Math.round(eff)}%`
            : p.summaryNote ?? "N/A";
        return `${p.modelGroupLabel ?? p.provider}:${m}`;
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

  let activeUsage = snapshot.activeUsage;
  if (activeUsage) {
    const unmasked =
      reveal && activeUsage.accountId && rawLabels[activeUsage.accountId]
        ? rawLabels[activeUsage.accountId]!
        : activeUsage.label;
    activeUsage = {
      ...activeUsage,
      ...(unmasked !== undefined ? { label: unmasked } : {}),
    };
  }

  return {
    ...snapshot,
    generatedAt: new Date(meta.nowMs).toISOString(),
    fromCache: meta.fromCache,
    stale: meta.stale,
    ...(activeUsage !== undefined ? { activeUsage } : {}),
    pools,
  };
}

function stripRawLabel(acc: InternalAccountQuota): AccountQuota {
  const { rawLabel: _omitted, ...publicAcc } = acc;
  return publicAcc;
}

const BURN_BASELINE_MAX_AGE_MS = 24 * 3600 * 1000;

export function applyBurnDeltas(
  accounts: AccountQuota[],
  prevCache: CacheEnvelope,
  fetchedAtMs: number,
): Record<string, BurnBaselineEntry> {
  const priorBaselines: Record<string, BurnBaselineEntry> = {};

  // Seed baselines from prior cached snapshot if burnBaselines weren't stored yet
  if (prevCache.snapshot) {
    const prevFetchedMs = Date.parse(prevCache.snapshot.fetchedAt);
    if (Number.isFinite(prevFetchedMs)) {
      for (const pool of prevCache.snapshot.pools) {
        const groupId = pool.modelGroup ?? pool.provider.toLowerCase();
        for (const acc of pool.accounts) {
          const pct = acc.effectiveRemainingPct ?? acc.remainingPct;
          if (pct !== null && pct !== undefined && Number.isFinite(pct)) {
            priorBaselines[`${acc.id}::${groupId}`] = { pct, atMs: prevFetchedMs };
          }
        }
      }
    }
  }

  // Overlay persisted burnBaselines (which preserve quiet-period start timestamps)
  if (prevCache.burnBaselines) {
    for (const [k, v] of Object.entries(prevCache.burnBaselines)) {
      if (
        Number.isFinite(v.pct) &&
        Number.isFinite(v.atMs) &&
        fetchedAtMs - v.atMs <= BURN_BASELINE_MAX_AGE_MS
      ) {
        priorBaselines[k] = v;
      }
    }
  }

  const nextBaselines: Record<string, BurnBaselineEntry> = { ...priorBaselines };

  const computeDelta = (
    key: string,
    currPct: number,
  ): { deltaPct?: number; deltaWindowMin?: number } => {
    const prev = priorBaselines[key];
    if (prev && fetchedAtMs > prev.atMs) {
      const diff = Math.round((currPct - prev.pct) * 10) / 10;
      const elapsedMin = Math.max(1, Math.round((fetchedAtMs - prev.atMs) / 60_000));
      if (diff !== 0) {
        nextBaselines[key] = { pct: currPct, atMs: fetchedAtMs };
        return { deltaPct: diff, deltaWindowMin: elapsedMin };
      }
      // Unchanged: keep older baseline up to 24h so eventual drops report accurate window
      if (fetchedAtMs - prev.atMs > BURN_BASELINE_MAX_AGE_MS) {
        nextBaselines[key] = { pct: currPct, atMs: fetchedAtMs };
      }
      return {};
    }
    nextBaselines[key] = { pct: currPct, atMs: fetchedAtMs };
    return {};
  };

  for (const acc of accounts) {
    if (acc.groups && acc.groups.length > 0) {
      for (const grp of acc.groups) {
        if (grp.effectiveRemainingPct === null || !Number.isFinite(grp.effectiveRemainingPct)) {
          continue;
        }
        const key = `${acc.id}::${grp.id}`;
        const { deltaPct, deltaWindowMin } = computeDelta(key, grp.effectiveRemainingPct);
        if (deltaPct !== undefined && deltaWindowMin !== undefined) {
          grp.deltaPct = deltaPct;
          grp.deltaWindowMin = deltaWindowMin;
        }
      }
    } else {
      const pct = acc.effectiveRemainingPct ?? acc.remainingPct;
      if (pct !== null && pct !== undefined && Number.isFinite(pct)) {
        const key = `${acc.id}::${acc.provider.toLowerCase()}`;
        const { deltaPct, deltaWindowMin } = computeDelta(key, pct);
        if (deltaPct !== undefined && deltaWindowMin !== undefined) {
          acc.deltaPct = deltaPct;
          acc.deltaWindowMin = deltaWindowMin;
        }
      }
    }
  }

  return nextBaselines;
}

function hasLatchedKeyChanged(
  cache: CacheEnvelope,
  sources: QuotaSource[],
): boolean {
  const latches = cache.authLatchBySource;
  if (!latches) {
    return false;
  }
  for (const src of sources) {
    const entry = latches[src.id];
    if (entry && src.authKeyHash !== undefined && entry.rejectedKeyHash !== src.authKeyHash) {
      return true;
    }
  }
  return false;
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
  // (bypass cooldown if a previously latched management key has now changed)
  const initialCache = readCache(cacheFile);
  if (
    !refresh &&
    !hasLatchedKeyChanged(initialCache, sources) &&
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
      !hasLatchedKeyChanged(latestCache, sources) &&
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

    const nextAuthLatch: Record<string, AuthLatchEntry> = {
      ...(latestCache.authLatchBySource ?? {}),
    };

    const activeSources: QuotaSource[] = [];
    const blockedErrors: SourceError[] = [];
    const preservedAccounts: InternalAccountQuota[] = [];

    const cachedAccountsBySource = new Map<string, AccountQuota[]>();
    const seenCachedAccountIds = new Set<string>();
    if (latestCache.snapshot) {
      for (const pool of latestCache.snapshot.pools) {
        for (const acc of pool.accounts) {
          const dedupKey = `${acc.sourceId}::${acc.id}::${pool.modelGroup ?? ""}`;
          if (seenCachedAccountIds.has(dedupKey)) {
            continue;
          }
          seenCachedAccountIds.add(dedupKey);
          const list = cachedAccountsBySource.get(acc.sourceId) ?? [];
          list.push(acc);
          cachedAccountsBySource.set(acc.sourceId, list);
        }
      }
    }

    for (const src of sources) {
      // Anti-30m-Lockout 1-Strike Latch: block all subsequent HTTP requests
      // for this instance until the configured management key changes.
      const latched =
        src.authKeyHash !== undefined
          ? isAuthLatched(latestCache, src.id, src.authKeyHash)
          : null;
      if (latched) {
        nextAuthLatch[src.id] = latched;
        blockedErrors.push({
          sourceId: src.id,
          sourceKind: src.kind,
          code: "AUTH_LATCHED",
          httpStatus: latched.httpStatus,
          message: `Management auth 1-strike latch active for ${src.id} (previous HTTP ${latched.httpStatus} at ${latched.latchedAt}); HTTP requests blocked to prevent 30m lockout until management key changes.`,
          hint: "Update QVANE_CPA_KEY or managementKey in config.json to clear the latch.",
        });
        continue;
      }

      // If key changed since previous latch, clear old latch before attempting request
      if (nextAuthLatch[src.id]) {
        delete nextAuthLatch[src.id];
      }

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
          cooldownSeconds: config.cooldownSeconds,
          now,
          fetchImpl,
          ...(options?.stagger ? { stagger: options.stagger } : {}),
        }),
      ),
    );

    const allInternalAccounts: InternalAccountQuota[] = [...preservedAccounts];
    const allErrors: SourceError[] = [...blockedErrors];
    let routing: RoutingInfo | undefined;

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
      if (!routing && result.routing) {
        routing = result.routing;
      }

      if (result.managementAuthRejected) {
        nextAuthLatch[src.id] = {
          rejectedKeyHash: result.managementAuthRejected.keyHash,
          latchedAt: new Date(now()).toISOString(),
          httpStatus: result.managementAuthRejected.httpStatus,
        };
      } else {
        delete nextAuthLatch[src.id];
      }

      if (result.retryAfterAt) {
        const retryMs = Date.parse(result.retryAfterAt);
        if (Number.isFinite(retryMs) && retryMs > now()) {
          nextRetryAfter[src.id] = retryMs;
        }
      }
    }

    if (!routing && preservedAccounts.length > 0 && latestCache.snapshot?.routing) {
      routing = latestCache.snapshot.routing;
    }

    const disambiguatedLabels = disambiguateAccountLabels(allInternalAccounts);
    const rawLabels: Record<string, string> = {};
    const publicAccounts: AccountQuota[] = [];
    for (const acc of allInternalAccounts) {
      rawLabels[acc.id] = acc.rawLabel;
      const stripped = stripRawLabel(acc);
      stripped.label = disambiguatedLabels.get(acc.id) ?? stripped.label;
      publicAccounts.push(stripped);
    }

    const fetchedAtMs = now();
    const nextBurnBaselines = applyBurnDeltas(publicAccounts, latestCache, fetchedAtMs);
    const activeUsage = resolveActiveUsage(publicAccounts);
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
      ...(activeUsage ? { activeUsage } : {}),
      ...(routing ? { routing } : {}),
      pools,
      errors: allErrors,
      shortText,
    };

    const nextEnvelope: CacheEnvelope = {
      cacheVersion: 1,
      snapshot: maskedSnapshot,
      rawLabels,
      retryAfterBySource: nextRetryAfter,
      authLatchBySource: nextAuthLatch,
      burnBaselines: nextBurnBaselines,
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
