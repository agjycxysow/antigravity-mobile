# Antigravity Mobile

## 一键开始（3 种方式）

在 Mac 或 Linux 主机上准备好 Node.js 22+、Git，以及已登录、支持 ACP 的官方 `agy` CLI。任选一种方式，在手机上扫描终端显示的二维码。

**1. 一键安装并后台运行**

```bash
curl -fsSL https://raw.githubusercontent.com/agjycxysow/antigravity-mobile/main/setup.sh | bash
```

**2. 通过 npm 全局安装并启动**

```bash
npm install -g github:agjycxysow/antigravity-mobile && agy-mobile
```

**3. 通过 npx 前台试用**。保持终端打开，按 Ctrl+C 退出。

```bash
npx -y github:agjycxysow/antigravity-mobile
```

首次配对会签发 30 天的浏览器 Cookie。每个配对链接限用一次，重新配对会替换旧链接。换手机、浏览器或主屏幕窗口时可重新扫码。

## agy-mobile 常用命令表

两个命令名 `agy-mobile` 和 `antigravity-mobile` 通用。

| 命令 | 用途 |
| --- | --- |
| `agy-mobile` 或 `agy-mobile up` | 启动并显示二维码。网关已就绪时直接重新配对。支持 `--host`、`--port`、`--url` 和预览服务定义的 `--dry-run`。 |
| `agy-mobile run` | 前台运行并显示二维码，也可用 `up -f`。用 `--port 0` 自动分配端口。 |
| `agy-mobile pair [--url ORIGIN]` | 生成新的二维码和配对链接。 |
| `agy-mobile status` | 查看后台服务、监听地址、ACP 就绪状态、已预热会话数和网络地址。 |
| `agy-mobile doctor` | 检查 Node、agy、目录权限、HTTP 连通性和 Tailscale。 |
| `agy-mobile logs [-f] [-n N]` | 查看最近 N 行后台日志，默认 50 行，`-f` 持续跟踪。 |
| `agy-mobile stop` | 停止后台服务，保留配置和配对状态。 |
| `agy-mobile restart` | 使用当前监听配置重启后台服务并等待就绪。 |
| `agy-mobile uninstall [--purge] [--dry-run]` | 移除后台服务，`--purge` 同时删除运行数据和签名密钥。 |

默认监听 `0.0.0.0:18421`。macOS 使用 LaunchAgent，Linux 使用 systemd 用户服务，缺少用户服务会话时使用带 PID 文件的后台进程。临时目录和 npx 安装使用前台模式。已有本地源码时，可离线执行 `bash ./install.sh`，无需安装 npm 依赖。

`setup.sh` 默认将源码安装在 `~/.local/share/antigravity-mobile`，在 `~/.local/bin` 创建两个命令。再次运行会快进更新干净的工作区。可通过 `AGY_MOBILE_REPO`、`AGY_MOBILE_BRANCH`、`AGY_MOBILE_APP_DIR` 和 `AGY_MOBILE_BIN_DIR` 指定镜像、分支和路径。设置 `AGY_MOBILE_SKIP_UP=1` 可只安装命令。运行数据位于独立的 `~/.antigravity-mobile`，自定义 `AGY_MOBILE_HOME` 时请在各次调用中使用同一值。

## 手机上使用

手机界面沿用官方原版的配色和布局。灰字思考和工具步骤默认折叠，可点开查看。网关预热官方 ACP；既有测量记录的 bootstrap 冷启动为 11.5 ms。SSE 断线后自动重连，按事件游标补发，历史事件过期时重新同步。

| 标签 | 可以做什么 |
| --- | --- |
| 会话 | 浏览桌面和 CLI 会话，在当前目录新建会话。 |
| 对话 | 阅读流式回复，展开思考、审批工具调用、停止生成或调整模型和模式。桌面写入时跟随转录。 |
| 概览 | 阅读 Markdown 产物、复制代码、查看子代理、步骤和 Git 差异。 |
| 旁路 | 输入 `/btw 问题`，在同目录的独立 plan 会话中追问。首问带入主对话摘要，可单独重置。 |

iPhone Safari 通过「分享 → 添加到主屏幕」打开独立窗口。Android Chrome 也支持添加到主屏幕，完整安装和 Service Worker 缓存需要受信任的 HTTPS。

## 网络访问方式

- **同一 Wi-Fi**。手机和主机连入可信局域网，直接扫描二维码。HTTP 以明文传输配对链接和会话流量。连接失败时检查 Wi-Fi 客户端隔离和入站端口，并从手机访问 `/api/health`。
- **Tailscale / VPN**。将手机和主机接入可互访的网络。终端通过只读的 `tailscale status --json` 探测本机节点，探测成功后会额外显示带有同一配对码的远程地址。使用主机名需要手机可以解析该名称。
- **自定义 HTTPS 反代**。先配置能转发到本网关的反向代理，并支持 SSE 流式响应及 `X-Forwarded-Proto: https`。运行 `agy-mobile pair --url https://mobile.example.org` 可生成该域名的二维码。也可在 shell 中导出 `AGY_MOBILE_PUBLIC_URL`；`up`、`run`、`pair` 均支持。网关取 URL 的 origin，反代须在域名根路径提供服务。
- **官方 Remote Control 与 Userscript**。在对话页菜单打开「官方远控兜底」。设置 `AGY_REMOTE_INSTANCE_ID` 可跳转至对应会话。移动导航可通过支持用户脚本的浏览器扩展安装。[移动端用户脚本](fallback-userscript/antigravity-mobile.user.js) · [引擎源码](fallback-userscript/antigravity-mobile-engine.js)

网关优先使用 `~/.gemini/antigravity` 桌面数据，并读取已有 CLI 数据；仅安装 CLI 时使用 `antigravity-cli`。可用 `AGY_APP_DATA_DIR` 指定目录名。

## 自测与许可

运行 `npm run check`。测试使用模拟 ACP、临时目录和本机临时端口。浏览器内可通过 `window.__AGY_MOBILE_APP__.getDiagnostics()` 查看首屏就绪时间、会话和 SSE 状态。

本项目采用 [MIT 许可证](LICENSE)。

*Unofficial mobile companion for Google Antigravity; not affiliated with or endorsed by Google.*
