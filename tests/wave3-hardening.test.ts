import * as assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as zlib from "node:zlib";
import { runCli } from "#cli/index.js";
import { renderAll, renderDefault } from "#cli/render.js";
import { acquireLock, hashManagementKey, readCache } from "#core/cache.js";
import { getQuotaSnapshot } from "#core/engine.js";
import { parseQuotaPayload } from "#core/sources/cliproxyapi.js";
import {
  CONFIG_VERSION,
  SCHEMA_VERSION,
  type QuotaSnapshot,
  type QvaneConfig,
} from "#core/types.js";
import {
  createQuotaVanePlugin,
  type OpenCodeKeymapLayerConfig,
  type OpenCodePluginContext,
  type OpenCodeToastInput,
} from "#plugin/opencode.js";
import { renderPwaHtml } from "#serve/pwa.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function startMockServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

describe("Wave 3 (PRD v1.2 Hardening)", () => {
  it("(a) enforces Bottleneck-First Law: 100% 5h + 0% 7d => 0% effective headroom (bottleneckWindow: 7d) & splits model groups", async () => {
    const tmp = makeTempDir("qvane-w3-bottleneck-");
    const nowMs = Date.parse("2026-11-27T12:00:00.000Z");
    const reset5h = new Date(nowMs + 3 * 3600 * 1000).toISOString();
    const reset7d = new Date(nowMs + 5 * 86400 * 1000).toISOString();
    const requestedUrls: string[] = [];

    const { server, baseUrl } = await startMockServer(async (req, res) => {
      requestedUrls.push(req.url ?? "");
      if (req.url === "/v0/management/auth-files") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            files: [
              {
                auth_index: 1,
                provider: "antigravity",
                email: "alice@example.com",
                last_used_at: "2026-11-27T11:58:00.000Z",
                last_model: "claude-sonnet-4-5",
              },
            ],
          }),
        );
        return;
      }
      if (req.url === "/v0/management/quota/providers") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ providers: ["antigravity"] }));
        return;
      }
      if (req.url === "/v0/management/quota/fetch") {
        await readBody(req);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            groups: [
              {
                name: "Claude",
                buckets: [
                  { id: "session", window: "5h", remaining_pct: 100, reset_at: reset5h },
                  { id: "weekly", window: "7d", remaining_pct: 0, reset_at: reset7d },
                ],
              },
              {
                name: "Gemini",
                buckets: [
                  { id: "session", window: "5h", remaining_pct: 78, reset_at: reset5h },
                  { id: "weekly", window: "7d", remaining_pct: 84, reset_at: reset7d },
                ],
              },
            ],
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const config: QvaneConfig = {
        configVersion: CONFIG_VERSION,
        cooldownSeconds: 90,
        warnThresholdPct: 15,
        sources: {
          cliproxyapi: [{ id: "cpa-1", url: baseUrl, enabled: true }],
        },
      };

      const snapshot = await getQuotaSnapshot({
        config,
        cacheFile: path.join(tmp, "snapshot.json"),
        lockFile: path.join(tmp, "fetch.lock"),
        now: () => nowMs,
      });

      // (f) ZERO requests to /v0/management/usage-queue
      assert.equal(
        requestedUrls.some((u) => u.includes("usage-queue")),
        false,
        "MUST NEVER call /v0/management/usage-queue",
      );

      // Separate pools per (provider, modelGroup)
      assert.equal(snapshot.pools.length, 2);
      const claudePool = snapshot.pools.find((p) => p.modelGroup === "claude");
      const geminiPool = snapshot.pools.find((p) => p.modelGroup === "gemini");
      assert.ok(claudePool, "Expected Claude pool");
      assert.ok(geminiPool, "Expected Gemini pool");

      // Bottleneck-First Law: 100% 5h + 0% 7d -> 0% effective headroom (bottleneckWindow: "7d")
      assert.equal(claudePool.effectiveRemainingPct, 0);
      assert.equal(claudePool.aggregateRemainingPct, 0);
      assert.equal(claudePool.bottleneckWindow, "7d");
      assert.equal(claudePool.health, "warn");
      assert.equal(claudePool.accounts[0]?.status, "EXHAUSTED");
      assert.equal(claudePool.accounts[0]?.groups?.[0]?.effectiveRemainingPct, 0);
      assert.equal(claudePool.accounts[0]?.groups?.[0]?.bottleneckWindow, "7d");

      const c5h = claudePool.windowSummaries?.find((w) => w.window === "5h");
      const c7d = claudePool.windowSummaries?.find((w) => w.window === "7d");
      assert.equal(c5h?.averageRemainingPct, 100);
      assert.equal(c5h?.soonestResetAt, reset5h);
      assert.equal(c7d?.averageRemainingPct, 0);
      assert.equal(c7d?.soonestResetAt, reset7d);

      // Gemini pool bottleneck is 78% (5h)
      assert.equal(geminiPool.effectiveRemainingPct, 78);
      assert.equal(geminiPool.bottleneckWindow, "5h");
      assert.equal(geminiPool.health, "ok");

      // Active usage pinned non-destructively from auth-files + draining flag on Claude account
      assert.ok(snapshot.activeUsage);
      assert.equal(snapshot.activeUsage.source, "auth-files");
      assert.equal(snapshot.activeUsage.model, "claude-sonnet-4-5");
      assert.equal(snapshot.activeUsage.label, "a***@example.com");
      assert.equal(claudePool.accounts[0]?.isActiveDraining, true);
      assert.equal(geminiPool.accounts[0]?.isActiveDraining, undefined);
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("(b) Proto3 zero-omission: omitted remainingFraction with valid future resetTime renders 0% (disabled & corrupt payloads do not)", async () => {
    const nowMs = Date.parse("2026-11-27T12:00:00.000Z");
    const futureReset = new Date(nowMs + 4 * 3600 * 1000).toISOString();
    const pastReset = new Date(nowMs - 3600 * 1000).toISOString();

    const parsed = parseQuotaPayload(
      {
        models: {
          "gemini-2.5-pro": {
            // Proto3 omits remainingFraction when 0.0; valid future resetTime + disabled !== true -> 0%
            quotaInfo: {
              resetTime: futureReset,
            },
          },
          "claude-opus-4": {
            disabled: true,
            quotaInfo: {
              resetTime: futureReset,
            },
          },
          "gpt-5-codex": {
            // Past resetTime with omitted remainingFraction must NOT invent 0%
            quotaInfo: {
              resetTime: pastReset,
            },
          },
        },
      },
      { provider: "antigravity", nowMs, warnThresholdPct: 15 },
    );

    const geminiGroup = parsed.groups.find((g) => g.id === "gemini");
    assert.ok(geminiGroup, "Proto3 zero-omitted Gemini group must NOT be dropped");
    assert.equal(geminiGroup.effectiveRemainingPct, 0);
    assert.equal(geminiGroup.status, "EXHAUSTED");
    assert.equal(geminiGroup.bottleneckWindow, "5h");

    assert.equal(
      parsed.groups.find((g) => g.id === "claude"),
      undefined,
      "Disabled model must not be treated as 0% exhausted",
    );
    assert.equal(
      parsed.groups.find((g) => g.id === "codex"),
      undefined,
      "Past/invalid resetTime with omitted remainingFraction must not invent 0%",
    );

    // Corrupt JSON / HTTP 500 still maps to ERR (never 0%)
    const tmp = makeTempDir("qvane-w3-corrupt-");
    const { server, baseUrl } = await startMockServer(async (req, res) => {
      if (req.url === "/v0/management/auth-files") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            files: [{ auth_index: 1, provider: "gemini", email: "err@example.com" }],
          }),
        );
        return;
      }
      if (req.url === "/v0/management/quota/providers") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ providers: ["gemini"] }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{not valid json!!!");
    });

    try {
      const snap = await getQuotaSnapshot({
        config: {
          configVersion: CONFIG_VERSION,
          cooldownSeconds: 90,
          warnThresholdPct: 15,
          sources: { cliproxyapi: [{ id: "cpa-1", url: baseUrl, enabled: true }] },
        },
        cacheFile: path.join(tmp, "snapshot.json"),
        lockFile: path.join(tmp, "fetch.lock"),
        now: () => nowMs,
      });
      assert.equal(snap.pools[0]?.accounts[0]?.status, "ERR");
      assert.equal(snap.pools[0]?.accounts[0]?.remainingPct, null);
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("(c) strict 5h vs 7d window classification by label or resetTime horizon never overwrites each other", () => {
    const nowMs = Date.parse("2026-11-27T12:00:00.000Z");
    const in4h = new Date(nowMs + 4 * 3600 * 1000).toISOString();
    const in72h = new Date(nowMs + 72 * 3600 * 1000).toISOString();

    // Case 1: Identical bucket IDs differentiated purely by resetTime horizon (<=8h -> 5h, >24h -> 7d)
    const byHorizon = parseQuotaPayload(
      {
        windows: [
          { id: "quota", remaining_pct: 92, reset_at: in4h },
          { id: "quota", remaining_pct: 35, reset_at: in72h },
        ],
      },
      { provider: "codex", nowMs, warnThresholdPct: 15 },
    );

    assert.equal(byHorizon.groups.length, 1);
    const grp = byHorizon.groups[0]!;
    assert.equal(grp.buckets.length, 2, "5h and 7d must NEVER overwrite each other");
    const b5 = grp.buckets.find((b) => b.windowKind === "5h");
    const b7 = grp.buckets.find((b) => b.windowKind === "7d");
    assert.equal(b5?.remainingPct, 92);
    assert.equal(b7?.remainingPct, 35);
    assert.equal(grp.effectiveRemainingPct, 35);
    assert.equal(grp.bottleneckWindow, "7d");

    // Case 2: Explicit labels (session vs weekly)
    const byLabel = parseQuotaPayload(
      {
        windows: [
          { id: "w1", window: "session", remaining_pct: 80 },
          { id: "w2", window: "weekly", remaining_pct: 60 },
        ],
      },
      { provider: "claude", nowMs, warnThresholdPct: 15 },
    );
    assert.equal(byLabel.groups[0]?.buckets.length, 2);
    assert.equal(
      byLabel.groups[0]?.buckets.find((b) => b.windowKind === "5h")?.remainingPct,
      80,
    );
    assert.equal(
      byLabel.groups[0]?.buckets.find((b) => b.windowKind === "7d")?.remainingPct,
      60,
    );
  });

  it("(d) Anti-30m-Lockout 1-Strike Latch blocks 2nd HTTP call until key changes and surfaces in qvane doctor", async () => {
    const tmp = makeTempDir("qvane-w3-latch-");
    let httpHits = 0;
    const goodKey = "correct-cpa-management-key-2026";
    const badKey = "wrong-cpa-management-key-strike1";

    const { server, baseUrl } = await startMockServer((req, res) => {
      httpHits++;
      const provided = req.headers["x-management-key"];
      if (provided !== goodKey) {
        res.writeHead(401, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid management key" }));
        return;
      }
      if (req.url === "/v0/management/auth-files") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            files: [{ auth_index: 1, provider: "codex", email: "dev@example.com" }],
          }),
        );
        return;
      }
      if (req.url === "/v0/management/quota/providers") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ providers: ["codex"] }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ remaining_pct: 88 }));
    });

    try {
      const baseEnv: NodeJS.ProcessEnv = {
        ...process.env,
        QVANE_CONFIG_DIR: path.join(tmp, "cfg"),
        QVANE_CACHE_DIR: path.join(tmp, "cache"),
        QVANE_CPA_URL: baseUrl,
      };
      const cacheFile = path.join(tmp, "cache", "snapshot.json");

      // Strike 1 with bad key -> 1 HTTP call, persists rejectedKeyHash (SHA-256)
      const envBad: NodeJS.ProcessEnv = { ...baseEnv, QVANE_CPA_KEY: badKey };
      const snap1 = await getQuotaSnapshot({
        env: envBad,
        refresh: true,
      });
      assert.equal(httpHits, 1);
      assert.equal(snap1.health, "dead");
      assert.equal(snap1.errors[0]?.code, "AUTH_FAILED");

      // Verify cache stores SHA-256 hash, NEVER plaintext key
      const rawCacheText = fs.readFileSync(cacheFile, "utf8");
      assert.equal(rawCacheText.includes(badKey), false, "Plaintext key must never be stored in cache");
      const envelope = readCache(cacheFile);
      assert.equal(
        envelope.authLatchBySource?.["cpa-1"]?.rejectedKeyHash,
        hashManagementKey(badKey),
      );

      // 2nd call with SAME bad key (even with --refresh!) -> 0 additional HTTP calls!
      const snap2 = await getQuotaSnapshot({
        env: envBad,
        refresh: true,
      });
      assert.equal(httpHits, 1, "1-strike latch MUST block 2nd HTTP call");
      assert.equal(snap2.errors[0]?.code, "AUTH_LATCHED");

      // qvane doctor MUST surface latch status and send 0 HTTP calls to latched instance
      const docOut: string[] = [];
      const docCode = await runCli(["doctor", "--ascii"], {
        env: envBad,
        stdout: (line) => docOut.push(line),
        stderr: () => {},
      });
      assert.equal(docCode, 2);
      assert.equal(httpHits, 1, "qvane doctor MUST NOT send HTTP request to latched instance");
      assert.match(docOut.join("\n"), /Auth Latch: ACTIVE for cpa-1/i);

      // Change key -> latch automatically clears and requests succeed!
      const envGood: NodeJS.ProcessEnv = { ...baseEnv, QVANE_CPA_KEY: goodKey };
      const snap3 = await getQuotaSnapshot({
        env: envGood,
      });
      assert.ok(httpHits > 1, "Changing key must clear latch and allow HTTP request");
      assert.equal(snap3.health, "ok");
      assert.equal(snap3.pools[0]?.effectiveRemainingPct, 88);
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("(e) recovers orphaned dead-PID .lock immediately in <50ms without waiting 15s (keeps 15s fallback for live PIDs)", async () => {
    const tmp = makeTempDir("qvane-w3-deadpid-");
    const lockFile = path.join(tmp, "fetch.lock");

    try {
      // Spawn a real child process that exits immediately so its PID is guaranteed dead (ESRCH)
      const child = spawnSync(process.execPath, ["-e", "process.exit(0)"]);
      const deadPid = child.pid;
      assert.ok(typeof deadPid === "number" && deadPid > 0, "Expected spawned child PID");

      const nowMs = Date.now();
      // Fresh lock (0ms old!) owned by the dead PID
      fs.writeFileSync(
        lockFile,
        JSON.stringify({
          pid: deadPid,
          createdAt: nowMs,
          token: "orphan-dead-pid-token",
        }),
        { encoding: "utf8", mode: 0o600 },
      );

      const start = performance.now();
      const handle = await acquireLock(lockFile, {
        now: () => nowMs,
        staleMs: 15_000,
        waitTimeoutMs: 2_000,
      });
      const elapsedMs = performance.now() - start;

      assert.ok(handle, "Expected dead-PID lock to be reclaimed immediately");
      assert.equal(handle.reclaimedStale, true);
      assert.ok(
        elapsedMs < 50,
        `Expected 0ms dead-PID recovery (<50ms), took ${elapsedMs.toFixed(1)}ms`,
      );
      handle.release();

      // Verify live PID fresh lock is NOT stolen immediately (keeps 15s fallback)
      fs.writeFileSync(
        lockFile,
        JSON.stringify({
          pid: process.pid,
          createdAt: nowMs,
          token: "live-pid-token",
        }),
        { encoding: "utf8", mode: 0o600 },
      );
      const blocked = await acquireLock(lockFile, {
        now: () => nowMs,
        staleMs: 15_000,
        waitTimeoutMs: 60,
        retryDelayMs: 20,
      });
      assert.equal(blocked, null, "Live PID fresh lock must NOT be stolen before 15s staleMs");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("(f+g) renders pinned Active strip, wide/narrow dual-window layouts, --all draining split, OpenCode session model, and <15KB Mini-PWA", async () => {
    const nowMs = Date.parse("2026-11-27T12:00:00.000Z");
    const reset5h = new Date(nowMs + 2 * 3600 * 1000).toISOString();
    const reset7d = new Date(nowMs + 5 * 86400 * 1000).toISOString();

    const snap: QuotaSnapshot = {
      schemaVersion: SCHEMA_VERSION,
      generatedAt: new Date(nowMs).toISOString(),
      fetchedAt: new Date(nowMs).toISOString(),
      fromCache: false,
      stale: false,
      health: "warn",
      activeUsage: {
        accountId: "cpa-1:antigravity:1",
        provider: "antigravity",
        modelGroup: "Gemini",
        model: "gemini-2.5-pro",
        label: "a***@gmail.com",
        lastActiveAt: "2026-11-27T11:59:00.000Z",
        source: "auth-files",
      },
      pools: [
        {
          provider: "antigravity",
          modelGroup: "gemini",
          modelGroupLabel: "Gemini",
          sourceKinds: ["cliproxyapi"],
          totalAccounts: 6,
          healthyAccounts: 6,
          warnAccounts: 0,
          deadAccounts: 0,
          errorAccounts: 0,
          aggregateRemainingPct: 78,
          effectiveRemainingPct: 78,
          bottleneckWindow: "5h",
          soonestResetAt: reset5h,
          windowSummaries: [
            {
              window: "5h",
              averageRemainingPct: 78,
              minRemainingPct: 72,
              soonestResetAt: reset5h,
              accountCount: 6,
            },
            {
              window: "7d",
              averageRemainingPct: 84,
              minRemainingPct: 80,
              soonestResetAt: reset7d,
              accountCount: 6,
            },
          ],
          health: "ok",
          accounts: [
            {
              id: "cpa-1:antigravity:1",
              sourceId: "cpa-1",
              sourceKind: "cliproxyapi",
              provider: "antigravity",
              label: "a***@gmail.com",
              status: "OK",
              remainingPct: 78,
              effectiveRemainingPct: 78,
              bottleneckWindow: "5h",
              resetAt: reset5h,
              isActiveDraining: true,
              buckets: [
                {
                  id: "5h",
                  label: "5h",
                  remainingPct: 78,
                  used: null,
                  limit: null,
                  remaining: null,
                  unit: "pct",
                  resetAt: reset5h,
                  window: "5h",
                  windowKind: "5h",
                },
                {
                  id: "7d",
                  label: "7d",
                  remainingPct: 84,
                  used: null,
                  limit: null,
                  remaining: null,
                  unit: "pct",
                  resetAt: reset7d,
                  window: "7d",
                  windowKind: "7d",
                },
              ],
            },
          ],
        },
      ],
      errors: [],
      shortText: "QuotaVane: OK\nGemini: 78% (6/6) rst 2h",
    };

    // Wide (>=58 cols) — Per-Account Cards with horizontal dual-track bars
    const wide = renderDefault(snap, { columns: 100, nowMs });
    assert.match(wide, /Active: gemini-2\.5-pro \(a\*\*\*@gmail\.com\)/);
    assert.match(wide, /Pool Avg: Gemini 78%/);
    assert.match(wide, /▶ a\*\*\*@gmail\.com\s+RECENT 10m\s+● OK/);
    assert.match(wide, /78%/);
    assert.match(wide, /84%/);

    // Narrow (<58 cols, 38 cols mobile)
    const narrow = renderDefault(snap, { columns: 38, nowMs });
    for (const line of narrow.split("\n")) {
      assert.ok(line.length <= 38, `Narrow line exceeded 38 cols (${line.length}): "${line}"`);
    }
    assert.match(narrow, /Active: gemini-2\.5-pro/);
    assert.match(narrow, /Gemini [█░]{5} 7d:84%.*5h:78%/);

    // Narrow --ascii fallback (strictly 0x20-0x7E)
    const narrowAscii = renderDefault(snap, { columns: 38, ascii: true, nowMs });
    assert.match(narrowAscii, /^[\x20-\x7E\n]*$/);
    assert.match(narrowAscii, /Gemini [#-]{5} 7d:84%.*5h:78%/);

    // --all per-account 7d/5h split + draining marker
    const allWide = renderAll(snap, { columns: 100, nowMs });
    assert.match(allWide, /▶ a\*\*\*@gmail\.com\s+RECENT 10m\s+● OK/);
    assert.match(allWide, /7d\s+.*84%.*5h\s+.*78%/);

    // Mini-PWA HTML < 15 KB raw + gzipped, zero SW, macro strip + dual-track horizontal bars
    const pwaHtml = renderPwaHtml();
    const rawBytes = Buffer.byteLength(pwaHtml, "utf8");
    const gzipBytes = zlib.gzipSync(pwaHtml).byteLength;
    assert.ok(rawBytes < 15 * 1024, `Mini-PWA raw HTML exceeded 15 KB: ${rawBytes} bytes`);
    assert.ok(gzipBytes < 15 * 1024, `Mini-PWA gzipped HTML exceeded 15 KB: ${gzipBytes} bytes`);
    assert.ok(!/serviceWorker|navigator\.serviceWorker|sw\.js/i.test(pwaHtml));
    assert.ok(pwaHtml.includes('id="macro"'));
    assert.ok(pwaHtml.includes("bar7") && pwaHtml.includes("bar5"));
    assert.ok(pwaHtml.includes("isActiveDraining"));

    // OpenCode plugin enriches activeUsage from read-only ctx.session.model without calling session.prompt/hook
    const tmp = makeTempDir("qvane-w3-plugin-");
    const { server, baseUrl } = await startMockServer((req, res) => {
      if (req.url === "/v0/management/auth-files") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            files: [{ auth_index: 1, provider: "codex", email: "user@example.com" }],
          }),
        );
        return;
      }
      if (req.url === "/v0/management/quota/providers") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ providers: ["codex"] }));
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ remaining_pct: 70, reset_at: reset5h }));
    });

    try {
      const layers: OpenCodeKeymapLayerConfig[] = [];
      const toasts: OpenCodeToastInput[] = [];
      const ctx: OpenCodePluginContext = {
        keymap: {
          layer(factory) {
            layers.push(factory());
          },
        },
        ui: {
          toast: { show: (t) => toasts.push(t) },
        },
        session: {
          model: { providerID: "openai", modelID: "gpt-5-codex" },
          prompt: () => {
            throw new Error("MUST NEVER call session.prompt");
          },
        },
      };

      const plugin = createQuotaVanePlugin({
        engineOptions: {
          config: {
            configVersion: CONFIG_VERSION,
            cooldownSeconds: 90,
            warnThresholdPct: 15,
            sources: { cliproxyapi: [{ id: "cpa-1", url: baseUrl, enabled: true }] },
          },
          cacheFile: path.join(tmp, "snapshot.json"),
          lockFile: path.join(tmp, "fetch.lock"),
          now: () => nowMs,
        },
        columns: 80,
      });

      const cleanup = await plugin.setup(ctx);
      await layers[0]!.commands[0]!.run("");
      assert.equal(toasts.length, 1);
      assert.match(toasts[0]!.message, /Active: gpt-5-codex/);
      await cleanup();
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
