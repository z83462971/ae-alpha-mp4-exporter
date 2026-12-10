#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PLUGIN_SRC="$REPO_ROOT/plugin"
EXT_ID="com.alpha.mp4exporter"
EXT_DIR="$HOME/Library/Application Support/Adobe/CEP/extensions"
TARGET_PATH="$EXT_DIR/$EXT_ID"

MODE="symlink"
if [[ "${1:-}" == "--copy" ]]; then
  MODE="copy"
fi

echo "==> 开启 Adobe CEP PlayerDebugMode (CSXS.9 ~ CSXS.13)..."
for ver in 9 10 11 12 13; do
  defaults write "com.adobe.CSXS.${ver}" PlayerDebugMode 1
done

mkdir -p "$EXT_DIR"

if [[ -L "$TARGET_PATH" || -e "$TARGET_PATH" ]]; then
  echo "==> 移除旧版安装: $TARGET_PATH"
  rm -rf "$TARGET_PATH"
fi

if [[ "$MODE" == "copy" ]]; then
  echo "==> 复制插件文件到: $TARGET_PATH"
  cp -R "$PLUGIN_SRC" "$TARGET_PATH"
else
  echo "==> 创建开发软链接: $TARGET_PATH -> $PLUGIN_SRC"
  ln -s "$PLUGIN_SRC" "$TARGET_PATH"
fi

# Ensure bundled ffmpeg (if present) is executable
if [[ -d "$TARGET_PATH/bin" ]]; then
  find "$TARGET_PATH/bin" -type f -name "ffmpeg" -exec chmod +x {} \; 2>/dev/null || true
fi

echo ""
echo "✅ 安装完成！"
echo "1. 请重启 After Effects"
echo "2. 在菜单栏打开：窗口 (Window) -> 扩展 (Extensions) -> Alpha MP4 导出器 (H5/KRN)"
echo "3. 如需开启远程调试，可在 Chrome 打开 http://localhost:8099"
echo ""

if command -v ffmpeg >/dev/null 2>&1 || [[ -x "/opt/homebrew/bin/ffmpeg" ]] || [[ -x "/usr/local/bin/ffmpeg" ]]; then
  echo "✅ 已检测到本机 FFmpeg，可直接开始导出。"
else
  echo "⚠️  未在本机常见路径检测到 FFmpeg，请执行 'brew install ffmpeg' 或将静态二进制放入 plugin/bin/darwin-$(uname -m)/ffmpeg"
fi
