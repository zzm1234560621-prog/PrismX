<div align="center">

<img src="docs/assets/prismx-logo.svg" width="92" height="92" alt="PrismX Logo" />

# PrismX · 棱镜工作台

**一个工作台，让每个网页标签、每款桌面软件、每个 AI Agent 拥有各自独立的公网出口 IP。**

*基于 Electron 35 + React 19 + TypeScript + `sing-box` v1.14 构建的本地优先多 IP 隔离浏览器、Windows 本机软件精准分流工具、Chrome 扩展宿主与 MCP / CDP AI 控制中枢。*

[English](README.md) · [简体中文](README.zh-CN.md)

<p>
  <img src="https://img.shields.io/badge/Electron-35-47848F?style=flat-square&logo=electron&logoColor=white" alt="Electron 35" />
  <img src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=111" alt="React 19" />
  <img src="https://img.shields.io/badge/TypeScript-5.7-3178C6?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript 5.7" />
  <img src="https://img.shields.io/badge/内核-sing--box%20v1.14-6366F1?style=flat-square" alt="sing-box v1.14" />
  <img src="https://img.shields.io/badge/MCP-21%20个内置工具-10B981?style=flat-square" alt="MCP 21 Tools" />
  <img src="https://img.shields.io/badge/平台-Windows%20%7C%20macOS%20%7C%20Linux-0078D6?style=flat-square" alt="Windows | macOS | Linux" />
  <a href="https://github.com/zzm1234560621-prog/PrismX/stargazers">
    <img src="https://img.shields.io/github/stars/zzm1234560621-prog/PrismX?style=flat-square" alt="GitHub Stars" />
  </a>
  <a href="https://github.com/zzm1234560621-prog/PrismX/commits/main">
    <img src="https://img.shields.io/github/last-commit/zzm1234560621-prog/PrismX?style=flat-square" alt="Last Commit" />
  </a>
</p>

