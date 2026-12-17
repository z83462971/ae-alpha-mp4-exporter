# AE Alpha 动效导出器 (MP4 / WebP / PNG)

<p align="center">
  <img src="./docs/images/demo-ui-showcase.svg" alt="AE Alpha 动效导出器 UI Showcase" width="100%" />
</p>

<p align="center">
  <img src="https://img.shields.io/badge/After%20Effects-CC%202019--2025%2B-9999FF?style=flat-square" alt="After Effects" />
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Windows-3b82f6?style=flat-square" alt="Platform" />
  <img src="https://img.shields.io/badge/Formats-MP4%20(VAP)%20%7C%20WebP%20%7C%20PNG-10b981?style=flat-square" alt="Formats" />
  <img src="https://img.shields.io/badge/Version-v1.3.3-22c55e?style=flat-square" alt="Version" />
  <img src="https://img.shields.io/badge/License-MIT-f59e0b?style=flat-square" alt="License" />
</p>

一款面向 **Adobe After Effects (CC 2019–2025+)** 的开源 CEP 扩展插件。帮助动效设计师和前端 / 客户端工程师**一键将 AE 合成导出为透明通道 MP4（H5 / KRN VAP）、透明 WebP 动图、无损 PNG 序列及任意单帧透明图**，复用单次 AE 渲染并行产出多种格式，省去“先导序列帧 → 传转换网站 → 手动调参 → 肉眼验黑边”的繁琐流程。

---

## 核心特性

- **多格式并行导出 & 复用单次渲染**
  - **H5 MP4**：默认 H.264 (`libx264`, `yuv420p`, `main` profile, `+faststart`) + 左 RGB 右 Alpha + 2px 对齐 + 默认静音（满足浏览器自动播放策略）。
  - **KRN MP4**：默认左 RGB 右 Alpha + 16px 硬解对齐 + 标准 **VAP `vapc` MP4 Box 元数据注入**，支持切换 **H.264 / H.265 (`libx265` + `hvc1` tag)** 与 **Alpha 1/2 缩放**。
  - **WebP 透明动图**：独立帧率与最大总帧数限制、独立缩放倍数（`1x/0.75x/0.5x/0.25x`/自定义倍数/宽高）、质量滑块与无损模式、循环次数，以及**两阶段智能体积上限控制**（质量二分搜索 + 可选先降缩放后降帧率兜底）；自动兼容 FFmpeg `libwebp_anim` 与本机 `img2webp` 双引擎。
  - **PNG 序列 & 导出当前帧**：无损 32-bit Straight-Alpha RGBA PNG 序列自动输出至 `{前缀}_png/{前缀}_00000.png` 独立子目录；「导出当前帧」作为零配置多选目标融入目标栏，支持单选秒出（不经渲染队列、不依赖 FFmpeg）或与动效同批导出 1x 全分辨率透明 PNG 封面图。
  - **多选同批复用渲染 & 全局统一命名**：任意多选 `H5 / KRN / WebP / PNG 序列`，仅需 AE 渲染一次透明母版即连续产出全部格式，支持全局自定义输出文件名前缀。
- **Straight Alpha 零黑边管线**
  - 自动匹配 AE 内置带 Alpha 模板（如 `高质量（带 Alpha）` / `High Quality with Alpha` / `无损（带 Alpha）`）直出无损 ProRes 4444 `.mov` 母版，兼容中英文 AE 且支持回退 PNG/TIFF 序列帧；
  - 导出过程自动保护并还原用户原有渲染队列，转码完成后自动清理临时文件。
- **灵活的编码与通道控制**
  - 帧率（跟随合成 / 15 / 24 / 25 / 30 / 60 / 自定义）、压缩率（高画质 / 均衡推荐 / 高压缩 + CRF 滑块 / 目标码率 Kbps）、分辨率缩放（100% / 75% / 50% / 自定义宽高）、工作区 / 全合成范围切换；
  - 支持 **4 种 Alpha 拼接方向**（左RGB右Alpha / 左Alpha右RGB / 上RGB下Alpha / 上Alpha下RGB）。
- **单合成一键导出 & 多合成批量队列**
  - 默认导出当前激活合成；在 AE 项目面板中多选合成时自动切换批量模式。
