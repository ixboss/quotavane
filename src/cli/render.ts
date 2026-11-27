import {
  compareAccountPriority,
  formatLogicalHealthSummary,
  summarizeAccountHealth,
} from "../core/engine.js";
import type {
  AccountQuota,
  AccountStatus,
  ActiveUsage,
  HealthLevel,
  ModelCooldown,
  QuotaBucket,
  QuotaPool,
  QuotaSnapshot,
  RoutingInfo,
} from "../core/types.js";

export interface RenderOptions {
  ascii?: boolean;
  columns?: number;
  compact?: boolean;
  nowMs?: number;
  stale?: boolean;
  color?: boolean;
  noColor?: boolean;
  isTTY?: boolean;
  env?: NodeJS.ProcessEnv;
}

const ANSI_RE = /\x1b\[[0-9;]*m/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_RE, "");
}

export function visibleLength(text: string): number {
  return stripAnsi(text).length;
}

export function shouldUseColor(
  opts?: Pick<RenderOptions, "color" | "noColor" | "isTTY" | "env" | "ascii">,
): boolean {
  if (opts?.noColor === true || opts?.color === false) {
    return false;
  }
  const env = opts?.env ?? process.env;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") {
    return false;
  }
  if (env.TERM?.toLowerCase() === "dumb") {
    return false;
  }
  if (opts?.ascii === true && opts?.color !== true) {
    return false;
  }
  if (opts?.color !== undefined) {
    return opts.color;
  }
  return Boolean(opts?.isTTY ?? process.stdout.isTTY);
}

interface AnsiStyler {
  enabled: boolean;
  emerald(text: string): string;
  amber(text: string): string;
  red(text: string): string;
  cyan(text: string): string;
  dim(text: string): string;
  bold(text: string): string;
  byPct(pct: number | null, text: string): string;
  byHealth(health: HealthLevel, text: string): string;
  byStatus(status: AccountStatus, text: string): string;
}

function makeStyler(enabled: boolean): AnsiStyler {
  const wrap = (code: string, text: string): string =>
    enabled && text.length > 0 ? `\x1b[${code}m${text}\x1b[0m` : text;
  const emerald = (t: string) => wrap("32", t);
  const amber = (t: string) => wrap("33", t);
  const red = (t: string) => wrap("31", t);
  const cyan = (t: string) => wrap("36", t);
  const dim = (t: string) => wrap("2", t);
  const bold = (t: string) => wrap("1", t);
  return {
    enabled,
    emerald,
    amber,
    red,
    cyan,
    dim,
    bold,
    byPct(pct: number | null, text: string): string {
      if (pct === null || !Number.isFinite(pct)) {
        return red(text);
      }
      if (pct >= 70) {
        return emerald(text);
      }
      if (pct >= 30) {
        return amber(text);
      }
      return red(text);
    },
    byHealth(health: HealthLevel, text: string): string {
      switch (health) {
        case "ok":
          return emerald(text);
        case "warn":
          return amber(text);
        case "dead":
        case "error":
          return red(text);
      }
    },
    byStatus(status: AccountStatus, text: string): string {
      switch (status) {
        case "OK":
          return emerald(text);
        case "WARN":
        case "EXHAUSTED":
        case "RATE_LIMITED":
          return amber(text);
        case "AUTH_DEAD":
        case "ERR":
        case "UNKNOWN":
          return red(text);
        case "DISABLED":
          return dim(text);
      }
    },
  };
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
  dot: string;
  vbar: string;
  down: string;
  up: string;
  cooldown: string;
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
  dot: "·",
  vbar: "│",
  down: "▼",
  up: "▲",
  cooldown: "⏳ Cooldown:",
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
  dot: "|",
  vbar: "|",
  down: "v",
  up: "^",
  cooldown: "Cooldown:",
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
  const stderrCols = process.stderr.columns;
  if (typeof stderrCols === "number" && stderrCols > 0) {
    return stderrCols;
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
    case "DISABLED":
      return g.dot;
    case "ERR":
    case "UNKNOWN":
      return g.err;
  }
}

