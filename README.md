# 远程调度系统 Demo（SRS + WebRTC）

基于 **SRS（WHIP 推流 / WHEP 播放）+ Node.js/TypeScript/WebSocket + Vue3/Vite + SQLite** 的「手机现场音视频回传 + 平台远程支援」单机可部署 Demo。支持两种运行方式：

1. **云端部署 + 本地电脑登录观看（公网推荐）**：后端 + SRS 7 + Caddy HTTPS 全部部署到云主机（支持**有域名自动 Let's Encrypt** 与 **无域名纯公网 IP 自签**两种模式），本地电脑直接浏览器登录或打开 `远程调度系统.exe` 切换至 **「连接云端服务器」**，手机 4G/5G 扫码推流。完整教程见 **[deploy/cloud/CLOUD_DEPLOY.md](deploy/cloud/CLOUD_DEPLOY.md)**。
2. **Windows 一键 EXE 版（本地局域网/离线演示，免 Docker / 免装 Node）**：直接双击项目根目录的 **`远程调度系统.exe`** 即可启动完整系统（内置原生 SRS 8 `srs.exe` + Node.js 24 + 后端 + 双端 Vue3 页面 + 纯 JS 自动签发 HTTPS 自签证书）。
3. **Docker Compose 版（本地 SRS 7）**：`docker compose up -d --build` 一键部署到 Linux / macOS / Windows。

## 方式 A：双击 EXE 直接运行（Windows 推荐）

1. 双击根目录下的 **`远程调度系统.exe`**（如需在源码改动后重新打包，运行 `powershell -ExecutionPolicy Bypass -File packaging\build-exe.ps1`）。
2. 首次启动会自动将内置运行环境释放到 `%LOCALAPPDATA%\RemoteDispatchSystem\runtime-<buildId>\`（约 2~5 秒），数据文件（SQLite、抓拍照片、标注图、证书）保存在 EXE 同级 `data\` 目录中。
3. 控制面板会自动选择局域网 IP（支持识别 **Tailscale / ZeroTier 异地组网** `100.64.0.0/10` 网卡，切换后点「应用并重启」），服务就绪后自动以**独立应用窗口**（Edge/Chrome `--app`）打开指挥台 `http://localhost:8088/`。
4. 如需**不用同一 Wi-Fi（手机 4G/5G 跨网）**使用，提供三种方案：
   - **方案一（推荐免费全功能）：Tailscale / ZeroTier 异地组网** — 电脑和手机安装 Tailscale 并登录同一账号，在 EXE 网卡下拉框选择 `100.x.x.x (Tailscale · 异地组网·可跨Wi-Fi/4G)` 后点「应用并重启」。**音视频 WebRTC UDP（<1s）、双向对讲、双向标注、拍照、录制 100% 全通**，且免公网服务器。
   - **方案二（零安装一键公网 HTTPS 隧道）：点击 EXE 中的「开启公网隧道」** — 首次会自动下载官方 `cloudflared.exe` 到 `%LOCALAPPDATA%\RemoteDispatchSystem\tools\`，自动生成真实可信 `https://*.trycloudflare.com` 公网地址（无自签证书提示，微信/4G/5G 直接扫码打开），并实时热更新平台二维码。**注意：HTTP 隧道不转发 WebRTC UDP `8000` 端口**，此模式下网页/文字指令/双向标注/拍照回传（含手机端拍照标注）/录制查询全部可用；跨网实时音视频推流需配合方案一或方案三。
   - **方案三（生产推荐）：公网服务器 / VPS / `frp`** — 已提供安全加固云端部署包，详见 [deploy/cloud/CLOUD_DEPLOY.md](deploy/cloud/CLOUD_DEPLOY.md)（含 Caddy 自动 Let's Encrypt HTTPS、强制管理员登录、手机 `invite` 邀请凭证、推/拉流双 Token 鉴权、会话文件隔离、可选 `coturn` 动态 TURN 中继与 AES-256 加密备份）。
