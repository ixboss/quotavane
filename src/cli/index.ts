#!/usr/bin/env node
import * as fs from "node:fs";
import * as readline from "node:readline";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { inspectLockFile } from "../core/cache.js";
import {
  checkConfigPermissions,
  collectSecrets,
  createDefaultConfig,
  createSecretRedactor,
  getAppPaths,
  loadConfig,
  writeConfigFile,
} from "../core/config.js";
import {
  buildSourcesFromConfig,
  getHealthExitCode,
  getQuotaSnapshot,
  getStatuslineSnapshot,
} from "../core/engine.js";
import {
  APP_VERSION,
  CONFIG_VERSION,
  DEFAULT_COOLDOWN_SECONDS,
  DEFAULT_CPA_URL,
  DEFAULT_DEEPSEEK_URL,
  DEFAULT_OPENROUTER_URL,
  DEFAULT_SERVE_HOST,
  DEFAULT_SERVE_PORT,
  DEFAULT_WARN_THRESHOLD_PCT,
  EXTERNAL_TIMEOUT_MS,
  LOCAL_TIMEOUT_MS,
  type QvaneConfig,
} from "../core/types.js";
import { startServeServer } from "../serve/server.js";
import {
  renderAll,
  renderDefault,
  renderJson,
  renderOneline,
  renderStatusline,
} from "./render.js";

export interface CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  columns?: number;
  now?: () => number;
  fetchImpl?: typeof fetch;
  prompt?: (question: string, hidden?: boolean) => Promise<string>;
}

const SECRET_FLAG_PREFIXES = [
  "--key",
  "--api-key",
  "--apikey",
  "--secret",
  "--secret-key",
  "--token",
  "--serve-token",
  "--management-key",
  "--cpa-key",
  "--openrouter-key",
  "--deepseek-key",
  "-k",
];

function isSecretFlag(arg: string): boolean {
  const lower = arg.toLowerCase();
  const base = lower.includes("=") ? lower.slice(0, lower.indexOf("=")) : lower;
  return SECRET_FLAG_PREFIXES.includes(base);
}

interface ParsedArgs {
  command: "default" | "init" | "doctor" | "serve" | "help" | "version";
  all: boolean;
  refresh: boolean;
  reveal: boolean;
  json: boolean;
  oneline: boolean;
  statusline: boolean;
  health: boolean;
  ascii: boolean;
  host: string;
  port: number;
  allowLan: boolean;
  allowReveal: boolean;
  error?: string;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const result: ParsedArgs = {
    command: "default",
    all: false,
    refresh: false,
    reveal: false,
    json: false,
    oneline: false,
    statusline: false,
    health: false,
    ascii: false,
    host: DEFAULT_SERVE_HOST,
    port: DEFAULT_SERVE_PORT,
    allowLan: false,
    allowReveal: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (isSecretFlag(arg)) {
      result.error =
        "Security error: secrets are never accepted as CLI flags. Use environment variables (QVANE_CPA_KEY, QVANE_OPENROUTER_KEY, QVANE_DEEPSEEK_KEY, QVANE_SERVE_TOKEN) or the 0600 config file.";
      return result;
    }

    if (arg === "--host" || arg.startsWith("--host=")) {
      const value = arg.startsWith("--host=") ? arg.slice("--host=".length) : argv[++i];
      if (!value || value.trim() === "") {
        result.error = "Missing value for --host.";
        return result;
      }
      result.host = value.trim();
      continue;
    }

    if (arg === "--port" || arg.startsWith("--port=")) {
      const raw = arg.startsWith("--port=") ? arg.slice("--port=".length) : argv[++i];
      if (!raw || !/^\d+$/.test(raw.trim())) {
        result.error = `Invalid value for --port: ${String(raw ?? "")} (expected integer 0-65535).`;
        return result;
      }
      const parsedPort = Number(raw.trim());
      if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65535) {
        result.error = `Invalid value for --port: ${raw} (expected integer 0-65535).`;
        return result;
      }
      result.port = parsedPort;
      continue;
    }

