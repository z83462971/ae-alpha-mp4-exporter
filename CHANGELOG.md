# Changelog

所有重要版本变更都将记录在本文件中。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与语义化版本规范。

## [1.3.4] - 2026-12-21

### Fixed
- **修复中文版 AE 2023–2025+ 导出报错「无法配置带 Alpha 通道的输出模块」**（`plugin/jsx/host.jsx`）：
  - 模板匹配 Priority 1 新增「高品质」规则，优先命中新版中文 AE 内置 ProRes 4444 模板「具有 Alpha 的高品质」；
  - 改为返回按优先级排序的完整带 Alpha 候选模板列表，依次尝试 `applyTemplate`，单个失效模板（如老旧「使用 Alpha 无损耗」）自动平滑回退到下一个可用模板（如「带有 Alpha 的 TIFF 序列」），并在全部失败时透出真实异常原因；
  - 补充中文 AE 帧率与通道/色深键名兼容，增强 `exporter.js` 对 `.tif` / `.tiff` 序列扩展名的双向兼容。
- **修复 WebGL 透明预览在合成名或路径含 `#` / `%` / `?` 时黑屏的问题**（`plugin/client/js/webgl-preview.js`）：改用逐段 `encodeURIComponent` 构造本地 `file://` URL。
- **加固单帧抓取与环境体检稳定性**：`captureSingleFrame` 轮询每次重建 `File` 对象避免 `.length` 缓存竞态；`checkEnvironment` 优先读取 `QUEUED` 队列项；`.error-banner` 增加最大高度滚动防止撑挤布局。

### Added
- **PNG 单帧「TinyPNG 智能压缩」**（`plugin/client/js/png-compressor.js`）：
  - 选中「导出当前帧」支持开关（默认开启）、3 档压缩强度（高画质 / 均衡推荐 / 极限压缩）与可选目标体积上限（50/100/200/500 KB 或自定义 KB），结果卡片展示压缩前后体积与节省比例；
  - **双引擎离线零依赖**：优先调用 `pngquant`（TinyPNG 同源 `libimagequant`），缺失时自动无缝启用内置纯 JS 4D RGBA 加权中位切分 + Floyd-Steinberg 抖动 PNG-8 (`PLTE` + 完整 8-bit `tRNS`) 压缩器，压缩率 ~60%–80%，完美保留半透明羽化边缘且绝不越压越大。
- 新增 `tests/test-host-and-png-compress.js`，覆盖 `host.jsx` 中英文模板匹配与多候选回退、DOM ID 一致性、WebGL 特殊路径编码及双引擎 TinyPNG 压缩验证。

## [1.3.3] - 2026-12-16

### Added
- **一体化免配置安装包（内置静态 FFmpeg 依赖）**：
  - 新增 `scripts/fetch-bundled-ffmpeg.js` 自动拉取并校验多平台静态 FFmpeg（`darwin-arm64` / `darwin-x64` / `win32-x64`，完整内置 `libx264`、`libx265`、`libwebp`、`libwebp_anim`）；
  - `scripts/build-installer.sh` 默认将静态 FFmpeg 一并打入安装包：`AlphaMP4Exporter-1.3.3-macOS.pkg` 内置 Apple Silicon + Intel 双架构 FFmpeg（`postinstall` 自动赋权并清除 Gatekeeper 隔离属性）；跨平台 `AlphaMP4Exporter-1.3.3.zip` 同时内置 macOS 与 Windows FFmpeg，实现真正的一键安装、开箱即用；
  - 保留 `--no-bundle-ffmpeg` 参数以供开发者按需构建轻量包。
- **下载源内置默认国内镜像自动回退**：
  - `dependencies.json` 与 `updater.js` / `dependency-manager.js` 内置默认国内 GitHub 镜像链（`ghfast.top` → `gh-proxy.com` → `mirror.ghproxy.com`）；
  - 无论是在线热更新还是重装静态 FFmpeg，直连 GitHub 失败或超时（10s）后自动顺次切换国内镜像，无需用户手动配置代理前缀（同时支持自定义镜像优先）。

### Changed
- 优化 `updater.js` 热更新时对 `bin/` 目录的保留策略：保留用户自定义二进制的同时不再覆盖新版安装包内置的 FFmpeg。
- 更新 `scripts/install-win.bat` 与跨平台安装脚本说明文案。

