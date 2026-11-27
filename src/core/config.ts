import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  CONFIG_VERSION,
  DEFAULT_COOLDOWN_SECONDS,
  DEFAULT_CPA_URL,
  DEFAULT_DEEPSEEK_URL,
  DEFAULT_OPENROUTER_URL,
  DEFAULT_WARN_THRESHOLD_PCT,
  MIN_COOLDOWN_SECONDS,
  type CliProxyApiSourceConfig,
  type QvaneConfig,
} from "./types.js";

export interface AppPaths {
  configDir: string;
  cacheDir: string;
  configFile: string;
  cacheFile: string;
  lockFile: string;
}

export interface PermissionCheckResult {
  exists: boolean;
  ok: boolean;
  skipped: boolean;
  mode: number | null;
  modeOctal: string | null;
  message: string;
}

export function getAppPaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): AppPaths {
  const home = os.homedir();

  let configDir: string;
  let cacheDir: string;

  if (env.QVANE_CONFIG_DIR && env.QVANE_CONFIG_DIR.trim() !== "") {
    configDir = path.resolve(env.QVANE_CONFIG_DIR.trim());
  } else if (platform === "win32") {
    const appData = env.APPDATA || path.join(home, "AppData", "Roaming");
    configDir = path.join(appData, "quotavane");
  } else {
    const xdgConfig = env.XDG_CONFIG_HOME || path.join(home, ".config");
    configDir = path.join(xdgConfig, "quotavane");
  }

  if (env.QVANE_CACHE_DIR && env.QVANE_CACHE_DIR.trim() !== "") {
    cacheDir = path.resolve(env.QVANE_CACHE_DIR.trim());
  } else if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    cacheDir = path.join(localAppData, "quotavane", "cache");
  } else {
    const xdgCache = env.XDG_CACHE_HOME || path.join(home, ".cache");
    cacheDir = path.join(xdgCache, "quotavane");
  }

  return {
    configDir,
    cacheDir,
    configFile: path.join(configDir, "config.json"),
    cacheFile: path.join(cacheDir, "snapshot.json"),
    lockFile: path.join(cacheDir, "fetch.lock"),
  };
}

export function createDefaultConfig(): QvaneConfig {
  return {
    configVersion: CONFIG_VERSION,
    cooldownSeconds: DEFAULT_COOLDOWN_SECONDS,
    warnThresholdPct: DEFAULT_WARN_THRESHOLD_PCT,
    sources: {
      cliproxyapi: [
        {
          id: "cpa-1",
          url: DEFAULT_CPA_URL,
          enabled: true,
        },
      ],
    },
  };
}

export function enforceCooldownFloor(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    return DEFAULT_COOLDOWN_SECONDS;
  }
  return Math.max(MIN_COOLDOWN_SECONDS, Math.floor(num));
}

function normalizeWarnThreshold(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num) || num < 0 || num > 100) {
    return DEFAULT_WARN_THRESHOLD_PCT;
  }
  return num;
}

export function writeConfigFile(filePath: string, config: QvaneConfig): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const normalized: QvaneConfig = {
    ...config,
    configVersion: CONFIG_VERSION,
    cooldownSeconds: enforceCooldownFloor(config.cooldownSeconds),
    warnThresholdPct: normalizeWarnThreshold(config.warnThresholdPct),
  };

  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const payload = `${JSON.stringify(normalized, null, 2)}\n`;

  try {
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      fs.chmodSync(tmpPath, 0o600);
    }
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function checkConfigPermissions(
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): PermissionCheckResult {
  if (!fs.existsSync(filePath)) {
    return {
      exists: false,
      ok: false,
      skipped: false,
      mode: null,
      modeOctal: null,
      message: `Config file does not exist: ${filePath}`,
    };
  }

  if (platform === "win32") {
    return {
      exists: true,
      ok: true,
      skipped: true,
      mode: null,
      modeOctal: null,
      message: "POSIX permission check skipped on Windows",
    };
  }

  const stat = fs.statSync(filePath);
  const mode = stat.mode & 0o777;
  const modeOctal = mode.toString(8).padStart(4, "0");
  const ok = (mode & 0o077) === 0;

  return {
    exists: true,
    ok,
    skipped: false,
    mode,
    modeOctal,
    message: ok
      ? `Config permissions are safe (${modeOctal})`
      : `Config permissions ${modeOctal} are too open; run chmod 600 ${filePath}`,
  };
}

