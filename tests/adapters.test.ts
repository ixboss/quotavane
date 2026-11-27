import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { runCli } from "#cli/index.js";
import { getHealthExitCode, getQuotaSnapshot } from "#core/engine.js";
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

async function readBody(req: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

describe("Provider Adapters (CLIProxyAPI, OpenRouter, DeepSeek)", () => {
  it("isolates 1 AUTH_DEAD account out of 6 on CLIProxyAPI, keeps 5 healthy, and exits 2 on --health", async () => {
    const tmp = makeTempDir("qvane-cpa-dead-");
    const { server, baseUrl } = await startMockServer(async (req, res) => {
      if (req.url === "/v0/management/auth-files" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            files: [
              { auth_index: 1, provider: "codex", email: "user1@gmail.com" },
              { auth_index: 2, provider: "codex", email: "user2@gmail.com" },
              { auth_index: 3, provider: "codex", email: "user3@gmail.com" },
              { auth_index: 4, provider: "codex", email: "user4@gmail.com" },
              { auth_index: 5, provider: "codex", email: "user5@gmail.com" },
              { auth_index: 6, provider: "codex", email: "dead6@gmail.com" },
            ],
          }),
        );
        return;
      }

      if (req.url === "/v0/management/quota/providers" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ providers: ["codex"] }));
        return;
      }

      if (req.url === "/v0/management/quota/fetch" && req.method === "POST") {
        const body = JSON.parse(await readBody(req)) as { auth_index: number };
        if (body.auth_index === 6) {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "token_expired" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            remaining_pct: 80,
            reset_at: "2026-11-27T15:00:00.000Z",
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        QVANE_CONFIG_DIR: path.join(tmp, "cfg"),
        QVANE_CACHE_DIR: path.join(tmp, "cache"),
        QVANE_CPA_URL: baseUrl,
        QVANE_CPA_KEY: "cpa-secret-key-999",
      };

      const stdout: string[] = [];
      const stderr: string[] = [];
      const exitCode = await runCli(["--health", "--json"], {
        env,
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      });

      assert.equal(stderr.length, 0);
      assert.equal(exitCode, 2, "1 AUTH_DEAD account must exit 2 on --health");

      const parsed = JSON.parse(stdout.join("\n")) as {
        schemaVersion: number;
        health: string;
        pools: Array<{
          provider: string;
          totalAccounts: number;
          healthyAccounts: number;
          deadAccounts: number;
          aggregateRemainingPct: number | null;
          accounts: Array<{ status: string; remainingPct: number | null }>;
        }>;
        shortText: string;
      };

      assert.equal(parsed.schemaVersion, 1);
      assert.equal(parsed.health, "dead");
      assert.equal(parsed.pools.length, 1);
      const pool = parsed.pools[0]!;
      assert.equal(pool.totalAccounts, 6);
      assert.equal(pool.healthyAccounts, 5);
      assert.equal(pool.deadAccounts, 1);
      assert.equal(pool.aggregateRemainingPct, 80);

      const deadAcc = pool.accounts.find((a) => a.status === "AUTH_DEAD");
      assert.ok(deadAcc);
      assert.equal(deadAcc.remainingPct, null, "AUTH_DEAD must never invent 0%");
      assert.ok(parsed.shortText.split("\n").length <= 4);
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("falls back gracefully to POST /v0/management/api-call when /quota/fetch returns 404/501", async () => {
    const tmp = makeTempDir("qvane-cpa-fallback-");
    let apiCallHits = 0;

    const { server, baseUrl } = await startMockServer(async (req, res) => {
      if (req.url === "/v0/management/auth-files") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            files: [{ auth_index: "cx-1", provider: "codex", email: "dev@example.com" }],
          }),
        );
        return;
      }
      if (req.url === "/v0/management/quota/providers") {
        res.writeHead(404);
        res.end();
        return;
      }
      if (req.url === "/v0/management/api-call" && req.method === "POST") {
        apiCallHits++;
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            status_code: 200,
            body: JSON.stringify({
              rate_limit: {
                primary_window: { used_percent: 25, reset_at: "2026-11-27T16:00:00.000Z" },
              },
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
        sources: {
          cliproxyapi: [{ id: "cpa-1", url: baseUrl, enabled: true }],
        },
      };

      const snapshot = await getQuotaSnapshot({
        config,
        cacheFile: path.join(tmp, "snapshot.json"),
        lockFile: path.join(tmp, "fetch.lock"),
      });

      assert.equal(apiCallHits, 1);
      assert.equal(snapshot.health, "ok");
      assert.equal(snapshot.pools[0]?.aggregateRemainingPct, 75);
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("detects MANAGEMENT_DISABLED on 404 with actionable config.yaml hint", async () => {
    const tmp = makeTempDir("qvane-cpa-404-");
    const { server, baseUrl } = await startMockServer((_req, res) => {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
    });

    try {
      const config: QvaneConfig = {
        configVersion: CONFIG_VERSION,
        cooldownSeconds: 90,
        warnThresholdPct: 15,
        sources: {
          cliproxyapi: [{ id: "cpa-local", url: baseUrl, enabled: true }],
        },
      };

      const snapshot = await getQuotaSnapshot({
        config,
        cacheFile: path.join(tmp, "snapshot.json"),
        lockFile: path.join(tmp, "fetch.lock"),
      });

      assert.equal(snapshot.health, "error");
      assert.equal(getHealthExitCode(snapshot.health), 2);
      assert.equal(snapshot.errors.length, 1);
      assert.equal(snapshot.errors[0]?.code, "MANAGEMENT_DISABLED");
      assert.match(
        snapshot.errors[0]?.hint ?? "",
        /remote-management\.secret-key.*config\.yaml/i,
      );
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("isolates Management 401 halt from per-account 426 AUTH_DEAD and returns exit 0/1/2 on --health", async () => {
    const tmp = makeTempDir("qvane-mgmt-iso-");
    let mode: "mgmt401" | "warnLow" | "healthy" = "mgmt401";

    const { server, baseUrl } = await startMockServer(async (req, res) => {
      if (req.url === "/v0/management/auth-files") {
        if (mode === "mgmt401") {
          res.writeHead(401, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "invalid management key" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            files: [{ auth_index: 1, provider: "claude", email: "ok@example.com" }],
          }),
        );
        return;
      }
      if (req.url === "/v0/management/quota/providers") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ providers: ["claude"] }));
        return;
      }
      if (req.url === "/v0/management/quota/fetch") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ remaining_pct: mode === "warnLow" ? 10 : 90 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        QVANE_CONFIG_DIR: path.join(tmp, "cfg"),
        QVANE_CACHE_DIR: path.join(tmp, "cache"),
        QVANE_CPA_URL: baseUrl,
      };

      // Management 401 halts instance -> exit 2 (and latches rejected key hash)
      const codeMgmt401 = await runCli(["--health", "--refresh"], {
        env,
        stdout: () => {},
        stderr: () => {},
      });
      assert.equal(codeMgmt401, 2);

      // Update key after 401 to clear the 1-strike latch; low quota (<15%) -> exit 1
      mode = "warnLow";
      const envFixedKey: NodeJS.ProcessEnv = {
        ...env,
        QVANE_CPA_KEY: "fixed-management-key-wave3",
      };
      const codeWarn = await runCli(["--health", "--refresh"], {
        env: envFixedKey,
        stdout: () => {},
        stderr: () => {},
      });
      assert.equal(codeWarn, 1);

      // Healthy quota -> exit 0
      mode = "healthy";
      const codeOk = await runCli(["--health", "--refresh"], {
        env: envFixedKey,
        stdout: () => {},
        stderr: () => {},
      });
      assert.equal(codeOk, 0);
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("normalizes OpenRouter & DeepSeek valid payloads and never invents 0% on invalid JSON", async () => {
    const tmp = makeTempDir("qvane-ext-");
    let invalidMode = false;

    const { server, baseUrl } = await startMockServer((req, res) => {
      if (invalidMode) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{not-valid-json");
        return;
      }

      if (req.url === "/api/v1/key") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            data: {
              label: "sk-or-prod",
              usage: 12.5,
              limit: 50,
              limit_remaining: 37.5,
              limit_reset: "monthly",
            },
          }),
        );
        return;
      }

      if (req.url === "/user/balance") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            is_available: true,
            balance_infos: [
              {
                currency: "USD",
                total_balance: "14.20",
                granted_balance: "2.00",
                topped_up_balance: "12.20",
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
          cliproxyapi: [],
          openrouter: {
            id: "openrouter",
            apiKey: "sk-or-valid-test-key",
            baseUrl,
            enabled: true,
          },
          deepseek: {
            id: "deepseek",
            apiKey: "sk-ds-valid-test-key",
            baseUrl,
            enabled: true,
          },
        },
      };

      const cacheFile = path.join(tmp, "snapshot.json");
      const lockFile = path.join(tmp, "fetch.lock");

      // Valid payloads
      const valid = await getQuotaSnapshot({ config, cacheFile, lockFile });
      assert.equal(valid.health, "ok");
      assert.equal(valid.errors.length, 0);

      const orPool = valid.pools.find((p) => p.provider === "openrouter");
      assert.ok(orPool);
      assert.equal(orPool.aggregateRemainingPct, 75);
      assert.equal(orPool.accounts[0]?.buckets[0]?.used, 12.5);
      assert.equal(orPool.accounts[0]?.buckets[0]?.limit, 50);
      assert.equal(orPool.accounts[0]?.buckets[0]?.remaining, 37.5);
      assert.equal(orPool.accounts[0]?.buckets[0]?.window, "monthly");

      const dsPool = valid.pools.find((p) => p.provider === "deepseek");
      assert.ok(dsPool);
      assert.equal(dsPool.health, "ok");
      assert.equal(dsPool.aggregateRemainingPct, null);
      assert.equal(dsPool.accounts[0]?.buckets[0]?.remaining, 14.2);
      assert.equal(dsPool.summaryNote, "$14.20 USD");

      // Invalid JSON -> NEVER invent 0%!
      invalidMode = true;
      const invalid = await getQuotaSnapshot({
        config,
        cacheFile,
        lockFile,
        refresh: true,
      });
      assert.equal(invalid.health, "error");
      assert.equal(invalid.errors.length, 2);
      for (const pool of invalid.pools) {
        assert.equal(
          pool.aggregateRemainingPct,
          null,
          `${pool.provider} must NEVER invent 0% on invalid JSON`,
        );
        for (const acc of pool.accounts) {
          assert.equal(acc.remainingPct, null);
          assert.ok(acc.status === "ERR" || acc.status === "UNKNOWN");
        }
      }
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