## [1.3.2] - 2026-12-15

### Fixed
- **修复面板无法纵向滚动导致「高级设置」及结果列表被截断的问题**：为 `.app-body` 补充 `min-height: 0` 并为所有 `.card` 设置 `flex-shrink: 0`，彻底解决 Flexbox 压缩折叠面板并被 `overflow: hidden` 裁切的问题；展开「高级设置」时自动平滑滚动到可视区域。

### Changed
- **弱化并合并「目标合成」信息条**：移除独立「目标合成」卡片，将其精简为单行弱化信息条合并到「导出目标」卡片顶部，节省纵向空间并让视觉重心聚焦于导出格式与参数配置。

## [1.3.1] - 2026-12-15

### Changed
- **精简「导出当前帧」交互与目标栏布局**：
  - 移除「目标合成」卡片内的快捷截帧条与折叠选项抽屉，将「导出当前帧」精简为第 5 个零配置多选目标融入「导出目标」模块（固定全分辨率抓取当前时间指针帧 1x 透明 PNG）；
  - 全部 5 个导出目标按钮（`H5 MP4` / `KRN MP4` / `WebP 动图` / `PNG 序列` / `导出当前帧`）改为紧凑自适应宽度单排排布（窄面板下自动换行），大幅节省面板纵向空间；
  - 单选「导出当前帧」时隐藏全部动效参数且不触发完整渲染队列、不依赖 FFmpeg；与其他格式组合勾选时自动隐藏无配置的空编辑 Tab，一次点击同时产出动效与封面静图。
- **加固用户配置持久化（本地 JSON 文件存储）**：
  - `config.js` 升级为优先读写用户数据目录本地文件（macOS `~/Library/Application Support/AlphaMP4Exporter/settings.json` / Windows `%APPDATA%\AlphaMP4Exporter\settings.json`）并自动从旧版 `localStorage` 无缝迁移，跨 AE 大版本升级或 CEF 缓存清理也不再丢失设置；
  - 临时性的「输出文件名前缀」不再跨会话持久化（重开插件默认留空，防止误用上一个合成的文件名前缀），其余所有格式选择、参数和输出目录照常记忆。

## [1.3.0] - 2026-12-15

### Added
- **新增 WebP 透明动图导出（独立参数 + 智能体积控制）**：
  - 独立帧率控制（跟随合成 / 8 / 10 / 12 / 15 / 20 / 24 / 30 / 自定义 FPS）及可选「最大总帧数限制」（超限时按等间隔抽帧，保持动效总时长不变）；
  - 独立缩放倍数调节（`1x` / `0.75x` / `0.5x` / `0.25x`、自定义 `0.1x–2.0x` 倍数与自定义宽高）；
  - 质量档位（高画质 90 / 均衡 75 / 高压缩 55）+ `0–100` 质量滑块 + 无损 WebP 开关 + 循环次数（无限 / 1 次 / 自定义），高级设置支持压缩算法等级（`0–6`）与内容编码预设；
  - **两阶段智能体积上限控制**：支持快捷目标（`200KB / 500KB / 1MB / 2MB`）与自定义 KB，第一阶段在安全质量区间内二分搜索最优画质（保尺寸保帧率），第二阶段可勾选自动兜底（优先温和降缩放 `85%→75%→60%→50%` 保流畅度，仍超标再适度降帧率至最低 `8fps`），结果卡片清晰标注达标状态与最终生效参数；
  - **双引擎自动兼容**：优先 FFmpeg `libwebp_anim` 直出；当本机 FFmpeg 缺少 `libwebp`（如新版 Homebrew 默认精简版）时，自动降级为「FFmpeg 抽帧 + 本机 `img2webp`」，并在环境体检中新增 WebP 编码器检测。