function parseRawConfigFile(filePath: string): Partial<QvaneConfig> | null {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  const raw = fs.readFileSync(filePath, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Config file is not valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("Config file must contain a JSON object");
  }
  const record = parsed as Record<string, unknown>;
  if (
    record.configVersion !== undefined &&
    record.configVersion !== CONFIG_VERSION
  ) {
    throw new Error(
      `Unsupported configVersion: ${String(record.configVersion)} (expected ${CONFIG_VERSION})`,
    );
  }
  return record as Partial<QvaneConfig>;
}

export function loadConfig(options?: {
  configFile?: string;
  env?: NodeJS.ProcessEnv;
}): QvaneConfig {
  const env = options?.env ?? process.env;
  const paths = getAppPaths(env);
  const configFile = options?.configFile ?? paths.configFile;

  const base = createDefaultConfig();
  const parsed = parseRawConfigFile(configFile);

  let cliproxyapi: CliProxyApiSourceConfig[] = base.sources.cliproxyapi;
  let openrouter = base.sources.openrouter;
  let deepseek = base.sources.deepseek;
  let cooldownSeconds = base.cooldownSeconds;
  let warnThresholdPct = base.warnThresholdPct;
  let serveReadOnlyToken = base.serveReadOnlyToken;
  let liveStatusUrl = base.liveStatusUrl;

  if (parsed) {
    cooldownSeconds = enforceCooldownFloor(parsed.cooldownSeconds);
    warnThresholdPct = normalizeWarnThreshold(parsed.warnThresholdPct);
    if (typeof parsed.serveReadOnlyToken === "string" && parsed.serveReadOnlyToken.trim() !== "") {
      serveReadOnlyToken = parsed.serveReadOnlyToken.trim();
    }
    if (typeof parsed.liveStatusUrl === "string" && parsed.liveStatusUrl.trim() !== "") {
      liveStatusUrl = parsed.liveStatusUrl.trim();
    }

    const src = parsed.sources as unknown;
    if (Array.isArray(src)) {
      const cpaItems: CliProxyApiSourceConfig[] = [];
      for (let idx = 0; idx < src.length; idx++) {
        const entry = src[idx];
        if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
          continue;
        }
        const rec = entry as Record<string, unknown>;
        const kind = typeof rec.kind === "string" ? rec.kind.trim().toLowerCase() : "";
        const rawUrl =
          typeof rec.url === "string"
            ? rec.url.trim()
            : typeof rec.baseUrl === "string"
              ? rec.baseUrl.trim()
              : "";
        if ((kind === "cliproxyapi" || kind === "") && rawUrl !== "") {
          cpaItems.push({
            id:
              typeof rec.id === "string" && rec.id.trim() !== ""
                ? rec.id.trim()
                : `cpa-${cpaItems.length + 1}`,
            url: rawUrl.replace(/\/+$/, ""),
            managementKey:
              typeof rec.managementKey === "string" && rec.managementKey.trim() !== ""
                ? rec.managementKey.trim()
                : undefined,
            enabled: rec.enabled !== false,
          });
        }
      }
      if (cpaItems.length > 0) {
        cliproxyapi = cpaItems;
      }
    } else if (src && typeof src === "object") {
      const srcObj = src as QvaneConfig["sources"];
      if (Array.isArray(srcObj.cliproxyapi)) {
        cliproxyapi = srcObj.cliproxyapi
          .filter(
            (item): item is CliProxyApiSourceConfig =>
              typeof item === "object" &&
              item !== null &&
              typeof item.url === "string" &&
              item.url.trim() !== "",
          )
          .map((item, idx) => ({
            id: item.id?.trim() || `cpa-${idx + 1}`,
            url: item.url.trim().replace(/\/+$/, ""),
            managementKey: item.managementKey?.trim() || undefined,
            enabled: item.enabled !== false,
          }));
      }

      if (srcObj.openrouter && typeof srcObj.openrouter === "object") {
        openrouter = {
          id: srcObj.openrouter.id?.trim() || "openrouter",
          apiKey: srcObj.openrouter.apiKey?.trim() || undefined,
          baseUrl: (srcObj.openrouter.baseUrl?.trim() || DEFAULT_OPENROUTER_URL).replace(
            /\/+$/,
            "",
          ),
          enabled: srcObj.openrouter.enabled !== false,
        };
      }

      if (srcObj.deepseek && typeof srcObj.deepseek === "object") {
        deepseek = {
          id: srcObj.deepseek.id?.trim() || "deepseek",
          apiKey: srcObj.deepseek.apiKey?.trim() || undefined,
          baseUrl: (srcObj.deepseek.baseUrl?.trim() || DEFAULT_DEEPSEEK_URL).replace(
            /\/+$/,
            "",
          ),
          enabled: srcObj.deepseek.enabled !== false,
        };
      }
    }
  }

  // Apply env overrides
  const envCpaUrl = env.QVANE_CPA_URL?.trim();
  if (envCpaUrl) {
    const urls = envCpaUrl
      .split(",")
      .map((u) => u.trim().replace(/\/+$/, ""))
      .filter(Boolean);
    if (urls.length > 0) {
      cliproxyapi = urls.map((url, idx) => ({
        id: cliproxyapi[idx]?.id || `cpa-${idx + 1}`,
        url,
        managementKey: cliproxyapi[idx]?.managementKey,
        enabled: true,
      }));
    }
  }

  const envCpaKey = env.QVANE_CPA_KEY?.trim();
  if (envCpaKey) {
    if (cliproxyapi.length === 0) {
      cliproxyapi = [
        {
          id: "cpa-1",
          url: DEFAULT_CPA_URL,
          managementKey: envCpaKey,
          enabled: true,
        },
      ];
    } else {
      cliproxyapi = cliproxyapi.map((entry, idx) =>
        idx === 0 || !entry.managementKey
          ? { ...entry, managementKey: envCpaKey }
          : entry,
      );
    }
  }

  const envOpenRouterKey = env.QVANE_OPENROUTER_KEY?.trim();
  if (envOpenRouterKey) {
    openrouter = {
      id: openrouter?.id || "openrouter",
      apiKey: envOpenRouterKey,
      baseUrl: (
        env.QVANE_OPENROUTER_URL?.trim() ||
        openrouter?.baseUrl ||
        DEFAULT_OPENROUTER_URL
      ).replace(/\/+$/, ""),
      enabled: true,
    };
  }

  const envDeepSeekKey = env.QVANE_DEEPSEEK_KEY?.trim();
  if (envDeepSeekKey) {
    deepseek = {
      id: deepseek?.id || "deepseek",
      apiKey: envDeepSeekKey,
      baseUrl: (
        env.QVANE_DEEPSEEK_URL?.trim() ||
        deepseek?.baseUrl ||
        DEFAULT_DEEPSEEK_URL
      ).replace(/\/+$/, ""),
      enabled: true,
    };
  }

  const envServeToken = env.QVANE_SERVE_TOKEN?.trim();
  if (envServeToken) {
    serveReadOnlyToken = envServeToken;
  }

  const envLiveStatusUrl = env.QVANE_LIVE_STATUS_URL?.trim();
  if (envLiveStatusUrl) {
    liveStatusUrl = envLiveStatusUrl;
  }

  return {
    configVersion: CONFIG_VERSION,
    cooldownSeconds: enforceCooldownFloor(cooldownSeconds),
    warnThresholdPct: normalizeWarnThreshold(warnThresholdPct),
    ...(serveReadOnlyToken ? { serveReadOnlyToken } : {}),
    ...(liveStatusUrl ? { liveStatusUrl } : {}),
    sources: {
      cliproxyapi,
      ...(openrouter ? { openrouter } : {}),
      ...(deepseek ? { deepseek } : {}),
    },
  };
}

