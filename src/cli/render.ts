import type {
  AccountQuota,
  AccountStatus,
  HealthLevel,
  QuotaPool,
  QuotaSnapshot,
} from "../core/types.js";

export interface RenderOptions {
  ascii?: boolean;
  columns?: number;
  nowMs?: number;
  stale?: boolean;
}

interface GlyphSet {
  ok: string;
  warn: string;
  dead: string;
  err: string;
  barFull: string;
  barEmpty: string;
  rule: string;
  reset: string;
}

const UNICODE_GLYPHS: GlyphSet = {
  ok: "●",
  warn: "▲",
  dead: "✖",
  err: "✖",
  barFull: "█",
  barEmpty: "░",
  rule: "─",
  reset: "↻",
};

const ASCII_GLYPHS: GlyphSet = {
  ok: "[OK]",
  warn: "[!]",
  dead: "[X]",
  err: "[X]",
  barFull: "#",
  barEmpty: "-",
  rule: "-",
  reset: "rst",
};

function getGlyphs(ascii: boolean): GlyphSet {
  return ascii ? ASCII_GLYPHS : UNICODE_GLYPHS;
}

function getColumns(opts?: RenderOptions): number {
  if (typeof opts?.columns === "number" && opts.columns > 0) {
    return opts.columns;
  }
  const stdoutCols = process.stdout.columns;
  if (typeof stdoutCols === "number" && stdoutCols > 0) {
    return stdoutCols;
  }
  return 80;
}

function healthGlyph(health: HealthLevel, g: GlyphSet): string {
  switch (health) {
    case "ok":
      return g.ok;
    case "warn":
      return g.warn;
    case "dead":
      return g.dead;
    case "error":
      return g.err;
  }
}

function statusGlyph(status: AccountStatus, g: GlyphSet): string {
  switch (status) {
    case "OK":
      return g.ok;
    case "WARN":
    case "EXHAUSTED":
    case "RATE_LIMITED":
      return g.warn;
    case "AUTH_DEAD":
      return g.dead;
    case "ERR":
    case "UNKNOWN":
      return g.err;
  }
}

function padRight(text: string, width: number): string {
  if (text.length >= width) {
    return text.slice(0, width);
  }
  return text + " ".repeat(width - text.length);
}

function padLeft(text: string, width: number): string {
  if (text.length >= width) {
    return text;
  }
  return " ".repeat(width - text.length) + text;
}

function truncate(text: string, maxLen: number): string {
  if (text.length <= maxLen) {
    return text;
  }
  if (maxLen <= 1) {
    return text.slice(0, maxLen);
  }
  return `${text.slice(0, maxLen - 1)}~`;
}

function formatReset(iso: string | null, nowMs: number): string {
  if (!iso) {
    return "-";
  }
  const targetMs = Date.parse(iso);
  if (!Number.isFinite(targetMs)) {
    return "-";
  }
  const diffSec = Math.floor((targetMs - nowMs) / 1000);
  if (diffSec <= 0) {
    return "now";
  }
  if (diffSec < 60) {
    return "<1m";
  }
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) {
    return `${mins}m`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) {
    return remMins > 0 ? `${hours}h${remMins}m` : `${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d${remHours}h` : `${days}d`;
}

function renderBar(pct: number | null, width: number, g: GlyphSet): string {
  if (pct === null || !Number.isFinite(pct)) {
    return g.barEmpty.repeat(width);
  }
  const clamped = Math.max(0, Math.min(100, pct));
  const filled = Math.round((clamped / 100) * width);
  return g.barFull.repeat(filled) + g.barEmpty.repeat(width - filled);
}

function formatPoolMetric(pool: QuotaPool): string {
  if (pool.aggregateRemainingPct !== null) {
    return `${Math.round(pool.aggregateRemainingPct)}%`;
  }
  if (pool.summaryNote) {
    return pool.summaryNote;
  }
  if (pool.deadAccounts > 0) {
    return "DEAD";
  }
  if (pool.errorAccounts > 0) {
    return "ERR";
  }
  return "N/A";
}

function formatAccountMetric(acc: AccountQuota): string {
  if (acc.remainingPct !== null) {
    return `${Math.round(acc.remainingPct)}%`;
  }
  const moneyBucket = acc.buckets.find(
    (b) => (b.unit === "usd" || b.unit === "credits") && b.remaining !== null,
  );
  if (moneyBucket && moneyBucket.remaining !== null) {
    const cur = moneyBucket.currency || "USD";
    return cur === "USD"
      ? `$${moneyBucket.remaining.toFixed(2)}`
      : `${moneyBucket.remaining.toFixed(2)} ${cur}`;
  }
  const usageBucket = acc.buckets.find(
    (b) => b.unit === "usd" && b.used !== null && b.limit === null,
  );
  if (usageBucket && usageBucket.used !== null) {
    return `$${usageBucket.used.toFixed(2)} used`;
  }
  if (acc.status === "AUTH_DEAD") {
    return "DEAD";
  }
  if (acc.status === "RATE_LIMITED") {
    return "429";
  }
  if (acc.status === "ERR") {
    return "ERR";
  }
  return "N/A";
}

