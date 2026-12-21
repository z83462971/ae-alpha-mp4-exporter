#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
PLUGIN_SRC="$REPO_ROOT/plugin"
DIST_DIR="$REPO_ROOT/dist"
CACHE_DIR="$REPO_ROOT/.cache/ffmpeg-static"
VERSION="1.3.4"
EXT_ID="com.alpha.mp4exporter"
NODE_BIN="${NODE_BIN:-$(command -v node || echo /opt/homebrew/bin/node)}"

BUNDLE_FFMPEG="true"
for arg in "$@"; do
  if [[ "$arg" == "--no-bundle-ffmpeg" ]]; then
    BUNDLE_FFMPEG="false"
  fi
done

PKG_OUT="$DIST_DIR/AlphaMP4Exporter-${VERSION}-macOS.pkg"
ZIP_OUT="$DIST_DIR/AlphaMP4Exporter-${VERSION}.zip"
SUMS_OUT="$DIST_DIR/SHA256SUMS.txt"

mkdir -p "$DIST_DIR"
rm -f "$PKG_OUT" "$ZIP_OUT" "$SUMS_OUT"

# ---------------------------------------------------------
# 0. Ensure bundled static FFmpeg binaries are cached
# ---------------------------------------------------------
if [[ "$BUNDLE_FFMPEG" == "true" ]]; then
  echo "==> 检查并准备内置静态 FFmpeg 依赖 (darwin-arm64 / darwin-x64 / win32-x64)..."
  "$NODE_BIN" "$SCRIPT_DIR/fetch-bundled-ffmpeg.js" darwin-arm64 darwin-x64 win32-x64
fi

TMP_WORK="$(mktemp -d)"
trap 'rm -rf "$TMP_WORK"' EXIT

# ---------------------------------------------------------
# 1. Build native macOS .pkg installer via pkgbuild (bundles macOS arm64 + x64 FFmpeg)
# ---------------------------------------------------------
PKG_ROOT="$TMP_WORK/pkg_root"
PKG_SCRIPTS="$TMP_WORK/pkg_scripts"
PKG_TARGET="$PKG_ROOT/Library/Application Support/Adobe/CEP/extensions/$EXT_ID"

mkdir -p "$PKG_TARGET" "$PKG_SCRIPTS"
cp -R "$PLUGIN_SRC/" "$PKG_TARGET/"
rm -f "$PKG_TARGET/.debug"
find "$PKG_TARGET" -name ".DS_Store" -delete 2>/dev/null || true

if [[ "$BUNDLE_FFMPEG" == "true" ]]; then
  mkdir -p "$PKG_TARGET/bin/darwin-arm64" "$PKG_TARGET/bin/darwin-x64"
  cp "$CACHE_DIR/darwin-arm64/ffmpeg" "$PKG_TARGET/bin/darwin-arm64/ffmpeg"
  cp "$CACHE_DIR/darwin-x64/ffmpeg" "$PKG_TARGET/bin/darwin-x64/ffmpeg"
  chmod +x "$PKG_TARGET/bin/darwin-arm64/ffmpeg" "$PKG_TARGET/bin/darwin-x64/ffmpeg"
fi

cat > "$PKG_SCRIPTS/postinstall" <<'EOF'
#!/bin/bash
EXT_ID="com.alpha.mp4exporter"
SYS_EXT="/Library/Application Support/Adobe/CEP/extensions/$EXT_ID"

# Ensure executable permissions & clear macOS quarantine on bundled ffmpeg binaries
if [ -d "$SYS_EXT/bin" ]; then
  find "$SYS_EXT/bin" -type f -name "ffmpeg" -exec chmod +x {} \; 2>/dev/null || true
  xattr -dr com.apple.quarantine "$SYS_EXT/bin" 2>/dev/null || true
fi

# Enable CEP PlayerDebugMode for the active console user
CONSOLE_USER="$(stat -f '%Su' /dev/console 2>/dev/null || true)"
if [ -n "$CONSOLE_USER" ] && [ "$CONSOLE_USER" != "root" ] && [ "$CONSOLE_USER" != "loginwindow" ]; then
  for ver in 9 10 11 12 13; do
    sudo -u "$CONSOLE_USER" defaults write "com.adobe.CSXS.${ver}" PlayerDebugMode 1 2>/dev/null || true
  done
  # Remove any older duplicate user-level install so AE always loads the newly installed version
  USER_HOME="$(dscl . -read "/Users/$CONSOLE_USER" NFSHomeDirectory 2>/dev/null | awk '{print $2}')"
  if [ -n "$USER_HOME" ] && [ -e "$USER_HOME/Library/Application Support/Adobe/CEP/extensions/$EXT_ID" ]; then
    rm -rf "$USER_HOME/Library/Application Support/Adobe/CEP/extensions/$EXT_ID" 2>/dev/null || true
  fi
fi

exit 0
EOF
chmod +x "$PKG_SCRIPTS/postinstall"

echo "==> 正在构建 macOS 一体化原生安装包 (含 Apple Silicon & Intel FFmpeg): $PKG_OUT"
pkgbuild \
  --root "$PKG_ROOT" \
  --scripts "$PKG_SCRIPTS" \
  --identifier "$EXT_ID" \
  --version "$VERSION" \
  --install-location "/" \
  "$PKG_OUT"

# ---------------------------------------------------------
# 2. Build cross-platform (macOS + Windows) ready-to-run .zip (bundles macOS + Windows FFmpeg)
# ---------------------------------------------------------
ZIP_STAGE="$TMP_WORK/AlphaMP4Exporter-${VERSION}"
mkdir -p "$ZIP_STAGE/plugin"
cp -R "$PLUGIN_SRC/" "$ZIP_STAGE/plugin/"
rm -f "$ZIP_STAGE/plugin/.debug"
find "$ZIP_STAGE" -name ".DS_Store" -delete 2>/dev/null || true

