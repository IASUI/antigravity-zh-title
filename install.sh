#!/usr/bin/env bash
set -euo pipefail

IS_UNINSTALL="${AGY_ZH_UNINSTALL:-0}"
for arg in "$@"; do
  if [ "$arg" = "--uninstall" ]; then
    IS_UNINSTALL="1"
  fi
done

SIDECAR_ID="auto-zh-title"
CONFIG_ROOT="${HOME}/.gemini/config"
TARGET_DIR="${CONFIG_ROOT}/sidecars/${SIDECAR_ID}"
CONFIG_PATH="${CONFIG_ROOT}/config.json"
BASE_URL="https://github.com/IASUI/antigravity-zh-title/releases/latest/download"

if ! command -v node >/dev/null 2>&1; then
  echo "错误：未检测到 Node.js，请先安装 Node.js 18+（https://nodejs.org/）后再运行本脚本。" >&2
  exit 1
fi

NODE_VER_RAW="$(node -v | sed 's/^v//')"
NODE_MAJOR="${NODE_VER_RAW%%.*}"
if ! [[ "$NODE_MAJOR" =~ ^[0-9]+$ ]] || [ "$NODE_MAJOR" -lt 18 ]; then
  echo "错误：当前 Node.js 版本为 v${NODE_VER_RAW}，需要 Node.js 18 及以上版本。" >&2
  exit 1
fi

if [ "$IS_UNINSTALL" = "1" ]; then
  if [ -f "$CONFIG_PATH" ]; then
    AGY_CFG_PATH="$CONFIG_PATH" AGY_SIDECAR_ID="$SIDECAR_ID" node -e '
const fs = require("fs");
const p = process.env.AGY_CFG_PATH;
const id = process.env.AGY_SIDECAR_ID;
const d = JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
if (d.sidecars && typeof d.sidecars === "object") {
  delete d.sidecars[id];
  fs.writeFileSync(p, JSON.stringify(d, null, 2) + "\n", "utf8");
}
'
  fi
  if [ -d "$TARGET_DIR" ]; then
    rm -rf "$TARGET_DIR"
  fi
  echo "已完成卸载：已移除 auto-zh-title Sidecar 及配置项。"
  echo "请重启一次 Antigravity 客户端使其完全生效。"
  exit 0
fi

mkdir -p "$TARGET_DIR"

SCRIPT_DIR=""
if [ -n "${BASH_SOURCE[0]:-}" ] && [ -f "${BASH_SOURCE[0]}" ]; then
  SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
fi

USE_LOCAL="0"
if [ -n "$SCRIPT_DIR" ] && [ -f "${SCRIPT_DIR}/sidecar.json" ] && [ -f "${SCRIPT_DIR}/worker.mjs" ]; then
  USE_LOCAL="1"
fi

for file in sidecar.json worker.mjs; do
  if [ "$USE_LOCAL" = "1" ]; then
    cp -f "${SCRIPT_DIR}/${file}" "${TARGET_DIR}/${file}"
  else
    if ! command -v curl >/dev/null 2>&1; then
      echo "错误：需要 curl 来下载 ${file}。" >&2
      exit 1
    fi
    echo "正在下载 ${file} ..."
    curl -fsSL "${BASE_URL}/${file}" -o "${TARGET_DIR}/${file}"
  fi
done

AGY_CFG_PATH="$CONFIG_PATH" AGY_SIDECAR_ID="$SIDECAR_ID" node -e '
const fs = require("fs");
const path = require("path");
const p = process.env.AGY_CFG_PATH;
const id = process.env.AGY_SIDECAR_ID;
fs.mkdirSync(path.dirname(p), { recursive: true });
let d = {};
if (fs.existsSync(p)) {
  const raw = fs.readFileSync(p, "utf8").replace(/^\uFEFF/, "").trim();
  if (raw) d = JSON.parse(raw);
}
if (!d.sidecars || typeof d.sidecars !== "object" || Array.isArray(d.sidecars)) {
  d.sidecars = {};
}
d.sidecars[id] = { enabled: true };
fs.writeFileSync(p, JSON.stringify(d, null, 2) + "\n", "utf8");
'

echo ""
echo "安装成功！已部署 Antigravity 侧边栏中文标题守护（auto-zh-title）。"
echo "安装目录: ${TARGET_DIR}"
echo "请重启一次 Antigravity 客户端即可自动生效。"