5. 如需局域网扫码连入，可在面板点击 **「放行防火墙」**（申请 UAC 权限放行 TCP `8088/8443/1935/8000` 和 UDP `8000`）。
6. 点击 **「停止并退出」** 或直接关闭控制窗口：会先通过 WebSocket 通知平台端清理媒体/连接并自动关闭独立应用窗口（普通标签页会显示「系统已安全退出」），再通过 Windows Job Object 清理 `srs.exe`、`node.exe`、`cloudflared.exe` 子进程。

> 注：DVR 录制的 FLV→MP4 转码会自动调用系统 `PATH` 中的 `ffmpeg`；若目标机器未安装 `ffmpeg`，仍会保留 `.flv` 录制文件供下载播放，浏览器实时录制（MediaRecorder）不受影响。

## 目录结构

```text
远程调度系统/
├── 远程调度系统.exe                # 单文件 Windows 一键启动包（内置 SRS 8 + Node 24 + 后端 + 双端网页）
├── packaging/
│   ├── build-exe.ps1               # 一键重新打包生成 远程调度系统.exe
│   ├── srs.standalone.conf.template# 单机 EXE 版 SRS 8 配置模板
│   └── launcher/Program.cs         # WinForms 图形启动器（Job Object、网卡选择、防火墙放行、日志）
├── docker-compose.yml              # Docker 一键编排：srs (SRS 7) + backend + web (Nginx 反代/HTTPS)
├── .env.example                    # 局域网 IP、端口、Token TTL、ICE 等配置模板
├── srs/
│   └── srs.conf                    # SRS 7 配置（WHIP/WHEP、rtmp_to_rtc、rtc_to_rtmp、DVR FLV、http_hooks）
├── deploy/
│   └── nginx/
│       ├── Dockerfile              # 多阶段构建 platform + mobile 并打包 nginx:1.27-alpine
│       ├── nginx.conf.template     # 8088(HTTP) / 8443(HTTPS)，反代 /api /ws /rtc/v1，屏蔽外网 /api/srs/hooks
│       └── entrypoint.sh           # 按 CANDIDATE_IP 自动生成带 SAN 的自签 TLS 证书
├── backend/
│   ├── Dockerfile                  # node:24-alpine（内置 node:sqlite + ffmpeg 用于 DVR FLV→MP4）
│   └── src/
│       ├── config.ts               # 环境变量与目录管理
│       ├── db.ts                   # SQLite Schema（WAL 模式）
│       ├── types.ts                # 领域模型与 WS 协议类型
│       ├── services/
│       │   ├── token.ts            # 推流 Token 生成、SHA-256 哈希校验与吊销
│       │   ├── session.ts          # 会话/流/消息/标注/照片/录制/事件 CRUD
│       │   └── srsHook.ts          # 处理 on_publish / on_unpublish / on_dvr（含 ffmpeg 转码）
│       ├── routes/
│       │   ├── api.ts              # REST API + HTTP Range 静态媒体服务
│       │   └── hooks.ts            # SRS HTTP Hook 鉴权与录制回调接口
│       ├── ws/
│       │   └── hub.ts              # WebSocket 信令、指令、标注同步中心（不传媒体）
│       └── index.ts                # 服务入口
├── platform/                       # 平台指挥台（Vue3 + Vite + TypeScript）
│   └── src/
│       ├── lib/{api,ws,webrtc}.ts  # REST / WS 自动重连 / WHEP 拉流 + WHIP 对讲 + Stats 采集
│       ├── components/
│       │   ├── SessionSidebar.vue  # 会话管理、离线二维码/链接、HTTP/HTTPS 切换、FFmpeg 命令生成
│       │   ├── VideoStage.vue      # 实时播放、多路流切换、延迟/RTT HUD、浏览器录制
│       │   ├── AnnotationModal.vue # 截图冻结 Canvas 标注（箭头/文字/方框/画笔）
│       │   ├── ControlPanel.vue    # 双向语音对讲、文字指令、照片与标注画廊
│       │   └── HistoryPanel.vue    # 录制回放（SRS DVR + 浏览器录制）+ 操作记录查询
│       └── views/DispatchConsole.vue
├── mobile/                         # 手机现场端 H5（Vue3 + Vite + TypeScript，base: /m/）
│   └── src/
│       ├── lib/{api,ws,webrtc}.ts  # 加入会话、优先 H.264 WHIP 推流、闪光灯控制、对讲 WHEP 播放
│       ├── components/AnnotationOverlay.vue
│       └── App.vue                 # 扫码加入、全屏取景、切摄/静音/闪光灯/拍照/指令抽屉
├── scripts/
│   ├── verify-e2e.mjs              # 后端/鉴权 Hook/WS/上传/DVR 转码自动化验收脚本
│   └── ffmpeg-push.ps1             # Windows 下 FFmpeg 虚拟音视频推流测试脚本
└── docs/
    └── architecture.md             # Mermaid 架构图、时序图、WS 协议与表设计说明
```

