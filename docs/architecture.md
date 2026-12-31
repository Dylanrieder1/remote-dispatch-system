# 系统架构与信令/媒体流设计

## 1. 总体部署架构图（单机 Docker Compose）

```mermaid
flowchart LR
    subgraph Mobile["手机现场端 H5 (/m/)"]
        MCam["getUserMedia 摄像头/麦克风\n切摄 / 静音 / 闪光灯 / 拍照"]
        MWebRTC["WHIP 推流 (H.264 + Opus)\nWHEP 拉取对讲音频"]
        MWS["WebSocket 客户端\n(仅信令/指令/标注)"]
    end

    subgraph Platform["平台指挥台 Web (/)"]
        PWebRTC["WHEP 拉流播放 (<1s)\nWHIP 纯音频对讲推流\nMediaRecorder 浏览器录制"]
        PAnn["Canvas 截图标注\n箭头 / 文字 / 方框 / 画笔"]
        PWS["WebSocket 客户端\n(仅信令/指令/标注)"]
    end

    subgraph Host["单机 Docker Compose (rds-net)"]
        Nginx["Nginx 反代 (rds-web)\nHTTP :8088 / HTTPS :8443\n自签 SAN TLS 证书"]
        Backend["Node.js + TS + WS (rds-backend :3001)\nREST API / WebSocket Hub\nToken 鉴权 Hook / FFmpeg DVR 转码"]
        SQLite[("SQLite (WAL)\n/data/dispatch.sqlite")]
        MediaVol[("共享数据卷 /data\nrecordings / photos / annotations")]
        SRS["SRS 7 流媒体服务器 (rds-srs)\nWHIP/WHEP :1985 | RTMP :1935\nWebRTC UDP/TCP :8000 | DVR FLV"]
    end

    FFmpeg["FFmpeg 虚拟测试流\n(RTMP + Token)"]

    MWebRTC -- "POST /rtc/v1/whip?token=..." --> Nginx
    MWebRTC -- "POST /rtc/v1/whep" --> Nginx
    PWebRTC -- "POST /rtc/v1/whep" --> Nginx
    PWebRTC -- "POST /rtc/v1/whip?token=..." --> Nginx
    MWebRTC -. "WebRTC 媒体流 (UDP :8000)" .-> SRS
    PWebRTC -. "WebRTC 媒体流 (UDP :8000)" .-> SRS
    FFmpeg -- "RTMP 推流 (TCP :1935 + Token)" --> SRS

    MWS -- "WSS /ws" --> Nginx
    PWS -- "WSS /ws" --> Nginx
    PAnn -- "POST /api/sessions/:id/annotations" --> Nginx
    MCam -- "POST /api/sessions/:id/photos" --> Nginx

    Nginx -- "/rtc/v1/*" --> SRS
    Nginx -- "/api/* & /ws" --> Backend
    SRS -- "HTTP Hooks\non_publish / on_unpublish / on_dvr" --> Backend
    Backend --> SQLite
    Backend --> MediaVol
    SRS --> MediaVol
```

> 关键约束：**WebSocket (`/ws`) 严格不传输任何音视频媒体数据**，只承载会话状态、推流上下线通知、文字指令、截图标注同步、抓拍/录制通知与设备遥测状态。所有音视频流均经由 SRS 7 的 WebRTC（WHIP/WHEP）或测试用 RTMP 链路传输。

## 2. 推流鉴权与「手机 → 平台」单路主链路时序

```mermaid
sequenceDiagram
    participant P as 平台指挥台
    participant B as 后端 (Node/TS/SQLite)
    participant M as 手机 H5
    participant S as SRS 7

    P->>B: POST /api/sessions（创建会话）
    B-->>P: 返回 session.id / session.code，生成扫码链接与二维码
    P->>B: 连接 WSS /ws?role=platform&sessionId=...
    M->>B: 扫码打开 /m/?session=...，POST /api/sessions/:id/join
    B-->>M: 签发唯一 streamKey + 随机 publishToken (SQLite 仅存 SHA-256)
    M->>B: 连接 WSS /ws?role=mobile&sessionId=...&streamKey=...
    M->>S: POST /rtc/v1/whip/?app=live&stream=key&token=... (SDP Offer)
    S->>B: POST http://backend:3001/api/srs/hooks (action=on_publish, param=?token=...)
    B->>B: 校验 Token 哈希、未过期、未吊销、app/streamKey 匹配
    alt Token 合法
        B-->>S: 200 {"code": 0}
        B-->>P: WS 推送 stream:status (live)
        S-->>M: 201 SDP Answer + Location
        P->>S: POST /rtc/v1/whep/?app=live&stream=key (SDP Offer)
        S-->>P: 201 SDP Answer，开始低延迟播放 (<1s)
    else Token 无效/过期/吊销/不匹配
        B-->>S: 403 {"code": 403}（并记录 auth_rejected 审计事件）
        S-->>M: 拒绝推流
    end
```