- **内置 WebGL 透明预览弹窗**
  - 导出完成立刻在 AE 面板内通过 WebGL Shader 实时分离 RGB 与 Alpha，支持 **棋盘格 / 纯黑 / 纯白 / 洋红质检** 背景切换检查羽化边缘；H.265 支持一键调用系统播放器查看。
- **零构建配置化架构**
  - 所有场景默认值抽离在 [`plugin/client/presets/scenes.json`](./plugin/client/presets/scenes.json)，业务团队可按自家播放器协议直接改 JSON 对齐，无需编译打包。
- **一键环境体检与免配置安装依赖**
  - 点击右上角状态胶囊即可一键体检 FFmpeg、H.264 (`libx264`) / H.265 (`libx265`) 编码器、AE 带 Alpha 输出模板与目录写入权限；
  - 缺少 FFmpeg 时顶部自动出现引导条，支持**免 Homebrew / 免管理员密码一键下载安装静态 FFmpeg**到用户数据目录（支持国内镜像加速前缀，插件升级不丢失），下载源抽离在 [`plugin/client/presets/dependencies.json`](./plugin/client/presets/dependencies.json)。
- **内置自动更新（智能混合 + 安全校验）**
  - 启动面板每 24 小时后台静默检查 GitHub Releases（离线静默跳过不打扰），支持查看更新日志、跳过版本与手动检查；
  - 用户目录安装（macOS 用户目录 / Windows）支持后台下载 `.zip` + `SHA256SUMS.txt` 校验 + 备份回滚 + 原地热替换（自动保留 `bin/` 内置 FFmpeg）；macOS 系统目录 `.pkg` 安装自动下载新版 `.pkg` 并唤起原生安装向导；支持自定义国内下载镜像加速前缀。

---

## 原理与通道拼接架构

<p align="center">
  <img src="./docs/images/alpha-pipeline.svg" alt="Alpha MP4 Pipeline Architecture" width="100%" />
</p>

### H5 与 KRN 默认预设对比

| 参数项 | H5 默认预设 | KRN 默认预设 | 可在高级设置自由调整 |
| :--- | :--- | :--- | :---: |
| **默认编码** | H.264 (`libx264`, `main`) | H.264 / 可切 H.265 (`libx265`, `hvc1`) | ✅ |
| **Alpha 拼接布局** | 左 RGB / 右 Alpha (1:1) | 左 RGB / 右 Alpha (可选 1/2 Alpha 缩放) | ✅（4 种方向） |
| **VAP `vapc` Box** | 关闭（纯 MP4） | 开启（自动写入标准 `vapc` JSON Box） | ✅ |
| **像素对齐** | 2px（偶数对齐） | 16px（端上硬解推荐） | ✅（2/4/16px） |
| **音频轨** | 默认静音关闭 | 默认静音关闭 | ✅ |
| **色彩与流式优化** | `yuv420p` + `bt709` + `+faststart` | `yuv420p` + `bt709` + `+faststart` | 内置最佳实践 |

---

## 快速安装

> **依赖说明（安装包已直接内置 FFmpeg，开箱即用！）**：
> - **零配置推荐**：下载 Release 中的 `.pkg` 或 `.zip` 一体化安装包即可一键安装插件与全功能静态 FFmpeg（内置 `libx264`、`libx265`、`libwebp`、`libwebp_anim`，免 Homebrew、免管理员手动配环境、离线可用）。
> - **在线更新与镜像自动回退**：面板内在线检查更新与重装 FFmpeg 均内置默认国内镜像自动回退（GitHub 直连超时自动切换），无需手动填代理前缀。
> - **源码开发者**：通过 `./scripts/install-mac.sh` 软链开发时，插件会自动复用本机 FFmpeg 或通过面板顶部「一键安装」获取静态版。

### 方式一：下载安装包（推荐设计师使用）

前往本仓库 **[Releases 页面](../../releases)** 下载最新版安装包：

- **macOS（一体化 `.pkg`，内置 Apple Silicon + Intel FFmpeg）**：下载 `AlphaMP4Exporter-1.3.3-macOS.pkg`，双击按向导一键安装（若系统提示未验证开发者，右键该文件选择「打开」即可）。安装过程会自动开启 Adobe CEP `PlayerDebugMode` 并自动清理内置 FFmpeg 隔离属性。
- **Windows / macOS 免密码安装（一体化 `.zip`，内置 macOS + Windows FFmpeg）**：下载 `AlphaMP4Exporter-1.3.3.zip` 并解压：
  - macOS 双击 `install-macOS.command`
  - Windows 双击 `install-Windows.bat`