架构图与完整信令/媒体时序请查看 [docs/architecture.md](docs/architecture.md)。

## 快速启动（Docker Compose 一键部署）

### 1. 配置宿主机局域网 IP

```bash
cp .env.example .env
```

编辑 `.env`，将 `CANDIDATE_IP` 改为**手机和电脑都能访问到的宿主机局域网 IP**（非常重要！否则 WebRTC ICE candidate 会返回 `127.0.0.1`，手机无法建立 UDP 媒体流）：

- **Windows**: 运行 `ipconfig`，查看 WLAN 或以太网的 IPv4 地址（例如 `192.168.1.10` 或 `10.229.55.220`）。
- **macOS / Linux**: 运行 `hostname -I` 或 `ifconfig`。

### 2. 一键构建并启动

```bash
docker compose up -d --build
```

查看运行状态与日志：

```bash
docker compose ps
docker compose logs -f srs backend web
```

### 3. 访问入口

| 端 | 地址 | 说明 |
| --- | --- | --- |
| 平台指挥台（HTTP） | `http://localhost:8088/` | 电脑本机使用免证书提示 |
| 平台指挥台（HTTPS） | `https://<CANDIDATE_IP>:8443/` | 需要调用电脑麦克风进行局域网对讲时使用 |
| 手机现场端 H5（HTTPS） | `https://<CANDIDATE_IP>:8443/m/?session=<id>` | 平台端二维码默认生成此地址 |
| SRS HTTP API | `http://localhost:1985/api/v1/streams/` | 排查 SRS 在线流 |
| SRS RTMP 入口 | `rtmp://<CANDIDATE_IP>:1935/live/<streamKey>?token=<token>` | FFmpeg 虚拟推流调试入口 |

> 请确保宿主机防火墙放行：**TCP `8088`、`8443`、`1935`** 以及 **UDP/TCP `8000`**（WebRTC 媒体端口）。

## 摄像头与麦克风权限说明

现代浏览器仅在 **Secure Context（安全上下文）** 下允许调用 `navigator.mediaDevices.getUserMedia`：

1. **桌面本机 `http://localhost:8088/`**：浏览器天然视为安全上下文，平台端开启对讲麦克风可直接使用。
2. **手机局域网扫码打开**：**必须使用 HTTPS（`https://<CANDIDATE_IP>:8443/m/...`）**。首次访问会出现自签证书安全提示，点击「高级 → 继续前往」信任即可调用摄像头与麦克风。
3. **Android Chrome HTTP 临时调试（备选）**：若不想点击 HTTPS 提示，可在手机 Chrome 地址栏打开 `chrome://flags/#unsafely-treat-insecure-origin-as-secure`，填入 `http://<CANDIDATE_IP>:8088` 后重启浏览器。
4. **iOS Safari 自动播放与闪光灯说明**：
   - 指挥端开启语音对讲时，iOS 可能阻止 `<audio>` 自动播放；手机端会自动弹出「点击开启指挥端对讲声音」按钮，点一次即可解锁。
   - **闪光灯（Torch）** 依赖浏览器 `track.getCapabilities().torch`；Android Chrome 后置摄像头通常支持，iOS Safari / 前置摄像头 / 桌面浏览器会自动禁用并提示「不支持」。
