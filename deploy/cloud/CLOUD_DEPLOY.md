# 云端部署 + 本地电脑登录观看 · 详细环境配置教程

本方案为最终推荐架构：**后端 + SRS 7 流媒体 + Caddy HTTPS + SQLite 全部部署在云主机，本地电脑只需登录网页（或用 `远程调度系统.exe` 的「连接云端服务器」模式）观看手机 4G/5G 推流**，本地无需安装 Docker、SRS、Node.js 或 Tailscale。

```mermaid
flowchart LR
    Phone["手机现场端 (4G/5G)\n扫码打开 /m/?session=...&invite=..."]
    PC["本地电脑指挥台\n浏览器 或 远程调度系统.exe(云端模式)"]
    subgraph Cloud["云主机 (Ubuntu 22.04/24.04)"]
        Caddy["Caddy 2 (:80 / :443 HTTPS)\nLet's Encrypt 证书 或 纯 IP 自签"]
        Backend["Node.js + TS + WS (:3001 内网)\n登录鉴权 / 邀请校验 / 录制转码"]
        SRS["SRS 7 (:8000 UDP+TCP)\nWHIP/WHEP + DVR"]
        Coturn["coturn (可选 :3478)\n对称 NAT 动态中继"]
        Data[("SQLite + 照片/标注/录像\n加密备份 backup.sh")]
    end

    Phone -- "HTTPS / WSS / WHIP" --> Caddy
    PC -- "登录 HTTPS / WSS / WHEP" --> Caddy
    Phone -. "WebRTC 媒体 (:8000 / TURN :3478)" .-> SRS
    PC -. "WebRTC 媒体 (:8000 / TURN :3478)" .-> SRS
    Phone -. "受限网络中继" .-> Coturn
    PC -. "受限网络中继" .-> Coturn
    Caddy --> Backend
    Caddy --> SRS
    SRS -- "on_publish / on_play / on_dvr\n(SRS_HOOK_SECRET)" --> Backend
    Backend --> Data
    SRS --> Data
```

---

## 第一步：准备云主机环境

1. **购买云服务器**（阿里云 / 腾讯云 / 华为云 / 任意海外 VPS 均可）：
   - **操作系统**：`Ubuntu 22.04 LTS` 或 `Ubuntu 24.04 LTS`（64 位）
   - **配置**：最低 `2 核 2G`，推荐 **`2 核 4G`**，硬盘 `40 GB` 以上
   - **公网带宽**：建议 **`≥ 5 Mbps`**（按流量计费的弹性带宽体验更好，1 路 720p 约 1~2 Mbps）
2. **域名与备案说明（两种模式脚本都支持）**：
   - **有域名且已完成备案（海外云免备案）**：推荐！在 DNS 解析中添加一条 **`A` 记录**，把例如 `dispatch.example.com` 指向云主机公网 IP，脚本会自动申请 Let's Encrypt 正式 HTTPS 证书，手机扫码**零证书警告**。
   - **暂时没有域名 / 未备案**：直接用**云主机公网 IPv4**！`deploy.sh` 会自动切换到 `Caddyfile.ip`（`tls internal` 自签 HTTPS 证书），浏览器/手机首次打开点一次「高级 → 继续前往」即可正常调用摄像头。
3. **配置云厂商【安全组】（非常关键！十有八九连不上都是漏配这里）**：

| 方向 | 协议 | 端口 | 用途 | 是否必需 |
| --- | --- | --- | --- | --- |
| 入方向 | TCP | `22` | SSH 远程登录（建议限定自己 IP） | 必需 |
| 入方向 | TCP | `80` | HTTP 跳转与 Let's Encrypt 验证 | 必需 |
| 入方向 | TCP | `443` | HTTPS 网页 / API / WSS / WHIP&WHEP 信令 | 必需 |
| 入方向 | UDP | `443` | HTTP/3（可选加速） | 可选 |
| 入方向 | **UDP** | **`8000`** | **WebRTC 实时音视频主通道** | **必需** |
| 入方向 | **TCP** | **`8000`** | **WebRTC TCP 回退通道** | **必需** |
| 入方向 | TCP + UDP | `3478` | `coturn` TURN 中继信令 | 开 TURN 必需 |
| 入方向 | UDP | `49152-49252` | `coturn` TURN 媒体中继端口段 | 开 TURN 必需 |
| **禁止开放** | TCP | `1935, 1985, 8080, 3001` | 内部 RTMP / SRS API / 后端端口 | **严禁放行** |

