import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { getQuotaSnapshot } from "#core/engine.js";
import { CONFIG_VERSION, type QvaneConfig } from "#core/types.js";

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

interface ApiCallRequestBody {
  auth_index: string | number;
  method: string;
  url: string;
  header?: Record<string, string>;
  data?: string;
}

describe("Wave 5: CLIProxyAPI v8.1.2 Antigravity api-call & recent_requests", () => {
  it("routes built-in Antigravity directly to POST /v0/management/api-call when quota/providers is empty, sends exact schema, unwraps stringified body, and parses Gemini + Claude groups (incl. proto3 zero-omission)", async () => {
    const tmp = makeTempDir("qvane-w5-ag-empty-providers-");
    const nowMs = Date.parse("2026-11-27T12:00:00.000Z");
    const reset5h = new Date(nowMs + 3 * 3600 * 1000).toISOString();
    const reset7d = new Date(nowMs + 5 * 86400 * 1000).toISOString();

    const requestedUrls: string[] = [];
    const apiCallPayloads: ApiCallRequestBody[] = [];

    const { server, baseUrl } = await startMockServer(async (req, res) => {
      requestedUrls.push(req.url ?? "");

      if (req.url === "/v0/management/auth-files" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            files: [
              {
                auth_index: "ag-1",
                provider: "antigravity",
                email: "one@gmail.com",
                project_id: "proj-alpha-01",
                recent_requests: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0],
              },
              {
                auth_index: "ag-2",
                provider: "antigravity",
                email: "two@gmail.com",
                recent_requests: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 7],
              },
            ],
          }),
        );
        return;
      }

      if (req.url === "/v0/management/quota/providers" && req.method === "GET") {
        // Normal CLIProxyAPI v8.1.2 response for built-in providers
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ providers: [] }));
        return;
      }

      if (req.url === "/v0/management/api-call" && req.method === "POST") {
        const body = JSON.parse(await readBody(req)) as ApiCallRequestBody;
        apiCallPayloads.push(body);

        const summary =
          body.auth_index === "ag-1"
            ? {
                groups: [
                  {
                    displayName: "Gemini",
                    buckets: [
                      { window: "5h", remainingFraction: 0.85, resetTime: reset5h },
                      { window: "7d", remainingFraction: 0.92, resetTime: reset7d },
                    ],
                  },
                  {
                    displayName: "Claude / GPT",
                    buckets: [
                      // Proto3 zero-omission: remainingFraction omitted + valid future resetTime => 0%
                      { window: "5h", resetTime: reset5h },
                      { window: "7d", remainingFraction: 0.6, resetTime: reset7d },
                    ],
                  },
                ],
              }
            : {
                groups: [
                  {
                    displayName: "Gemini Pro",
                    buckets: [
                      { window: "5h", remainingFraction: 0.75, resetTime: reset5h },
                      { window: "7d", remainingFraction: 0.88, resetTime: reset7d },
                    ],
                  },
                  {
                    displayName: "Claude",
                    buckets: [
                      { window: "5h", remainingFraction: 0.5, resetTime: reset5h },
                      { window: "7d", remainingFraction: 0.7, resetTime: reset7d },
                    ],
                  },
                ],
              };

        res.writeHead(200, { "Content-Type": "application/json" });
        // Test both status_code and statusCode envelope variants
        const envelope =
          body.auth_index === "ag-1"
            ? { status_code: 200, body: JSON.stringify(summary) }
            : { statusCode: 200, body: JSON.stringify(summary) };
        res.end(JSON.stringify(envelope));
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
          cliproxyapi: [{ id: "cpa-live", url: baseUrl, enabled: true }],
        },
      };

      const snapshot = await getQuotaSnapshot({
        config,
        cacheFile: path.join(tmp, "snapshot.json"),
        lockFile: path.join(tmp, "fetch.lock"),
        now: () => nowMs,
      });

      // Must route directly to /api-call without calling /quota/fetch or /usage-queue
      assert.equal(
        requestedUrls.some((u) => u.includes("/quota/fetch")),
        false,
        "Built-in Antigravity must bypass /quota/fetch when quota/providers is empty",
      );
      assert.equal(
        requestedUrls.some((u) => u.includes("usage-queue")),
        false,
        "Must NEVER call /v0/management/usage-queue",
      );

      // Both daily responses already returned Gemini + Claude, so cloudcode-pa fallback must not be called
      assert.equal(apiCallPayloads.length, 2);
      for (const payload of apiCallPayloads) {
        assert.equal(payload.method, "POST");
        assert.equal(
          payload.url,
          "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
        );
        assert.deepEqual(payload.header, {
          Authorization: "Bearer $TOKEN$",
          "Content-Type": "application/json",
          "User-Agent": "antigravity/hub/2.23.0 darwin/arm64",
        });
      }

      const p1 = apiCallPayloads.find((p) => p.auth_index === "ag-1");
      const p2 = apiCallPayloads.find((p) => p.auth_index === "ag-2");
      assert.equal(p1?.data, JSON.stringify({ project: "proj-alpha-01" }));
      assert.equal(p2?.data, "{}");

      // Snapshot has zero top-level errors and both Gemini + Claude pools
      assert.equal(snapshot.errors.length, 0);
      assert.equal(snapshot.pools.length, 2);

      const geminiPool = snapshot.pools.find((p) => p.modelGroup === "gemini");
      const claudePool = snapshot.pools.find((p) => p.modelGroup === "claude");
      assert.ok(geminiPool, "Expected Gemini pool");
      assert.ok(claudePool, "Expected Claude pool");

      assert.equal(geminiPool.totalAccounts, 2);
      assert.equal(geminiPool.healthyAccounts, 2);
      assert.equal(geminiPool.errorAccounts, 0);
      assert.equal(geminiPool.effectiveRemainingPct, 80); // avg(85, 75)

      assert.equal(claudePool.totalAccounts, 2);
      assert.equal(claudePool.errorAccounts, 0);
      // ag-1 had proto3 zero-omitted 5h bucket (0% EXHAUSTED) + 7d 60%; ag-2 had 50%
      const ag1Claude = claudePool.accounts.find((a) => a.id.endsWith(":ag-1"));
      assert.equal(ag1Claude?.status, "EXHAUSTED");
      assert.equal(ag1Claude?.effectiveRemainingPct, 0);
      assert.equal(ag1Claude?.bottleneckWindow, "5h");
      assert.equal(ag1Claude?.groups?.[0]?.buckets.length, 2);

      // Non-destructive recent_requests detection picks ag-2 (activity in newest 10m bucket)
      const ag2Gemini = geminiPool.accounts.find((a) => a.id.endsWith(":ag-2"));
      const ag1Gemini = geminiPool.accounts.find((a) => a.id.endsWith(":ag-1"));
      assert.equal(ag2Gemini?.isActiveDraining, true);
      assert.equal(ag1Gemini?.isActiveDraining, undefined);
      assert.equal(snapshot.activeUsage?.accountId, "cpa-live:antigravity:ag-2");
      assert.equal(snapshot.activeUsage?.source, "auth-files");
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("queries daily-cloudcode-pa.googleapis.com FIRST, falls back to cloudcode-pa.googleapis.com when needed, and merges groups by displayName with daily precedence", async () => {
    const tmp = makeTempDir("qvane-w5-ag-daily-prod-merge-");
    const nowMs = Date.parse("2026-11-27T12:00:00.000Z");
    const reset5h = new Date(nowMs + 4 * 3600 * 1000).toISOString();

    const urlsByAccount = new Map<string, string[]>();

    const { server, baseUrl } = await startMockServer(async (req, res) => {
      if (req.url === "/v0/management/auth-files" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            files: [
              // Account A: daily returns ONLY Claude / GPT (real 58%), cloudcode-pa returns 1.0 placeholder + Gemini
              { auth_index: "acct-merge", provider: "antigravity", email: "merge@gmail.com" },
              // Account B: daily returns 404, cloudcode-pa fallback returns both Gemini + Claude
              { auth_index: "acct-fallback", provider: "antigravity", email: "fall@gmail.com" },
            ],
          }),
        );
        return;
      }

      if (req.url === "/v0/management/quota/providers" && req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ providers: [] }));
        return;
      }

      if (req.url === "/v0/management/api-call" && req.method === "POST") {
        const body = JSON.parse(await readBody(req)) as ApiCallRequestBody;
        const key = String(body.auth_index);
        const list = urlsByAccount.get(key) ?? [];
        list.push(body.url);
        urlsByAccount.set(key, list);

        const isProd = body.url.startsWith("https://cloudcode-pa.googleapis.com/");
        const isDaily = body.url.startsWith("https://daily-cloudcode-pa.googleapis.com/");

        res.writeHead(200, { "Content-Type": "application/json" });

        if (key === "acct-merge" && isDaily) {
          res.end(
            JSON.stringify({
              status_code: 200,
              body: JSON.stringify({
                groups: [
                  {
                    displayName: "Claude / GPT",
                    buckets: [{ window: "5h", remainingFraction: 0.58, resetTime: reset5h }],
                  },
                ],
              }),
            }),
          );
          return;
        }

        if (key === "acct-merge" && isProd) {
          res.end(
            JSON.stringify({
              status_code: 200,
              body: JSON.stringify({
                groups: [
                  {
                    displayName: "Gemini",
                    buckets: [{ window: "5h", remainingFraction: 0.9, resetTime: reset5h }],
                  },
                  {
                    // Duplicate displayName — daily real 58% must win over cloudcode-pa 1.0 placeholder
                    displayName: "Claude / GPT",
                    buckets: [{ window: "5h", remainingFraction: 1.0, resetTime: reset5h }],
                  },
                ],
              }),
            }),
          );
          return;
        }

        if (key === "acct-fallback" && isDaily) {
          res.end(
            JSON.stringify({
              status_code: 404,
              body: JSON.stringify({ error: "not found on daily" }),
            }),
          );
          return;
        }

        if (key === "acct-fallback" && isProd) {
          res.end(
            JSON.stringify({
              status_code: 200,
              body: JSON.stringify({
                groups: [
                  {
                    displayName: "Gemini",
                    buckets: [{ window: "5h", remainingFraction: 0.8, resetTime: reset5h }],
                  },
                  {
                    displayName: "Claude / GPT",
                    buckets: [{ window: "5h", remainingFraction: 0.55, resetTime: reset5h }],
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
      const config: QvaneConfig = {
        configVersion: CONFIG_VERSION,
        cooldownSeconds: 90,
        warnThresholdPct: 15,
        sources: {
          cliproxyapi: [{ id: "cpa-merge", url: baseUrl, enabled: true }],
        },
      };

      const snapshot = await getQuotaSnapshot({
        config,
        cacheFile: path.join(tmp, "snapshot.json"),
        lockFile: path.join(tmp, "fetch.lock"),
        now: () => nowMs,
      });

      // daily-cloudcode-pa MUST be queried FIRST, cloudcode-pa SECOND for both accounts
      const expectedOrder = [
        "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
        "https://cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
      ];
      assert.deepEqual(urlsByAccount.get("acct-merge"), expectedOrder);
      assert.deepEqual(urlsByAccount.get("acct-fallback"), expectedOrder);

      // Both Gemini and Claude pools exist with 2/2 healthy accounts
      assert.equal(snapshot.errors.length, 0);
      const geminiPool = snapshot.pools.find((p) => p.modelGroup === "gemini");
      const claudePool = snapshot.pools.find((p) => p.modelGroup === "claude");
      assert.ok(geminiPool);
      assert.ok(claudePool);
      assert.equal(geminiPool.healthyAccounts, 2);
      assert.equal(claudePool.healthyAccounts, 2);

      // Daily real 58% won over cloudcode-pa 1.0 placeholder for acct-merge Claude / GPT, and Gemini merged in
      const mergeGemini = geminiPool.accounts.find((a) => a.id.endsWith(":acct-merge"));
      const mergeClaude = claudePool.accounts.find((a) => a.id.endsWith(":acct-merge"));
      assert.equal(mergeGemini?.effectiveRemainingPct, 90);
      assert.equal(mergeClaude?.effectiveRemainingPct, 58);

      // Fallback account recovered from daily 404 via cloudcode-pa 200
      const fallGemini = geminiPool.accounts.find((a) => a.id.endsWith(":acct-fallback"));
      const fallClaude = claudePool.accounts.find((a) => a.id.endsWith(":acct-fallback"));
      assert.equal(fallGemini?.effectiveRemainingPct, 80);
      assert.equal(fallClaude?.effectiveRemainingPct, 55);
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("breaks ties in 20-bucket recent_requests by most recent non-zero bucket then highest request count without touching usage-queue", async () => {
    const tmp = makeTempDir("qvane-w5-recent-requests-");
    const nowMs = Date.parse("2026-11-27T12:00:00.000Z");
    const reset5h = new Date(nowMs + 4 * 3600 * 1000).toISOString();

    const makeBuckets = (overrides: Record<number, number>): number[] => {
      const arr = Array.from({ length: 20 }, () => 0);
      for (const [idx, count] of Object.entries(overrides)) {
        arr[Number(idx)] = count;
      }
      return arr;
    };

    const { server, baseUrl } = await startMockServer(async (req, res) => {
      if (req.url === "/v0/management/auth-files") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            files: [
              // All zeros -> inactive
              { auth_index: 1, provider: "antigravity", email: "idle@gmail.com", recent_requests: makeBuckets({}) },
              // Activity 10m ago (bucket 18) with high count
              { auth_index: 2, provider: "antigravity", email: "older@gmail.com", recent_requests: makeBuckets({ 18: 50 }) },
              // Activity in current 10m bucket (bucket 19), count 3
              { auth_index: 3, provider: "antigravity", email: "curr-low@gmail.com", recent_requests: makeBuckets({ 19: 3 }) },
              // Activity in current 10m bucket (bucket 19), count 11 -> WINNER
              { auth_index: 4, provider: "antigravity", email: "curr-high@gmail.com", recent_requests: makeBuckets({ 19: 11 }) },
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
        await readBody(req);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            status_code: 200,
            body: JSON.stringify({
              groups: [
                {
                  displayName: "Gemini",
                  buckets: [{ window: "5h", remainingFraction: 0.8, resetTime: reset5h }],
                },
                {
                  displayName: "Claude / GPT",
                  buckets: [{ window: "5h", remainingFraction: 0.7, resetTime: reset5h }],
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
        sources: {
          cliproxyapi: [{ id: "cpa-rr", url: baseUrl, enabled: true }],
        },
      };

      const snapshot = await getQuotaSnapshot({
        config,
        cacheFile: path.join(tmp, "snapshot.json"),
        lockFile: path.join(tmp, "fetch.lock"),
        now: () => nowMs,
      });

      assert.equal(snapshot.activeUsage?.accountId, "cpa-rr:antigravity:4");
      assert.equal(snapshot.activeUsage?.source, "auth-files");

      const geminiPool = snapshot.pools.find((p) => p.modelGroup === "gemini");
      assert.ok(geminiPool);
      const draining = geminiPool.accounts.filter((a) => a.isActiveDraining === true);
      // Wave 6 multi-account round-robin: BOTH accounts active in latest 10m bucket (3 and 4) are marked draining
      assert.equal(draining.length, 2);
      assert.deepEqual(
        draining.map((a) => a.id).sort(),
        ["cpa-rr:antigravity:3", "cpa-rr:antigravity:4"],
      );
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
