# AI 视频监管平台 · 内置模型与自定义训练指南

## 1. 架构说明（专为 2 核 4G 无 GPU 云主机优化）

本系统采用 **「服务端本地托管模型 + 双执行引擎」** 架构，完全不依赖第三方云端 AI 接口：

1. **默认模式：指挥台浏览器本地 WASM SIMD 推理（强烈推荐）**
   - `.onnx` 模型文件存储在服务端 `data/models/`（首次启动自动从 `models/` 导入），经鉴权后下发到指挥台浏览器并缓存 7 天。
   - 推理通过 `onnxruntime-web`（单线程 WASM SIMD，无需 COOP/COEP 响应头）在 **本地电脑浏览器** 中执行。
   - **优势**：云主机（2 vCPU / 4 GiB）额外 CPU / 内存占用为 **0%**，多路 WebRTC 视频转发完全不受 AI 检测拖慢。
2. **可选模式：24/7 云端无头 Python Worker（`ai-worker/`）**
   - 如需在 **关闭本地电脑浏览器** 后依然全天候监测，可按需启动 `deploy/cloud/docker-compose.ai.yml`。
   - Worker 默认限制 `cpus: 1.0` / `mem_limit: 768m` / 每路 2.5s 低频采样，与 SRS 7 隔离资源。

---

## 2. 已内置的轻量化 ONNX 模型

首次启动时自动导入 `data/models/`，并在 **「AI 监管 → 监管规则」** 中预置了两条默认规则（默认**关闭**，按需勾选启用）：

| 模型文件 | 大小 | 架构 / 输入 | 精确类别 (`names`) | 适用场景 |
| --- | --- | --- | --- | --- |
| `models/yolo11n.onnx` | 10.7 MB | YOLO11n (`[1,3,640,640]` → `[1,84,8400]`) | COCO 80 类（`person`, `bicycle`, `car`, `motorcycle`, `truck`, `dog`, `backpack` 等） | **区域入侵检测**：配合界面绘制的 ROI 多边形警戒区，对人员/车辆闯入告警 |
| `models/cigarette_yolov8n.onnx` | 12.2 MB | YOLOv8n (`[1,3,640,640]` → `[1,7,8400]`) | `cigarette`, `person`, `smoke` | **香烟/吸烟检测**（来自开源 `Smoking-Person-Detection` 权重，适合手持香烟与近景烟雾） |

> **说明**：内置的 `cigarette_yolov8n.onnx` 擅长**近景香烟/吸烟/烟雾**识别；对于**远距离地面微小烟头**（在 720p 画面中往往只有十几个像素），公开通用权重普遍召回率较低，建议按第 4 节自行微调专用烟头模型并直接在网页端热上传替换。

---

## 3. 公开免费 ONNX 模型获取渠道

你可以直接下载现成的轻量化 `YOLOv8n` / `YOLO11n` ONNX 模型（通常 6–15 MB）并在 **「AI 监管 → 模型管理」** 上传：

- **Hugging Face Hub**：搜索关键词 `yolov8n onnx`、`yolo11n onnx`、`smoking detection`、`helmet detection`、`fire smoke onnx`。
  - 区域入侵通用模型（已内置）：`https://huggingface.co/aaurelions/yolo11n.onnx/resolve/main/yolo11n.onnx`
  - 香烟/吸烟检测（已内置）：`https://huggingface.co/MeetCool/yolov8n-smoking-detection/resolve/main/models/fine_tune_YOLOv8n.onnx`
  - 备选 YOLOX 香烟模型：`https://huggingface.co/cosmocot777/compreface-models/resolve/main/detectors/yolox_s_cigarette.onnx`（上传时选择输出格式 `YOLOv5 / YOLOX`）
- **Roboflow Universe**：搜索 `cigarette butt`、`PPE helmet`、`fire smoke`、`trash litter`，可下载 YOLOv8 格式数据集（或直接找作者导出的 `.pt`）。
- **ModelScope / CSDN / GitHub**：国内下载速度更快，搜索关键词 `YOLOv8n 安全帽 onnx`、`烟头检测 yolov8`、`明火烟雾 yolov8n`。

---

## 4. 从零训练「地面烟头检测」专用轻量化模型并上传

### 步骤 1：准备数据集（推荐两个免费源）
- **TACO 数据集**（街面垃圾，含 `Cigarette` 标注）：`http://tacodataset.org/`（用转换脚本导出为 YOLO 格式，只保留 `Cigarette` 单类，效果最稳）。
- **Roboflow Universe**：搜索 `Cigarette Butt Detection`，选择 Export → **`YOLOv8`** 格式下载并解压。
- **补充现场负样本（降低误报的关键！）**：从自己手机拍的地面瓷砖、枯叶、纸屑、白色胶带截 100–200 张无烟头空图片（不写标注 `.txt` 或留空 `.txt`）。

### 步骤 2：在本地电脑或免费 Google Colab GPU 上训练
```bash
pip install ultralytics onnx onnxslim

# 使用轻量化 nano 权重微调（单类烟头推荐 60~100 epoch）
yolo detect train \
  model=yolo11n.pt \
  data=./cigarette_butt/data.yaml \
  imgsz=640 \
  epochs=80 \
  batch=16 \
  name=cig_butt_n
```

> **小目标调优提示**：如果画面里烟头特别小，可将 `imgsz` 提高到 `960`（手机拉近拍摄时 `640` 已足够，且推理速度快 2 倍）。

### 步骤 3：导出兼容浏览器 WASM 与服务端 CPU 的 ONNX
```bash
yolo export \
  model=runs/detect/cig_butt_n/weights/best.pt \
  format=onnx \
  imgsz=640 \
  simplify=True \
  opset=12
```
得到的 `best.onnx` 体积约 **10–12 MB**。

