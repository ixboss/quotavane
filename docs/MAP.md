# QuotaVane (`qvane`) Repository Map

- `src/core/types.ts` — Shared schema (`schemaVersion: 1`, `configVersion: 1`), `QuotaSource` interface, pools, buckets, errors, and health levels.
- `src/core/config.ts` — XDG/AppData config & cache paths, `0600` atomic writer, POSIX permission validator, env overrides, label masking, and secret redaction.
- `src/core/cache.ts` — Atomic `renameSync` cache persistence, `wx` `.lock` file with 15s stale recovery, shared cooldown (`>=60s`), and per-source `Retry-After` persistence.
- `src/core/engine.ts` — `Promise.allSettled` orchestration, local/external timeouts, pool aggregation, `shortText` mobile summary, and non-blocking cache-first statusline reader.
- `src/core/sources/cliproxyapi.ts` — Multi-instance CLIProxyAPI management adapter (`/auth-files`, `/quota/providers`, `/quota/fetch`, fallback `/api-call`, 404 `MANAGEMENT_DISABLED`, isolated account `AUTH_DEAD`).
- `src/core/sources/openrouter.ts` — Official `GET /api/v1/key` adapter normalizing `usage`, `limit`, `limit_remaining`, `limit_reset`.
- `src/core/sources/deepseek.ts` — Official `GET /user/balance` adapter normalizing `is_available` and `balance_infos`.
- `src/cli/render.ts` — Adaptive `<60` col mobile (Termius) and `>=60` col desktop (Kitty) Unicode/ASCII renderers, `--oneline`, and `--statusline`.
- `src/cli/index.ts` — Zero-dependency arg parser, secret-flag guard, `init` wizard, `doctor` diagnostics, `serve` command, `--health` exit codes, and CLI entrypoint.
- `src/plugin/opencode.ts` — OpenCode v2.4.2 native TUI/slash-command plugin (`/quota`, `/quota all`, `/quota refresh`, `/quota reveal`) strictly using ephemeral UI surfaces with zero LLM context injection.
- `src/serve/server.ts` — Pure `node:http` read-only server (`GET /`, `GET /manifest.webmanifest`, `GET /api/summary.json`, `POST /api/refresh`) with `timingSafeEqual` Bearer auth, failed-auth throttling, LAN bind guard, `Cache-Control: no-store`, and graceful shutdown.
- `src/serve/pwa.ts` — Single-file inlined OLED-dark (`#0A0A0C`) mobile Mini-PWA (<15 KB, zero external assets, zero Service Worker) and installable `manifest.webmanifest` generator.
- `tests/*.test.ts` — `node:test` + local `node:http` mock suites covering cache/locks/Retry-After, adapters, security/privacy, CLI flags, renderers, `qvane serve`, and OpenCode v2 plugin.