export function collectSecrets(
  config: QvaneConfig,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const found = new Set<string>();
  const add = (val: string | undefined): void => {
    const trimmed = val?.trim();
    if (trimmed && trimmed.length >= 3) {
      found.add(trimmed);
    }
  };

  for (const cpa of config.sources.cliproxyapi) {
    add(cpa.managementKey);
  }
  add(config.sources.openrouter?.apiKey);
  add(config.sources.deepseek?.apiKey);
  add(config.serveReadOnlyToken);
  add(env.QVANE_CPA_KEY);
  add(env.QVANE_OPENROUTER_KEY);
  add(env.QVANE_DEEPSEEK_KEY);
  add(env.QVANE_SERVE_TOKEN);

  return [...found];
}

export function createSecretRedactor(secrets: Iterable<string>): (text: string) => string {
  const unique = [...new Set([...secrets].map((s) => s.trim()).filter((s) => s.length >= 3))]
    .sort((a, b) => b.length - a.length);

  return (input: string): string => {
    let out = input;
    for (const secret of unique) {
      if (out.includes(secret)) {
        out = out.split(secret).join("[REDACTED]");
      }
      const encoded = encodeURIComponent(secret);
      if (encoded !== secret && out.includes(encoded)) {
        out = out.split(encoded).join("[REDACTED]");
      }
    }
    // Scrub header-like bearer / management key leaks as defense in depth
    out = out.replace(
      /(Authorization\s*:\s*Bearer\s+)[^\s"',;]+/gi,
      "$1[REDACTED]",
    );
    out = out.replace(
      /(X-Management-Key\s*:\s*)[^\s"',;]+/gi,
      "$1[REDACTED]",
    );
    return out;
  };
}

const PROVIDER_PREFIXES: Record<string, string> = {
  antigravity: "ag",
  codex: "cx",
  openai: "oa",
  claude: "cl",
  anthropic: "cl",
  gemini: "gm",
  google: "gm",
  qwen: "qw",
  kiro: "kr",
  openrouter: "or",
  deepseek: "ds",
  cliproxyapi: "cp",
};

const EMAIL_REGEX = /([a-zA-Z0-9._%+-]+)@([a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/;

function normalizeLabelCandidate(rawLabel: string, provider: string): string {
  const normalizedProvider = provider.trim().toLowerCase();
  let candidate = rawLabel.trim().replace(/\.(json|txt|auth|yaml|yml)$/i, "");
  if (normalizedProvider) {
    const escaped = normalizedProvider.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    candidate = candidate.replace(new RegExp(`^${escaped}[-_]+`, "i"), "");
  }
  return candidate;
}

export function maskLabel(rawLabel: string, provider: string, index: number): string {
  const normalizedProvider = provider.trim().toLowerCase();
  const candidate = normalizeLabelCandidate(rawLabel, provider);

  const emailMatch = EMAIL_REGEX.exec(candidate);
  if (emailMatch) {
    const local = emailMatch[1] ?? "";
    const domain = emailMatch[2] ?? "";
    const firstChar = local.length > 0 ? local[0] : "";
    return `${firstChar}***@${domain}`;
  }

  const prefix =
    PROVIDER_PREFIXES[normalizedProvider] ||
    normalizedProvider.replace(/[^a-z0-9]/g, "").slice(0, 2) ||
    "ac";
  const num = String(index + 1).padStart(2, "0");
  return `${prefix}-${num}`;
}

export function disambiguateAccountLabels(
  accounts: ReadonlyArray<{
    id: string;
    provider: string;
    label: string;
    rawLabel: string;
  }>,
): Map<string, string> {
  const uniqueById = new Map<
    string,
    { id: string; provider: string; label: string; rawLabel: string }
  >();
  for (const acc of accounts) {
    if (!uniqueById.has(acc.id)) {
      uniqueById.set(acc.id, acc);
    }
  }

  const byMasked = new Map<
    string,
    Array<{ id: string; provider: string; label: string; rawLabel: string }>
  >();
  for (const acc of uniqueById.values()) {
    const key = acc.label.toLowerCase();
    const list = byMasked.get(key) ?? [];
    list.push(acc);
    byMasked.set(key, list);
  }

  const resolved = new Map<string, string>();
  for (const group of byMasked.values()) {
    if (group.length <= 1) {
      const only = group[0];
      if (only) {
        resolved.set(only.id, only.label);
      }
      continue;
    }

    const sorted = [...group].sort(
      (a, b) =>
        a.rawLabel.toLowerCase().localeCompare(b.rawLabel.toLowerCase()) ||
        a.id.localeCompare(b.id),
    );
    for (let i = 0; i < sorted.length; i++) {
      const item = sorted[i]!;
      const idx = i + 1;
      const candidate = normalizeLabelCandidate(item.rawLabel, item.provider);
      const emailMatch = EMAIL_REGEX.exec(candidate);
      if (emailMatch) {
        const local = emailMatch[1] ?? "";
        const domain = emailMatch[2] ?? "";
        const prefix = local.slice(0, Math.min(2, local.length));
        resolved.set(item.id, `${prefix}***${idx}@${domain}`);
      } else {
        resolved.set(item.id, `${item.label}-${idx}`);
      }
    }
  }

  return resolved;
}