### 步骤 4：网页端一键上传热生效（免重启）
1. 登录指挥台，切换到顶部 **「AI 监管」 → 「模型管理」**。
2. 选择刚刚导出的 `best.onnx`，填写：
   - **模型名称**：`地面烟头专用检测 v1`
   - **输出格式**：`YOLO11 ([1, 4+C, N])`（若用 `yolov8n.pt` 训练选 `YOLOv8`）
   - **输入分辨率**：`640`
   - **类别标签**：`cigarette_butt`（多类按 `data.yaml` 索引顺序用英文逗号分隔）
3. 点击 **「上传并注册模型」**。
4. 切换到 **「监管规则」** 新增/编辑规则绑定该模型，勾选启用后回到 **「实时指挥」** 点击 **「开启 AI 检测」** 即可实时画框与抓拍告警。

---

## 5. 可选：启用 24/7 云端无头 AI 检测 Worker

当前阿里云 ECS 为 `2 vCPU / 4 GiB`，默认不启动此容器以保证 WebRTC 直播低延迟。如需无人值守检测：

```bash
cd /opt/remote-dispatch
docker compose \
  -f deploy/cloud/docker-compose.cloud.yml \
  -f deploy/cloud/docker-compose.ai.yml \
  --env-file deploy/cloud/.env.cloud \
  --profile turn up -d --build ai-worker
```

查看日志：
```bash
docker logs -f rds-cloud-ai-worker
```

停止并释放 CPU/内存：
```bash
docker stop rds-cloud-ai-worker && docker rm rds-cloud-ai-worker
```

---

## 6. 交警队 / 多路固定摄像头（IPC / NVR RTSP）纳管与多并发建议

如果接入的是路口海康/大华等 **RTSP 固定摄像头**（而非手机 H5），可先调用 `/api/sessions/:id/join` 签发每路摄像头的推流 Token（或直接在平台点「FFmpeg 测试流」获取 `rtmp://...` 地址），然后用 FFmpeg 无转码直推到 SRS 7：

```bash
ffmpeg -rtsp_transport tcp -i "rtsp://admin:密码@摄像头IP:554/Streaming/Channels/101" \
  -c:v copy -c:a aac -f flv "rtmp://服务器IP:1935/live/<streamKey>?token=<publishToken>"
```

多路并发与 AI 监管推荐配置：
- **浏览器多画面同窗模式**：支持自由勾选 **1–9 路摄像头**（自动切换 `1×1` / `2×2` / `3×3` 宫格），开启 **「开启 AI 检测」** 后按公平轮询对**全部已勾选在线画面**逐路执行区域入侵/烟头检测并独立画框与触发告警（单台普通办公电脑建议 4–6 路，独显/高配 i7 可跑 9 路）。
- **24/7 无人值守服务端方案**：当前 `2 vCPU / 4 GiB` 云主机仅适合 1–2 路低频采样（2.5s/帧）；若交警队需长期稳定跑 **8–32 路** 固定摄像头实时 AI 区域入侵检测，建议将 `ai-worker/` 部署到局域网带 **NVIDIA GPU** 的工作站（如 RTX 3060/4060，改用 `onnxruntime-gpu`）或 ≥8 核服务器。

---

## 7. 本次同步修复的系统隐形隐患清单

- **多并发码流带宽与防竞态**：
  - 手机端新增 **均衡（480p / 700kbps / 20fps，默认） / 高清（720p / 1.2Mbps / 25fps） / 省流（360p / 400kbps / 15fps）** 档位切换，通过 `RTCRtpSender.setParameters()` 硬限码率/帧率与 `degradationPreference: 'maintain-framerate'`，避免多手机并发打爆上行或服务端带宽。
  - 手机端支持切网/丢流 **自动重连（最多 3 次指数退避）** 及 `pagehide` `keepalive` 立即释放 SRS 会话。
  - 平台端 `WhepPlayer` 增加 **`playSeq` 单调版本号 + `AbortController`**，解决快速切换多路流时的拉流竞态与 SRS 连接泄漏，并新增 **2×2 多画面宫格**（最多 4 路并发预览）。
- **SRS >10 路并发分页截断 Bug**：`/api/v1/clients/` 与 `/api/v1/streams/` 均补上 `?count=1000`，避免超过 10 路客户端时踢流或状态查询漏掉后面的流。
- **SQLite `play_tokens` 无限膨胀隐患**：`buildSignedWhepUrl()` 增加内存缓存复用（踢流/删流/结束会话立即失效），同时定时每 6 小时自动清理过期/已吊销 Token。
- **并发转码打爆 CPU 隐患**：`on_dvr` FLV→MP4 转码改为 **单并发 FIFO 队列**（`MAX_TRANSCODE_JOBS=1`、`-threads 1`、5 分钟硬超时强杀）。
- **安全与资源泄漏加固**：
  - 全局 `express.json` 限制降至 `2mb`（仅标注与告警抓拍接口放宽 `25mb`）。
  - 云端登录模式下关闭通配符 `cors()`。
  - WebSocket 设置 `maxPayload: 256KB` 与单连接 `30 msg/s` 限流；活跃消息同步刷新保活标记。
  - `/api/files` Range 流播放增加 `res.on('close')` 销毁读流，防止拖拽进度条导致 FD 泄漏；告警截图 `alerts/` 设为管理员专属。
  - SRS Webhook 密钥比对改为恒定时间 `timingSafeEqual`；`/rtc/v1` 代理增加 30s 超时与断开销毁。
  - 云端容器增加 `mem_limit` 防止单服务 OOM 连带杀死 SRS；`srs.conf` 与单机模板同步 `max_connections 800`。
