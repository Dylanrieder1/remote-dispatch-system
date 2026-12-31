#!/bin/sh
set -eu

CERT_DIR="/etc/nginx/certs"
CERT_FILE="${CERT_DIR}/server.crt"
KEY_FILE="${CERT_DIR}/server.key"
IP_FILE="${CERT_DIR}/.candidate_ip"
TARGET_IP="${CANDIDATE_IP:-127.0.0.1}"

mkdir -p "${CERT_DIR}"

NEED_CERT=0
if [ ! -f "${CERT_FILE}" ] || [ ! -f "${KEY_FILE}" ]; then
  NEED_CERT=1
elif [ ! -f "${IP_FILE}" ] || [ "$(cat "${IP_FILE}")" != "${TARGET_IP}" ]; then
  NEED_CERT=1
fi

if [ "${NEED_CERT}" -eq 1 ]; then
  echo "[nginx-init] Generating self-signed TLS certificate for localhost, 127.0.0.1, ${TARGET_IP}"
  SAN="DNS:localhost,IP:127.0.0.1"
  if echo "${TARGET_IP}" | grep -Eq '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$'; then
    if [ "${TARGET_IP}" != "127.0.0.1" ]; then
      SAN="${SAN},IP:${TARGET_IP}"
    fi
  elif [ -n "${TARGET_IP}" ] && [ "${TARGET_IP}" != "localhost" ]; then
    SAN="${SAN},DNS:${TARGET_IP}"
  fi

  openssl req -x509 -nodes -days 825 -newkey rsa:2048 \
    -keyout "${KEY_FILE}" \
    -out "${CERT_FILE}" \
    -subj "/CN=${TARGET_IP}" \
    -addext "subjectAltName=${SAN}" \
    -addext "basicConstraints=critical,CA:FALSE" \
    -addext "keyUsage=critical,digitalSignature,keyEncipherment" \
    -addext "extendedKeyUsage=serverAuth" >/dev/null 2>&1

  echo "${TARGET_IP}" > "${IP_FILE}"
fi

cp /etc/nginx/templates/default.conf.template /etc/nginx/conf.d/default.conf
nginx -t
exec nginx -g "daemon off;"
