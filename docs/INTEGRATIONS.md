# QuotaVane (`qvane`) Integrations

Copy-paste 1-minute setup guides for **OpenCode 2**, **Claude Code**, **tmux**, **Waybar**, and **iPhone Control Center Shortcuts over Tailscale**.

> Prerequisite: build/link `qvane` (`npm run build && npm link`) and run `qvane init` once so `~/.config/quotavane/config.json` (`0600`) is configured.

---

## 1. OpenCode 2 (`/quota` Native TUI Plugin)

QuotaVane ships a native OpenCode v2 plugin (`quotavane/plugin` / `quotavane/tui`) that registers `/quota`, `/quota all`, `/quota refresh`, and `/quota reveal`. Output is strictly ephemeral (toast/dialog only) — **zero LLM context injection**.

Add QuotaVane to your OpenCode config (`~/.config/opencode/opencode.json`):

```json
{
  "plugin": ["quotavane/plugin"]
}
```

If using a local checkout instead of a globally linked/installed package, point directly to the built entry:

```json
{
  "plugin": ["/path/to/quotavane/dist/plugin/opencode.js"]
}
```

Usage inside OpenCode 2:

```text
/quota           # Compact pool summary (toast, shared cache)
/quota all       # Per-account breakdown (dialog)
/quota refresh   # Bypass local cooldown (still honors server Retry-After)
/quota reveal    # Unmask emails/labels for this dialog only
```

---

## 2. Claude Code (`statusLine`)

`qvane --statusline` is strictly non-blocking (`<30ms`, reads local cache only, never touches the network, appends `~` when stale).

Add to `~/.claude/settings.json`:

```json
{
  "statusLine": {
    "type": "command",
    "command": "qvane --statusline"
  }
}
```

> Tip: refresh the local cache whenever you run `qvane` in another pane, via tmux (`status-interval 60`), or via OpenCode `/quota`.

---

## 3. tmux

Add to `~/.tmux.conf`:

```tmux
set -g status-interval 60
set -g status-right-length 80
set -g status-right "#(qvane --oneline) | %H:%M"
```

Reload tmux:

```bash
tmux source-file ~/.tmux.conf
```

For terminals without Unicode font coverage, use `qvane --oneline --ascii`.

---

## 4. Waybar

Add a custom module to `~/.config/waybar/config.jsonc`:

```jsonc
{
  "modules-right": ["custom/quotavane", "clock"],
  "custom/quotavane": {
    "exec": "qvane --oneline",
    "interval": 90,
    "tooltip": false,
    "on-click": "qvane --refresh --oneline"
  }
}
```

Need a tooltip with full details? Use `qvane --json` with `jq`:

```jsonc
  "custom/quotavane": {
    "exec": "qvane --json | jq -rc '{text: (.shortText | split(\"\\n\")[0]), tooltip: .shortText, class: .health}'",
    "return-type": "json",
    "interval": 90
  }
```

---

## 5. iPhone Control Center Shortcut & Mini-PWA over Tailscale

QuotaVane includes a hardened, read-only HTTP server (`qvane serve`) serving:
- `GET /` — Single-file `<15 KB` OLED-dark Mini-PWA (zero external assets, zero Service Worker; add to iOS Home Screen from Safari).
- `GET /api/summary.json` — `schemaVersion: 1` JSON containing a 4-line notification-ready `shortText` field.
- `POST /api/refresh` — Cooldown-aware refresh (never bypasses server `Retry-After`).

### Step 1: Start `qvane serve` on your Tailscale interface

Generate a dedicated read-only token (never reuse your CLIProxyAPI management key):

```bash
export QVANE_SERVE_TOKEN="$(openssl rand -hex 24)"
# Optional: store it in ~/.config/quotavane/config.json as "serveReadOnlyToken"
```

Bind strictly to your Tailscale IPv4 address (replace `100.x.y.z` with `tailscale ip -4`):

```bash
qvane serve --host 100.x.y.z --port 29390 --allow-lan
```

Verify from your host:

```bash
curl -sS -H "Authorization: Bearer $QVANE_SERVE_TOKEN" \
  http://100.x.y.z:29390/api/summary.json | jq -r .shortText
```

### Step 2: Create the Apple Shortcut (1-Tap Control Center)

In the iOS **Shortcuts** app, create a new shortcut named **AI Quota**:

1. **Get Contents of URL**
   - URL: `http://100.x.y.z:29390/api/summary.json`
   - Method: `GET`
   - Headers: `Authorization` = `Bearer <your QVANE_SERVE_TOKEN>`
2. **Get Dictionary Value**
   - Key: `shortText` in `Contents of URL`
3. **Show Notification** (or **Show Result**)
   - Body: `Dictionary Value`
   - Title: `QuotaVane`

Swipe down into **iOS Control Center → Edit → Add a Control → Shortcuts → Run Shortcut → AI Quota**.

### Step 3 (Optional): Install the Mobile Mini-PWA

Open `http://100.x.y.z:29390/` in Safari on iPhone, enter your `QVANE_SERVE_TOKEN` once (stored locally in the browser), tap **Share → Add to Home Screen** for an instant OLED-dark quota dashboard.

### Alternative: SSH One-Liner Shortcut (No Server Needed)

If you prefer not to run `qvane serve`, use the Shortcuts **Run Script Over SSH** action against your Tailscale host:

```bash
qvane --json | node -e "const d=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log(d.shortText)"
```
