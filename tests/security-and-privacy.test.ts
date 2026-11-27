import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { runCli } from "#cli/index.js";
import {
  checkConfigPermissions,
  createDefaultConfig,
  createSecretRedactor,
  maskLabel,
  writeConfigFile,
} from "#core/config.js";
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

describe("Security & Privacy Guarantees", () => {
  it("redacts configured secrets in error messages and response bodies", async () => {
    const tmp = makeTempDir("qvane-redact-");
    const secret = "sk-or-super-secret-value-987654";

    const redactor = createSecretRedactor([secret]);
    assert.equal(
      redactor(`Auth failed for key=${secret} Authorization: Bearer ${secret}`),
      "Auth failed for key=[REDACTED] Authorization: Bearer [REDACTED]",
    );

    // End-to-end: upstream echoes secret inside HTTP 500 error body
    const { server, baseUrl } = await startMockServer((_req, res) => {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end(`upstream failed for token ${secret}`);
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
            apiKey: secret,
            baseUrl,
            enabled: true,
          },
        },
      };

      const snapshot = await getQuotaSnapshot({
        config,
        cacheFile: path.join(tmp, "snapshot.json"),
        lockFile: path.join(tmp, "fetch.lock"),
      });

      const serialized = JSON.stringify(snapshot);
      assert.equal(serialized.includes(secret), false, "Secret leaked in snapshot!");
      assert.equal(serialized.includes("[REDACTED]"), true);
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects secrets passed as CLI flags with exit code 2", async () => {
    for (const flag of ["--key", "--api-key=abc", "--token", "--secret", "--cpa-key"]) {
      const stderr: string[] = [];
      const code = await runCli([flag], {
        stdout: () => {},
        stderr: (line) => stderr.push(line),
      });
      assert.equal(code, 2, `Expected exit 2 for secret flag ${flag}`);
      assert.match(stderr.join("\n"), /never accepted as CLI flags/i);
    }
  });

  it("masks emails and opaque account labels by default, and unmasks only with --reveal", async () => {
    assert.equal(maskLabel("hossam@gmail.com", "antigravity", 0), "h***@gmail.com");
    assert.equal(maskLabel("ag-personal-prod.json", "antigravity", 0), "ag-01");
    assert.equal(maskLabel("codex-hossam@gmail.com.json", "codex", 1), "h***@gmail.com");

    const tmp = makeTempDir("qvane-mask-");
    const { server, baseUrl } = await startMockServer((req, res) => {
      if (req.url === "/v0/management/auth-files") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            files: [
              { auth_index: 1, provider: "antigravity", email: "hossam@gmail.com" },
              { auth_index: 2, provider: "antigravity", label: "workspace-main" },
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
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ remaining_pct: 90 }));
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

      // Default run (masked)
      const maskedOut: string[] = [];
      await runCli(["--json"], {
        env,
        stdout: (l) => maskedOut.push(l),
        stderr: () => {},
      });
      const maskedJson = maskedOut.join("\n");
      assert.equal(maskedJson.includes("hossam@gmail.com"), false);
      assert.equal(maskedJson.includes("workspace-main"), false);
      assert.equal(maskedJson.includes("h***@gmail.com"), true);
      assert.equal(maskedJson.includes("ag-02"), true);

      // --reveal run (unmasked even from cache!)
      const revealOut: string[] = [];
      await runCli(["--json", "--reveal"], {
        env,
        stdout: (l) => revealOut.push(l),
        stderr: () => {},
      });
      const revealJson = revealOut.join("\n");
      assert.equal(revealJson.includes("hossam@gmail.com"), true);
      assert.equal(revealJson.includes("workspace-main"), true);
    } finally {
      await closeServer(server);
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("writes 0600 config.json and detects overly permissive POSIX modes", () => {
    if (process.platform === "win32") {
      return;
    }

    const tmp = makeTempDir("qvane-perm-");
    const cfgFile = path.join(tmp, "config.json");
    try {
      writeConfigFile(cfgFile, createDefaultConfig());
      const okCheck = checkConfigPermissions(cfgFile);
      assert.equal(okCheck.exists, true);
      assert.equal(okCheck.ok, true);
      assert.equal(okCheck.modeOctal, "0600");

      fs.chmodSync(cfgFile, 0o644);
      const badCheck = checkConfigPermissions(cfgFile);
      assert.equal(badCheck.exists, true);
      assert.equal(badCheck.ok, false);
      assert.equal(badCheck.modeOctal, "0644");
      assert.match(badCheck.message, /chmod 600/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
