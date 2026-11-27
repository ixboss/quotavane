import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as zlib from "node:zlib";

import { parseArgs, runCli } from "#cli/index.js";
import {
  renderAll,
  renderDefault,
  renderJson,
  shouldUseColor,
  stripAnsi,
  visibleLength,
} from "#cli/render.js";
import {
  aggregatePools,
  buildShortText,
  computeOverallHealth,
  summarizeAccountHealth,
} from "#core/engine.js";
import {
  APP_VERSION,
  SCHEMA_VERSION,
  type AccountQuota,
  type QuotaSnapshot,
} from "#core/types.js";
import { renderPwaHtml } from "#serve/pwa.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeDualCategoryAccount(params: {
  id: string;
  label: string;
  gemini7d: number;
  gemini5h?: number;
  claude7d: number;
  claude5h?: number;
  status?: AccountQuota["status"];
  isActiveDraining?: boolean;
  recentRequests10m?: number;
  deltaPct?: number;
  nowMs: number;
}): AccountQuota {
  const reset7d = new Date(params.nowMs + (5 * 24 + 16) * 3600 * 1000).toISOString();
  const reset5h = new Date(params.nowMs + (4 * 60 + 59) * 60 * 1000).toISOString();
  const g5 = params.gemini5h ?? 100;
  const c5 = params.claude5h ?? 100;

  if (params.status === "AUTH_DEAD" || params.status === "ERR") {
    return {
      id: params.id,
      sourceId: "cpa-1",
      sourceKind: "cliproxyapi",
      provider: "antigravity",
      label: params.label,
      status: params.status,
      remainingPct: null,
      effectiveRemainingPct: null,
      resetAt: null,
      buckets: [],
    };
  }

  const gEff = Math.min(params.gemini7d, g5);
  const cEff = Math.min(params.claude7d, c5);
  const gStatus = gEff <= 0 ? "EXHAUSTED" : gEff < 15 ? "WARN" : "OK";
  const cStatus = cEff <= 0 ? "EXHAUSTED" : cEff < 15 ? "WARN" : "OK";
  const overallStatus =
    gStatus === "EXHAUSTED" || cStatus === "EXHAUSTED"
      ? "EXHAUSTED"
      : gStatus === "WARN" || cStatus === "WARN"
        ? "WARN"
        : "OK";

  return {
    id: params.id,
    sourceId: "cpa-1",
    sourceKind: "cliproxyapi",
    provider: "antigravity",
    label: params.label,
    status: params.status ?? overallStatus,
    remainingPct: Math.min(gEff, cEff),
    effectiveRemainingPct: Math.min(gEff, cEff),
    bottleneckWindow: "7d",
    resetAt: reset7d,
    isActiveDraining: params.isActiveDraining,
    recentRequests10m: params.recentRequests10m,
    deltaPct: params.deltaPct,
    deltaWindowMin: params.deltaPct !== undefined ? 40 : undefined,
    buckets: [],
    groups: [
      {
        id: "gemini",
        name: "Gemini Models",
        effectiveRemainingPct: gEff,
        bottleneckWindow: "7d",
        soonestResetAt: reset7d,
        status: gStatus,
        deltaPct: params.deltaPct,
        deltaWindowMin: params.deltaPct !== undefined ? 40 : undefined,
        buckets: [
          {
            id: "7d",
            label: "7d",
            remainingPct: params.gemini7d,
            used: null,
            limit: null,
            remaining: null,
            unit: "pct",
            resetAt: reset7d,
            window: "7d",
            windowKind: "7d",
          },
          {
            id: "5h",
            label: "5h",
            remainingPct: g5,
            used: null,
            limit: null,
            remaining: null,
            unit: "pct",
            resetAt: reset5h,
            window: "5h",
            windowKind: "5h",
          },
        ],
      },
      {
        id: "claude",
        name: "Claude & GPT",
        effectiveRemainingPct: cEff,
        bottleneckWindow: "7d",
        soonestResetAt: reset7d,
        status: cStatus,
        deltaPct: params.deltaPct,
        deltaWindowMin: params.deltaPct !== undefined ? 40 : undefined,
        buckets: [
          {
            id: "7d",
            label: "7d",
            remainingPct: params.claude7d,
            used: null,
            limit: null,
            remaining: null,
            unit: "pct",
            resetAt: reset7d,
            window: "7d",
            windowKind: "7d",
          },
          {
            id: "5h",
            label: "5h",
            remainingPct: c5,
            used: null,
            limit: null,
            remaining: null,
            unit: "pct",
            resetAt: reset5h,
            window: "5h",
            windowKind: "5h",
          },
        ],
      },
    ],
  };
}