---

## 第二步：上传项目到云主机

在**本地电脑 PowerShell** 中（把 `root` 和 `你的公网IP` 替换成实际值，也可直接用宝塔/WinSCP/Xftp 上传）：

### 方式 1：用 `git` 拉取（若已托管到私有 Git 仓库）
```bash
ssh root@你的公网IP
git clone <你的仓库地址> /opt/remote-dispatch
cd /opt/remote-dispatch
```

### 方式 2：直接从本地打包上传（排除 `node_modules`、`data`、`*.exe`、`packaging/_cache`）
在本地 Windows PowerShell 执行：
```powershell
cd "d:\Program\远程调度系统"
tar --exclude="node_modules" --exclude="data" --exclude="packaging/_cache" --exclude="*.exe" --exclude="dist" -czf rds-cloud.tar.gz .
scp rds-cloud.tar.gz root@你的公网IP:/opt/
```
然后 SSH 登录云主机解压：
```bash
ssh root@你的公网IP
mkdir -p /opt/remote-dispatch
tar -xzf /opt/rds-cloud.tar.gz -C /opt/remote-dispatch
rm -f /opt/rds-cloud.tar.gz
cd /opt/remote-dispatch
```

> 若云主机在国内拉取 Docker Hub / npm 镜像较慢，可提前在云主机 `/etc/docker/daemon.json` 配置合规镜像加速器后执行 `systemctl restart docker`。

---

## 第三步：一键部署云端服务

在云主机 `/opt/remote-dispatch` 目录执行：

```bash
# 确保脚本使用 Linux LF 换行符并赋予执行权限
sed -i 's/\r$//' deploy/cloud/*.sh
chmod +x deploy/cloud/deploy.sh deploy/cloud/backup.sh

# 一键安装 Docker、生成强密钥、配置 UFW、启动服务
sudo ./deploy/cloud/deploy.sh
```

按终端交互提示依次输入：
1. **云主机公网 IPv4**（如 `47.100.x.x`，**一定要填公网 IP，不要填 `172.x` 内网 IP！**）
2. **访问域名**（如 `dispatch.example.com`；没有域名直接按回车，自动走纯 IP 自签模式）
3. **证书通知邮箱**（域名模式时填写，如 `ops@example.com`）
4. **是否启用 `coturn` TURN 中继**（默认 `Y`，强烈建议开启以兼容严苛 4G/5G/公司 Wi-Fi）

部署完成后终端会**一次性打印**：
- **本地电脑登录地址**：`https://<域名或公网IP>/`
- **管理员账号**：`admin`
- **管理员密码**：随机 24 位强密码（**立即保存到密码管理器**，脚本不会再次打印）

确认所有容器正常运行：
```bash
docker compose -f deploy/cloud/docker-compose.cloud.yml --env-file deploy/cloud/.env.cloud ps
```
预期 `rds-cloud-srs`、`rds-cloud-backend`、`rds-cloud-caddy`（以及启用 TURN 时的 `rds-cloud-coturn`）均为 `Up` / `healthy`。

---

## 第四步：本地电脑登录观看（两种方式任选）

### 方式 1：直接用本地浏览器（零安装，推荐）
1. 本地电脑打开 Chrome / Edge，访问 **`https://<你的域名或公网IP>/`**（纯 IP 模式首次点「高级 → 继续前往」）。
2. 输入管理员账号 `admin` 和部署脚本打印的密码登录。
3. 登录后点击左侧 **「新建会话」**，平台自动生成带随机 **`invite`** 凭证的二维码。

### 方式 2：用 `远程调度系统.exe` 桌面窗口连接云端
1. 双击本地的 **[远程调度系统.exe](../../远程调度系统.exe)**。
2. 顶部模式切换到 **「连接云端服务器（免本地 SRS）」**。
3. 填入云端地址（如 `https://dispatch.example.com` 或 `https://47.100.x.x`），点击 **「连接并打开」**（支持自动检测云端 `/api/health` 在线状态，并以独立桌面窗口打开指挥台，**不启动本地 `srs.exe` 和 `node.exe`**，关闭启动器时会自动关闭该网页窗口）。

---

## 第五步：手机 4G/5G 端到端联调验收

