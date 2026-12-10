内置 FFmpeg 二进制放置说明
============================

插件会按以下优先级自动探测 FFmpeg：
1. 插件内置 bin/ 目录（推荐打包分发给设计师时使用）：
   - macOS (Apple Silicon / arm64):  bin/darwin-arm64/ffmpeg
   - macOS (Intel / x64):            bin/darwin-x64/ffmpeg
   - macOS (通用 / Universal):       bin/darwin/ffmpeg
   - Windows (x64):                  bin/win32-x64/ffmpeg.exe
   - Windows (通用):                 bin/win32/ffmpeg.exe
2. 系统 PATH 与常见安装路径（例如 macOS 的 /opt/homebrew/bin/ffmpeg、/usr/local/bin/ffmpeg，Windows 的 PATH / C:\ffmpeg\bin\ffmpeg.exe）。
3. 面板「高级设置 -> FFmpeg 路径」中用户手动指定的路径。

注意：
- macOS 放入内置二进制后，请确保具备可执行权限：chmod +x bin/darwin-*/ffmpeg
- 若从外部下载二进制遇到 macOS Gatekeeper 拦截，可执行：xattr -dr com.apple.quarantine bin/
