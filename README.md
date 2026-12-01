# Antigravity Mobile

A zero-dependency local ACP gateway, mobile-first PWA, and one-command CLI companion for **Google Antigravity** on macOS and Linux.

Run a single command on your host machine, scan the terminal QR code from your phone, and take over live Desktop App and local CLI conversations immediately—no browser extension required on mobile.

## Highlights

- **One-Command Setup & QR Pairing**: Install as a persistent background service (`LaunchAgent` on macOS, `systemd --user` or PID daemon on Linux), install globally via npm, or run ephemerally with `npx`.
- **Instant Warm Gateway**: Maintains a persistent `agy acp` worker with single-request `/api/bootstrap` hydration (previously benchmarked at `11.5 ms` cold start).
- **Official-Style Mobile PWA**: Matches Antigravity's native visual palette with single-line collapsed gray thinking/tool groups that expand on tap, inline tool approvals, model/mode switching, and full-screen home-screen launch.
- **Resilient Mobile Streaming**: Server-Sent Events (SSE) with 12-second heartbeats, a 25-second client watchdog, `Last-Event-ID` frame replay, and automatic recovery across `visibilitychange`, `pageshow`, and `online` transitions.
- **Overview & Isolated `/btw` Side Sessions**: Browse Markdown artifacts, subagents, steps, and bounded Git diffs; run `/btw <question>` in an isolated read-only `plan` session seeded with main-conversation context.
- **Zero Runtime Dependencies**: Pure Node.js `>= 22.0.0` built-ins only (`http`, `fs`, `crypto`, `child_process`, `readline`, `zlib`, `node:test`).

## Quick Start

**Prerequisites**: macOS or Linux host with **Node.js 22+**, **Git**, and the official **`agy` CLI** signed in with ACP support.

Choose any of the three entrypoints below, then scan the printed QR code with your phone:

### 1. One-Line Install & Background Service (Recommended)

```bash
curl -fsSL https://raw.githubusercontent.com/agjycxysow/antigravity-mobile/main/setup.sh | bash
```

Installs the source under `~/.local/share/antigravity-mobile`, links `agy-mobile` and `antigravity-mobile` into `~/.local/bin`, registers the host background service, waits for ACP readiness, and prints a one-time pairing QR code.

### 2. Install Globally via npm

```bash
npm install -g github:agjycxysow/antigravity-mobile && agy-mobile
```

### 3. Try in Foreground via npx (No Persistent Service)

```bash
npx -y github:agjycxysow/antigravity-mobile
```

Automatically detects ephemeral `npx` execution and stays in the foreground. Press `Ctrl+C` to stop cleanly.

> Each pairing link is **single-use** and issues a 30-day signed browser cookie. Generating a new pairing link invalidates any unconsumed link; re-scan when switching devices, browsers, or Home Screen web apps.

## CLI Reference

Both `agy-mobile` and `antigravity-mobile` invoke the same CLI:

| Command | Description |
| :--- | :--- |
| `agy-mobile` or `agy-mobile up` | Start the background gateway and print a pairing QR code. Reuses an already-ready gateway to issue a fresh pairing code. Supports `--host`, `--port`, `--url`, `-f`/`--foreground`, and `--dry-run`. |
| `agy-mobile run` | Run in the foreground and print a pairing QR code (same as `up -f`). Supports `--port 0` for an ephemeral port. |
| `agy-mobile pair [--url ORIGIN]` | Generate a fresh one-time pairing link and terminal QR code. |
| `agy-mobile status` | Show service status, listen address, `/api/health` readiness, warm session count, LAN IPv4, and Tailscale node info. |
| `agy-mobile doctor` | Run diagnostics for Node.js, `agy`, data directory, secret file permissions (`0600`), HTTP health, and Tailscale. |
| `agy-mobile logs [-f] [-n N]` | Show recent gateway logs (default `50` lines; `-f` to follow). |
| `agy-mobile stop` | Stop the background service while preserving listen settings and signing keys. |
| `agy-mobile restart` | Restart the background service using current listen settings and wait for ACP readiness. |
| `agy-mobile uninstall [--purge] [--dry-run]` | Unregister the background service; `--purge` also removes runtime state and signing keys under `~/.antigravity-mobile`. |

### Configuration & Environment Variables

