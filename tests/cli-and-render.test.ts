import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { runCli } from "#cli/index.js";
import {
  renderAll,
  renderDefault,
  renderOneline,
  renderStatusline,
} from "#cli/render.js";
import { writeCacheAtomic } from "#core/cache.js";
import { checkConfigPermissions } from "#core/config.js";
import { SCHEMA_VERSION, type QuotaSnapshot } from "#core/types.js";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeSampleSnapshot(overrides?: Partial<QuotaSnapshot>): QuotaSnapshot {
  const baseNow = "2026-11-27T12:00:00.000Z";
  return {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: baseNow,
    fetchedAt: baseNow,
    fromCache: false,
    stale: false,
    health: "ok",
    pools: [
      {
        provider: "codex",
        sourceKinds: ["cliproxyapi"],
        totalAccounts: 6,
        healthyAccounts: 5,
        warnAccounts: 0,
        deadAccounts: 1,
        errorAccounts: 0,
        aggregateRemainingPct: 82,
        soonestResetAt: "2026-11-27T14:30:00.000Z",
        health: "dead",
        accounts: [
          {
            id: "cpa-1:codex:1",
            sourceId: "cpa-1",
            sourceKind: "cliproxyapi",
            provider: "codex",
            label: "h***@gmail.com",
            status: "OK",
            remainingPct: 82,
            resetAt: "2026-11-27T14:30:00.000Z",
            buckets: [],
          },
          {
            id: "cpa-1:codex:2",
            sourceId: "cpa-1",
            sourceKind: "cliproxyapi",
            provider: "codex",
            label: "cx-02",
            status: "AUTH_DEAD",
            remainingPct: null,
            resetAt: null,
            buckets: [],
          },
        ],
      },
      {
        provider: "deepseek",
        sourceKinds: ["deepseek"],
        totalAccounts: 1,
        healthyAccounts: 1,
        warnAccounts: 0,
        deadAccounts: 0,
        errorAccounts: 0,
        aggregateRemainingPct: null,
        soonestResetAt: null,
        health: "ok",
        summaryNote: "$14.20 USD",
        accounts: [
          {
            id: "deepseek:primary",
            sourceId: "deepseek",
            sourceKind: "deepseek",
            provider: "deepseek",
            label: "ds-01",
            status: "OK",
            remainingPct: null,
            resetAt: null,
            buckets: [
              {
                id: "balance-usd",
                label: "Balance (USD)",
                remainingPct: null,
                used: null,
                limit: 14.2,
                remaining: 14.2,
                unit: "usd",
                currency: "USD",
                resetAt: null,
              },
            ],
          },
        ],
      },
    ],
    errors: [],
    shortText: "QuotaVane: 1 DEAD\ncodex: 82% (5/6, 1 dead) rst 2h30m\ndeepseek: $14.20 USD",
    ...overrides,
  };
}

