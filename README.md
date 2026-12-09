<div align="center">

<img src="docs/assets/prismx-logo.svg" width="92" height="92" alt="PrismX Logo" />

# PrismX

**One workspace. Every browser tab, desktop app, and AI agent on its own exit IP.**

*Cross-platform (Windows / macOS / Linux) local-first multi-IP Chromium browser, surgical per-app **software split-tunneling** TUN router (**软件分流** — independent exit IPs per app or `.exe` install path while leaving all other apps on direct internet; `gvisor`, MTU `9000`, `<1ms` FakeIP, kernel-native `urltest`, Smart QUIC fallback & Bypass CN), Chrome `.zip`/`.crx` extension host, and MCP/CDP AI agent workbench — powered by Electron 35 + React 19 + `sing-box` v1.14.*

[English](README.md) · [简体中文](README.zh-CN.md)

<p>
  <a href="https://github.com/zzm1234560621-prog/PrismX/releases/latest">
    <img src="https://img.shields.io/github/v/release/zzm1234560621-prog/PrismX?style=flat-square&color=10B981&label=Release" alt="Latest Release" />
  </a>
  <img src="https://img.shields.io/badge/Electron-35-47848F?style=flat-square&logo=electron&logoColor=white" alt="Electron 35" />
  <img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=111" alt="React 19" />
  <img src="https://img.shields.io/badge/TypeScript-5.7-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript 5.7" />
  <img src="https://img.shields.io/badge/Core-sing--box%20v1.14-6366F1?style=flat-square" alt="sing-box v1.14" />
  <img src="https://img.shields.io/badge/MCP-21%20Tools-10B981?style=flat-square" alt="MCP 21 Tools" />
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-0078D6?style=flat-square" alt="Windows | macOS | Linux" />
  <a href="https://github.com/zzm1234560621-prog/PrismX/stargazers">
    <img src="https://img.shields.io/github/stars/zzm1234560621-prog/PrismX?style=flat-square" alt="GitHub Stars" />
  </a>
  <a href="https://github.com/zzm1234560621-prog/PrismX/commits/main">
    <img src="https://img.shields.io/github/last-commit/zzm1234560621-prog/PrismX?style=flat-square" alt="Last Commit" />
  </a>
</p>