    switch (arg) {
      case "init":
        result.command = "init";
        break;
      case "doctor":
        result.command = "doctor";
        break;
      case "serve":
        result.command = "serve";
        break;
      case "--help":
      case "-h":
        result.command = "help";
        break;
      case "--version":
      case "-v":
        result.command = "version";
        break;
      case "--all":
        result.all = true;
        break;
      case "--refresh":
        result.refresh = true;
        break;
      case "--reveal":
        result.reveal = true;
        break;
      case "--json":
        result.json = true;
        break;
      case "--oneline":
        result.oneline = true;
        break;
      case "--statusline":
        result.statusline = true;
        break;
      case "--health":
        result.health = true;
        break;
      case "--ascii":
        result.ascii = true;
        break;
      case "--allow-lan":
        result.allowLan = true;
        break;
      case "--allow-reveal":
        result.allowReveal = true;
        break;
      default:
        result.error = `Unknown argument: ${arg}. Run 'qvane --help' for usage.`;
        return result;
    }
  }

  return result;
}

function getHelpText(): string {
  return [
    `QuotaVane (qvane) v${APP_VERSION} — Zero-dependency, read-only multi-provider AI quota CLI`,
    "",
    "Usage:",
    "  qvane [options]           Smart pool summary (cache-aware)",
    "  qvane init                Interactive setup wizard (writes 0600 config.json)",
    "  qvane doctor              Run Node, permission, lockfile & source diagnostics",
    "  qvane serve [options]     Start read-only Mini-PWA & Shortcut HTTP server",
    "",
    "Options:",
    "  --all                     Per-account breakdown grouped by provider",
    "  --refresh                 Bypass local cooldown (never bypasses server Retry-After)",
    "  --reveal                  Unmask account emails/labels for this run only",
    "  --json                    Output schemaVersion: 1 JSON",
    "  --oneline                 Single-line summary for tmux / Waybar / Starship",
    "  --statusline              Non-blocking cache-first (<30ms) line for Claude Code",
    "  --health                  Exit 0 (ok), 1 (warn <15% or 429), 2 (dead/unreachable)",
    "  --ascii                   Pure ASCII output fallback",
    "  -h, --help                Show help",
    "  -v, --version             Show version",
    "",
    "Serve Options:",
    `  --host <addr>             Bind address (default: ${DEFAULT_SERVE_HOST})`,
    `  --port <num>              Listen port (default: ${DEFAULT_SERVE_PORT})`,
    "  --allow-lan               Allow binding to non-loopback host (e.g. 0.0.0.0)",
    "  --allow-reveal            Allow ?reveal=1 on /api/summary.json",
    "",
    "Environment Variables (secrets are NEVER accepted as CLI flags):",
    "  QVANE_CPA_URL             CLIProxyAPI base URL (default: http://127.0.0.1:8317)",
    "  QVANE_CPA_KEY             CLIProxyAPI management secret key",
    "  QVANE_OPENROUTER_KEY      OpenRouter API key",
    "  QVANE_DEEPSEEK_KEY        DeepSeek API key",
    "  QVANE_SERVE_TOKEN         Separate read-only Bearer token for 'qvane serve'",
  ].join("\n");
}

async function defaultPrompt(question: string, hidden = false): Promise<string> {
  if (!hidden) {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    try {
      return await new Promise<string>((resolve) => {
        rl.question(question, (answer) => resolve(answer.trim()));
      });
    } finally {
      rl.close();
    }
  }

  // Hidden prompt: mute echoed characters on TTY
  let muted = false;
  const mutedStdout = new Writable({
    write(chunk, encoding, callback) {
      if (!muted) {
        process.stdout.write(chunk, encoding);
      }
      callback();
    },
  });

  const rl = readline.createInterface({
    input: process.stdin,
    output: mutedStdout,
    terminal: Boolean(process.stdin.isTTY),
  });

  try {
    return await new Promise<string>((resolve) => {
      process.stdout.write(question);
      muted = true;
      rl.question("", (answer) => {
        muted = false;
        process.stdout.write("\n");
        resolve(answer.trim());
      });
    });
  } finally {
    rl.close();
  }
}