if [[ "$BUNDLE_FFMPEG" == "true" ]]; then
  mkdir -p "$ZIP_STAGE/plugin/bin/darwin-arm64" "$ZIP_STAGE/plugin/bin/darwin-x64" "$ZIP_STAGE/plugin/bin/win32-x64"
  cp "$CACHE_DIR/darwin-arm64/ffmpeg" "$ZIP_STAGE/plugin/bin/darwin-arm64/ffmpeg"
  cp "$CACHE_DIR/darwin-x64/ffmpeg" "$ZIP_STAGE/plugin/bin/darwin-x64/ffmpeg"
  cp "$CACHE_DIR/win32-x64/ffmpeg.exe" "$ZIP_STAGE/plugin/bin/win32-x64/ffmpeg.exe"
  chmod +x "$ZIP_STAGE/plugin/bin/darwin-arm64/ffmpeg" "$ZIP_STAGE/plugin/bin/darwin-x64/ffmpeg"
fi

cat > "$ZIP_STAGE/install-macOS.command" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
BASE_DIR="$(cd "$(dirname "$0")" && pwd)"
EXT_ID="com.alpha.mp4exporter"
EXT_DIR="$HOME/Library/Application Support/Adobe/CEP/extensions"
TARGET_PATH="$EXT_DIR/$EXT_ID"

echo "==> 开启 Adobe CEP PlayerDebugMode (CSXS.9 ~ CSXS.13)..."
for ver in 9 10 11 12 13; do
  defaults write "com.adobe.CSXS.${ver}" PlayerDebugMode 1
done

mkdir -p "$EXT_DIR"
rm -rf "$TARGET_PATH"
cp -R "$BASE_DIR/plugin" "$TARGET_PATH"
if [ -d "$TARGET_PATH/bin" ]; then
  find "$TARGET_PATH/bin" -type f -name "ffmpeg" -exec chmod +x {} \; 2>/dev/null || true
  xattr -dr com.apple.quarantine "$TARGET_PATH/bin" 2>/dev/null || true
fi

echo ""
echo "✅ 安装完成（已内置 FFmpeg 依赖，无需额外安装）！"
echo "1. 请完全退出并重启 After Effects"
echo "2. 打开菜单：窗口 (Window) -> 扩展 (Extensions) -> Alpha 动效导出器 (MP4/WebP/PNG)"
echo ""
read -n 1 -s -r -p "按任意键关闭窗口..."
echo ""
EOF
chmod +x "$ZIP_STAGE/install-macOS.command"

cat > "$ZIP_STAGE/uninstall-macOS.command" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
EXT_ID="com.alpha.mp4exporter"
rm -rf "$HOME/Library/Application Support/Adobe/CEP/extensions/$EXT_ID"
echo "✅ 已卸载当前用户的 Alpha 动效导出器插件。"
echo "（若之前通过 .pkg 安装，可在终端执行：sudo rm -rf \"/Library/Application Support/Adobe/CEP/extensions/$EXT_ID\"）"
read -n 1 -s -r -p "按任意键关闭窗口..."
echo ""
EOF
chmod +x "$ZIP_STAGE/uninstall-macOS.command"

cp "$REPO_ROOT/scripts/install-win.bat" "$ZIP_STAGE/install-Windows.bat"
# Fix relative path in copied Windows bat (since bat sits alongside plugin/ instead of inside scripts/)
sed -i '' 's|for %%I in ("%SCRIPT_DIR%..") do set "REPO_ROOT=%%~fI"|set "REPO_ROOT=%SCRIPT_DIR%"|' "$ZIP_STAGE/install-Windows.bat"

cat > "$ZIP_STAGE/README.txt" <<EOF
AE Alpha 动效导出器 (MP4 / WebP / PNG) v${VERSION} 安装说明
========================================================

本安装包已内置静态 FFmpeg（支持 H.264 / H.265 / WebP / PNG 序列），免 Homebrew、免手动配环境，安装即用！

【macOS 安装】
- 方式 1（推荐）：双击 AlphaMP4Exporter-${VERSION}-macOS.pkg 按安装向导一键安装
- 方式 2（免密码）：双击本目录中的 install-macOS.command（若提示未验证开发者，右键 -> 打开即可）

【Windows 安装】
- 双击本目录中的 install-Windows.bat

【安装后使用】
1. 重启 After Effects（兼容 CC 2019 ~ 2025+）
2. 菜单栏点击：窗口 (Window) -> 扩展 (Extensions) -> Alpha 动效导出器 (MP4/WebP/PNG)
3. 确认右上角显示绿色「FFmpeg (内置)」即可直接导出！
EOF

echo "==> 正在构建跨平台一体化分发压缩包 (含 macOS & Windows FFmpeg): $ZIP_OUT"
(cd "$TMP_WORK" && zip -rq "$ZIP_OUT" "AlphaMP4Exporter-${VERSION}")

echo "==> 正在生成 SHA256 校验清单: $SUMS_OUT"
(
  cd "$DIST_DIR"
  if command -v shasum >/dev/null 2>&1; then
    shasum -a 256 "AlphaMP4Exporter-${VERSION}-macOS.pkg" "AlphaMP4Exporter-${VERSION}.zip" > "$SUMS_OUT"
  else
    sha256sum "AlphaMP4Exporter-${VERSION}-macOS.pkg" "AlphaMP4Exporter-${VERSION}.zip" > "$SUMS_OUT"
  fi
)

echo ""
echo "✅ 一体化安装包构建完成："
ls -lh "$PKG_OUT" "$ZIP_OUT" "$SUMS_OUT"
cat "$SUMS_OUT"
