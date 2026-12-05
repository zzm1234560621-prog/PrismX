# PrismX (棱镜工作台)

> **Multi-IP per-tab Chromium browser, Chrome extension workbench, AI Agent / MCP control hub, and Windows per-application TUN router — powered by Electron + React + TypeScript + `sing-box` (v1.14).**
>
> **基于 Electron + React + TypeScript + `sing-box` (v1.14) 构建的多 IP 标签页隔离浏览器、Chrome 扩展工作台、AI Agent / MCP 控制中枢与 Windows 本机应用分流套件。**

[English](#english) · [简体中文](#简体中文)

---

## English

### Overview

**PrismX** lets every browser tab and every desktop application speak through its own independent proxy exit IP — without affecting unrelated software on your machine — while giving AI agents (Claude Desktop, Cursor, Antigravity, MCP clients, or HTTP scripts) deterministic, token-efficient control over tabs, DOM elements, screenshots, and multi-IP parallel skills.

### Key Features

- **Edge / Chrome-Style Frameless Browser**
  - Launches straight into a familiar tabbed browser (`about:home` new tab + Bing/URL omnibox, dark/light theme, split view, in-page find `Ctrl+F`, zoom `50%–200%` / fullscreen `F11`, bookmarks `Ctrl+Shift+O`, history `Ctrl+H`, downloads `Ctrl+J`, page capture `Ctrl+Shift+S`, print `Ctrl+P`, and selective clear-browsing-data `Ctrl+Shift+Delete`).
  - Drag any tab out to detach into a new window, drag across top tab strips to merge back into another window, reorder tabs smoothly, or right-click tabs for quick window/split actions.
- **Strict Per-Tab IP & Storage Isolation**
  - Each tab runs in an isolated Chromium `Session` (`persist:tab-*` or `incognito-*`) pinned to its own local `127.0.0.1:<localPort>` `sing-box` `mixed` inbound, with `disable_non_proxied_udp` enforced for WebRTC and remote DNS resolution through the proxy.
- **Country Auto-Fastest Grouping, 24-Way Parallel Speed Test & Auto Failover**
  - Toggle between **Country Grouping** (`country:<CODE>` automatically routes to the lowest-latency healthy node in that country) and **All Nodes** list with search.
  - Built-in **24-way concurrent latency + exit-IP probing** (`ip-api.com` / `ipwho.is` / `ipify` / `checkip` fallback chain) plus automatic background health monitoring & failover (`CountryHealthMonitor`).
- **Universal Proxy Import**
  - Quick-add single **SOCKS5 / HTTP / HTTPS**, bulk `ip:port` / `ip:port:user:pass`, **Clash / Mihomo YAML** (`proxies:`), **WireGuard `.conf`**, **V2Ray / Xray / sing-box** URIs (`vmess://`, `vless://`, `trojan://`, `ss://`, `socks5://`, `http://`, `https://`, `hysteria2://`), Base64 subscriptions, and JSON configs.
- **Chrome Extensions Support (`.zip` / `.crx` / Unpacked Folder)**
  - Drag and drop `.zip` or `.crx` (CRX2/CRX3) packages or unpacked folders into the Extensions panel with built-in zip-slip path validation and `_locales` (`__MSG_*__`) metadata parsing.
  - Enabled extensions sync across persistent sessions with toolbar quick buttons, floating popup windows, and options pages (`chrome-extension://...`).
- **Windows Per-Application TUN Routing (`PrismXTUN`)**
  - Routes specific desktop software through distinct exit IPs or country groups via `sing-box` Windows TUN (`PrismXTUN`, `gvisor` stack, MTU `1500`), matching either **exact executable path (`process_path`)** (prioritized first so multiple installs of the same binary remain independent) or **process name (`process_name`)**.
  - Unmatched applications stay completely unaffected (`route.final: direct`, `dns.final: local-dns`), and Windows Internet Settings system proxy conflicts are automatically disabled during TUN sessions and restored on stop/exit.
- **AI Agent / MCP / CDP Control Hub**
  - **Local HTTP Control API** (`http://127.0.0.1:19222/api/v1`): localhost-bound only, blocks cross-origin requests carrying an `Origin` header, enables **Bearer Token authentication by default** (auto-generated token persisted to `state.json` & `agent-endpoint.json`), and includes a one-click Pause/Resume AI kill-switch.
  - **Zero-Dependency MCP Stdio Server** (`dist/mcp/server.cjs`, also bundled at `resources/scripts/mcp-server.cjs`): auto-discovers URL and Bearer token from `agent-endpoint.json`, exposing 20+ tools (`browser_snapshot`, `browser_screenshot`, `browser_click`, `browser_type`, `browser_set_tab_proxy`, `browser_install_extension_zip`, `browser_run_skill`, etc.).
  - **DOM & Background Multi-IP Intelligence**: traverses **open Shadow DOM** and **same-origin `iframe`s**, assigns compact `[eN]` element refs and Markdown snapshots, supports Set-of-Marks annotated screenshots, executes multi-IP skills across up to 6 background tabs simultaneously, and aggregates consecutive agent actions into replayable session tasks.
  - **Standard CDP Endpoint** (`http://127.0.0.1:9222`) for Playwright / Puppeteer / Chrome DevTools integrations.

### Quick Start

```powershell
# 1. Install dependencies (PowerShell: use npm.cmd)
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
npm.cmd install

# 2. Download sing-box v1.14 kernel binary (bin/sing-box.exe)
npm.cmd run download:singbox

# 3. Build and launch PrismX
npm.cmd start
```

### Build, Test & Package Standalone `.exe`

```powershell
npm.cmd run typecheck     # TypeScript check (tsc --noEmit)
npm.cmd run build         # Bundle main, preload, MCP server & renderer UI
npm.cmd test              # Run parser, sing-box check/run, extension, MCP/HTTP & per-app isolation tests
npm.cmd run package:win   # Package portable Windows app -> release/PrismX-win-x64/PrismX.exe
```

### Connecting MCP Clients (e.g. Claude Desktop / Cursor / Antigravity)

> Tip: In the **PrismX AI Hub -> 接口设置**, click **Copy MCP JSON** to copy the exact pre-filled path and token.

```json
{
  "mcpServers": {
    "prismx": {
      "command": "node",
      "args": ["C:/path/to/multiroute-browser/dist/mcp/server.cjs"]
    }
  }
}
```

When `PrismX.exe` is running, the MCP server automatically reads the live URL and Bearer token from `%APPDATA%/prismx/agent-endpoint.json` (with fallback to `PRISMX_API_URL` / `PRISMX_API_TOKEN` environment variables).

---

## 简体中文

### 项目简介

**PrismX（棱镜工作台）** 是一款专为多账号环境、自动化 Agent 与本机软件独立网络出口打造的 Windows 桌面工作台：让浏览器**每个标签页**与本机**不同软件**各自走独立代理 IP，同时确保**未配置规则的其他本机软件完全不受影响，继续本机直连**；并内置面向大模型优化的 **HTTP API + MCP Server + CDP** 控制中枢。

### 核心特性

- **Edge / Chrome 风格直达浏览器**
  - 打开即进入浏览器，无边框窗口搭配原生窗口控制与浅色 / 深色主题切换；支持书签星标（`Ctrl+D` / `Ctrl+Shift+O`）、历史记录（`Ctrl+H`）、下载管理（`Ctrl+J`）、页内查找（`Ctrl+F`）、缩放（`50%–200%` / `F11` 全屏）、双标签并排分屏、网页截图（`Ctrl+Shift+S`）、打印（`Ctrl+P`）以及分类清理浏览数据（`Ctrl+Shift+Delete`）。
  - 支持鼠标按住标签页向外拖出拆分为独立窗口、拖至其他窗口顶部标签栏合并、同窗口拖拽排序以及右键标签页快捷菜单。
- **每标签页独立 IP + 独立 Cookie / 存储隔离**
  - 每个标签页使用独立的 Chromium `Session`（`persist:tab-*` 或临时 `incognito-*`），绑定各自的 `127.0.0.1:<localPort>` `sing-box` 本地入口，并强制开启 WebRTC 防非代理 UDP 泄漏与远程 DNS 解析。
- **按国家自动最快归类 + 24 路并发测速与断线自动切换**
  - 新标签页与出口抽屉支持 **「按国家归类（自动选延迟最低健康节点）」** 与 **「显示全部节点」** 两种视图，悬停卡片自动探测并展示真实出口 IP 与地理位置。
  - 支持 **24 路并发测速 + 真实出口 IP 检测**，以及后台 `CountryHealthMonitor` 定时巡检与失效节点自动切换。
- **全能代理导入**
  - 支持快速手动添加 **SOCKS5 / HTTP / HTTPS**、批量 `ip:port(:user:pass)`、**Clash / Mihomo YAML**（`proxies:`）、**WireGuard `.conf`**，以及 **V2Ray / Xray / sing-box** 分享链接（`vmess://`、`vless://`、`trojan://`、`ss://`、`socks5://`、`http://`、`https://`、`hysteria2://`）、Base64 订阅与 JSON 配置。
- **Chrome 扩展插件支持（`.zip` / `.crx` / 解压目录）**
  - 支持直接拖拽 `.zip` 或 `.crx`（含 CRX2 / CRX3）插件包或选择解压目录导入，内置 Zip-Slip 路径安全校验与 `_locales` 多语言清单解析，工具栏显示快捷扩展图标并支持独立弹窗与选项页。
- **Windows 本机应用按进程 TUN 分流（未规则应用不受影响）**
  - 通过 `sing-box` 原生 Windows TUN 虚拟网卡（`PrismXTUN`，默认 `gvisor` 协议栈、MTU `1500`），按 **完整可执行文件路径（`process_path`，优先匹配，确保多路径同名程序互不干扰）** 或 **进程名（`process_name`）** 为本机不同软件分配不同出口节点、直连或拦截。
  - 未命中的其他本机软件默认直连（`route.final = direct`、`dns.final = local-dns`），不走代理；开启 TUN 时自动检测并临时关闭 Windows 系统代理以防分流冲突，停止或退出时自动还原并清理虚拟网卡与 helper 进程。
- **AI Agent / MCP / CDP 控制中枢**
  - **本地 HTTP Agent API**（`http://127.0.0.1:19222/api/v1`）：仅监听 `127.0.0.1`，拦截所有跨源 `Origin` 请求，**默认启用随机 32 位十六进制 Bearer Token 鉴权**，工作台侧边栏提供一键「暂停 / 恢复 AI 控制」急停开关。
  - **零依赖内置 MCP Server**（`dist/mcp/server.cjs` / 打包后 `resources/scripts/mcp-server.cjs`）：自动读取 `agent-endpoint.json` 中的端口与 Token，提供 20+ 工具（导航、截图、点击、输入、按键、等待、脚本、代理切换、扩展安装、多 IP 并发技能）。
  - **大模型友好的页面桥接**：结构化 Markdown 摘要 + `[eN]` 交互元素索引 + Set-of-Marks 标注截图，支持穿透 **开放 Shadow DOM** 与 **同源 `iframe`**；支持多路后台无焦点并发技能执行（最多 6 路 IP 并行对比）与 60 秒窗口内的连续操作任务聚合，可直接一键存为可复用技能。
  - **标准 CDP 接口**（`http://127.0.0.1:9222`）：可直接对接 Playwright、Puppeteer 等常规自动化工具。

### 快速开始

```powershell
# 1. 安装依赖（Windows PowerShell 建议使用 npm.cmd）
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
npm.cmd install

# 2. 下载 sing-box v1.14 内核（bin/sing-box.exe）
npm.cmd run download:singbox

# 3. 编译并启动
npm.cmd start
```

### 常用开发、测试与打包命令

- `npm.cmd run typecheck`：运行 TypeScript 类型检查（`tsc --noEmit`）
- `npm.cmd run build`：编译主进程 (`dist/main/index.cjs`)、预加载脚本 (`dist/preload/index.cjs`)、MCP Server (`dist/mcp/server.cjs`) 与前端界面 (`dist/renderer`)
- `npm.cmd test`：运行代理/订阅解析、`sing-box.exe check/run` 多 IP 端到端路由、扩展加载、Agent/MCP 服务及多软件进程分流隔离测试
- `npm.cmd run package:win`：打包绿色免安装 Windows 独立程序到 `release/PrismX-win-x64/PrismX.exe`

### MCP 客户端接入示例（Claude Desktop / Cursor / Antigravity）

> 提示：在桌面端 **「PrismX 棱镜 AI -> 接口设置」** 页面点击 **「复制 MCP JSON 配置」** 可一键复制当前环境的完整配置。

```json
{
  "mcpServers": {
    "prismx": {
      "command": "node",
      "args": ["C:/path/to/multiroute-browser/dist/mcp/server.cjs"]
    }
  }
}
```
