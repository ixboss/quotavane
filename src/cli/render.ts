import type {
  AccountQuota,
  AccountStatus,
  ActiveUsage,
  HealthLevel,
  QuotaBucket,
  QuotaPool,
  QuotaSnapshot,
  WindowSummary,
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
  pin: string;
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
  pin: "▶",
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
  pin: ">",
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

function getPoolFamilyLabel(pool: QuotaPool): string {
  return pool.modelGroupLabel ?? pool.provider;
}

function getPoolEffectivePct(pool: QuotaPool): number | null {
  return pool.effectiveRemainingPct ?? pool.aggregateRemainingPct;
}

function findWindowSummary(
  pool: QuotaPool,
  kind: "5h" | "7d",
): WindowSummary | undefined {
  const summaries = pool.windowSummaries;
  if (!summaries || summaries.length === 0) {
    return undefined;
  }
  if (kind === "5h") {
    return summaries.find((w) => w.window === "5h");
  }
  return (
    summaries.find((w) => w.window === "7d") ??
    summaries.find((w) => w.window === "monthly")
  );
}

function findAccountWindowBucket(
  acc: AccountQuota,
  kind: "5h" | "7d",
): QuotaBucket | undefined {
  const buckets =
    acc.buckets.length > 0 ? acc.buckets : (acc.groups?.[0]?.buckets ?? []);
  if (kind === "5h") {
    return buckets.find((b) => (b.windowKind ?? b.window) === "5h");
  }
  return (
    buckets.find((b) => (b.windowKind ?? b.window) === "7d") ??
    buckets.find((b) => (b.windowKind ?? b.window) === "monthly")
  );
}

function formatWindowCell(
  summary: WindowSummary | undefined,
  nowMs: number,
  g: GlyphSet,
  ascii: boolean,
): string {
  if (!summary || summary.averageRemainingPct === null) {
    return "-";
  }
  const pctStr = `${Math.round(summary.averageRemainingPct)}%`;
  const rst = formatReset(summary.soonestResetAt, nowMs);
  if (rst === "-") {
    return pctStr;
  }
  return ascii ? `${pctStr} ${rst}` : `${pctStr} ${g.reset}${rst}`;
}

function renderActiveStrip(
  active: ActiveUsage | null | undefined,
  cols: number,
  g: GlyphSet,
): string | null {
  if (!active) {
    return null;
  }
  const target = active.model ?? active.modelGroup ?? active.provider ?? "active";
  const acct = active.label ? ` (${active.label})` : "";
  const line = `${g.pin} Active: ${target}${acct}`;
  return cols < 60 ? truncate(line, cols) : line;
}

function formatPoolMetric(pool: QuotaPool): string {
  const eff = getPoolEffectivePct(pool);
  if (eff !== null) {
    return `${Math.round(eff)}%`;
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
  const eff = acc.effectiveRemainingPct ?? acc.remainingPct;
  if (eff !== null) {
    return `${Math.round(eff)}%`;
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

  const activeLine = renderActiveStrip(snapshot.activeUsage, cols, g);

  if (cols < 60) {
    // Compact mobile layout (Termius, < 60 cols)
    const header = truncate(
      `QuotaVane ${healthGlyph(snapshot.health, g)} [${cacheTag}]`,
      cols,
    );
    lines.push(header);
    if (activeLine) {
      lines.push(activeLine);
    }
    lines.push(g.rule.repeat(Math.min(cols, 36)));

    if (snapshot.pools.length === 0) {
      lines.push("No quota pools available.");
    } else {
      for (const pool of snapshot.pools) {
        const icon = healthGlyph(pool.health, g);
        const family = getPoolFamilyLabel(pool);
        const ratio = `${pool.healthyAccounts}/${pool.totalAccounts}`;
        const w5 = findWindowSummary(pool, "5h");
        const w7 = findWindowSummary(pool, "7d");
        const rst = formatReset(
          pool.soonestResetAt ?? w5?.soonestResetAt ?? w7?.soonestResetAt ?? null,
          nowMs,
        );
        const rstPart =
          rst !== "-" ? ` ${ascii ? rst : `${g.reset}${rst}`}` : "";

        if (w5 || w7) {
          const winParts: string[] = [];
          if (w5 && w5.averageRemainingPct !== null) {
            winParts.push(`5h:${Math.round(w5.averageRemainingPct)}%`);
          }
          if (w7 && w7.averageRemainingPct !== null) {
            winParts.push(`${w7.window}:${Math.round(w7.averageRemainingPct)}%`);
          }
          const winText =
            winParts.length > 0 ? winParts.join(" ") : formatPoolMetric(pool);
          const deadTag = pool.deadAccounts > 0 ? ` ${pool.deadAccounts}!` : "";
          const row = `${icon} ${family} ${ratio}${deadTag} ${winText}${rstPart}`;
          lines.push(truncate(row, cols));
        } else {
          const metric = formatPoolMetric(pool);
          const deadTag = pool.deadAccounts > 0 ? ` ${pool.deadAccounts}!` : "";
          const row = `${icon} ${family} ${ratio}${deadTag} ${metric}${rstPart}`;
          lines.push(truncate(row, cols));
        }
      }
    }

    lines.push(...renderErrorsSection(snapshot, cols, g));
    return lines.join("\n");
  }

  // Wide aligned desktop table (Kitty / >= 60 cols)
  const tableWidth = Math.min(Math.max(cols, 60), 92);
  lines.push(
    `QuotaVane ${healthGlyph(snapshot.health, g)}  [${snapshot.health.toUpperCase()} | ${cacheTag}]`,
  );
  if (activeLine) {
    lines.push(activeLine);
  }
  lines.push(g.rule.repeat(tableWidth));
  lines.push(
    `${padRight("MODEL FAMILY", 14)} ${padRight("ACCTS", 8)} ${padRight("BOTTLENECK", 16)} ${padRight("5H", 13)} ${padRight("7D", 13)} STATUS`,
  );
  lines.push(g.rule.repeat(tableWidth));

  if (snapshot.pools.length === 0) {
    lines.push("No quota pools available.");
  } else {
    for (const pool of snapshot.pools) {
      const icon = healthGlyph(pool.health, g);
      const family = getPoolFamilyLabel(pool);
      const eff = getPoolEffectivePct(pool);
      const bottleneckCell =
        eff !== null
          ? `${renderBar(eff, 10, g)} ${padLeft(`${Math.round(eff)}%`, 4)}`
          : formatPoolMetric(pool);
      const accts =
        pool.deadAccounts > 0
          ? `${pool.healthyAccounts}/${pool.totalAccounts}(${pool.deadAccounts}!)`
          : `${pool.healthyAccounts}/${pool.totalAccounts}`;
      const w5 = findWindowSummary(pool, "5h");
      const w7 = findWindowSummary(pool, "7d");
      const cell5h = formatWindowCell(w5, nowMs, g, ascii);
      const cell7d = formatWindowCell(w7, nowMs, g, ascii);
      const statusText =
        pool.deadAccounts > 0
          ? `${icon} ${pool.deadAccounts} DEAD`
          : pool.health === "warn" && pool.bottleneckWindow
            ? `${icon} WARN (${pool.bottleneckWindow})`
            : `${icon} ${pool.health.toUpperCase()}`;

      lines.push(
        `${padRight(family, 14)} ${padRight(accts, 8)} ${padRight(bottleneckCell, 16)} ${padRight(cell5h, 13)} ${padRight(cell7d, 13)} ${statusText}`,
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

  const activeLine = renderActiveStrip(snapshot.activeUsage, cols, g);

  if (cols < 60) {
    lines.push(
      truncate(
        `QuotaVane ALL ${healthGlyph(snapshot.health, g)} [${cacheTag}]`,
        cols,
      ),
    );
    if (activeLine) {
      lines.push(activeLine);
    }
    lines.push(g.rule.repeat(Math.min(cols, 36)));

    if (snapshot.pools.length === 0) {
      lines.push("No accounts available.");
    } else {
      for (const pool of snapshot.pools) {
        const family = getPoolFamilyLabel(pool);
        lines.push(
          truncate(
            `[${family}] ${formatPoolMetric(pool)} (${pool.healthyAccounts}/${pool.totalAccounts})`,
            cols,
          ),
        );
        for (const acc of pool.accounts) {
          const icon = statusGlyph(acc.status, g);
          const drainMark = acc.isActiveDraining ? (ascii ? "*" : g.pin) : "";
          const b5 = findAccountWindowBucket(acc, "5h");
          const b7 = findAccountWindowBucket(acc, "7d");
          let metricPart: string;
          if (b5 || b7) {
            const parts: string[] = [];
            if (b5 && b5.remainingPct !== null) {
              parts.push(`5h:${Math.round(b5.remainingPct)}%`);
            }
            if (b7 && b7.remainingPct !== null) {
              parts.push(`${b7.windowKind ?? "7d"}:${Math.round(b7.remainingPct)}%`);
            }
            metricPart = parts.length > 0 ? parts.join(" ") : formatAccountMetric(acc);
          } else {
            metricPart = formatAccountMetric(acc);
          }
          const rst = formatReset(acc.resetAt, nowMs);
          const rstPart =
            rst !== "-" ? ` ${ascii ? rst : `${g.reset}${rst}`}` : "";
          const prefix = `${drainMark}${icon}`;
          const labelBudget = Math.max(
            6,
            cols - metricPart.length - rstPart.length - prefix.length - 4,
          );
          lines.push(
            truncate(
              ` ${prefix} ${truncate(acc.label, labelBudget)} ${metricPart}${rstPart}`,
              cols,
            ),
          );
        }
      }
    }

    lines.push(...renderErrorsSection(snapshot, cols, g));
    return lines.join("\n");
  }

  const tableWidth = Math.min(Math.max(cols, 60), 96);
  lines.push(
    `QuotaVane Accounts ${healthGlyph(snapshot.health, g)}  [${snapshot.health.toUpperCase()} | ${cacheTag}]`,
  );
  if (activeLine) {
    lines.push(activeLine);
  }
  lines.push(g.rule.repeat(tableWidth));

  if (snapshot.pools.length === 0) {
    lines.push("No accounts available.");
  } else {
    for (const pool of snapshot.pools) {
      const family = getPoolFamilyLabel(pool);
      const provTag =
        family.toLowerCase() !== pool.provider.toLowerCase()
          ? ` [${pool.provider}]`
          : "";
      lines.push(
        `${family.toUpperCase()}${provTag}  (${pool.healthyAccounts}/${pool.totalAccounts} ok${pool.deadAccounts > 0 ? `, ${pool.deadAccounts} dead` : ""})`,
      );
      for (const acc of pool.accounts) {
        const icon = statusGlyph(acc.status, g);
        const eff = acc.effectiveRemainingPct ?? acc.remainingPct;
        const metric = formatAccountMetric(acc);
        const bar = renderBar(eff, 10, g);
        const b5 = findAccountWindowBucket(acc, "5h");
        const b7 = findAccountWindowBucket(acc, "7d");
        const w5Str =
          b5 && b5.remainingPct !== null ? `5h:${Math.round(b5.remainingPct)}%` : "5h:-";
        const w7Str =
          b7 && b7.remainingPct !== null
            ? `${b7.windowKind === "monthly" ? "mo" : "7d"}:${Math.round(b7.remainingPct)}%`
            : "7d:-";
        const splitStr = b5 || b7 ? `${padRight(w5Str, 8)} ${padRight(w7Str, 8)}` : padRight("-", 17);
        const rst = formatReset(acc.resetAt, nowMs);
        const drainPrefix = acc.isActiveDraining ? `${g.pin} ` : "  ";
        const drainBadge = acc.isActiveDraining ? " [ACTIVE]" : "";
        lines.push(
          `${drainPrefix}${padRight(acc.label, 22)} ${padLeft(metric, 9)} ${bar}  ${splitStr} ${padRight(rst, 7)} ${icon} ${acc.status}${drainBadge}`,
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
    const code = shortProviderCode(pool.modelGroup ?? pool.provider);
    const eff = getPoolEffectivePct(pool);
    const metric =
      eff !== null
        ? `${Math.round(eff)}%`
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
    const code = shortProviderCode(pool.modelGroup ?? pool.provider);
    const eff = getPoolEffectivePct(pool);
    const metric =
      eff !== null
        ? `${Math.round(eff)}%`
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
