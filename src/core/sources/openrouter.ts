import { resolveRateLimitRetryMs } from "../cache.js";
import { maskLabel } from "../config.js";
import {
  DEFAULT_OPENROUTER_URL,
  type AccountStatus,
  type OpenRouterSourceConfig,
  type QuotaBucket,
  type QuotaSource,
  type QuotaSourceContext,
  type SourceError,
  type SourceFetchResult,
} from "../types.js";

function toFiniteNumber(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) {
    return val;
  }
  if (typeof val === "string" && val.trim() !== "") {
    const n = Number(val);
    if (Number.isFinite(n)) {
      return n;
    }
  }
  return null;
}

function clampPct(pct: number): number {
  return Math.round(Math.max(0, Math.min(100, pct)) * 10) / 10;
}

function isAbortTimeout(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const name = (err as { name?: string }).name;
  return name === "TimeoutError" || name === "AbortError";
}

export class OpenRouterSource implements QuotaSource {
  readonly id: string;
  readonly kind = "openrouter" as const;
  readonly isLocal = false;
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(config: OpenRouterSourceConfig) {
    this.id = config.id?.trim() || "openrouter";
    this.apiKey = config.apiKey?.trim() || "";
    this.baseUrl = (config.baseUrl?.trim() || DEFAULT_OPENROUTER_URL).replace(
      /\/+$/,
      "",
    );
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
    if (!this.apiKey) {
      return {
        sourceId: this.id,
        sourceKind: this.kind,
        accounts: [],
        errors: [
          this.makeError(
            ctx,
            "CONFIG_ERROR",
            "OpenRouter API key is not configured",
          ),
        ],
      };
    }

    let res: Response;
    try {
      res = await ctx.fetchImpl(`${this.baseUrl}/api/v1/key`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(ctx.timeoutMs),
      });
    } catch (err) {
      const code = isAbortTimeout(err) ? "TIMEOUT" : "UNREACHABLE";
      const detail = err instanceof Error ? err.message : String(err);
      return {
        sourceId: this.id,
        sourceKind: this.kind,
        accounts: [],
        errors: [
          this.makeError(ctx, code, `Failed to reach OpenRouter: ${detail}`),
        ],
      };
    }

    if (res.status === 401 || res.status === 403) {
      const errObj = this.makeError(
        ctx,
        "AUTH_FAILED",
        `OpenRouter rejected API key (HTTP ${res.status})`,
        { httpStatus: res.status },
      );
      return {
        sourceId: this.id,
        sourceKind: this.kind,
        accounts: [
          {
            id: `${this.id}:primary`,
            sourceId: this.id,
            sourceKind: this.kind,
            provider: "openrouter",
            label: maskLabel("openrouter-key", "openrouter", 0),
            rawLabel: "openrouter-key",
            status: "AUTH_DEAD",
            remainingPct: null,
            resetAt: null,
            buckets: [],
            error: errObj,
          },
        ],
        errors: [errObj],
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
        sourceId: this.id,
        sourceKind: this.kind,
        accounts: [],
        retryAfterAt,
        errors: [
          this.makeError(ctx, "RATE_LIMITED", "OpenRouter rate-limited (HTTP 429)", {
            httpStatus: 429,
            retryAfterAt,
          }),
        ],
      };
    }

    if (!res.ok) {
      const bodyPreview = await res.text().catch(() => "");
      return {
        sourceId: this.id,
        sourceKind: this.kind,
        accounts: [],
        errors: [
          this.makeError(
            ctx,
            "HTTP_ERROR",
            `OpenRouter returned HTTP ${res.status}${bodyPreview ? `: ${bodyPreview.slice(0, 120)}` : ""}`,
            { httpStatus: res.status },
          ),
        ],
      };
    }

    let parsed: unknown;
    try {
      parsed = await res.json();
    } catch {
      const errObj = this.makeError(
        ctx,
        "INVALID_RESPONSE",
        "OpenRouter /api/v1/key returned invalid JSON",
      );
      return {
        sourceId: this.id,
        sourceKind: this.kind,
        accounts: [
          {
            id: `${this.id}:primary`,
            sourceId: this.id,
            sourceKind: this.kind,
            provider: "openrouter",
            label: maskLabel("openrouter-key", "openrouter", 0),
            rawLabel: "openrouter-key",
            status: "ERR",
            remainingPct: null,
            resetAt: null,
            buckets: [],
            error: errObj,
          },
        ],
        errors: [errObj],
      };
    }

