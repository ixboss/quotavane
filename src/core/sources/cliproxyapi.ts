import { parseRetryAfter } from "../cache.js";
import { maskLabel } from "../config.js";
import type {
  AccountStatus,
  CliProxyApiSourceConfig,
  InternalAccountQuota,
  QuotaBucket,
  QuotaSource,
  QuotaSourceContext,
  SourceError,
  SourceFetchResult,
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

    results.push({
      authIndex: authIndexRaw,
      provider,
      rawLabel,
    });
  }
  return results;
}

function extractBucketFromObject(
  obj: Record<string, unknown>,
  fallbackId: string,
): QuotaBucket | null {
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
  const usedPct = toFiniteNumber(obj.used_pct ?? obj.usedPct ?? obj.used_percent);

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

  const resetAt = toIsoDate(
    obj.reset_at ?? obj.resetAt ?? obj.reset_time ?? obj.resetTime,
  );
  const windowLabel =
    typeof obj.window === "string" ? obj.window : undefined;

  if (remainingPct === null && used === null && limit === null && remaining === null) {
    return null;
  }

  return {
    id,
    label,
    remainingPct,
    used,
    limit,
    remaining,
    unit: "pct",
    resetAt,
    ...(windowLabel ? { window: windowLabel } : {}),
  };
}

function parseQuotaPayload(
  payload: unknown,
): { buckets: QuotaBucket[]; remainingPct: number | null; resetAt: string | null } {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return { buckets: [], remainingPct: null, resetAt: null };
  }

  const rec = payload as Record<string, unknown>;
  const buckets: QuotaBucket[] = [];

  // 1. Array of buckets/windows/quotas
  const listCandidate = rec.buckets ?? rec.windows ?? rec.quotas;
  if (Array.isArray(listCandidate)) {
    for (let i = 0; i < listCandidate.length; i++) {
      const item = listCandidate[i];
      if (typeof item === "object" && item !== null && !Array.isArray(item)) {
        const b = extractBucketFromObject(item as Record<string, unknown>, `window-${i + 1}`);
        if (b) {
          buckets.push(b);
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
        const b = extractBucketFromObject(win as Record<string, unknown>, label);
        if (b) {
          buckets.push(b);
        }
      }
    }
  }

  // 3. Models map or array (Antigravity / Gemini)
  if (rec.models && typeof rec.models === "object") {
    if (Array.isArray(rec.models)) {
      for (let i = 0; i < rec.models.length; i++) {
        const item = rec.models[i];
        if (typeof item === "object" && item !== null && !Array.isArray(item)) {
          const b = extractBucketFromObject(item as Record<string, unknown>, `model-${i + 1}`);
          if (b) {
            buckets.push(b);
          }
        }
      }
    } else {
      for (const [modelName, val] of Object.entries(rec.models as Record<string, unknown>)) {
        if (val && typeof val === "object" && !Array.isArray(val)) {
          const modelObj = val as Record<string, unknown>;
          const quotaObj =
            modelObj.quotaInfo &&
            typeof modelObj.quotaInfo === "object" &&
            !Array.isArray(modelObj.quotaInfo)
              ? (modelObj.quotaInfo as Record<string, unknown>)
              : modelObj;
          const b = extractBucketFromObject(quotaObj, modelName);
          if (b) {
            buckets.push(b);
          }
        }
      }
    }
  }

  // 4. Top-level fields fallback
  if (buckets.length === 0) {
    const top = extractBucketFromObject(rec, "default");
    if (top) {
      buckets.push(top);
    }
  }

  const validPcts = buckets
    .map((b) => b.remainingPct)
    .filter((v): v is number => v !== null);
  const remainingPct = validPcts.length > 0 ? Math.min(...validPcts) : null;

  const resetCandidates = buckets
    .map((b) => b.resetAt)
    .concat(toIsoDate(rec.reset_at ?? rec.resetAt))
    .filter((v): v is string => v !== null)
    .sort((a, b) => Date.parse(a) - Date.parse(b));

  return {
    buckets,
    remainingPct,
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
  private readonly baseUrl: string;
  private readonly managementKey?: string;

  constructor(config: CliProxyApiSourceConfig, index = 0) {
    this.id = config.id?.trim() || `cpa-${index + 1}`;
    this.baseUrl = config.url.trim().replace(/\/+$/, "");
    this.managementKey = config.managementKey?.trim() || undefined;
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
      const retryMs = parseRetryAfter(
        authFilesRes.headers.get("retry-after"),
        ctx.now(),
      );
      const retryAfterAt = retryMs ? new Date(retryMs).toISOString() : null;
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
        const retryMs = parseRetryAfter(
          providersRes.headers.get("retry-after"),
          ctx.now(),
        );
        const retryAfterAt = retryMs ? new Date(retryMs).toISOString() : null;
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
      const retryMs = parseRetryAfter(res.headers.get("retry-after"), ctx.now());
      const retryAfterAt = retryMs ? new Date(retryMs).toISOString() : null;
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
        const retryMs = parseRetryAfter(retryHeader, ctx.now());
        const retryAfterAt = retryMs ? new Date(retryMs).toISOString() : null;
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

    const { buckets, remainingPct, resetAt } = parseQuotaPayload(parsed);

    let status: AccountStatus;
    if (remainingPct === null) {
      status = "UNKNOWN";
    } else if (remainingPct <= 0) {
      status = "EXHAUSTED";
    } else if (remainingPct < ctx.warnThresholdPct) {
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
        resetAt,
        buckets,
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
