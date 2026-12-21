#!/usr/bin/env bash
set -euo pipefail

# One-click release script:
#   ./scripts/release.sh 1.2.0            # Sync version, test, build installers + SHA256SUMS, commit, push, publish GitHub Release
#   ./scripts/release.sh 1.2.0 --dry-run  # Sync version, test, and build installers locally without pushing

if [[ $# -lt 1 ]]; then
  echo "用法: $0 <版本号，如 1.2.0> [--dry-run]"
  exit 1
fi

VERSION="${1#v}"
DRY_RUN="false"
if [[ "${2:-}" == "--dry-run" ]]; then
  DRY_RUN="true"
fi

if ! [[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "❌ 版本号格式不合法（请使用 SemVer，如 1.2.0）: $VERSION"
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
NODE_BIN="${NODE_BIN:-$(command -v node || echo /opt/homebrew/bin/node)}"
GH_BIN="${GH_BIN:-$(command -v gh || echo /opt/homebrew/bin/gh)}"

cd "$REPO_ROOT"

echo "==> [1/5] 同步版本号至 v${VERSION}..."
sed -i '' -E "s/ExtensionBundleVersion=\"[0-9]+\.[0-9]+\.[0-9]+\"/ExtensionBundleVersion=\"${VERSION}\"/g" plugin/CSXS/manifest.xml
sed -i '' -E "s/(<Extension Id=\"com\.alpha\.mp4exporter\.panel\" Version=\")[0-9]+\.[0-9]+\.[0-9]+(\")/\1${VERSION}\2/g" plugin/CSXS/manifest.xml
sed -i '' -E "s/^VERSION=\"[0-9]+\.[0-9]+\.[0-9]+\"/VERSION=\"${VERSION}\"/" scripts/build-installer.sh
sed -i '' -E "s/AlphaMP4Exporter-[0-9]+\.[0-9]+\.[0-9]+\.zxp/AlphaMP4Exporter-${VERSION}.zxp/g" scripts/package-zxp.sh

echo "==> [2/5] 运行全部自动化测试..."
"$NODE_BIN" tests/test-ffmpeg-builder.js
"$NODE_BIN" tests/test-vapc-injector.js
"$NODE_BIN" tests/test-updater.js
"$NODE_BIN" tests/test-dependency-manager.js
"$NODE_BIN" tests/test-e2e-ffmpeg.js
"$NODE_BIN" tests/test-webp-png-frame.js
"$NODE_BIN" tests/test-host-and-png-compress.js

echo "==> [3/5] 构建 macOS .pkg、跨平台 .zip 与 SHA256SUMS.txt..."
"$SCRIPT_DIR/build-installer.sh"

PKG_FILE="$REPO_ROOT/dist/AlphaMP4Exporter-${VERSION}-macOS.pkg"
ZIP_FILE="$REPO_ROOT/dist/AlphaMP4Exporter-${VERSION}.zip"
SUMS_FILE="$REPO_ROOT/dist/SHA256SUMS.txt"

if [[ "$DRY_RUN" == "true" ]]; then
  echo ""
  echo "✅ [DRY RUN] 版本 v${VERSION} 本地测试与构建全部通过（未提交和推送）。"
  exit 0
fi

echo "==> [4/5] 提交版本变更并推送至 origin/main..."
git add -A
if ! git diff --cached --quiet; then
  git commit -m "release: v${VERSION}"
fi
git push origin main

echo "==> [5/5] 发布 GitHub Release v${VERSION}..."
NOTES_TMP="$(mktemp)"
trap 'rm -f "$NOTES_TMP"' EXIT
cat > "$NOTES_TMP" <<EOF
## AE Alpha MP4 Exporter v${VERSION}

### 下载与安装
- **已安装旧版用户（v1.1.0+）**：在 AE 插件面板内点击顶部更新提示或「高级设置 -> 检查更新」即可一键自动更新。
- **macOS 首次安装**：下载 \`AlphaMP4Exporter-${VERSION}-macOS.pkg\` 双击安装。
- **Windows / macOS 免密码安装**：下载 \`AlphaMP4Exporter-${VERSION}.zip\` 解压后运行对应安装脚本。

完整变更日志请查看 [CHANGELOG.md](https://github.com/z83462971/ae-alpha-mp4-exporter/blob/main/CHANGELOG.md)。
EOF

"$GH_BIN" release create "v${VERSION}" \
  "$PKG_FILE" \
  "$ZIP_FILE" \
  "$SUMS_FILE" \
  --title "v${VERSION} - Alpha 动效导出器 (MP4 / WebP / PNG)" \
  --notes-file "$NOTES_TMP"

echo ""
echo "🎉 Release v${VERSION} 已成功发布！"