- **新增 PNG 序列导出**：加入顶部多选目标，支持独立帧率与缩放倍数，输出标准无损 32-bit Straight-Alpha RGBA PNG 序列，自动存放于 `{前缀}_png/{前缀}_00000.png` 独立子目录避免文件散落。
- **新增常驻「快捷导出某一帧」**：集成在合成卡片内一键秒出，默认抓取当前时间指针帧 (CTI)，展开支持选择首帧 / 尾帧 / 指定帧号、透明 PNG / 静态 WebP 以及 `1x / 0.75x / 0.5x` 缩放；`host.jsx` 抓取前自动临时切换全分辨率 `[1, 1]` 并还原，优先走 AE 原生 `comp.saveFrameToPng` 并内置 1 帧渲染队列安全兜底。
- **多格式并行复用与全局文件名前缀**：顶部升级为 `H5 MP4 / KRN MP4 / WebP 动图 / PNG 序列` 多选并行，按最高所需帧率仅渲染一次 AE 母版连续产出全部格式；新增全局「输出文件名前缀」输入框统一控制所有格式命名。
- **统一透明预览弹窗**：扩展内置透明预览，在 棋盘格 / 纯黑 / 纯白 / 洋红质检 背景下统一支持 MP4（WebGL 解包）、WebP（原生透明播放 + 重播）、单帧图片与 PNG 序列（逐帧循环播放与帧计数器）。
- 新增 WebP / PNG 序列 / 单帧单元与端到端实测套件 `tests/test-webp-png-frame.js`。

### Changed
- 插件扩展菜单显示名称升级为 `Alpha 动效导出器 (MP4/WebP/PNG)`（保持 CEP 扩展 ID 与旧版用户配置完全兼容）。
- 增强 `dependency-manager.js` 中 macOS `xattr` 隔离属性清理的容错保护。

## [1.2.0] - 2026-12-10

