#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="${SCRIPT_DIR}/.env.cloud"
TEMPLATE_CONF="${SCRIPT_DIR}/srs.cloud.conf.template"
RENDERED_CONF="${SCRIPT_DIR}/srs.cloud.conf"
ACTIVE_CADDYFILE="${SCRIPT_DIR}/Caddyfile.active"
COMPOSE_FILE="${SCRIPT_DIR}/docker-compose.cloud.yml"

echo "=== 远程调度系统 · 云端服务器安全部署脚本 ==="

if ! command -v docker >/dev/null 2>&1; then
  echo "[1/6] 未检测到 Docker，正在安装 Docker..."
  curl -fsSL https://get.docker.com | sh
  systemctl enable --now docker || true
else
  echo "[1/6] 已检测到 Docker: $(docker --version)"
fi

if ! docker compose version >/dev/null 2>&1; then
  echo "错误：当前 Docker 缺少 compose 插件，请安装 docker-compose-plugin。" >&2
  exit 1
fi

is_ipv4() {
  [[ "$1" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]]
}

if [ ! -f "${ENV_FILE}" ]; then
  echo "[2/6] 首次部署，请输入以下信息："
  echo "      提示：如果没有域名（或域名未备案），直接输入云主机公网 IPv4 即可，脚本会自动启用自签 HTTPS 模式。"
  read -r -p "云主机公网 IPv4 (如 47.100.x.x): " INPUT_IP
  read -r -p "访问域名（无域名直接回车，将使用公网 IP）: " INPUT_DOMAIN
  INPUT_DOMAIN="${INPUT_DOMAIN:-${INPUT_IP}}"

  if is_ipv4 "${INPUT_DOMAIN}"; then
    INPUT_EMAIL="noreply@localhost"
    echo "      -> 检测到纯 IP 模式（无需域名备案，首次打开网页需信任一次自签证书）。"
  else
    read -r -p "Let's Encrypt 证书通知邮箱 (如 ops@example.com): " INPUT_EMAIL
  fi

  read -r -p "是否同时启用 coturn TURN 中继（建议开启，防止严格 4G/5G/企业网黑屏） [Y/n]: " INPUT_TURN
  INPUT_TURN="${INPUT_TURN:-Y}"

  if [ -z "${INPUT_IP}" ] || [ -z "${INPUT_DOMAIN}" ] || [ -z "${INPUT_EMAIL}" ]; then
    echo "错误：公网 IP 和访问地址为必填项。" >&2
    exit 1
  fi

  ADMIN_PASS="$(openssl rand -base64 18 | tr -d '/+=')"
  SESS_SECRET="$(openssl rand -hex 32)"
  HOOK_SECRET="$(openssl rand -hex 24)"
  TURN_SEC=""
  TURN_URL_VAL=""

  if [[ "${INPUT_TURN}" =~ ^[Yy]$ ]]; then
    TURN_SEC="$(openssl rand -hex 24)"
    TURN_URL_VAL="turn:${INPUT_IP}:3478?transport=udp,turn:${INPUT_IP}:3478?transport=tcp"
  fi

  cat > "${ENV_FILE}" <<EOF
DOMAIN=${INPUT_DOMAIN}
PUBLIC_IP=${INPUT_IP}
ACME_EMAIL=${INPUT_EMAIL}
ADMIN_USERNAME=admin
ADMIN_PASSWORD=${ADMIN_PASS}
ADMIN_PASSWORD_HASH=
SESSION_SECRET=${SESS_SECRET}
SRS_HOOK_SECRET=${HOOK_SECRET}
ADMIN_TOKEN_TTL_SEC=43200
PUBLISH_TOKEN_TTL_SEC=7200
RECORDING_RETENTION_DAYS=30
ENABLE_DVR_TRANSCODE=true
TURN_URLS=${TURN_URL_VAL}
TURN_SECRET=${TURN_SEC}
ICE_SERVERS_JSON=[]
EOF
  chmod 600 "${ENV_FILE}"
  GENERATED_PASS="${ADMIN_PASS}"
  echo "[2/6] 已生成 ${ENV_FILE}（权限 600）。"
