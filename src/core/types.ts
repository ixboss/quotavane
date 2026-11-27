export const CONFIG_VERSION = 1 as const;
export const SCHEMA_VERSION = 1 as const;
export const APP_VERSION = "1.0.1" as const;

export const DEFAULT_COOLDOWN_SECONDS = 90;
export const MIN_COOLDOWN_SECONDS = 60;
export const STALE_LOCK_MS = 15_000;
export const LOCAL_TIMEOUT_MS = 5_000;
export const EXTERNAL_TIMEOUT_MS = 8_000;
export const DEFAULT_WARN_THRESHOLD_PCT = 15;
export const DEFAULT_CPA_URL = "http://127.0.0.1:8317";
export const DEFAULT_OPENROUTER_URL = "https://openrouter.ai";
export const DEFAULT_DEEPSEEK_URL = "https://api.deepseek.com";
export const DEFAULT_SERVE_HOST = "127.0.0.1";
export const DEFAULT_SERVE_PORT = 29390;

export type HealthLevel = "ok" | "warn" | "dead" | "error";

export type AccountStatus =
  | "OK"
  | "WARN"
  | "EXHAUSTED"
  | "RATE_LIMITED"
  | "AUTH_DEAD"
  | "DISABLED"
  | "UNKNOWN"
  | "ERR";

export type SourceKind = "cliproxyapi" | "openrouter" | "deepseek";

export type ErrorCode =
  | "MANAGEMENT_DISABLED"
  | "AUTH_FAILED"
  | "AUTH_LATCHED"
  | "UNREACHABLE"
  | "TIMEOUT"
  | "RATE_LIMITED"
  | "INVALID_RESPONSE"
  | "HTTP_ERROR"
  | "CONFIG_ERROR"
  | "UNKNOWN_ERROR";

export type BucketUnit = "pct" | "usd" | "credits" | "requests" | "tokens" | "unknown";

export type WindowKind = "5h" | "7d" | "monthly" | "credit" | "unknown";

export interface QuotaBucket {
  id: string;
  label: string;
  remainingPct: number | null;
  used: number | null;
  limit: number | null;
  remaining: number | null;
  unit: BucketUnit;
  currency?: string;
  resetAt: string | null;
  window?: string;
  windowKind?: WindowKind;
}

export interface ModelCooldown {
  model: string;
  resetsAt: string;
}

export interface RoutingInfo {
  strategy?: string;
  sessionAffinity?: boolean;
  sessionAffinityTtl?: string;
  badge: string;
}

export interface ModelGroup {
  id: string;
  name: string;
  effectiveRemainingPct: number | null;
  bottleneckWindow: string | null;
  soonestResetAt: string | null;
  status: AccountStatus;
  deltaPct?: number | null;
  deltaWindowMin?: number | null;
  buckets: QuotaBucket[];
}

export interface WindowSummary {
  window: string;
  averageRemainingPct: number | null;
  minRemainingPct: number | null;
  soonestResetAt: string | null;
  accountCount: number;
}

export interface ActiveUsage {
  accountId?: string;
  provider?: string;
  modelGroup?: string;
  model?: string;
  label?: string;
  lastActiveAt?: string;
  source: "auth-files" | "opencode-session";
}

export interface SourceError {
  sourceId: string;
  sourceKind: SourceKind;
  code: ErrorCode;
  message: string;
  hint?: string;
  httpStatus?: number;
  retryAfterAt?: string | null;
}

export interface AccountQuota {
  id: string;
  sourceId: string;
  sourceKind: SourceKind;
  provider: string;
  label: string;
  status: AccountStatus;
  disabled?: boolean;
  remainingPct: number | null;
  effectiveRemainingPct?: number | null;
  bottleneckWindow?: string | null;
  resetAt: string | null;
  buckets: QuotaBucket[];
  groups?: ModelGroup[];
  isActiveDraining?: boolean;
  lastActiveAt?: string | null;
  activeModel?: string | null;
  recentRequests10m?: number;
  recentRequests1h?: number;
  cooldowns?: ModelCooldown[];
  deltaPct?: number | null;
  deltaWindowMin?: number | null;
  error?: SourceError;
}

export interface InternalAccountQuota extends AccountQuota {
  rawLabel: string;
}

export interface QuotaPool {
  provider: string;
  modelGroup?: string;
  modelGroupLabel?: string;
  sourceKinds: SourceKind[];
  totalAccounts: number;
  healthyAccounts: number;
  warnAccounts: number;
  deadAccounts: number;
  errorAccounts: number;
  aggregateRemainingPct: number | null;
  effectiveRemainingPct?: number | null;
  bottleneckWindow?: string | null;
  soonestResetAt: string | null;
  windowSummaries?: WindowSummary[];
  health: HealthLevel;
  summaryNote?: string;
  accounts: AccountQuota[];
}

export interface LiveInFlightItem {
  model: string;
  combo?: string;
  startedAt?: string | number;
}

export interface QuotaSnapshot {
  schemaVersion: typeof SCHEMA_VERSION;
  generatedAt: string;
  fetchedAt: string;
  fromCache: boolean;
  stale: boolean;
  health: HealthLevel;
  activeUsage?: ActiveUsage | null;
  routing?: RoutingInfo;
  liveInFlight?: LiveInFlightItem[];
  liveStatusEnabled?: boolean;
  pools: QuotaPool[];
  errors: SourceError[];
  shortText: string;
}

export interface SourceFetchResult {
  sourceId: string;
  sourceKind: SourceKind;
  accounts: InternalAccountQuota[];
  errors: SourceError[];
  routing?: RoutingInfo;
  retryAfterAt?: string | null;
  managementAuthRejected?: {
    httpStatus: number;
    keyHash: string;
  };
}

export interface StaggerOptions {
  concurrency?: number;
  jitterMinMs?: number;
  jitterMaxMs?: number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface QuotaSourceContext {
  redact: (text: string) => string;
  timeoutMs: number;
  warnThresholdPct: number;
  cooldownSeconds?: number;
  now: () => number;
  fetchImpl: typeof fetch;
  stagger?: StaggerOptions;
}

export interface QuotaSource {
  readonly id: string;
  readonly kind: SourceKind;
  readonly isLocal: boolean;
  readonly authKeyHash?: string;
  fetchQuota(ctx: QuotaSourceContext): Promise<SourceFetchResult>;
}

export interface CliProxyApiSourceConfig {
  id?: string;
  url: string;
  managementKey?: string;
  enabled?: boolean;
}

export interface OpenRouterSourceConfig {
  id?: string;
  apiKey?: string;
  baseUrl?: string;
  enabled?: boolean;
}

export interface DeepSeekSourceConfig {
  id?: string;
  apiKey?: string;
  baseUrl?: string;
  enabled?: boolean;
}

export interface QvaneConfig {
  configVersion: typeof CONFIG_VERSION;
  cooldownSeconds: number;
  warnThresholdPct: number;
  serveReadOnlyToken?: string;
  liveStatusUrl?: string;
  sources: {
    cliproxyapi: CliProxyApiSourceConfig[];
    openrouter?: OpenRouterSourceConfig;
    deepseek?: DeepSeekSourceConfig;
  };
}