[Why PrismX?](#-why-prismx) · [Features](#-core-capabilities) · [Architecture](#-architecture) · [Downloads & Quick Start](#-quick-start) · [MCP & AI API](#-ai-agent-mcp--cdp-integration) · [Security](#-security--privacy-by-default)

</div>

---

## ✨ Why PrismX?

Traditional proxy clients force your entire operating system—or every browser tab—through one shared exit at a time. Commercial anti-detect browsers lock automation behind closed subscriptions. Single-IP AI browsers expose only one network identity.

**PrismX** refracts traffic like a prism: open a Tokyo tab, a Los Angeles tab, and a direct local tab side by side; route two desktop apps (even two separate installs of the exact same `.exe`) through different countries while leaving every other program untouched on direct internet; and let AI agents drive all of them concurrently over native MCP, HTTP, or CDP.

| Capability | Traditional VPN / Proxy Clients | Commercial Anti-Detect Browsers | Single-IP AI Browsers | **PrismX** |
| :--- | :---: | :---: | :---: | :---: |
| **Per-Tab Exit IP + Storage Isolation** | ❌ Shared system exit | ⚠️ Whole-profile window only | ❌ Single IP | ✅ **Per-tab `Session` + dedicated proxy port** |
| **Chrome-Style Tab Tear-Off & Split View** | ❌ Not a browser | ⚠️ Window-bound | ⚠️ Basic | ✅ **Cross-window tear-off/merge & split view** |
| **Surgical Per-App TUN (`process_path` first)** | ⚠️ Global TUN / manual rules | ❌ None | ❌ None | ✅ **Cross-platform (`PrismXTUN`/`utun`/`prismx0`), unmatched `direct`** |
| **Auto Country-Fastest + Live Failover** | ⚠️ Manual switching | ❌ Static per profile | ❌ N/A | ✅ **Kernel `urltest` + EWMA/reliability/speed (`MB/s`) scoring** |
| **Native MCP + Multi-IP Parallel AI Skills** | ❌ None | ⚠️ Paid Puppeteer APIs | ⚠️ Single IP | ✅ **Built-in 21-tool MCP + 6-way skill runner** |
| **Local-First & Security** | ⚠️ Plaintext configs | ❌ Cloud sync / SaaS fee | ⚠️ Often cloud-gated | ✅ **OS Keychain/DPAPI encrypted state + `.exe`/`.dmg`/`.tar.gz`** |

---

## 🚀 Core Capabilities

### 1. Multi-IP Isolated Chromium Browser, Stealth Mode (`伪装`) & Session Continuity
- **Strict Per-Tab Isolation, Spare Pre-Warming & Kernel `urltest`**: Every tab runs in its own Chromium `Session` (`persist:tab-*` or `incognito-*`) pinned to a dedicated `127.0.0.1:<localPort>` `sing-box` `mixed` inbound (`21001+`), backed by a pre-warmed spare `WebContentsView`, Chrome-style auto-shrinking tabs, non-blocking instant route switching, and `country:<CODE>` kernel-native `urltest` groups (`40001+`) for zero-reload automatic failover. Cookies, cache, localStorage, and IP identities never leak across tabs.
- **One-Click Stealth Mode (`伪装`) & Always-On Chrome Baseline**: Even in standard browsing mode, PrismX strips `Electron/` and app tokens from `User-Agent`, normalizes `"Google Chrome"` Client Hints (`Sec-CH-UA*` / `navigator.userAgentData`), disables `AutomationControlled`, and provides a lightweight `window.chrome` baseline. Toggling **Stealth Mode (`伪装`)** adds full exit alignment (**Timezone / Port City Timezone, Locale, `Accept-Language`, Geolocation**), **OS Persona (`Auto` / `Linux` / `Win` / `Mac` / `Host`)** via main-world preload (`tab-stealth.cjs`) with synthetic Linux font masking & Canvas font interception, IPv6 leak blocking, WebRTC `disable_non_proxied_udp`, `Function.prototype.toString` masking, and deterministic **Canvas / WebGL / AudioBuffer / DOMRect / Battery / MediaDevices** shielding.
- **History Session Resume & Atomic Downloads**: Non-incognito visits (including SPA routes) capture `{ partition, nodeId, fingerprintProtection, zoomFactor }` so clicking a history entry restores the exact historical **cookie jar, login session, exit route, fingerprint mode, and zoom level** (same-site `target="_blank"` links inherit the tab's cookie partition automatically). Downloads stage atomically through `.crdownload` with Windows `MAX_PATH`-safe truncation and live toolbar progress.
- **WebRTC, Fallback Notices & Edge/Chrome UX**: Enforces `disable_non_proxied_udp`, logs non-blocking warnings if an unavailable proxy falls back to direct, offers frameless window (macOS `hiddenInset`), **Chinese / English UI switcher**, cross-platform **Launch at Startup**, split view, tab tear-off/merge, bookmarks, screenshots, and printing.

### 2. Cross-Platform Surgical Per-App Software Split-Tunneling (`软件分流` · `PrismXTUN` / `utun` / `prismx0`)
- **Installed App Scanner, Running Process Picker & Multi-Install Isolation**: Built-in **Software Routing (`软件分流`)** panel scans installed desktop programs and running processes (or lets you pick any `.exe` / `.app` / binary directly) to bind each app — or even two separate installations of the exact same `.exe` — to its own country group or single node, with in-page rule speedtesting and JSON export/import.
- **Zero Collateral (`direct` by Default)**: `route.final` defaults to `direct` and `dns.final` to `local-dns` — unmatched desktop programs keep their normal direct internet connection completely untouched. Rules match exact `process_path` before dedicated install-dir regex before `process_name`.
- **`gvisor` Stack + `MTU 9000` + Active Loop/Proxy Guards**: Launches an elevated platform helper (`scripts/tun-helper.cjs` via UAC / `osascript` / `pkexec`) running `sing-box` TUN (`gvisor` stack by default, `MTU 9000`, `independent_cache: true`, `tun-cache.db` FakeIP persistence). Automatically suspends active Windows ICS/Mobile-Hotspot IPv4/IPv6 forwarding loops while TUN runs, auto-pauses conflicting system proxies (e.g., `127.0.0.1:10808`), flushes system DNS caches across all 3 OSes, and restores everything cleanly on stop/exit.
- **`<1ms` FakeIP Fast-Path, Smart QUIC Fallback & Bypass CN**: Proxied apps receive `<1ms` synthetic FakeIP answers (`local-dns` first for LAN suffixes) so the remote node resolves domains directly without extra per-domain DoH round-trips. **Smart QUIC Fallback (`blockQuicOnProxy`, default ON)** rejects UDP/443 for proxied TCP/WS apps so browsers fall back to TCP/TLS in 0ms instead of waiting 1–3s for UDP timeouts (native UDP protocols like Hysteria2 and WireGuard bypass automatically). Optional **Bypass CN** keeps Mainland China domains and CDNs direct.
- **Live Clash API Traffic & Sticky-Header Table**: Inspect per-rule and per-tab real-time upload/download rates, hit outbounds, and disconnect active connections in an overflow-anchor-safe scrollable table with sticky headers.

### 3. Speed & Quality Optimization Engine (`CountryHealthMonitor` + `urltest`)
- **Warm-RTT Probing, `MB/s` Download Speedtest & Transport Tuning**: Latency probes use HTTP Keep-Alive warm requests (`8`-way concurrency to avoid local NAT congestion); **Speed (`MB/s`)** streaming checks measure real throughput on demand; parser and outbound builders automatically normalize WebSocket `?ed=2048` 0-RTT early data (`max_early_data` + `Sec-WebSocket-Protocol`), parse Hysteria2 `up_mbps` / `down_mbps`, and attach `connect_timeout: 5s`, `tcp_keep_alive: 60s`, and `udp_fragment: true`.
- **EWMA + Reliability + Hysteresis Scoring**: `CountryHealthMonitor` combines EWMA latency ($\alpha = 0.35$), rolling-window failure penalties, consecutive-failure penalties, and measured `MB/s` throughput, with 20%/50ms hysteresis to eliminate jitter flapping while keeping top backups and stale nodes fresh. Countries with 2+ healthy nodes compile directly to kernel-native `urltest` groups (`tolerance: 50`, `interrupt_exist_connections: false`).

### 4. AI Agent Hub, Zero-Dependency MCP Server & CDP
- **Built-In `PrismX AI Hub`**: Dashboard displaying connected MCP/HTTP/CDP clients, token-savings telemetry (structured `[eN]` snapshots vs raw HTML characters), live action logs, one-click **Pause / Resume AI** kill-switch, and a Skill Workbench.
- **Background Multi-IP Skill Fan-Out**: Run reusable skills concurrently across up to **6** selected nodes or country groups in background tabs (e.g., compare search results, geo-IP outputs, or regional page content simultaneously without stealing window focus).
- **Deep DOM & Session Task Aggregation**: `pageBridge` traverses **open Shadow DOM** roots and **same-origin `iframe`s**, assigns compact `[e1..eN]` element refs, supports **Set-of-Marks** annotated screenshots, and groups consecutive agent actions into replayable session tasks ("Save as Skill").

### 5. Chrome Extensions & Universal Node Importer
- **`.zip` / `.crx` / Unpacked Extensions**: Drag-and-drop `.zip`, `.crx` (CRX2/CRX3), or unpacked extension folders with Zip-Slip path sanitization, `_locales` (`__MSG_*__`) manifest localization, toolbar action badges, floating popup windows, and options pages.
- **Scheduled Subscription Auto-Refresh**: Refresh individual or all subscriptions manually or automatically (`1h / 6h / 12h / 24h`), with node `+added / -removed` diff badges and toast alerts.

---

## 🏗 Architecture

```mermaid
flowchart LR
  subgraph UI["Renderer UI (React 19 + Vite)"]
    Browser["Tab Strip & Split View"]
    Routing["Software Routing & Rule Speedtest"]
    AiHub["PrismX AI Hub & Skills"]
  end

  subgraph Main["Electron 35 Main Process"]
    TM["TabManager (Per-Tab Session)"]
    HM["CountryHealthMonitor (Auto Failover)"]
    EM["ExtensionManager (.zip / .crx)"]
    AgentAPI["AgentControlServer (127.0.0.1:19222 + Bearer)"]
    CDP["Chromium CDP (127.0.0.1:9222)"]
  end

  subgraph Core["sing-box v1.14 Dual-Core"]
    BC["browser-core (mixed 21001+ & urltest 40001+)"]
    TH["Elevated Helper -> tun-core (PrismXTUN/utun · gvisor · MTU 9000 · FakeIP)"]
  end

  Clients["AI Clients (Claude / Cursor / Antigravity / Scripts)"] -->|stdio MCP| MCP["prismx-mcp (dist/mcp/server.cjs)"]
  MCP -->|HTTP + Bearer| AgentAPI
  Clients -->|Playwright / Puppeteer| CDP
  AgentAPI --> TM
  Browser --> TM
  Routing --> TH
  HM -->|Probe & Failover| BC
  HM -->|Hot Reload on Change| TH
  TM -->|Per-Tab Proxy| BC
  Apps["Selected Windows Apps (process_path / process_name)"] -->|Wintun Packets| TH
  BC -->|Direct / Proxy Outbound| Net(("Multi-Region Internet Exits"))
  TH -->|Matched Apps -> Proxy / Unmatched -> Direct| Net
```

---

## ⚡ Quick Start

### Download Pre-Built Releases (Recommended)

Grab ready-to-run builds for all three desktop platforms from **[GitHub Releases](https://github.com/zzm1234560621-prog/PrismX/releases/latest)**:

- **Windows (x64 Installer)**: `PrismX-Setup-<version>-x64.exe` (one-click user-level setup with automatic process replacement & Desktop shortcut)
- **Windows (x64 Portable)**: `PrismX-<version>-win-x64-portable.zip`
- **macOS (Apple Silicon `arm64`)**: `PrismX-<version>-darwin-arm64.dmg`
- **macOS (Intel `x64`)**: `PrismX-<version>-darwin-x64.dmg`
- **Linux (`x64`)**: `PrismX-<version>-linux-x64.tar.gz`
- **Linux (`arm64`)**: `PrismX-<version>-linux-arm64.tar.gz`

The in-app updater matches release assets **strictly by architecture**: it never installs a foreign-arch build, and reports "no package for this architecture" instead.

### Prerequisites (Building from Source)

- **OS**: Windows 10 / 11 (x64), macOS 13+ (Apple Silicon / Intel), or Linux (x64 / arm64)
- **Runtime**: Node.js 22+ (Node 24 LTS recommended) & npm (`npm.cmd` in Windows PowerShell)
- **Privileges**: Standard user works for all browser, extension, AI/MCP, and speedtest features; starting **Software Routing (TUN)** prompts once for elevation (Windows UAC, macOS `osascript` admin dialog, or Linux `pkexec`).

### Run from Source

```powershell
# 1. Install dependencies (mirror optional in Mainland China)
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
npm.cmd install

# 2. Download sing-box v1.14 kernel binary -> bin/sing-box.exe
npm.cmd run download:singbox

# 3. Build all bundles and launch PrismX
npm.cmd start
```

### Development, Verification & Packaging Commands

| Command | Description |
| :--- | :--- |
| `npm.cmd run typecheck` | Run TypeScript type check across main, preload, MCP, renderer, and shared modules (`tsc --noEmit`). |
| `npm.cmd run build` | Bundle `dist/main/index.cjs`, `dist/preload/index.cjs`, `dist/mcp/server.cjs`, and `dist/renderer/`. |
| `npm.cmd test` | Run all **20+ test suites (80+ checks)** covering proxy parsing (`?ed=`, Hysteria2 bw), security warnings, `safeStorage` encryption, `urltest`/`bypassCn`/QUIC config generation, real `sing-box check/run`, extensions, MCP/HTTP, failover, autostart, bookmark import/export & speed probing. |
| `npm run lint` | ESLint 9 flat config across `src/`, `tests/` and `scripts/` (typescript-eslint recommended + `no-empty`, `no-explicit-any`, `ban-ts-comment`, `no-console`). See `eslint-baseline.md` for the current rule census. |
| `npm run test:e2e` | Playwright end-to-end smoke: boots the real Electron app, drives a real tab over CDP, asserts page load / error-page recovery / tab lifecycle. |
| `npm run test:e2e:creepjs` | Fingerprint-honesty check against the external [CreepJS](https://github.com/abrahamjuliot/creepjs) detector (auto-skips when the network is unavailable). |
| `electron . --smoke-test` | Boot Electron headlessly to verify IPC registration, `TabManager`, `ExtensionManager`, and `sing-box` lifecycle (`SMOKE_TEST_OK`). |
| `npm.cmd run package:win` | Package standalone portable Windows build into `release/PrismX-win-x64/PrismX.exe`. |
| `npm.cmd run package:installer` | Package Windows build and compile `release/PrismX-Setup-<version>-x64.exe` + portable `.zip` + `SHA256SUMS.txt` via Inno Setup 6. |
| `npm run package:mac` | Package macOS `.app` bundle into `release/PrismX-darwin-<arch>/PrismX.app` (plus `.dmg` when `hdiutil` is available). |
| `npm run package:linux` | Package Linux bundle into `release/PrismX-linux-<arch>/prismx` with `prismx.desktop`. |

---

## 🤖 AI Agent, MCP & CDP Integration

### 1. Connect via MCP (`stdio`)

In **PrismX AI Mode -> Interface Settings**, click **Copy MCP JSON** to copy your exact local configuration, or add the snippet below to **Claude Desktop**, **Cursor**, **Windsurf**, or **Antigravity**:

```json
{
  "mcpServers": {
    "prismx": {
      "command": "C:/path/to/PrismX/PrismX.exe",
      "args": ["C:/path/to/PrismX/resources/scripts/mcp-server.cjs"],
      "env": { "ELECTRON_RUN_AS_NODE": "1" }
    }
  }
}
```

When PrismX is running, the zero-dependency MCP server automatically reads the live URL and Bearer token from `%APPDATA%/prismx/agent-endpoint.json` (with `PRISMX_API_URL` and `PRISMX_API_TOKEN` environment variable overrides supported).

<details>
<summary><strong>Inspect all 21 built-in MCP tools (click to expand)</strong></summary>

| Category | Tools | Purpose |
| :--- | :--- | :--- |
| **Health & Discovery** | `browser_health`, `browser_list_nodes` | Verify API/CDP status and list proxy nodes, latencies, countries, and exit IPs. |
| **Tab & Window Control** | `browser_list_tabs`, `browser_create_tab`, `browser_close_tab`, `browser_activate_tab`, `browser_detach_tab` | Open tabs on specific nodes or `country:<CODE>`, activate/close, or tear off into windows. |
| **Navigation & Perception** | `browser_navigate`, `browser_snapshot`, `browser_screenshot` | Navigate URLs, extract token-efficient `[eN]` DOM + Markdown snapshots (Shadow DOM & same-origin iframes), capture Set-of-Marks screenshots. |
| **Deterministic Actions** | `browser_click`, `browser_type`, `browser_press_key`, `browser_select`, `browser_scroll`, `browser_wait`, `browser_eval` | Interact with elements via `[eN]` refs or selectors, wait for text/network/state, run page JS. |
| **Routing, Extensions & Skills** | `browser_set_tab_proxy`, `browser_install_extension_zip`, `browser_list_skills`, `browser_run_skill` | Hot-switch a tab's exit IP, install `.zip`/`.crx` extensions, list skills, and fan out multi-IP skills concurrently. |

</details>

### 2. Local HTTP Control API (`127.0.0.1:19222`)

Bearer authentication is enabled by default. Copy your token from **PrismX AI Hub** or `%APPDATA%/prismx/agent-endpoint.json`:

```powershell
# PowerShell example: create a Japanese tab and fetch its compact DOM snapshot
$headers = @{ Authorization = "Bearer <YOUR_TOKEN>"; "X-Agent-Client" = "my-script" }
$tab = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:19222/api/v1/tabs" `
  -Headers $headers -ContentType "application/json" `
  -Body '{"url":"https://api.ip.sb/geoip","nodeId":"country:JP"}'
Invoke-RestMethod -Uri "http://127.0.0.1:19222/api/v1/tabs/$($tab.tab.id)/snapshot" -Headers $headers
```

### 3. Standard CDP (`127.0.0.1:9222`)

Connect Playwright, Puppeteer, or Chrome DevTools directly to `http://127.0.0.1:9222` (enabled by default).

---

## 🌐 Supported Proxy Protocols & Formats

| Type | Supported Formats |
| :--- | :--- |
| **Share URIs** | `vmess://`, `vless://` (Reality / XTLS / WS / gRPC), `trojan://`, `ss://` (SIP002 & legacy Base64), `hysteria2://`, `socks://` / `socks5://`, `http://` / `https://` |
| **Subscriptions & Configs** | Base64 multi-line subscriptions, Clash / Mihomo YAML (`proxies:`), V2Ray/Xray/sing-box JSON outbounds, WireGuard `.conf` (`[Interface]` + `[Peer]`) |
| **Quick Batch Lines** | `ip:port`, `ip:port:user:pass` (with selectable default SOCKS5 or HTTP protocol) |

---

## 🔐 Security & Privacy by Default

- **OS Keychain Secret Encryption + `0o600`**: Node credentials (passwords, UUIDs, private keys), subscription URLs, and AI API tokens are encrypted at rest in `state.json` (`enc:v1:...`) via OS Keychain / Windows DPAPI / Linux libsecret (`safeStorage`) with transparent legacy plaintext migration and owner-only `0o600` file permissions.
- **Advisory-Only Node & Fallback Warnings (Never Hard-Blocked)**: Nodes using `allowInsecure=1` (`skip-tls-verify`) or unencrypted remote transports (`unencrypted-transport`) display clear amber warning badges in the UI, and missing-proxy fallbacks log warnings without breaking user connections.
- **Loopback-Only Control Plane**: `AgentControlServer` binds exclusively to `127.0.0.1` and rejects any browser cross-origin request carrying an `Origin` header (`403 Forbidden`).
- **Auto-Generated Bearer Token**: Fresh installs automatically generate a 32-character random hex token (`requireAuth: true`) shared locally via `agent-endpoint.json`.
- **One-Click AI Kill-Switch**: Immediately pause all external MCP/HTTP mutations (`423 Locked`) from the AI Hub header without closing your browser tabs.
- **Zip-Slip Protection**: `.zip` and `.crx` extension extractors reject `..` traversal or absolute paths before writing any file to disk.
- **Clean Network Teardown**: `tun-helper.cjs` watches parent PID liveness, removes stale `tun-session.json` token files on stop/shutdown, restores Windows forwarding & system proxy state, and flushes OS DNS caches across Windows, macOS, and Linux.

---

## 📁 Project Structure

```text
PrismX/
├── docs/assets/
│   ├── prismx.ico                   # Official multi-resolution PrismX Windows icon
│   └── prismx-logo.svg              # PrismX geometric SVG logo
├── scripts/
│   ├── build-installer.mjs          # Compiles Windows Inno Setup .exe installer + portable zip + SHA256SUMS
│   ├── build-main.mjs               # esbuild bundler for main, preload & MCP server
│   ├── download-singbox.mjs         # Downloads official sing-box v1.14 binary (Windows/macOS/Linux)
│   ├── installer.iss                # Inno Setup 6 installer script (user-level, closes running app cleanly)
│   ├── package-linux.mjs            # Packages release/PrismX-linux-<arch>/
│   ├── package-mac.mjs              # Packages release/PrismX-darwin-<arch>/PrismX.app + .dmg
│   ├── package-win.mjs              # Packages standalone release/PrismX-win-x64/PrismX.exe
│   ├── run-tests.mjs                # Runs tests/core.test.ts via Node test runner
│   └── tun-helper.cjs               # Elevated cross-platform TUN lifecycle & IPC daemon
├── src/
│   ├── main/
│   │   ├── agent/                   # HTTP API server (agentServer.ts) & DOM bridge (pageBridge.ts)
│   │   ├── browser/                 # Tab/Session isolation (tabManager.ts) & .zip/.crx extensions (extensionManager.ts)
│   │   ├── core/                    # sing-box config builder, manager, latency/speed tester, monitor & system proxy
│   │   ├── ipc/                     # One module per IPC domain (see below) + the shared MainCtx contract
│   │   ├── parsers/                 # Universal URI / YAML / WireGuard / JSON proxy parser (?ed= / Hysteria2 bw)
│   │   ├── storage/                 # Atomic state persistence, OS Keychain secret cipher & migration (store.ts)
│   │   ├── system/                  # App scanner, autostart, updater, tray/menu/shortcuts & window factory (appShell.ts)
│   │   └── index.ts                 # Bootstrap only: app lifecycle, CDP, session restore, smoke/preview runners
│   ├── mcp/
│   │   └── server.ts                # Zero-dependency stdio MCP server (21 tools)
│   ├── preload/
│   │   └── index.ts                 # Context-isolated IPC bridge
│   ├── renderer/
│   │   ├── components/              # BrowserWorkspace, AiHubView, AppRoutingView, NodesView, SettingsView, etc.
│   │   └── lib/                     # Typed preload wrapper, icons, themes & formatters
│   └── shared/
│       ├── countryGroups.ts         # Country detection, EWMA/reliability/speed scoring & hysteresis resolution
│       ├── fingerprintProfile.ts    # Per-profile UA / Client Hints / Canvas / WebGL / font persona
│       ├── nodeSecurity.ts          # Advisory-only insecure TLS / plaintext node risk checks
│       └── types.ts                 # Shared TypeScript contracts
└── tests/
    ├── core.test.ts                 # 24 suites / 98 unit + integration checks (incl. real sing-box & MCP/HTTP)
    └── e2e/                         # Playwright: real app over CDP + CreepJS fingerprint-honesty probe

**Main-process IPC layout** (135 handlers, split out of the old single entrypoint):

| Module | Registers | Handlers |
| :--- | :--- | ---: |
| `src/main/ipc/browser.ts` | `registerBrowserIpc` | 40 — `tabs:*`, `bookmarks:*`, `downloads:*`, `history:*`, `permissions:*`, `stealth:*` |
| `src/main/ipc/router.ts` | `registerRouterIpc` | 30 — `nodes:*`, `tun:*`, `subs:*`, `assets:*`, `core:*`, `traffic:*`, `systemProxy:*` |
| `src/main/ipc/system.ts` | `registerSystemIpc` | 28 — `profiles:*`, `extensions:*`, `updater:*`, `app:*` |
| `src/main/ipc/apps.ts` | `registerAppsIpc` | 16 — `apps:*`, `window:*` |
| `src/main/ipc/agent.ts` | `registerAgentIpc` | 9 — `ai:*` |
| `src/main/ipc/context.ts` | — | shared `MainCtx` interface (windows, store, sing-box, broadcast helpers) |

```

---

## 🗺 Roadmap

- [x] GitHub Actions CI matrix + automated 3-OS Release publishing across Windows (`.exe` / `.zip`), macOS (`.dmg`) & Linux (`.tar.gz`)
- [x] macOS & Linux TUN / helper parity (`utun`, `prismx0`, `.app` / `/proc` scanner, `osascript` / `pkexec` elevation, cross-platform DNS flush & autostart)
- [x] Opt-in per-tab Canvas / WebGL / UA / Timezone / Language fingerprint presets aligned to exit country
- [x] Built-in live traffic, active connections & per-rule bandwidth metrics from `sing-box` Clash API
- [x] Scheduled subscription auto-refresh, JSON app-rule import/export & Settings-consolidated Chinese/English UI switcher
- [x] Speed & routing engine: FakeIP `<1ms` DNS fast-path, `MTU 9000`, Smart QUIC fallback, offline Bypass CN, kernel `urltest` groups, WS `?ed=` 0-RTT & `MB/s` download speedtest
- [x] OS Keychain (`safeStorage`) secret encryption + advisory-only node/fallback security warnings

---

## ⚠️ Disclaimer

PrismX is built strictly for legitimate network engineering, multi-region QA testing, localization verification, isolated browser workspaces, and AI agent research. Users are solely responsible for complying with applicable local laws, network policies, and target service terms of use.

---

## 📄 License

PrismX's own source code is released under the **[MIT License](LICENSE)**.

The compiled desktop builds also redistribute third-party programs that carry their own terms — most importantly the **sing-box** network core, which is **GPL-3.0**. PrismX does not link against or modify sing-box; it runs the upstream v1.14.7 binary as a separate child process. Every packaged build ships `resources/licenses/` containing:

- `PrismX-MIT.txt` — this project's MIT license
- `THIRD_PARTY_NOTICES.md` — component list, pinned versions and GPL obligations
- `sing-box-GPL-3.0.txt` — verbatim GPL-3.0 text

If you redistribute a PrismX build, carry those files with it. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the full compliance checklist (corresponding-source URLs, bundling rules, what not to restrict).

---

## 🩹 v1.5.19 — Windows in-app update actually installs

**The update ran but the app stayed on the old version**
- The updater launched `powershell.exe` with `detached: true`, which on Windows creates a detached console process that **never executes the script**: the `.ps1` stayed in `%TEMP%`, no `install.log` was written, and after the restart the old build came back. It is now launched through `cmd.exe`, which survives the app quitting and runs the script.
- The generated script no longer trusts a blind copy: it retries `robocopy` while Electron's child processes release their file handles, fails loudly when `robocopy` exits with an error (exit code ≥ 8) instead of logging "success", aborts when PrismX did not actually exit, and records the version that landed in `resources/app/package.json`.
- The app is restarted whether the copy succeeded or failed, so a failed update never leaves you without a browser.

> ⚠️ **Installs of 1.5.17 / 1.5.18 must install this build once manually** — their updater is the broken one. From 1.5.19 on, in-app updates work again.

---

## 🩹 v1.5.18 — TUN correctness, real speed measurement & platform defaults

**No more IPv6 bypass**
- The TUN device now always binds an IPv6 gateway, so `auto_route` installs an IPv6 route too. Previously, with *IPv4-only DNS* enabled (the default), a dual-stack machine sent IPv6 straight out of the physical NIC — any app that resolved AAAA on its own (built-in DoH, hardcoded addresses) left the tunnel entirely. IPv6 is now captured and routed by the same rules as IPv4; the setting only suppresses AAAA answers, it is not a routing policy.

**TUN stack follows the platform**
- Windows keeps **gVisor** (the Win11 TCP stall workaround); macOS and Linux now default to the kernel **`system`** stack, which is faster and does not have that bug. Existing installs are re-defaulted once (with a startup log entry), explicit picks are recorded (`stackUserChosen`) and never overridden again, and the picker labels "recommended" per platform.

**Speed test that reflects reality**
- Node throughput is sampled with **4 parallel streams over 8 MB** instead of one 2 MB stream, and a node that stalls after sending data keeps the measured bytes instead of being reported unreachable — node ranking now predicts real page-load behaviour instead of TCP slow start.

**Fullscreen matches Chrome / Safari**
- Window fullscreen (F11, macOS green button, `Ctrl+Cmd+F`) keeps the tab strip and toolbar on every platform; only **HTML5 video fullscreen** takes over the whole window.

**Security**
- Linux without a keyring: Electron silently falls back to the hard-coded `basic_text` key, which only obfuscates credentials. PrismX now detects that backend and shows a warning in Settings instead of implying keychain-grade encryption.
- The AI agent endpoint file (which carries the local API token) is written `0600`.

**CI**
- The release matrix builds `darwin-x64` and `linux-arm64` alongside the existing targets and verifies the produced binaries really are the declared architecture (`lipo -archs` / `file`).

---

## 🩹 v1.5.15 — Hardening & browser fundamentals

A full audit pass fixed the issues that made the app feel like a demo rather than a browser:

**Storage & privacy**
- **Partition GC**: every tab owns a `persist:tab-*` Chromium profile; orphaned ones are now reclaimed on startup (kept: session / history / environments; 7-day grace for in-flight tabs, LRU cap beyond that).
- **No plaintext credentials on disk**: the generated `sing-box` configs are deleted as soon as the core has parsed them (browser core immediately, TUN core on stop) and purged on startup.
- **Keychain failures never destroy data**: an undecryptable secret now keeps its ciphertext (with a loud warning) instead of being overwritten with an empty string.

**Browser fundamentals**
- **Session restore / crash recovery** (Settings → General → "On startup", default *restore*).
- **Permission prompts** for camera / microphone / geolocation / notifications / clipboard / MIDI, with per-site "remember".
- **Built-in PDF viewer**, **tab search** (`Ctrl/⌘+Shift+A`), **tab mute**, **per-site zoom**, **bookmark HTML import/export**, **history search + per-entry delete**, and translate now opens in a new tab instead of navigating away.

**Environments (anti-detect workflow)**
- New **environment (profile)** model: named, reusable identities backed by their own partition, exit node, zoom and fingerprint.
- **Cookie import/export per environment**, environment JSON import/export.
- Optional **fingerprint overrides** per environment: timezone, `Accept-Language`, WebGL renderer, canvas noise toggle, WebRTC mode (`proxy-only` / `real`).
- **Fingerprint self-check**: one click scores the active tab (UA, webdriver, plugins, WebGL renderer, timezone, languages, hardware concurrency, canvas readability).

**Reliability**
- Core lifecycle (start / stop / reload) is now serialized — rapid toggles can no longer spawn two competing `sing-box` processes.
- Free-port pre-flight before every browser-core start (auto re-allocates a node port that is already bound).
- Windows IP-forwarding is rolled back when TUN fails to start, and **PAC (`AutoConfigURL`) is suspended/restored** alongside the fixed system proxy.
- AI skill runs clean up the tabs they opened; MCP config now launches the bundled Electron binary as Node (`ELECTRON_RUN_AS_NODE=1`), so **no system Node.js is required**.

**Platform**
- Linux: `Exec=env VAR=… /path/app` and `sh -c "…"` desktop entries now resolve to the real binary (previously collapsed into a bogus `/usr/bin/env` entry).
- macOS: bundle metadata is read with 8-way parallelism (first visit to App Routing is much faster); macOS 13+ limitation of "start hidden at login" is surfaced instead of silently ignored.

### Proxy assets (v1.5.16)

A **proxy asset** is a user-owned proxy (residential pool, static IP, your own server) that survives
subscription refreshes. Assets are materialized as extra runtime nodes (`asset_<id>`) with a stable
loopback port, so tabs, environments, app rules and TUN rules can bind them exactly like any node.

- **Bulk import** one per line: `host:port`, `host:port:user:pass`, `user:pass@host:port`,
  `socks5://user:pass@host:port#label`, or `ss/vmess/vless/trojan/hysteria2://` URIs.
- **Sticky sessions**: set a credential template such as `user-session-{sid}`; *Rotate* bumps the
  session id and restarts the core so the vendor hands out a new IP.
- **Vendor extract URLs**: paste a provider API endpoint; *Rotate* pulls a fresh proxy line from it.
- **Health**: per-asset latency / exit IP / consecutive failures (3 failures auto-mark it `dead`,
  a successful probe revives it), plus "Test all" with progress.
- **Concurrency guard**: `maxConcurrency` blocks opening more tabs than the plan allows.
- **Lifecycle**: pause / enable / delete, expiry timestamp, region tag, cost label and notes.
- Environments bind assets through the normal node picker; deleting an asset moves its tabs to direct.

### Asset automation & audit (v1.5.17)

- **Scheduled rotation**: set `stickyMinutes` on an asset; every minute PrismX rotates the ones whose sticky session expired (`autoRotate: false` opts out), batching up to 5 per pass and restarting the core once.
- **Failure-driven rotation**: after 3 consecutive probe failures an asset rotates automatically (2-minute cooldown, `rotateOnFailure: false` opts out), which is what keeps residential pools from silently dying.
- **Audit trail**: every rotate / failed rotate / probe / environment bind / pause / delete / import is recorded (newest first, capped at 500) with the environment name, so "why did every tab switch to a US IP today" is answerable from the UI.
- **Batch environments**: create up to 100 environments at once with a name prefix, all bound to the selected node or asset.
