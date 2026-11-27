import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { acquireLock, readCache } from "#core/cache.js";
import { loadConfig } from "#core/config.js";
import { getQuotaSnapshot } from "#core/engine.js";
import { CONFIG_VERSION, type QuotaSource, type QvaneConfig } from "#core/types.js";
import {
  createQuotaVanePlugin,
  type OpenCodeKeymapLayerConfig,
  type OpenCodePluginContext,
  type OpenCodeToastInput,
} from "#plugin/opencode.js";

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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("Wave 4 Audit Regression Ratchet", () => {
  it("(a) malformed config.json containing a secret never leaks the secret in loadConfig or OpenCode plugin errors", async () => {
    const tmp = makeTempDir("qvane-w4-json-secret-");
    const secret = "sk-or-top-secret-config-token-77419";
    const envSecret = "cpa-mgmt-env-secret-88321";
    const configFile = path.join(tmp, "config.json");

    // Place the secret immediately adjacent to the syntax error so native JSON.parse would quote it
    fs.writeFileSync(
      configFile,
      `{"configVersion": 1, "sources": {"openrouter": {"apiKey": "${secret}"}} INVALID_TOKEN_${secret}`,
      { encoding: "utf8", mode: 0o600 },
    );

    try {
      // 1. Direct loadConfig throws fixed message and never quotes raw config content
      assert.throws(
        () => loadConfig({ configFile, env: {} }),
        (err: unknown) => {
          assert.ok(err instanceof Error);
          assert.equal(err.message, "Config file is not valid JSON");
          assert.equal(err.message.includes(secret), false);
          return true;
        },
      );

      // 2. OpenCode plugin error toast on malformed config.json never leaks the secret
      const toasts: OpenCodeToastInput[] = [];
      let registeredRun: ((input?: string) => Promise<unknown> | unknown) | undefined;

      const ctx: OpenCodePluginContext = {
        keymap: {
          layer(factory: () => OpenCodeKeymapLayerConfig) {
            registeredRun = factory().commands[0]?.run;
          },
        },
        ui: {
          toast: {
            show(input: OpenCodeToastInput) {
              toasts.push(input);
            },
          },
        },
      };

      const plugin = createQuotaVanePlugin({
        engineOptions: {
          configFile,
          cacheFile: path.join(tmp, "snapshot.json"),
          lockFile: path.join(tmp, "fetch.lock"),
          env: { QVANE_CPA_KEY: envSecret },
        },
      });
      await plugin.setup(ctx);
      assert.ok(registeredRun);
      await registeredRun();

      assert.equal(toasts.length, 1);
      assert.equal(toasts[0]?.variant, "error");
      assert.equal(toasts[0]?.message, "Config file is not valid JSON");
      assert.equal(toasts[0]?.message.includes(secret), false);

      // 3. OpenCode plugin redacts secrets in unexpected thrown error messages
      toasts.length = 0;
      const leakingSource: QuotaSource = {
        id: "cpa-1",
        kind: "cliproxyapi",
        isLocal: true,
        async fetchQuota() {
          throw new Error(
            `Upstream rejected X-Management-Key: ${envSecret} Authorization: Bearer ${secret}`,
          );
        },
      };

      let registeredRun2: ((input?: string) => Promise<unknown> | unknown) | undefined;
      const ctx2: OpenCodePluginContext = {
        keymap: {
          layer(factory: () => OpenCodeKeymapLayerConfig) {
            registeredRun2 = factory().commands[0]?.run;
          },
        },
        ui: {
          toast: {
            show(input: OpenCodeToastInput) {
              toasts.push(input);
            },
          },
        },
      };

      const plugin2 = createQuotaVanePlugin({
        engineOptions: {
          config: {
            configVersion: CONFIG_VERSION,
            cooldownSeconds: 90,
            warnThresholdPct: 15,
            sources: {
              cliproxyapi: [
                {
                  id: "cpa-1",
                  url: "http://127.0.0.1:8317",
                  managementKey: envSecret,
                  enabled: true,
                },
              ],
            },
          },
          sources: [leakingSource],
          cacheFile: path.join(tmp, "snapshot-2.json"),
          lockFile: path.join(tmp, "fetch-2.lock"),
          env: { QVANE_CPA_KEY: envSecret, QVANE_OPENROUTER_KEY: secret },
          now: () => {
            throw new Error(
              `clock crash with ${envSecret} and Authorization: Bearer ${secret}`,
            );
          },
        },
      });
      await plugin2.setup(ctx2);
      assert.ok(registeredRun2);
      await registeredRun2();

      assert.equal(toasts.length, 1);
      assert.equal(toasts[0]?.variant, "error");
      assert.equal(toasts[0]?.message.includes(envSecret), false);
      assert.equal(toasts[0]?.message.includes(secret), false);
      assert.equal(toasts[0]?.message.includes("[REDACTED]"), true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("(b) HTTP 429 without Retry-After enforces >=60s fallback backoff across CPA, OpenRouter & DeepSeek even on --refresh", async () => {
    const tmp = makeTempDir("qvane-w4-429-fallback-");
    let cpaCalls = 0;
    let openrouterCalls = 0;
    let deepseekCalls = 0;

    const { server, baseUrl } = await startMockServer((req, res) => {
      if (req.url === "/v0/management/auth-files") {
        cpaCalls++;
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "rate limited without retry-after" }));
        return;
      }
      if (req.url === "/api/v1/key") {
        openrouterCalls++;
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "too many requests" }));
        return;
      }
      if (req.url === "/user/balance") {
        deepseekCalls++;
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "too many requests" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      let fakeNow = Date.parse("2026-11-27T12:00:00.000Z");
      const cooldownSeconds = 90;
      const cacheFile = path.join(tmp, "snapshot.json");
      const lockFile = path.join(tmp, "fetch.lock");

      const config: QvaneConfig = {
        configVersion: CONFIG_VERSION,
        cooldownSeconds,
        warnThresholdPct: 15,
        sources: {
          cliproxyapi: [
            {
              id: "cpa-1",
              url: baseUrl,
              managementKey: "test-mgmt-key",
              enabled: true,
            },
          ],
          openrouter: {
            id: "openrouter",
            apiKey: "sk-or-test-429",
            baseUrl,
            enabled: true,
          },
          deepseek: {
            id: "deepseek",
            apiKey: "sk-ds-test-429",
            baseUrl,
            enabled: true,
          },
        },
      };

      const first = await getQuotaSnapshot({
        config,
        cacheFile,
        lockFile,
        now: () => fakeNow,
      });

      assert.equal(cpaCalls, 1);
      assert.equal(openrouterCalls, 1);
      assert.equal(deepseekCalls, 1);
      assert.equal(first.health, "warn");
      assert.equal(first.errors.length, 3);

      const expectedMinDeadline = fakeNow + Math.max(60_000, cooldownSeconds * 1000);
      for (const err of first.errors) {
        assert.equal(err.code, "RATE_LIMITED");
        assert.ok(err.retryAfterAt, `Expected fallback retryAfterAt for ${err.sourceId}`);
        assert.ok(
          Date.parse(err.retryAfterAt) >= expectedMinDeadline,
          `Expected >=${cooldownSeconds}s backoff for ${err.sourceId}`,
        );
      }

      const cached = readCache(cacheFile);
      assert.ok((cached.retryAfterBySource["cpa-1"] ?? 0) >= expectedMinDeadline);
      assert.ok((cached.retryAfterBySource["openrouter"] ?? 0) >= expectedMinDeadline);
      assert.ok((cached.retryAfterBySource["deepseek"] ?? 0) >= expectedMinDeadline);

      // Even 45s later with --refresh, NONE of the 3 sources may bypass the fallback backoff
      fakeNow += 45_000;
      const blocked = await getQuotaSnapshot({
        config,
        cacheFile,
        lockFile,
        refresh: true,
        now: () => fakeNow,
      });

      assert.equal(cpaCalls, 1, "--refresh must not bypass CPA 429 fallback backoff");
      assert.equal(openrouterCalls, 1, "--refresh must not bypass OpenRouter 429 fallback backoff");
      assert.equal(deepseekCalls, 1, "--refresh must not bypass DeepSeek 429 fallback backoff");
      assert.equal(blocked.errors.length, 3);
      for (const err of blocked.errors) {
        assert.equal(err.code, "RATE_LIMITED");
        assert.match(err.message, /--refresh cannot bypass/i);
      }

      // After fallback backoff elapses (91s total), requests are allowed again
      fakeNow += 46_000;
      await getQuotaSnapshot({
        config,
        cacheFile,
        lockFile,
        refresh: true,
        now: () => fakeNow,
      });

      assert.equal(cpaCalls, 2);
      assert.equal(openrouterCalls, 2);
      assert.equal(deepseekCalls, 2);

      // Also verify CPA per-account /quota/fetch 429 without Retry-After enforces >=60s backoff
      let perAccCalls = 0;
      const perAccServer = await startMockServer((req, res) => {
        if (req.url === "/v0/management/auth-files") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ files: [{ auth_index: 1, provider: "codex", email: "dev@example.com" }] }));
          return;
        }
        if (req.url === "/v0/management/quota/providers") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ providers: ["codex"] }));
          return;
        }
        if (req.url === "/v0/management/quota/fetch") {
          perAccCalls++;
          res.writeHead(429, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "account rate limited" }));
          return;
        }
        res.writeHead(404);
        res.end();
      });

      try {
        let accNow = Date.parse("2026-11-27T14:00:00.000Z");
        const accCache = path.join(tmp, "acc-snapshot.json");
        const accLock = path.join(tmp, "acc-fetch.lock");
        const accConfig: QvaneConfig = {
          configVersion: CONFIG_VERSION,
          cooldownSeconds: 60,
          warnThresholdPct: 15,
          sources: {
            cliproxyapi: [
              { id: "cpa-acc", url: perAccServer.baseUrl, managementKey: "k", enabled: true },
            ],
          },
        };

        const r1 = await getQuotaSnapshot({
          config: accConfig,
          cacheFile: accCache,
          lockFile: accLock,
          now: () => accNow,
        });
        assert.equal(perAccCalls, 1);
        assert.equal(r1.pools[0]?.accounts[0]?.status, "RATE_LIMITED");
        const accCacheData = readCache(accCache);
        assert.ok((accCacheData.retryAfterBySource["cpa-acc"] ?? 0) >= accNow + 60_000);

        accNow += 30_000;
        await getQuotaSnapshot({
          config: accConfig,
          cacheFile: accCache,
          lockFile: accLock,
          refresh: true,
          now: () => accNow,
        });
        assert.equal(perAccCalls, 1, "--refresh must not bypass per-account 429 fallback backoff");
      } finally {
        await closeServer(perAccServer.server);
      }
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("(c) atomic lock reclaim handles concurrent stale dead-PID lock contention with strict mutual exclusion", async () => {
    const tmp = makeTempDir("qvane-w4-lock-race-");
    const lockPath = path.join(tmp, "fetch.lock");

    try {
      // Seed a stale lock owned by a dead PID
      const deadPid = 999_999_99;
      fs.writeFileSync(
        lockPath,
        JSON.stringify({
          pid: deadPid,
          createdAt: Date.now() - 1_000,
          token: "dead-stale-owner",
        }),
        { encoding: "utf8", mode: 0o600 },
      );

      let activeHolders = 0;
      let maxConcurrentHolders = 0;
      let acquiredCount = 0;

      const contenders = Array.from({ length: 8 }, async () => {
        const handle = await acquireLock(lockPath, {
          waitTimeoutMs: 5_000,
          retryDelayMs: 5,
        });
        assert.ok(handle, "Expected contender to acquire lock cleanly");
        try {
          activeHolders++;
          acquiredCount++;
          maxConcurrentHolders = Math.max(maxConcurrentHolders, activeHolders);
          await sleep(15);
        } finally {
          activeHolders--;
          handle.release();
        }
      });

      await Promise.all(contenders);

      assert.equal(acquiredCount, 8);
      assert.equal(
        maxConcurrentHolders,
        1,
        "Atomic reclaim must NEVER unlink a live contender's newly acquired lock",
      );

      // No leftover lock or .reclaim.* files
      const remaining = fs.readdirSync(tmp);
      assert.deepEqual(remaining, []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("(d) throwing OpenCode toast/dialog surfaces are caught fail-safely without rejecting", async () => {
    const tmp = makeTempDir("qvane-w4-tui-safe-");
    const configFile = path.join(tmp, "bad-config.json");
    fs.writeFileSync(configFile, "{ malformed json", { encoding: "utf8", mode: 0o600 });

    try {
      // Case 1: synchronous throws from both toast.show and dialog.alert
      let runSyncThrow: ((input?: string) => Promise<unknown> | unknown) | undefined;
      const syncCtx: OpenCodePluginContext = {
        keymap: {
          layer(factory: () => OpenCodeKeymapLayerConfig) {
            runSyncThrow = factory().commands[0]?.run;
          },
        },
        ui: {
          toast: {
            show() {
              throw new Error("toast.show crashed synchronously");
            },
          },
          dialog: {
            alert() {
              throw new Error("dialog.alert crashed synchronously");
            },
          },
        },
      };

      const plugin1 = createQuotaVanePlugin({
        engineOptions: {
          configFile,
          cacheFile: path.join(tmp, "snapshot.json"),
          lockFile: path.join(tmp, "fetch.lock"),
        },
      });
      await plugin1.setup(syncCtx);
      assert.ok(runSyncThrow);

      // Line 318 path (parse error) & Line 367 path (catch error)
      await assert.doesNotReject(async () => {
        await runSyncThrow!("unknown-arg");
      });
      await assert.doesNotReject(async () => {
        await runSyncThrow!();
      });
      await assert.doesNotReject(async () => {
        await runSyncThrow!("all");
      });

      // Case 2: async rejected promises from toast.show and dialog.alert on normal success path
      let runAsyncReject: ((input?: string) => Promise<unknown> | unknown) | undefined;
      const asyncCtx: OpenCodePluginContext = {
        keymap: {
          layer(factory: () => OpenCodeKeymapLayerConfig) {
            runAsyncReject = factory().commands[0]?.run;
          },
        },
        ui: {
          toast: {
            show() {
              return Promise.reject(new Error("toast.show rejected asynchronously"));
            },
          },
          dialog: {
            alert() {
              return Promise.reject(new Error("dialog.alert rejected asynchronously"));
            },
          },
        },
      };

      const okSource: QuotaSource = {
        id: "openrouter",
        kind: "openrouter",
        isLocal: false,
        async fetchQuota() {
          return {
            sourceId: "openrouter",
            sourceKind: "openrouter",
            accounts: [],
            errors: [],
          };
        },
      };

      const plugin2 = createQuotaVanePlugin({
        engineOptions: {
          config: {
            configVersion: CONFIG_VERSION,
            cooldownSeconds: 90,
            warnThresholdPct: 15,
            sources: { cliproxyapi: [] },
          },
          sources: [okSource],
          cacheFile: path.join(tmp, "snapshot-ok.json"),
          lockFile: path.join(tmp, "fetch-ok.lock"),
        },
      });
      await plugin2.setup(asyncCtx);
      assert.ok(runAsyncReject);

      await assert.doesNotReject(async () => {
        await runAsyncReject!();
      });
      await assert.doesNotReject(async () => {
        await runAsyncReject!("all");
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
