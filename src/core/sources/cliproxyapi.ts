import { hashManagementKey, resolveRateLimitRetryMs } from "../cache.js";
import { maskLabel } from "../config.js";
import type {
  AccountStatus,
  CliProxyApiSourceConfig,
  InternalAccountQuota,
  ModelGroup,
  QuotaBucket,
  QuotaSource,
  QuotaSourceContext,
  SourceError,
  SourceFetchResult,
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

function getFallbackQuotaUrl(provider: string): string {
  switch (provider.toLowerCase()) {
    case "codex":
    case "openai":
      return "https://chatgpt.com/backend-api/wham/usage";
    case "claude":
    case "anthropic":
      return "https://api.anthropic.com/api/oauth/usage";
    case "antigravity":
    case "gemini":
    case "google":
      return "https://cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels";
    default:
      return "https://api.quotavane.invalid/readonly-quota";
  }
}

interface RawAuthFile {
  authIndex: string | number;
  provider: string;
  rawLabel: string;
  lastActiveAt: string | null;
  activeModel: string | null;
  isActiveHint: boolean;
}

function extractActivityFromRecord(rec: Record<string, unknown>): {
  lastActiveAt: string | null;
  activeModel: string | null;
  isActiveHint: boolean;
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

  const isActiveHint =
    rec.is_active === true ||
    rec.isActive === true ||
    rec.in_use === true ||
    rec.inUse === true ||
    rec.draining === true ||
    rec.is_draining === true ||
    rec.isDraining === true;

  return { lastActiveAt, activeModel, isActiveHint };
}

function extractAuthFiles(payload: unknown): RawAuthFile[] | null {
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

    const activity = extractActivityFromRecord(rec);

    results.push({
      authIndex: authIndexRaw,
      provider,
      rawLabel,
      ...activity,
    });
  }
  return results;
}

