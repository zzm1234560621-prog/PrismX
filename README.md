<div align="center">

<img src="docs/assets/prismx-logo.svg" width="92" height="92" alt="PrismX Logo" />

# PrismX

**One workspace. Every browser tab, desktop app, and AI agent on its own exit IP.**

*Local-first multi-IP Chromium browser, surgical Windows per-app TUN router, Chrome `.zip`/`.crx` extension host, and MCP/CDP AI agent workbench — powered by Electron + React + `sing-box` v1.14.*

[English](README.md) · [简体中文](README.zh-CN.md)

<p>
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

[Why PrismX?](#-why-prismx) · [Features](#-core-capabilities) · [Architecture](#-architecture) · [Quick Start](#-quick-start) · [MCP & AI API](#-ai-agent-mcp--cdp-integration) · [Security](#-security--privacy-by-default)

</div>

---

## ✨ Why PrismX?

Traditional proxy clients force your entire operating system—or every browser tab—through one shared exit at a time. Commercial anti-detect browsers lock automation behind closed subscriptions. Single-IP AI browsers expose only one network identity.

**PrismX** refracts traffic like a prism: open a Tokyo tab, a Los Angeles tab, and a direct local tab side by side; route two desktop apps (even two separate installs of the exact same `.exe`) through different countries while leaving every other program untouched on direct internet; and let AI agents drive all of them concurrently over native MCP, HTTP, or CDP.

| Capability | Traditional VPN / Proxy Clients | Commercial Anti-Detect Browsers | Single-IP AI Browsers | **PrismX** |
| :--- | :---: | :---: | :---: | :---: |
| **Per-Tab Exit IP + Storage Isolation** | ❌ Shared system exit | ⚠️ Whole-profile window only | ❌ Single IP | ✅ **Per-tab `Session` + dedicated proxy port** |
| **Chrome-Style Tab Tear-Off & Split View** | ❌ Not a browser | ⚠️ Window-bound | ⚠️ Basic | ✅ **Cross-window tear-off/merge & split view** |
| **Surgical Per-App TUN (`process_path` first)** | ⚠️ Global TUN / manual rules | ❌ None | ❌ None | ✅ **Default `direct`; unmatched apps untouched** |
| **Auto Country-Fastest + Live Failover** | ⚠️ Manual switching | ❌ Static per profile | ❌ N/A | ✅ **24-way speedtest + scheduled failover** |
| **Native MCP + Multi-IP Parallel AI Skills** | ❌ None | ⚠️ Paid Puppeteer APIs | ⚠️ Single IP | ✅ **Built-in 21-tool MCP + 6-way skill runner** |
| **Local-First & Zero Telemetry** | ✅ Local | ❌ Cloud sync / SaaS fee | ⚠️ Often cloud-gated | ✅ **100% local state + portable `.exe`** |

---

## 🚀 Core Capabilities

### 1. Multi-IP Isolated Chromium Browser
- **Strict Per-Tab Isolation**: Every tab runs in its own Chromium `Session` (`persist:tab-*` or `incognito-*`) pinned to a dedicated `127.0.0.1:<localPort>` `sing-box` `mixed` inbound (`21001+`). Cookies, cache, localStorage, and IP identities never leak across tabs.
- **WebRTC, Fingerprint & DNS Leak Hardening**: Enforces `disable_non_proxied_udp`, routes tab DNS through each tab's proxy outbound, supports automatic **exit-country language & timezone alignment** (`Accept-Language`, `Intl` locale, CDP timezone), and provides optional **per-tab Canvas / WebGL / User-Agent / Platform anti-association protection**.
- **Edge / Chrome Workflow & Bilingual UI**: Frameless window (Windows/Linux) or native traffic-light `hiddenInset` titlebar (macOS), **Chinese / English UI switcher**, `about:home` quick-route hub, light/dark themes, split view, bookmarks, history, downloads, find-in-page, zoom, fullscreen, screenshots, and printing.
- **Natural Tab Tear-Off & Merging**: Drag any tab out past the strip to spawn an independent window, or drag a tab back onto another window's tab bar to merge it seamlessly.

### 2. Surgical Windows Per-App TUN Router (`PrismXTUN`)
- **`gvisor` Stack + Auto System-Proxy Guard**: Runs an elevated Windows helper (`scripts/tun-helper.cjs`) spawning `sing-box` TUN (`PrismXTUN`, `gvisor` stack, MTU `1500`). Automatically detects active Windows Internet Settings proxies (e.g., third-party `127.0.0.1:10808`), lets you temporarily disable them in one click to avoid TUN bypass, and restores them automatically on stop or app exit.
- **Zero Collateral Routing**: `route.final` is `direct` (unless customized) and `dns.final` is `local-dns` — applications without a matching rule continue using your normal local connection unaffected.
- **Multi-Install Safe (`process_path` Priority)**: Rules created from the auto-scanned app list match by full executable path (`process_path`) before `process_name`, keeping two installations of the same binary (e.g., two Slack/Discord/Python builds) on independent routes, while built-in loop prevention keeps `sing-box.exe` (`browser-core`) traffic direct.
- **Live Clash API Traffic & Active Connections**: Both `browser-core` and `tun-core` expose authenticated loopback Clash API endpoints (`experimental.clash_api`) so you can inspect per-rule and per-tab real-time upload/download throughput, hit outbounds (catching any accidental direct leaks), and disconnect active connections.
- **JSON Rule Import / Export & IPv4-Only DNS**: Export/import per-app routing rules across devices with node-name fallback, and toggle `ipv4_only` DNS strategy when using IPv4-only nodes.

### 3. Country Auto-Fastest Grouping & Self-Healing Failover
- **Country Buckets (`country:<CODE>`)**: Nodes are automatically grouped by country/region (`JP`, `US`, `SG`, `HK`, `MY`, `DE`, etc.). Assigning `country:JP` to a tab or app automatically resolves to the lowest-latency healthy node in Japan.
- **24-Way Concurrent Speedtest & Exit IP Chain**: Probes up to 24 nodes in parallel and verifies real exit IPs via a multi-provider fallback chain (`ip-api.com` → `ipwho.is` → `api.ipify.org` → `checkip.amazonaws.com`).
- **Background `CountryHealthMonitor`**: Runs on startup (`3s`), on stale selection (`> 5 min` or error), and on a configurable interval (`2 / 5 / 10 / 30 min` or off). If an active country winner times out or slows above `1500 ms`, it immediately probes backup nodes in that country, fails over, refreshes affected browser sessions, and hot-reloads `PrismXTUN` only when resolved targets actually change.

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
    BC["browser-core (mixed 127.0.0.1:21001+)"]
    TH["UAC Helper -> tun-core (PrismXTUN / gvisor / MTU 1500)"]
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

### Prerequisites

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
| `npm.cmd test` | Run all **7 test suites / 27 tests** (proxy parser, real `sing-box check/run`, country grouping, `.zip`/CRX3 extensions, HTTP/MCP server + skills, `CountryHealthMonitor` failover, and `process_path` priority). |
| `electron . --smoke-test` | Boot Electron headlessly to verify IPC registration, `TabManager`, `ExtensionManager`, and `sing-box` lifecycle (`SMOKE_TEST_OK`). |
| `npm.cmd run package:win` | Package standalone portable Windows build into `release/PrismX-win-x64/PrismX.exe`. |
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
      "command": "node",
      "args": ["C:/path/to/PrismX/dist/mcp/server.cjs"]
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

- **Loopback-Only Control Plane**: `AgentControlServer` binds exclusively to `127.0.0.1` and rejects any browser cross-origin request carrying an `Origin` header (`403 Forbidden`).
- **Auto-Generated Bearer Token**: Fresh installs automatically generate a 32-character random hex token (`requireAuth: true`) shared locally via `agent-endpoint.json`.
- **One-Click AI Kill-Switch**: Immediately pause all external MCP/HTTP mutations (`423 Locked`) from the AI Hub header without closing your browser tabs.
- **Zip-Slip Protection**: `.zip` and `.crx` extension extractors reject `..` traversal or absolute paths before writing any file to disk.
- **Clean Network Teardown**: `tun-helper.cjs` watches parent PID liveness, terminates `sing-box` TUN cleanly when PrismX exits, and automatically restores any Windows system proxy disabled during TUN activation.

---

## 📁 Project Structure

```text
PrismX/
├── docs/assets/
│   └── prismx-logo.svg              # PrismX geometric SVG logo
├── scripts/
│   ├── build-main.mjs               # esbuild bundler for main, preload & MCP server
│   ├── download-singbox.mjs         # Downloads official sing-box v1.14 Windows binary
│   ├── package-win.mjs              # Packages standalone release/PrismX-win-x64/PrismX.exe
│   ├── run-tests.mjs                # Runs tests/core.test.ts via Node test runner
│   └── tun-helper.cjs               # Elevated UAC Windows TUN lifecycle & IPC daemon
├── src/
│   ├── main/
│   │   ├── agent/                   # HTTP API server (agentServer.ts) & DOM bridge (pageBridge.ts)
│   │   ├── browser/                 # Tab/Session isolation (tabManager.ts) & .zip/.crx extensions (extensionManager.ts)
│   │   ├── core/                    # sing-box config builder, manager, node tester, health monitor & system proxy helper
│   │   ├── parsers/                 # Universal URI/YAML/WireGuard/JSON proxy parser
│   │   ├── storage/                 # Atomic state persistence & legacy data migration (store.ts)
│   │   ├── system/                  # Windows installed & running app scanner (processScanner.ts)
│   │   └── index.ts                 # Electron main entrypoint, windows, IPC, CDP & skill runner
│   ├── mcp/
│   │   └── server.ts                # Zero-dependency stdio MCP server (21 tools)
│   ├── preload/
│   │   └── index.ts                 # Context-isolated IPC bridge
│   ├── renderer/
│   │   ├── components/              # BrowserWorkspace, AiHubView, AppRoutingView, NodesView, SettingsView, etc.
│   │   └── lib/                     # Typed preload wrapper, icons, themes & formatters
│   └── shared/
│       ├── countryGroups.ts         # Country detection & fastest healthy node resolution
│       └── types.ts                 # Shared TypeScript contracts
└── tests/
    └── core.test.ts                 # 7 suites / 27 automated tests (unit + real sing-box + MCP/HTTP)
```

---

## 🗺 Roadmap

- [x] GitHub Actions CI matrix across Windows, macOS & Linux (`.github/workflows/build.yml`)
- [x] macOS & Linux TUN / helper parity (`utun`, `prismx0`, `.app` / `/proc` scanner, `osascript` / `pkexec` elevation)
- [x] Opt-in per-tab Canvas / WebGL / UA / Timezone / Language fingerprint presets aligned to exit country
- [x] Built-in live traffic, active connections & per-rule bandwidth metrics from `sing-box` Clash API
- [x] Scheduled subscription auto-refresh, JSON app-rule import/export & Chinese/English UI switcher

---

## ⚠️ Disclaimer

PrismX is built strictly for legitimate network engineering, multi-region QA testing, localization verification, isolated browser workspaces, and AI agent research. Users are solely responsible for complying with applicable local laws, network policies, and target service terms of use.
