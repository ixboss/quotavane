import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  DEFAULT_COOLDOWN_SECONDS,
  MIN_COOLDOWN_SECONDS,
  STALE_LOCK_MS,
  type QuotaSnapshot,
} from "./types.js";

export interface CacheEnvelope {
  cacheVersion: 1;
  snapshot: QuotaSnapshot | null;
  rawLabels: Record<string, string>;
  retryAfterBySource: Record<string, number>;
}

export interface LockPayload {
  pid: number;
  createdAt: number;
  token: string;
}

export interface LockHandle {
  lockPath: string;
  reclaimedStale: boolean;
  release(): void;
}

export interface AcquireLockOptions {
  now?: () => number;
  staleMs?: number;
  waitTimeoutMs?: number;
  retryDelayMs?: number;
}

export function createEmptyCache(): CacheEnvelope {
  return {
    cacheVersion: 1,
    snapshot: null,
    rawLabels: {},
    retryAfterBySource: {},
  };
}

export function readCache(cacheFile: string): CacheEnvelope {
  try {
    if (!fs.existsSync(cacheFile)) {
      return createEmptyCache();
    }
    const raw = fs.readFileSync(cacheFile, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return createEmptyCache();
    }
    const rec = parsed as Record<string, unknown>;
    const rawLabels: Record<string, string> = {};
    if (rec.rawLabels && typeof rec.rawLabels === "object" && !Array.isArray(rec.rawLabels)) {
      for (const [k, v] of Object.entries(rec.rawLabels as Record<string, unknown>)) {
        if (typeof v === "string") {
          rawLabels[k] = v;
        }
      }
    }
    const retryAfterBySource: Record<string, number> = {};
    if (
      rec.retryAfterBySource &&
      typeof rec.retryAfterBySource === "object" &&
      !Array.isArray(rec.retryAfterBySource)
    ) {
      for (const [k, v] of Object.entries(
        rec.retryAfterBySource as Record<string, unknown>,
      )) {
        if (typeof v === "number" && Number.isFinite(v)) {
          retryAfterBySource[k] = v;
        }
      }
    }
    const snapshot =
      rec.snapshot &&
      typeof rec.snapshot === "object" &&
      !Array.isArray(rec.snapshot) &&
      (rec.snapshot as Record<string, unknown>).schemaVersion === 1
        ? (rec.snapshot as QuotaSnapshot)
        : null;

    return {
      cacheVersion: 1,
      snapshot,
      rawLabels,
      retryAfterBySource,
    };
  } catch {
    return createEmptyCache();
  }
}

export function writeCacheAtomic(cacheFile: string, envelope: CacheEnvelope): void {
  const dir = path.dirname(cacheFile);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const tmpPath = `${cacheFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  const payload = JSON.stringify(envelope);

  try {
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") {
      fs.chmodSync(tmpPath, 0o600);
    }
    fs.renameSync(tmpPath, cacheFile);
  } catch (err) {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

export function isWithinCooldown(
  snapshot: QuotaSnapshot | null,
  cooldownSeconds: number,
  nowMs: number,
): boolean {
  if (!snapshot?.fetchedAt) {
    return false;
  }
  const fetchedMs = Date.parse(snapshot.fetchedAt);
  if (!Number.isFinite(fetchedMs)) {
    return false;
  }
  const effectiveSeconds = Math.max(
    MIN_COOLDOWN_SECONDS,
    Number.isFinite(cooldownSeconds) && cooldownSeconds > 0
      ? Math.floor(cooldownSeconds)
      : DEFAULT_COOLDOWN_SECONDS,
  );
  const elapsedMs = nowMs - fetchedMs;
  return elapsedMs >= 0 && elapsedMs < effectiveSeconds * 1000;
}

export function parseRetryAfter(
  headerValue: string | null | undefined,
  nowMs: number,
): number | null {
  if (!headerValue) {
    return null;
  }
  const trimmed = headerValue.trim();
  if (trimmed === "") {
    return null;
  }
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (!Number.isFinite(seconds) || seconds < 0) {
      return null;
    }
    return nowMs + seconds * 1000;
  }
  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return parsedDate;
  }
  return null;
}

export function inspectLockFile(
  lockPath: string,
  nowMs: number = Date.now(),
  staleMs: number = STALE_LOCK_MS,
): {
  exists: boolean;
  stale: boolean;
  pid: number | null;
  ageMs: number | null;
} {
  if (!fs.existsSync(lockPath)) {
    return { exists: false, stale: false, pid: null, ageMs: null };
  }

  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<LockPayload>;
    if (typeof parsed.createdAt === "number" && Number.isFinite(parsed.createdAt)) {
      const ageMs = Math.max(0, nowMs - parsed.createdAt);
      return {
        exists: true,
        stale: ageMs >= staleMs,
        pid: typeof parsed.pid === "number" ? parsed.pid : null,
        ageMs,
      };
    }
  } catch {
    // Fall back to mtime check for corrupt/partial lock files
  }

  try {
    const stat = fs.statSync(lockPath);
    const ageMs = Math.max(0, nowMs - stat.mtimeMs);
    return {
      exists: true,
      stale: ageMs >= staleMs,
      pid: null,
      ageMs,
    };
  } catch {
    return { exists: false, stale: false, pid: null, ageMs: null };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function acquireLock(
  lockPath: string,
  options?: AcquireLockOptions,
): Promise<LockHandle | null> {
  const now = options?.now ?? Date.now;
  const staleMs = options?.staleMs ?? STALE_LOCK_MS;
  const waitTimeoutMs = options?.waitTimeoutMs ?? 3_000;
  const retryDelayMs = options?.retryDelayMs ?? 25;

  const dir = path.dirname(lockPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const startRealMs = Date.now();
  const token = crypto.randomBytes(8).toString("hex");
  let reclaimedStale = false;

  while (true) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        const payload: LockPayload = {
          pid: process.pid,
          createdAt: now(),
          token,
        };
        fs.writeFileSync(fd, JSON.stringify(payload), "utf8");
      } finally {
        fs.closeSync(fd);
      }

      let released = false;
      return {
        lockPath,
        reclaimedStale,
        release(): void {
          if (released) {
            return;
          }
          released = true;
          try {
            const current = fs.readFileSync(lockPath, "utf8");
            const parsed = JSON.parse(current) as Partial<LockPayload>;
            if (parsed.token === token) {
              fs.unlinkSync(lockPath);
            }
          } catch {
            // Lock already gone or replaced
          }
        },
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        throw err;
      }

      const info = inspectLockFile(lockPath, now(), staleMs);
      if (info.exists && info.stale) {
        try {
          fs.unlinkSync(lockPath);
          reclaimedStale = true;
        } catch {
          // Another process reclaimed it concurrently
        }
        continue;
      }

      if (Date.now() - startRealMs >= waitTimeoutMs) {
        return null;
      }
      await sleep(retryDelayMs);
    }
  }
}