5. **推荐先跑通单路「手机 → 平台」链路**：确认二维码打开正常、允许摄像头权限、`回传中` 绿灯亮起、平台端延迟 HUD 正常后再接入第二台手机及开启录制回放。

## 无摄像头时用 FFmpeg 虚拟推流测试

`srs/srs.conf` 已开启 `rtmp_to_rtc on`，因此即使没有真实手机摄像头，也能用 FFmpeg 生成带时间测试画面与 1kHz 音频的虚拟流，经 RTMP + Token 鉴权推送至 SRS，平台端直接通过 WebRTC WHEP 低延迟播放（延迟同样在 1 秒内）。

### 方式一：从平台 UI 一键生成（推荐）

1. 在平台端新建会话并选中该会话。
2. 点击左侧二维码卡片中的 **「FFmpeg 测试流」**，系统会签发真实 `streamKey` 与短期 `publishToken`，并显示可直接复制的 `ffmpeg` 命令。
3. 在终端执行该命令，平台端会自动切到该流并实时播放。

### 方式二：使用 PowerShell 脚本（Windows）

```powershell
.\scripts\ffmpeg-push.ps1 -RtmpUrl "rtmp://127.0.0.1:1935/live/<streamKey>?token=<publishToken>"
```

### 方式三：手动命令（Linux / macOS / Windows）

```bash
ffmpeg -re \
  -f lavfi -i testsrc=size=1280x720:rate=25 \
  -f lavfi -i sine=frequency=1000:sample_rate=48000 \
  -c:v libx264 -profile:v baseline -preset veryfast -tune zerolatency \
  -pix_fmt yuv420p -g 50 \
  -c:a aac -ar 48000 -b:a 96k \
  -f flv "rtmp://<CANDIDATE_IP>:1935/live/<streamKey>?token=<publishToken>"
```

### 方式四：无物理摄像头直接测浏览器 WHIP 推流

```bash
chrome --use-fake-device-for-media-stream --use-fake-ui-for-media-stream "http://localhost:8088/m/?session=<sessionId>"
```

## 本地开发模式（无需打包前端镜像）

需要 Node.js **24+**（使用内置 `node:sqlite`，零原生编译依赖）：

```bash
# 1. 启动后端
cd backend && npm install && npm run dev

# 2. 启动平台端 (http://localhost:5173)
cd platform && npm install && npm run dev

# 3. 启动手机端 (http://localhost:5174/m/)
cd mobile && npm install && npm run dev
```

运行自动化联调验收脚本（验证 REST、SQLite、Token 鉴权 Hook、WS 信令/标注/指令同步、照片上传、录制上传与 Range 回放、FFmpeg DVR 转码）：

```bash
node scripts/verify-e2e.mjs
```

## 验收清单

