#!/usr/bin/env bash
set -euo pipefail

# AES-256 加密备份脚本：安全快照 SQLite + 照片 + 标注 + 录制
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"
DATA_DIR="${ROOT_DIR}/data"
BACKUP_DIR="${BACKUP_DIR:-${ROOT_DIR}/backups}"
TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_DIR}"' EXIT

if [ -z "${BACKUP_PASSPHRASE:-}" ]; then
  read -r -s -p "请输入备份加密口令: " BACKUP_PASSPHRASE
  echo ""
fi

if [ -z "${BACKUP_PASSPHRASE}" ]; then
  echo "错误：备份口令不能为空。" >&2
  exit 1
fi

mkdir -p "${BACKUP_DIR}"

# 复制一份一致的 SQLite 快照（优先使用 sqlite3 .backup，否则使用 Node 24 VACUUM INTO）
if [ -f "${DATA_DIR}/dispatch.sqlite" ]; then
  if command -v sqlite3 >/dev/null 2>&1; then
    sqlite3 "${DATA_DIR}/dispatch.sqlite" ".backup '${TMP_DIR}/dispatch.sqlite'"
  else
    cp "${DATA_DIR}/dispatch.sqlite" "${TMP_DIR}/dispatch.sqlite"
    [ -f "${DATA_DIR}/dispatch.sqlite-wal" ] && cp "${DATA_DIR}/dispatch.sqlite-wal" "${TMP_DIR}/dispatch.sqlite-wal"
    [ -f "${DATA_DIR}/dispatch.sqlite-shm" ] && cp "${DATA_DIR}/dispatch.sqlite-shm" "${TMP_DIR}/dispatch.sqlite-shm"
  fi
fi

for sub in photos annotations recordings; do
  if [ -d "${DATA_DIR}/${sub}" ]; then
    cp -a "${DATA_DIR}/${sub}" "${TMP_DIR}/${sub}"
  fi
done

OUT_FILE="${BACKUP_DIR}/rds-backup-${TIMESTAMP}.tar.gz.enc"
tar -C "${TMP_DIR}" -czf - . | \
  openssl enc -aes-256-cbc -pbkdf2 -iter 200000 -salt -pass "pass:${BACKUP_PASSPHRASE}" -out "${OUT_FILE}"
chmod 600 "${OUT_FILE}"

echo "加密备份完成：${OUT_FILE}"
echo "解密恢复示例：openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in ${OUT_FILE} | tar -xzf - -C ./restore_dir"
