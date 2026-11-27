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
  if (maxLen <= 0) {
    return "";
  }
  if (text.length <= maxLen) {
    return text;
  }
  if (maxLen === 1) {
    return text.slice(0, 1);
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

function formatDeltaBadge(
  deltaPct: number | null | undefined,
  deltaWindowMin: number | null | undefined,
  g: GlyphSet,
  detailed: boolean,
): string {
  if (deltaPct === null || deltaPct === undefined || !Number.isFinite(deltaPct) || deltaPct === 0) {
    return "";
  }
  const rounded = Math.round(deltaPct);
  if (rounded === 0) {
    return "";
  }
  const arrow = rounded < 0 ? g.down : g.up;
  const val = rounded > 0 ? `+${rounded}%` : `${rounded}%`;
  if (detailed && deltaWindowMin && deltaWindowMin > 0) {
    return `${arrow}${val}/${deltaWindowMin}m`;
  }
  return `${arrow}${val}`;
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

  return [...byId.values()];
}

function renderActiveStrip(
  active: ActiveUsage | null | undefined,
  maxWidth: number,
  g: GlyphSet,
): string | null {
  if (!active || !active.model) {
    return null;
  }
  const acct = active.label ? ` (${active.label})` : "";
  const line = `${g.pin} Active: ${active.model}${acct}`;
  return truncate(line, maxWidth);
}

function renderErrorsSection(
  snapshot: QuotaSnapshot,
  maxWidth: number,
  g: GlyphSet,
): string[] {
  if (snapshot.errors.length === 0) {
    return [];
  }
  const lines: string[] = [];
  lines.push("");
  lines.push(truncate(`${g.err} Errors (${snapshot.errors.length}):`, maxWidth));
  for (const err of snapshot.errors) {
    lines.push(truncate(`  ${err.sourceId} [${err.code}]: ${err.message}`, maxWidth));
    if (err.hint) {
      lines.push(truncate(`    hint: ${err.hint}`, maxWidth));
    }
  }
  return lines;
}

function renderAccountCardsView(
  snapshot: QuotaSnapshot,
  opts: RenderOptions | undefined,
  detailed: boolean,
): string {
  const ascii = Boolean(opts?.ascii);
  const g = getGlyphs(ascii);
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
  const totalAccounts = cards.length;
  const healthyAccounts = cards.filter((c) => c.status === "OK").length;
  const deadAccounts = cards.filter((c) => c.status === "AUTH_DEAD").length;

  const healthTag =
    snapshot.health === "ok"
      ? "OK"
      : snapshot.health === "warn"
        ? "WARN"
        : snapshot.health === "dead"
          ? deadAccounts > 0
            ? `${deadAccounts} DEAD`
            : "DEAD"
          : "ERR";

  const sep = ` ${g.dot} `;
  const orderedPools = [...snapshot.pools].sort(
    (a, b) =>
      a.provider.localeCompare(b.provider) ||
      categorySortRank(a.modelGroup ?? "") - categorySortRank(b.modelGroup ?? "") ||
      (a.modelGroup ?? "").localeCompare(b.modelGroup ?? ""),
  );

  const lines: string[] = [];

  if (isNarrow) {
    // Narrow / --compact mode: strictly <= min(cols, 42) chars/line, ZERO wrapping
    const countStr = totalAccounts > 0 ? ` ${healthyAccounts}/${totalAccounts}` : "";
    lines.push(
      truncate(
        `QuotaVane ${healthGlyph(snapshot.health, g)}${countStr} ${healthTag}${sep}${cacheTag}`,
        maxWidth,
      ),
    );
    if (snapshot.routing) {
      lines.push(truncate(`Route: ${snapshot.routing.badge}`, maxWidth));
    }
    if (orderedPools.length > 0) {
      const avgParts = orderedPools.map(
        (p) => `${formatPoolAvgName(p)} ${formatPoolMetric(p)}`,
      );
      lines.push(truncate(`Avg: ${avgParts.join(sep)}`, maxWidth));
    }
    const activeLine = renderActiveStrip(snapshot.activeUsage, maxWidth, g);
    if (activeLine) {
      lines.push(activeLine);
    }

    if (cards.length === 0) {
      lines.push(truncate("No quota accounts available.", maxWidth));
      lines.push(...renderErrorsSection(snapshot, maxWidth, g));
      return lines.join("\n");
    }

    for (const card of cards) {
      const prefix = card.isActiveDraining ? `${g.pin} ` : "";
      const liveTag = card.isActiveDraining
        ? card.recentRequests10m && card.recentRequests10m > 0
          ? ` LIVE(${card.recentRequests10m})`
          : " LIVE"
        : "";
      const stGlyph = ` ${statusGlyph(card.status, g)}`;
      const labelBudget = Math.max(
        6,
        maxWidth - prefix.length - liveTag.length - stGlyph.length,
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
          const parts: string[] = [];
          if (b7 && b7.remainingPct !== null) {
            const winLbl = b7.windowKind === "monthly" ? "mo" : "7d";
            const rst7 = formatReset(b7.resetAt, nowMs);
            parts.push(
              rst7 !== "-"
                ? `${winLbl}:${Math.round(b7.remainingPct)}% ${rst7}`
                : `${winLbl}:${Math.round(b7.remainingPct)}%`,
            );
          }
          if (b5 && b5.remainingPct !== null) {
            const rst5 = formatReset(b5.resetAt, nowMs);
            const showRst5 = !b7 && rst5 !== "-";
            parts.push(
              showRst5
                ? `5h:${Math.round(b5.remainingPct)}% ${rst5}`
                : `5h:${Math.round(b5.remainingPct)}%`,
            );
          }
          const body = parts.length > 0 ? parts.join(sep) : cat.fallbackMetric;
          row = `  ${namePart}  ${body}`;
          const deltaStr = formatDeltaBadge(cat.deltaPct, cat.deltaWindowMin, g, false);
          if (deltaStr && row.length + 1 + deltaStr.length <= maxWidth) {
            row += ` ${deltaStr}`;
          }
        } else {
          row = `  ${namePart}  ${cat.fallbackMetric}`;
        }
        lines.push(truncate(row, maxWidth));
      }

      if (card.cooldowns.length > 0) {
        const cdStr = card.cooldowns
          .map((cd) => `${cd.model} (${formatReset(cd.resetsAt, nowMs)})`)
          .join(", ");
        lines.push(truncate(`  ${ascii ? "CD:" : "⏳"} ${cdStr}`, maxWidth));
      }
    }

    lines.push(...renderErrorsSection(snapshot, maxWidth, g));
    return lines.join("\n");
  }

  // Standard / Wide Horizontal-Bar Per-Account Cards (cols >= 58, zero wide wrapped tables)
  const routingHeader = formatRoutingHeader(snapshot.routing);
  const countPart = totalAccounts > 0 ? ` ${healthyAccounts}/${totalAccounts}` : "";
  const headerParts = [
    `QuotaVane ${healthGlyph(snapshot.health, g)}${countPart} ${healthTag}`,
    cacheTag,
  ];
  if (routingHeader) {
    headerParts.push(routingHeader);
  }
  lines.push(truncate(headerParts.join(sep), maxWidth));

  if (orderedPools.length > 0) {
    const avgParts = orderedPools.map((p) => {
      const deadPart = p.deadAccounts > 0 ? ` (${p.deadAccounts} dead)` : "";
      return `${formatPoolAvgName(p)} ${formatPoolMetric(p)}${deadPart}`;
    });
    lines.push(truncate(`Pool Avg: ${avgParts.join(sep)}`, maxWidth));
  }

  const activeLine = renderActiveStrip(snapshot.activeUsage, maxWidth, g);
  if (activeLine) {
    lines.push(activeLine);
  }

  if (cards.length === 0) {
    lines.push("No quota accounts available.");
    lines.push(...renderErrorsSection(snapshot, maxWidth, g));
    return lines.join("\n");
  }

  // Pick adaptive horizontal bar width so dual-track lines never overflow cols
  const barWidth = maxWidth >= 72 ? 10 : maxWidth >= 64 ? 7 : 5;
  const labelWidth = 13;

  for (const card of cards) {
    lines.push("");
    const prefix = card.isActiveDraining ? `${g.pin} ` : "  ";
    let liveBadge = "";
    if (card.isActiveDraining) {
      if (card.recentRequests10m && card.recentRequests10m > 0) {
        const h1Part =
          detailed && card.recentRequests1h && card.recentRequests1h > card.recentRequests10m
            ? `, ${card.recentRequests1h}/1h`
            : "";
        liveBadge = `  LIVE (${card.recentRequests10m} req/10m${h1Part})`;
      } else {
        liveBadge = "  LIVE";
      }
    } else if (detailed && card.recentRequests1h && card.recentRequests1h > 0) {
      liveBadge = `  (${card.recentRequests1h} req/1h)`;
    }
    const statusBadge = `  ${statusGlyph(card.status, g)} ${card.status}`;
    lines.push(truncate(`${prefix}${card.label}${liveBadge}${statusBadge}`, maxWidth));

    // Pre-build left halves for dual-window rows so vertical divider aligns cleanly per card
    const builtRows = card.categories.map((cat) => {
      const b7 = cat.bucket7d;
      const b5 = cat.bucket5h;
      const lbl = padRight(truncate(cat.label, labelWidth), labelWidth);
      const deltaStr = formatDeltaBadge(cat.deltaPct, cat.deltaWindowMin, g, detailed);

      if (b7 && b5) {
        const win7Lbl = b7.windowKind === "monthly" ? "mo" : "7d";
        const pct7 = b7.remainingPct !== null ? `${Math.round(b7.remainingPct)}%` : "-";
        const rst7 = formatReset(b7.resetAt, nowMs);
        const rst7Part = rst7 !== "-" ? ` (${rst7})` : "";
        const deltaPart = deltaStr ? ` ${deltaStr}` : "";
        const left = `  ${lbl}  ${win7Lbl} ${renderBar(b7.remainingPct, barWidth, g)} ${padLeft(pct7, 4)}${rst7Part}${deltaPart}`;

        const pct5 = b5.remainingPct !== null ? `${Math.round(b5.remainingPct)}%` : "-";
        const rst5 = formatReset(b5.resetAt, nowMs);
        const showRst5 =
          rst5 !== "-" && (detailed || (b5.remainingPct !== null && b5.remainingPct < 100));
        const rst5Part = showRst5 ? ` (${rst5})` : "";
        const right = `5h ${renderBar(b5.remainingPct, barWidth, g)} ${padLeft(pct5, 4)}${rst5Part}`;
        return { dual: true as const, left, right };
      }

      if (b7) {
        const win7Lbl = b7.windowKind === "monthly" ? "mo" : "7d";
        const pct7 = b7.remainingPct !== null ? `${Math.round(b7.remainingPct)}%` : "-";
        const rst7 = formatReset(b7.resetAt, nowMs);
        const rst7Part = rst7 !== "-" ? ` (${rst7})` : "";
        const deltaPart = deltaStr ? ` ${deltaStr}` : "";
        return {
          dual: false as const,
          line: `  ${lbl}  ${win7Lbl} ${renderBar(b7.remainingPct, barWidth, g)} ${padLeft(pct7, 4)}${rst7Part}${deltaPart}`,
        };
      }

      if (b5) {
        const pct5 = b5.remainingPct !== null ? `${Math.round(b5.remainingPct)}%` : "-";
        const rst5 = formatReset(b5.resetAt, nowMs);
        const rst5Part = rst5 !== "-" ? ` (${rst5})` : "";
        const deltaPart = deltaStr ? ` ${deltaStr}` : "";
        return {
          dual: false as const,
          line: `  ${lbl}  5h ${renderBar(b5.remainingPct, barWidth, g)} ${padLeft(pct5, 4)}${rst5Part}${deltaPart}`,
        };
      }

      if (cat.effectiveRemainingPct !== null) {
        const pct = `${Math.round(cat.effectiveRemainingPct)}%`;
        const rst = formatReset(cat.resetAt, nowMs);
        const rstPart = rst !== "-" ? ` (${rst})` : "";
        const deltaPart = deltaStr ? ` ${deltaStr}` : "";
        return {
          dual: false as const,
          line: `  ${lbl}  ${renderBar(cat.effectiveRemainingPct, barWidth, g)} ${padLeft(pct, 4)}${rstPart}${deltaPart}`,
        };
      }

      return {
        dual: false as const,
        line: `  ${lbl}  ${cat.fallbackMetric}`,
      };
    });

    const maxLeftWidth = builtRows.reduce(
      (max, r) => (r.dual ? Math.max(max, r.left.length) : max),
      0,
    );

    for (const row of builtRows) {
      if (row.dual) {
        const paddedLeft = padRight(row.left, maxLeftWidth);
        const full = `${paddedLeft} ${g.vbar} ${row.right}`;
        if (full.length <= maxWidth) {
          lines.push(full);
        } else {
          // Drop alignment padding if tight, then truncate safely
          const tight = `${row.left} ${g.vbar} ${row.right}`;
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
      lines.push(truncate(`  ${g.cooldown} ${cdStr}`, maxWidth));
    }
  }

  lines.push(...renderErrorsSection(snapshot, maxWidth, g));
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
