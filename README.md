<div align="center">

<img src="assets/logo.svg" alt="QuotaVane Logo" width="88" height="88" />

# QuotaVane (`qvane`)

**Zero-dependency, read-only multi-provider AI quota monitor for CLIProxyAPI v8+, OpenRouter, DeepSeek, OpenCode 2, Claude Code, and iPhone.**

[![Status: v1.0.1](https://img.shields.io/badge/status-v1.0.1%20stable-00E5FF.svg?style=flat-square&labelColor=05070B)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-8B5CF6.svg?style=flat-square&labelColor=05070B)](LICENSE)
[![Node.js >= 22](https://img.shields.io/badge/node-%3E%3D22-00E5FF.svg?style=flat-square&labelColor=05070B)](package.json)
[![Runtime Deps: 0](https://img.shields.io/badge/runtime%20deps-0-8B5CF6.svg?style=flat-square&labelColor=05070B)](package.json)

[Live Project Page](https://ixboss.vercel.app/?project=quotavane) · [Integrations Guide](docs/INTEGRATIONS.md) · [Design Contract](docs/DESIGN.md)

<img src="assets/social-preview.svg" alt="QuotaVane Social Preview" width="760" />

</div>

---

## Install in 5 Seconds

Requires **Node.js `>= 22`**.

```bash
npm i -g github:ixboss/quotavane
```

### Quick Start

```bash
qvane init               # Interactive setup (writes 0600 config.json)
qvane                    # Adaptive terminal quota dashboard
qvane serve              # Launch <=16 KB OLED Mini-PWA & iPhone Shortcut server
qvane install opencode   # Enable native OpenCode 2 `/quota` TUI command
```

In **OpenCode 2**, run `/quota`, `/quota all`, `/quota refresh`, or `/quota reveal` (zero LLM context injection).

---

## Why QuotaVane?

- **Zero runtime npm dependencies** — Pure TypeScript compiled to ESM on Node.js `>= 22` built-ins.
- **Zero Docker, zero database, zero background daemons** — Single atomic `0600` JSON cache with `wx` lockfile coordination and dead-PID reclaim.
- **100% read-only with anti-ban circuit breakers** — Skips `disabled: true` accounts, staggers upstream calls (max concurrency `2`, `250–600ms` jitter), latches on first management `401`/`403` to prevent 30-minute lockouts, and strictly honors `Retry-After` / `>=60s` backoff on HTTP `429`.
- **<=16 KB OLED Mini-PWA with 0 Service Worker** — Raw inline HTML/CSS/JS with zero external CDNs/fonts, iPhone Dynamic Island & home-indicator safe-area clearance, and 1-tap `shortText` copy for iPhone Shortcuts.
- **Bottleneck-first 3-level pool view** — Groups `Provider → Model Group → Account`, surfaces effective headroom `min(5h, 7d)`, highlights the bottleneck window, and adapts from `<60`-col mobile Termius to desktop terminals without Nerd Fonts.

---

## Supported Sources

| Source | Endpoint(s) | What QuotaVane Reads |
| --- | --- | --- |
| **CLIProxyAPI v8+** (multi-instance) | `GET /v0/management/auth-files`, `GET /v0/management/quota/providers`, `POST /v0/management/quota/fetch` (fallback: `POST /v0/management/api-call`) | Per-account health (`OK`, `WARN`, `EXHAUSTED`, `RATE_LIMITED`, `AUTH_DEAD`), 3-level model groups (`Gemini`, `Claude & GPT`, `Codex`), `5h`/`7d` bottleneck windows, resets, cooldowns, and active-draining accounts |
| **OpenRouter** | `GET /api/v1/key` | Credit `usage`, `limit`, `limit_remaining`, and `limit_reset` |
| **DeepSeek** | `GET /user/balance` | `is_available` and `balance_infos` (`USD`/`CNY` totals — never fabricates percentages without a cap) |

---

## Example CLI Output

Desktop (`qvane`, ANSI colored on TTY, respects `NO_COLOR` / `--no-color`):

```text
QuotaVane ▲ 6/6 OK · 1 LOW · live · Routing: round-robin (sticky 1h)
Pool Avg: Gemini 88% · Claude & GPT 72%

▶ al***1@example.com  RECENT (12 req/10m)  ● OK
  Gemini Models  7d █████████░  86% (5d16h) │ 5h ██████████ 100%
  Claude & GPT   7d █████░░░░░  50% (5d17h) │ 5h ██████████ 100%
  ⏳ Cooldown: gemini-4-neon (18m)

  al***2@example.com  ▲ EXHAUSTED
  Gemini Models  7d ██████████ 100% (5d16h) │ 5h ██████████ 100%
  Claude & GPT   7d ░░░░░░░░░░   0% (2d4h)  │ 5h ██████████ 100%
```

Mobile / Termius 40-col (`qvane --compact`, strictly `<=42` visible chars/line):

```text
QuotaVane ▲ 6/6 OK · 1 LOW · live
Route: round-robin · sticky 1h
Avg: Gemini 88% · Claude & GPT 72%
▶ al***1@example.com RECENT(12) ●
  Gemini ████░ 7d:86% 5d16h · 5h:100%
  Claude ███░░ 7d:50% 5d17h · 5h:100%
```

---

## CLI Cheat Sheet

```bash
qvane                      # Adaptive pool summary (cache-aware, >=60s cooldown)
qvane --all                # Detailed per-account cards (with 1h request counts)
qvane --compact            # Narrow <=42-col cards with 5-block mini-bars for Termius
qvane --refresh            # Bypass local cooldown (never bypasses server Retry-After / 429)
qvane --reveal             # Unmask account emails/labels for this run only
qvane --json               # Machine-readable schemaVersion: 1 JSON (shortText + burn deltas)
qvane --oneline            # Compact single-line output for tmux / Waybar / Starship
qvane --statusline         # Strictly non-blocking (<30ms) cache-first line for Claude Code
qvane --health             # Scriptable exit codes: 0=ok, 1=warn (<15% or 429), 2=dead/error
qvane --ascii              # Pure 0x20-0x7E ASCII output (no Unicode symbols)
qvane --no-color           # Disable ANSI colors (also respects NO_COLOR env var)
qvane doctor               # Node version, 0600 permissions, lockfile & source reachability
qvane serve                # Start read-only Mini-PWA & iPhone Shortcut server (127.0.0.1:29390)
qvane install opencode     # Write/update ~/.config/opencode/plugins/quotavane.js shim
qvane install systemd      # Generate hardened ~/.config/systemd/user/quotavane-serve.service
```

See **[`docs/INTEGRATIONS.md`](docs/INTEGRATIONS.md)** for 1-minute copy-paste setups for **OpenCode 2**, **Claude Code**, **tmux**, **Waybar**, and **iPhone Shortcuts over Tailscale**.

---

## Scope & Security Guarantees

QuotaVane is strictly read-only and engineered so monitoring can never leak credentials or trigger provider bans:

1. **Zero Chat, OAuth, or Usage-Queue Calls** — QuotaVane never sends chat/inference completions, never reads/refreshes OAuth tokens or browser cookies, never mutates proxy state, and **never calls `/v0/management/usage-queue`**.
2. **`0600` Config & Atomic Cache** — `config.json` and cache snapshots are written atomically (`tmp + chmod 0600 + rename`) and checked by `qvane doctor`. Secrets passed on CLI flags (`--key`, `--token`, etc.) fail immediately with exit code `2`.
3. **`timingSafeEqual` Bearer Auth on `qvane serve`** — Binds to `127.0.0.1:29390` by default (refuses non-loopback hosts without `--allow-lan`), requires a dedicated `QVANE_SERVE_TOKEN` verified via `crypto.timingSafeEqual` (never accepts your management key), throttles failed auth per IP, and sets `Cache-Control: no-store` + strict CSP.
4. **Secret-Safe Redaction & Privacy Masking** — Auth headers and configured keys are scrubbed to `[REDACTED]`; malformed JSON never quotes raw file contents; emails mask to `a***@example.com` everywhere unless `--reveal` (and `--allow-reveal` on `serve`) is explicitly enabled.
5. **1-Strike Auth Latch & Rate-Limit Circuit Breaker** — Latches the SHA-256 hash of a rejected management key on a single `401`/`403` to prevent CLIProxyAPI 30-minute lockouts; enforces `>=60s` local cooldown and non-bypassable `Retry-After` / `429` backoff.
6. **Zero LLM Context Injection** — The OpenCode 2 plugin renders strictly to ephemeral toast/dialog surfaces and catches UI errors fail-safely.

### Roadmap

| Version | Scope |
| --- | --- |
| **V1.0.x (Shipped)** | Zero-dep Node 22+ CLI (`qvane`), multi-instance CLIProxyAPI v8+, OpenRouter & DeepSeek adapters, adaptive terminal + ASCII + JSON + `<30ms` `--statusline` + `--health`, `init`/`doctor`/`install`, atomic cache/lockfile, 1-strike auth latch, native OpenCode 2 `/quota` plugin, hardened `<=16 KB` OLED `qvane serve` Mini-PWA. |
| **V2.0 (Planned)** | Additional official read-only provider balance adapters, per-pool custom warn thresholds, and local cache-derived burn-rate sparklines (still zero background daemons). |

---

## Development & Tests

```bash
npm run build && npm test
```

## License

[MIT](LICENSE) © 2026 Hossam Mohamed Abdo ([ixboss](https://ixboss.vercel.app/?project=quotavane))
