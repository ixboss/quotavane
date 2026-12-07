import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as zlib from "node:zlib";

import { renderDefault, stripAnsi } from "#cli/render.js";
import { loadConfig } from "#core/config.js";
import { CONFIG_VERSION, type QuotaSnapshot, type QvaneConfig } from "#core/types.js";
import { renderPwaHtml } from "#serve/pwa.js";
import { fetchLiveInFlight, startServeServer } from "#serve/server.js";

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
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
  });
}

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

describe("Wave 8 (V1.0.1 Mini-PWA & Live In-Flight Polish)", () => {
  it("preserves and disambiguates all 6 colliding accounts through /api/summary.json, CLI, and PWA logic without dropping any account", async () => {
    const tmp = makeTempDir("qvane-w8-six-");
    const nowMs = Date.parse("2026-11-28T00:30:00.000Z");
    const reset7d = new Date(nowMs + (5 * 24 + 12) * 3600 * 1000).toISOString();
    const reset5h = new Date(nowMs + 4 * 3600 * 1000).toISOString();
    const token = "ro-w8-six-token-123";

    const sixEmails = [
      { auth_index: "id-ho-1", email: "hossam.a@gmail.com", recent: [0, 0, 7] },
      { auth_index: "id-ho-2", email: "hossam.b@gmail.com", recent: [0, 0, 0] },
      { auth_index: "id-in-1", email: "inbox.one@gmail.com", recent: [0, 0, 0] },
      { auth_index: "id-ix-2", email: "ixboss.two@gmail.com", recent: [0, 0, 3] },
      { auth_index: "id-b4-1", email: "b4dev@gmail.com", recent: [0, 0, 0] },
      { auth_index: "id-bo-2", email: "boss.alt@gmail.com", recent: [0, 0, 0] },
    ];

    const cpa = await startMockServer(async (req, res) => {
      if (req.url === "/v0/management/auth-files") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            files: sixEmails.map((x) => ({
              auth_index: x.auth_index,
              provider: "antigravity",
              email: x.email,
              recent_requests: x.recent,
            })),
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
                    { remainingFraction: 0.9, resetTime: reset7d },
                    { remainingFraction: 1.0, resetTime: reset5h },
                  ],
                },
                {
                  displayName: "Claude and GPT models",
                  buckets: [
                    { remainingFraction: 0.6, resetTime: reset7d },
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

    // Also verify array-shaped legacy config.json sources compatibility
    const legacyCfgPath = path.join(tmp, "config.json");
    fs.writeFileSync(
      legacyCfgPath,
      JSON.stringify({
        configVersion: 1,
        cooldownSeconds: 90,
        serveReadOnlyToken: token,
        sources: [{ id: "cpa-1", kind: "cliproxyapi", baseUrl: cpa.baseUrl }],
      }),
      "utf8",
    );

    const loaded = loadConfig({ configFile: legacyCfgPath, env: {} });
    assert.equal(loaded.sources.cliproxyapi.length, 1);
    assert.equal(loaded.sources.cliproxyapi[0]?.url, cpa.baseUrl);

    const handle = await startServeServer({
      host: "127.0.0.1",
      port: 0,
      config: loaded,
      cacheFile: path.join(tmp, "snapshot.json"),
      lockFile: path.join(tmp, "fetch.lock"),
      now: () => nowMs,
    });

    try {
      const res = await fetch(`${handle.url}/api/summary.json`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(res.status, 200);
      const snap = (await res.json()) as QuotaSnapshot;

      const geminiPool = snap.pools.find((p) => p.modelGroup === "gemini");
      const claudePool = snap.pools.find((p) => p.modelGroup === "claude");
      assert.equal(geminiPool?.totalAccounts, 6);
      assert.equal(claudePool?.totalAccounts, 6);

      const labels = new Set(geminiPool!.accounts.map((a) => a.label));
      assert.deepEqual(
        [...labels].sort(),
        [
          "b4***1@gmail.com",
          "bo***2@gmail.com",
          "ho***1@gmail.com",
          "ho***2@gmail.com",
          "in***1@gmail.com",
          "ix***2@gmail.com",
        ],
      );

      // CLI renders all 6 accounts with honest RECENT labels (not misleading LIVE)
      const cliOut = stripAnsi(renderDefault(snap, { columns: 96, nowMs }));
      for (const lbl of labels) {
        assert.ok(cliOut.includes(lbl), `CLI missing account label ${lbl}`);
      }
      assert.match(cliOut, /RECENT \(7 req\/10m\)/);
      assert.match(cliOut, /RECENT \(3 req\/10m\)/);
      assert.equal(cliOut.includes("LIVE (7"), false);
    } finally {
      await handle.close();
      await closeServer(cpa.server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("respects cooldown on POST /api/refresh, refreshes live once past cooldown, and wires liveStatusUrl + GET /api/live.json with 0 upstream quota calls", async () => {
    const tmp = makeTempDir("qvane-w8-live-");
    let nowMs = Date.parse("2026-11-28T00:40:00.000Z");
    const token = "ro-w8-live-token-456";
    let cpaHits = 0;
    let inFlightState: Array<{ model: string; combo?: string; startedAt?: number }> = [
      { model: "claude-opus-4-6", combo: "default", startedAt: nowMs - 1500 },
    ];

    const cpa = await startMockServer(async (req, res) => {
      cpaHits++;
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
      if (req.url === "/v0/management/quota/fetch") {
        await readBody(req);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ remaining_pct: cpaHits > 3 ? 75 : 80 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const liveSrv = await startMockServer((req, res) => {
      if (req.url === "/status") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ inFlight: inFlightState }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const config: QvaneConfig = {
      configVersion: CONFIG_VERSION,
      cooldownSeconds: 60,
      warnThresholdPct: 15,
      serveReadOnlyToken: token,
      liveStatusUrl: `${liveSrv.baseUrl}/status`,
      sources: { cliproxyapi: [{ id: "cpa-1", url: cpa.baseUrl, enabled: true }] },
    };

    const handle = await startServeServer({
      host: "127.0.0.1",
      port: 0,
      config,
      cacheFile: path.join(tmp, "snapshot.json"),
      lockFile: path.join(tmp, "fetch.lock"),
      now: () => nowMs,
    });

    try {
      // 1. Initial GET /api/summary.json populates cache and attaches liveInFlight
      const r1 = await fetch(`${handle.url}/api/summary.json`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(r1.status, 200);
      const s1 = (await r1.json()) as QuotaSnapshot;
      assert.equal(s1.liveStatusEnabled, true);
      assert.deepEqual(s1.liveInFlight, [
        { model: "claude-opus-4-6", combo: "default", startedAt: nowMs - 1500 },
      ]);
      const hitsAfterInitial = cpaHits;
      assert.ok(hitsAfterInitial >= 1);

      // 2. POST /api/refresh INSIDE 60s cooldown MUST NOT hit upstream CPA
      nowMs += 20_000;
      const r2 = await fetch(`${handle.url}/api/refresh`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(r2.status, 200);
      assert.equal(cpaHits, hitsAfterInitial, "POST /api/refresh must honor local cooldown");
      assert.ok(Number(r2.headers.get("x-qvane-cooldown-remaining")) >= 39);

      // 3. GET /api/live.json requires Bearer auth and polls ONLY local liveStatusUrl (0 CPA hits)
      const unauthLive = await fetch(`${handle.url}/api/live.json`);
      assert.equal(unauthLive.status, 401);

      const live1 = await fetch(`${handle.url}/api/live.json`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(live1.status, 200);
      assert.equal(live1.headers.get("cache-control"), "no-store");
      const liveBody1 = (await live1.json()) as {
        configured: boolean;
        inFlight: Array<{ model: string }>;
      };
      assert.equal(liveBody1.configured, true);
      assert.equal(liveBody1.inFlight[0]?.model, "claude-opus-4-6");
      assert.equal(cpaHits, hitsAfterInitial, "/api/live.json must NEVER hit upstream quota APIs");

      // Flip inFlight to empty -> /api/live.json reflects instantaneously
      inFlightState = [];
      const live2 = await fetch(`${handle.url}/api/live.json`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const liveBody2 = (await live2.json()) as { inFlight: unknown[] };
      assert.deepEqual(liveBody2.inFlight, []);
      assert.equal(cpaHits, hitsAfterInitial);

      // 4. Advance past 60s cooldown -> POST /api/refresh performs a live upstream fetch
      nowMs += 45_000;
      const r3 = await fetch(`${handle.url}/api/refresh`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(r3.status, 200);
      const s3 = (await r3.json()) as QuotaSnapshot;
      assert.equal(s3.fromCache, false);
      assert.ok(cpaHits > hitsAfterInitial, "POST /api/refresh must fetch live once cooldown expires");

      // 5. Graceful omit when liveStatusUrl is unset, unreachable, or non-loopback
      assert.equal(await fetchLiveInFlight(undefined), undefined);
      assert.equal(await fetchLiveInFlight("http://127.0.0.1:1/unreachable"), undefined);
      assert.equal(await fetchLiveInFlight("https://example.com/status"), undefined);
    } finally {
      await handle.close();
      await closeServer(cpa.server);
      await closeServer(liveSrv.server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps Mini-PWA strictly <15 KB raw with visibilitychange auto-refresh, Dynamic Island clearance, RECENT pills, LIVE banner, and 0 SW", () => {
    const html = renderPwaHtml();
    const rawBytes = Buffer.byteLength(html, "utf8");
    const gzipBytes = zlib.gzipSync(html).byteLength;

    assert.ok(rawBytes < 15 * 1024, `Mini-PWA raw HTML exceeded 15 KB: ${rawBytes} B`);
    assert.ok(gzipBytes < 15 * 1024, `Mini-PWA gzip HTML exceeded 15 KB: ${gzipBytes} B`);

    // Dynamic Island top clearance + home-indicator bottom clearance + nowrap topbar buttons
    assert.ok(html.includes("calc(env(safe-area-inset-top) + 24px)"));
    assert.ok(html.includes("calc(env(safe-area-inset-bottom) + 28px)"));
    assert.ok(html.includes("white-space:nowrap"));

    // Static KPI strip directly below topbar and ABOVE Multi-Stream LIVE panel (zero layout shift)
    assert.ok(html.indexOf('id="macro"') < html.indexOf('id="lv"'));
    assert.ok(html.indexOf('id="lv"') < html.indexOf('id="fl"'));

    // Auto-refresh hooks (DOMContentLoaded + visibilitychange)
    assert.ok(html.includes("DOMContentLoaded"));
    assert.ok(html.includes("visibilitychange"));
    assert.ok(html.includes('visibilityState==="visible"'));

    // Visual spinner + Updated timestamp + Refresh button Wait countdown (no duplicate meta countdown)
    assert.ok(html.includes("@keyframes sp"));
    assert.ok(html.includes("Updated "));
    assert.ok(html.includes('"Wait "'));
    assert.ok(!html.includes('id="ct"'));

    // Honest RECENT badge + Multi-Stream LIVE panel (single dot, Likely/Pool right label, chips, /api/live.json)
    assert.ok(html.includes("RECENT (") && html.includes("RECENT 10m"));
    assert.ok(html.includes('"LIVE · "') && html.includes("STREAM"));
    assert.ok(!html.includes("● LIVE"), "Must use single pulsing dot (no duplicate ● glyph)");
    assert.ok(html.includes('"Likely: "') && html.includes('"Pool: "'));
    assert.ok(html.includes("/api/live.json"));

    // localStorage persistence + Lock / Sign Out + zero SW + zero CDNs
    assert.ok(html.includes("localStorage") && html.includes("qvane_ro_token"));
    assert.ok(html.includes("Lock / Sign Out"));
    assert.ok(!/serviceWorker|navigator\.serviceWorker|sw\.js/i.test(html));
    assert.ok(!/https?:\/\/(cdn|fonts|unpkg|jsdelivr)/i.test(html));
  });
});
