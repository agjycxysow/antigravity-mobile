# Antigravity Mobile

A local ACP gateway, mobile PWA, and unified CLI for **Google Antigravity** on macOS and Linux. Version 0.4.0 ships as a single Go binary with the PWA and fallback userscripts embedded.

Run a single command on your host machine, scan the terminal QR code from your phone, and take over live Desktop App and local CLI conversations immediately—no browser extension required on mobile.

## Highlights

- **One-Command Setup & QR Pairing**: Install as a persistent background service (`LaunchAgent` on macOS, `systemd --user` or PID daemon on Linux), install globally via npm, or run ephemerally with `npx`.
- **Instant Warm Gateway**: Maintains a persistent `agy acp` worker with single-request `/api/bootstrap` hydration (previously benchmarked at `11.5 ms` cold start).
- **Official-Style Mobile PWA**: Matches Antigravity's native visual palette with single-line collapsed gray thinking/tool groups that expand on tap, inline tool approvals, model/mode switching, and full-screen home-screen launch.
- **Resilient Mobile Streaming**: Server-Sent Events (SSE) with 12-second heartbeats, a 25-second client watchdog, `Last-Event-ID` frame replay, and automatic recovery across `visibilitychange`, `pageshow`, and `online` transitions.
- **Overview & Isolated `/btw` Side Sessions**: Browse Markdown artifacts, subagents, steps, and bounded Git diffs; run `/btw <question>` in an isolated read-only `plan` session seeded with main-conversation context.
- **Lock-Screen Alerts**: The Go gateway sends encrypted Web Push for completed or interrupted responses and tool approvals. Embedded Tailscale can give the PWA a trusted HTTPS origin.
- **Desktop Follow**: The Go gateway watches conversation logs through the operating system and checks for new logs when the desktop has yet to create them.

## Quick Start

**Prerequisites** — macOS or Linux on arm64 or amd64 and the official **`agy` CLI** signed in with ACP support.

Choose any of the three entrypoints below, then scan the printed QR code with your phone:

### 1. One-Line Install & Background Service (Recommended)

```bash
curl -fsSL https://raw.githubusercontent.com/agjycxysow/antigravity-mobile/main/setup.sh | bash
```

Downloads the release binary, verifies its SHA-256 checksum, installs `agy-mobile` and its `antigravity-mobile` alias in `~/.local/bin`, and starts the background service. Setup waits for ACP and prints a one-time pairing QR code. The prebuilt edition needs neither Node.js nor Git.

Set `AGY_MOBILE_FROM_SOURCE=1` to clone or fast-forward a checkout under `~/.local/share/antigravity-mobile`. Setup also uses that path if the release download fails. Source setup builds with Go 1.24+ when available and otherwise uses Node.js 22+.

### 2. Install the Node.js Fallback via npm

```bash
npm install -g github:agjycxysow/antigravity-mobile && agy-mobile
```

### 3. Run the Node.js Fallback in the Foreground via npx

```bash
npx -y github:agjycxysow/antigravity-mobile
```

Automatically detects ephemeral `npx` execution and stays in the foreground. Press `Ctrl+C` to stop cleanly.

> Each pairing link is **single-use** and issues a 30-day signed browser cookie. Generating a new pairing link invalidates any unconsumed link; re-scan when switching devices, browsers, or Home Screen web apps.

## CLI Reference

Both `agy-mobile` and `antigravity-mobile` invoke the same CLI:

| Command | Description |
| :--- | :--- |
| `agy-mobile` or `agy-mobile up` | Start the background gateway and print a pairing QR code. Reuses an already-ready gateway to issue a fresh pairing code. Supports `--host`, `--port`, `--url`, `-f`/`--foreground`, and `--dry-run`. The Go edition also supports `--tsnet` and `--tsnet-hostname`. |
| `agy-mobile run` | Run in the foreground and print a pairing QR code (same as `up -f`). Supports `--port 0` for an ephemeral port and accepts the Go edition’s Tailscale flags. |
| `agy-mobile pair [--url ORIGIN]` | Generate a fresh one-time pairing link and terminal QR code. |
| `agy-mobile status` | Show service status, listen address, `/api/health` readiness, warm session count, LAN IPv4, and Tailscale node info. |
| `agy-mobile doctor` | Run diagnostics for the gateway runtime, `agy`, data directory, secret file permissions (`0600`), HTTP health, and Tailscale. |
| `agy-mobile logs [-f] [-n N]` | Show recent gateway logs (default `50` lines; `-f` to follow). |
| `agy-mobile stop` | Stop the background service while preserving listen settings and signing keys. |
| `agy-mobile restart` | Restart the background service using current listen settings and wait for ACP readiness. |
| `agy-mobile uninstall [--purge] [--dry-run]` | Unregister the background service; `--purge` also removes runtime state and signing keys under `~/.antigravity-mobile`. |

### Configuration & Environment Variables