async function runInit(io: CliIo): Promise<number> {
  const env = io.env ?? process.env;
  const fetchImpl = io.fetchImpl ?? globalThis.fetch;
  const prompt = io.prompt ?? defaultPrompt;
  const paths = getAppPaths(env);

  io.stdout(`QuotaVane v${APP_VERSION} Setup Wizard`);
  io.stdout(`Config target: ${paths.configFile} (mode 0600)`);
  io.stdout("");

  // Probe local CLIProxyAPI at http://127.0.0.1:8317
  let detectedStatus = "not reachable";
  try {
    const res = await fetchImpl(`${DEFAULT_CPA_URL}/v0/management/auth-files`, {
      method: "GET",
      signal: AbortSignal.timeout(2_000),
    });
    if (res.status === 200) {
      detectedStatus = "reachable (200 OK)";
    } else if (res.status === 401 || res.status === 403) {
      detectedStatus = `reachable (HTTP ${res.status} — management key required)`;
    } else if (res.status === 404) {
      detectedStatus =
        "reachable, but management API returned 404 (enable remote-management.secret-key in config.yaml)";
    } else {
      detectedStatus = `reachable (HTTP ${res.status})`;
    }
  } catch {
    detectedStatus = "not reachable on 127.0.0.1:8317";
  }

  io.stdout(`Probe ${DEFAULT_CPA_URL}: ${detectedStatus}`);

  const cpaUrlInput = await prompt(
    `CLIProxyAPI URL [${DEFAULT_CPA_URL}] (enter 'none' to skip): `,
    false,
  );
  const cpaUrl =
    cpaUrlInput.toLowerCase() === "none"
      ? ""
      : cpaUrlInput || DEFAULT_CPA_URL;

  let cpaKey = "";
  if (cpaUrl) {
    cpaKey = await prompt(
      "CLIProxyAPI management key (hidden, leave blank to use QVANE_CPA_KEY): ",
      true,
    );
  }

  const orKey = await prompt(
    "OpenRouter API key (hidden, optional, leave blank to skip): ",
    true,
  );
  const dsKey = await prompt(
    "DeepSeek API key (hidden, optional, leave blank to skip): ",
    true,
  );

  const config: QvaneConfig = {
    configVersion: CONFIG_VERSION,
    cooldownSeconds: DEFAULT_COOLDOWN_SECONDS,
    warnThresholdPct: DEFAULT_WARN_THRESHOLD_PCT,
    sources: {
      cliproxyapi: cpaUrl
        ? [
            {
              id: "cpa-1",
              url: cpaUrl.replace(/\/+$/, ""),
              ...(cpaKey ? { managementKey: cpaKey } : {}),
              enabled: true,
            },
          ]
        : [],
      ...(orKey
        ? {
            openrouter: {
              id: "openrouter",
              apiKey: orKey,
              baseUrl: DEFAULT_OPENROUTER_URL,
              enabled: true,
            },
          }
        : {}),
      ...(dsKey
        ? {
            deepseek: {
              id: "deepseek",
              apiKey: dsKey,
              baseUrl: DEFAULT_DEEPSEEK_URL,
              enabled: true,
            },
          }
        : {}),
    },
  };

  writeConfigFile(paths.configFile, config);
  const perm = checkConfigPermissions(paths.configFile);

  io.stdout("");
  io.stdout(`Saved ${paths.configFile} (${perm.message})`);
  io.stdout("");
  io.stdout("Ready integration snippets:");
  io.stdout("");
  io.stdout("1. OpenCode 2 (custom command / tool check):");
  io.stdout("   qvane --json");
  io.stdout("");
  io.stdout("2. Claude Code (~/.claude/settings.json statusLine):");
  io.stdout('   { "statusLine": { "type": "command", "command": "qvane --statusline" } }');
  io.stdout("");
  io.stdout("3. tmux (~/.tmux.conf):");
  io.stdout("   set -g status-interval 60");
  io.stdout("   set -g status-right '#(qvane --oneline)'");
  io.stdout("");
  io.stdout("4. iPhone Shortcut (Run Script over SSH):");
  io.stdout("   qvane --json | node -e \"const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.shortText)\"");

  return 0;
}