## 3. 截图标注回传、双向语音对讲与 DVR 录制流程

```mermaid
sequenceDiagram
    participant P as 平台指挥台
    participant B as 后端
    participant S as SRS 7
    participant M as 手机 H5

    Note over P,M: 截图标注实时同步
    P->>P: 从 <video> 冻结帧至 Canvas，绘制箭头/文字/方框/画笔
    P->>B: POST /api/sessions/:id/annotations (合成 PNG + 原图 + shapes JSON)
    B-->>M: WS 广播 annotation:new（含图片 URL 与说明）
    M->>M: 弹出全屏标注浮层（支持查看原图 / 关闭）

    Note over P,M: 双向语音对讲
    P->>B: POST /api/sessions/:id/intercom/token（签发 ic_<code> 专用 Token）
    P->>S: WHIP 推送指挥端纯音频流（on_publish 校验 Token）
    P->>B: WS 发送 intercom:notify {active: true, streamKey}
    B-->>M: WS 广播 intercom:state
    M->>S: WHEP 拉取指挥端音频并播放（自动拦截时提示点击解锁）

    Note over S,B: 会话录制与回放
    S->>S: rtc_to_rtmp 桥接 + DVR 会话录制为 FLV
    S->>B: HTTP Hook on_dvr (file path)
    B->>B: 写入 recordings 表，异步调用 ffmpeg 转码为 MP4 (+faststart)
    B-->>P: WS 广播 recording:new / recording:updated
    P->>B: GET /api/files/recordings/... (支持 HTTP Range 拖拽回放)
```

## 4. WebSocket 消息协议 (`/ws`)

| 方向 | `type` | 载荷说明 |
| --- | --- | --- |
| S → C | `ws:connected` | 初始快照：会话、流列表、消息、最近标注/照片、活跃对讲、在线人数 |
| S → C | `presence:update` | 平台端与手机端在线数量与客户端列表 |
| S → C | `stream:status` | 某路流状态变更（`created` / `live` / `offline`） |
| S → C | `message:new` | 文字指令或现场回报消息 |
| S → C | `annotation:new` | 平台端推送的新标注截图与补充说明 |
| S → C | `annotation:clear` | 平台端通知手机端关闭当前标注叠加层 |
| S → C | `photo:new` | 手机端拍照上传完成通知 |
| S → C | `recording:new` / `recording:updated` | SRS DVR 或浏览器录制落库及转码完成通知 |
| S → C | `intercom:state` | 指挥端对讲开启/关闭状态及 `whepUrl` |
| S → C | `device:telemetry` | 手机端摄像头朝向、静音、闪光灯、RTT、分辨率遥测 |
| S → C | `session:ended` | 会话已结束并吊销所有推流 Token |
| C → S | `ping` / `pong` | 心跳保活 |
| C → S | `message:send` | 发送文字指令/现场回报（持久化 SQLite 后广播） |
| C → S | `annotation:clear` | 平台端发起清除手机端标注 |
| C → S | `intercom:notify` | 平台端发起/结束对讲广播通知 |
| C → S | `device:telemetry` | 手机端周期上报设备与连接状态（仅转发给平台端） |

## 5. 存储表设计（SQLite `node:sqlite`, WAL 模式）

- `sessions`：会话基础信息与状态（`active` / `ended`）
- `streams`：现场视频流（`role='field'`）与指挥端对讲流（`role='intercom'`）
- `publish_tokens`：推流 Token 哈希（SHA-256）、过期时间、吊销标志、使用次数
- `messages`：文字指令与现场文字回报
- `annotations`：截图标注图片路径、原图路径、矢量 `shapes_json`、说明文字
- `photos`：现场拍照上传记录
- `recordings`：SRS DVR 与浏览器 `MediaRecorder` 录制记录及转码状态
- `events`：全链路操作与鉴权审计日志（支持按会话、事件类型、关键词检索）

## 6. 安全边界

- `POST /api/srs/hooks` 在 Nginx 入口层明确返回 `403`，仅允许 Docker 内网 `srs -> backend` 访问；如需额外防护可配置 `SRS_HOOK_SECRET`。
- `GET /api/files/*` 严格限制仅允许访问 `photos/`、`annotations/`、`recordings/` 子目录，并校验规范化路径防止目录穿越，禁止暴露 SQLite 数据库与 TLS 私钥。
- `publish_tokens` 表只保存 Token 的 SHA-256 哈希，不保存明文 Token；结束会话会立即吊销该会话下所有未吊销 Token。