- **Default listen address**: `0.0.0.0:18421` (override via `--host`/`--port` or `HOST`/`PORT`).
- **Offline install from a local checkout**: Run `bash ./install.sh` directly—no `npm install` needed.
- **Installer overrides (`setup.sh`)**: `AGY_MOBILE_REPO`, `AGY_MOBILE_BRANCH`, `AGY_MOBILE_APP_DIR`, `AGY_MOBILE_BIN_DIR`, and `AGY_MOBILE_SKIP_UP=1` (install CLI links only). Re-running `setup.sh` fast-forwards clean checkouts and preserves local edits.
- **Runtime state directory**: `~/.antigravity-mobile` (override with `AGY_MOBILE_HOME`; keep consistent across invocations).
- **Antigravity data source**: Prefers `~/.gemini/antigravity` (Desktop App) while also surfacing existing CLI sessions; falls back to `antigravity-cli` on CLI-only hosts. Override with `AGY_APP_DATA_DIR`.

## Mobile App (PWA)

| Tab | Capabilities |
| :--- | :--- |
| **Sessions** | Browse Desktop App and CLI conversations, switch active sessions, or create a new session in the current workspace. |
| **Chat** | Read the latest 30 messages and load earlier history on demand. Expand tool arguments, approve requests, attach images up to 4 MB each, switch models or modes, and follow desktop activity live. |
| **Overview** | Open Markdown and image artifacts, copy highlighted code, preview subagent tasks, and expand individual file diffs. |
| **`/btw`** | Prefix any prompt with `/btw <question>` (or use the `/btw` tab) to ask read-only questions in an isolated `plan` session seeded with main-conversation context; history survives gateway restarts and can be reset from the side tab. |

The session menu shows notification support. Push delivery is disabled in v0.3.0. Uploaded images live in the conversation’s brain directory. The runtime directory holds a private session list cache and side-session history.

On **iPhone Safari**, tap **Share -> Add to Home Screen** for a dedicated full-screen window. On **Android Chrome**, full PWA installation and Service Worker caching are available over trusted HTTPS.

## Networking & Remote Access

- **Same Wi-Fi (LAN)**: Connect phone and host to the same trusted local network and scan the QR code. Plain HTTP carries traffic on the local network; if unreachable, check Wi-Fi client isolation, host firewall rules, and verify `/api/health` from your phone.
- **Tailscale / VPN**: When both devices join the same Tailscale tailnet or VPN, `agy-mobile` automatically runs a read-only `tailscale status --json` check and prints a secondary remote pairing URL using the same one-time code.
- **Custom HTTPS Reverse Proxy**: Point any SSE-capable reverse proxy (sending `X-Forwarded-Proto: https`) at the local gateway, then run `agy-mobile pair --url https://mobile.example.org` (or export `AGY_MOBILE_PUBLIC_URL`). The gateway uses the URL's origin and expects service at the domain root.
- **Official Remote Control Fallback & Userscript**: Open the chat menu (`•••`) and tap **Official Remote Control** to jump straight to `antigravity.google.com` (set `AGY_REMOTE_INSTANCE_ID` to target a specific instance/conversation). For enhanced mobile UI on the official web page, install the bundled userscript from [fallback-userscript/antigravity-mobile.user.js](fallback-userscript/antigravity-mobile.user.js) (engine: [fallback-userscript/antigravity-mobile-engine.js](fallback-userscript/antigravity-mobile-engine.js)).

## Security Model

- **Authentication**: One-time pairing tokens exchanged for an HMAC-signed `HttpOnly; SameSite=Lax` cookie (`Secure` automatically enabled behind HTTPS proxies) using constant-time verification.
- **CSRF Protection**: All state-mutating `POST` endpoints require the custom `X-AGY-Client: 1` header.
- **Filesystem Confinement**: Artifact and overview reads are strictly confined to the target conversation's brain directory with canonical path checks.
- **Official Protocol Only**: Uses documented `agy acp` stdio JSON-RPC and never patches `Antigravity.app` or spawns third-party public reverse-tunnel binaries.

## Development & Testing

```bash
npm run check
```

Runs the test suite using a mock ACP worker, isolated temp directories, and ephemeral localhost ports (verified in both UTF-8 and `LC_ALL=C` locales). In the browser console, call `window.__AGY_MOBILE_APP__.getDiagnostics()` to inspect cold-start timing, session state, and SSE health.

## License

[MIT](./LICENSE)

*Unofficial mobile companion for Google Antigravity; not affiliated with or endorsed by Google.*