async function runDoctor(io: CliIo, ascii: boolean): Promise<number> {
  const env = io.env ?? process.env;
  const now = io.now ?? Date.now;
  const fetchImpl = io.fetchImpl ?? globalThis.fetch;
  const paths = getAppPaths(env);

  const okMark = ascii ? "[OK]" : "●";
  const warnMark = ascii ? "[!]" : "▲";
  const errMark = ascii ? "[X]" : "✖";

  let hasWarn = false;
  let hasError = false;

  io.stdout(`QuotaVane Doctor v${APP_VERSION}`);

  // 1. Node version check
  const major = Number(process.versions.node.split(".")[0]);
  if (Number.isFinite(major) && major >= 22) {
    io.stdout(`${okMark} Node.js ${process.version} (>= 22.0.0)`);
  } else {
    hasError = true;
    io.stdout(`${errMark} Node.js ${process.version} (requires >= 22.0.0)`);
  }

  // 2. Config file & 0600 permissions check
  const perm = checkConfigPermissions(paths.configFile);
  if (!perm.exists) {
    hasWarn = true;
    io.stdout(
      `${warnMark} Config: not found at ${paths.configFile} (using defaults/env; run 'qvane init')`,
    );
  } else if (perm.ok) {
    io.stdout(`${okMark} Config: ${paths.configFile} (${perm.message})`);
  } else {
    hasError = true;
    io.stdout(`${errMark} Config: ${perm.message}`);
  }

  // 3. Lockfile health check
  const lockInfo = inspectLockFile(paths.lockFile, now());
  if (!lockInfo.exists) {
    io.stdout(`${okMark} Lockfile: clean (no active lock)`);
  } else if (lockInfo.stale) {
    hasWarn = true;
    io.stdout(
      `${warnMark} Lockfile: stale lock detected (${Math.round((lockInfo.ageMs ?? 0) / 1000)}s old, pid=${lockInfo.pid ?? "?"}); auto-reclaims on next run`,
    );
  } else {
    io.stdout(
      `${okMark} Lockfile: active lock held by pid=${lockInfo.pid ?? "?"} (${Math.round((lockInfo.ageMs ?? 0) / 1000)}s old)`,
    );
  }

  // 4. Load config & probe all configured sources
  let config: QvaneConfig;
  try {
    config = loadConfig({ configFile: paths.configFile, env });
  } catch (err) {
    hasError = true;
    const msg = err instanceof Error ? err.message : String(err);
    io.stdout(`${errMark} Config parse error: ${msg}`);
    config = createDefaultConfig();
  }

  const redact = createSecretRedactor(collectSecrets(config, env));
  const sources = buildSourcesFromConfig(config);

  if (sources.length === 0) {
    hasWarn = true;
    io.stdout(`${warnMark} Sources: none enabled (configure CLIProxyAPI, OpenRouter, or DeepSeek)`);
  } else {
    const settled = await Promise.allSettled(
      sources.map((src) =>
        src.fetchQuota({
          redact,
          timeoutMs: src.isLocal ? LOCAL_TIMEOUT_MS : EXTERNAL_TIMEOUT_MS,
          warnThresholdPct: config.warnThresholdPct,
          now,
          fetchImpl,
        }),
      ),
    );

    for (let i = 0; i < settled.length; i++) {
      const src = sources[i]!;
      const outcome = settled[i]!;
      if (outcome.status === "rejected") {
        hasError = true;
        const detail = redact(
          outcome.reason instanceof Error
            ? outcome.reason.message
            : String(outcome.reason),
        );
        io.stdout(`${errMark} Source ${src.id} (${src.kind}): ${detail}`);
        continue;
      }

      const res = outcome.value;
      const deadCount = res.accounts.filter((a) => a.status === "AUTH_DEAD").length;
      if (res.errors.length > 0) {
        const firstErr = res.errors[0]!;
        if (firstErr.code === "RATE_LIMITED") {
          hasWarn = true;
          io.stdout(
            `${warnMark} Source ${src.id} (${src.kind}): ${firstErr.code} — ${firstErr.message}`,
          );
        } else {
          hasError = true;
          io.stdout(
            `${errMark} Source ${src.id} (${src.kind}): ${firstErr.code} — ${firstErr.message}`,
          );
        }
        if (firstErr.hint) {
          io.stdout(`    hint: ${firstErr.hint}`);
        }
      } else if (deadCount > 0) {
        hasError = true;
        io.stdout(
          `${errMark} Source ${src.id} (${src.kind}): reachable, ${res.accounts.length - deadCount}/${res.accounts.length} healthy, ${deadCount} AUTH_DEAD`,
        );
      } else {
        io.stdout(
          `${okMark} Source ${src.id} (${src.kind}): reachable, ${res.accounts.length} account(s) OK`,
        );
      }
    }
  }

  return hasError ? 2 : hasWarn ? 1 : 0;
}

