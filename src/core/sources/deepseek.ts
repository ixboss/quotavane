import { resolveRateLimitRetryMs } from "../cache.js";
import { maskLabel } from "../config.js";
import {
  DEFAULT_DEEPSEEK_URL,
  type AccountStatus,
  type DeepSeekSourceConfig,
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

function isAbortTimeout(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const name = (err as { name?: string }).name;
  return name === "TimeoutError" || name === "AbortError";
}

export class DeepSeekSource implements QuotaSource {
  readonly id: string;
  readonly kind = "deepseek" as const;
  readonly isLocal = false;
  private readonly apiKey: string;
  private readonly baseUrl: string;

  constructor(config: DeepSeekSourceConfig) {
    this.id = config.id?.trim() || "deepseek";
    this.apiKey = config.apiKey?.trim() || "";
    this.baseUrl = (config.baseUrl?.trim() || DEFAULT_DEEPSEEK_URL).replace(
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
          this.makeError(ctx, "CONFIG_ERROR", "DeepSeek API key is not configured"),
        ],
      };
    }

    let res: Response;
    try {
      res = await ctx.fetchImpl(`${this.baseUrl}/user/balance`, {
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
          this.makeError(ctx, code, `Failed to reach DeepSeek: ${detail}`),
        ],
      };
    }

    if (res.status === 401 || res.status === 403) {
      const errObj = this.makeError(
        ctx,
        "AUTH_FAILED",
        `DeepSeek rejected API key (HTTP ${res.status})`,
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
            provider: "deepseek",
            label: maskLabel("deepseek-account", "deepseek", 0),
            rawLabel: "deepseek-account",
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
          this.makeError(ctx, "RATE_LIMITED", "DeepSeek rate-limited (HTTP 429)", {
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
            `DeepSeek returned HTTP ${res.status}${bodyPreview ? `: ${bodyPreview.slice(0, 120)}` : ""}`,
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
        "DeepSeek /user/balance returned invalid JSON",
      );
      return {
        sourceId: this.id,
        sourceKind: this.kind,
        accounts: [
          {
            id: `${this.id}:primary`,
            sourceId: this.id,
            sourceKind: this.kind,
            provider: "deepseek",
            label: maskLabel("deepseek-account", "deepseek", 0),
            rawLabel: "deepseek-account",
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

    const rec =
      typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;

    if (
      !rec ||
      typeof rec.is_available !== "boolean" ||
      !Array.isArray(rec.balance_infos)
    ) {
      const errObj = this.makeError(
        ctx,
        "INVALID_RESPONSE",
        "DeepSeek /user/balance payload missing is_available or balance_infos",
      );
      return {
        sourceId: this.id,
        sourceKind: this.kind,
        accounts: [
          {
            id: `${this.id}:primary`,
            sourceId: this.id,
            sourceKind: this.kind,
            provider: "deepseek",
            label: maskLabel("deepseek-account", "deepseek", 0),
            rawLabel: "deepseek-account",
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

    const isAvailable = rec.is_available;
    const buckets: QuotaBucket[] = [];

    for (const rawInfo of rec.balance_infos) {
      if (typeof rawInfo !== "object" || rawInfo === null || Array.isArray(rawInfo)) {
        continue;
      }
      const info = rawInfo as Record<string, unknown>;
      const currency =
        typeof info.currency === "string" && info.currency.trim() !== ""
          ? info.currency.trim().toUpperCase()
          : "USD";
      const total = toFiniteNumber(info.total_balance);

      buckets.push({
        id: `balance-${currency.toLowerCase()}`,
        label: `Balance (${currency})`,
        remainingPct: null, // Balance API has no upper cap; never fabricate a percentage
        used: null,
        limit: null,
        remaining: total,
        unit: currency === "USD" ? "usd" : "credits",
        currency,
        resetAt: null,
      });
    }

    const validBalances = buckets.filter((b) => b.remaining !== null);
    if (rec.balance_infos.length > 0 && validBalances.length === 0) {
      const errObj = this.makeError(
        ctx,
        "INVALID_RESPONSE",
        "DeepSeek balance_infos contained no parseable numeric totals",
      );
      return {
        sourceId: this.id,
        sourceKind: this.kind,
        accounts: [
          {
            id: `${this.id}:primary`,
            sourceId: this.id,
            sourceKind: this.kind,
            provider: "deepseek",
            label: maskLabel("deepseek-account", "deepseek", 0),
            rawLabel: "deepseek-account",
            status: "UNKNOWN",
            remainingPct: null,
            resetAt: null,
            buckets,
            error: errObj,
          },
        ],
        errors: [errObj],
      };
    }

    const primaryBucket =
      validBalances.find((b) => b.currency === "USD") ?? validBalances[0];

    let status: AccountStatus;
    if (!isAvailable) {
      status = "EXHAUSTED";
    } else if (primaryBucket && primaryBucket.remaining !== null && primaryBucket.remaining <= 0) {
      status = "WARN";
    } else if (validBalances.length === 0) {
      status = "UNKNOWN";
    } else {
      status = "OK";
    }

    return {
      sourceId: this.id,
      sourceKind: this.kind,
      accounts: [
        {
          id: `${this.id}:primary`,
          sourceId: this.id,
          sourceKind: this.kind,
          provider: "deepseek",
          label: maskLabel("deepseek-account", "deepseek", 0),
          rawLabel: "deepseek-account",
          status,
          remainingPct: null,
          resetAt: null,
          buckets,
        },
      ],
      errors: [],
    };
  }
}