function shortProviderCode(provider: string): string {
  const p = provider.toLowerCase();
  switch (p) {
    case "antigravity":
      return "ag";
    case "codex":
      return "cx";
    case "claude":
    case "anthropic":
      return "cl";
    case "gemini":
      return "gm";
    case "openrouter":
      return "or";
    case "deepseek":
      return "ds";
    default:
      return p.slice(0, 4);
  }
}

function renderErrorsSection(
  snapshot: QuotaSnapshot,
  cols: number,
  g: GlyphSet,
): string[] {
  if (snapshot.errors.length === 0) {
    return [];
  }
  const lines: string[] = [];
  lines.push("");
  lines.push(`${g.err} Errors (${snapshot.errors.length}):`);
  for (const err of snapshot.errors) {
    const line = `  ${err.sourceId} [${err.code}]: ${err.message}`;
    lines.push(cols < 60 ? truncate(line, cols) : line);
    if (err.hint) {
      const hintLine = `    hint: ${err.hint}`;
      lines.push(cols < 60 ? truncate(hintLine, cols) : hintLine);
    }
  }
  return lines;
}

export function renderDefault(
  snapshot: QuotaSnapshot,
  opts?: RenderOptions,
): string {
  const ascii = Boolean(opts?.ascii);
  const g = getGlyphs(ascii);
  const cols = getColumns(opts);
  const nowMs = opts?.nowMs ?? Date.now();
  const lines: string[] = [];

  const cacheTag = snapshot.fromCache
    ? snapshot.stale
      ? "stale"
      : "cache"
    : "live";

  if (cols < 60) {
    // Compact mobile layout (Termius)
    const header = truncate(
      `QuotaVane ${healthGlyph(snapshot.health, g)} [${cacheTag}]`,
      cols,
    );
    lines.push(header);
    lines.push(g.rule.repeat(Math.min(cols, 36)));

    if (snapshot.pools.length === 0) {
      lines.push("No quota pools available.");
    } else {
      for (const pool of snapshot.pools) {
        const icon = healthGlyph(pool.health, g);
        const metric = formatPoolMetric(pool);
        const ratio = `${pool.healthyAccounts}/${pool.totalAccounts}`;
        const deadTag = pool.deadAccounts > 0 ? ` ${pool.deadAccounts}!` : "";
        const rst = formatReset(pool.soonestResetAt, nowMs);
        const rstPart = rst !== "-" ? ` ${g.reset}${rst}` : "";
        const row = `${icon} ${pool.provider} ${metric} (${ratio}${deadTag})${rstPart}`;
        lines.push(truncate(row, cols));
      }
    }

    lines.push(...renderErrorsSection(snapshot, cols, g));
    return lines.join("\n");
  }

  // Wide aligned desktop table (Kitty / >= 60 cols)
  const tableWidth = Math.min(cols, 84);
  lines.push(
    `QuotaVane ${healthGlyph(snapshot.health, g)}  [${snapshot.health.toUpperCase()} | ${cacheTag}]`,
  );
  lines.push(g.rule.repeat(tableWidth));
  lines.push(
    `${padRight("PROVIDER", 15)} ${padRight("QUOTA", 12)} ${padRight("BAR", 12)} ${padRight("ACCTS", 10)} ${padRight("RESET", 9)} STATUS`,
  );
  lines.push(g.rule.repeat(tableWidth));

  if (snapshot.pools.length === 0) {
    lines.push("No quota pools available.");
  } else {
    for (const pool of snapshot.pools) {
      const icon = healthGlyph(pool.health, g);
      const metric = formatPoolMetric(pool);
      const bar = renderBar(pool.aggregateRemainingPct, 10, g);
      const accts =
        pool.deadAccounts > 0
          ? `${pool.healthyAccounts}/${pool.totalAccounts} (${pool.deadAccounts}!)`
          : `${pool.healthyAccounts}/${pool.totalAccounts}`;
      const rst = formatReset(pool.soonestResetAt, nowMs);
      const statusText =
        pool.deadAccounts > 0
          ? `${icon} ${pool.deadAccounts} DEAD`
          : `${icon} ${pool.health.toUpperCase()}`;

      lines.push(
        `${padRight(pool.provider, 15)} ${padRight(metric, 12)} ${padRight(bar, 12)} ${padRight(accts, 10)} ${padRight(rst, 9)} ${statusText}`,
      );
    }
  }

  lines.push(...renderErrorsSection(snapshot, cols, g));
  return lines.join("\n");
}