### Added
- **新增「一键环境体检与依赖安装」功能**（`plugin/client/js/dependency-manager.js`、`plugin/client/presets/dependencies.json`）：
  - **全项环境体检弹窗**：点击右上角 FFmpeg 状态胶囊即可打开，分项检测 ① FFmpeg 可执行文件与版本 ② H.264 (`libx264`) / H.265 (`libx265`) 编码器支持 ③ AE 内置带 Alpha 输出模块模板（通过 `host.jsx` 实时无损探测）④ 临时缓存目录与依赖目录写入权限。
  - **免 Homebrew / 免管理员密码一键安装 FFmpeg**：直接流式下载对应平台架构（macOS Apple Silicon / Intel、Windows x64）的静态 FFmpeg（`eugeneware/ffmpeg-static`，内置 `libx264` 与 `libx265`），使用 Node.js 原生 `zlib` 解压、自动赋权并清除 macOS Gatekeeper 隔离属性，安装到用户应用数据目录（`~/Library/Application Support/AlphaMP4Exporter/bin/` 或 `%APPDATA%\AlphaMP4Exporter\bin\`），插件后续升级覆盖不会丢失。
  - **缺失自动引导与国内镜像复用**：当缺少 FFmpeg 或 `libx264` 时，面板顶部自动出现醒目引导条支持一键安装；下载复用「下载镜像加速前缀」，失败时提供一键复制 `brew install ffmpeg` / `winget install Gyan.FFmpeg` 兜底命令。
- 增强 `ffmpeg-locator.js`：将用户一键安装的托管目录纳入探测优先级，并在 `-version` 省略编译参数时自动调用 `-encoders` 精确校验 `libx264` / `libx265`。
- 新增依赖管理与环境体检自动化测试 `tests/test-dependency-manager.js`。

## [1.1.0] - 2026-12-10

### Added
- **新增插件自动更新功能（`plugin/client/js/updater.js`）**：
  - **24 小时静默检查**：打开面板时后台查询 GitHub Releases 最新版本（断网/超时静默跳过，绝不弹窗打扰），发现新版时在顶部展示轻量更新提示条（支持查看日志、立即更新、跳过该版本）。
  - **智能混合更新执行**：用户目录安装（macOS 用户目录 / Windows）时后台下载 `.zip` 原地热替换并支持一键重载面板（自动检测 `host.jsx` / `manifest.xml` 变更提示是否需重启 AE）；macOS 只读系统目录（`.pkg` 安装）时自动下载新版 `.pkg` 并唤起原生安装向导。
  - **安全校验与保护**：自动校验 Release 附带的 `SHA256SUMS.txt` 与解压目录完整性；原地替换前自动备份并在异常时回滚；自动保留用户手动放入 `plugin/bin/` 的 FFmpeg 二进制；识别开发软链模式避免误覆盖本地 Git 源码。
  - **网络加速与兜底**：高级设置新增当前版本展示、「手动检查更新」按钮及可选「下载镜像加速前缀」（如国内代理前缀），下载失败时可一键跳转浏览器下载。
- **新增一键发版脚本（`scripts/release.sh`）**：自动同步版本号、运行全量测试、构建 `.pkg`/`.zip`、生成 `SHA256SUMS.txt` 并发布至 GitHub Releases。
- 新增自动更新模块完整单元测试与端到端模拟 HTTP 重定向热更新测试（`tests/test-updater.js`）。

### Changed
- `scripts/build-installer.sh` 构建产物同步生成 `dist/SHA256SUMS.txt` 校验清单。

## [1.0.1] - 2026-12-10

### Added
- 新增 macOS 原生双击安装包构建脚本 `scripts/build-installer.sh`，一键产出 `AlphaMP4Exporter-1.0.1-macOS.pkg` 与跨平台 `AlphaMP4Exporter-1.0.1.zip`。
- 新增端到端 ProRes 4444 `.mov` 与像素级 Straight RGB / Alpha 通道自动化校验用例（`tests/test-e2e-ffmpeg.js`）。
- 新增开源文档、UI 演示图（`docs/images/demo-ui-showcase.svg`）与通道拼接架构图（`docs/images/alpha-pipeline.svg`）。

### Changed
- **大幅提升中文/新版 AE 兼容性与渲染速度**：`plugin/jsx/host.jsx` 改为优先自动匹配 AE 内置带 Alpha 输出模块模板（如「高质量（带 Alpha）」/ `High Quality with Alpha` /「无损（带 Alpha）」）直出无损 ProRes 4444 `.mov` 母版，大幅缩短长合成渲染耗时，并保留 PNG/TIFF 序列帧自动回退机制。
- 优化 FFmpeg 实时进度回传：精确读取最终编码帧数用于 `vapc` 元数据写入，并支持母版渲染阶段实时文件体积与平滑进度展示。

### Fixed
- **修复 FFmpeg 8.x 中 `scale` 滤镜自动协商丢弃 Alpha 通道的问题**：在 `scale` 后显式锁定 `format=rgba`，并通过 `gbrap` 平面格式提取 Alpha 后在 RGB 空间执行 `overlay`，彻底确保半透明区域直通无黑边且 Alpha 灰阶 1:1 准确还原。
- 修复中文界面下 `H.265 (HEVC)` 与 `整个合成` 分段按钮文字异常折行的问题。
- 修复 Windows 解压跨平台安装包时中文脚本文件名可能乱码的问题（统一改为 ASCII 文件名）。

## [1.0.0] - 2026-12-10

### Added
- 发布 **AE Alpha MP4 Exporter (H5 / KRN)** 首个完整 CEP 扩展版本（兼容 AE CC 2019–2025+，支持 macOS & Windows）。
- 支持 **H5**、**KRN**、**H5 + KRN 双端** 三种导出模式；双端模式复用单次 AE 渲染结果连续编码两份视频。
- 支持 **4 种 Alpha 拼接方向**（左RGB右Alpha / 左Alpha右RGB / 上RGB下Alpha / 上Alpha下RGB）、**Alpha 1/2 缩放**、**2/4/16px 像素对齐**。
- 支持 **H.264 (`libx264`)** 与 **H.265 (`libx265` + `hvc1` tag)**、帧率自由选择、CRF 档位/滑块及目标码率控制、分辨率缩放、工作区/全合成范围切换、静音默认开关。
- 内置纯 Node.js ISO BMFF **`vapc` Box 写入与校验器**（兼容标准 VAP 播放器规范）。
- 支持项目面板多选合成自动切换 **批量导出队列**，并记住上次导出参数与目录。
- 内置 **WebGL Shader 透明视频实时预览弹窗**（支持棋盘格 / 纯黑 / 纯白 / 洋红质检背景切换，H.265 支持一键调用系统播放器）。
- 支持 FFmpeg 三层自动探测（手动路径 → 内置 `bin/` → 系统 PATH 与 Homebrew 常见目录）。
- 提供 macOS / Windows 安装卸载脚本与 ZXP 签名打包脚本。