async function runServe(io: CliIo, parsed: ParsedArgs): Promise<number> {
  let handle;
  try {
    handle = await startServeServer({
      host: parsed.host,
      port: parsed.port,
      allowLan: parsed.allowLan,
      allowReveal: parsed.allowReveal,
      env: io.env,
      now: io.now,
      fetchImpl: io.fetchImpl,
      registerSignals: false,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    io.stderr(msg);
    return 2;
  }

  io.stdout(
    `QuotaVane serve v${APP_VERSION} listening on ${handle.url} (read-only Bearer auth enabled${parsed.allowReveal ? ", reveal allowed" : ""})`,
  );

  await new Promise<void>((resolve) => {
    const shutdown = (): void => {
      process.off("SIGINT", shutdown);
      process.off("SIGTERM", shutdown);
      void handle.close().finally(resolve);
    };
    process.once("SIGINT", shutdown);
    process.once("SIGTERM", shutdown);
  });

  io.stdout("QuotaVane serve stopped.");
  return 0;
}

export async function runCli(
  argv: string[],
  customIo?: Partial<CliIo>,
): Promise<number> {
  const io: CliIo = {
    stdout: customIo?.stdout ?? ((line) => process.stdout.write(`${line}\n`)),
    stderr: customIo?.stderr ?? ((line) => process.stderr.write(`${line}\n`)),
    env: customIo?.env,
    columns: customIo?.columns,
    now: customIo?.now,
    fetchImpl: customIo?.fetchImpl,
    prompt: customIo?.prompt,
  };

  const parsed = parseArgs(argv);
  if (parsed.error) {
    io.stderr(parsed.error);
    return 2;
  }

  if (parsed.command === "help") {
    io.stdout(getHelpText());
    return 0;
  }

  if (parsed.command === "version") {
    io.stdout(`quotavane ${APP_VERSION}`);
    return 0;
  }

  if (parsed.command === "init") {
    return runInit(io);
  }

  if (parsed.command === "doctor") {
    return runDoctor(io, parsed.ascii);
  }

  if (parsed.command === "serve") {
    return runServe(io, parsed);
  }

  const now = io.now ?? Date.now;

  // Strictly non-blocking cache-first path for --statusline (never awaits network)
  if (parsed.statusline) {
    const { snapshot, stale } = getStatuslineSnapshot({
      env: io.env,
      reveal: parsed.reveal,
      now,
    });
    io.stdout(
      renderStatusline(snapshot, {
        ascii: parsed.ascii,
        stale,
        nowMs: now(),
      }),
    );
    return 0;
  }

  const snapshot = await getQuotaSnapshot({
    env: io.env,
    refresh: parsed.refresh,
    reveal: parsed.reveal,
    now,
    fetchImpl: io.fetchImpl,
  });

  const renderOpts = {
    ascii: parsed.ascii,
    columns: io.columns,
    nowMs: now(),
    stale: snapshot.stale,
  };

  if (parsed.json) {
    io.stdout(renderJson(snapshot));
  } else if (parsed.oneline) {
    io.stdout(renderOneline(snapshot, renderOpts));
  } else if (parsed.all) {
    io.stdout(renderAll(snapshot, renderOpts));
  } else {
    io.stdout(renderDefault(snapshot, renderOpts));
  }

  if (parsed.health) {
    return getHealthExitCode(snapshot.health);
  }

  return 0;
}

function isDirectEntrypoint(): boolean {
  if (!process.argv[1]) {
    return false;
  }
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryPath = fs.realpathSync(process.argv[1]);
    return selfPath === entryPath;
  } catch {
    return false;
  }
}

if (isDirectEntrypoint()) {
  runCli(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Fatal error: ${msg}\n`);
      process.exitCode = 2;
    });
}
