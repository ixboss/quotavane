import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import * as zlib from "node:zlib";
import { runCli } from "#cli/index.js";
import { CONFIG_VERSION, type QvaneConfig } from "#core/types.js";
import QuotaVanePlugin, {
  createQuotaVanePlugin,
  type OpenCodeAlertInput,
  type OpenCodeKeymapLayerConfig,
  type OpenCodePluginContext,
  type OpenCodeToastInput,
} from "#plugin/opencode.js";
import { startServeServer } from "#serve/server.js";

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
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
  });
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

function createMockCpaHandler(opts?: {
  onHit?: () => void;
  rateLimit?: boolean;
  retryAfterSeconds?: number;
  echoSecretOnError?: string;
}): http.RequestListener {
  return (req, res) => {
    void (async () => {
      opts?.onHit?.();

      if (opts?.echoSecretOnError) {
        res.writeHead(500, { "Content-Type": "text/plain" });
        res.end(`internal failure for key=${opts.echoSecretOnError}`);
        return;
      }

      if (opts?.rateLimit) {
        res.writeHead(429, {
          "Content-Type": "application/json",
          "Retry-After": String(opts.retryAfterSeconds ?? 300),
        });
        res.end(JSON.stringify({ error: "rate limited" }));
        return;
      }

      const url = req.url ?? "/";
      if (url.includes("/v0/management/auth-files")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            files: [
              {
                auth_index: 1,
                provider: "codex",
                email: "alice@example.com",
              },
              {
                auth_index: 2,
                provider: "codex",
                email: "bob@example.com",
              },
            ],
          }),
        );
        return;
      }

      if (url.includes("/v0/management/quota/providers")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ providers: ["codex"] }));
        return;
      }

      if (url.includes("/v0/management/quota/fetch")) {
        const raw = await readBody(req);
        const parsed = raw ? (JSON.parse(raw) as { auth_index?: number }) : {};
        if (parsed.auth_index === 2) {
          res.writeHead(426, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "token revoked" }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            remaining_pct: 82,
            reset_at: "2026-11-27T15:00:00.000Z",
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    })();
  };
}