[为什么选择 PrismX](#-为什么选择-prismx) · [核心能力](#-核心能力) · [架构原理](#-架构原理) · [快速开始](#-快速开始) · [AI / MCP 接入](#-ai-agentmcp-与-cdp-接入) · [安全设计](#-安全与隐私默认加固)

</div>

---

## ✨ 为什么选择 PrismX？

传统代理客户端往往只能让全机（或所有浏览器窗口）共用同一个出口；商业指纹浏览器虽然支持多环境，但绑定云端账号、按月付费且难以同时管理本机桌面软件；单 IP AI 浏览器又无法同时以多个地区身份并发运行。

**PrismX（棱镜工作台）** 像三棱镜分光一样隔离每一束流量：你可以左标签走东京、右标签走洛杉矶、第三个标签本机直连；同时让桌面软件 A 走新加坡、软件 B 走美国，而微信、网盘或其他未配置软件**继续本机直连完全不受影响**；再通过内置 MCP / HTTP / CDP 接口把多 IP 并发浏览能力直接交给大模型使用。

| 维度对比 | 传统代理客户端 | 商业防关联指纹浏览器 | 普通 AI 浏览器 | **PrismX（棱镜工作台）** |
| :--- | :---: | :---: | :---: | :---: |
| **单标签页独立 IP + Cookie 隔离** | ❌ 全局共用出口 | ⚠️ 通常需整窗口切换 | ❌ 单一 IP | ✅ **单标签独立 `Session` + 独立本地端口** |
| **Chrome 式拖出独立窗口 / 跨窗合并 / 分屏** | ❌ 非浏览器 | ⚠️ 窗口绑定环境 | ⚠️ 基础功能 | ✅ **原生丝滑拖出拆窗、跨窗合并与左右分屏** |
| **精准按软件分流（不误伤其余软件）** | ⚠️ 多为全局 TUN | ❌ 无本机软件分流 | ❌ 无 | ✅ **优先按完整路径匹配，未配置默认直连** |
| **按国家自动最快 + 定时断线秒切** | ⚠️ 需手动切节点 | ❌ 固定绑定节点 | ❌ 无 | ✅ **24 路并发测速 + 后台定时巡检自动切换** |
| **原生 MCP + 多路并发 AI 技能** | ❌ 无 | ⚠️ 付费 API | ⚠️ 仅单路 IP | ✅ **零依赖 21 工具 MCP + 6 路后台并发技能** |
| **开源本地化与绿包分发** | ✅ 本地 | ❌ 云端依赖/收费 | ⚠️ 常绑定云服务 | ✅ **100% 本地配置，可打包绿色独立 `.exe`** |

---

## 🚀 核心能力

### 1. 多 IP 隔离 Chromium 工作台
- **每标签页独立 IP 与存储隔离**：每个标签页拥有独立的 Chromium `Session`（`persist:tab-*` 或无痕 `incognito-*`），各自绑定专属的 `127.0.0.1:<localPort>` `sing-box` `mixed` 入口（`21001+`），Cookie、LocalStorage 与缓存完全隔离。
- **防泄漏与指纹一致加固**：默认禁用非代理 UDP（WebRTC），支持**随出口国家自动对齐网页语言与时区**（`Accept-Language` / 时区），并可为高敏感标签页一键开启 **Canvas / WebGL / User-Agent / Platform 强防关联保护**。
- **Edge / Chrome 级体验与中英双语**：无边框窗口（macOS 原生交通灯）、**一键切换简体中文 / English 界面**、浅色/深色主题、左右分屏、书签（`Ctrl+D` / `Ctrl+Shift+O`）、历史记录、下载管理、页内查找、页面缩放、全屏、截图、打印及数据清理。
- **标签页跨窗口拖拽**：向上下左右拉出标签栏即可拆成独立窗口，拖回另一窗口顶部标签栏自动无缝合并。

### 2. Windows 本机软件精准 TUN 分流（`PrismXTUN`）
- **`gvisor` 协议栈 + 系统代理冲突防护**：通过独立提权助手 `scripts/tun-helper.cjs` 启动 `sing-box` 原生 Windows TUN（`PrismXTUN`，默认 `gvisor` 栈、MTU `1500`，彻底规避 Windows 11 `system` 栈 TCP 死锁）。开启时自动检测第三方系统代理（如 `127.0.0.1:10808`），支持**一键临时关闭**并在关闭 TUN 或退出 PrismX 时自动还原。
- **零误伤原则**：`route.final` 默认保持 `direct`，`dns.final` 默认为 `local-dns`，没有配置规则的任何本机软件**不会**被强行代理。
- **同程序多开路径隔离（`process_path` 优先）**：自动扫描已安装及运行中的软件后，新规则优先按**完整可执行文件路径（`process_path`）**生成并排在 `process_name` 之前，确保不同目录安装的同名程序互相独立；同时自动豁免 `sing-box.exe`（浏览器内核）防回环。
- **Clash API 实时流量与活跃连接监控**：双核均内置仅限本机回环访问的 `experimental.clash_api`，在「软件分流」和标签页抽屉实时展示上下行速率、累计流量、真实命中出站与直连泄露告警，并支持单条或批量断开连接。
- **规则导入导出与仅 IPv4 DNS**：支持将软件分流规则导出/导入为 JSON（跨设备按节点名自动匹配），并支持 IPv4 节点专用的 `ipv4_only` DNS 策略开关。

### 3. 按国家自动最快与后台故障自愈（`CountryHealthMonitor`）
- **国家自动最快（`country:<CODE>`）**：节点按国家/地区自动归类（日本、美国、新加坡、香港、马来西亚、德国等），标签页或软件规则选定 `日本 (最快)` 即动态指向当前延迟最低的健康节点。
- **24 路并发测速 + 多源出口 IP 探测**：内置 24 路并发延迟测试，并通过 `ip-api.com` → `ipwho.is` → `api.ipify.org` → `checkip.amazonaws.com` 多重兜底链探测真实出口 IP 与城市。
- **定时巡检与断线自动切换**：启动 3 秒后、选择过期节点时（超过 5 分钟或曾报错），以及后台按可配置周期（`2 / 5 / 10 / 30 分钟` 或关闭，默认 `5 分钟`）自动巡检现役最快节点；一旦发现现役节点超时或延迟高于 `1500 ms`，立即并发测试同国家备用节点并自动切换，仅在实际目标节点变化时热重载浏览器代理与 `PrismXTUN`，不打断健康连接。

### 4. PrismX 棱镜 AI 控制中枢（MCP + HTTP API + CDP）
- **AI 控制面板（`AI 模式`）**：统一展示已接入的 MCP / HTTP / CDP 客户端、AI Token 节省统计（结构化 `[eN]` 快照对比原始 HTML 字符）、实时操作审计日志、一键 **「暂停 / 恢复 AI 控制」急停开关**，以及可复用技能工作台。
- **多路 IP 后台并发技能**：内置及自定义技能支持同时勾选最多 **6 个**国家组或节点，在后台静默开启多个隔离标签页并行采集/验证而不抢占当前窗口焦点。
- **大模型友好的页面感知**：`pageBridge` 支持穿透 **开放 Shadow DOM** 与 **同源 `iframe`**，输出精简 Markdown 与 `[e1..eN]` 交互元素引用及 **Set-of-Marks** 标注截图，并将 60 秒窗口内的连续 Agent 操作自动聚合为可一键「存为 Skill」的历史任务。

### 5. Chrome 扩展插件支持与全能代理导入
- **Chrome 扩展（`.zip` / `.crx` / 解压目录）**：支持拖放或导入 `.zip`、`.crx`（CRX2 / CRX3）及解压目录，内置 Zip-Slip 路径安全校验与 `_locales` 多语言清单解析，工具栏显示扩展图标并支持独立弹窗与选项页。
- **订阅定时自动刷新与变更提示**：支持按小时/天（`1 / 6 / 12 / 24 小时`）后台自动刷新或一键「全部刷新」，在状态提示和订阅列表实时显示 `+新增 / -移除` 节点数。

---

## 🏗 架构原理

```mermaid
flowchart LR
  subgraph UI["渲染层 UI (React 19 + Vite)"]
    Browser["多标签浏览器 & 左右分屏"]
    Routing["软件分流 & 页内规则测速"]
    AiHub["PrismX 棱镜 AI & 多 IP 技能台"]
  end

  subgraph Main["Electron 35 主进程"]
    TM["TabManager (每标签独立 Session)"]
    HM["CountryHealthMonitor (定时巡检与自动切换)"]
    EM["ExtensionManager (.zip / .crx 扩展加载)"]
    AgentAPI["AgentControlServer (127.0.0.1:19222 + Bearer 鉴权)"]
    CDP["Chromium CDP (127.0.0.1:9222)"]
  end

  subgraph Core["sing-box v1.14 双核隔离"]
    BC["browser-core (每节点独立 mixed 127.0.0.1:21001+)"]
    TH["UAC 提权守护 -> tun-core (PrismXTUN / gvisor / MTU 1500)"]
  end

  Clients["AI 客户端 (Claude / Cursor / Antigravity / 脚本)"] -->|stdio MCP| MCP["prismx-mcp (dist/mcp/server.cjs)"]
  MCP -->|HTTP + Bearer| AgentAPI
  Clients -->|Playwright / Puppeteer| CDP
  AgentAPI --> TM
  Browser --> TM
  Routing --> TH
  HM -->|探测与故障切换| BC
  HM -->|目标变化时热重载| TH
  TM -->|每标签绑定端口| BC
  Apps["已配置分流的桌面软件 (按路径/进程名)"] -->|Wintun 流量| TH
  BC -->|各节点代理出口| Net(("多地区独立公网出口"))
  TH -->|命中走指定节点 · 未命中直连| Net
```

---

## ⚡ 快速开始

### 环境要求

- **操作系统**：Windows 10 / 11 (x64)、macOS 13+ (Apple Silicon / Intel) 或 Linux (x64 / arm64)
- **运行环境**：Node.js 22+（推荐 Node 24 LTS）与 npm（Windows PowerShell 下建议使用 `npm.cmd`）
- **权限说明**：日常多 IP 浏览、扩展、AI/MCP 与测速仅需普通用户权限；仅在启动 **「软件分流 (TUN)」** 时请求一次系统提权（Windows UAC / macOS 管理员弹窗 / Linux `pkexec`）。

### 源码启动

```powershell
# 1. 安装依赖（国内网络可先设置 Electron 镜像）
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
npm.cmd install

# 2. 下载 sing-box v1.14 内核 -> bin/sing-box.exe
npm.cmd run download:singbox

# 3. 编译并启动 PrismX
npm.cmd start
```

### 常用开发、测试与打包命令

| 命令 | 说明 |
| :--- | :--- |
| `npm.cmd run typecheck` | 运行全工程 TypeScript 类型检查（`tsc --noEmit`）。 |
| `npm.cmd run build` | 编译主进程 (`dist/main/index.cjs`)、预加载 (`dist/preload/index.cjs`)、MCP 服务 (`dist/mcp/server.cjs`) 与前端 (`dist/renderer/`)。 |
| `npm.cmd test` | 运行 **7 个测试套件 / 27 项测试**（代理/订阅解析、真实 `sing-box check/run` 多 IP 验证、国家分组、`.zip`/CRX3 扩展、HTTP/MCP 服务与并发技能、`CountryHealthMonitor` 故障切换及 `process_path` 优先级）。 |
| `electron . --smoke-test` | 无窗口启动 Electron 冒烟自检，验证 IPC、`TabManager`、`ExtensionManager` 与 `sing-box` 生命周期（`SMOKE_TEST_OK`）。 |
| `npm.cmd run package:win` | 打包绿色免安装 Windows 独立程序至 `release/PrismX-win-x64/PrismX.exe`。 |
| `npm run package:mac` | 打包 macOS 应用至 `release/PrismX-darwin-<arch>/PrismX.app`（支持自动生成 `.dmg`）。 |
| `npm run package:linux` | 打包 Linux 独立目录至 `release/PrismX-linux-<arch>/prismx`（含 `.desktop` 文件）。 |

---

## 🤖 AI Agent、MCP 与 CDP 接入

### 1. 通过 MCP 接入（Claude Desktop / Cursor / Antigravity）

在桌面端 **「AI 模式 -> 接口设置」** 页面直接点击 **「复制 MCP JSON 配置」** 即可复制完整路径配置，或在 MCP 客户端配置文件中加入：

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

PrismX 运行期间，零依赖的 MCP Server 会自动从 `%APPDATA%/prismx/agent-endpoint.json` 读取当前 API 地址与 Bearer Token（也可通过环境变量 `PRISMX_API_URL`、`PRISMX_API_TOKEN` 覆盖）。

<details>
<summary><strong>查看全部 21 个内置 MCP 工具清单（点击展开）</strong></summary>

| 分类 | 工具名称 | 用途说明 |
| :--- | :--- | :--- |
| **健康与节点发现** | `browser_health`, `browser_list_nodes` | 检查 API/CDP 运行状态；列出可用代理节点、延迟、国家与出口 IP。 |
| **标签页与窗口** | `browser_list_tabs`, `browser_create_tab`, `browser_close_tab`, `browser_activate_tab`, `browser_detach_tab` | 按指定节点或 `country:<CODE>` 新建标签页、激活/关闭或拆分为独立窗口。 |
| **导航与页面感知** | `browser_navigate`, `browser_snapshot`, `browser_screenshot` | 打开网址；提取精简 `[eN]` 交互元素快照（穿透 Shadow DOM 与同源 iframe）与 Set-of-Marks 截图。 |
| **精确交互操作** | `browser_click`, `browser_type`, `browser_press_key`, `browser_select`, `browser_scroll`, `browser_wait`, `browser_eval` | 通过 `[eN]` 引用或选择器点击、输入、按键、选择、滚动、等待或执行脚本。 |
| **分流、扩展与技能** | `browser_set_tab_proxy`, `browser_install_extension_zip`, `browser_list_skills`, `browser_run_skill` | 运行中热切换标签页出口 IP、导入 `.zip`/`.crx` 扩展、查询并多路并发运行技能。 |

</details>

### 2. 本地 HTTP Control API（`127.0.0.1:19222`）

接口默认开启 Bearer Token 鉴权（可在 **AI 模式** 中复制 Token，或读取 `%APPDATA%/prismx/agent-endpoint.json`）：

```powershell
# PowerShell 示例：新建日本节点标签页并获取精简 DOM 快照
$headers = @{ Authorization = "Bearer <YOUR_TOKEN>"; "X-Agent-Client" = "my-script" }
$tab = Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:19222/api/v1/tabs" `
  -Headers $headers -ContentType "application/json" `
  -Body '{"url":"https://api.ip.sb/geoip","nodeId":"country:JP"}'
Invoke-RestMethod -Uri "http://127.0.0.1:19222/api/v1/tabs/$($tab.tab.id)/snapshot" -Headers $headers
```

### 3. 标准 CDP 调试端点（`127.0.0.1:9222`）

默认开启，可直接对接 Playwright、Puppeteer 或 Chrome DevTools。

---

## 🌐 支持的代理协议与导入格式

| 类型 | 支持详情 |
| :--- | :--- |
| **分享链接** | `vmess://`、`vless://`（含 Reality / XTLS / WS / gRPC）、`trojan://`、`ss://`（SIP002 与传统 Base64）、`hysteria2://`、`socks://` / `socks5://`、`http://` / `https://` |
| **订阅与配置** | Base64 多行订阅、Clash / Mihomo YAML（`proxies:`）、V2Ray/Xray/sing-box JSON、WireGuard `.conf`（`[Interface]` + `[Peer]`） |
| **批量文本** | `ip:port`、`ip:port:user:pass`（导入时可选默认 SOCKS5 或 HTTP 协议） |

---

## 🔐 安全与隐私默认加固

- **仅限本机回环**：`AgentControlServer` 仅监听 `127.0.0.1`，并拒绝一切携带 `Origin` 请求头的跨源浏览器访问（返回 `403`）。
- **默认启用随机 Bearer Token**：首次初始化自动生成 32 位十六进制随机密钥（`requireAuth: true`），避免本机未授权进程随意操控浏览器。
- **一键急停**：AI 控制中枢提供即时暂停开关，暂停期间所有外部操控请求返回 `423 Locked`。
- **Zip-Slip 路径防护**：解析 `.zip` / `.crx` 扩展时严格拦截 `..` 目录穿越及绝对路径。
- **退出自动清理还原**：`tun-helper.cjs` 内置父进程存活看门狗，PrismX 退出或停止 TUN 时自动清理虚拟网卡并恢复此前临时关闭的 Windows 系统代理。

---

## 📁 项目结构

```text
PrismX/
├── docs/assets/
│   └── prismx-logo.svg              # PrismX 几何视觉标识 SVG
├── scripts/
│   ├── build-main.mjs               # 主进程、预加载与 MCP Server 的 esbuild 打包脚本
│   ├── download-singbox.mjs         # 下载官方 sing-box v1.14 Windows 二进制内核
│   ├── package-win.mjs              # 打包绿色独立版 release/PrismX-win-x64/PrismX.exe
│   ├── run-tests.mjs                # 使用 Node 测试运行器执行 tests/core.test.ts
│   └── tun-helper.cjs               # Windows UAC 提权 TUN 生命周期与 IPC 守护进程
├── src/
│   ├── main/
│   │   ├── agent/                   # 本地 HTTP API (agentServer.ts) 与 DOM 桥接 (pageBridge.ts)
│   │   ├── browser/                 # 标签页与 Session 隔离 (tabManager.ts)、扩展加载 (extensionManager.ts)
│   │   ├── core/                    # sing-box 配置构建、核心管理、测速、定时巡检与系统代理辅助
│   │   ├── parsers/                 # 通用 URI / YAML / WireGuard / JSON 代理导入解析
│   │   ├── storage/                 # 原子持久化与旧版配置自动迁移 (store.ts)
│   │   ├── system/                  # Windows 已安装与运行中进程扫描 (processScanner.ts)
│   │   └── index.ts                 # Electron 主进程入口、窗口管理、IPC、CDP 与多 IP 技能调度
│   ├── mcp/
│   │   └── server.ts                # 零依赖 stdio MCP Server（21 个工具）
│   ├── preload/
│   │   └── index.ts                 # contextBridge 安全预加载桥
│   ├── renderer/
│   │   ├── components/              # BrowserWorkspace、AiHubView、AppRoutingView、NodesView、SettingsView 等
│   │   └── lib/                     # 类型化 IPC 封装、图标、主题与格式化工具
│   └── shared/
│       ├── countryGroups.ts         # 国家地区自动识别与最快健康节点解析
│       └── types.ts                 # 前后端共享 TypeScript 类型契约
└── tests/
    └── core.test.ts                 # 7 个测试套件 / 27 项自动化测试（含真实 sing-box 与 MCP/HTTP）
```

---

## 🗺 后续规划

- [x] GitHub Actions Windows / macOS / Linux 三端自动化构建 CI（`.github/workflows/build.yml`）
- [x] macOS & Linux 平台 TUN、进程扫描与提权守护适配（`utun`、`prismx0`、`.app` / `/proc`）
- [x] 可选按出口国家自动对齐的时区 / 语言 / Canvas / WebGL / UA 防关联保护
- [x] 接入 `sing-box` Clash API 实时展示每条分流规则与标签页流量/活跃连接
- [x] 订阅定时自动刷新、软件分流规则导入导出与中英双语界面

---

## ⚠️ 使用声明

本项目仅用于合法的网络工程调试、多地区服务质量验证、本地化测试、浏览器环境隔离与 AI Agent 自动化研究。请严格遵守所在地区法律法规及目标站点的服务条款。
