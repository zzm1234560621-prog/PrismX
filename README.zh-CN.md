<div align="center">

<img src="docs/assets/prismx-logo.svg" width="92" height="92" alt="PrismX Logo" />

# PrismX · 棱镜工作台

**一个工作台，让每个网页标签、每款桌面软件、每个 AI Agent 拥有各自独立的公网出口 IP。**

*基于 Electron 35 + React 19 + TypeScript + `sing-box` v1.14 构建的跨平台（Windows / macOS / Linux）本地优先多 IP 隔离浏览器与**精准软件分流工具**（按软件/路径独立指定出口 IP，未配置软件默认直连不误伤；`gvisor` + MTU `9000` + `<1ms` FakeIP + 原生 `urltest` + QUIC 智能回落 + 绕过大陆）、Chrome 扩展宿主与 MCP / CDP AI 控制中枢。*

[English](README.md) · [简体中文](README.zh-CN.md)

<p>
  <a href="https://github.com/zzm1234560621-prog/PrismX/releases/latest">
    <img src="https://img.shields.io/github/v/release/zzm1234560621-prog/PrismX?style=flat-square&color=10B981&label=%E6%9C%80%E6%96%B0%E7%89%88%E6%9C%AC" alt="Latest Release" />
  </a>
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

[为什么选择 PrismX](#-为什么选择-prismx) · [核心能力](#-核心能力) · [架构原理](#-架构原理) · [下载与快速开始](#-快速开始) · [AI / MCP 接入](#-ai-agentmcp-与-cdp-接入) · [安全设计](#-安全与隐私默认加固)

</div>

---

## ✨ 为什么选择 PrismX？

传统代理客户端往往只能让全机（或所有浏览器窗口）共用同一个出口；商业指纹浏览器虽然支持多环境，但绑定云端账号、按月付费且难以同时管理本机桌面软件；单 IP AI 浏览器又无法同时以多个地区身份并发运行。

**PrismX（棱镜工作台）** 像三棱镜分光一样隔离每一束流量：你可以左标签走东京、右标签走洛杉矶、第三个标签本机直连；同时让桌面软件 A 走新加坡、软件 B 走美国，而微信、网盘或其他未配置软件**继续本机直连完全不受影响**；再通过内置 MCP / HTTP / CDP 接口把多 IP 并发浏览能力直接交给大模型使用。

| 维度对比 | 传统代理客户端 | 商业防关联指纹浏览器 | 普通 AI 浏览器 | **PrismX（棱镜工作台）** |
| :--- | :---: | :---: | :---: | :---: |
| **单标签页独立 IP + Cookie 隔离** | ❌ 全局共用出口 | ⚠️ 通常需整窗口切换 | ❌ 单一 IP | ✅ **单标签独立 `Session` + 独立本地端口** |
| **Chrome 式拖出独立窗口 / 跨窗合并 / 分屏** | ❌ 非浏览器 | ⚠️ 窗口绑定环境 | ⚠️ 基础功能 | ✅ **原生丝滑拖出拆窗、跨窗合并与左右分屏** |
| **精准按软件分流（不误伤其余软件）** | ⚠️ 多为全局 TUN | ❌ 无本机软件分流 | ❌ 无 | ✅ **三端支持（`PrismXTUN`/`utun`/`prismx0`），未配置默认直连** |
| **按国家自动最快 + 零中断热切** | ⚠️ 需手动切节点 | ❌ 固定绑定节点 | ❌ 无 | ✅ **内核 `urltest` 热切 + EWMA/丢包/带宽 (`MB/s`) 综合选路** |
| **原生 MCP + 多路并发 AI 技能** | ❌ 无 | ⚠️ 付费 API | ⚠️ 仅单路 IP | ✅ **零依赖 21 工具 MCP + 6 路后台并发技能** |
| **本地优先与隐私安全** | ⚠️ 常明文配置 | ❌ 云端依赖/收费 | ⚠️ 常绑定云服务 | ✅ **系统密钥库加密持久化 + 三端一键安装包** |

---

## 🚀 核心能力

### 1. 多 IP 隔离 Chromium 工作台、「伪装模式」与历史会话恢复
- **每标签页独立 IP、秒开切线与内核 `urltest` 热切**：每个标签页拥有独立的 Chromium `Session`（`persist:tab-*` 或无痕 `incognito-*`），各自绑定专属 `127.0.0.1:<localPort>` `sing-box` `mixed` 入口（`21001+`）；内置空闲备用标签预热、Chrome 式自动缩窄标签栏、非阻塞秒切国家/节点与最近 6 个网页标签零闪烁保活；选定「按国家自动最快」时自动接入 `40001+` 原生 `urltest` 测速组实现无感秒切。
- **一键「伪装模式」+ 常态 Chrome 基线伪装**：即使未开启伪装，普通标签页也会自动剥离 `Electron/` / `prismx/` UA 标识、补全 `"Google Chrome"` Client Hints 与 `window.chrome` 基线并关闭 `AutomationControlled`。开启工具栏或抽屉中的 **「伪装」** 后，自动通过 `tab-stealth.cjs` 主世界预加载（跨站跳转不失效）对齐**真实端口出口城市时区 / 语言 / `Accept-Language` / 地理位置**，支持 **OS 伪装策略**（`自动` 在代理下伪装为桌面 Linux 与合成 Linux 字体并拦截 Canvas 字体探针），拦截 proxied IPv6 探测与 WebRTC 漏泄，并提供 **`Function.prototype.toString` + Canvas / WebGL / AudioContext / DOMRect / Battery / MediaDevices** 全维度防关联。
- **历史会话原 Cookie / 环境恢复 & 防损坏下载**：非无痕浏览会自动记录 `{ partition, nodeId, fingerprintProtection, zoomFactor }`（含 SPA 路由与实时标题）；在历史记录中点击条目可直接**恢复当时的 Cookie、登录态、出口节点、指纹保护与缩放比例**继续浏览（同站新窗口自动继承原登录 Cookie）。下载文件先写入 `.crdownload` 完成后原子重命名，支持超长路径自动截断与工具栏实时进度显示。
- **Edge / Chrome 体验、开机自启与双语设置**：无边框窗口（macOS 原生交通灯）、设置内一键切换简体中文 / English、支持**三端开机自启（含静默最小化）**、浅色/深色主题、左右分屏、拖出拆窗与跨窗合并、书签、页内查找、截图与打印。

### 2. 三端精准软件分流（`PrismXTUN` / `utun` / `prismx0`）
- **已安装软件扫描、进程拾取与同软件多开分流**：内置 **「软件分流」** 面板，支持自动扫描系统已安装应用与运行中进程（或直接选取 `.exe` / `.app` / 可执行文件），为任意软件——甚至**同一款软件安装在不同目录的多个副本**——单独绑定不同国家或固定出口节点，并支持规则内测速与导出/导入分享。
- **零误伤默认直连（精确路径优先）**：`route.final` 默认 `direct`，`dns.final` 默认 `local-dns`，未纳入规则的微信、网盘、游戏或其他程序全部走本机直连；按完整 `process_path` → 安装目录前缀 → `process_name` 优先级匹配。
- **`gvisor` 栈 + `MTU 9000` + 环路/代理冲突自动防护**：通过独立提权助手 `scripts/tun-helper.cjs`（Windows UAC / macOS `osascript` / Linux `pkexec`）启动 `sing-box` TUN（默认 `gvisor` 栈、`MTU 9000`、`independent_cache: true` 与 `tun-cache.db` FakeIP 缓存持久化）。开启时自动暂停 Windows 热点/ICS 转发环路与冲突的系统代理（如 `127.0.0.1:10808`），三端退出或停止 TUN 时自动清理并刷新系统 DNS 缓存。
- **`<1ms` FakeIP 快路径、QUIC 智能回落与绕过大陆**：代理应用直走本地 `<1ms` FakeIP（局域网后缀优先本地 DNS），免去逐域名远端 DoH 往返；默认开启 **拦截代理 UDP/443（`blockQuicOnProxy`）**，让走 TCP/WS 节点的网页和 AI 客户端 0ms 回落 TCP/TLS（自动放行 Hysteria2 / WireGuard）；支持一键开启 **Bypass CN** 让代理软件直连国内站点与 CDN。
- **Clash API 实时流量与活跃连接（防跳回）**：实时展示各软件与标签页的速率、累计流量与真实命中出站，支持独立限高滚动 + 表头吸顶且禁用滚动锚定（`overflow-anchor: none`），刷新不回弹。

### 3. 全协议加速引擎与选路算法（`CountryHealthMonitor`）
- **热连接 RTT、真实带宽测速 (`MB/s`) 与传输调优**：延迟测速采用 HTTP Keep-Alive 复温请求（默认 `8` 并发防 NAT 拥塞）；节点列表支持一键测试真实下载带宽（`MB/s`）；自动将 WebSocket `?ed=2048` 转为 sing-box 0-RTT `max_early_data`、解析 Hysteria2 `up_mbps` / `down_mbps`，并为出站统一附加 `connect_timeout: 5s`、`tcp_keep_alive: 60s`、`udp_fragment: true`。
- **EWMA + 丢包惩罚 + 迟滞防抖**：选路综合 EWMA 平滑延迟（$\alpha = 0.35$）、滑动窗口成功率、连续失败惩罚与下载带宽，并用 20%/50ms 迟滞防抖避免抖动乱跳；2 个及以上健康节点的国家自动生成内核 `urltest` 组（`tolerance: 50`，不断现有连接），后台持续刷新高分备用节点与久未测节点。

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
    BC["browser-core (mixed 21001+ & 国家 urltest 40001+)"]
    TH["提权守护 -> tun-core (PrismXTUN/utun · gvisor · MTU 9000 · FakeIP)"]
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

### 直接下载安装包（推荐）

前往 **[GitHub Releases 最新版本](https://github.com/zzm1234560621-prog/PrismX/releases/latest)** 下载对应系统安装包：

- **Windows (x64 一键安装包)**：`PrismX-Setup-<version>-x64.exe`（免管理员权限安装、自动关闭旧进程覆盖升级并创建桌面图标）
- **Windows (x64 便携压缩包)**：`PrismX-<version>-win-x64-portable.zip`
- **macOS (Apple Silicon `arm64`)**：`PrismX-<version>-darwin-arm64.dmg`
- **macOS (Intel `x64`)**：`PrismX-<version>-darwin-x64.dmg`
- **Linux (`x64`)**：`PrismX-<version>-linux-x64.tar.gz`
- **Linux (`arm64`)**：`PrismX-<version>-linux-arm64.tar.gz`

内置更新器**严格按架构匹配**安装包：不会跨架构安装，匹配不到时会明确提示"当前架构暂无安装包"。

### 环境要求（从源码构建）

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
| `npm.cmd test` | 运行 **15 个测试套件（50+ 项检查）**（代理 `?ed=`/Hysteria2 解析、节点安全提示、`safeStorage` 加密、`urltest`/绕过大陆/QUIC 配置、真实 `sing-box` 多出口验证、扩展、MCP/HTTP、故障切换、开机自启与带宽测速）。 |
| `electron . --smoke-test` | 无窗口启动 Electron 冒烟自检，验证 IPC、`TabManager`、`ExtensionManager` 与 `sing-box` 生命周期（`SMOKE_TEST_OK`）。 |
| `npm.cmd run package:win` | 打包绿色免安装 Windows 独立程序至 `release/PrismX-win-x64/PrismX.exe`。 |
| `npm.cmd run package:installer` | 打包 Windows 程序并用 Inno Setup 6 生成 `PrismX-Setup-<version>-x64.exe`、便携 zip 与 `SHA256SUMS.txt`。 |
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
      "command": "C:/path/to/PrismX/PrismX.exe",
      "env": { "ELECTRON_RUN_AS_NODE": "1" },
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

- **系统密钥库加密持久化 + `0o600`**：使用 Electron `safeStorage`（Windows DPAPI / macOS Keychain / Linux libsecret）将节点密码/UUID/私钥、订阅链接与 AI API Token 以 `enc:v1:...` 加密写入 `state.json`（无缝迁移旧明文配置），配置与运行时文件均限制仅所有者可读写（`0o600`）。
- **不安全配置仅提示不阻断连接**：跳过 TLS 证书校验（`insecure`）或远程明文节点会在节点列表标出明确的风险徽标，代理失效回退直连也会在日志提醒，均不强行中断网络连接。
- **仅限本机回环**：`AgentControlServer` 仅监听 `127.0.0.1`，并拒绝一切携带 `Origin` 请求头的跨源浏览器访问（返回 `403`）。
- **默认启用随机 Bearer Token**：首次初始化自动生成 32 位十六进制随机密钥（`requireAuth: true`），避免本机未授权进程随意操控浏览器。
- **一键急停**：AI 控制中枢提供即时暂停开关，暂停期间所有外部操控请求返回 `423 Locked`。
- **Zip-Slip 路径防护**：解析 `.zip` / `.crx` 扩展时严格拦截 `..` 目录穿越及绝对路径。
- **退出自动清理还原**：`tun-helper.cjs` 内置父进程存活看门狗，停止 TUN 或退出时清理 `tun-session.json` 临时令牌文件、恢复系统代理并三端自动刷新 DNS 缓存。

---

## 📁 项目结构

```text
PrismX/
├── docs/assets/
│   ├── prismx.ico                   # 官方多分辨率 Windows 图标
│   └── prismx-logo.svg              # PrismX 几何视觉标识 SVG
├── scripts/
│   ├── build-installer.mjs          # 编译 Windows Inno Setup .exe 安装包 + 便携包 + 校验和
│   ├── build-main.mjs               # 主进程、预加载与 MCP Server 的 esbuild 打包脚本
│   ├── download-singbox.mjs         # 下载官方 sing-box v1.14 三端二进制内核
│   ├── installer.iss                # Inno Setup 6 安装脚本
│   ├── package-linux.mjs            # 打包 Linux release/PrismX-linux-<arch>/
│   ├── package-mac.mjs              # 打包 macOS PrismX.app 与 .dmg
│   ├── package-win.mjs              # 打包绿色独立版 release/PrismX-win-x64/PrismX.exe
│   ├── run-tests.mjs                # 使用 Node 测试运行器执行 tests/core.test.ts
│   └── tun-helper.cjs               # 三端提权 TUN 生命周期与 IPC 守护进程
├── src/
│   ├── main/
│   │   ├── agent/                   # 本地 HTTP API (agentServer.ts) 与 DOM 桥接 (pageBridge.ts)
│   │   ├── browser/                 # 标签页与 Session 隔离 (tabManager.ts)、扩展加载 (extensionManager.ts)
│   │   ├── core/                    # sing-box 配置构建、核心管理、延迟/带宽测速、巡检与系统代理辅助
│   │   ├── ipc/                     # 按 IPC 域拆分的注册模块（见下表）与共享的 MainCtx 契约
│   │   ├── parsers/                 # 通用 URI / YAML / WireGuard / JSON 代理导入解析（含 ?ed= / Hysteria2 带宽）
│   │   ├── storage/                 # 原子持久化、系统密钥库加密与旧版配置迁移 (store.ts)
│   │   ├── system/                  # 进程/应用扫描、开机自启、自动更新、托盘菜单快捷键与窗口工厂 (appShell.ts)
│   │   └── index.ts                 # 仅保留引导逻辑：应用生命周期、CDP、会话恢复与 smoke/preview 入口
│   ├── mcp/
│   │   └── server.ts                # 零依赖 stdio MCP Server（21 个工具）
│   ├── preload/
│   │   └── index.ts                 # contextBridge 安全预加载桥
│   ├── renderer/
│   │   ├── components/              # BrowserWorkspace、AiHubView、AppRoutingView、NodesView、SettingsView 等
│   │   └── lib/                     # 类型化 IPC 封装、图标、主题与格式化工具
│   └── shared/
│       ├── countryGroups.ts         # 国家识别、EWMA/丢包/带宽综合评分与迟滞防抖选路
│       ├── fingerprintProfile.ts    # 按 profile 生成 UA / Client Hints / Canvas / WebGL / 字体伪装
│       ├── nodeSecurity.ts          # 跳过证书与明文传输纯提示检查
│       └── types.ts                 # 前后端共享 TypeScript 类型契约
└── tests/
    ├── core.test.ts                 # 24 个套件 / 98 项单元与集成检查（含真实 sing-box 与 MCP/HTTP）
    └── e2e/                         # Playwright：真实应用经 CDP 驱动 + CreepJS 指纹诚实度探针

**主进程 IPC 布局**（135 个 handler，已从原单一入口拆分）：

| 模块 | 注册函数 | Handler 数 |
| :--- | :--- | ---: |
| `src/main/ipc/browser.ts` | `registerBrowserIpc` | 40 —— `tabs:*`、`bookmarks:*`、`downloads:*`、`history:*`、`permissions:*`、`stealth:*` |
| `src/main/ipc/router.ts` | `registerRouterIpc` | 30 —— `nodes:*`、`tun:*`、`subs:*`、`assets:*`、`core:*`、`traffic:*`、`systemProxy:*` |
| `src/main/ipc/system.ts` | `registerSystemIpc` | 28 —— `profiles:*`、`extensions:*`、`updater:*`、`app:*` |
| `src/main/ipc/apps.ts` | `registerAppsIpc` | 16 —— `apps:*`、`window:*` |
| `src/main/ipc/agent.ts` | `registerAgentIpc` | 9 —— `ai:*` |
| `src/main/ipc/context.ts` | — | 共享 `MainCtx` 接口（窗口、store、sing-box 与广播辅助） |
```

---

## 🗺 后续规划

- [x] GitHub Actions Windows / macOS / Linux 三端自动化构建 CI 与自动发布 Release（`.exe` / `.dmg` / `.tar.gz` / `SHA256SUMS.txt`）
- [x] macOS & Linux 平台 TUN、进程扫描、DNS 刷新、提权守护与三端开机自启适配（`utun`、`prismx0`、`.app` / `/proc`）
- [x] 可选按出口国家自动对齐的时区 / 语言 / Canvas / WebGL / UA 防关联保护
- [x] 接入 `sing-box` Clash API 实时展示每条分流规则与标签页流量/活跃连接
- [x] 订阅定时自动刷新、软件分流规则导入导出与整合至设置的中英双语界面
- [x] 通用提速引擎：FakeIP `<1ms` 快路径、`MTU 9000`、QUIC 智能回落、离线 Bypass CN、原生 `urltest` 热切、WS `?ed=` 0-RTT 与 `MB/s` 下载带宽测速
- [x] 系统密钥库敏感凭证加密与「仅提示、不阻断」的节点/回退安全告警

---

## ⚠️ 使用声明

本项目仅用于合法的网络工程调试、多地区服务质量验证、本地化测试、浏览器环境隔离与 AI Agent 自动化研究。请严格遵守所在地区法律法规及目标站点的服务条款。

---

## 📄 许可证

PrismX 自身源码采用 **[MIT 许可证](LICENSE)** 发布。

编译后的安装包还会一并分发若干第三方程序，各自带有独立许可 —— 其中最关键的是 **sing-box 网络核心，采用 GPL-3.0**。PrismX 不链接、不修改 sing-box，而是把上游 v1.14.7 的官方二进制作为独立子进程运行。每个打包产物都会在 `resources/licenses/` 下附带：

- `PrismX-MIT.txt` —— 本项目自身的 MIT 许可证
- `THIRD_PARTY_NOTICES.md` —— 组件清单、锁定版本与 GPL 义务说明
- `sing-box-GPL-3.0.txt` —— GPL-3.0 全文

如果你要再分发 PrismX 的构建产物，请把这些文件一并带走。完整的合规清单（对应源码地址、打包规则、不可附加的限制）见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

---

## 🩹 v1.5.19 — 修复 Windows 内置更新"更新了但还是旧版本"

**更新跑了，版本却没变**
- 更新器用 `detached: true` 直接拉起 `powershell.exe`，在 Windows 上会创建成一个**永远不执行脚本**的脱离控制台进程：`.ps1` 留在 `%TEMP%`、没有 `install.log`、重启后还是旧版本。现在改为经 `cmd.exe` 启动，应用退出后脚本仍能继续执行。
- 生成的脚本不再盲目覆盖：会在 Electron 子进程释放文件句柄期间重试 `robocopy`；`robocopy` 退出码 ≥ 8 时明确报错，而不是照样写"更新成功"；检测到 PrismX 未真正退出时直接中止；并记录最终落到 `resources/app/package.json` 的版本号。
- 无论覆盖成功与否都会重新拉起应用，避免更新失败后连浏览器都没了。

> ⚠️ **1.5.17 / 1.5.18 的安装需要手动装一次这个版本**——它们内置的更新器就是坏的那个。从 1.5.19 起，内置更新恢复正常。

---

## 🩹 v1.5.18 — TUN 正确性、真实测速与按平台默认

**IPv6 不再绕过隧道**
- TUN 设备现在始终绑定 IPv6 网关，`auto_route` 才会下发 IPv6 路由。此前开启"仅 IPv4 DNS"（默认）时，双栈机器上的 IPv6 流量会直接从物理网卡出去——凡是自带 DoH 或写死 IPv6 地址的程序都等于离开了隧道。现在 IPv6 与 IPv4 走同一套规则；该开关只抑制 AAAA 应答，不再承担路由策略的职责。

**TUN 协议栈按平台默认**
- Windows 继续使用 **gVisor**（规避 Win11 TCP 卡顿）；macOS / Linux 改为默认内核 **`system`** 栈，吞吐更高且没有该问题。已有安装会按平台重定默认一次（启动日志会说明），手动选择过的栈会被记录（`stackUserChosen`）且不再被覆盖；界面上的"推荐"标记也随平台变化。

**测速反映真实吞吐**
- 节点测速从"单流 2MB"改为 **4 路并行、共 8MB**；中途卡住但已收到数据的节点会按已收字节计速，而不是被判成不可达。节点排序因此更接近真实网页加载表现，而不是 TCP 慢启动的瞬时值。

**全屏与 Chrome / Safari 一致**
- 窗口全屏（F11、macOS 绿灯、`Ctrl+Cmd+F`）在三端都保留标签栏和工具栏；只有 **HTML5 网页视频全屏** 才接管整个窗口。

**安全**
- Linux 没有可用密钥环时，Electron 会退化成硬编码的 `basic_text` 密钥（只是混淆、不是加密）。现在会识别该后端并在设置页给出告警，不再暗示"钥匙串级加密"。
- 携带本地 API token 的 agent endpoint 文件改为 `0600` 权限写入。

**CI**
- 发布矩阵新增 `darwin-x64` 与 `linux-arm64`，并用 `lipo -archs` / `file` 校验产物架构与声明一致。

---

## 🩹 v1.5.15 — 稳定性加固与浏览器基础能力

- **磁盘与隐私**：启动时回收不再引用的 `persist:tab-*` 分区（保留会话/历史/环境引用，7 天宽限期，超出再按 LRU 淘汰）；生成的 sing-box 配置在核心读取后立即删除（浏览器内核即刻、TUN 内核停止时），并在启动时清理；钥匙串解密失败时保留密文，不再把凭据覆盖成空串。
- **浏览器基础**：会话恢复/崩溃恢复（设置 → 通用 → 启动时，默认恢复）、权限请求面板（摄像头/麦克风/定位/通知/剪贴板/MIDI，可记住本站选择）、内置 PDF 查看、标签页搜索（Ctrl/⌘+Shift+A）、标签静音、站点级缩放、书签 HTML 导入导出、历史搜索与单条删除、翻译改为新标签页打开。
- **环境（Profile）**：新增环境模型（独立分区 + 独立出口 + 独立指纹，可复用）；环境级 Cookie 导入导出、环境 JSON 导入导出；环境级指纹微调（时区 / Accept-Language / WebGL 渲染器 / Canvas 噪声开关 / WebRTC 模式）；一键**指纹自检**并给出得分。
- **可靠性**：内核启停改为串行队列，避免并发启停；浏览器内核启动前做端口探测与自动重分配；Windows TUN 启动失败会回滚 IP 转发，PAC（AutoConfigURL）也纳入系统代理的暂停/恢复；AI 技能运行结束自动关闭它打开的标签页；MCP 配置改用自带 Electron 运行时（`ELECTRON_RUN_AS_NODE=1`），**无需安装系统 Node.js**。
- **三端细节**：Linux 正确解析 `Exec=env …` / `sh -c …`；macOS 应用扫描并发读取 plist，并明确提示 13+ 不再支持"开机隐藏启动"。

### 代理资产层（v1.5.16）

**代理资产**是用户自己拥有的代理（住宅池 / 静态 IP / 自建服务器），不随订阅刷新消失。资产会被物化为额外的运行时节点（`asset_<id>`），带稳定回环端口，因此标签页、环境、软件分流规则、TUN 规则都能像普通节点一样绑定它。

- **批量导入**（每行一条）：`host:port`、`host:port:user:pass`、`user:pass@host:port`、`socks5://user:pass@host:port#标签`，或 `ss/vmess/vless/trojan/hysteria2://` 链接。
- **粘性会话**：填写 `user-session-{sid}` 这类凭据模板，「换 IP」会递增会话 ID 并重启内核，让供应商分配新出口。
- **供应商提取链接**：填入 API 地址后，「换 IP」会实时拉取一条新代理。
- **健康度**：每个资产记录延迟 / 出口 IP / 连续失败次数（连续 3 次失败自动标记为失效，探测成功自动恢复），支持「全部测活」并显示进度。
- **并发上限**：`maxConcurrency` 会阻止超出套餐限制的标签页数量。
- **生命周期**：暂停 / 启用 / 删除、到期时间、区域标签、成本备注；删除资产时其标签页自动回退直连。
- 环境（Profile）通过普通节点选择器即可绑定资产。

### 资产自动化与审计（v1.5.17）

- **定时换 IP**：给资产设置 `stickyMinutes` 后，每分钟检查一次，到期自动轮换（`autoRotate: false` 可关闭）；单次最多轮换 5 个并只重启一次内核。
- **失败自动换 IP**：连续 3 次测活失败后自动轮换（2 分钟冷却，`rotateOnFailure: false` 可关闭），避免住宅池"悄悄死掉"。
- **审计日志**：换 IP / 换 IP 失败 / 测活 / 环境绑定 / 暂停 / 删除 / 导入 全部留痕（新的在前，最多 500 条，带环境名），"今天为什么全变成美国 IP" 可以直接在界面上查。
- **批量环境**：一次最多创建 100 个环境，统一前缀，绑定同一个节点或代理资产。
