import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { acquireLock, parseRetryAfter } from "#core/cache.js";
import { getQuotaSnapshot } from "#core/engine.js";
import { CONFIG_VERSION, type QvaneConfig } from "#core/types.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function startMockServer(
  handler: http.RequestListener,
): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(handler);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Unexpected server address");
  }
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function closeServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

describe("Cache, Lockfile, Cooldown & Retry-After Engine", () => {
  it("deduplicates two rapid calls within cooldownSeconds to exactly 1 upstream HTTP request", async () => {
    const tmp = makeTempDir("qvane-cooldown-");
    let requestCount = 0;

    const { server, baseUrl } = await startMockServer((req, res) => {
      if (req.url === "/api/v1/key") {
        requestCount++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              label: "sk-or-prod",
              usage: 10,
              limit: 50,
              limit_remaining: 40,
              limit_reset: "monthly",
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      let fakeNow = Date.parse("2026-11-27T12:00:00.000Z");
      const config: QvaneConfig = {
        configVersion: CONFIG_VERSION,
        cooldownSeconds: 90,
        warnThresholdPct: 15,
        sources: {
          cliproxyapi: [],
          openrouter: {
            id: "openrouter",
            apiKey: "sk-or-test-key-1234",
            baseUrl,
            enabled: true,
          },
        },
      };

      const cacheFile = path.join(tmp, "snapshot.json");
      const lockFile = path.join(tmp, "fetch.lock");

      const first = await getQuotaSnapshot({
        config,
        cacheFile,
        lockFile,
        now: () => fakeNow,
      });
      assert.equal(first.fromCache, false);
      assert.equal(requestCount, 1);
      assert.equal(first.pools[0]?.aggregateRemainingPct, 80);

      // Second call 10 seconds later (within 90s cooldown) -> cache hit, 0 new HTTP requests
      fakeNow += 10_000;
      const second = await getQuotaSnapshot({
        config,
        cacheFile,
        lockFile,
        now: () => fakeNow,
      });
      assert.equal(second.fromCache, true);
      assert.equal(second.stale, false);
      assert.equal(requestCount, 1);

      // Third call after 91 seconds -> cooldown expired, triggers 2nd HTTP request
      fakeNow += 81_000;
      const third = await getQuotaSnapshot({
        config,
        cacheFile,
        lockFile,
        now: () => fakeNow,
      });
      assert.equal(third.fromCache, false);
      assert.equal(requestCount, 2);
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("automatically reclaims a stale .lock file older than 15 seconds without hanging", async () => {
    const tmp = makeTempDir("qvane-lock-");
    const lockFile = path.join(tmp, "fetch.lock");
    const nowMs = Date.parse("2026-11-27T12:00:30.000Z");

    try {
      // Pre-seed a stale lockfile created 20 seconds ago
      fs.writeFileSync(
        lockFile,
        JSON.stringify({
          pid: 999999,
          createdAt: nowMs - 20_000,
          token: "stale-dead-process",
        }),
        { encoding: "utf8", mode: 0o600 },
      );

      const start = Date.now();
      const handle = await acquireLock(lockFile, {
        now: () => nowMs,
        staleMs: 15_000,
        waitTimeoutMs: 2_000,
      });
      const elapsed = Date.now() - start;

      assert.ok(handle, "Expected stale lock to be reclaimed");
      assert.equal(handle.reclaimedStale, true);
      assert.ok(elapsed < 500, `Expected immediate reclaim, took ${elapsed}ms`);

      const currentLock = JSON.parse(fs.readFileSync(lockFile, "utf8")) as {
        pid: number;
        createdAt: number;
      };
      assert.equal(currentLock.pid, process.pid);
      assert.equal(currentLock.createdAt, nowMs);

      handle.release();
      assert.equal(fs.existsSync(lockFile), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces strict Retry-After circuit breaker (blocks even --refresh until deadline passes)", async () => {
    const tmp = makeTempDir("qvane-retry-");
    let requestCount = 0;
    let shouldRateLimit = true;

    const { server, baseUrl } = await startMockServer((req, res) => {
      if (req.url === "/api/v1/key") {
        requestCount++;
        if (shouldRateLimit) {
          res.writeHead(429, {
            "Content-Type": "application/json",
            "Retry-After": "120",
          });
          res.end(JSON.stringify({ error: "rate_limited" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              label: "sk-or-prod",
              usage: 5,
              limit: 100,
              limit_remaining: 95,
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      let fakeNow = Date.parse("2026-11-27T12:00:00.000Z");
      const config: QvaneConfig = {
        configVersion: CONFIG_VERSION,
        cooldownSeconds: 90,
        warnThresholdPct: 15,
        sources: {
          cliproxyapi: [],
          openrouter: {
            id: "openrouter",
            apiKey: "sk-or-test-key-5678",
            baseUrl,
            enabled: true,
          },
        },
      };

      const cacheFile = path.join(tmp, "snapshot.json");
      const lockFile = path.join(tmp, "fetch.lock");

      // 1st call gets 429 with Retry-After: 120
      const first = await getQuotaSnapshot({
        config,
        cacheFile,
        lockFile,
        now: () => fakeNow,
      });
      assert.equal(requestCount, 1);
      assert.equal(first.health, "warn");
      assert.equal(first.errors[0]?.code, "RATE_LIMITED");
      assert.ok(first.errors[0]?.retryAfterAt);

      // 2nd call 30s later WITH --refresh -> MUST STILL BE BLOCKED (0 new HTTP calls!)
      fakeNow += 30_000;
      const blocked = await getQuotaSnapshot({
        config,
        cacheFile,
        lockFile,
        refresh: true,
        now: () => fakeNow,
      });
      assert.equal(requestCount, 1, "--refresh must NEVER bypass server Retry-After");
      assert.equal(blocked.errors[0]?.code, "RATE_LIMITED");
      assert.match(blocked.errors[0]?.message ?? "", /Retry-After/i);

      // 3rd call after 121s (deadline passed) -> allowed to fetch again
      shouldRateLimit = false;
      fakeNow += 91_000;
      const recovered = await getQuotaSnapshot({
        config,
        cacheFile,
        lockFile,
        refresh: true,
        now: () => fakeNow,
      });
      assert.equal(requestCount, 2);
      assert.equal(recovered.health, "ok");
      assert.equal(recovered.pools[0]?.aggregateRemainingPct, 95);
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("parses both numeric seconds and HTTP-date Retry-After headers", () => {
    const nowMs = Date.parse("2026-11-27T12:00:00.000Z");
    assert.equal(parseRetryAfter("90", nowMs), nowMs + 90_000);
    assert.equal(
      parseRetryAfter("Fri, 27 Nov 2026 12:05:00 GMT", nowMs),
      Date.parse("2026-11-27T12:05:00.000Z"),
    );
    assert.equal(parseRetryAfter("invalid-date", nowMs), null);
  });
});
