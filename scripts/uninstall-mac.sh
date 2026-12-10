#!/usr/bin/env bash
set -euo pipefail

EXT_ID="com.alpha.mp4exporter"
TARGET_PATH="$HOME/Library/Application Support/Adobe/CEP/extensions/$EXT_ID"

if [[ -L "$TARGET_PATH" || -e "$TARGET_PATH" ]]; then
  rm -rf "$TARGET_PATH"
  echo "✅ 已卸载插件: $TARGET_PATH"
else
  echo "ℹ️  未找到已安装的插件目录: $TARGET_PATH"
fi