### 方式二：源码一键安装（适合开发者调试）

```bash
git clone https://github.com/z83462971/ae-alpha-mp4-exporter.git
cd ae-alpha-mp4-exporter

# macOS 开发软链模式（修改代码或预设后右键面板 Reload 即刻生效）
chmod +x scripts/*.sh
./scripts/install-mac.sh

# 若需直接拷贝安装
./scripts/install-mac.sh --copy
```

Windows 直接双击运行 `scripts\install-win.bat`。

---

## 使用方法

1. **打开插件面板**：重启 After Effects，在顶部菜单栏点击：
   **窗口 (Window) → 扩展 (Extensions) → Alpha MP4 导出器 (H5/KRN)**
2. **确认状态与合成**：
   - 确认右上角显示绿色 `FFmpeg (本机)` 或 `FFmpeg (内置)`；
   - 打开任意合成（或在项目面板按住 `Cmd/Ctrl` 多选多个合成进行批量导出），点击右上角 `↻` 可刷新合成信息。
3. **选择场景与参数**：
   - 顶部切换 `H5 场景` / `KRN 场景` / `H5 + KRN 双端`（实时预览最终拼接后的视频尺寸）；
   - 按需调整帧率、编码类型、压缩率档位 / CRF 滑块、分辨率缩放、工作区 / 整个合成；
   - 如需调整 Alpha 拼接方向、Alpha 1/2 缩放、`vapc` 开关、目标码率或 16px 对齐，展开「高级设置」。
4. **一键导出与透明验收**：
   - 点击底部 **「一键导出透明 MP4」**，等待 AE 渲染与 FFmpeg 转码进度条完成；
   - 导出成功后点击结果卡片上的 **「透明预览」** 即可在棋盘格 / 黑 / 白 / 洋红背景下实时检查半透明边缘，点击 **「定位文件」** 直接打开文件所在位置。

---

## 发布前：验证全新安装可以导出

- 在不同 AE 版本和语言的干净用户配置中安装最终 PKG/ZIP，不沿用开发机的自定义模板。macOS 优先覆盖 Apple Silicon 和 Intel；发布 Windows 安装包时也单独验证 Windows。
- 打开包含透明、半透明和完全不透明区域的短合成。先点右上角状态胶囊做环境体检，再实际导出 H5 MP4，并在黑白背景上检查边缘；同时验证支持的其他导出目标及有、无音频场景。
- 至少覆盖中文的「具有 Alpha 的高品质」「使用 Alpha 无损」及英文自带模板；确认首选不可用时能尝试其余候选，不会使用「仅 Alpha」。如果整套模板不可用，体检应明确提示用 AE 的「编辑 → 模板 → 输出模块」加载或创建 RGB + Alpha 模板。FFmpeg 显示正常不代表 AE 模板正常。

## 自定义业务预设 & 二次打包

- **微调 H5 / KRN 默认规范**：直接编辑 [`plugin/client/presets/scenes.json`](./plugin/client/presets/scenes.json) 中的 `scenes.h5.defaults` 或 `scenes.krn.defaults`。
- **远程调试面板**：开发软链安装后，在 Chrome 访问 `http://localhost:8099` 即可使用 DevTools 调试 CEP 面板。
- **构建安装包与一键发版**：
  ```bash
  # 构建 macOS .pkg、跨平台 .zip 与 SHA256SUMS.txt 到 dist/
  ./scripts/build-installer.sh

  # 一键发版：同步版本号 -> 跑全量测试 -> 构建安装包与 SHA256 -> 推送并创建 GitHub Release
  ./scripts/release.sh 1.2.0

  # 构建 ZXP（需本机配置 Adobe ZXPSignCmd）
  ZXPSIGNCMD=/path/to/ZXPSignCmd ./scripts/package-zxp.sh
  ```
- **运行自动化测试**（含真实 FFmpeg 端到端转码、像素级 Straight RGB/Alpha 校验、`vapc` Box 解析及热更新模拟测试）：
  ```bash
  node tests/test-ffmpeg-builder.js
  node tests/test-vapc-injector.js
  node tests/test-updater.js
  node tests/test-e2e-ffmpeg.js
  ```