describe("qvane serve (Read-Only Mobile Mini-PWA & Shortcut Server)", () => {
  it("refuses 0.0.0.0 without --allow-lan, fails fast without token, and allows 0.0.0.0 with --allow-lan", async () => {
    const tmp = makeTempDir("qvane-serve-guard-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      QVANE_CONFIG_DIR: tmp,
      QVANE_CACHE_DIR: tmp,
      QVANE_SERVE_TOKEN: "ro-test-token-123456",
    };

    // 1. Direct API refusal on 0.0.0.0 without allowLan
    await assert.rejects(
      () =>
        startServeServer({
          host: "0.0.0.0",
          port: 0,
          allowLan: false,
          env,
        }),
      /refusing to bind to non-loopback host "0\.0\.0\.0" without --allow-lan/i,
    );

    // 2. CLI refusal on 0.0.0.0 without --allow-lan
    const stderrLines: string[] = [];
    const exitCode = await runCli(["serve", "--host", "0.0.0.0", "--port", "0"], {
      env,
      stdout: () => {},
      stderr: (line) => stderrLines.push(line),
    });
    assert.equal(exitCode, 2);
    assert.match(stderrLines.join("\n"), /--allow-lan/);

    // 3. Fails fast with actionable message if token is missing
    const envNoToken: NodeJS.ProcessEnv = {
      ...process.env,
      QVANE_CONFIG_DIR: tmp,
      QVANE_CACHE_DIR: tmp,
    };
    delete envNoToken.QVANE_SERVE_TOKEN;

    await assert.rejects(
      () =>
        startServeServer({
          host: "127.0.0.1",
          port: 0,
          env: envNoToken,
        }),
      /QVANE_SERVE_TOKEN|serveReadOnlyToken/,
    );

    // 4. Allows 0.0.0.0 when --allow-lan is explicitly passed
    const handle = await startServeServer({
      host: "0.0.0.0",
      port: 0,
      allowLan: true,
      env,
    });
    try {
      assert.ok(handle.port > 0);
    } finally {
      await handle.close();
    }
  });

  it("enforces Bearer auth (401), throttles failed auth attempts (429), and sets Cache-Control: no-store", async () => {
    const tmp = makeTempDir("qvane-serve-auth-");
    const mock = await startMockServer(createMockCpaHandler());
    const managementKey = "cpa-mgmt-super-secret-do-not-leak-999";
    const readOnlyToken = "ro-serve-token-safe-888";

    const config: QvaneConfig = {
      configVersion: CONFIG_VERSION,
      cooldownSeconds: 90,
      warnThresholdPct: 15,
      serveReadOnlyToken: readOnlyToken,
      sources: {
        cliproxyapi: [
          { id: "cpa-1", url: mock.baseUrl, managementKey, enabled: true },
        ],
      },
    };

    const handle = await startServeServer({
      host: "127.0.0.1",
      port: 0,
      config,
      cacheFile: path.join(tmp, "snapshot.json"),
      lockFile: path.join(tmp, "fetch.lock"),
      maxAuthFailures: 10,
      authWindowMs: 60_000,
    });

    try {
      // Missing token -> 401
      const noAuth = await fetch(`${handle.url}/api/summary.json`);
      assert.equal(noAuth.status, 401);
      assert.equal(noAuth.headers.get("cache-control"), "no-store");

      // Management key must NOT work as read-only Bearer token -> 401
      const mgmtAuth = await fetch(`${handle.url}/api/summary.json`, {
        headers: { Authorization: `Bearer ${managementKey}` },
      });
      assert.equal(mgmtAuth.status, 401);

      // Valid Bearer token -> 200 with Cache-Control: no-store and schemaVersion: 1 + shortText
      const okRes = await fetch(`${handle.url}/api/summary.json`, {
        headers: { Authorization: `Bearer ${readOnlyToken}` },
      });
      assert.equal(okRes.status, 200);
      assert.equal(okRes.headers.get("cache-control"), "no-store");
      const snap = (await okRes.json()) as {
        schemaVersion: number;
        shortText: string;
        pools: Array<{ accounts: Array<Record<string, unknown>> }>;
      };
      assert.equal(snap.schemaVersion, 1);
      assert.equal(typeof snap.shortText, "string");
      assert.ok(snap.shortText.includes("QuotaVane:"));

      // Trigger remaining auth failures to hit 10 failures/min -> 429
      // (2 failures already recorded above: noAuth + mgmtAuth; send 8 more wrong tokens -> 401, then 11th -> 429)
      for (let i = 0; i < 8; i++) {
        const bad = await fetch(`${handle.url}/api/summary.json`, {
          headers: { Authorization: `Bearer wrong-token-${i}` },
        });
        assert.equal(bad.status, 401);
      }

      const throttled = await fetch(`${handle.url}/api/summary.json`, {
        headers: { Authorization: "Bearer wrong-token-final" },
      });
      assert.equal(throttled.status, 429);
      assert.equal(throttled.headers.get("cache-control"), "no-store");
      assert.ok(Number(throttled.headers.get("retry-after")) >= 1);

      // Unknown route -> 404, wrong method -> 405
      const notFound = await fetch(`${handle.url}/api/unknown`);
      assert.equal(notFound.status, 404);
      const wrongMethod = await fetch(`${handle.url}/api/refresh`, {
        method: "GET",
      });
      assert.equal(wrongMethod.status, 405);
    } finally {
      await handle.close();
      await closeServer(mock.server);
    }
  });

  it("serves <15KB OLED Mini-PWA HTML and valid manifest.webmanifest with zero Service Worker references", async () => {
    const tmp = makeTempDir("qvane-serve-pwa-");
    const config: QvaneConfig = {
      configVersion: CONFIG_VERSION,
      cooldownSeconds: 90,
      warnThresholdPct: 15,
      serveReadOnlyToken: "ro-pwa-token-xyz",
      sources: { cliproxyapi: [] },
    };

    const handle = await startServeServer({
      host: "127.0.0.1",
      port: 0,
      config,
      cacheFile: path.join(tmp, "snapshot.json"),
      lockFile: path.join(tmp, "fetch.lock"),
    });

    try {
      const htmlRes = await fetch(`${handle.url}/`);
      assert.equal(htmlRes.status, 200);
      assert.equal(htmlRes.headers.get("cache-control"), "no-store");
      const html = await htmlRes.text();
      const rawBytes = Buffer.byteLength(html, "utf8");
      const gzipBytes = zlib.gzipSync(html).byteLength;

      assert.ok(
        rawBytes < 15 * 1024,
        `Expected HTML payload < 15 KB raw, got ${rawBytes} bytes`,
      );
      assert.ok(
        gzipBytes < 15 * 1024,
        `Expected HTML payload < 15 KB gzipped, got ${gzipBytes} bytes`,
      );
      assert.ok(html.includes("#0A0A0C"), "Expected OLED dark #0A0A0C palette");
      assert.ok(html.includes("localStorage"), "Expected localStorage token persistence");
      assert.ok(html.includes("qvane_ro_token"), "Expected qvane_ro_token storage key");
      assert.ok(!html.includes("sessionStorage"), "Expected localStorage instead of sessionStorage");
      assert.ok(html.includes("Lock / Sign Out"), "Expected Lock / Sign Out link");
      assert.ok(html.includes("history.replaceState"), "Expected URL hash stripping");
      assert.ok(!/serviceWorker|navigator\.serviceWorker|sw\.js/i.test(html));
      assert.ok(!/https?:\/\/(cdn|fonts|unpkg|jsdelivr)/i.test(html));

      const manifestRes = await fetch(`${handle.url}/manifest.webmanifest`);
      assert.equal(manifestRes.status, 200);
      const manifestRaw = await manifestRes.text();
      assert.ok(!/serviceWorker|service_worker|sw\.js/i.test(manifestRaw));

      const manifest = JSON.parse(manifestRaw) as {
        name: string;
        display: string;
        background_color: string;
        icons: Array<{ src: string; type: string }>;
      };
      assert.equal(manifest.name, "QuotaVane");
      assert.equal(manifest.display, "standalone");
      assert.equal(manifest.background_color, "#0A0A0C");
      assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 1);
      assert.ok(manifest.icons[0]!.src.startsWith("data:image/svg+xml,"));
    } finally {
      await handle.close();
    }
  });

  it("masks emails by default, strips rawLabel, blocks reveal without --allow-reveal, and never leaks managementKey", async () => {
    const tmp = makeTempDir("qvane-serve-privacy-");
    const managementKey = "cpa-mgmt-key-ultra-secret-4242";
    const readOnlyToken = "ro-privacy-token-1111";

    const mock = await startMockServer(createMockCpaHandler());
    const errorMock = await startMockServer(
      createMockCpaHandler({ echoSecretOnError: managementKey }),
    );

    const config: QvaneConfig = {
      configVersion: CONFIG_VERSION,
      cooldownSeconds: 90,
      warnThresholdPct: 15,
      serveReadOnlyToken: readOnlyToken,
      sources: {
        cliproxyapi: [
          { id: "cpa-ok", url: mock.baseUrl, managementKey, enabled: true },
          { id: "cpa-err", url: errorMock.baseUrl, managementKey, enabled: true },
        ],
        openrouter: {
          id: "openrouter",
          apiKey: "sk-or-test-key-secret-5151",
          baseUrl: errorMock.baseUrl,
          enabled: true,
        },
      },
    };

    try {
      const maskedServer = await startServeServer({
        host: "127.0.0.1",
        port: 0,
        allowReveal: false,
        config,
        cacheFile: path.join(tmp, "snapshot.json"),
        lockFile: path.join(tmp, "fetch.lock"),
      });

      try {
        // Even with ?reveal=1, server without --allow-reveal MUST keep emails masked
        const res = await fetch(`${maskedServer.url}/api/summary.json?reveal=1`, {
          headers: { Authorization: `Bearer ${readOnlyToken}` },
        });
        assert.equal(res.status, 200);
        const bodyText = await res.text();
        assert.ok(!bodyText.includes(managementKey), "managementKey leaked in JSON/errors");
        assert.ok(!bodyText.includes("sk-or-test-key-secret-5151"), "openrouter apiKey leaked");
        assert.ok(!bodyText.includes(readOnlyToken), "serve token leaked in JSON/errors");
        assert.ok(!bodyText.includes("alice@example.com"), "raw email leaked");
        assert.ok(!bodyText.includes("bob@example.com"), "raw email leaked");
        assert.ok(!bodyText.includes("rawLabel"), "rawLabel property must be stripped");
        assert.ok(bodyText.includes("a***@example.com"), "masked email missing");
        assert.ok(bodyText.includes("[REDACTED]"), "expected redacted error secret");
      } finally {
        await maskedServer.close();
      }

      // With --allow-reveal AND ?reveal=1, unmasked labels are returned
      const revealServer = await startServeServer({
        host: "127.0.0.1",
        port: 0,
        allowReveal: true,
        config,
        cacheFile: path.join(tmp, "snapshot.json"),
        lockFile: path.join(tmp, "fetch.lock"),
      });

      try {
        const res = await fetch(`${revealServer.url}/api/summary.json?reveal=1`, {
          headers: { Authorization: `Bearer ${readOnlyToken}` },
        });
        assert.equal(res.status, 200);
        const bodyText = await res.text();
        assert.ok(bodyText.includes("alice@example.com"));
        assert.ok(!bodyText.includes(managementKey));
      } finally {
        await revealServer.close();
      }
    } finally {
      await closeServer(mock.server);
      await closeServer(errorMock.server);
    }
  });

  it("POST /api/refresh honors active server Retry-After circuit breaker", async () => {
    const tmp = makeTempDir("qvane-serve-retry-");
    let upstreamHits = 0;
    const mock = await startMockServer(
      createMockCpaHandler({
        onHit: () => {
          upstreamHits++;
        },
        rateLimit: true,
        retryAfterSeconds: 300,
      }),
    );

    const token = "ro-retry-token-777";
    const config: QvaneConfig = {
      configVersion: CONFIG_VERSION,
      cooldownSeconds: 60,
      warnThresholdPct: 15,
      serveReadOnlyToken: token,
      sources: {
        cliproxyapi: [{ id: "cpa-rl", url: mock.baseUrl, enabled: true }],
      },
    };

    let currentMs = Date.parse("2026-11-27T12:00:00.000Z");
    const handle = await startServeServer({
      host: "127.0.0.1",
      port: 0,
      config,
      cacheFile: path.join(tmp, "snapshot.json"),
      lockFile: path.join(tmp, "fetch.lock"),
      now: () => currentMs,
    });

    try {
      // Initial fetch triggers 429 with Retry-After: 300
      const first = await fetch(`${handle.url}/api/summary.json`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(first.status, 200);
      const hitsAfterFirst = upstreamHits;
      assert.ok(hitsAfterFirst >= 1);

      // Advance past 60s local cooldown, but STILL inside 300s server Retry-After window
      currentMs += 120_000;

      const refreshRes = await fetch(`${handle.url}/api/refresh`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(refreshRes.status, 200);
      assert.equal(refreshRes.headers.get("cache-control"), "no-store");
      assert.equal(
        upstreamHits,
        hitsAfterFirst,
        "POST /api/refresh MUST NOT hit upstream while server Retry-After is active",
      );
      const refreshBody = (await refreshRes.json()) as {
        errors: Array<{ code: string; message: string }>;
      };
      assert.ok(
        refreshBody.errors.some(
          (e) => e.code === "RATE_LIMITED" && /Retry-After/i.test(e.message),
        ),
      );
    } finally {
      await handle.close();
      await closeServer(mock.server);
    }
  });
});

describe("OpenCode 2 V2 Native Plugin (src/plugin/opencode.ts)", () => {
  it("exports OpenCode v2.4.2 plain-object plugin shape and package.json ./plugin pointing to ./dist/plugin/opencode.js", () => {
    assert.equal(typeof QuotaVanePlugin, "object");
    assert.equal(QuotaVanePlugin.id, "quotavane");
    assert.equal(typeof QuotaVanePlugin.setup, "function");

    const pkgPath = path.resolve(process.cwd(), "package.json");
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      exports?: Record<string, string | { default?: string; types?: string }>;
    };
    const pluginExport = pkg.exports?.["./plugin"];
    const resolvedTarget =
      typeof pluginExport === "string" ? pluginExport : pluginExport?.default;
    assert.equal(resolvedTarget, "./dist/plugin/opencode.js");
  });

  it("dispatches /quota, /quota all, /quota refresh, /quota reveal with shared cache reuse, Retry-After respect, and ZERO LLM context injection", async () => {
    const tmp = makeTempDir("qvane-plugin-");
    let upstreamCalls = 0;
    let returnRateLimit = false;

    const mock = await startMockServer((req, res) => {
      upstreamCalls++;
      if (returnRateLimit) {
        res.writeHead(429, {
          "Content-Type": "application/json",
          "Retry-After": "300",
        });
        res.end(JSON.stringify({ error: "slow down" }));
        return;
      }
      createMockCpaHandler()(req, res);
    });

    const config: QvaneConfig = {
      configVersion: CONFIG_VERSION,
      cooldownSeconds: 90,
      warnThresholdPct: 15,
      sources: {
        cliproxyapi: [{ id: "cpa-1", url: mock.baseUrl, enabled: true }],
      },
    };

    let currentMs = Date.parse("2026-11-27T12:00:00.000Z");
    const plugin = createQuotaVanePlugin({
      engineOptions: {
        config,
        cacheFile: path.join(tmp, "snapshot.json"),
        lockFile: path.join(tmp, "fetch.lock"),
        now: () => currentMs,
      },
      columns: 80,
    });

    const toasts: OpenCodeToastInput[] = [];
    const alerts: OpenCodeAlertInput[] = [];
    const layers: OpenCodeKeymapLayerConfig[] = [];
    let layerDisposed = false;
    let llmInjectionCalls = 0;

    const ctx: OpenCodePluginContext = {
      keymap: {
        layer(factory) {
          layers.push(factory());
          return () => {
            layerDisposed = true;
          };
        },
      },
      ui: {
        toast: {
          show(input) {
            toasts.push(input);
          },
        },
        dialog: {
          alert(input) {
            alerts.push(input);
          },
        },
      },
      session: {
        prompt: () => {
          llmInjectionCalls++;
          throw new Error("MUST NEVER call session.prompt");
        },
        hook: () => {
          llmInjectionCalls++;
          throw new Error("MUST NEVER call session.hook");
        },
      },
      client: {
        session: {
          prompt: () => {
            llmInjectionCalls++;
            throw new Error("MUST NEVER call client.session.prompt");
          },
        },
      },
    };

    try {
      const cleanup = await plugin.setup(ctx);
      assert.equal(layers.length, 1);
      const cmd = layers[0]!.commands.find((c) => c.slash?.name === "quota");
      assert.ok(cmd, "Expected /quota slash command in ctx.keymap.layer");
      assert.equal(cmd.slash?.arguments, true);

      // 1. /quota -> default compact pool summary via toast (live fetch)
      await cmd.run("");
      assert.equal(toasts.length, 1);
      assert.match(toasts[0]!.message, /codex/i);
      assert.ok(!toasts[0]!.message.includes("alice@example.com"));
      const hitsAfterFirst = upstreamCalls;
      assert.ok(hitsAfterFirst >= 1);

      // 2. Second /quota within cooldown -> reuses shared cache (0 new upstream hits)
      currentMs += 10_000;
      await cmd.run("");
      assert.equal(upstreamCalls, hitsAfterFirst);
      assert.equal(toasts.length, 2);
      assert.match(toasts[1]!.title ?? "", /cache/i);

      // 3. /quota all -> per-account masked breakdown via dialog.alert (still cached)
      await cmd.run("all");
      assert.equal(upstreamCalls, hitsAfterFirst);
      assert.equal(alerts.length, 1);
      assert.ok(alerts[0]!.message.includes("a***@example.com"));
      assert.ok(!alerts[0]!.message.includes("alice@example.com"));

      // 4. /quota reveal -> one-shot unmasked breakdown via dialog.alert
      await cmd.run("reveal");
      assert.equal(alerts.length, 2);
      assert.ok(alerts[1]!.message.includes("alice@example.com"));

      // Subsequent /quota all is masked again (reveal is one-shot)
      await cmd.run("all");
      assert.equal(alerts.length, 3);
      assert.ok(!alerts[2]!.message.includes("alice@example.com"));

      // 5. /quota refresh -> bypasses local cooldown and hits upstream (now returns 429 Retry-After: 300)
      returnRateLimit = true;
      await cmd.run("refresh");
      const hitsAfterRefresh = upstreamCalls;
      assert.ok(
        hitsAfterRefresh > hitsAfterFirst,
        "/quota refresh should bypass local cooldown",
      );

      // 6. Another /quota refresh while server Retry-After is active -> MUST NOT bypass Retry-After
      currentMs += 5_000;
      await cmd.run("refresh");
      assert.equal(
        upstreamCalls,
        hitsAfterRefresh,
        "/quota refresh MUST NEVER bypass active server Retry-After",
      );
      const lastToast = toasts[toasts.length - 1]!;
      assert.match(lastToast.message, /RATE_LIMITED|Retry-After/i);

      // Hard guarantee: zero LLM context / prompt injection
      assert.equal(llmInjectionCalls, 0);

      await cleanup();
      assert.equal(layerDisposed, true);
    } finally {
      await closeServer(mock.server);
    }
  });
});