const EIGHT_HOURS_MS = 8 * 3600 * 1000;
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

  // 1. Explicit window label match
  for (const text of candidates) {
    if (/(?:^|[^a-z0-9])(5h|5hr|5_hour|5-hour|five_hour|five-hour|session|burst)(?:[^a-z0-9]|$)/i.test(text)) {
      return "5h";
    }
    if (/(?:^|[^a-z0-9])(7d|7day|7-day|7_day|seven_day|seven-day|weekly|week)(?:[^a-z0-9]|$)/i.test(text)) {
      return "7d";
    }
    if (/(?:^|[^a-z0-9])(monthly|month|30d|30-day|30_day)(?:[^a-z0-9]|$)/i.test(text)) {
      return "monthly";
    }
    if (/(?:^|[^a-z0-9])(credit|credits|balance|usd)(?:[^a-z0-9]|$)/i.test(text)) {
      return "credit";
    }
  }

  // 2. Explicit duration seconds
  if (
    typeof hints.durationSeconds === "number" &&
    Number.isFinite(hints.durationSeconds) &&
    hints.durationSeconds > 0
  ) {
    if (hints.durationSeconds <= 8 * 3600) {
      return "5h";
    }
    if (hints.durationSeconds > 24 * 3600 && hints.durationSeconds <= 14 * 86400) {
      return "7d";
    }
    if (hints.durationSeconds > 14 * 86400) {
      return "monthly";
    }
  }

  // 3. Reset time horizon (<=8h -> 5h, >24h -> 7d)
  if (hints.resetAt) {
    const resetMs = Date.parse(hints.resetAt);
    if (Number.isFinite(resetMs)) {
      const diffMs = resetMs - hints.nowMs;
      if (diffMs > 0 && diffMs <= EIGHT_HOURS_MS) {
        return "5h";
      }
      if (diffMs > TWENTY_FOUR_HOURS_MS) {
        return "7d";
      }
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
      return { id: "gemini", name: "Gemini" };
    }
    if (/claude|sonnet|opus|haiku|anthropic/.test(lower)) {
      return { id: "claude", name: "Claude" };
    }
    if (/codex|gpt-|o1|o3|o4|openai|chatgpt/.test(lower)) {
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

function extractBucketFromObject(
  obj: Record<string, unknown>,
  fallbackId: string,
  nowMs: number,
  parentDisabled = false,
): QuotaBucket | null {
  const disabled = parentDisabled || obj.disabled === true || obj.is_disabled === true || obj.isDisabled === true;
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

  const durationSeconds = toFiniteNumber(
    obj.limit_window_seconds ??
      obj.window_seconds ??
      obj.windowSeconds ??
      obj.duration_seconds ??
      obj.durationSeconds,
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

  const resetDates = buckets
    .map((b) => b.resetAt)
    .filter((v): v is string => v !== null && Number.isFinite(Date.parse(v)))
    .sort((a, b) => Date.parse(a) - Date.parse(b));
  const soonestResetAt = resetDates[0] ?? null;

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
        typeof gRec.name === "string" && gRec.name.trim() !== ""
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
    } else if (
      g.effectiveRemainingPct === effectiveRemainingPct &&
      windowSeverityRank(g.bottleneckWindow) > windowSeverityRank(bottleneckWindow)
    ) {
      bottleneckWindow = g.bottleneckWindow;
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
    resetAt: resetCandidates[0] ?? null,
  };
}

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

    const authFiles = extractAuthFiles(authFilesPayload);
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

    // Step 2: Capability probe GET /v0/management/quota/providers
    let useApiCallFallback = false;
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
      }
    } catch {
      // If capability probe fails transiently, still try primary endpoint with fallback
    }

    // Step 3: Per-account quota fetch (isolated failures!)
    const providerCounters = new Map<string, number>();
    const indexedFiles = authFiles.map((file) => {
      const count = providerCounters.get(file.provider) ?? 0;
      providerCounters.set(file.provider, count + 1);
      return { file, providerIndex: count };
    });

    const settled = await Promise.allSettled(
      indexedFiles.map(({ file, providerIndex }) =>
        this.fetchAccountQuota(ctx, file, providerIndex, useApiCallFallback),
      ),
    );

    const accounts: InternalAccountQuota[] = [];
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
      ...(maxRetryMs !== null
        ? { retryAfterAt: new Date(maxRetryMs).toISOString() }
        : {}),
    };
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

    const callPrimary = async (): Promise<Response> =>
      ctx.fetchImpl(`${this.baseUrl}/v0/management/quota/fetch`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ auth_index: file.authIndex }),
        signal: AbortSignal.timeout(ctx.timeoutMs),
      });

    const callFallback = async (): Promise<Response> =>
      ctx.fetchImpl(`${this.baseUrl}/v0/management/api-call`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          auth_index: file.authIndex,
          method: "GET",
          url: getFallbackQuotaUrl(file.provider),
        }),
        signal: AbortSignal.timeout(ctx.timeoutMs),
      });

    let res: Response;
    try {
      if (initialFallback) {
        res = await callFallback();
      } else {
        res = await callPrimary();
        if (res.status === 404 || res.status === 501) {
          res = await callFallback();
        }
      }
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

    const rawText = await res.text().catch(() => "");

    // Isolate management-level 401/403 vs per-account 401/403/426
    if (res.status === 401 || res.status === 403) {
      if (isManagementAuthErrorBody(rawText)) {
        return {
          retryMs: null,
          account: null,
          haltInstanceError: this.makeError(
            ctx,
            "AUTH_FAILED",
            `CLIProxyAPI management authentication rejected (HTTP ${res.status})`,
            { httpStatus: res.status },
          ),
        };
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
        retryMs: null,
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
        retryMs,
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
          retryMs: null,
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
            : null;
        const retryMs = resolveRateLimitRetryMs(
          retryHeader,
          ctx.now(),
          ctx.cooldownSeconds,
        );
        const retryAfterAt = new Date(retryMs).toISOString();
        return {
          retryMs,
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
              "HTTP_ERROR",
              `Upstream provider returned HTTP ${upstreamStatus}`,
              { httpStatus: upstreamStatus },
            ),
          },
        };
      }

      // Unwrap api-call { status_code: 200, body: "..." } or { data: { ... } }
      if (typeof rec.body === "string") {
        try {
          parsed = JSON.parse(rec.body);
        } catch {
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
                "INVALID_RESPONSE",
                "Upstream api-call body is not valid JSON",
              ),
            },
          };
        }
      } else if (
        rec.data &&
        typeof rec.data === "object" &&
        !Array.isArray(rec.data)
      ) {
        parsed = rec.data;
      }
    }

    const {
      groups,
      buckets,
      remainingPct,
      effectiveRemainingPct,
      bottleneckWindow,
      resetAt,
    } = parseQuotaPayload(parsed, {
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
