import * as crypto from "node:crypto";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { readCache } from "../core/cache.js";
import {
  collectSecrets,
  createSecretRedactor,
  getAppPaths,
  loadConfig,
} from "../core/config.js";
import { getQuotaSnapshot } from "../core/engine.js";
import {
  DEFAULT_SERVE_HOST,
  DEFAULT_SERVE_PORT,
  type QuotaSnapshot,
  type QuotaSource,
  type QvaneConfig,
} from "../core/types.js";
import { renderManifestJson, renderPwaHtml } from "./pwa.js";

export interface ServeOptions {
  host?: string;
  port?: number;
  allowLan?: boolean;
  allowReveal?: boolean;
  token?: string;
  config?: QvaneConfig;
  configFile?: string;
  cacheFile?: string;
  lockFile?: string;
  env?: NodeJS.ProcessEnv;
  sources?: QuotaSource[];
  now?: () => number;
  fetchImpl?: typeof fetch;
  maxAuthFailures?: number;
  authWindowMs?: number;
  registerSignals?: boolean;
}

export interface ServeHandle {
  server: http.Server;
  host: string;
  port: number;
  url: string;
  close(): Promise<void>;
}

const MAX_TRACKED_IPS = 1024;
const DEFAULT_MAX_AUTH_FAILURES = 10;
const DEFAULT_AUTH_WINDOW_MS = 60_000;
const MAX_REQUEST_BODY_BYTES = 4096;

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1" ||
    normalized === "[::1]"
  );
}

function sha256Digest(value: string): Buffer {
  return crypto.createHash("sha256").update(value, "utf8").digest();
}

export function verifyBearerToken(
  headerValue: string | undefined,
  expectedToken: string,
): boolean {
  if (!headerValue || !expectedToken) {
    return false;
  }
  const match = /^Bearer\s+(\S+)$/i.exec(headerValue.trim());
  if (!match || !match[1]) {
    return false;
  }
  const provided = match[1];
  const expectedBuf = sha256Digest(expectedToken);
  const providedBuf = sha256Digest(provided);
  return crypto.timingSafeEqual(expectedBuf, providedBuf);
}

class AuthFailureLimiter {
  private readonly failuresByIp = new Map<string, number[]>();
  private readonly maxFailures: number;
  private readonly windowMs: number;

  constructor(maxFailures: number, windowMs: number) {
    this.maxFailures = maxFailures;
    this.windowMs = windowMs;
  }

  private prune(ip: string, nowMs: number): number[] {
    const existing = this.failuresByIp.get(ip);
    if (!existing) {
      return [];
    }
    const cutoff = nowMs - this.windowMs;
    const recent = existing.filter((ts) => ts > cutoff);
    if (recent.length === 0) {
      this.failuresByIp.delete(ip);
    } else {
      this.failuresByIp.set(ip, recent);
    }
    return recent;
  }

  checkBlocked(ip: string, nowMs: number): { blocked: boolean; retryAfterSec: number } {
    const recent = this.prune(ip, nowMs);
    if (recent.length < this.maxFailures) {
      return { blocked: false, retryAfterSec: 0 };
    }
    const oldest = recent[0] ?? nowMs;
    const retryAfterMs = Math.max(1000, oldest + this.windowMs - nowMs);
    return {
      blocked: true,
      retryAfterSec: Math.ceil(retryAfterMs / 1000),
    };
  }

  recordFailure(ip: string, nowMs: number): void {
    const recent = this.prune(ip, nowMs);
    recent.push(nowMs);
    this.failuresByIp.delete(ip);
    this.failuresByIp.set(ip, recent);
    if (this.failuresByIp.size > MAX_TRACKED_IPS) {
      const oldestKey = this.failuresByIp.keys().next().value;
      if (oldestKey !== undefined) {
        this.failuresByIp.delete(oldestKey);
      }
    }
  }
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  });
  res.end(payload);
}

function computeCooldownRemainingSec(
  snapshot: QuotaSnapshot,
  cooldownSeconds: number,
  cacheFile: string,
  nowMs: number,
): number {
  let remainingSec = 0;

  const fetchedMs = Date.parse(snapshot.fetchedAt);
  if (Number.isFinite(fetchedMs)) {
    const localRemMs = fetchedMs + cooldownSeconds * 1000 - nowMs;
    if (localRemMs > 0) {
      remainingSec = Math.max(remainingSec, Math.ceil(localRemMs / 1000));
    }
  }

  const envelope = readCache(cacheFile);
  for (const deadline of Object.values(envelope.retryAfterBySource)) {
    if (deadline > nowMs) {
      remainingSec = Math.max(remainingSec, Math.ceil((deadline - nowMs) / 1000));
    }
  }

  return remainingSec;
}

function drainRequestBody(req: http.IncomingMessage): Promise<void> {
  return new Promise((resolve) => {
    let seen = 0;
    req.on("data", (chunk: Buffer) => {
      seen += chunk.length;
      if (seen > MAX_REQUEST_BODY_BYTES) {
        req.resume();
      }
    });
    req.on("end", () => resolve());
    req.on("error", () => resolve());
  });
}

