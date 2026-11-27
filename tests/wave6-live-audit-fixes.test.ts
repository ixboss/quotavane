import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as zlib from "node:zlib";

import { parseArgs } from "#cli/index.js";
import { renderAll, renderDefault } from "#cli/render.js";
import { disambiguateAccountLabels } from "#core/config.js";
import { getQuotaSnapshot } from "#core/engine.js";
import {
  ANTIGRAVITY_USER_AGENT,
  classifyWindow,
  parseQuotaPayload,
} from "#core/sources/cliproxyapi.js";
import { CONFIG_VERSION, type QvaneConfig } from "#core/types.js";
import { createQuotaVanePlugin } from "#plugin/opencode.js";
import { renderPwaHtml } from "#serve/pwa.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startMockServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind mock HTTP server");
  }
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function closeServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

describe("Wave 6 live-audit fixes (PRD v1.3)", () => {
  it("(a) queries daily-cloudcode-pa FIRST with Hub 2.23+ UA, preserves real daily fractions over cloudcode-pa 1.0 placeholders, and renders BOTH Gemini Models and Claude & GPT per account", async () => {
    const tmp = makeTempDir("qvane-w6-dual-");
    const nowMs = Date.parse("2026-11-27T18:00:00.000Z");
    const reset5h = new Date(nowMs + 4 * 3600 * 1000 + 59 * 60 * 1000).toISOString();
    const reset7dGemini = new Date(nowMs + (5 * 24 + 16) * 3600 * 1000).toISOString();
    const reset7dClaude = new Date(nowMs + (5 * 24 + 17) * 3600 * 1000).toISOString();
    const fakePlaceholderReset = new Date(nowMs + 7 * 24 * 3600 * 1000).toISOString();

    const apiCalls: Array<{ url: string; header?: Record<string, string> }> = [];
    const seenPaths: string[] = [];

    const { server, baseUrl } = await startMockServer(async (req, res) => {
      seenPaths.push(req.url ?? "");
      if (req.url === "/v0/management/auth-files") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            files: [
              {
                auth_index: "ag-1",
                provider: "antigravity",
                email: "hossam1@gmail.com",
                project_id: "proj-1",
              },
            ],
          }),
        );
        return;
      }
      if (req.url === "/v0/management/quota/providers") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ providers: [] }));
        return;
      }
      if (req.url === "/v0/management/api-call" && req.method === "POST") {
        const body = JSON.parse(await readBody(req)) as {
          url: string;
          header?: Record<string, string>;
        };
        apiCalls.push(body);

        // Daily returns real Claude & GPT quota (50%), omitting Gemini -> triggers cloudcode-pa fallback
        if (body.url.startsWith("https://daily-cloudcode-pa.googleapis.com/")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              status_code: 200,
              body: JSON.stringify({
                groups: [
                  {
                    displayName: "Claude and GPT models",
                    buckets: [
                      { remainingFraction: 0.5, resetTime: reset7dClaude },
                      { remainingFraction: 1.0, resetTime: reset5h },
                    ],
                  },
                ],
              }),
            }),
          );
          return;
        }

        // cloudcode-pa returns Gemini Models + unmetered 1.0 placeholder for Claude & GPT
        if (body.url.startsWith("https://cloudcode-pa.googleapis.com/")) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              status_code: 200,
              body: JSON.stringify({
                groups: [
                  {
                    displayName: "Gemini Models",
                    buckets: [
                      { remainingFraction: 0.86, resetTime: reset7dGemini },
                      { remainingFraction: 1.0, resetTime: reset5h },
                    ],
                  },
                  {
                    displayName: "Claude and GPT models",
                    buckets: [
                      { remainingFraction: 1.0, resetTime: fakePlaceholderReset },
                    ],
                  },
                ],
              }),
            }),
          );
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });

    try {
      assert.equal(ANTIGRAVITY_USER_AGENT, "antigravity/hub/2.23.0 darwin/arm64");
      const config: QvaneConfig = {
        configVersion: CONFIG_VERSION,
        cooldownSeconds: 90,
        warnThresholdPct: 15,
        sources: { cliproxyapi: [{ id: "cpa-1", url: baseUrl, enabled: true }] },
      };

      const snap = await getQuotaSnapshot({
        config,
        cacheFile: path.join(tmp, "snapshot.json"),
        lockFile: path.join(tmp, "fetch.lock"),
        now: () => nowMs,
      });

      assert.equal(apiCalls.length, 2);
      assert.equal(
        apiCalls[0]?.url,
        "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
      );
      assert.equal(
        apiCalls[1]?.url,
        "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
      );
      assert.equal(apiCalls[0]?.header?.["User-Agent"], "antigravity/hub/2.23.0 darwin/arm64");
      assert.equal(apiCalls[1]?.header?.["User-Agent"], "antigravity/hub/2.23.0 darwin/arm64");

      const geminiPool = snap.pools.find((p) => p.modelGroup === "gemini");
      const claudePool = snap.pools.find((p) => p.modelGroup === "claude");
      assert.ok(geminiPool, "Gemini Models pool must exist");
      assert.ok(claudePool, "Claude & GPT pool must exist");
      assert.equal(geminiPool.modelGroupLabel, "Gemini Models");
      assert.equal(claudePool.modelGroupLabel, "Claude & GPT");
      // Daily real 50% MUST win over cloudcode-pa 1.0 placeholder for Claude and GPT models
      assert.equal(claudePool.accounts[0]?.effectiveRemainingPct, 50);
      assert.equal(geminiPool.accounts[0]?.effectiveRemainingPct, 86);

      const cardOut = renderDefault(snap, { columns: 88, nowMs });
      assert.match(cardOut, /Gemini Models\s+7d .* 86% \(5d16h\).*│ 5h .* 100%/);
      assert.match(cardOut, /Claude & GPT\s+7d .* 50% \(5d17h\).*│ 5h .* 100%/);
      assert.equal(seenPaths.some((p) => p.includes("usage-queue")), false);
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("(b) strictly classifies 5h (<=12h) vs 7d (>24h): 4h59m NEVER maps to 7d and 6d23h NEVER maps to 5h", () => {
    const nowMs = Date.parse("2026-11-27T18:28:17.000Z");
    const reset4h59m = new Date(nowMs + (4 * 60 + 59) * 60 * 1000).toISOString();
    const reset11h30m = new Date(nowMs + (11 * 60 + 30) * 60 * 1000).toISOString();
    const reset6d23h = new Date(nowMs + (6 * 24 + 23) * 3600 * 1000).toISOString();

    // Direct classifyWindow checks (including conflicting labels!)
    assert.equal(classifyWindow({ window: "7d", resetAt: reset4h59m, nowMs }), "5h");
    assert.equal(classifyWindow({ window: "weekly", resetAt: reset11h30m, nowMs }), "5h");
    assert.equal(classifyWindow({ window: "5h", resetAt: reset6d23h, nowMs }), "7d");
    assert.equal(classifyWindow({ window: "session", resetAt: reset6d23h, nowMs }), "7d");
    assert.equal(classifyWindow({ window: "hourly_quota", nowMs }), "5h");
    assert.equal(classifyWindow({ window: "weekly_limit", nowMs }), "7d");

    // Live-audit repro: 5h=100% (4h59m) + 7d=100% (6d23h) -> bottleneck is 7d, reset MUST be 6d23h (NEVER 4h59m!)
    const parsed = parseQuotaPayload(
      {
        groups: [
          {
            displayName: "Claude and GPT models",
            buckets: [
              { id: "window-1", remainingFraction: 1.0, resetTime: reset6d23h },
              { id: "window-2", remainingFraction: 1.0, resetTime: reset4h59m },
            ],
          },
        ],
      },
      { provider: "antigravity", nowMs, warnThresholdPct: 15 },
    );

    const grp = parsed.groups[0]!;
    assert.equal(grp.bottleneckWindow, "7d");
    assert.equal(grp.soonestResetAt, reset6d23h, "7d bottleneck must NOT attach 4h59m 5h reset");
    assert.equal(parsed.resetAt, reset6d23h, "Account resetAt must NOT attach 4h59m to 7d bottleneck");
    assert.equal(grp.buckets.find((b) => b.windowKind === "5h")?.resetAt, reset4h59m);
    assert.equal(grp.buckets.find((b) => b.windowKind === "7d")?.resetAt, reset6d23h);
  });

  it("(c) tracks multiple concurrent active accounts, per-model cooldowns[], routing badge, and local Burn Delta with 0 calls to usage-queue", async () => {
    const tmp = makeTempDir("qvane-w6-live-");
    let currentNowMs = Date.parse("2026-11-27T18:00:00.000Z");
    const reset5h = new Date(currentNowMs + 4 * 3600 * 1000).toISOString();
    const reset7d = new Date(currentNowMs + (5 * 24 + 16) * 3600 * 1000).toISOString();
    const cooldownAt = new Date(currentNowMs + 18 * 60 * 1000).toISOString();
    let fetchRound = 0;
    const requestedPaths: string[] = [];

    const makeObjectBuckets = (last10m: number, prev10m = 0) => {
      const arr = Array.from({ length: 20 }, () => ({ success: 0, failed: 0 }));
      arr[18] = { success: prev10m, failed: 0 };
      arr[19] = { success: last10m, failed: 0 };
      return arr;
    };

    const { server, baseUrl } = await startMockServer(async (req, res) => {
      requestedPaths.push(req.url ?? "");
      if (req.url === "/v0/management/auth-files") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            files: [
              {
                auth_index: 1,
                provider: "antigravity",
                email: "hossam1@gmail.com",
                recent_requests: makeObjectBuckets(12, 8),
                cooldowns: [
                  {
                    scope: "model",
                    model_key: "gemini-4-neon",
                    retry_at: cooldownAt,
                    remaining_seconds: 1080,
                    reason: "quota_exceeded",
                  },
                ],
              },
              {
                auth_index: 2,
                provider: "antigravity",
                email: "hossam2@gmail.com",
                recent_requests: makeObjectBuckets(7, 5),
              },
              {
                auth_index: 3,
                provider: "antigravity",
                email: "idle@gmail.com",
                recent_requests: makeObjectBuckets(0, 4),
              },
            ],
          }),
        );
        return;
      }
      if (req.url === "/v0/management/config") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            routing: {
              strategy: "round-robin",
              "session-affinity": true,
              "session-affinity-ttl": "1h0m0s",
            },
          }),
        );
        return;
      }
      if (req.url === "/v0/management/quota/providers") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ providers: [] }));
        return;
      }
      if (req.url === "/v0/management/api-call" && req.method === "POST") {
        const body = JSON.parse(await readBody(req)) as { auth_index: number };
        // Round 1: acct 1 Gemini = 90%; Round 2 (40m later): acct 1 Gemini = 86% (-4% in 40m)
        const geminiFrac = body.auth_index === 1 && fetchRound >= 2 ? 0.86 : 0.9;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            status_code: 200,
            body: JSON.stringify({
              groups: [
                {
                  displayName: "Gemini Models",
                  buckets: [
                    { remainingFraction: geminiFrac, resetTime: reset7d },
                    { remainingFraction: 1.0, resetTime: reset5h },
                  ],
                },
                {
                  displayName: "Claude and GPT models",
                  buckets: [
                    { remainingFraction: 0.5, resetTime: reset7d },
                    { remainingFraction: 1.0, resetTime: reset5h },
                  ],
                },
              ],
            }),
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
        sources: { cliproxyapi: [{ id: "cpa-1", url: baseUrl, enabled: true }] },
      };
      const cacheFile = path.join(tmp, "snapshot.json");
      const lockFile = path.join(tmp, "fetch.lock");

      // Snapshot 1 at T0
      fetchRound = 1;
      const snap1 = await getQuotaSnapshot({
        config,
        cacheFile,
        lockFile,
        now: () => currentNowMs,
      });

      assert.equal(snap1.routing?.badge, "round-robin · sticky 1h");
      const gPool1 = snap1.pools.find((p) => p.modelGroup === "gemini")!;
      const active1 = gPool1.accounts.filter((a) => a.isActiveDraining === true);
      assert.equal(active1.length, 2, "Both round-robin accounts in latest 10m bucket must be LIVE");

      const acct1 = gPool1.accounts.find((a) => a.id === "cpa-1:antigravity:1")!;
      const acct2 = gPool1.accounts.find((a) => a.id === "cpa-1:antigravity:2")!;
      const acct3 = gPool1.accounts.find((a) => a.id === "cpa-1:antigravity:3")!;
      assert.equal(acct1.recentRequests10m, 12);
      assert.equal(acct1.recentRequests1h, 20);
      assert.equal(acct2.recentRequests10m, 7);
      assert.equal(acct2.recentRequests1h, 12);
      assert.equal(acct3.isActiveDraining, undefined);
      assert.equal(acct3.recentRequests1h, 4);
      assert.deepEqual(acct1.cooldowns, [{ model: "gemini-4-neon", resetsAt: cooldownAt }]);

      // Snapshot 2 at T0 + 40m -> computes zero-cost local Burn Delta (-4% in 40m)
      fetchRound = 2;
      currentNowMs += 40 * 60 * 1000;
      const snap2 = await getQuotaSnapshot({
        config,
        cacheFile,
        lockFile,
        now: () => currentNowMs,
      });

      const gPool2 = snap2.pools.find((p) => p.modelGroup === "gemini")!;
      const acct1After = gPool2.accounts.find((a) => a.id === "cpa-1:antigravity:1")!;
      assert.equal(acct1After.deltaPct, -4);
      assert.equal(acct1After.deltaWindowMin, 40);
      assert.equal(acct1After.groups?.[0]?.deltaPct, -4);
      assert.equal(acct1After.groups?.[0]?.deltaWindowMin, 40);

      // Verify ZERO calls to /v0/management/usage-queue
      assert.equal(
        requestedPaths.some((p) => p.includes("usage-queue")),
        false,
        "Must NEVER call /v0/management/usage-queue",
      );

      // Verify card rendering includes Routing, RECENT (12 req/10m), burn delta omitted, and cooldown (on snap1)
      const card1 = renderDefault(snap1, { columns: 88, nowMs: Date.parse("2026-11-27T18:00:00.000Z") });
      assert.match(card1, /Routing: round-robin \(sticky 1h\)/);
      assert.match(card1, /RECENT \(12 req\/10m\)/);
      assert.match(card1, /RECENT \(7 req\/10m\)/);
      assert.match(card1, /⏳ Cooldown: gemini-4-neon \(18m\)/);

      const card2 = renderDefault(snap2, { columns: 88, nowMs: currentNowMs });
      // Wave 7: burn delta stays in --json only (no confusing ▼-X% suffix in CLI cards)
      assert.equal(card2.includes("▼-4%"), false);
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("(d) disambiguates colliding masked emails deterministically (ho***1@gmail.com, ho***2@gmail.com) while preserving --reveal", () => {
    const resolved = disambiguateAccountLabels([
      {
        id: "cpa:ag:2",
        provider: "antigravity",
        label: "h***@gmail.com",
        rawLabel: "hossam.work@gmail.com",
      },
      {
        id: "cpa:ag:1",
        provider: "antigravity",
        label: "h***@gmail.com",
        rawLabel: "hossam.main@gmail.com",
      },
      {
        id: "cpa:ag:3",
        provider: "antigravity",
        label: "a***@gmail.com",
        rawLabel: "alice@gmail.com",
      },
    ]);

    assert.equal(resolved.get("cpa:ag:1"), "ho***1@gmail.com");
    assert.equal(resolved.get("cpa:ag:2"), "ho***2@gmail.com");
    assert.equal(resolved.get("cpa:ag:3"), "a***@gmail.com");
  });

  it("(e) guarantees zero line overflow at 42 cols (narrow + --compact) and renders crisp OpenCode /quota cards", async () => {
    const tmp = makeTempDir("qvane-w6-compact-");
    const nowMs = Date.parse("2026-11-27T18:00:00.000Z");
    const reset5h = new Date(nowMs + 4 * 3600 * 1000 + 59 * 60 * 1000).toISOString();
    const reset7d = new Date(nowMs + (5 * 24 + 16) * 3600 * 1000).toISOString();
    const cooldownAt = new Date(nowMs + 18 * 60 * 1000).toISOString();

    assert.equal(parseArgs(["--compact"]).compact, true);

    const { server, baseUrl } = await startMockServer(async (req, res) => {
      if (req.url === "/v0/management/auth-files") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            files: [
              {
                auth_index: 1,
                provider: "antigravity",
                email: "hossam.first@gmail.com",
                recent_requests: [0, 0, 12],
                cooldowns: [{ model: "gemini-4-neon", resets_at: cooldownAt }],
              },
              {
                auth_index: 2,
                provider: "antigravity",
                email: "hossam.second@gmail.com",
                recent_requests: [0, 0, 0],
              },
            ],
          }),
        );
        return;
      }
      if (req.url === "/v0/management/config") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            routing: { strategy: "round-robin", "session-affinity": true, "session-affinity-ttl": "1h" },
          }),
        );
        return;
      }
      if (req.url === "/v0/management/quota/providers") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ providers: [] }));
        return;
      }
      if (req.url === "/v0/management/api-call" && req.method === "POST") {
        await readBody(req);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            status_code: 200,
            body: JSON.stringify({
              groups: [
                {
                  displayName: "Gemini Models",
                  buckets: [
                    { remainingFraction: 0.86, resetTime: reset7d },
                    { remainingFraction: 1.0, resetTime: reset5h },
                  ],
                },
                {
                  displayName: "Claude and GPT models",
                  buckets: [
                    { remainingFraction: 0.5, resetTime: reset7d },
                    { remainingFraction: 1.0, resetTime: reset5h },
                  ],
                },
              ],
            }),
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
        sources: { cliproxyapi: [{ id: "cpa-1", url: baseUrl, enabled: true }] },
      };
      const cacheFile = path.join(tmp, "snapshot.json");
      const lockFile = path.join(tmp, "fetch.lock");
      const snap = await getQuotaSnapshot({ config, cacheFile, lockFile, now: () => nowMs });

      // 42-col narrow mode AND --compact on 120-col terminal MUST strictly be <= 42 chars/line
      for (const out of [
        renderDefault(snap, { columns: 42, nowMs }),
        renderDefault(snap, { columns: 120, compact: true, nowMs }),
        renderAll(snap, { columns: 42, nowMs }),
      ]) {
        for (const line of out.split("\n")) {
          assert.ok(
            line.length <= 42,
            `Compact/42-col line exceeded 42 chars (${line.length}): "${line}"`,
          );
        }
        assert.match(out, /ho\*\*\*1@gmail\.com/);
        assert.match(out, /ho\*\*\*2@gmail\.com/);
        assert.match(out, /Gemini [█░]{5} 7d:86% 5d16h · 5h:100%/);
      }

      // OpenCode /quota compact renders <= 42 chars/line cleanly
      const toasts: Array<{ message: string }> = [];
      let registeredRun: ((input?: string) => Promise<unknown> | unknown) | undefined;
      const plugin = createQuotaVanePlugin({
        engineOptions: { config, cacheFile, lockFile, now: () => nowMs },
      });
      await plugin.setup({
        keymap: {
          layer: (factory) => {
            registeredRun = factory().commands[0]?.run;
          },
        },
        ui: {
          toast: {
            show: (t) => {
              toasts.push({ message: t.message });
            },
          },
        },
      });
      await registeredRun?.("compact");
      assert.equal(toasts.length, 1);
      for (const line of toasts[0]!.message.split("\n")) {
        assert.ok(
          line.length <= 42,
          `OpenCode /quota compact line exceeded 42 chars (${line.length}): "${line}"`,
        );
      }
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("(f) serves OLED horizontal dual-track Mini-PWA strictly <15 KB raw with zero SW and zero external CDNs", () => {
    const html = renderPwaHtml();
    const rawBytes = Buffer.byteLength(html, "utf8");
    const gzipBytes = zlib.gzipSync(html).byteLength;

    assert.ok(rawBytes < 15 * 1024, `Mini-PWA raw size must be < 15 KB, got ${rawBytes} B`);
    assert.ok(gzipBytes < 15 * 1024, `Mini-PWA gzip size must be < 15 KB, got ${gzipBytes} B`);
    assert.ok(html.includes("#0A0A0C"), "OLED background #0A0A0C required");
    assert.ok(html.includes("#131419"), "OLED card #131419 required");
    assert.ok(html.includes("tabular-nums"), "tabular-nums required");
    assert.ok(html.includes(".bar7{height:6px"), "6px weekly horizontal bar required");
    assert.ok(html.includes(".bar5{height:3.5px"), "slim 3.5px 5h horizontal bar required");
    assert.ok(html.includes("#10B981") && html.includes("#F59E0B") && html.includes("#EF4444"));
    assert.ok(html.includes("#22D3EE"), "Cyan LIVE pill required");
    assert.ok(html.includes("route-pill"), "Routing pill required");
    assert.ok(html.includes("cooldowns"), "Cooldown chips required");
    assert.ok(html.includes("Gemini Models") && html.includes("Claude & GPT"));
    assert.ok(!/serviceWorker|navigator\.serviceWorker|sw\.js/i.test(html), "Zero SW allowed");
    assert.ok(!/https?:\/\/(cdn|fonts|unpkg|jsdelivr)/i.test(html), "Zero external CDNs allowed");
  });
});