- **Default listen address**: `0.0.0.0:18421` (override via `--host`/`--port` or `HOST`/`PORT`).
- **Offline Node.js install** — Run `bash ./install.sh` from a local checkout with Node.js 22+. It uses Node.js built-ins.
- **Installer overrides (`setup.sh`)**: `AGY_MOBILE_REPO`, `AGY_MOBILE_BRANCH`, `AGY_MOBILE_APP_DIR`, `AGY_MOBILE_BIN_DIR`, and `AGY_MOBILE_SKIP_UP=1` (install the CLI without starting it). Re-running `setup.sh` fast-forwards clean checkouts and preserves local edits.
- **Runtime state directory**: `~/.antigravity-mobile` (override with `AGY_MOBILE_HOME`; keep consistent across invocations).
- **Antigravity data source**: Prefers `~/.gemini/antigravity` (Desktop App) while also surfacing existing CLI sessions; falls back to `antigravity-cli` on CLI-only hosts. Override with `AGY_APP_DATA_DIR`.

## Mobile App (PWA)

| Tab | Capabilities |
| :--- | :--- |
| **Sessions** | Browse Desktop App and CLI conversations, switch active sessions, or create a new session in the current workspace. |
| **Chat** | Read the latest 30 messages and load earlier history on demand. Expand tool arguments, approve requests, attach images up to 4 MB each, switch models or modes, and follow desktop activity live. |
| **Overview** | Open Markdown and image artifacts, copy highlighted code, preview subagent tasks, and expand individual file diffs. |
| **`/btw`** | Prefix any prompt with `/btw <question>` (or use the `/btw` tab) to ask read-only questions in an isolated `plan` session seeded with main-conversation context; history survives gateway restarts and can be reset from the side tab. |

Uploaded images live in the conversation’s brain directory. The runtime directory holds a private session list cache, side-session history, and Web Push keys and subscriptions.

On **iOS or iPadOS 16.4+**, open the HTTPS gateway in Safari, tap **Share → Add to Home Screen**, and open the installed app. On **Android Chrome**, install the PWA from the HTTPS gateway. In either app, open **Session Menu → Notifications → Enable Notifications** and grant permission. Use **Send Test Notification** to check delivery, or **Disable Notifications** to remove this device. The Go edition sends lock-screen alerts using Web Push with an ES256 VAPID signature and encrypted payload. The Node.js edition continues to support live SSE updates while the app is open.

## Networking & Remote Access

- **Same Wi-Fi (LAN)**: Connect phone and host to the same trusted local network and scan the QR code. Plain HTTP carries traffic on the local network; if unreachable, check Wi-Fi client isolation, host firewall rules, and verify `/api/health` from your phone.
- **Embedded Tailscale HTTPS** — Run `agy-mobile up --tsnet` or set `AGY_MOBILE_TSNET=1`. The Go gateway creates a tailnet node named `agy-mobile`. Set `--tsnet-hostname NAME` or `AGY_MOBILE_TSNET_HOSTNAME` to change it. Enable MagicDNS and HTTPS certificates in your tailnet, authorize the node if prompted, and connect the phone to the same tailnet. Setup prints a pairing link for the node’s HTTPS address. Tailscale state lives under `~/.antigravity-mobile/tsnet/`.
- **Existing Tailscale or VPN**: When both devices join the same Tailscale tailnet or VPN, `agy-mobile` automatically runs a read-only `tailscale status --json` check and prints a secondary remote pairing URL using the same one-time code.
- **Custom HTTPS Reverse Proxy**: Point any SSE-capable reverse proxy (sending `X-Forwarded-Proto: https`) at the local gateway, then run `agy-mobile pair --url https://mobile.example.org` (or export `AGY_MOBILE_PUBLIC_URL`). The gateway uses the URL's origin and expects service at the domain root.
- **Official Remote Control Fallback & Userscript**: Open the chat menu (`•••`) and tap **Official Remote Control** to jump straight to `antigravity.google.com` (set `AGY_REMOTE_INSTANCE_ID` to target a specific instance/conversation). For enhanced mobile UI on the official web page, install the bundled userscript from [fallback-userscript/antigravity-mobile.user.js](fallback-userscript/antigravity-mobile.user.js) (engine: [fallback-userscript/antigravity-mobile-engine.js](fallback-userscript/antigravity-mobile-engine.js)).

## Security Model

- **Authentication**: One-time pairing tokens exchanged for an HMAC-signed `HttpOnly; SameSite=Lax` cookie (`Secure` automatically enabled for TLS connections and HTTPS proxies) using constant-time verification.
- **CSRF Protection**: All state-mutating `POST` endpoints require the custom `X-AGY-Client: 1` header.
- **Filesystem Confinement**: Artifact and overview reads are strictly confined to the target conversation's brain directory with canonical path checks.
- **Official Protocol Only**: Uses documented `agy acp` stdio JSON-RPC and never patches `Antigravity.app` or spawns public reverse tunnels. The opt-in embedded listener serves HTTPS within the tailnet.

## Development & Testing

```bash
go test -race -v ./...
go build -ldflags="-s -w" -o dist/agy-mobile ./cmd/agy-mobile
npm run check
LC_ALL=C npm run check
```

The gateway tests use a mock ACP worker, isolated temporary directories, and ephemeral localhost ports. In the browser console, call `window.__AGY_MOBILE_APP__.getDiagnostics()` to inspect cold-start timing, session state, and SSE health.

## License

[MIT](./LICENSE)

*Unofficial mobile companion for Google Antigravity; not affiliated with or endorsed by Google.*