else
  echo "[2/6] 使用已有配置 ${ENV_FILE}"
  chmod 600 "${ENV_FILE}"
  GENERATED_PASS=""
fi

# 读取环境变量
set -a
# shellcheck source=/dev/null
source "${ENV_FILE}"
set +a

if [ -z "${SRS_HOOK_SECRET:-}" ] || [ "${SRS_HOOK_SECRET}" = "CHANGE_ME_48_HEX" ]; then
  echo "错误：请先在 ${ENV_FILE} 中设置随机 SRS_HOOK_SECRET。" >&2
  exit 1
fi

echo "[3/6] 渲染安全加固版 srs.cloud.conf ..."
sed "s|__SRS_HOOK_SECRET__|${SRS_HOOK_SECRET}|g" "${TEMPLATE_CONF}" > "${RENDERED_CONF}"
chmod 600 "${RENDERED_CONF}"

echo "[4/6] 选择 Caddy HTTPS 模式..."
if is_ipv4 "${DOMAIN}"; then
  cp "${SCRIPT_DIR}/Caddyfile.ip" "${ACTIVE_CADDYFILE}"
  TLS_MODE="纯 IP 自签证书模式（手机和电脑首次访问点「高级 -> 继续前往」）"
else
  cp "${SCRIPT_DIR}/Caddyfile" "${ACTIVE_CADDYFILE}"
  TLS_MODE="域名 Let's Encrypt 正式 HTTPS 证书模式"
fi
echo "      ${TLS_MODE}"

if command -v ufw >/dev/null 2>&1; then
  echo "[5/6] 配置 UFW 防火墙（仅开放必要端口）..."
  ufw allow 22/tcp >/dev/null 2>&1 || true
  ufw allow 80/tcp >/dev/null 2>&1 || true
  ufw allow 443/tcp >/dev/null 2>&1 || true
  ufw allow 443/udp >/dev/null 2>&1 || true
  ufw allow 8000/udp >/dev/null 2>&1 || true
  ufw allow 8000/tcp >/dev/null 2>&1 || true
  if [ -n "${TURN_SECRET:-}" ]; then
    ufw allow 3478/udp >/dev/null 2>&1 || true
    ufw allow 3478/tcp >/dev/null 2>&1 || true
    ufw allow 49152:49252/udp >/dev/null 2>&1 || true
  fi
  echo "      提醒：请在云厂商控制台【安全组】同步放行上述端口，切勿放行 1935/1985/8080/3001。"
else
  echo "[5/6] 未检测到 ufw，请在云厂商控制台【安全组】放行：TCP 80/443/8000, UDP 443/8000（启用 TURN 再放行 3478/tcp+udp 与 49152-49252/udp）。"
fi

echo "[6/6] 构建并启动云端容器集群..."
PROFILE_ARGS=()
if [ -n "${TURN_SECRET:-}" ]; then
  PROFILE_ARGS+=(--profile turn)
fi

docker compose -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" "${PROFILE_ARGS[@]}" up -d --build

echo ""
echo "=========================================================="
echo "部署完成！"
echo "本地电脑登录地址 : https://${DOMAIN}/"
echo "HTTPS 模式       : ${TLS_MODE}"
echo "管理员账号       : ${ADMIN_USERNAME:-admin}"
if [ -n "${GENERATED_PASS}" ]; then
  echo "管理员密码       : ${GENERATED_PASS}  (请立即妥善保存，不会再次打印)"
fi
echo ""
echo "后续使用方式："
echo "  1. 本地电脑直接浏览器打开 https://${DOMAIN}/ 并登录；"
echo "     或在 远程调度系统.exe 中切换到「连接云端服务器」填入该地址！"
echo "  2. 登录后新建会话，手机用 4G/5G 扫码即可回传音视频。"
echo ""
echo "常用命令："
echo "  查看日志 : docker compose -f ${COMPOSE_FILE} --env-file ${ENV_FILE} logs -f"
echo "  加密备份 : ${SCRIPT_DIR}/backup.sh"
echo "=========================================================="