---

## 目录结构

```text
├── docs/images/                    # README 演示图与管线架构图
├── plugin/                         # CEP 扩展本体
│   ├── CSXS/manifest.xml           # CEP 清单（AE CC 2019–2025+）
│   ├── bin/                        # 可选：内置各平台 ffmpeg 二进制
│   ├── jsx/host.jsx                # AE ExtendScript 宿主脚本
│   └── client/
│       ├── index.html              # 面板主界面与 WebGL 预览弹窗
│       ├── styles/main.css         # AE 暗黑风格样式
│       ├── presets/scenes.json     # H5 / KRN 独立场景预设配置
│       ├── lib/CSInterface.js      # CEP 桥接库
│       └── js/                     # 配置、FFmpeg 探测与构造、vapc 注入、导出编排、WebGL 预览
├── scripts/                        # macOS / Windows 安装、安装包构建与 ZXP 打包脚本
├── tests/                          # 单元测试与端到端 FFmpeg 集成测试
├── CHANGELOG.md                    # 完整版本迭代记录
└── LICENSE                         # MIT License
```

---

## 版本迭代记录

完整变更日志请查看 [CHANGELOG.md](./CHANGELOG.md)。

| 版本 | 日期 | 主要更新 |
| :--- | :--- | :--- |
| **v1.3.3** | 2026-12-16 | 安装包升级为一体化免配置分发（`.pkg` 内置 macOS 双架构、`.zip` 内置 macOS + Windows 静态 FFmpeg，完整支持 H.264/H.265/WebP/PNG 开箱即用）；同时为在线更新与依赖下载内置默认国内镜像自动回退。 |
| **v1.3.2** | 2026-12-15 | 修复面板无法滚动导致「高级设置」被截断的布局 Bug（展开时自动平滑滚动到可视区）；将「目标合成」弱化合并为「导出目标」卡片顶部单行信息条。 |
| **v1.3.1** | 2026-12-15 | 精简「导出当前帧」为零配置多选目标并改为 5 按钮紧凑单排排布；升级本地 JSON 文件持久化配置（跨 AE 版本与缓存清理不丢设置，重开面板自动清空临时文件名前缀）。 |
| **v1.3.0** | 2026-12-15 | 新增 WebP 透明动图导出（独立帧率/最大帧数/缩放倍数/质量与无损/循环/两阶段智能体积控制/`libwebp` + `img2webp` 双引擎）、无损 32-bit RGBA PNG 序列导出（独立子目录）、常驻快捷导出单帧（全分辨率 `saveFrameToPng`）、多格式并行复用渲染、全局输出文件名前缀与统一透明预览弹窗。 |
| **v1.2.0** | 2026-12-10 | 新增「一键环境体检与依赖安装」弹窗（检测 FFmpeg / libx264 & libx265 / AE 带 Alpha 输出模板 / 目录权限）、免 Homebrew / 免密码一键下载安装静态 FFmpeg（自动清 macOS 隔离属性并复用国内镜像前缀）以及缺失 FFmpeg 自动引导横幅。 |
| **v1.1.0** | 2026-12-10 | 新增插件自动更新功能（24h 静默检查、智能混合原地热更新 / `.pkg` 安装向导唤起、SHA256 完整性校验、备份回滚、`bin/` 保留、开发软链防误覆盖、可选国内镜像加速前缀）与 `scripts/release.sh` 一键发版脚本。 |
| **v1.0.1** | 2026-12-10 | 适配中文及新版 AE 内置带 Alpha 模板直出 ProRes 4444 无损母版（大幅提速，自动回退序列帧）；修复 FFmpeg `scale` 自动协商丢弃 Alpha 通道问题并通过像素级测试验证零黑边；修复面板按钮折行；新增 macOS `.pkg` 与跨平台 `.zip` 一键安装包。 |
| **v1.0.0** | 2026-12-10 | 首个正式版本发布：支持 H5 / KRN / 双端复用导出、4 种 Alpha 拼接布局、1/2 Alpha 缩放、VAP `vapc` Box 注入、H.264/H.265、多合成批量导出、内置 WebGL 透明预览、FFmpeg 三层自动探测。 |

---

## License

本项目基于 [MIT License](./LICENSE) 开源，欢迎提 Issue 和 Pull Request。