function buildSnapshotFromAccounts(
  accounts: AccountQuota[],
  nowMs: number,
): QuotaSnapshot {
  const pools = aggregatePools(accounts, 15);
  const health = computeOverallHealth(pools, []);
  const iso = new Date(nowMs).toISOString();
  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: iso,
    fetchedAt: iso,
    fromCache: false,
    stale: false,
    health,
    routing: {
      strategy: "round-robin",
      sessionAffinity: true,
      sessionAffinityTtl: "1h",
      badge: "round-robin · sticky 1h",
    },
    pools,
    errors: [],
    shortText: buildShortText(pools, [], health, nowMs),
  };
}

describe("Wave 7 v1.0.0 Flagship Polish", () => {
  it("(a) separates reachable accounts from low-quota accounts: 6/6 OK · 1 LOW vs 5/6 OK · 1 DEAD", () => {
    const nowMs = Date.parse("2026-11-27T18:00:00.000Z");

    // Scenario 1: 6 authenticated accounts; 1 is healthy on Gemini (86%) but 0% EXHAUSTED on Claude
    const lowAccounts: AccountQuota[] = [
      makeDualCategoryAccount({ id: "a1", label: "ho***1@gmail.com", gemini7d: 86, claude7d: 0, nowMs }),
      makeDualCategoryAccount({ id: "a2", label: "ho***2@gmail.com", gemini7d: 100, claude7d: 90, nowMs }),
      makeDualCategoryAccount({ id: "a3", label: "ho***3@gmail.com", gemini7d: 100, claude7d: 85, nowMs }),
      makeDualCategoryAccount({ id: "a4", label: "ho***4@gmail.com", gemini7d: 95, claude7d: 80, nowMs }),
      makeDualCategoryAccount({ id: "a5", label: "ho***5@gmail.com", gemini7d: 92, claude7d: 75, nowMs }),
      makeDualCategoryAccount({ id: "a6", label: "ho***6@gmail.com", gemini7d: 88, claude7d: 70, nowMs }),
    ];
    const lowSnap = buildSnapshotFromAccounts(lowAccounts, nowMs);
    const lowCounts = summarizeAccountHealth(lowSnap.pools);
    assert.deepEqual(lowCounts, {
      total: 6,
      reachable: 6,
      low: 1,
      dead: 0,
      authDead: 0,
      error: 0,
    });

    assert.match(lowSnap.shortText, /^QuotaVane: 6\/6 OK · 1 LOW\n/);
    const wideLow = renderDefault(lowSnap, { columns: 96, nowMs });
    const compactLow = renderDefault(lowSnap, { columns: 42, compact: true, nowMs });
    assert.match(wideLow, /6\/6 OK · 1 LOW/);
    assert.match(compactLow, /6\/6 OK · 1 LOW/);
    assert.equal(wideLow.includes("DEAD"), false);

    // Scenario 2: 5 healthy + 1 AUTH_DEAD (401/403/426) -> strictly 5/6 OK · 1 DEAD
    const deadAccounts: AccountQuota[] = [
      ...lowAccounts.slice(1),
      makeDualCategoryAccount({
        id: "a-dead",
        label: "dead@gmail.com",
        gemini7d: 0,
        claude7d: 0,
        status: "AUTH_DEAD",
        nowMs,
      }),
    ];
    const deadSnap = buildSnapshotFromAccounts(deadAccounts, nowMs);
    assert.match(deadSnap.shortText, /^QuotaVane: 5\/6 OK · 1 DEAD\n/);
    assert.match(renderDefault(deadSnap, { columns: 96, nowMs }), /5\/6 OK · 1 DEAD/);
    assert.match(renderDefault(deadSnap, { columns: 42, compact: true, nowMs }), /5\/6 OK · 1 DEAD/);

    // Scenario 3: 5 healthy + 1 unreachable ERR -> strictly 5/6 OK · 1 DEAD
    const errAccounts: AccountQuota[] = [
      ...lowAccounts.slice(1),
      makeDualCategoryAccount({
        id: "a-err",
        label: "err@gmail.com",
        gemini7d: 0,
        claude7d: 0,
        status: "ERR",
        nowMs,
      }),
    ];
    const errSnap = buildSnapshotFromAccounts(errAccounts, nowMs);
    assert.match(errSnap.shortText, /^QuotaVane: 5\/6 OK · 1 DEAD\n/);
    assert.match(renderDefault(errSnap, { columns: 96, nowMs }), /5\/6 OK · 1 DEAD/);
  });

  it("(b) sorts account cards deterministically: AUTH_DEAD/ERR first -> LIVE (highest recentRequests10m) -> remaining healthy in stable order", () => {
    const nowMs = Date.parse("2026-11-27T18:00:00.000Z");

    const unsorted: AccountQuota[] = [
      makeDualCategoryAccount({ id: "h1", label: "healthy-first@gmail.com", gemini7d: 90, claude7d: 80, nowMs }),
      makeDualCategoryAccount({
        id: "live-low",
        label: "live-5@gmail.com",
        gemini7d: 85,
        claude7d: 75,
        isActiveDraining: true,
        recentRequests10m: 5,
        nowMs,
      }),
      makeDualCategoryAccount({ id: "h2", label: "healthy-second@gmail.com", gemini7d: 95, claude7d: 95, nowMs }),
      makeDualCategoryAccount({
        id: "err-1",
        label: "err-acct@gmail.com",
        gemini7d: 0,
        claude7d: 0,
        status: "ERR",
        nowMs,
      }),
      makeDualCategoryAccount({
        id: "live-high",
        label: "live-18@gmail.com",
        gemini7d: 80,
        claude7d: 60,
        isActiveDraining: true,
        recentRequests10m: 18,
        nowMs,
      }),
      makeDualCategoryAccount({
        id: "dead-1",
        label: "dead-acct@gmail.com",
        gemini7d: 0,
        claude7d: 0,
        status: "AUTH_DEAD",
        nowMs,
      }),
    ];

    const snap = buildSnapshotFromAccounts(unsorted, nowMs);
    const out = renderDefault(snap, { columns: 96, nowMs });

    const expectedOrder = [
      "dead-acct@gmail.com",
      "err-acct@gmail.com",
      "live-18@gmail.com",
      "live-5@gmail.com",
      "healthy-first@gmail.com",
      "healthy-second@gmail.com",
    ];

    const positions = expectedOrder.map((lbl) => out.indexOf(lbl));
    for (let i = 0; i < positions.length; i++) {
      assert.ok(positions[i]! >= 0, `Missing label ${expectedOrder[i]}`);
      if (i > 0) {
        assert.ok(
          positions[i - 1]! < positions[i]!,
          `Expected ${expectedOrder[i - 1]} before ${expectedOrder[i]} in output:\n${out}`,
        );
      }
    }
  });

  it("(c) enforces semantic ANSI colors on TTY, respects NO_COLOR / --no-color, renders 5-block mini-bars <=42 visible chars in --compact, and keeps burn delta in --json only", () => {
    const nowMs = Date.parse("2026-11-27T18:00:00.000Z");
    assert.equal(parseArgs(["--no-color"]).noColor, true);

    const accounts: AccountQuota[] = [
      makeDualCategoryAccount({
        id: "a1",
        label: "ho***1@gmail.com",
        gemini7d: 86,
        gemini5h: 100,
        claude7d: 50,
        claude5h: 100,
        isActiveDraining: true,
        recentRequests10m: 12,
        deltaPct: -50,
        nowMs,
      }),
      makeDualCategoryAccount({
        id: "a2",
        label: "ho***2@gmail.com",
        gemini7d: 20,
        gemini5h: 100,
        claude7d: 10,
        claude5h: 100,
        deltaPct: -12,
        nowMs,
      }),
    ];
    const snap = buildSnapshotFromAccounts(accounts, nowMs);

    // 1. shouldUseColor respects TTY, NO_COLOR, and --no-color
    assert.equal(shouldUseColor({ isTTY: true, env: {} }), true);
    assert.equal(shouldUseColor({ isTTY: false, env: {} }), false);
    assert.equal(shouldUseColor({ isTTY: true, env: { NO_COLOR: "1" } }), false);
    assert.equal(shouldUseColor({ isTTY: true, noColor: true, env: {} }), false);
    assert.equal(shouldUseColor({ color: true, env: { NO_COLOR: "1" } }), false);

    // 2. TTY colored compact output has ANSI codes (emerald 32m, amber 33m, red 31m, cyan 36m, dim 2m)
    const compactColored = renderDefault(snap, {
      columns: 120,
      compact: true,
      isTTY: true,
      env: {},
      nowMs,
    });
    assert.ok(compactColored.includes("\x1b[32m"), "Expected emerald (>=70%) ANSI");
    assert.ok(compactColored.includes("\x1b[33m"), "Expected amber (30-69%) ANSI");
    assert.ok(compactColored.includes("\x1b[31m"), "Expected red (<30%) ANSI");
    assert.ok(compactColored.includes("\x1b[36m"), "Expected cyan LIVE ANSI");
    assert.ok(compactColored.includes("\x1b[2m"), "Expected dim reset time ANSI");

    // 3. Strictly <=42 visible chars per line (ANSI stripped!) with 5-block mini-bars & NO ▼-X%
    for (const line of compactColored.split("\n")) {
      const vis = visibleLength(line);
      assert.ok(
        vis <= 42,
        `Compact ANSI line exceeded 42 visible chars (${vis}): "${stripAnsi(line)}"`,
      );
    }
    const compactPlain = stripAnsi(compactColored);
    assert.match(compactPlain, /Gemini ████░ 7d:86% 5d16h · 5h:100%/);
    assert.match(compactPlain, /Claude ███░░ 7d:50% 5d16h · 5h:100%/);
    assert.equal(compactPlain.includes("▼"), false, "Compact output must not show confusing ▼-X% delta");
    assert.equal(compactPlain.includes("-50%"), false);

    // 4. Wide default & --all also omit ▼-X% while --json preserves burn deltas
    const widePlain = stripAnsi(
      renderDefault(snap, { columns: 100, isTTY: true, env: {}, nowMs }),
    );
    const allPlain = stripAnsi(
      renderAll(snap, { columns: 100, isTTY: true, env: {}, nowMs }),
    );
    assert.equal(widePlain.includes("▼"), false);
    assert.equal(allPlain.includes("▼"), false);
    const jsonOut = renderJson(snap);
    assert.ok(jsonOut.includes('"deltaPct": -50'), "--json must preserve deltaPct");
    assert.ok(jsonOut.includes('"deltaWindowMin": 40'), "--json must preserve deltaWindowMin");

    // 5. NO_COLOR and --no-color produce zero ANSI escapes
    const noColorEnv = renderDefault(snap, {
      columns: 42,
      compact: true,
      isTTY: true,
      env: { NO_COLOR: "1" },
      nowMs,
    });
    const noColorFlag = renderDefault(snap, {
      columns: 42,
      compact: true,
      isTTY: true,
      noColor: true,
      env: {},
      nowMs,
    });
    assert.equal(noColorEnv.includes("\x1b["), false);
    assert.equal(noColorFlag.includes("\x1b["), false);
  });

  it("(d) generates OpenCode 2 plugin shim and hardened systemd user unit safely in temp home dir", async () => {
    const tmpHome = makeTempDir("qvane-w7-install-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: tmpHome,
      QVANE_SERVE_TOKEN: "super-secret-serve-token-never-in-unit",
    };
    delete env.XDG_CONFIG_HOME;
    delete env.XDG_CACHE_HOME;
    delete env.QVANE_CONFIG_DIR;
    delete env.QVANE_CACHE_DIR;

    try {
      // 1. qvane install opencode
      const ocOut: string[] = [];
      const ocErr: string[] = [];
      const ocCode = await runCli(["install", "opencode"], {
        env,
        stdout: (l) => ocOut.push(l),
        stderr: (l) => ocErr.push(l),
      });
      assert.equal(ocCode, 0, ocErr.join("\n"));

      const shimPath = path.join(tmpHome, ".config", "opencode", "plugins", "quotavane.js");
      assert.equal(fs.existsSync(shimPath), true, "OpenCode plugin shim must be created");
      const shimContent = fs.readFileSync(shimPath, "utf8");
      assert.match(shimContent, /Managed by QuotaVane/);
      assert.match(shimContent, /dist\/plugin\/opencode\.js/);
      assert.match(shimContent, /export default plugin/);
      assert.match(ocOut.join("\n"), /\/quota/);

      // Re-running is non-destructive and idempotent
      const ocOut2: string[] = [];
      const ocCode2 = await runCli(["install", "opencode"], {
        env,
        stdout: (l) => ocOut2.push(l),
        stderr: () => {},
      });
      assert.equal(ocCode2, 0);
      assert.match(ocOut2.join("\n"), /already up to date/i);

      // 2. qvane install systemd refuses 0.0.0.0 without --allow-lan
      const refusedErr: string[] = [];
      const refusedCode = await runCli(
        ["install", "systemd", "--host", "0.0.0.0", "--port", "29390"],
        {
          env,
          stdout: () => {},
          stderr: (l) => refusedErr.push(l),
        },
      );
      assert.equal(refusedCode, 2);
      assert.match(refusedErr.join("\n"), /--allow-lan/);

      // 3. qvane install systemd with Tailscale IP succeeds, does NOT run systemctl, never embeds secrets
      let systemctlCalled = false;
      const sdOut: string[] = [];
      const sdErr: string[] = [];
      const sdCode = await runCli(
        ["install", "systemd", "--host", "100.64.12.34", "--port", "29390"],
        {
          env,
          stdout: (l) => sdOut.push(l),
          stderr: (l) => sdErr.push(l),
          runCommand: () => {
            systemctlCalled = true;
            return { status: 0 };
          },
        },
      );
      assert.equal(sdCode, 0, sdErr.join("\n"));
      assert.equal(systemctlCalled, false, "Must NOT mutate systemd without --enable");

      const unitPath = path.join(
        tmpHome,
        ".config",
        "systemd",
        "user",
        "quotavane-serve.service",
      );
      assert.equal(fs.existsSync(unitPath), true, "Systemd service file must be created");
      const unitContent = fs.readFileSync(unitPath, "utf8");
      assert.match(unitContent, /--host 100\.64\.12\.34 --port 29390 --allow-lan/);
      assert.match(unitContent, /EnvironmentFile=-.*serve\.env/);
      assert.match(unitContent, /NoNewPrivileges=yes/);
      assert.match(unitContent, /ProtectSystem=strict/);
      assert.equal(
        unitContent.includes("super-secret-serve-token-never-in-unit"),
        false,
        "Systemd unit must NEVER embed secrets",
      );
      assert.match(
        sdOut.join("\n"),
        /systemctl --user daemon-reload && systemctl --user enable --now quotavane-serve\.service/,
      );

      // 4. Version is bumped to >= 1.0.0
      const verOut: string[] = [];
      assert.equal(
        await runCli(["--version"], {
          env,
          stdout: (l) => verOut.push(l),
          stderr: () => {},
        }),
        0,
      );
      assert.match(APP_VERSION, /^1\.0\.\d+$/);
      assert.equal(verOut.join(""), `quotavane ${APP_VERSION}`);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  });

  it("(e) serves Native-Feel OLED Mini-PWA strictly <15 KB raw with filter pills, 2-pill macro KPIs, Copy shortText button, safe-area CSS, and 0 SW", () => {
    const html = renderPwaHtml();
    const rawBytes = Buffer.byteLength(html, "utf8");
    const gzipBytes = zlib.gzipSync(html).byteLength;

    assert.ok(rawBytes < 15 * 1024, `Mini-PWA raw HTML must be < 15 KB, got ${rawBytes} B`);
    assert.ok(gzipBytes < 15 * 1024, `Mini-PWA gzip HTML must be < 15 KB, got ${gzipBytes} B`);

    // iOS safe-area insets
    assert.ok(html.includes("env(safe-area-inset-top)"), "Missing safe-area-inset-top");
    assert.ok(html.includes("env(safe-area-inset-bottom)"), "Missing safe-area-inset-bottom");

    // 2-pill macro KPI strip
    assert.ok(html.includes("Gemini Pool"), "Missing Gemini Pool macro KPI label");
    assert.ok(html.includes("Claude & GPT Pool"), "Missing Claude & GPT Pool macro KPI label");

    // Quick filter pills (All | Recent | Low/Dead)
    assert.ok(html.includes('data-f="all"') && html.includes(">All<"));
    assert.ok(html.includes('data-f="live"') && html.includes(">Recent<"));
    assert.ok(html.includes('data-f="low"') && html.includes(">Low/Dead<"));

    // One-tap Copy button copying shortText
    assert.ok(html.includes('id="copy-btn"') && html.includes("shortText"));

    // Smooth CSS transitions on 6px Weekly / 4px 5h horizontal bars
    assert.ok(html.includes(".bar7{height:6px"));
    assert.ok(html.includes(".bar5{height:4px"));
    assert.ok(html.includes("transition:width"));

    // Logical OK · LOW vs DEAD badges
    assert.ok(html.includes('" LOW"') && html.includes('" DEAD"'));

    // Hard security invariants: 0 Service Worker, 0 external CDNs/fonts
    assert.ok(!/serviceWorker|navigator\.serviceWorker|sw\.js/i.test(html));
    assert.ok(!/https?:\/\/(cdn|fonts|unpkg|jsdelivr)/i.test(html));
  });
});
