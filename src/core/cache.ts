import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  DEFAULT_COOLDOWN_SECONDS,
  MIN_COOLDOWN_SECONDS,
  STALE_LOCK_MS,
  type QuotaSnapshot,
} from "./types.js";

export interface AuthLatchEntry {
  rejectedKeyHash: string;
  latchedAt: string;
  httpStatus: number;
}

export interface BurnBaselineEntry {
  pct: number;
  atMs: number;
}

export interface CacheEnvelope {
  cacheVersion: 1;
  snapshot: QuotaSnapshot | null;
  rawLabels: Record<string, string>;
  retryAfterBySource: Record<string, number>;
  authLatchBySource?: Record<string, AuthLatchEntry>;
  burnBaselines?: Record<string, BurnBaselineEntry>;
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

export function hashManagementKey(key: string | undefined): string {
  return crypto
    .createHash("sha256")
    .update(key?.trim() ?? "", "utf8")
    .digest("hex");
}

export function isAuthLatched(
  envelope: CacheEnvelope,
  sourceId: string,
  currentKeyHash: string,
): AuthLatchEntry | null {
  const entry = envelope.authLatchBySource?.[sourceId];
  if (!entry) {
    return null;
  }
  return entry.rejectedKeyHash === currentKeyHash ? entry : null;
}

export function createEmptyCache(): CacheEnvelope {
  return {
    cacheVersion: 1,
    snapshot: null,
    rawLabels: {},
    retryAfterBySource: {},
    authLatchBySource: {},
    burnBaselines: {},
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
    const authLatchBySource: Record<string, AuthLatchEntry> = {};
    if (
      rec.authLatchBySource &&
      typeof rec.authLatchBySource === "object" &&
      !Array.isArray(rec.authLatchBySource)
    ) {
      for (const [k, v] of Object.entries(
        rec.authLatchBySource as Record<string, unknown>,
      )) {
        if (v && typeof v === "object" && !Array.isArray(v)) {
          const entry = v as Record<string, unknown>;
          if (
            typeof entry.rejectedKeyHash === "string" &&
            entry.rejectedKeyHash.length > 0 &&
            typeof entry.latchedAt === "string" &&
            typeof entry.httpStatus === "number" &&
            Number.isFinite(entry.httpStatus)
          ) {
            authLatchBySource[k] = {
              rejectedKeyHash: entry.rejectedKeyHash,
              latchedAt: entry.latchedAt,
              httpStatus: entry.httpStatus,
            };
          }
        }
      }
    }
    const burnBaselines: Record<string, BurnBaselineEntry> = {};
    if (
      rec.burnBaselines &&
      typeof rec.burnBaselines === "object" &&
      !Array.isArray(rec.burnBaselines)
    ) {
      for (const [k, v] of Object.entries(
        rec.burnBaselines as Record<string, unknown>,
      )) {
        if (v && typeof v === "object" && !Array.isArray(v)) {
          const entry = v as Record<string, unknown>;
          if (
            typeof entry.pct === "number" &&
            Number.isFinite(entry.pct) &&
            typeof entry.atMs === "number" &&
            Number.isFinite(entry.atMs)
          ) {
            burnBaselines[k] = { pct: entry.pct, atMs: entry.atMs };
          }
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
      authLatchBySource,
      burnBaselines,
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

export function resolveRateLimitRetryMs(
  headerValue: string | null | undefined,
  nowMs: number,
  cooldownSeconds?: number,
): number {
  const parsed = parseRetryAfter(headerValue, nowMs);
  if (parsed !== null && parsed > nowMs) {
    return parsed;
  }
  const cooldownMs =
    typeof cooldownSeconds === "number" &&
    Number.isFinite(cooldownSeconds) &&
    cooldownSeconds > 0
      ? Math.floor(cooldownSeconds) * 1000
      : 0;
  return nowMs + Math.max(MIN_COOLDOWN_SECONDS * 1000, cooldownMs);
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") {
      return false;
    }
    // EPERM means the process exists (owned by another user); treat as alive
    return true;
  }
}

export function inspectLockFile(
  lockPath: string,
  nowMs: number = Date.now(),
  staleMs: number = STALE_LOCK_MS,
): {
  exists: boolean;
  stale: boolean;
  deadPid: boolean;
  pid: number | null;
  ageMs: number | null;
} {
  if (!fs.existsSync(lockPath)) {
    return { exists: false, stale: false, deadPid: false, pid: null, ageMs: null };
  }

  try {
    const raw = fs.readFileSync(lockPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<LockPayload>;
    if (typeof parsed.createdAt === "number" && Number.isFinite(parsed.createdAt)) {
      const ageMs = Math.max(0, nowMs - parsed.createdAt);
      const pid = typeof parsed.pid === "number" && Number.isInteger(parsed.pid) ? parsed.pid : null;
      const deadPid = pid !== null && !isProcessAlive(pid);
      return {
        exists: true,
        stale: deadPid || ageMs >= staleMs,
        deadPid,
        pid,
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
      deadPid: false,
      pid: null,
      ageMs,
    };
  } catch {
    return { exists: false, stale: false, deadPid: false, pid: null, ageMs: null };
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
      if (!info.exists) {
        if (Date.now() - startRealMs >= waitTimeoutMs) {
          return null;
        }
        continue;
      }
      if (info.deadPid || info.stale) {
        const reclaimToken = crypto.randomBytes(6).toString("hex");
        const reclaimPath = `${lockPath}.reclaim.${reclaimToken}`;
        let renamed = false;
        try {
          fs.renameSync(lockPath, reclaimPath);
          renamed = true;
        } catch {
          // Another process reclaimed or removed it concurrently
        }

        if (!renamed) {
          continue;
        }

        const verified = inspectLockFile(reclaimPath, now(), staleMs);
        if (!verified.exists || verified.deadPid || verified.stale) {
          try {
            fs.unlinkSync(reclaimPath);
          } catch {
            // Already removed
          }
          reclaimedStale = true;
          continue;
        }

        // Race: a live holder replaced lockPath before renameSync; restore safely
        try {
          fs.linkSync(reclaimPath, lockPath);
          fs.unlinkSync(reclaimPath);
        } catch {
          try {
            if (!fs.existsSync(lockPath)) {
              fs.renameSync(reclaimPath, lockPath);
            } else {
              fs.unlinkSync(reclaimPath);
            }
          } catch {
            // Best-effort cleanup
          }
        }
      }

      if (Date.now() - startRealMs >= waitTimeoutMs) {
        return null;
      }
      await sleep(retryDelayMs);
    }
  }
}
