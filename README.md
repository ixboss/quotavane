# QuotaVane (`qvane`)

> **Zero-dependency, zero-ban, read-only multi-provider AI quota monitor** for **CLIProxyAPI v8+**, **OpenRouter**, and **DeepSeek** — built for terminals, OpenCode 2, Claude Code, tmux/Waybar, and iPhone over Tailscale.

[![License: MIT](https://img.shields.io/badge/License-MIT-22C55E.svg)](LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22-339933.svg)](package.json)
[![Runtime Dependencies: 0](https://img.shields.io/badge/runtime%20deps-0-0EA5E9.svg)](package.json)

Created by **ixboss** (`Hossam Mohamed Abdo`).

---

## Why QuotaVane?

If you run multi-account AI pools through **CLIProxyAPI** alongside **OpenRouter** and **DeepSeek**, checking remaining headroom shouldn't mean scraping browser cookies, risking 30-minute management lockouts, burning LLM tokens with context injection, or pulling in 200 npm packages.

**QuotaVane (`qvane`)** is a single, read-only companion built strictly on official APIs and Node.js built-ins:

- **Zero runtime npm dependencies** — pure TypeScript compiled to ESM targeting Node.js `>= 22`.
- **Zero-ban, read-only architecture** — never scrapes web sessions, never parses browser cookies, never mutates proxy state, never auto-polls in the background, and never injects anything into your LLM prompt/context.
- **Bottleneck-first 3-level pool view** — groups CLIProxyAPI pools by `Provider → Model Group → Account`, surfaces the real effective headroom (`min(5h, 7d)`), highlights the bottleneck window, and marks the active-draining account/model.
- **Everywhere you work** — adaptive terminal CLI (`<60` col mobile Termius & `>=60` col desktop Kitty, zero Nerd Fonts needed), native **OpenCode 2** `/quota` TUI plugin, non-blocking `<30ms` **Claude Code** `--statusline`, plus an installable `<15 KB` OLED-dark **Mobile Mini-PWA** & **iPhone Shortcut** server (`qvane serve`).

---

## Supported Sources

| Source | Endpoint(s) | What QuotaVane Reads |
| --- | --- | --- |
| **CLIProxyAPI v8+** (multi-instance) | `GET /v0/management/auth-files`, `GET /v0/management/quota/providers`, `POST /v0/management/quota/fetch` (fallback: `POST /v0/management/api-call`) | Per-account health (`OK`, `WARN`, `EXHAUSTED`, `RATE_LIMITED`, `AUTH_DEAD`), 3-level model groups (`Claude`, `Gemini`, `Codex`, etc.), `5h`/`7d` bottleneck windows, soonest resets, and active-draining account |
| **OpenRouter** | `GET /api/v1/key` | Credit `usage`, `limit`, `limit_remaining`, and `limit_reset` |
| **DeepSeek** | `GET /user/balance` | `is_available` and `balance_infos` (`USD`/`CNY` totals — never fabricates a percentage without a cap) |

---

## Quickstart (`qvane init`)

Requires **Node.js `>= 22`**.

```bash
git clone https://github.com/ixboss/quotavane.git
cd quotavane
npm install
npm run build
npm link   # installs `qvane` and `quotavane` globally
```

Run the interactive setup wizard:

```bash
qvane init
```

`qvane init` probes `http://127.0.0.1:8317`, prompts with hidden input for your optional keys, writes a `0600` config file (`~/.config/quotavane/config.json` on Linux/macOS, `%APPDATA%\quotavane\config.json` on Windows), and prints copy-paste snippets.

Verify everything with:

```bash
qvane doctor
qvane
```

---

## CLI Cheat Sheet

```bash
qvane                  # Adaptive pool summary (cache-aware, >=60s cooldown)
qvane --all            # Per-account breakdown grouped by provider & model group
qvane --refresh        # Bypass local cooldown (never bypasses server Retry-After / 429 backoff)
qvane --reveal         # Unmask account emails/labels for this run only
qvane --json           # Machine-readable schemaVersion: 1 JSON (includes shortText)
qvane --oneline        # Compact single-line output for tmux / Waybar / Starship
qvane --statusline     # Strictly non-blocking (<30ms) cache-first line for Claude Code
qvane --health         # Scriptable exit codes: 0=ok, 1=warn (<15% or 429), 2=dead/error
qvane --ascii          # Pure 0x20-0x7E ASCII output (no Unicode symbols)
qvane doctor           # Node version, 0600 permissions, lockfile & source reachability checks
qvane serve            # Start read-only Mini-PWA & iPhone Shortcut HTTP server (127.0.0.1:29390)
```

### Integrations (1-Minute Copy-Paste Guides)

See **[`docs/INTEGRATIONS.md`](docs/INTEGRATIONS.md)** for ready-to-paste configs for:
- **OpenCode 2** (`/quota`, `/quota all`, `/quota refresh`, `/quota reveal`)
- **Claude Code** (`statusLine` via `qvane --statusline`)
- **tmux** (`status-right`)
- **Waybar** (custom JSON/text module)
- **iPhone Control Center Shortcut & Mobile Mini-PWA over Tailscale**

---

## Security & Anti-Lockout Architecture

QuotaVane is engineered defensively so monitoring can never cause outages or leak credentials:

1. **No Secrets on CLI Flags** — Passing `--key`, `--api-key`, `--token`, `--secret`, `-k`, etc. immediately exits with code `2` so secrets never leak into `ps` or shell history. Use environment variables (`QVANE_CPA_KEY`, `QVANE_OPENROUTER_KEY`, `QVANE_DEEPSEEK_KEY`, `QVANE_SERVE_TOKEN`) or the `0600` config file.
2. **Secret-Safe Errors & Redaction** — Configured secrets and auth headers (`Authorization: Bearer ...`, `X-Management-Key: ...`) are scrubbed to `[REDACTED]`. Malformed `config.json` throws a fixed `"Config file is not valid JSON"` message without ever quoting raw file contents.
3. **Privacy-First Masking** — Account emails mask to `h***@gmail.com` and opaque labels mask to `ag-01` everywhere by default (CLI, cache, JSON, Mini-PWA). Unmasking requires explicit `--reveal` (and `--allow-reveal` on `qvane serve`).
4. **1-Strike Management Auth Latch** — On a single `401`/`403` from CLIProxyAPI management endpoints, QuotaVane latches the SHA-256 hash of that rejected key and blocks further HTTP calls until the key actually changes — preventing CLIProxyAPI's 30-minute lockout.
5. **Strict Rate-Limit Circuit Breaker** — Enforces a `>=60s` local cooldown floor, honors server `Retry-After` headers, and applies a `>=60s` (`max(60s, cooldownSeconds)`) fallback backoff when HTTP `429` arrives without `Retry-After`. `--refresh` can never bypass active rate-limit backoff.
6. **Atomic Cache & Lockfile with Safe Dead-PID Reclaim** — Cache writes use atomic `tmp + chmod 0600 + rename`. Concurrent callers coordinate via an exclusive `wx` lockfile; stale/dead-PID locks are reclaimed atomically via `rename → verify → unlink` so a live holder's lock is never deleted.
7. **Hardened `qvane serve` Mini-PWA** — Binds to `127.0.0.1:29390` by default (refuses non-loopback hosts without explicit `--allow-lan`), requires a dedicated `QVANE_SERVE_TOKEN` verified with `crypto.timingSafeEqual`, throttles failed auth attempts per IP, sends `Cache-Control: no-store` + strict CSP, ships in `<15 KB` (~13.7 KB) inline HTML with zero external assets and zero Service Worker.
8. **Fail-Safe OpenCode 2 TUI Plugin** — Renders strictly to ephemeral toast/dialog surfaces (zero LLM context injection) and catches any throwing toast/dialog safely so OpenCode never crashes.

---

## Scope: V1.0 vs V2.0

| Version | Scope |
| --- | --- |
| **V1.0 (Shipped)** | Zero-dependency Node 22+ CLI (`qvane`), multi-instance CLIProxyAPI v8+ (3-level model groups, bottleneck-first `min(5h, 7d)`, active-draining indicator), OpenRouter & DeepSeek adapters, adaptive mobile/desktop + ASCII + JSON + `--oneline` + `<30ms` `--statusline` + `--health`, `init` & `doctor`, atomic cache/lockfile, 1-strike auth latch, native OpenCode 2 `/quota` TUI plugin, hardened `<15 KB` OLED-dark `qvane serve` Mini-PWA + iPhone Shortcuts (`shortText`). |
| **V2.0 (Planned)** | Additional official read-only provider balance adapters (e.g., Anthropic/OpenAI org billing APIs where official read-only keys exist), optional per-pool custom warn thresholds, and historical local burn-rate trend sparklines (strictly derived from local cache snapshots, still zero background daemons). |

---

## Documentation

- [`docs/INTEGRATIONS.md`](docs/INTEGRATIONS.md) — 1-minute copy-paste setup for OpenCode 2, Claude Code, tmux, Waybar, and iPhone Shortcuts over Tailscale.
- [`docs/DESIGN.md`](docs/DESIGN.md) — Adaptive terminal layout, semantic health exit codes, and OLED Mini-PWA design contract.
- [`docs/MAP.md`](docs/MAP.md) — Source tree and module responsibilities.

## Development & Tests

```bash
npm run build && npm test
```

## License

[MIT](LICENSE) © 2026 Hossam Mohamed Abdo (ixboss)