function statusSeverity(status: AccountStatus): number {
  switch (status) {
    case "AUTH_DEAD":
      return 6;
    case "ERR":
      return 5;
    case "RATE_LIMITED":
      return 4;
    case "EXHAUSTED":
      return 3;
    case "WARN":
      return 2;
    case "UNKNOWN":
      return 1;
    case "OK":
      return 0;
    case "DISABLED":
      return -1;
  }
}

function padRight(text: string, width: number): string {
  const vis = visibleLength(text);
  if (vis >= width) {
    return truncate(text, width);
  }
  return text + " ".repeat(width - vis);
}

function padLeft(text: string, width: number): string {
  const vis = visibleLength(text);
  if (vis >= width) {
    return text;
  }
  return " ".repeat(width - vis) + text;
}

function truncate(text: string, maxLen: number): string {
  if (maxLen <= 0) {
    return "";
  }
  if (visibleLength(text) <= maxLen) {
    return text;
  }
  if (maxLen === 1) {
    return stripAnsi(text).slice(0, 1);
  }
  const target = maxLen - 1;
  let out = "";
  let vis = 0;
  let hasAnsi = false;
  let i = 0;
  while (i < text.length && vis < target) {
    if (text[i] === "\x1b" && text[i + 1] === "[") {
      const mIdx = text.indexOf("m", i + 2);
      if (mIdx !== -1) {
        const seq = text.slice(i, mIdx + 1);
        out += seq;
        hasAnsi = seq !== "\x1b[0m";
        i = mIdx + 1;
        continue;
      }
    }
    out += text[i];
    vis++;
    i++;
  }
  out += "~";
  if (hasAnsi) {
    out += "\x1b[0m";
  }
  return out;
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
  if (acc.status === "DISABLED" || acc.disabled === true) {
    return "DISABLED";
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

function categorySortRank(id: string): number {
  switch (id.toLowerCase()) {
    case "gemini":
      return 0;
    case "claude":
      return 1;
    case "codex":
      return 2;
    default:
      return 3;
  }
}

function formatPoolAvgName(pool: QuotaPool): string {
  const raw = getPoolFamilyLabel(pool);
  if (/^gemini\s+models?$/i.test(raw)) {
    return "Gemini";
  }
  return raw;
}

function formatWideCategoryName(
  groupId: string,
  groupLabel: string,
  provider: string,
): string {
  if (groupId === "gemini" && provider === "antigravity" && /^gemini$/i.test(groupLabel)) {
    return "Gemini Models";
  }
  if (/claude.*gpt/i.test(groupLabel)) {
    return "Claude & GPT";
  }
  return groupLabel;
}

function formatCompactCategoryName(groupId: string, groupLabel: string): string {
  if (groupId === "gemini" || /^gemini/i.test(groupLabel)) {
    return "Gemini";
  }
  if (groupId === "claude" || /^claude/i.test(groupLabel)) {
    return "Claude";
  }
  if (groupId === "codex" || /^codex/i.test(groupLabel)) {
    return "Codex";
  }
  return truncate(groupLabel, 7);
}

function formatRoutingHeader(routing: RoutingInfo | undefined): string | null {
  if (!routing) {
    return null;
  }
  if (routing.strategy && routing.sessionAffinity) {
    const ttl = routing.sessionAffinityTtl ? ` ${routing.sessionAffinityTtl}` : "";
    return `Routing: ${routing.strategy} (sticky${ttl})`;
  }
  return `Routing: ${routing.badge}`;
}

interface AccountCardCategory {
  id: string;
  label: string;
  compactLabel: string;
  bucket7d?: QuotaBucket;
  bucket5h?: QuotaBucket;
  effectiveRemainingPct: number | null;
  resetAt: string | null;
  deltaPct?: number | null;
  deltaWindowMin?: number | null;
  fallbackMetric: string;
}

interface AccountCard {
  id: string;
  provider: string;
  label: string;
  status: AccountStatus;
  isActiveDraining: boolean;
  recentRequests10m?: number;
  recentRequests1h?: number;
  cooldowns: ModelCooldown[];
  categories: AccountCardCategory[];
}

function buildAccountCards(snapshot: QuotaSnapshot, nowMs: number): AccountCard[] {
  const byId = new Map<string, AccountCard>();
  const orderedPools = [...snapshot.pools].sort(
    (a, b) =>
      a.provider.localeCompare(b.provider) ||
      categorySortRank(a.modelGroup ?? "") - categorySortRank(b.modelGroup ?? "") ||
      (a.modelGroup ?? "").localeCompare(b.modelGroup ?? ""),
  );

  for (const pool of orderedPools) {
    const groupId = (pool.modelGroup ?? pool.provider).toLowerCase();
    const rawGroupLabel = getPoolFamilyLabel(pool);

    for (const acc of pool.accounts) {
      let card = byId.get(acc.id);
      if (!card) {
        const activeCds = (acc.cooldowns ?? []).filter(
          (cd) => Number.isFinite(Date.parse(cd.resetsAt)) && Date.parse(cd.resetsAt) > nowMs,
        );
        card = {
          id: acc.id,
          provider: acc.provider.toLowerCase(),
          label: acc.label,
          status: acc.status,
          isActiveDraining: acc.isActiveDraining === true,
          recentRequests10m: acc.recentRequests10m,
          recentRequests1h: acc.recentRequests1h,
          cooldowns: activeCds,
          categories: [],
        };
        byId.set(acc.id, card);
      } else {
        if (statusSeverity(acc.status) > statusSeverity(card.status)) {
          card.status = acc.status;
        }
        if (acc.isActiveDraining) {
          card.isActiveDraining = true;
        }
        if (
          acc.recentRequests10m !== undefined &&
          (card.recentRequests10m === undefined || acc.recentRequests10m > card.recentRequests10m)
        ) {
          card.recentRequests10m = acc.recentRequests10m;
        }
        if (
          acc.recentRequests1h !== undefined &&
          (card.recentRequests1h === undefined || acc.recentRequests1h > card.recentRequests1h)
        ) {
          card.recentRequests1h = acc.recentRequests1h;
        }
        if (acc.cooldowns && acc.cooldowns.length > 0 && card.cooldowns.length === 0) {
          card.cooldowns = acc.cooldowns.filter(
            (cd) => Number.isFinite(Date.parse(cd.resetsAt)) && Date.parse(cd.resetsAt) > nowMs,
          );
        }
      }

      if (card.categories.some((c) => c.id === groupId)) {
        continue;
      }

      const b5 = findAccountWindowBucket(acc, "5h");
      const b7 = findAccountWindowBucket(acc, "7d");
      const grp = acc.groups?.[0];

      card.categories.push({
        id: groupId,
        label: formatWideCategoryName(groupId, rawGroupLabel, card.provider),
        compactLabel: formatCompactCategoryName(groupId, rawGroupLabel),
        bucket7d: b7,
        bucket5h: b5,
        effectiveRemainingPct: acc.effectiveRemainingPct ?? acc.remainingPct,
        resetAt: acc.resetAt,
        deltaPct: acc.deltaPct ?? grp?.deltaPct,
        deltaWindowMin: acc.deltaWindowMin ?? grp?.deltaWindowMin,
        fallbackMetric: formatAccountMetric(acc),
      });
    }
  }

  for (const card of byId.values()) {
    card.categories.sort(
      (a, b) =>
        categorySortRank(a.id) - categorySortRank(b.id) ||
        a.label.localeCompare(b.label),
    );
  }

  return [...byId.values()].sort(compareAccountPriority);
}

function renderActiveStrip(
  active: ActiveUsage | null | undefined,
  maxWidth: number,
  g: GlyphSet,
  st: AnsiStyler,
): string | null {
  if (!active || !active.model) {
    return null;
  }
  const acct = active.label ? ` ${st.dim(`(${active.label})`)}` : "";
  const line = `${st.cyan(`${g.pin} Active:`)} ${active.model}${acct}`;
  return truncate(line, maxWidth);
}

function renderErrorsSection(
  snapshot: QuotaSnapshot,
  maxWidth: number,
  g: GlyphSet,
  st: AnsiStyler,
): string[] {
  if (snapshot.errors.length === 0) {
    return [];
  }
  const lines: string[] = [];
  lines.push("");
  lines.push(truncate(st.red(`${g.err} Errors (${snapshot.errors.length}):`), maxWidth));
  for (const err of snapshot.errors) {
    lines.push(truncate(`  ${err.sourceId} [${st.red(err.code)}]: ${err.message}`, maxWidth));
    if (err.hint) {
      lines.push(truncate(st.dim(`    hint: ${err.hint}`), maxWidth));
    }
  }
  return lines;
}

function styleLogicalHealthSummary(
  snapshot: QuotaSnapshot,
  sep: string,
  st: AnsiStyler,
): string {
  const counts = summarizeAccountHealth(snapshot.pools);
  const sepStyled = st.dim(sep);

  if (counts.total === 0) {
    const plain = formatLogicalHealthSummary(counts, snapshot.health, sep);
    return st.byHealth(snapshot.health, plain);
  }

  const parts: string[] = [
    st.emerald(`${counts.reachable}/${counts.total} OK`),
  ];
  if (counts.dead > 0) {
    parts.push(st.red(`${counts.dead} DEAD`));
  }
  if (counts.low > 0) {
    parts.push(st.amber(`${counts.low} LOW`));
  }
  return parts.join(sepStyled);
}

function renderAccountCardsView(
  snapshot: QuotaSnapshot,
  opts: RenderOptions | undefined,
  detailed: boolean,
): string {
  const ascii = Boolean(opts?.ascii);
  const g = getGlyphs(ascii);
  const st = makeStyler(shouldUseColor(opts));
  const cols = getColumns(opts);
  const nowMs = opts?.nowMs ?? Date.now();
  const isNarrow = Boolean(opts?.compact) || cols < 58;
  const maxWidth = isNarrow ? Math.min(cols, 42) : cols;

  const cacheTag = snapshot.fromCache
    ? snapshot.stale
      ? "stale"
      : "cache"
    : "live";

  const cards = buildAccountCards(snapshot, nowMs);
  const counts = summarizeAccountHealth(snapshot.pools);

  const effectiveHealth: HealthLevel =
    counts.total === 0
      ? snapshot.health
      : counts.dead > 0
        ? counts.authDead > 0
          ? "dead"
          : "error"
        : counts.low > 0
          ? "warn"
          : snapshot.health;

  const sep = ` ${g.dot} `;
  const sepStyled = st.dim(sep);
  const headerGlyph = st.byHealth(effectiveHealth, healthGlyph(effectiveHealth, g));
  const healthSummary = styleLogicalHealthSummary(snapshot, sep, st);

  const orderedPools = [...snapshot.pools].sort(
    (a, b) =>
      a.provider.localeCompare(b.provider) ||
      categorySortRank(a.modelGroup ?? "") - categorySortRank(b.modelGroup ?? "") ||
      (a.modelGroup ?? "").localeCompare(b.modelGroup ?? ""),
  );

  const lines: string[] = [];

  if (isNarrow) {
    // Narrow / --compact mode: strictly <= min(cols, 42) visible chars/line, ZERO wrapping
    lines.push(
      truncate(
        `${st.bold("QuotaVane")} ${headerGlyph} ${healthSummary}${sepStyled}${st.dim(cacheTag)}`,
        maxWidth,
      ),
    );
    if (snapshot.routing) {
      lines.push(truncate(`Route: ${st.dim(snapshot.routing.badge)}`, maxWidth));
    }
    if (orderedPools.length > 0) {
      const avgParts = orderedPools.map((p) => {
        const eff = getPoolEffectivePct(p);
        const metric = formatPoolMetric(p);
        const styledMetric =
          eff !== null
            ? st.byPct(eff, metric)
            : p.deadAccounts > 0 || p.errorAccounts > 0
              ? st.red(metric)
              : metric;
        return `${formatPoolAvgName(p)} ${styledMetric}`;
      });
      lines.push(truncate(`Avg: ${avgParts.join(sepStyled)}`, maxWidth));
    }
    const activeLine = renderActiveStrip(snapshot.activeUsage, maxWidth, g, st);
    if (activeLine) {
      lines.push(activeLine);
    }

    if (cards.length === 0) {
      lines.push(truncate("No quota accounts available.", maxWidth));
      lines.push(...renderErrorsSection(snapshot, maxWidth, g, st));
      return lines.join("\n");
    }

    for (const card of cards) {
      const prefixPlain = card.isActiveDraining ? `${g.pin} ` : "";
      const prefix = card.isActiveDraining ? st.cyan(prefixPlain) : "";
      const liveTagPlain = card.isActiveDraining
        ? card.recentRequests10m && card.recentRequests10m > 0
          ? ` RECENT(${card.recentRequests10m})`
          : " RECENT"
        : "";
      const liveTag = liveTagPlain ? st.cyan(liveTagPlain) : "";
      const stGlyphPlain = ` ${statusGlyph(card.status, g)}`;
      const stGlyph = ` ${st.byStatus(card.status, statusGlyph(card.status, g))}`;
      const labelBudget = Math.max(
        6,
        maxWidth - prefixPlain.length - liveTagPlain.length - stGlyphPlain.length,
      );
      lines.push(
        truncate(
          `${prefix}${truncate(card.label, labelBudget)}${liveTag}${stGlyph}`,
          maxWidth,
        ),
      );

      for (const cat of card.categories) {
        const b7 = cat.bucket7d;
        const b5 = cat.bucket5h;
        const namePart = padRight(cat.compactLabel, 6);
        let row: string;
        if (b7 || b5) {
          const barPct =
            cat.effectiveRemainingPct ?? b7?.remainingPct ?? b5?.remainingPct ?? null;
          const miniBar = st.byPct(barPct, renderBar(barPct, 5, g));
          const parts: string[] = [];
          if (b7 && b7.remainingPct !== null) {
            const winLbl = b7.windowKind === "monthly" ? "mo" : "7d";
            const rst7 = formatReset(b7.resetAt, nowMs);
            const pct7 = st.byPct(b7.remainingPct, `${Math.round(b7.remainingPct)}%`);
            parts.push(
              rst7 !== "-"
                ? `${winLbl}:${pct7} ${st.dim(rst7)}`
                : `${winLbl}:${pct7}`,
            );
          }
          if (b5 && b5.remainingPct !== null) {
            const rst5 = formatReset(b5.resetAt, nowMs);
            const pct5 = st.byPct(b5.remainingPct, `${Math.round(b5.remainingPct)}%`);
            const showRst5 = !b7 && rst5 !== "-";
            parts.push(
              showRst5
                ? `5h:${pct5} ${st.dim(rst5)}`
                : `5h:${pct5}`,
            );
          }
          if (parts.length > 0) {
            row = `  ${namePart} ${miniBar} ${parts.join(sepStyled)}`;
            if (visibleLength(row) > maxWidth && parts.length > 1) {
              row = `  ${namePart} ${miniBar} ${parts.join(st.dim(g.dot))}`;
            }
          } else {
            row = `  ${namePart} ${cat.fallbackMetric}`;
          }
        } else if (cat.effectiveRemainingPct !== null) {
          const miniBar = st.byPct(
            cat.effectiveRemainingPct,
            renderBar(cat.effectiveRemainingPct, 5, g),
          );
          const pctTxt = st.byPct(
            cat.effectiveRemainingPct,
            `${Math.round(cat.effectiveRemainingPct)}%`,
          );
          const rst = formatReset(cat.resetAt, nowMs);
          row = `  ${namePart} ${miniBar} ${pctTxt}${rst !== "-" ? ` ${st.dim(rst)}` : ""}`;
        } else {
          const styledFallback =
            cat.fallbackMetric === "DEAD" || cat.fallbackMetric === "ERR"
              ? st.red(cat.fallbackMetric)
              : cat.fallbackMetric === "429"
                ? st.amber(cat.fallbackMetric)
                : cat.fallbackMetric;
          row = `  ${namePart} ${styledFallback}`;
        }
        lines.push(truncate(row, maxWidth));
      }

      if (card.cooldowns.length > 0) {
        const cdStr = card.cooldowns
          .map((cd) => `${cd.model} (${formatReset(cd.resetsAt, nowMs)})`)
          .join(", ");
        lines.push(truncate(st.amber(`  ${ascii ? "CD:" : "⏳"} ${cdStr}`), maxWidth));
      }
    }

    lines.push(...renderErrorsSection(snapshot, maxWidth, g, st));
    return lines.join("\n");
  }

  // Standard / Wide Horizontal-Bar Per-Account Cards (cols >= 58, zero wide wrapped tables)
  const routingHeader = formatRoutingHeader(snapshot.routing);
  const headerParts = [
    `${st.bold("QuotaVane")} ${headerGlyph} ${healthSummary}`,
    st.dim(cacheTag),
  ];
  if (routingHeader) {
    headerParts.push(st.dim(routingHeader));
  }
  lines.push(truncate(headerParts.join(sepStyled), maxWidth));

  if (orderedPools.length > 0) {
    const avgParts = orderedPools.map((p) => {
      const eff = getPoolEffectivePct(p);
      const metric = formatPoolMetric(p);
      const styledMetric =
        eff !== null
          ? st.byPct(eff, metric)
          : p.deadAccounts > 0 || p.errorAccounts > 0
            ? st.red(metric)
            : metric;
      const deadPart = p.deadAccounts > 0 ? st.red(` (${p.deadAccounts} dead)`) : "";
      return `${formatPoolAvgName(p)} ${styledMetric}${deadPart}`;
    });
    lines.push(truncate(`Pool Avg: ${avgParts.join(sepStyled)}`, maxWidth));
  }

  const activeLine = renderActiveStrip(snapshot.activeUsage, maxWidth, g, st);
  if (activeLine) {
    lines.push(activeLine);
  }

  if (cards.length === 0) {
    lines.push("No quota accounts available.");
    lines.push(...renderErrorsSection(snapshot, maxWidth, g, st));
    return lines.join("\n");
  }

  // Pick adaptive horizontal bar width so dual-track lines never overflow cols
  const barWidth = maxWidth >= 72 ? 10 : maxWidth >= 64 ? 7 : 5;
  const labelWidth = 13;

  for (const card of cards) {
    lines.push("");
    const prefix = card.isActiveDraining ? st.cyan(`${g.pin} `) : "  ";
    let liveBadge = "";
    if (card.isActiveDraining) {
      if (card.recentRequests10m && card.recentRequests10m > 0) {
        const h1Part =
          detailed && card.recentRequests1h && card.recentRequests1h > card.recentRequests10m
            ? `, ${card.recentRequests1h}/1h`
            : "";
        liveBadge = `  ${st.cyan(`RECENT (${card.recentRequests10m} req/10m${h1Part})`)}`;
      } else {
        liveBadge = `  ${st.cyan("RECENT 10m")}`;
      }
    } else if (detailed && card.recentRequests1h && card.recentRequests1h > 0) {
      liveBadge = `  ${st.dim(`(${card.recentRequests1h} req/1h)`)}`;
    }
    const statusBadge = `  ${st.byStatus(card.status, `${statusGlyph(card.status, g)} ${card.status}`)}`;
    lines.push(truncate(`${prefix}${st.bold(card.label)}${liveBadge}${statusBadge}`, maxWidth));

    // Pre-build left halves for dual-window rows so vertical divider aligns cleanly per card
    const builtRows = card.categories.map((cat) => {
      const b7 = cat.bucket7d;
      const b5 = cat.bucket5h;
      const lbl = padRight(truncate(cat.label, labelWidth), labelWidth);

      if (b7 && b5) {
        const win7Lbl = b7.windowKind === "monthly" ? "mo" : "7d";
        const pct7Raw = b7.remainingPct !== null ? `${Math.round(b7.remainingPct)}%` : "-";
        const pct7 = st.byPct(b7.remainingPct, padLeft(pct7Raw, 4));
        const bar7 = st.byPct(b7.remainingPct, renderBar(b7.remainingPct, barWidth, g));
        const rst7 = formatReset(b7.resetAt, nowMs);
        const rst7Part = rst7 !== "-" ? ` ${st.dim(`(${rst7})`)}` : "";
        const left = `  ${lbl}  ${win7Lbl} ${bar7} ${pct7}${rst7Part}`;

        const pct5Raw = b5.remainingPct !== null ? `${Math.round(b5.remainingPct)}%` : "-";
        const pct5 = st.byPct(b5.remainingPct, padLeft(pct5Raw, 4));
        const bar5 = st.byPct(b5.remainingPct, renderBar(b5.remainingPct, barWidth, g));
        const rst5 = formatReset(b5.resetAt, nowMs);
        const showRst5 =
          rst5 !== "-" && (detailed || (b5.remainingPct !== null && b5.remainingPct < 100));
        const rst5Part = showRst5 ? ` ${st.dim(`(${rst5})`)}` : "";
        const right = `5h ${bar5} ${pct5}${rst5Part}`;
        return { dual: true as const, left, right };
      }

      if (b7) {
        const win7Lbl = b7.windowKind === "monthly" ? "mo" : "7d";
        const pct7Raw = b7.remainingPct !== null ? `${Math.round(b7.remainingPct)}%` : "-";
        const pct7 = st.byPct(b7.remainingPct, padLeft(pct7Raw, 4));
        const bar7 = st.byPct(b7.remainingPct, renderBar(b7.remainingPct, barWidth, g));
        const rst7 = formatReset(b7.resetAt, nowMs);
        const rst7Part = rst7 !== "-" ? ` ${st.dim(`(${rst7})`)}` : "";
        return {
          dual: false as const,
          line: `  ${lbl}  ${win7Lbl} ${bar7} ${pct7}${rst7Part}`,
        };
      }

      if (b5) {
        const pct5Raw = b5.remainingPct !== null ? `${Math.round(b5.remainingPct)}%` : "-";
        const pct5 = st.byPct(b5.remainingPct, padLeft(pct5Raw, 4));
        const bar5 = st.byPct(b5.remainingPct, renderBar(b5.remainingPct, barWidth, g));
        const rst5 = formatReset(b5.resetAt, nowMs);
        const rst5Part = rst5 !== "-" ? ` ${st.dim(`(${rst5})`)}` : "";
        return {
          dual: false as const,
          line: `  ${lbl}  5h ${bar5} ${pct5}${rst5Part}`,
        };
      }

      if (cat.effectiveRemainingPct !== null) {
        const pctRaw = `${Math.round(cat.effectiveRemainingPct)}%`;
        const pct = st.byPct(cat.effectiveRemainingPct, padLeft(pctRaw, 4));
        const bar = st.byPct(
          cat.effectiveRemainingPct,
          renderBar(cat.effectiveRemainingPct, barWidth, g),
        );
        const rst = formatReset(cat.resetAt, nowMs);
        const rstPart = rst !== "-" ? ` ${st.dim(`(${rst})`)}` : "";
        return {
          dual: false as const,
          line: `  ${lbl}  ${bar} ${pct}${rstPart}`,
        };
      }

      const styledFallback =
        cat.fallbackMetric === "DEAD" || cat.fallbackMetric === "ERR"
          ? st.red(cat.fallbackMetric)
          : cat.fallbackMetric === "429"
            ? st.amber(cat.fallbackMetric)
            : cat.fallbackMetric;
      return {
        dual: false as const,
        line: `  ${lbl}  ${styledFallback}`,
      };
    });

    const maxLeftWidth = builtRows.reduce(
      (max, r) => (r.dual ? Math.max(max, visibleLength(r.left)) : max),
      0,
    );

    const vbar = st.dim(g.vbar);
    for (const row of builtRows) {
      if (row.dual) {
        const paddedLeft = padRight(row.left, maxLeftWidth);
        const full = `${paddedLeft} ${vbar} ${row.right}`;
        if (visibleLength(full) <= maxWidth) {
          lines.push(full);
        } else {
          // Drop alignment padding if tight, then truncate safely
          const tight = `${row.left} ${vbar} ${row.right}`;
          lines.push(truncate(tight, maxWidth));
        }
      } else {
        lines.push(truncate(row.line, maxWidth));
      }
    }

    if (card.cooldowns.length > 0) {
      const cdStr = card.cooldowns
        .map((cd) => `${cd.model} (${formatReset(cd.resetsAt, nowMs)})`)
        .join(", ");
      lines.push(truncate(st.amber(`  ${g.cooldown} ${cdStr}`), maxWidth));
    }
  }

  lines.push(...renderErrorsSection(snapshot, maxWidth, g, st));
  return lines.join("\n");
}

export function renderDefault(
  snapshot: QuotaSnapshot,
  opts?: RenderOptions,
): string {
  return renderAccountCardsView(snapshot, opts, false);
}

export function renderAll(
  snapshot: QuotaSnapshot,
  opts?: RenderOptions,
): string {
  return renderAccountCardsView(snapshot, opts, true);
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
