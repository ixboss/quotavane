import {
  inspectLockFile,
  isAuthLatched,
  readCache,
  writeCacheAtomic,
  type AuthLatchEntry,
} from "../core/cache.js";
import {
  checkConfigPermissions,
  collectSecrets,
  createDefaultConfig,
  createSecretRedactor,
  getAppPaths,
  loadConfig,
} from "../core/config.js";
import { buildSourcesFromConfig } from "../core/engine.js";
import {
  APP_VERSION,
  EXTERNAL_TIMEOUT_MS,
  LOCAL_TIMEOUT_MS,
  type QuotaSource,
  type QvaneConfig,
} from "../core/types.js";

export interface DoctorIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  fetchImpl?: typeof fetch;
}

export async function runDoctor(io: DoctorIo, ascii: boolean): Promise<number> {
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

  // 3. Lockfile health check (distinguish 0ms dead-PID orphan vs 15s stale vs live)
  const lockInfo = inspectLockFile(paths.lockFile, now());
  if (!lockInfo.exists) {
    io.stdout(`${okMark} Lockfile: clean (no active lock)`);
  } else if (lockInfo.deadPid) {
    hasWarn = true;
    io.stdout(
      `${warnMark} Lockfile: orphaned dead-PID lock (pid=${lockInfo.pid ?? "?"}); auto-reclaims in 0ms on next run`,
    );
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

  // 4. Load config & inspect Anti-30m-Lockout 1-Strike Auth Latch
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
  const cache = readCache(paths.cacheFile);
  const nextLatches: Record<string, AuthLatchEntry> = {
    ...(cache.authLatchBySource ?? {}),
  };

  const activeLatches: Array<{ src: QuotaSource; entry: AuthLatchEntry }> = [];
  const probeSources: QuotaSource[] = [];

  for (const src of sources) {
    const entry =
      src.authKeyHash !== undefined
        ? isAuthLatched(cache, src.id, src.authKeyHash)
        : null;
    if (entry) {
      activeLatches.push({ src, entry });
    } else {
      probeSources.push(src);
    }
  }

  if (activeLatches.length === 0) {
    io.stdout(`${okMark} Auth Latch: clear (no blocked management keys)`);
  } else {
    hasError = true;
    for (const { src, entry } of activeLatches) {
      const ellipsis = ascii ? "..." : "…";
      const dash = ascii ? "-" : "—";
      io.stdout(
        `${errMark} Auth Latch: ACTIVE for ${src.id} (HTTP ${entry.httpStatus} at ${entry.latchedAt}, keyHash=${entry.rejectedKeyHash.slice(0, 12)}${ellipsis}) ${dash} HTTP requests blocked to prevent 30m lockout`,
      );
      io.stdout(
        "    hint: Update QVANE_CPA_KEY or managementKey in config.json to clear the latch.",
      );
    }
  }

  // 5. Probe unlatched configured sources
  if (sources.length === 0) {
    hasWarn = true;
    io.stdout(
      `${warnMark} Sources: none enabled (configure CLIProxyAPI, OpenRouter, or DeepSeek)`,
    );
  } else {
    let latchChanged = false;
    const settled = await Promise.allSettled(
      probeSources.map((src) =>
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
      const src = probeSources[i]!;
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
      if (res.managementAuthRejected) {
        nextLatches[src.id] = {
          rejectedKeyHash: res.managementAuthRejected.keyHash,
          latchedAt: new Date(now()).toISOString(),
          httpStatus: res.managementAuthRejected.httpStatus,
        };
        latchChanged = true;
      } else if (nextLatches[src.id]) {
        delete nextLatches[src.id];
        latchChanged = true;
      }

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

    if (latchChanged) {
      try {
        writeCacheAtomic(paths.cacheFile, {
          ...cache,
          authLatchBySource: nextLatches,
        });
      } catch {
        // Non-fatal in doctor
      }
    }
  }

  return hasError ? 2 : hasWarn ? 1 : 0;
}