export function renderAll(
  snapshot: QuotaSnapshot,
  opts?: RenderOptions,
): string {
  const ascii = Boolean(opts?.ascii);
  const g = getGlyphs(ascii);
  const cols = getColumns(opts);
  const nowMs = opts?.nowMs ?? Date.now();
  const lines: string[] = [];

  const cacheTag = snapshot.fromCache
    ? snapshot.stale
      ? "stale"
      : "cache"
    : "live";

  if (cols < 60) {
    lines.push(
      truncate(
        `QuotaVane ALL ${healthGlyph(snapshot.health, g)} [${cacheTag}]`,
        cols,
      ),
    );
    lines.push(g.rule.repeat(Math.min(cols, 36)));

    if (snapshot.pools.length === 0) {
      lines.push("No accounts available.");
    } else {
      for (const pool of snapshot.pools) {
        lines.push(
          truncate(
            `[${pool.provider}] ${formatPoolMetric(pool)} (${pool.healthyAccounts}/${pool.totalAccounts})`,
            cols,
          ),
        );
        for (const acc of pool.accounts) {
          const icon = statusGlyph(acc.status, g);
          const metric = formatAccountMetric(acc);
          const rst = formatReset(acc.resetAt, nowMs);
          const rstPart = rst !== "-" ? ` ${g.reset}${rst}` : "";
          const labelBudget = Math.max(8, cols - metric.length - rstPart.length - icon.length - 4);
          lines.push(
            truncate(
              ` ${icon} ${truncate(acc.label, labelBudget)} ${metric}${rstPart}`,
              cols,
            ),
          );
        }
      }
    }

    lines.push(...renderErrorsSection(snapshot, cols, g));
    return lines.join("\n");
  }

  const tableWidth = Math.min(cols, 92);
  lines.push(
    `QuotaVane Accounts ${healthGlyph(snapshot.health, g)}  [${snapshot.health.toUpperCase()} | ${cacheTag}]`,
  );
  lines.push(g.rule.repeat(tableWidth));

  if (snapshot.pools.length === 0) {
    lines.push("No accounts available.");
  } else {
    for (const pool of snapshot.pools) {
      lines.push(
        `${pool.provider.toUpperCase()}  (${pool.healthyAccounts}/${pool.totalAccounts} ok${pool.deadAccounts > 0 ? `, ${pool.deadAccounts} dead` : ""})`,
      );
      for (const acc of pool.accounts) {
        const icon = statusGlyph(acc.status, g);
        const metric = formatAccountMetric(acc);
        const bar = renderBar(acc.remainingPct, 10, g);
        const rst = formatReset(acc.resetAt, nowMs);
        lines.push(
          `  ${padRight(acc.label, 24)} ${padLeft(metric, 10)}  ${bar}  ${padRight(rst, 8)} ${icon} ${acc.status}`,
        );
      }
      lines.push("");
    }
    if (lines[lines.length - 1] === "") {
      lines.pop();
    }
  }

  lines.push(...renderErrorsSection(snapshot, cols, g));
  return lines.join("\n");
}

export function renderOneline(
  snapshot: QuotaSnapshot,
  opts?: RenderOptions,
): string {
  const ascii = Boolean(opts?.ascii);
  const g = getGlyphs(ascii);
  const icon = healthGlyph(snapshot.health, g);

  if (snapshot.pools.length === 0) {
    const code = snapshot.errors[0]?.code ?? "EMPTY";
    return `qv ${icon} ${code}`;
  }

  const parts = snapshot.pools.map((pool) => {
    const code = shortProviderCode(pool.provider);
    const metric =
      pool.aggregateRemainingPct !== null
        ? `${Math.round(pool.aggregateRemainingPct)}%`
        : pool.summaryNote?.split(" ")[0] ??
          (pool.deadAccounts > 0 ? "DEAD" : "N/A");
    const countPart =
      pool.totalAccounts > 1
        ? `(${pool.healthyAccounts}/${pool.totalAccounts}${pool.deadAccounts > 0 ? `,${pool.deadAccounts}!` : ""})`
        : pool.deadAccounts > 0
          ? "(!)"
          : "";
    return `${code}:${metric}${countPart}`;
  });

  return `qv ${icon} ${parts.join(" ")}`;
}

export function renderStatusline(
  snapshot: QuotaSnapshot | null,
  opts?: RenderOptions,
): string {
  const stale = opts?.stale ?? snapshot?.stale ?? true;
  const suffix = stale ? "~" : "";

  if (!snapshot) {
    return `qv --${suffix}`;
  }

  if (snapshot.pools.length === 0) {
    const code = snapshot.errors[0]?.code ?? "ERR";
    return `qv ${code}${suffix}`;
  }

  const parts = snapshot.pools.slice(0, 4).map((pool) => {
    const code = shortProviderCode(pool.provider);
    const metric =
      pool.aggregateRemainingPct !== null
        ? `${Math.round(pool.aggregateRemainingPct)}%`
        : pool.summaryNote?.split(" ")[0] ??
          (pool.deadAccounts > 0 ? "DEAD" : "N/A");
    const deadMark = pool.deadAccounts > 0 ? "!" : "";
    return `${code}:${metric}${deadMark}`;
  });

  return `qv ${parts.join(" ")}${suffix}`;
}

export function renderJson(snapshot: QuotaSnapshot): string {
  return JSON.stringify(snapshot, null, 2);
}