1. **手机关闭 Wi-Fi，切换纯 4G/5G 流量**（不要连电脑 Wi-Fi，也不要开 Tailscale）。
2. 用手机浏览器（iOS Safari / Android Chrome，若用微信扫码请点右上角「在浏览器打开」）扫平台二维码（地址应含 `/m/?session=...&invite=...`）。
3. 域名模式直接无提示进入；纯 IP 模式首次点「高级 → 继续前往」。
4. 允许摄像头/麦克风权限 → 点击 **「开启摄像头并开始回传」**：
   - [ ] 手机显示绿色 **`回传中`**，本地电脑指挥台自动播放实时画面且显示 RTT/码率/FPS
   - [ ] 切换前后摄、麦克风静音、闪光灯（支持时）、拍照上传均正常
   - [ ] 电脑截图标注推送到手机；手机点 **「标注」** 画箭头回传电脑弹出预览
   - [ ] 电脑点 **「开启对讲」**，手机端能听到指挥语音（若被自动播放拦截，点提示条解锁）
   - [ ] 电脑点 **「浏览器录制」** 或停止推流触发 **SRS DVR**，在「录制与日志」可拖拽回放
   - [ ] **安全验收**：
     - 未登录访问 `https://<域名或IP>/api/sessions` 返回 **`401`**
     - 外部访问 `https://<域名或IP>/api/srs/hooks` 返回 **`403`**
     - 去掉手机链接中的 `&invite=...` 访问返回 **`403`**
     - 电脑点「结束当前会话」后，原二维码与推流/拉流 Token 立即失效

---

## 第六步：日常运维、升级与加密备份

- **查看实时日志**：
  ```bash
  docker compose -f deploy/cloud/docker-compose.cloud.yml --env-file deploy/cloud/.env.cloud logs -f srs backend caddy
  ```
- **忘记或更换管理员密码**：
  编辑 `deploy/cloud/.env.cloud` 中的 `ADMIN_PASSWORD`（或填入 `scrypt` 哈希到 `ADMIN_PASSWORD_HASH`），然后重启 backend：
  ```bash
  docker compose -f deploy/cloud/docker-compose.cloud.yml --env-file deploy/cloud/.env.cloud up -d backend
  ```
  > 生成 `scrypt` 哈希命令：
  > ```bash
  > node -e "const c=require('crypto');const p=process.argv[1];const s=c.randomBytes(16).toString('hex');console.log('scrypt$'+s+'$'+c.scryptSync(p,s,64).toString('hex'))" '你的强密码'
  > ```
- **AES-256 加密备份**（建议配置 cron 每天凌晨跑一次并同步到对象存储）：
  ```bash
  BACKUP_PASSPHRASE='你的备份口令' ./deploy/cloud/backup.sh
  ```
- **解密恢复**：
  ```bash
  openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in backups/rds-backup-xxxx.tar.gz.enc | tar -xzf - -C ./restore_dir
  ```
- **无摄像头时用 FFmpeg 测试云端推流（不暴露公网 1935，走 SSH 隧道）**：
  ```bash
  # 在本地电脑终端 1 建加密隧道：
  ssh -N -L 1935:127.0.0.1:1935 root@你的公网IP
  # 在云端指挥台点击「FFmpeg 测试流」复制命令，把地址里的 IP 改成 127.0.0.1 后在本地终端 2 执行即可
  ```

---

## 常见问题排查

| 现象 | 原因与处理 |
| --- | --- |
| 打开 `https://<域名>/` 提示 SSL 错误 | 检查 DNS `A` 记录是否已生效、安全组 TCP `80/443` 是否放行；看 `docker compose logs caddy` |
| 手机能开网页，但视频一直 `连接中`/黑屏 | 99% 是安全组漏放行 **UDP `8000`**，或 `.env.cloud` 的 `PUBLIC_IP` 误填成了内网 `172.x` IP；修正后执行 `docker compose ... up -d --force-recreate srs` |
| 特定公司 Wi-Fi 或移动 5G 下视频偶尔黑屏 | 确认部署时已开启 `coturn`（安全组放行 `3478/tcp+udp` 和 `49152-49252/udp`） |
| 登录后刷新仍跳回登录页 | 确认是通过 **`https://`** 访问（云端强制 `COOKIE_SECURE=true`，HTTP 下浏览器不会保存安全 Cookie） |
| 手机扫码提示「会话链接无效或已过期」 | 检查扫码 URL 是否完整保留 `&invite=...`，且会话未点击「结束」 |
| 修改了代码想更新云端 | 重新上传代码后执行 `docker compose -f deploy/cloud/docker-compose.cloud.yml --env-file deploy/cloud/.env.cloud up -d --build` |
