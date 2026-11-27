# QuotaVane Visual & UX Design Contract

## 1. CLI Layout & Typography
- **Adaptive Width**: Read `process.stdout.columns` (fallback `80`).
  - **Narrow (`< 60` cols, e.g., Termius mobile 38 cols)**: Stacked compact lines, max 1 metric + reset per row, zero horizontal wrapping.
  - **Wide (`>= 60` cols, e.g., Kitty desktop 120 cols)**: Aligned fixed-width table with 10-cell progress bar, healthy/total ratio, remaining %, reset countdown, and status badge.
- **No Nerd Fonts Required**: Standard Unicode only (`●` OK, `▲` WARN, `✖` DEAD/ERR, `█`/`░` bar, `─` divider, `↻` reset).
- **Pure ASCII (`--ascii`)**: Strictly `0x20–0x7E` (`[OK]`, `[!]`, `[X]`, `#`/`-` bar, `-` divider, `rst` reset).
- **Statusline (`--statusline`)**: Single line, strictly non-blocking `< 30ms` from cache, appends `~` when stale or uninitialized (`qv --~`).
- **Oneline (`--oneline`)**: Single compact line for tmux, Waybar, and Starship.
- **Honest Unknowns**: Never render `0%` for failed/unparseable readings; show `N/A`, `DEAD`, or `ERR`.

## 2. Semantic Health & Exit Codes
| Health | Meaning | CLI Symbol (Unicode / ASCII) | `--health` Exit |
| --- | --- | --- | --- |
| `ok` | All configured pools healthy (`>= 15%`) | `●` / `[OK]` | `0` |
| `warn` | Any pool `< 15%`, exhausted, or `429` | `▲` / `[!]` | `1` |
| `dead` | Any account `AUTH_DEAD` or auth failure | `✖` / `[X]` | `2` |
| `error` | Unreachable, timeout, 404 disabled, invalid payload | `✖` / `[X]` | `2` |

## 3. Privacy Defaults
- Emails mask to first char + domain (`h***@gmail.com`); opaque IDs mask to provider prefix + index (`ag-01`).
- Unmask only on explicit `--reveal`; secrets are always scrubbed to `[REDACTED]`.

## 4. Mini-PWA Visual Spec (OLED Dark — Future Wave)
- **Canvas**: True OLED black `#000000`; elevated cards `#0D1117` with `1px solid #1E2633` hairline border and `12px` radius.
- **Typography**: System sans headers + tabular monospace (`font-variant-numeric: tabular-nums`) for percentages, balances, and countdowns.
- **Semantic Palette**:
  - Healthy: `#22C55E` (bg tint `rgba(34,197,94,0.12)`)
  - Warn / Rate-Limited: `#F59E0B` (bg tint `rgba(245,158,11,0.12)`)
  - Dead / Error: `#EF4444` (bg tint `rgba(239,68,68,0.12)`)
  - Muted / Unknown: `#94A3B8`
- **Layout**: Mobile-first `375px` single-column card stack, 2-column grid `>= 768px`, pull-to-refresh respecting shared cooldown, zero background polling.