- [ ] Docker Compose 一键启动：`srs`、`backend`、`web` 均正常运行
- [ ] **单路主链路**：平台创建会话并生成二维码 → 手机扫码打开 `/m/?session=...` → 授权摄像头后 WHIP 推流成功 → 平台 WHEP 观看流畅（局域网延迟 < 1s，HUD 显示 RTT/码率/FPS）
- [ ] **推流 Token 鉴权**：缺失 / 错误 / 不匹配 / 会话结束后吊销的 Token 推流均被 `on_publish` 拒绝（403）并记录 `auth_rejected` 审计事件
- [ ] **WebSocket 职责边界**：仅传输信令、指令、标注、状态与遥测，不传输音视频字节
- [ ] **手机端控制**：切换前后摄像头（不断流 `replaceTrack`）、开关麦克风、闪光灯能力探测与开关、拍照上传至平台
- [ ] **多路流切换**：两部手机或「手机 + FFmpeg 虚拟流」同时加入同一会话，平台可无缝切换观看
- [ ] **截图标注与文字指令**：平台截图冻结并在 Canvas 绘制箭头/文字/方框/画笔，实时推回手机端叠加显示（支持看原图/清除标注）；文字指令实时弹出且双向可查
- [ ] **双向语音对讲**：平台开启对讲并推流纯音频至房间，手机端播放指挥语音（含自动播放拦截解锁按钮）
- [ ] **录制与回放**：SRS DVR 结束推流后自动落库 FLV 并异步转码 MP4 可在线拖拽回放；平台「浏览器录制」可实时启停上传并回放
- [ ] **会话与操作记录查询**：可按会话、事件类型、关键词检索所有操作与鉴权日志

## 实际验证情况与未完成项

### 当前环境已实际验证

- **单文件 Windows EXE 构建与原生 SRS 8 联调**：已生成 `远程调度系统.exe`（约 39.3 MB），并用 `node scripts/verify-srs-live.mjs` 实测内置原生 SRS 8（`srs.exe`, v8.0.82）+ 打包后的 `server.cjs`：HTTP 平台端 `/` 与 HTTPS 手机端 `/m/`、纯 JS 自签 SAN 证书、WSS 连接、真实 FFmpeg 推流错误 Token 拒绝（403）/合法 Token 放行（200 + WS `live`）、HTTPS `/rtc/v1/whep` 反代直达 SRS、真实 SRS `on_dvr` FLV→MP4 转码与 HTTP 206 Range 回放全部通过。
- **后端 TypeScript 类型检查与构建**（`backend`）：`npm run typecheck && npm run build` 通过（Node.js `v24.19.0`，使用内置 `node:sqlite`）。
- **手机端与平台端前端类型检查与 Vite 构建**（`mobile`、`platform`）：均通过 `vue-tsc --noEmit && vite build`。
- **端到端自动化验证**（`node scripts/verify-e2e.mjs`）：覆盖健康检查、会话创建、多路加入与 Token 签发、SRS `on_publish` 鉴权拒绝/通过、WS 实时状态同步、文字指令与设备遥测同步、截图标注上传/WS 推回/清除、手机拍照上传、对讲 Token 鉴权、浏览器录制上传与 HTTP 206 Range 回放、本机 FFmpeg 真实 `on_dvr` FLV → MP4 转码与回放、SQLite 数据库越权访问拦截（403）、审计日志检索、结束会话吊销 Token。

### 当前环境未完成 / 未实测项

- **EXE 图形窗口手动点击与真机手机联调未执行**：虽已实测内置 `srs.exe` 与 `server.cjs` 完整链路，但仍需你双击 `远程调度系统.exe` 确认 UI 操作/自动弹浏览器、防火墙放行，以及在 iOS Safari / Android Chrome 真机上验证真实摄像头推流、切摄、闪光灯、对讲外放与 `<1s` 延迟。
- **Docker Compose 与 SRS 7 容器实机联调未执行**：当前开发机未安装 Docker（Windows 与 WSL Ubuntu 中均无 `docker` / `docker-compose`），因此 `docker compose up --build` 与 Nginx 容器尚未在本机实测。
- **多路同时播放（四宫格）与 TURN 中继**：MVP 实现了多路流无缝切换与单路主舞台聚焦，未包含多路同屏宫格与公网 TURN（coturn）部署配置（局域网单机无需 TURN；公网跨 NAT 场景可通过 `.env` 的 `ICE_SERVERS_JSON` 接入）。
- **账号体系与 HTTPS 正式证书**：Demo 面向内网单机快速验证，平台指挥台未加登录鉴权；生产部署需接入正式域名证书、平台登录 RBAC 及公网 TURN。
