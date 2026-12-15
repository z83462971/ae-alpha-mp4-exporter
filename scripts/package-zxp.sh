#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PLUGIN_SRC="$REPO_ROOT/plugin"
DIST_DIR="$REPO_ROOT/dist"
CERT_FILE="$DIST_DIR/self-signed.p12"
CERT_PASS="${ZXP_CERT_PASS:-alpha123456}"
OUT_ZXP="$DIST_DIR/AlphaMP4Exporter-1.3.0.zxp"
ZXPSIGN="${ZXPSIGNCMD:-ZXPSignCmd}"

if ! command -v "$ZXPSIGN" >/dev/null 2>&1; then
  echo "❌ 未找到 ZXPSignCmd 命令。"
  echo "请从 Adobe CEP 官方仓库下载 ZXPSignCmd 并放入 PATH，或通过环境变量指定："
  echo "  ZXPSIGNCMD=/path/to/ZXPSignCmd ./scripts/package-zxp.sh"
  exit 1
fi

mkdir -p "$DIST_DIR"

if [[ ! -f "$CERT_FILE" ]]; then
  echo "==> 生成自签名证书: $CERT_FILE"
  "$ZXPSIGN" -selfSignedCert CN Beijing "AlphaTools" "AlphaMP4Exporter" "$CERT_PASS" "$CERT_FILE"
fi

rm -f "$OUT_ZXP"

# Stage clean plugin directory without .debug file
STAGE_DIR="$(mktemp -d)"
trap 'rm -rf "$STAGE_DIR"' EXIT
cp -R "$PLUGIN_SRC/" "$STAGE_DIR/"
rm -f "$STAGE_DIR/.debug"

echo "==> 正在打包签名 ZXP: $OUT_ZXP"
"$ZXPSIGN" -sign "$STAGE_DIR" "$OUT_ZXP" "$CERT_FILE" "$CERT_PASS"

echo "✅ ZXP 打包完成: $OUT_ZXP"
echo "设计师可使用 Anastasiy's Extension Manager 或 ZXPInstaller 双击安装。"
