import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";

import { renderDefault, stripAnsi } from "#cli/render.js";
import { getQuotaSnapshot } from "#core/engine.js";
import {
  DEFAULT_ACCOUNT_FETCH_CONCURRENCY,
  DEFAULT_BATCH_JITTER_MAX_MS,
  DEFAULT_BATCH_JITTER_MIN_MS,
} from "#core/sources/cliproxyapi.js";
import { CONFIG_VERSION, type QvaneConfig } from "#core/types.js";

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

describe("Wave 9 (V1.0.1 Anti-Ban Hardening: Disabled Skip & Staggered Concurrency)", () => {
  it("(a) skips disabled: true credentials with 0 upstream api-call/quota-fetch requests and surfaces DISABLED without DEAD/ERR", async () => {
    const tmp = makeTempDir("qvane-w9-disabled-");
    const nowMs = Date.parse("2026-11-28T01:00:00.000Z");
    const reset7d = new Date(nowMs + 5 * 24 * 3600 * 1000).toISOString();
    const reset5h = new Date(nowMs + 4 * 3600 * 1000).toISOString();
    const fetchedAuthIndices: Array<string | number> = [];

    const { server, baseUrl } = await startMockServer(async (req, res) => {
      if (req.url === "/v0/management/auth-files") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            files: [
              {
                auth_index: "active-1",
                provider: "antigravity",
                email: "active@example.com",
                disabled: false,
              },
              {
                auth_index: "disabled-1",
                provider: "antigravity",
                email: "paused@example.com",
                disabled: true,
              },
              {
                auth_index: "disabled-2",
                provider: "codex",
                email: "paused-codex@example.com",
                disabled: true,
              },
            ],
          }),
        );
        return;
      }
      if (req.url === "/v0/management/quota/providers") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ providers: ["codex"] }));
        return;
      }
      if (
        (req.url === "/v0/management/api-call" || req.url === "/v0/management/quota/fetch") &&
        req.method === "POST"
      ) {
        const body = JSON.parse(await readBody(req)) as { auth_index: string | number };
        fetchedAuthIndices.push(body.auth_index);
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
                    { remainingFraction: 0.8, resetTime: reset7d },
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
        cooldownSeconds: 180,
        warnThresholdPct: 15,
        sources: { cliproxyapi: [{ id: "cpa-1", url: baseUrl, enabled: true }] },
      };

      const snap = await getQuotaSnapshot({
        config,
        cacheFile: path.join(tmp, "snapshot.json"),
        lockFile: path.join(tmp, "fetch.lock"),
        now: () => nowMs,
        stagger: { jitterMinMs: 0, jitterMaxMs: 0 },
      });

      // Strictly ZERO upstream requests sent for disabled-1 or disabled-2
      assert.deepEqual(fetchedAuthIndices, ["active-1"]);
      assert.equal(snap.health, "ok", "Disabled credentials must NOT degrade health to dead/error");

      const geminiPool = snap.pools.find((p) => p.modelGroup === "gemini")!;
      const disabledAg = geminiPool.accounts.find((a) => a.id === "cpa-1:antigravity:disabled-1");
      assert.ok(disabledAg, "Disabled antigravity account should be surfaced cleanly");
      assert.equal(disabledAg.status, "DISABLED");
      assert.equal(disabledAg.disabled, true);
      assert.equal(disabledAg.remainingPct, null);

      const codexPool = snap.pools.find((p) => p.provider === "codex")!;
      const disabledCx = codexPool.accounts.find((a) => a.id === "cpa-1:codex:disabled-2");
      assert.ok(disabledCx, "Disabled codex account should be surfaced cleanly");
      assert.equal(disabledCx.status, "DISABLED");
      assert.equal(disabledCx.disabled, true);

      const rendered = stripAnsi(renderDefault(snap, { columns: 96, nowMs }));
      assert.match(rendered, /1\/1 OK/);
      assert.match(rendered, /DISABLED/);
      assert.equal(rendered.includes("DEAD"), false);
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("(b) enforces bounded staggered fetching (max 2 simultaneous in-flight fetches) and 250-600ms inter-batch jitter by default", async () => {
    const tmp = makeTempDir("qvane-w9-stagger-");
    const nowMs = Date.parse("2026-11-28T01:05:00.000Z");
    const reset7d = new Date(nowMs + 5 * 24 * 3600 * 1000).toISOString();
    const reset5h = new Date(nowMs + 4 * 3600 * 1000).toISOString();

    let inFlight = 0;
    let maxInFlight = 0;
    let quotaFetchCount = 0;
    const sleepCalls: number[] = [];

    assert.equal(DEFAULT_ACCOUNT_FETCH_CONCURRENCY, 2);
    assert.equal(DEFAULT_BATCH_JITTER_MIN_MS, 250);
    assert.equal(DEFAULT_BATCH_JITTER_MAX_MS, 600);

    const { server, baseUrl } = await startMockServer(async (req, res) => {
      if (req.url === "/v0/management/auth-files") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            files: Array.from({ length: 6 }, (_, i) => ({
              auth_index: i + 1,
              provider: "antigravity",
              email: `user${i + 1}@example.com`,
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
        inFlight++;
        quotaFetchCount++;
        if (inFlight > maxInFlight) {
          maxInFlight = inFlight;
        }
        await new Promise((r) => setTimeout(r, 15));
        inFlight--;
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
                    { remainingFraction: 0.75, resetTime: reset7d },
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
        cooldownSeconds: 180,
        warnThresholdPct: 15,
        sources: { cliproxyapi: [{ id: "cpa-1", url: baseUrl, enabled: true }] },
      };

      // Inject instant spy sleep WITHOUT overriding jitterMinMs/jitterMaxMs so default 250-600ms range is verified fast!
      const snap = await getQuotaSnapshot({
        config,
        cacheFile: path.join(tmp, "snapshot.json"),
        lockFile: path.join(tmp, "fetch.lock"),
        now: () => nowMs,
        stagger: {
          sleep: async (ms) => {
            sleepCalls.push(ms);
          },
        },
      });

      assert.equal(quotaFetchCount, 6);
      assert.ok(
        maxInFlight <= 2,
        `Expected max simultaneous account fetches <= 2, observed ${maxInFlight}`,
      );
      assert.equal(maxInFlight, 2, "Expected batches of 2 concurrent fetches");
      assert.equal(sleepCalls.length, 2, "6 accounts / batch size 2 => 2 inter-batch jitter sleeps");
      for (const ms of sleepCalls) {
        assert.ok(
          ms >= 250 && ms <= 600,
          `Expected default inter-batch jitter in [250, 600]ms, got ${ms}ms`,
        );
      }
      assert.equal(snap.pools.find((p) => p.modelGroup === "gemini")?.totalAccounts, 6);
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