describe("Renderer & CLI Subcommands", () => {
  it("renders compact 38-col mobile layout without line overflow and aligned 120-col desktop table", () => {
    const snap = makeSampleSnapshot({ health: "dead" });
    const nowMs = Date.parse("2026-11-27T12:00:00.000Z");

    // 38-col narrow (Termius)
    const narrow = renderDefault(snap, { columns: 38, nowMs });
    for (const line of narrow.split("\n")) {
      assert.ok(
        line.length <= 38,
        `Narrow line exceeded 38 cols (${line.length}): "${line}"`,
      );
    }
    assert.equal(narrow.includes("MODEL FAMILY"), false, "Narrow layout should not render wide table header");

    const narrowAll = renderAll(snap, { columns: 38, nowMs });
    for (const line of narrowAll.split("\n")) {
      assert.ok(
        line.length <= 38,
        `Narrow --all line exceeded 38 cols (${line.length}): "${line}"`,
      );
    }

    // 120-col wide (Kitty) — Per-Account Cards (no wide wrapped table)
    const wide = renderDefault(snap, { columns: 120, nowMs });
    assert.equal(wide.includes("MODEL FAMILY"), false, "Default view uses Per-Account Cards, not wide table");
    assert.match(wide, /Pool Avg:/);
    assert.match(wide, /codex/);
    assert.match(wide, /deepseek/);
    assert.match(wide, /\$14\.20 USD/);
  });

  it("renders strictly pure ASCII in --ascii mode and single line in --oneline", () => {
    const snap = makeSampleSnapshot({ health: "dead" });
    const nowMs = Date.parse("2026-11-27T12:00:00.000Z");
    const pureAscii = /^[\x20-\x7E\n]*$/;

    const asciiDefault = renderDefault(snap, { ascii: true, columns: 120, nowMs });
    const asciiAll = renderAll(snap, { ascii: true, columns: 120, nowMs });
    const asciiNarrow = renderDefault(snap, { ascii: true, columns: 38, nowMs });
    const asciiOneline = renderOneline(snap, { ascii: true, nowMs });

    assert.match(asciiDefault, pureAscii);
    assert.match(asciiAll, pureAscii);
    assert.match(asciiNarrow, pureAscii);
    assert.match(asciiOneline, pureAscii);
    assert.equal(asciiOneline.includes("\n"), false);

    const unicodeOneline = renderOneline(snap, { ascii: false, nowMs });
    assert.equal(unicodeOneline.includes("\n"), false);
    assert.match(unicodeOneline, /^qv /);
  });

  it("keeps --statusline strictly non-blocking (<30ms), appends ~ when stale, and never calls fetch", async () => {
    const tmp = makeTempDir("qvane-statusline-");
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      QVANE_CONFIG_DIR: path.join(tmp, "cfg"),
      QVANE_CACHE_DIR: path.join(tmp, "cache"),
    };

    let fetchCalled = false;
    const forbiddenFetch: typeof fetch = async () => {
      fetchCalled = true;
      throw new Error("fetch must NEVER be called by --statusline");
    };

    try {
      // 1. No cache yet -> instant "qv --~"
      const out1: string[] = [];
      const t0 = performance.now();
      const code1 = await runCli(["--statusline"], {
        env,
        fetchImpl: forbiddenFetch,
        stdout: (l) => out1.push(l),
        stderr: () => {},
      });
      const dt1 = performance.now() - t0;
      assert.equal(code1, 0);
      assert.equal(fetchCalled, false);
      assert.ok(dt1 < 30, `Expected <30ms, took ${dt1.toFixed(2)}ms`);
      assert.equal(out1.join(""), "qv --~");

      // 2. Seed fresh cache -> no "~"
      const nowMs = Date.parse("2026-11-27T12:00:30.000Z");
      const snap = makeSampleSnapshot();
      writeCacheAtomic(path.join(tmp, "cache", "snapshot.json"), {
        cacheVersion: 1,
        snapshot: snap,
        rawLabels: {},
        retryAfterBySource: {},
      });

      const out2: string[] = [];
      const t1 = performance.now();
      const code2 = await runCli(["--statusline"], {
        env,
        now: () => nowMs,
        fetchImpl: forbiddenFetch,
        stdout: (l) => out2.push(l),
        stderr: () => {},
      });
      const dt2 = performance.now() - t1;
      assert.equal(code2, 0);
      assert.equal(fetchCalled, false);
      assert.ok(dt2 < 30, `Expected <30ms, took ${dt2.toFixed(2)}ms`);
      assert.equal(out2.join("").endsWith("~"), false);
      assert.match(out2.join(""), /^qv cx:82%! ds:\$14\.20$/);

      // 3. Stale cache (5 minutes later) -> appends "~"
      const out3: string[] = [];
      const code3 = await runCli(["--statusline"], {
        env,
        now: () => nowMs + 300_000,
        fetchImpl: forbiddenFetch,
        stdout: (l) => out3.push(l),
        stderr: () => {},
      });
      assert.equal(code3, 0);
      assert.equal(fetchCalled, false);
      assert.equal(out3.join("").endsWith("~"), true);

      // Also verify direct renderStatusline
      assert.equal(renderStatusline(null, { stale: true }), "qv --~");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("runs init wizard (writes 0600 config & prints integration snippets) and doctor diagnostics", async () => {
    const tmp = makeTempDir("qvane-init-doc-");
    const server = http.createServer((_req, res) => {
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Bad addr");
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        QVANE_CONFIG_DIR: path.join(tmp, "cfg"),
        QVANE_CACHE_DIR: path.join(tmp, "cache"),
      };

      const answers = [baseUrl, "my-cpa-secret", "", ""];
      let idx = 0;
      const initOut: string[] = [];
      const initCode = await runCli(["init"], {
        env,
        prompt: async () => answers[idx++] ?? "",
        stdout: (l) => initOut.push(l),
        stderr: () => {},
      });

      assert.equal(initCode, 0);
      const initText = initOut.join("\n");
      assert.match(initText, /OpenCode 2/);
      assert.match(initText, /Claude Code/);
      assert.match(initText, /tmux/);
      assert.match(initText, /iPhone Shortcut/);

      const cfgFile = path.join(tmp, "cfg", "config.json");
      assert.equal(fs.existsSync(cfgFile), true);
      if (process.platform !== "win32") {
        assert.equal(checkConfigPermissions(cfgFile).modeOctal, "0600");
      }

      // Run doctor -> should detect Node >= 22, 0600 config, and MANAGEMENT_DISABLED 404 hint
      const docOut: string[] = [];
      const docCode = await runCli(["doctor", "--ascii"], {
        env,
        stdout: (l) => docOut.push(l),
        stderr: () => {},
      });
      const docText = docOut.join("\n");
      assert.equal(docCode, 2);
      assert.match(docText, /Node\.js/);
      assert.match(docText, /MANAGEMENT_DISABLED/);
      assert.match(docText, /remote-management\.secret-key/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