    const root =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    const data =
      root &&
      typeof root.data === "object" &&
      root.data !== null &&
      !Array.isArray(root.data)
        ? (root.data as Record<string, unknown>)
        : null;

    if (!data) {
      const errObj = this.makeError(
        ctx,
        "INVALID_RESPONSE",
        "OpenRouter /api/v1/key response missing data object",
      );
      return {
        sourceId: this.id,
        sourceKind: this.kind,
        accounts: [
          {
            id: `${this.id}:primary`,
            sourceId: this.id,
            sourceKind: this.kind,
            provider: "openrouter",
            label: maskLabel("openrouter-key", "openrouter", 0),
            rawLabel: "openrouter-key",
            status: "ERR",
            remainingPct: null,
            resetAt: null,
            buckets: [],
            error: errObj,
          },
        ],
        errors: [errObj],
      };
    }

    const usage = toFiniteNumber(data.usage);
    const limit = data.limit === null ? null : toFiniteNumber(data.limit);
    let limitRemaining =
      data.limit_remaining === null
        ? null
        : toFiniteNumber(data.limit_remaining);

    if (limitRemaining === null && limit !== null && usage !== null) {
      limitRemaining = Math.max(0, limit - usage);
    }

    // Reject unparseable payload where neither usage nor limit/limit_remaining is valid
    const hasNumericReading =
      usage !== null || limit !== null || limitRemaining !== null;
    if (!hasNumericReading) {
      const errObj = this.makeError(
        ctx,
        "INVALID_RESPONSE",
        "OpenRouter /api/v1/key response missing numeric usage/limit fields",
      );
      return {
        sourceId: this.id,
        sourceKind: this.kind,
        accounts: [
          {
            id: `${this.id}:primary`,
            sourceId: this.id,
            sourceKind: this.kind,
            provider: "openrouter",
            label: maskLabel("openrouter-key", "openrouter", 0),
            rawLabel: "openrouter-key",
            status: "UNKNOWN",
            remainingPct: null,
            resetAt: null,
            buckets: [],
            error: errObj,
          },
        ],
        errors: [errObj],
      };
    }

    let remainingPct: number | null = null;
    if (limit !== null && limit > 0 && limitRemaining !== null) {
      remainingPct = clampPct((limitRemaining / limit) * 100);
    }

    let resetAt: string | null = null;
    let windowLabel: string | undefined;
    if (typeof data.limit_reset === "string" && data.limit_reset.trim() !== "") {
      const trimmed = data.limit_reset.trim();
      const parsedMs = Date.parse(trimmed);
      if (Number.isFinite(parsedMs)) {
        resetAt = new Date(parsedMs).toISOString();
      } else {
        windowLabel = trimmed;
      }
    }

    const rawLabel =
      typeof data.label === "string" && data.label.trim() !== ""
        ? ctx.redact(data.label.trim())
        : "openrouter-key";

    const bucket: QuotaBucket = {
      id: "credit-limit",
      label: windowLabel ? `Credits (${windowLabel})` : "Credits",
      remainingPct,
      used: usage,
      limit,
      remaining: limitRemaining,
      unit: "usd",
      currency: "USD",
      resetAt,
      ...(windowLabel ? { window: windowLabel } : {}),
    };

    let status: AccountStatus;
    if (remainingPct !== null) {
      if (remainingPct <= 0) {
        status = "EXHAUSTED";
      } else if (remainingPct < ctx.warnThresholdPct) {
        status = "WARN";
      } else {
        status = "OK";
      }
    } else if (limit === null && usage !== null) {
      // Unlimited key with valid usage reading
      status = "OK";
    } else {
      status = "UNKNOWN";
    }

    return {
      sourceId: this.id,
      sourceKind: this.kind,
      accounts: [
        {
          id: `${this.id}:primary`,
          sourceId: this.id,
          sourceKind: this.kind,
          provider: "openrouter",
          label: maskLabel(rawLabel, "openrouter", 0),
          rawLabel,
          status,
          remainingPct,
          resetAt,
          buckets: [bucket],
        },
      ],
      errors: [],
    };
  }
}
