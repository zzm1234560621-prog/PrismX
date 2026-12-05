# PrismX（棱镜工作台）

基于 **Electron + React + TypeScript + sing-box (v1.14)** 构建的多 IP 隔离工作台、Windows 本机软件 TUN 分流引擎与 AI Agent / MCP 控制中枢：

## 核心特性

- **Edge / Chrome 风格直达浏览器主界面**：
  - 打开即进入浏览器，无边框窗口搭配原生窗口控制与浅色 / 深色主题切换。
  - 标签栏支持显示当前出口国家 / 节点徽章、隐私（InPrivate）标签页、页面缩放（`50%–200%` / `F11` 全屏）、页内查找（`Ctrl+F`）、双标签并排分屏、网页截图（`Ctrl+Shift+S`）、打印（`Ctrl+P`）、翻译、收藏夹（`Ctrl+Shift+O`）、历史记录（`Ctrl+H`）、下载管理（`Ctrl+J`）与清除浏览数据（`Ctrl+Shift+Delete`）。
- **每标签页独立 IP + 独立 Cookie / 存储隔离**：
  - 每个标签页使用独立的 Chromium `Session` 分区（`persist:tab-*` 或临时 `incognito-*`），绑定各自的本地代理端口，并强制禁用非代理 WebRTC UDP 与本地 DNS 泄露，避免多账号串号或真实 IP 暴露。
- **国家自动最快分组 + 24 路并行测速与出口 IP 探测**：
  - 新标签页与右侧出口抽屉支持 **「按国家归类」**（同国家节点自动聚合、默认选取最低延迟节点）与 **「显示全部节点」** 两种视图及搜索过滤。
  - 支持 **24 路并发批量测速 + 真实出口 IP 检测**，切换或悬停节点/国家卡片自动触发后台出口 IP 查询并展示真实出口地址与延迟。
- **全能代理导入（不止于 V2Ray）**：
  - 支持手动快速添加 **SOCKS5 / HTTP / HTTPS**、批量 `ip:port` / `ip:port:user:pass`、**Clash / Mihomo YAML** (`proxies:`)、**WireGuard `.conf`**、以及 **V2Ray / Xray / sing-box** 分享链接（`vmess://`, `vless://`, `trojan://`, `ss://`, `socks5://`, `http://`, `https://`, `hysteria2://`）、Base64 订阅与 JSON 配置。
- **Chrome 扩展插件支持（`.zip` / `.crx` / 目录）**：
  - 点击工具栏「扩展」或将 `.zip` / `.crx` 插件包拖入扩展抽屉即可解压安装，自动挂载到所有持久标签页；已启用扩展会在工具栏显示快捷图标，支持独立弹窗窗口、选项页、热重载与卸载。
- **标签页拖拽分离与多窗口合并**：
  - 按住标签页向下/向窗口外拖动即可弹出为独立第二窗口（或拖到另一窗口顶部标签栏直接合并），也可右键标签页选择「移至新窗口 / 移至窗口 #N」或按 `Ctrl+Shift+M`。
- **AI Agent 浏览器控制（HTTP API + CDP + 内置 MCP）**：
  - 内置本地控制接口 `http://127.0.0.1:19222/api/v1`、标准 Chrome DevTools Protocol (`http://127.0.0.1:9222`)，以及零依赖内置 MCP Server（`dist/mcp/server.cjs` / `resources/scripts/mcp-server.cjs`）。
  - 支持结构化 DOM 快照（`@e1..@eN` 交互元素编号 + Markdown 压缩文本）、Set-of-Marks 标注截图、点击/输入/按键/选择/滚动/等待/批量动作、多标签 IP 切换以及一键「暂停 / 恢复 AI 控制」开关。
- **Windows 本机应用按进程分流（TUN 虚拟网卡）**：
  - 通过 `sing-box` 原生 TUN 网卡（`PrismXTUN`），按 `process_name` 或 `process_path` 为本机任意软件分配指定国家/节点出口、直连或拦截，自动扫描运行中与已安装应用，并在主进程退出时自动清理。

## 快速开始

```powershell
# 1. 安装依赖（Windows 下推荐使用 npm.cmd）
$env:ELECTRON_MIRROR = "https://npmmirror.com/mirrors/electron/"
npm.cmd install

# 2. 下载 sing-box.exe v1.14 内核
npm.cmd run download:singbox

# 3. 编译并启动应用
npm.cmd start
```

## 常用脚本与打包独立 `.exe`

- `npm.cmd run typecheck`：运行 TypeScript 类型检查（`tsc --noEmit`）
- `npm.cmd run build`：编译主进程 (`dist/main/index.cjs`)、预加载脚本 (`dist/preload/index.cjs`) 与渲染进程 (`dist/renderer`)
- `npm.cmd test`：运行解析器、真实 `sing-box.exe check` 校验与双代理并发端到端路由测试
- `npm.cmd run package:win`：打包绿色免安装 Windows 桌面版到 `release/PrismX-win-x64/PrismX.exe`