function formatHostForUrl(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

export async function startServeServer(
  options?: ServeOptions,
): Promise<ServeHandle> {
  const env = options?.env ?? process.env;
  const now = options?.now ?? Date.now;
  const host = (options?.host ?? DEFAULT_SERVE_HOST).trim();
  const port = options?.port ?? DEFAULT_SERVE_PORT;
  const allowLan = Boolean(options?.allowLan);
  const allowReveal = Boolean(options?.allowReveal);

  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`Invalid port: ${String(port)} (expected integer 0-65535).`);
  }

  if (!isLoopbackHost(host) && !allowLan) {
    throw new Error(
      `Security error: refusing to bind to non-loopback host "${host}" without --allow-lan.`,
    );
  }

  const paths = getAppPaths(env);
  const configFile = options?.configFile ?? paths.configFile;
  const cacheFile = options?.cacheFile ?? paths.cacheFile;
  const lockFile = options?.lockFile ?? paths.lockFile;

  const config = options?.config ?? loadConfig({ configFile, env });
  const serveToken = (
    options?.token ??
    env.QVANE_SERVE_TOKEN ??
    config.serveReadOnlyToken ??
    ""
  ).trim();

  if (!serveToken) {
    throw new Error(
      `Missing read-only serve token. Set QVANE_SERVE_TOKEN or add "serveReadOnlyToken" to ${configFile} (never reuse your CLIProxyAPI management key).`,
    );
  }

  const redact = createSecretRedactor([
    ...collectSecrets(config, env),
    serveToken,
  ]);
  const limiter = new AuthFailureLimiter(
    options?.maxAuthFailures ?? DEFAULT_MAX_AUTH_FAILURES,
    options?.authWindowMs ?? DEFAULT_AUTH_WINDOW_MS,
  );

  const pwaHtml = renderPwaHtml();
  const manifestJson = renderManifestJson();

  const server = http.createServer((req, res) => {
    void (async () => {
      const method = (req.method ?? "GET").toUpperCase();
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      } catch {
        sendJson(res, 400, { error: "Bad Request" });
        return;
      }

      const pathname = parsedUrl.pathname;

      if (pathname === "/") {
        if (method !== "GET") {
          sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET" });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Referrer-Policy": "no-referrer",
          "X-Frame-Options": "DENY",
          "Content-Security-Policy":
            "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; connect-src 'self'; manifest-src 'self'",
        });
        res.end(pwaHtml);
        return;
      }

      if (pathname === "/manifest.webmanifest") {
        if (method !== "GET") {
          sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET" });
          return;
        }
        res.writeHead(200, {
          "Content-Type": "application/manifest+json; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        });
        res.end(manifestJson);
        return;
      }

      if (pathname === "/api/summary.json" || pathname === "/api/refresh") {
        if (pathname === "/api/summary.json" && method !== "GET") {
          sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "GET" });
          return;
        }
        if (pathname === "/api/refresh" && method !== "POST") {
          sendJson(res, 405, { error: "Method Not Allowed" }, { Allow: "POST" });
          return;
        }

        const clientIp = req.socket.remoteAddress || "unknown";
        const nowMs = now();
        const block = limiter.checkBlocked(clientIp, nowMs);
        if (block.blocked) {
          sendJson(
            res,
            429,
            { error: "Too many failed authentication attempts. Try again later." },
            { "Retry-After": String(block.retryAfterSec) },
          );
          return;
        }

        const authHeader =
          typeof req.headers.authorization === "string"
            ? req.headers.authorization
            : undefined;
        if (!verifyBearerToken(authHeader, serveToken)) {
          limiter.recordFailure(clientIp, nowMs);
          sendJson(
            res,
            401,
            { error: "Unauthorized" },
            { "WWW-Authenticate": 'Bearer realm="quotavane"' },
          );
          return;
        }

        if (method === "POST") {
          await drainRequestBody(req);
        }

        try {
          const revealParam = parsedUrl.searchParams.get("reveal");
          const wantReveal =
            allowReveal && (revealParam === "1" || revealParam === "true");

          const snapshot = await getQuotaSnapshot({
            config,
            configFile,
            cacheFile,
            lockFile,
            env,
            sources: options?.sources,
            // Cooldown-aware: respects local cooldown AND never bypasses server Retry-After
            refresh: false,
            reveal: pathname === "/api/summary.json" ? wantReveal : false,
            now,
            fetchImpl: options?.fetchImpl,
          });

          const cooldownRemaining = computeCooldownRemainingSec(
            snapshot,
            config.cooldownSeconds,
            cacheFile,
            now(),
          );

          sendJson(res, 200, snapshot, {
            "X-Qvane-Cooldown-Seconds": String(config.cooldownSeconds),
            "X-Qvane-Cooldown-Remaining": String(cooldownRemaining),
          });
        } catch (err) {
          const msg = redact(err instanceof Error ? err.message : String(err));
          sendJson(res, 500, { error: msg });
        }
        return;
      }

      sendJson(res, 404, { error: "Not Found" });
    })();
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

  const address = server.address() as AddressInfo;
  const boundPort = address.port;
  const boundHost = address.address || host;
  const url = `http://${formatHostForUrl(boundHost)}:${boundPort}`;

  let closed = false;
  let onSignal: (() => void) | undefined;

  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;
    if (onSignal) {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      onSignal = undefined;
    }
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      if (typeof server.closeIdleConnections === "function") {
        server.closeIdleConnections();
      }
    });
  };

  if (options?.registerSignals) {
    onSignal = () => {
      void close();
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
  }

  return {
    server,
    host: boundHost,
    port: boundPort,
    url,
    close,
  };
}
