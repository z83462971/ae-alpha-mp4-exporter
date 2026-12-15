/* global CSInterface, SystemPath, AlphaMp4WebGLPreview */
(function () {
  'use strict';

  const nodeRequire = (typeof window !== 'undefined' && window.cep_node && window.cep_node.require)
    ? window.cep_node.require
    : require;

  const fs = nodeRequire('fs');
  const os = nodeRequire('os');
  const path = nodeRequire('path');
  const { pathToFileURL } = nodeRequire('url');
  const { execFile } = nodeRequire('child_process');

  const csInterface = new CSInterface();
  const extensionRoot = csInterface.isCEP()
    ? csInterface.getSystemPath(SystemPath.EXTENSION)
    : path.resolve(__dirname, '..');
  const clientDir = path.join(extensionRoot, 'client');

  const configMod = nodeRequire(path.join(clientDir, 'js', 'config.js'));
  const ffmpegLocator = nodeRequire(path.join(clientDir, 'js', 'ffmpeg-locator.js'));
  const ffmpegBuilder = nodeRequire(path.join(clientDir, 'js', 'ffmpeg-builder.js'));
  const exporter = nodeRequire(path.join(clientDir, 'js', 'exporter.js'));
  const updater = nodeRequire(path.join(clientDir, 'js', 'updater.js'));
  const depManager = nodeRequire(path.join(clientDir, 'js', 'dependency-manager.js'));

  const presets = configMod.loadScenePresets(clientDir);
  let state = configMod.loadSavedState(presets);
  const installedVersion = updater.getInstalledVersion(extensionRoot);
  const installModeInfo = updater.detectInstallMode(extensionRoot);

  const STANDARD_MULTS = [1, 0.75, 0.5, 0.25];
  const SCENE_SHORT_LABELS = {
    h5: 'H5',
    krn: 'KRN',
    webp: 'WebP',
    pngseq: 'PNG序列'
  };

  // Runtime state
  let aeContext = {
    projectPath: '',
    activeComp: null,
    selectedComps: []
  };
  let targetMode = 'active'; // 'active' | 'selected'
  let editingScene = (state.selectedScenes && state.selectedScenes[0]) || 'h5';
  let forceCustomMultUI = { webp: false, pngseq: false };
  let ffmpegInfo = {
    found: false,
    path: '',
    version: '',
    source: '',
    hasLibx264: false,
    hasLibx265: false,
    hasLibwebp: false,
    hasImg2webp: false,
    img2webpPath: '',
    hasCwebp: false,
    cwebpPath: '',
    canExportWebp: false
  };
  let isExporting = false;
  let activeCancelToken = null;
  let exportResults = [];
  let previewInstance = null;
  let currentPreviewItem = null;
  let pngSeqTimer = null;
  let pngSeqIndex = 0;
  let pngSeqPaused = false;
  let latestUpdateInfo = null;
  let isUpdatingPlugin = false;
  let updateCancelToken = null;
  let isInstallingDep = false;
  let depCancelToken = null;

  const $ = (id) => document.getElementById(id);

  function toFileUrl(filePath) {
    try {
      return pathToFileURL(filePath).href;
    } catch (e) {
      return 'file://' + encodeURI(String(filePath || '').replace(/\\/g, '/'));
    }
  }

  function evalScriptAsync(script) {
    return new Promise((resolve, reject) => {
      if (!csInterface.isCEP()) {
        reject(new Error('当前不在 After Effects CEP 环境中'));
        return;
      }
      csInterface.evalScript(script, (res) => {
        if (res === 'EvalScript error.') {
          reject(new Error('ExtendScript 执行异常'));
          return;
        }
        try {
          resolve(JSON.parse(res));
        } catch (e) {
          resolve({ ok: false, raw: res, error: '无法解析 AE 返回结果' });
        }
      });
    });
  }

  function formatBytes(bytes) {
    if (!bytes || bytes < 1024) return `${bytes || 0} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  }

  function formatDuration(sec) {
    return `${Number(sec || 0).toFixed(2)}s`;
  }

  function formatFpsDisplay(fps) {
    const n = Number(fps || 0);
    return Number.isInteger(n) ? String(n) : n.toFixed(2).replace(/\.?0+$/, '');
  }

  function revealInFileManager(filePath) {
    if (!filePath) return;
    if (process.platform === 'darwin') {
      execFile('open', ['-R', filePath], { windowsHide: true }, () => {});
    } else if (process.platform === 'win32') {
      execFile('explorer.exe', ['/select,' + filePath], { windowsHide: true }, () => {});
    }
  }

  function openFolderInFileManager(dirPath) {
    if (!dirPath) return;
    if (process.platform === 'darwin') {
      execFile('open', [dirPath], { windowsHide: true }, () => {});
    } else if (process.platform === 'win32') {
      execFile('explorer.exe', [dirPath], { windowsHide: true }, () => {});
    }
  }

  function openInSystemPlayer(filePath) {
    if (!filePath) return;
    if (process.platform === 'darwin') {
      execFile('open', [filePath], { windowsHide: true }, () => {});
    } else if (process.platform === 'win32') {
      execFile('cmd.exe', ['/c', 'start', '', filePath], { windowsHide: true }, () => {});
    }
  }

  function copyTextToClipboard(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(() => {});
      return;
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  }

  function getSelectedScenes() {
    if (!Array.isArray(state.selectedScenes) || state.selectedScenes.length === 0) {
      state.selectedScenes = ['h5'];
    }
    return state.selectedScenes;
  }

  function getActiveEditingConfig() {
    return state.sceneConfigs[editingScene];
  }

  function getEffectiveTargetComps() {
    if (targetMode === 'selected' && aeContext.selectedComps.length > 0) {
      return aeContext.selectedComps;
    }
    if (aeContext.activeComp) {
      return [aeContext.activeComp];
    }
    if (aeContext.selectedComps.length > 0) {
      return aeContext.selectedComps;
    }
    return [];
  }

  function showError(msg) {
    const el = $('errorBanner');
    if (!msg) {
      el.classList.add('hidden');
      el.textContent = '';
      return;
    }
    el.textContent = msg;
    el.classList.remove('hidden');
  }

  // ---- UI Rendering ----

  function updateQuickFrameButton() {
    const sf = state.singleFrame;
    const comp = aeContext.activeComp || aeContext.selectedComps[0] || null;
    const fmtTag = sf.format === 'webp' ? 'WebP' : 'PNG';
    const scaleTag = Number(sf.scaleMultiplier) !== 1 ? ` ${sf.scaleMultiplier}x` : '';
    let label = '快捷导出当前帧';

    if (sf.frameMode === 'current') {
      const fNum = comp && comp.currentFrame != null ? ` f${comp.currentFrame}` : '';
      label = `导出当前帧${fNum} (${fmtTag}${scaleTag})`;
    } else if (sf.frameMode === 'first') {
      label = `导出首帧 (${fmtTag}${scaleTag})`;
    } else if (sf.frameMode === 'last') {
      label = `导出尾帧 (${fmtTag}${scaleTag})`;
    } else {
      label = `导出第 ${sf.customFrame} 帧 (${fmtTag}${scaleTag})`;
    }

    $('quickFrameBtnLabel').textContent = label;
    const needsFfmpeg = sf.format === 'webp' || Math.abs(Number(sf.scaleMultiplier) - 1) > 0.001;
    const webpBlocked = sf.format === 'webp' && !ffmpegInfo.hasLibwebp && !ffmpegInfo.hasCwebp && !ffmpegInfo.hasImg2webp;
    $('btnQuickSingleFrame').disabled = isExporting || !comp || (needsFfmpeg && !ffmpegInfo.found && sf.format === 'png') || webpBlocked;
  }

  function updateExportButtonState() {
    const comps = getEffectiveTargetComps();
    const selected = getSelectedScenes();
    const needsMp4 = selected.includes('h5') || selected.includes('krn');
    const needsWebp = selected.includes('webp');

    let ready = comps.length > 0 && ffmpegInfo.found;
    if (needsMp4 && !ffmpegInfo.hasLibx264) ready = false;
    if (needsWebp && !ffmpegInfo.canExportWebp) ready = false;

    const btn = $('btnExport');
    btn.disabled = isExporting || !ready;

    if (selected.length === 1) {
      const id = selected[0];
      if (id === 'webp') btn.textContent = '一键导出透明 WebP';
      else if (id === 'pngseq') btn.textContent = '一键导出 PNG 序列';
      else btn.textContent = `一键导出 ${presets.scenes[id].name}`;
    } else {
      const labels = selected.map((id) => SCENE_SHORT_LABELS[id] || id.toUpperCase()).join(' + ');
      btn.textContent = `一键导出已选 ${selected.length} 项（${labels}）`;
    }

    updateQuickFrameButton();
  }

  function renderCompCard() {
    const selectedCount = aeContext.selectedComps.length;
    const toggleWrap = $('batchToggleWrap');

    if (selectedCount > 1) {
      toggleWrap.classList.remove('hidden');
      $('btnTargetSelected').textContent = `批量已选 (${selectedCount})`;
      if (!aeContext.activeComp) {
        targetMode = 'selected';
      }
    } else {
      toggleWrap.classList.add('hidden');
      targetMode = 'active';
    }

    toggleWrap.querySelectorAll('.mini-seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.targetMode === targetMode);
    });

    const comps = getEffectiveTargetComps();
    if (comps.length === 0) {
      $('compNameText').textContent = '未检测到激活或选中的合成';
      $('compMetaText').textContent = '请在 AE 中打开合成或选中合成后点击右上角刷新';
      updateExportButtonState();
      updateGeometryBadge();
      updatePrefixPreviewHint();
      return;
    }

    if (comps.length === 1) {
      const c = comps[0];
      $('compNameText').textContent = c.name;
      const spanDur = state.timeSpanMode === 'workArea' ? c.workAreaDuration : c.duration;
      const curF = c.currentFrame != null ? ` · 当前 f${c.currentFrame}` : '';
      $('compMetaText').textContent =
        `${c.width}×${c.height} · ${formatFpsDisplay(c.frameRate)} fps · 时长 ${formatDuration(spanDur)}${curF}${c.hasAudio ? ' · 含音频' : ''}`;
    } else {
      $('compNameText').textContent = `批量模式：已选 ${comps.length} 个合成`;
      const names = comps.slice(0, 3).map((c) => c.name).join('、');
      $('compMetaText').textContent = comps.length > 3 ? `${names} 等 ${comps.length} 个合成` : names;
    }

    updateExportButtonState();
    updateGeometryBadge();
    updatePrefixPreviewHint();
  }

  function updateGeometryBadge() {
    const comps = getEffectiveTargetComps();
    const sample = comps[0];
    if (!sample) {
      $('geometryPreviewBadge').textContent = '--';
      return;
    }
    const cfg = getActiveEditingConfig();
    const durationSec = state.timeSpanMode === 'workArea' ? sample.workAreaDuration : sample.duration;

    if (editingScene === 'webp' || editingScene === 'pngseq') {
      const dims = ffmpegBuilder.computeScaledDimensions({
        sourceWidth: sample.width,
        sourceHeight: sample.height,
        scaleMode: cfg.scaleMode,
        scaleMultiplier: cfg.scaleMultiplier,
        customWidth: cfg.customWidth,
        customHeight: cfg.customHeight
      });
      const fpsPlan = ffmpegBuilder.computeEffectiveFps({
        compFps: sample.frameRate,
        durationSec,
        fpsMode: cfg.fpsMode,
        customFps: cfg.customFps,
        maxFramesEnabled: cfg.maxFramesEnabled,
        maxFrames: cfg.maxFrames
      });
      const sizeSuffix = editingScene === 'webp' && cfg.targetSizeEnabled ? ` · ≤${cfg.targetSizeKB}KB` : '';
      $('geometryPreviewBadge').textContent =
        `${dims.width}×${dims.height} · ${formatFpsDisplay(fpsPlan.outputFps)}fps · ~${fpsPlan.estimatedFrames}帧${sizeSuffix}`;
      return;
    }

    const geom = ffmpegBuilder.computePackingGeometry({
      sourceWidth: sample.width,
      sourceHeight: sample.height,
      scaleMode: state.scaleMode,
      scalePercent: state.scalePercent,
      customWidth: state.customWidth,
      customHeight: state.customHeight,
      layout: cfg.layout,
      alphaHalfScale: cfg.alphaHalfScale,
      pixelAlign: cfg.pixelAlign
    });
    $('geometryPreviewBadge').textContent =
      `显示 ${geom.displayW}×${geom.displayH} → 视频 ${geom.videoW}×${geom.videoH}`;
  }

  function updatePrefixPreviewHint() {
    const comps = getEffectiveTargetComps();
    const sampleName = comps[0] ? comps[0].name : 'CompName';
    const base = exporter.resolveBaseName(sampleName, state.outputPrefix, comps.length);
    const selected = getSelectedScenes();
    const examples = [];

    if (selected.includes('h5')) examples.push(`${base}_h5.mp4`);
    if (selected.includes('krn')) examples.push(`${base}_krn.mp4`);
    if (selected.includes('webp')) examples.push(`${base}.webp`);
    if (selected.includes('pngseq')) examples.push(`${base}_png/${base}_00000.png`);

    $('prefixPreviewHint').textContent = `输出示例：${examples.join('  ·  ')}`;
  }

  function renderSceneControls() {
    const selected = getSelectedScenes();
    if (!selected.includes(editingScene)) {
      editingScene = selected[0];
    }

    $('sceneModeGroup').querySelectorAll('.target-toggle').forEach((btn) => {
      btn.classList.toggle('active', selected.includes(btn.dataset.scene));
    });

    const dualTabs = $('dualEditTabs');
    const tabsContainer = $('editTabsContainer');
    if (selected.length > 1) {
      dualTabs.classList.remove('hidden');
      tabsContainer.innerHTML = '';
      selected.forEach((id) => {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `dual-tab${id === editingScene ? ' active' : ''}`;
        b.dataset.editScene = id;
        b.textContent = presets.scenes[id] ? presets.scenes[id].name : id.toUpperCase();
        tabsContainer.appendChild(b);
      });
      $('sceneDescText').textContent =
        `多格式并行模式（共 ${selected.length} 项）：复用单次 AE 渲染连续产出，点击上方标签分别微调各格式参数。`;
    } else {
      dualTabs.classList.add('hidden');
      $('sceneDescText').textContent = (presets.scenes[editingScene] && presets.scenes[editingScene].summary) || '';
    }

    syncFormFromState();
    updateExportButtonState();
    updatePrefixPreviewHint();
  }

  function syncScaleControls(prefix, cfg) {
    const isCustomWh = cfg.scaleMode === 'custom';
    const mult = Number(cfg.scaleMultiplier) || 1;
    const isStdMult = !isCustomWh && STANDARD_MULTS.includes(mult) && !forceCustomMultUI[prefix];
    const activeKey = isCustomWh ? 'custom-wh' : (isStdMult ? String(mult) : 'custom-mult');

    const groupEl = $(`${prefix === 'webp' ? 'webp' : 'png'}ScaleGroup`);
    groupEl.querySelectorAll('.seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.mult === activeKey);
    });

    const domPrefix = prefix === 'webp' ? 'webp' : 'png';
    $(`${domPrefix}CustomMultRow`).classList.toggle('hidden', activeKey !== 'custom-mult');
    $(`${domPrefix}CustomWhRow`).classList.toggle('hidden', activeKey !== 'custom-wh');
    $(`input${domPrefix === 'webp' ? 'Webp' : 'Png'}CustomMult`).value = mult;
    $(`input${domPrefix === 'webp' ? 'Webp' : 'Png'}CustomW`).value = cfg.customWidth || '';
    $(`input${domPrefix === 'webp' ? 'Webp' : 'Png'}CustomH`).value = cfg.customHeight || '';
    $(`${domPrefix}ScaleChip`).textContent = isCustomWh
      ? `${cfg.customWidth || '自动'}×${cfg.customHeight || '自动'}`
      : `${mult}x`;
  }

  function syncFormFromState() {
    const cfg = getActiveEditingConfig();
    const isMp4 = editingScene === 'h5' || editingScene === 'krn';
    const isWebp = editingScene === 'webp';
    const isPngSeq = editingScene === 'pngseq';

    // Toggle format-specific form groups & advanced sections
    $('mp4FieldsGroup').classList.toggle('hidden', !isMp4);
    $('webpFieldsGroup').classList.toggle('hidden', !isWebp);
    $('pngseqFieldsGroup').classList.toggle('hidden', !isPngSeq);

    $('mp4AdvancedFields').classList.toggle('hidden', !isMp4);
    $('webpAdvancedFields').classList.toggle('hidden', !isWebp);

    // Quick single-frame options
    const sf = state.singleFrame;
    $('selectSfMode').value = sf.frameMode;
    $('inputSfCustomFrame').value = sf.customFrame;
    $('inputSfCustomFrame').classList.toggle('hidden', sf.frameMode !== 'custom');
    $('selectSfFormat').value = sf.format;
    $('selectSfScale').value = String(sf.scaleMultiplier);
    updateQuickFrameButton();

    // Global controls
    $('timeSpanGroup').querySelectorAll('.seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.span === state.timeSpanMode);
    });
    $('inputOutputPrefix').value = state.outputPrefix || '';
    $('inputOutputDir').value = state.outputDir || '';
    $('selectConflict').value = state.conflictStrategy;
    $('inputFfmpegPath').value = state.customFfmpegPath || '';
    $('inputUpdateMirror').value = state.updateMirrorPrefix || '';
    $('inputDepMirror').value = state.updateMirrorPrefix || '';
    $('pluginVersionPill').textContent = `v${installedVersion}`;
    $('installModeHint').textContent = installModeInfo.label;

    if (isMp4) {
      $('selectFps').value = state.fpsMode;
      $('inputCustomFps').value = state.customFps;
      $('inputCustomFps').classList.toggle('hidden', state.fpsMode !== 'custom');

      $('selectScale').value = state.scaleMode === 'custom' ? 'custom' : String(state.scalePercent);
      $('customSizeRow').classList.toggle('hidden', state.scaleMode !== 'custom');
      $('inputCustomW').value = state.customWidth;
      $('inputCustomH').value = state.customHeight;
      $('chkIncludeAudio').checked = Boolean(state.includeAudio);

      $('codecGroup').querySelectorAll('.seg-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.codec === cfg.codec);
      });

      const showHevcWarn = editingScene === 'h5' && cfg.codec === 'h265';
      $('h5HevcWarning').classList.toggle('hidden', !showHevcWarn);
      $('h264ProfileRow').classList.toggle('hidden', cfg.codec === 'h265');

      $('qualityTierGroup').querySelectorAll('.seg-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.tier === cfg.qualityTier);
      });

      const isBitrate = cfg.rateControl === 'bitrate';
      $('crfSliderWrap').classList.toggle('hidden', isBitrate);
      $('bitrateQuickWrap').classList.toggle('hidden', !isBitrate);
      $('rangeCrf').value = cfg.crf;
      $('inputBitrateQuick').value = cfg.bitrateKbps;
      $('qualityValueChip').textContent = isBitrate ? `${cfg.bitrateKbps} Kbps` : `CRF ${cfg.crf}`;

      $('selectLayout').value = cfg.layout;
      $('chkAlphaHalfScale').checked = Boolean(cfg.alphaHalfScale);
      $('chkEnableVapc').checked = Boolean(cfg.enableVapc);
      $('selectRateControl').value = cfg.rateControl;
      $('selectPixelAlign').value = String(cfg.pixelAlign);
      $('selectEncodePreset').value = cfg.encodePreset;
      $('selectH264Profile').value = cfg.h264Profile;
    } else if (isWebp) {
      $('selectWebpFps').value = cfg.fpsMode || 'comp';
      $('inputWebpCustomFps').value = cfg.customFps || 15;
      $('inputWebpCustomFps').classList.toggle('hidden', cfg.fpsMode !== 'custom');

      $('chkWebpMaxFrames').checked = Boolean(cfg.maxFramesEnabled);
      $('inputWebpMaxFrames').value = cfg.maxFrames || 60;
      $('webpMaxFramesWrap').classList.toggle('hidden', !cfg.maxFramesEnabled);

      syncScaleControls('webp', cfg);

      $('webpQualityTierGroup').querySelectorAll('.seg-btn').forEach((btn) => {
        btn.classList.toggle('active', !cfg.lossless && btn.dataset.tier === cfg.qualityTier);
      });
      $('rangeWebpQuality').value = cfg.quality;
      $('chkWebpLossless').checked = Boolean(cfg.lossless);
      $('webpQualitySliderWrap').classList.toggle('hidden', Boolean(cfg.lossless) && !cfg.targetSizeEnabled);
      $('webpQualityChip').textContent = cfg.lossless && !cfg.targetSizeEnabled ? '无损' : `Q ${cfg.quality}`;

      $('webpLoopGroup').querySelectorAll('.seg-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.loop === (cfg.loopMode || 'infinite'));
      });
      $('inputWebpLoopCount').value = cfg.loopCount != null ? cfg.loopCount : 2;
      $('inputWebpLoopCount').classList.toggle('hidden', cfg.loopMode !== 'custom');

      // Target size control
      $('chkWebpTargetSize').checked = Boolean(cfg.targetSizeEnabled);
      $('webpTargetSizeBody').classList.toggle('hidden', !cfg.targetSizeEnabled);
      $('webpTargetSizeChip').classList.toggle('hidden', !cfg.targetSizeEnabled);
      $('webpTargetSizeChip').textContent = cfg.targetSizeKB >= 1024 && cfg.targetSizeKB % 1024 === 0
        ? `≤ ${cfg.targetSizeKB / 1024} MB`
        : `≤ ${cfg.targetSizeKB} KB`;
      $('inputWebpTargetKB').value = cfg.targetSizeKB || 500;
      $('inputWebpMinQ').value = cfg.minQuality || 30;
      $('chkWebpAutoDegrade').checked = cfg.autoDegradeFallback !== false;
      $('webpSizePresetGroup').querySelectorAll('.preset-chip').forEach((btn) => {
        btn.classList.toggle('active', Number(btn.dataset.kb) === Number(cfg.targetSizeKB));
      });
      $('webpLosslessSizeWarn').classList.toggle('hidden', !(cfg.targetSizeEnabled && cfg.lossless));
      $('webpNoCodecWarning').classList.toggle('hidden', !ffmpegInfo.found || ffmpegInfo.canExportWebp);

      // WebP advanced
      $('selectWebpCompression').value = String(cfg.compressionLevel != null ? cfg.compressionLevel : 4);
      $('selectWebpPreset').value = cfg.preset || 'default';
    } else if (isPngSeq) {
      $('selectPngFps').value = cfg.fpsMode || 'comp';
      $('inputPngCustomFps').value = cfg.customFps || 30;
      $('inputPngCustomFps').classList.toggle('hidden', cfg.fpsMode !== 'custom');

      $('chkPngMaxFrames').checked = Boolean(cfg.maxFramesEnabled);
      $('inputPngMaxFrames').value = cfg.maxFrames || 60;
      $('pngMaxFramesWrap').classList.toggle('hidden', !cfg.maxFramesEnabled);

      syncScaleControls('pngseq', cfg);
    }

    updateGeometryBadge();
    updatePrefixPreviewHint();
  }

  function renderFfmpegStatus() {
    const pill = $('btnFfmpegStatus');
    const txt = $('ffmpegStatusText');
    const detail = $('ffmpegDetailText');
    const depBanner = $('depMissingBanner');
    pill.classList.remove('status-loading', 'status-ok', 'status-error');

    const webpEngineInfo = ffmpegInfo.hasLibwebp
      ? 'WebP: libwebp'
      : (ffmpegInfo.hasImg2webp ? 'WebP: img2webp' : '缺 WebP');

    if (ffmpegInfo.found && ffmpegInfo.hasLibx264) {
      pill.classList.add('status-ok');
      const srcLabel = depManager.getSourceLabel(ffmpegInfo.source);
      txt.textContent = `FFmpeg (${srcLabel})`;
      detail.textContent = `已就绪 [${srcLabel}]：${ffmpegInfo.path} (v${ffmpegInfo.version} · ${webpEngineInfo})`;
      depBanner.classList.add('hidden');
    } else if (ffmpegInfo.found && !ffmpegInfo.hasLibx264) {
      pill.classList.add('status-error');
      txt.textContent = '缺少 libx264';
      detail.textContent = `当前 FFmpeg (${ffmpegInfo.path}) 缺少 libx264 编码器，建议点击「环境体检/安装」一键修复。`;
      $('depBannerText').textContent = 'FFmpeg 缺少 H.264 (libx264) 编码器';
      depBanner.classList.remove('hidden');
    } else {
      pill.classList.add('status-error');
      txt.textContent = '未找到 FFmpeg';
      detail.textContent = ffmpegInfo.error || '未检测到可用 FFmpeg';
      $('depBannerText').textContent = '未检测到可用 FFmpeg，无法导出动效';
      depBanner.classList.remove('hidden');
    }

    $('webpNoCodecWarning').classList.toggle('hidden', !ffmpegInfo.found || ffmpegInfo.canExportWebp);
    updateExportButtonState();
  }

  function renderResults() {
    const section = $('resultsSection');
    const list = $('resultsList');
    if (exportResults.length === 0) {
      section.classList.add('hidden');
      return;
    }
    section.classList.remove('hidden');
    list.innerHTML = '';

    exportResults.slice().reverse().forEach((item) => {
      const el = document.createElement('div');
      el.className = 'result-item';

      let sceneTagClass = 'tag-h5';
      let sceneLabel = item.sceneId.toUpperCase();
      let extraBadges = '';
      let metaText = '';
      let revealLabel = '定位文件';

      if (item.sceneId === 'krn') {
        sceneTagClass = 'tag-krn';
        if (item.hasVapc) extraBadges += '<span class="tag-badge tag-vapc">vapc</span>';
        metaText = `${formatBytes(item.fileSize)} · 视频 ${item.geometry.videoW}×${item.geometry.videoH} · ${item.codec.toUpperCase()} · ${formatFpsDisplay(item.fps)} fps · ${(item.elapsedMs / 1000).toFixed(1)}s`;
      } else if (item.sceneId === 'webp') {
        sceneTagClass = 'tag-webp';
        sceneLabel = 'WEBP';
        const tsc = item.targetSizeControl;
        if (tsc && tsc.enabled) {
          extraBadges += tsc.met
            ? `<span class="tag-badge tag-vapc">≤${tsc.targetKB}KB 达标</span>`
            : `<span class="tag-badge tag-warn">未达标</span>`;
        }
        const qLabel = item.lossless ? '无损' : `Q=${item.quality}`;
        const degradeNote = tsc && tsc.degraded
          ? ` · 兜底 ${Math.round(tsc.finalScaleFactor * 100)}%`
          : '';
        metaText = `${formatBytes(item.fileSize)} · ${item.geometry.displayW}×${item.geometry.displayH} · ${qLabel}${degradeNote} · ${formatFpsDisplay(item.fps)} fps · ${item.frameCount}帧 · ${(item.elapsedMs / 1000).toFixed(1)}s`;
      } else if (item.sceneId === 'pngseq') {
        sceneTagClass = 'tag-pngseq';
        sceneLabel = 'PNG序列';
        revealLabel = '打开目录';
        metaText = `共 ${item.frameCount} 帧 · 总计 ${formatBytes(item.fileSize)} · ${item.geometry.displayW}×${item.geometry.displayH} · ${formatFpsDisplay(item.fps)} fps · ${(item.elapsedMs / 1000).toFixed(1)}s`;
      } else if (item.sceneId === 'frame') {
        sceneTagClass = 'tag-frame';
        sceneLabel = `单帧 ${(item.format || 'png').toUpperCase()}`;
        metaText = `${formatBytes(item.fileSize)} · ${item.geometry.displayW}×${item.geometry.displayH} · 第 ${item.frameIndex} 帧 · ${(item.elapsedMs / 1000).toFixed(2)}s`;
      } else {
        if (item.hasVapc) extraBadges += '<span class="tag-badge tag-vapc">vapc</span>';
        metaText = `${formatBytes(item.fileSize)} · 视频 ${item.geometry.videoW}×${item.geometry.videoH} · ${item.codec.toUpperCase()} · ${formatFpsDisplay(item.fps)} fps · ${(item.elapsedMs / 1000).toFixed(1)}s`;
      }

      el.innerHTML = `
        <div class="result-top">
          <span class="result-name" title="${escapeHtml(item.outputPath)}">${escapeHtml(item.fileName)}</span>
          <div class="result-badges">
            <span class="tag-badge ${sceneTagClass}">${sceneLabel}</span>
            ${extraBadges}
          </div>
        </div>
        <div class="result-meta">${escapeHtml(metaText)}</div>
        <div class="result-actions">
          <button type="button" class="secondary-btn compact-btn btn-preview">透明预览</button>
          <button type="button" class="secondary-btn compact-btn btn-reveal">${revealLabel}</button>
          <button type="button" class="secondary-btn compact-btn btn-copy">复制路径</button>
        </div>
      `;

      el.querySelector('.btn-preview').addEventListener('click', () => openPreviewModal(item));
      el.querySelector('.btn-reveal').addEventListener('click', () => {
        if (item.sceneId === 'pngseq') openFolderInFileManager(item.outputPath);
        else revealInFileManager(item.outputPath);
      });
      el.querySelector('.btn-copy').addEventListener('click', (e) => {
        copyTextToClipboard(item.outputPath);
        e.target.textContent = '已复制';
        setTimeout(() => { e.target.textContent = '复制路径'; }, 1200);
      });

      list.appendChild(el);
    });
  }

  // ---- Unified Transparent Preview Modal ----

  function stopPngSeqPlayback() {
    if (pngSeqTimer) {
      clearInterval(pngSeqTimer);
      pngSeqTimer = null;
    }
    pngSeqPaused = false;
  }

  function startPngSeqPlayback(files, fps) {
    stopPngSeqPlayback();
    if (!files || files.length === 0) return;

    const imgEl = $('previewImage');
    const counterEl = $('previewFrameCounter');
    const intervalMs = Math.max(16, Math.round(1000 / Math.max(1, Number(fps) || 24)));

    pngSeqIndex = 0;
    const renderFrame = () => {
      const f = files[pngSeqIndex];
      imgEl.src = toFileUrl(f);
      counterEl.textContent = `${pngSeqIndex + 1} / ${files.length}`;
    };

    renderFrame();
    if (files.length > 1) {
      pngSeqTimer = setInterval(() => {
        if (pngSeqPaused) return;
        pngSeqIndex = (pngSeqIndex + 1) % files.length;
        renderFrame();
      }, intervalMs);
    }
  }

  function openPreviewModal(item) {
    stopPngSeqPlayback();
    if (previewInstance) previewInstance.stop();

    currentPreviewItem = item;
    $('previewTitle').textContent = item.fileName;
    $('previewFallback').classList.add('hidden');
    $('previewModal').classList.remove('hidden');

    const canvasEl = $('previewCanvas');
    const imgEl = $('previewImage');
    const videoEl = $('previewVideo');
    const counterEl = $('previewFrameCounter');
    const playBtn = $('btnPreviewPlayPause');
    const revealBtn = $('btnPreviewReveal');

    revealBtn.textContent = item.sceneId === 'pngseq' ? '打开目录' : '定位文件';

    if (item.sceneId === 'webp') {
      canvasEl.classList.add('hidden');
      counterEl.classList.add('hidden');
      imgEl.classList.remove('hidden');
      playBtn.classList.remove('hidden');
      playBtn.textContent = '重播';

      const qText = item.lossless ? '无损' : `Q=${item.quality}`;
      $('previewSubtitle').textContent =
        `${item.geometry.displayW}×${item.geometry.displayH} · WebP (${qText}) · ${formatFpsDisplay(item.fps)} fps · ${formatBytes(item.fileSize)}`;
      imgEl.src = `${toFileUrl(item.outputPath)}?t=${Date.now()}`;
      return;
    }

    if (item.sceneId === 'frame') {
      canvasEl.classList.add('hidden');
      counterEl.classList.add('hidden');
      imgEl.classList.remove('hidden');
      playBtn.classList.add('hidden');

      $('previewSubtitle').textContent =
        `${item.geometry.displayW}×${item.geometry.displayH} · 第 ${item.frameIndex} 帧 · ${(item.format || 'png').toUpperCase()} · ${formatBytes(item.fileSize)}`;
      imgEl.src = `${toFileUrl(item.outputPath)}?t=${Date.now()}`;
      return;
    }

    if (item.sceneId === 'pngseq') {
      canvasEl.classList.add('hidden');
      imgEl.classList.remove('hidden');
      counterEl.classList.remove('hidden');
      playBtn.classList.remove('hidden');
      playBtn.textContent = '暂停';

      $('previewSubtitle').textContent =
        `${item.geometry.displayW}×${item.geometry.displayH} · PNG 序列 (${item.frameCount}帧) · ${formatFpsDisplay(item.fps)} fps · ${formatBytes(item.fileSize)}`;

      const files = Array.isArray(item.previewFiles) ? item.previewFiles : [];
      if (files.length === 0) {
        showPreviewFallback('未找到可预览的 PNG 序列帧文件。');
      } else {
        startPngSeqPlayback(files, item.fps);
      }
      return;
    }

    // Default: MP4 WebGL Alpha Unpacking Preview
    imgEl.classList.add('hidden');
    counterEl.classList.add('hidden');
    canvasEl.classList.remove('hidden');
    playBtn.classList.remove('hidden');
    playBtn.textContent = '暂停';

    $('previewSubtitle').textContent =
      `显示 ${item.geometry.displayW}×${item.geometry.displayH} · ${item.codec.toUpperCase()} · ${formatFpsDisplay(item.fps)} fps · ${formatBytes(item.fileSize)}`;

    if (!previewInstance) {
      previewInstance = new AlphaMp4WebGLPreview(canvasEl, videoEl, (errMsg) => {
        showPreviewFallback(errMsg);
      });

      videoEl.addEventListener('error', () => {
        if (!currentPreviewItem || (currentPreviewItem.sceneId !== 'h5' && currentPreviewItem.sceneId !== 'krn')) return;
        const msg = currentPreviewItem.codec === 'h265'
          ? '当前 CEP 内置引擎不支持直接解码 H.265 (HEVC) 视频，可点击下方按钮调用系统播放器查看。'
          : '内置预览无法解码此视频文件，可点击下方按钮调用系统播放器查看。';
        showPreviewFallback(msg);
      });
    }

    previewInstance.load(item.outputPath, item.geometry);
  }

  function showPreviewFallback(text) {
    $('previewFallbackText').textContent = text;
    $('previewFallback').classList.remove('hidden');
  }

  function closePreviewModal() {
    stopPngSeqPlayback();
    if (previewInstance) {
      previewInstance.stop();
    }
    $('previewImage').src = '';
    currentPreviewItem = null;
    $('previewModal').classList.add('hidden');
  }

  // ---- Environment Diagnostics & One-Click Dependency Installer ----

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  function renderDiagnosticsChecklist(diag) {
    const list = $('depChecklist');
    list.innerHTML = '';
    $('depModalSubtitle').textContent = `运行平台：${diag.platformKey} · ${diag.readyToExport ? '环境就绪' : '存在待修复项'}`;

    diag.items.forEach((item) => {
      const el = document.createElement('div');
      el.className = `dep-item dep-status-${item.status}`;
      el.innerHTML = `
        <div class="dep-item-top">
          <div class="dep-item-title">
            <span class="dep-status-dot"></span>
            <span>${escapeHtml(item.title)}</span>
          </div>
          <span class="dep-item-badge">${escapeHtml(item.badge)}</span>
        </div>
        <div class="dep-item-detail">${escapeHtml(item.detail)}</div>
      `;
      list.appendChild(el);
    });

    const installBtn = $('btnInstallFfmpeg');
    installBtn.textContent = diag.needsFfmpegInstall ? '一键安装 FFmpeg' : '重装静态 FFmpeg';
    $('depFallbackCmd').textContent = process.platform === 'win32'
      ? 'winget install Gyan.FFmpeg'
      : 'brew install ffmpeg webp';
  }

  async function refreshDiagnostics() {
    $('btnRerunDiagnostics').disabled = true;
    $('depModalSubtitle').textContent = '正在全面检测运行环境...';
    try {
      const diag = await depManager.runFullDiagnostics({
        extensionRoot,
        clientDir,
        customFfmpegPath: state.customFfmpegPath,
        checkAEEnvironment: csInterface.isCEP()
          ? () => evalScriptAsync('AlphaMP4Host.checkEnvironment()')
          : null
      });
      ffmpegInfo = diag.ffmpegInfo;
      renderFfmpegStatus();
      renderDiagnosticsChecklist(diag);
      return diag;
    } finally {
      $('btnRerunDiagnostics').disabled = false;
    }
  }

  async function openDepModal(autoStartInstall) {
    $('depErrorBanner').classList.add('hidden');
    $('depSuccessBanner').classList.add('hidden');
    $('depProgressBox').classList.add('hidden');
    $('depFallbackHint').classList.add('hidden');
    $('inputDepMirror').value = state.updateMirrorPrefix || '';
    $('depModal').classList.remove('hidden');

    await refreshDiagnostics();
    if (autoStartInstall && !isInstallingDep) {
      startOneClickInstallFfmpeg();
    }
  }

  function closeDepModal() {
    if (isInstallingDep && depCancelToken) {
      depCancelToken.cancel();
    }
    $('depModal').classList.add('hidden');
  }

  async function startOneClickInstallFfmpeg() {
    if (isInstallingDep) return;
    isInstallingDep = true;
    depCancelToken = exporter.createCancelToken();

    $('depErrorBanner').classList.add('hidden');
    $('depSuccessBanner').classList.add('hidden');
    $('depFallbackHint').classList.add('hidden');
    $('depProgressBox').classList.remove('hidden');
    $('depProgressFill').style.width = '3%';
    $('depPctText').textContent = '3%';
    $('depStageBadge').textContent = '下载中';
    $('depDetailText').textContent = '正在准备下载静态 FFmpeg...';

    $('btnInstallFfmpeg').classList.add('hidden');
    $('btnCancelInstallFfmpeg').classList.remove('hidden');
    $('btnRerunDiagnostics').disabled = true;

    const stageLabels = {
      downloading: '下载中',
      extracting: '解压中',
      verifying: '校验中',
      done: '安装完成'
    };

    try {
      const res = await depManager.installManagedFFmpeg({
        clientDir,
        mirrorPrefix: state.updateMirrorPrefix,
        cancelToken: depCancelToken,
        onProgress: ({ stage, percent, detail }) => {
          $('depStageBadge').textContent = stageLabels[stage] || stage;
          $('depPctText').textContent = `${percent}%`;
          $('depProgressFill').style.width = `${percent}%`;
          $('depDetailText').textContent = detail || '';
        }
      });

      if (state.customFfmpegPath) {
        state.customFfmpegPath = '';
        configMod.saveState(state);
        syncFormFromState();
      }

      $('depSuccessBanner').textContent =
        `FFmpeg v${res.version} 已一键安装并激活！（H.264: ${res.hasLibx264 ? '支持' : '缺失'} · H.265: ${res.hasLibx265 ? '支持' : '缺失'} · WebP: ${res.hasLibwebp ? '支持' : '需 img2webp'}）`;
      $('depSuccessBanner').classList.remove('hidden');

      await refreshDiagnostics();
    } catch (err) {
      if (err && err.message === 'INSTALL_CANCELLED') {
        $('depProgressBox').classList.add('hidden');
      } else {
        $('depErrorBanner').textContent =
          `安装失败：${err ? err.message : '未知错误'}（可尝试填写上方镜像加速前缀重试，或使用下方终端命令手动安装）`;
        $('depErrorBanner').classList.remove('hidden');
        $('depFallbackHint').classList.remove('hidden');
      }
    } finally {
      isInstallingDep = false;
      depCancelToken = null;
      $('btnCancelInstallFfmpeg').classList.add('hidden');
      $('btnInstallFfmpeg').classList.remove('hidden');
      $('btnRerunDiagnostics').disabled = false;
    }
  }

  // ---- Auto-Update UI & Flow ----

  function openExternalUrl(url) {
    if (!url) return;
    if (csInterface.openURLInDefaultBrowser(url)) return;
    if (process.platform === 'darwin') {
      execFile('open', [url], { windowsHide: true }, () => {});
    } else if (process.platform === 'win32') {
      execFile('cmd.exe', ['/c', 'start', '', url], { windowsHide: true }, () => {});
    }
  }

  function renderUpdateBanner() {
    const banner = $('updateBanner');
    if (
      latestUpdateInfo &&
      latestUpdateInfo.hasUpdate &&
      state.skippedUpdateVersion !== latestUpdateInfo.latestVersion
    ) {
      $('updateBannerText').textContent = `发现新版本 v${latestUpdateInfo.latestVersion}`;
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }
  }

  function openUpdateModal(info) {
    if (!info) return;
    latestUpdateInfo = info;
    $('updateModalTitle').textContent = `发现新版本 v${info.latestVersion}`;
    $('updateModalSubtitle').textContent = `当前 v${info.currentVersion} → 最新 v${info.latestVersion}`;
    $('updateModeBadge').textContent = (info.installMode && info.installMode.label) || installModeInfo.label;
    $('updateNotesBox').textContent = info.releaseNotes || '暂无更新说明。';

    $('updateProgressBox').classList.add('hidden');
    $('updateErrorBanner').classList.add('hidden');
    $('updateSuccessBanner').classList.add('hidden');
    $('btnReloadPanel').classList.add('hidden');
    $('btnCancelUpdate').classList.add('hidden');

    const startBtn = $('btnStartUpdate');
    startBtn.classList.remove('hidden');
    startBtn.disabled = false;
    if (info.installMode && info.installMode.mode === 'pkg-installer') {
      startBtn.textContent = '下载并打开安装向导';
    } else if (info.installMode && info.installMode.mode === 'dev-symlink') {
      startBtn.textContent = '开发软链模式 (请 git pull)';
      startBtn.disabled = true;
    } else {
      startBtn.textContent = '立即更新';
    }

    $('updateModal').classList.remove('hidden');
  }

  function closeUpdateModal() {
    if (isUpdatingPlugin && updateCancelToken) {
      updateCancelToken.cancel();
    }
    $('updateModal').classList.add('hidden');
  }

  async function runCheckForUpdates(manual) {
    if (!manual && !updater.shouldAutoCheck(state.lastUpdateCheckAt)) {
      return;
    }

    if (manual) {
      $('btnCheckUpdateManual').disabled = true;
      $('updateCheckStatus').textContent = '正在检查 GitHub 最新版本...';
    }

    try {
      const info = await updater.checkForUpdates({
        extensionRoot,
        currentVersion: installedVersion,
        installMode: installModeInfo
      });

      state.lastUpdateCheckAt = Date.now();
      configMod.saveState(state);

      latestUpdateInfo = info;
      renderUpdateBanner();

      if (manual) {
        if (info.hasUpdate) {
          $('updateCheckStatus').textContent = `发现新版本 v${info.latestVersion}！`;
          state.skippedUpdateVersion = '';
          configMod.saveState(state);
          renderUpdateBanner();
          openUpdateModal(info);
        } else {
          $('updateCheckStatus').textContent = `当前已是最新版本 (v${info.currentVersion})`;
        }
      }
    } catch (err) {
      if (manual) {
        $('updateCheckStatus').textContent = `检查更新失败：${err.message}（可尝试配置镜像前缀或手动访问 GitHub）`;
      }
    } finally {
      if (manual) {
        $('btnCheckUpdateManual').disabled = false;
      }
    }
  }

  async function executePluginUpdate() {
    if (isUpdatingPlugin || !latestUpdateInfo) return;
    isUpdatingPlugin = true;
    updateCancelToken = exporter.createCancelToken();

    $('updateErrorBanner').classList.add('hidden');
    $('updateSuccessBanner').classList.add('hidden');
    $('updateProgressBox').classList.remove('hidden');
    $('updateProgressFill').style.width = '5%';
    $('updatePctText').textContent = '5%';
    $('updateStageBadge').textContent = '准备中';
    $('updateDetailText').textContent = '正在连接下载源...';

    $('btnStartUpdate').classList.add('hidden');
    $('btnCancelUpdate').classList.remove('hidden');

    const stageLabels = {
      downloading: '下载中',
      verifying: 'SHA256 校验',
      extracting: '解压校验',
      installing: '原地替换',
      'launching-installer': '打开安装向导',
      done: '更新完成'
    };

    try {
      const res = await updater.performUpdate({
        updateInfo: latestUpdateInfo,
        extensionRoot,
        mirrorPrefix: state.updateMirrorPrefix,
        cancelToken: updateCancelToken,
        onStatus: ({ stage, percent, detail }) => {
          $('updateStageBadge').textContent = stageLabels[stage] || stage;
          $('updatePctText').textContent = `${percent}%`;
          $('updateProgressFill').style.width = `${percent}%`;
          $('updateDetailText').textContent = detail || '';
        }
      });

      if (!res.ok) {
        $('updateErrorBanner').textContent = res.error || '更新未能执行';
        $('updateErrorBanner').classList.remove('hidden');
        $('btnStartUpdate').classList.remove('hidden');
        return;
      }

      $('updateBanner').classList.add('hidden');

      if (res.mode === 'hot-replace') {
        $('updateSuccessBanner').textContent = res.requiresAERestart
          ? `已成功更新至 v${res.newVersion}${res.preservedBin ? '（已保留 bin/ 中的 FFmpeg）' : ''}！因宿主脚本有更新，建议重启 After Effects 使其完全生效，也可先点击下方重载面板。`
          : `已成功更新至 v${res.newVersion}${res.preservedBin ? '（已保留 bin/ 中的 FFmpeg）' : ''}！点击下方「立即重载面板」即可使用新版本。`;
        $('updateSuccessBanner').classList.remove('hidden');
        $('btnReloadPanel').classList.remove('hidden');
      } else {
        $('updateSuccessBanner').textContent =
          `已下载 v${res.newVersion} 并打开 macOS 安装向导，请按系统提示完成覆盖安装后重启 After Effects。`;
        $('updateSuccessBanner').classList.remove('hidden');
      }
    } catch (err) {
      if (err && err.message === 'UPDATE_CANCELLED') {
        $('updateProgressBox').classList.add('hidden');
      } else {
        $('updateErrorBanner').textContent = `更新失败：${err ? err.message : '未知错误'}（可尝试在高级设置填写镜像前缀，或点击「浏览器下载」）`;
        $('updateErrorBanner').classList.remove('hidden');
      }
      $('btnStartUpdate').classList.remove('hidden');
    } finally {
      isUpdatingPlugin = false;
      updateCancelToken = null;
      $('btnCancelUpdate').classList.add('hidden');
    }
  }

  // ---- Actions ----

  async function refreshAEContext() {
    showError('');
    if (!csInterface.isCEP()) {
      aeContext = {
        projectPath: '',
        activeComp: {
          id: 1,
          name: 'Demo_Gift_Effect',
          width: 750,
          height: 750,
          frameRate: 30,
          duration: 3.0,
          currentTime: 0.5,
          currentFrame: 15,
          totalFrames: 90,
          workAreaStart: 0,
          workAreaDuration: 3.0,
          hasAudio: false
        },
        selectedComps: []
      };
      renderCompCard();
      return;
    }

    try {
      const res = await evalScriptAsync('AlphaMP4Host.getContext()');
      if (res && res.ok) {
        aeContext = {
          projectPath: res.projectPath || '',
          activeComp: res.activeComp || null,
          selectedComps: res.selectedComps || []
        };
      } else {
        aeContext = { projectPath: '', activeComp: null, selectedComps: [] };
        if (res && res.error) showError(res.error);
      }
    } catch (err) {
      showError('读取 AE 工程信息失败: ' + err.message);
    }
    renderCompCard();
  }

  async function detectFFmpeg() {
    ffmpegInfo = await ffmpegLocator.locateFFmpeg({
      extensionRoot,
      customPath: state.customFfmpegPath
    });
    renderFfmpegStatus();
  }

  async function pickOutputDir() {
    if (typeof window.cep !== 'undefined' && window.cep.fs && window.cep.fs.showOpenDialogEx) {
      const res = window.cep.fs.showOpenDialogEx(
        false,
        true,
        '选择导出目录',
        state.outputDir || (aeContext.projectPath ? path.dirname(aeContext.projectPath) : '')
      );
      if (res && res.err === 0 && res.data && res.data.length > 0) {
        state.outputDir = res.data[0];
        configMod.saveState(state);
        syncFormFromState();
      }
      return;
    }

    if (csInterface.isCEP()) {
      const def = JSON.stringify(state.outputDir || '');
      const res = await evalScriptAsync(`AlphaMP4Host.selectFolder(${def})`);
      if (res && res.ok && res.path) {
        state.outputDir = res.path;
        configMod.saveState(state);
        syncFormFromState();
      }
    }
  }

  async function startQuickSingleFrameExport() {
    if (isExporting) return;
    showError('');

    await refreshAEContext();
    const comp = aeContext.activeComp || aeContext.selectedComps[0];
    if (!comp) {
      showError('请先在 After Effects 中打开或选中一个合成。');
      return;
    }

    const sf = state.singleFrame;
    const outputDir = exporter.resolveOutputDir(state.outputDir, aeContext.projectPath);
    const baseName = exporter.resolveBaseName(comp.name, state.outputPrefix, 1);

    isExporting = true;
    activeCancelToken = exporter.createCancelToken();
    updateExportButtonState();
    $('progressBox').classList.remove('hidden');
    $('progressPhaseBadge').textContent = '抓取单帧';
    $('progressPercentText').textContent = '35%';
    $('progressBarFill').style.width = '35%';
    $('progressDetailText').textContent = `正在全分辨率抓取单帧 (${comp.name})...`;

    const tempDir = path.join(os.tmpdir(), `ae-alpha-frame-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`);
    fs.mkdirSync(tempDir, { recursive: true });
    const rawCapturePath = path.join(tempDir, 'raw_frame.png');

    try {
      const payload = JSON.stringify(JSON.stringify({
        compId: comp.id,
        frameMode: sf.frameMode,
        customFrame: sf.customFrame,
        timeSpanMode: state.timeSpanMode,
        outputPath: rawCapturePath
      }));

      const capRes = await evalScriptAsync(`AlphaMP4Host.captureSingleFrame(${payload})`);
      if (!capRes || !capRes.ok) {
        throw new Error((capRes && capRes.error) || 'AE 单帧抓取失败');
      }

      let sourcePngPath = capRes.outputPath || rawCapturePath;

      // If AE used 1-frame renderQueue fallback, normalize to a single PNG first
      if (capRes.strategy === 'renderQueue') {
        if (capRes.inputMode === 'sequence') {
          const seq = exporter.scanImageSequence(capRes.tempDir || tempDir, capRes.ext || 'png');
          if (seq.count === 0) throw new Error('单帧渲染未输出有效帧文件');
          const firstFile = path.join(capRes.tempDir || tempDir, `frame_${String(seq.startNumber).padStart(seq.digitWidth, '0')}.${capRes.ext || 'png'}`);
          sourcePngPath = firstFile;
        } else {
          if (!ffmpegInfo.found) throw new Error('单帧回退模式需要 FFmpeg 提取视频帧');
          const vidPath = exporter.findIntermediateVideo(capRes.tempDir || tempDir, capRes.renderedFilePath);
          if (!vidPath) throw new Error('未找到单帧渲染的临时视频文件');
          await exporter.exportSingleFrameFromPng({
            capturedPngPath: vidPath,
            sourceWidth: capRes.width || comp.width,
            sourceHeight: capRes.height || comp.height,
            frameIndex: capRes.frameIndex,
            outputDir: tempDir,
            baseName: 'extracted',
            conflictStrategy: 'overwrite',
            format: 'png',
            scaleMultiplier: 1,
            ffmpegPath: ffmpegInfo.path,
            cancelToken: activeCancelToken
          });
          const extracted = path.join(tempDir, `extracted_f${String(capRes.frameIndex || 0).padStart(5, '0')}.png`);
          sourcePngPath = extracted;
        }
      }

      $('progressPercentText').textContent = '75%';
      $('progressBarFill').style.width = '75%';
      $('progressDetailText').textContent = `正在保存${sf.format === 'webp' ? '静态 WebP' : '透明 PNG'}...`;

      const frameResult = await exporter.exportSingleFrameFromPng({
        capturedPngPath: sourcePngPath,
        sourceWidth: capRes.width || comp.width,
        sourceHeight: capRes.height || comp.height,
        frameIndex: capRes.frameIndex != null ? capRes.frameIndex : (comp.currentFrame || 0),
        outputDir,
        baseName,
        conflictStrategy: state.conflictStrategy,
        format: sf.format,
        scaleMultiplier: sf.scaleMultiplier,
        webpQuality: sf.webpQuality,
        ffmpegPath: ffmpegInfo.found ? ffmpegInfo.path : '',
        hasLibwebp: ffmpegInfo.hasLibwebp,
        cwebpPath: ffmpegInfo.cwebpPath,
        img2webpPath: ffmpegInfo.img2webpPath,
        cancelToken: activeCancelToken
      });

      frameResult.compName = comp.name;
      exportResults.push(frameResult);
      if (exportResults.length > 20) exportResults = exportResults.slice(-20);
      renderResults();

      $('progressPhaseBadge').textContent = '单帧已导出';
      $('progressPercentText').textContent = '100%';
      $('progressBarFill').style.width = '100%';
      $('progressDetailText').textContent = `已保存 ${frameResult.fileName} (${formatBytes(frameResult.fileSize)})`;
    } catch (err) {
      showError(err ? err.message : '单帧导出失败');
      $('progressBox').classList.add('hidden');
    } finally {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch (e) {}
      isExporting = false;
      activeCancelToken = null;
      renderCompCard();
    }
  }

  async function startExport() {
    if (isExporting) return;
    showError('');

    await refreshAEContext();
    const comps = getEffectiveTargetComps();
    if (comps.length === 0) {
      showError('请先在 After Effects 中打开一个合成，或在项目面板中选中需要导出的合成。');
      return;
    }

    if (!ffmpegInfo.found) {
      await detectFFmpeg();
      if (!ffmpegInfo.found) {
        showError(ffmpegInfo.error || '未找到可用 FFmpeg');
        return;
      }
    }

    const selected = getSelectedScenes();
    if (selected.includes('webp') && !ffmpegInfo.canExportWebp) {
      showError('当前环境缺少 libwebp / img2webp，无法导出 WebP。请点击右上角「环境体检」一键安装静态版 FFmpeg。');
      return;
    }

    isExporting = true;
    activeCancelToken = exporter.createCancelToken();
    $('btnExport').classList.add('hidden');
    $('btnCancel').classList.remove('hidden');
    $('progressBox').classList.remove('hidden');
    $('progressBarFill').style.width = '0%';
    $('progressPercentText').textContent = '0%';
    $('progressPhaseBadge').textContent = '准备中';
    $('progressDetailText').textContent = '正在初始化导出任务...';
    updateQuickFrameButton();

    try {
      const { results } = await exporter.runExportPipeline({
        comps,
        projectPath: aeContext.projectPath,
        state,
        presets,
        ffmpegPath: ffmpegInfo.path,
        ffmpegCapabilities: {
          hasLibwebp: ffmpegInfo.hasLibwebp,
          img2webpPath: ffmpegInfo.img2webpPath,
          cwebpPath: ffmpegInfo.cwebpPath
        },
        cancelToken: activeCancelToken,
        renderCompInAE: (opts) => {
          const payload = JSON.stringify(JSON.stringify(opts));
          return evalScriptAsync(`AlphaMP4Host.renderCompToPngSequence(${payload})`);
        },
        onProgress: (info) => {
          let phaseLabel = 'FFmpeg 转码';
          if (info.phase === 'ae-render') phaseLabel = 'AE 渲染';
          else if (info.phase === 'webp-encode') phaseLabel = 'WebP 编码';
          else if (info.phase === 'png-encode') phaseLabel = 'PNG 序列';
          const prefix = info.totalComps > 1 ? `[${info.compIndex + 1}/${info.totalComps}] ` : '';
          $('progressPhaseBadge').textContent = `${prefix}${phaseLabel}`;
          $('progressPercentText').textContent = `${info.percent}%`;
          $('progressBarFill').style.width = `${info.percent}%`;
          $('progressDetailText').textContent = info.detail || '';
        }
      });

      exportResults = exportResults.concat(results);
      if (exportResults.length > 20) {
        exportResults = exportResults.slice(-20);
      }
      renderResults();

      $('progressPhaseBadge').textContent = '导出完成';
      $('progressPercentText').textContent = '100%';
      $('progressBarFill').style.width = '100%';
      $('progressDetailText').textContent = `成功导出 ${results.length} 项透明动效资源`;
    } catch (err) {
      if (err && err.message === 'EXPORT_CANCELLED') {
        $('progressPhaseBadge').textContent = '已取消';
        $('progressDetailText').textContent = '导出任务已取消，临时文件已清理。';
      } else {
        showError(err ? err.message : '导出失败');
        $('progressBox').classList.add('hidden');
      }
    } finally {
      isExporting = false;
      activeCancelToken = null;
      $('btnExport').classList.remove('hidden');
      $('btnCancel').classList.add('hidden');
      renderCompCard();
    }
  }

  // ---- Event Bindings ----

  function bindScaleControls(sceneId, domPrefix) {
    const capPrefix = domPrefix === 'webp' ? 'Webp' : 'Png';

    $(`${domPrefix}ScaleGroup`).addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn) return;
      const cfg = state.sceneConfigs[sceneId];
      const val = btn.dataset.mult;

      if (val === 'custom-wh') {
        cfg.scaleMode = 'custom';
        forceCustomMultUI[sceneId] = false;
      } else if (val === 'custom-mult') {
        cfg.scaleMode = 'multiplier';
        forceCustomMultUI[sceneId] = true;
      } else {
        cfg.scaleMode = 'multiplier';
        cfg.scaleMultiplier = Number(val) || 1;
        forceCustomMultUI[sceneId] = false;
      }
      configMod.saveState(state);
      syncFormFromState();
    });

    $(`input${capPrefix}CustomMult`).addEventListener('input', (e) => {
      const cfg = state.sceneConfigs[sceneId];
      const v = Number(e.target.value);
      if (v >= 0.1 && v <= 2.0) {
        cfg.scaleMode = 'multiplier';
        cfg.scaleMultiplier = v;
        $(`${domPrefix}ScaleChip`).textContent = `${v}x`;
        configMod.saveState(state);
        updateGeometryBadge();
      }
    });

    $(`input${capPrefix}CustomW`).addEventListener('input', (e) => {
      state.sceneConfigs[sceneId].customWidth = e.target.value;
      configMod.saveState(state);
      updateGeometryBadge();
      $(`${domPrefix}ScaleChip`).textContent = `${e.target.value || '自动'}×${state.sceneConfigs[sceneId].customHeight || '自动'}`;
    });

    $(`input${capPrefix}CustomH`).addEventListener('input', (e) => {
      state.sceneConfigs[sceneId].customHeight = e.target.value;
      configMod.saveState(state);
      updateGeometryBadge();
      $(`${domPrefix}ScaleChip`).textContent = `${state.sceneConfigs[sceneId].customWidth || '自动'}×${e.target.value || '自动'}`;
    });
  }

  function bindEvents() {
    $('btnRefreshComp').addEventListener('click', refreshAEContext);

    // Quick Single-Frame Capture Controls
    $('btnQuickSingleFrame').addEventListener('click', startQuickSingleFrameExport);
    $('btnToggleQuickFrameOpts').addEventListener('click', () => {
      const box = $('quickFrameOptions');
      const expanded = box.classList.toggle('hidden') === false;
      $('btnToggleQuickFrameOpts').setAttribute('aria-expanded', String(expanded));
      $('btnToggleQuickFrameOpts').textContent = expanded ? '收起 ▴' : '选帧/格式 ▾';
    });
    $('selectSfMode').addEventListener('change', (e) => {
      state.singleFrame.frameMode = e.target.value;
      configMod.saveState(state);
      syncFormFromState();
    });
    $('inputSfCustomFrame').addEventListener('input', (e) => {
      state.singleFrame.customFrame = Math.max(0, Math.round(Number(e.target.value) || 0));
      configMod.saveState(state);
      updateQuickFrameButton();
    });
    $('selectSfFormat').addEventListener('change', (e) => {
      state.singleFrame.format = e.target.value === 'webp' ? 'webp' : 'png';
      configMod.saveState(state);
      updateQuickFrameButton();
    });
    $('selectSfScale').addEventListener('change', (e) => {
      state.singleFrame.scaleMultiplier = Number(e.target.value) || 1;
      configMod.saveState(state);
      updateQuickFrameButton();
    });

    // Dependency Diagnostics Modal Events
    $('btnFfmpegStatus').addEventListener('click', () => openDepModal(false));
    $('btnOpenDepModalAdv').addEventListener('click', () => openDepModal(false));
    $('btnOpenDepFromBanner').addEventListener('click', () => openDepModal(false));
    $('btnQuickInstallDep').addEventListener('click', () => openDepModal(true));
    $('btnCloseDepModal').addEventListener('click', closeDepModal);
    $('depModal').addEventListener('click', (e) => {
      if (e.target === $('depModal') && !isInstallingDep) closeDepModal();
    });
    $('btnRerunDiagnostics').addEventListener('click', refreshDiagnostics);
    $('btnInstallFfmpeg').addEventListener('click', startOneClickInstallFfmpeg);
    $('btnCancelInstallFfmpeg').addEventListener('click', () => {
      if (depCancelToken) depCancelToken.cancel();
    });
    $('inputDepMirror').addEventListener('change', (e) => {
      state.updateMirrorPrefix = e.target.value.trim();
      $('inputUpdateMirror').value = state.updateMirrorPrefix;
      configMod.saveState(state);
    });
    $('btnCopyFallbackCmd').addEventListener('click', (e) => {
      copyTextToClipboard($('depFallbackCmd').textContent);
      e.target.textContent = '已复制';
      setTimeout(() => { e.target.textContent = '复制命令'; }, 1200);
    });

    $('batchToggleWrap').addEventListener('click', (e) => {
      const btn = e.target.closest('.mini-seg-btn');
      if (!btn) return;
      targetMode = btn.dataset.targetMode;
      renderCompCard();
    });

    // Multi-Select Export Targets
    $('sceneModeGroup').addEventListener('click', (e) => {
      const btn = e.target.closest('.target-toggle');
      if (!btn) return;
      const sceneId = btn.dataset.scene;
      const selected = getSelectedScenes().slice();
      const idx = selected.indexOf(sceneId);

      if (idx >= 0) {
        // Keep at least one target selected; if clicking the only selected target, focus it
        if (selected.length === 1) {
          editingScene = sceneId;
        } else {
          selected.splice(idx, 1);
          if (editingScene === sceneId) {
            editingScene = selected[0];
          }
        }
      } else {
        selected.push(sceneId);
        editingScene = sceneId;
      }

      state.selectedScenes = configMod.normalizeSelectedScenes(selected);
      state.sceneMode = state.selectedScenes.length === 2 &&
        state.selectedScenes.includes('h5') &&
        state.selectedScenes.includes('krn')
        ? 'both'
        : state.selectedScenes[0];
      configMod.saveState(state);
      renderSceneControls();
    });

    $('dualEditTabs').addEventListener('click', (e) => {
      const btn = e.target.closest('.dual-tab');
      if (!btn) return;
      editingScene = btn.dataset.editScene;
      renderSceneControls();
    });

    // MP4 Controls
    $('selectFps').addEventListener('change', (e) => {
      state.fpsMode = e.target.value;
      configMod.saveState(state);
      syncFormFromState();
    });

    $('inputCustomFps').addEventListener('input', (e) => {
      state.customFps = Number(e.target.value) || 30;
      configMod.saveState(state);
    });

    $('codecGroup').addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn) return;
      const cfg = getActiveEditingConfig();
      const nextCodec = btn.dataset.codec;
      cfg.codec = nextCodec;
      const tierInfo = presets.qualityPresets[cfg.qualityTier];
      if (tierInfo) {
        cfg.crf = nextCodec === 'h265' ? tierInfo.crfH265 : tierInfo.crfH264;
      }
      configMod.saveState(state);
      syncFormFromState();
    });

    $('qualityTierGroup').addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn) return;
      const tier = btn.dataset.tier;
      const cfg = getActiveEditingConfig();
      const tierInfo = presets.qualityPresets[tier];
      cfg.qualityTier = tier;
      if (tierInfo) {
        cfg.crf = cfg.codec === 'h265' ? tierInfo.crfH265 : tierInfo.crfH264;
        cfg.bitrateKbps = tierInfo.bitrateKbps;
      }
      configMod.saveState(state);
      syncFormFromState();
    });

    $('rangeCrf').addEventListener('input', (e) => {
      const cfg = getActiveEditingConfig();
      cfg.crf = Number(e.target.value);
      cfg.qualityTier = 'custom';
      configMod.saveState(state);
      syncFormFromState();
    });

    $('inputBitrateQuick').addEventListener('input', (e) => {
      const cfg = getActiveEditingConfig();
      cfg.bitrateKbps = Math.max(100, Number(e.target.value) || 2000);
      cfg.qualityTier = 'custom';
      configMod.saveState(state);
      $('qualityValueChip').textContent = `${cfg.bitrateKbps} Kbps`;
    });

    $('selectScale').addEventListener('change', (e) => {
      if (e.target.value === 'custom') {
        state.scaleMode = 'custom';
      } else {
        state.scaleMode = 'percent';
        state.scalePercent = Number(e.target.value) || 100;
      }
      configMod.saveState(state);
      syncFormFromState();
    });

    $('inputCustomW').addEventListener('input', (e) => {
      state.customWidth = e.target.value;
      configMod.saveState(state);
      updateGeometryBadge();
    });

    $('inputCustomH').addEventListener('input', (e) => {
      state.customHeight = e.target.value;
      configMod.saveState(state);
      updateGeometryBadge();
    });

    $('chkIncludeAudio').addEventListener('change', (e) => {
      state.includeAudio = e.target.checked;
      configMod.saveState(state);
    });

    // WebP Controls
    $('selectWebpFps').addEventListener('change', (e) => {
      state.sceneConfigs.webp.fpsMode = e.target.value;
      configMod.saveState(state);
      syncFormFromState();
    });
    $('inputWebpCustomFps').addEventListener('input', (e) => {
      state.sceneConfigs.webp.customFps = Math.max(1, Math.min(120, Number(e.target.value) || 15));
      configMod.saveState(state);
      updateGeometryBadge();
    });
    $('chkWebpMaxFrames').addEventListener('change', (e) => {
      state.sceneConfigs.webp.maxFramesEnabled = e.target.checked;
      configMod.saveState(state);
      syncFormFromState();
    });
    $('inputWebpMaxFrames').addEventListener('input', (e) => {
      state.sceneConfigs.webp.maxFrames = Math.max(1, Math.round(Number(e.target.value) || 60));
      configMod.saveState(state);
      updateGeometryBadge();
    });
    bindScaleControls('webp', 'webp');

    $('webpQualityTierGroup').addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn) return;
      const tier = btn.dataset.tier;
      const tierInfo = presets.webpQualityPresets && presets.webpQualityPresets[tier];
      const cfg = state.sceneConfigs.webp;
      cfg.qualityTier = tier;
      cfg.lossless = false;
      if (tierInfo) cfg.quality = tierInfo.quality;
      configMod.saveState(state);
      syncFormFromState();
    });
    $('rangeWebpQuality').addEventListener('input', (e) => {
      const cfg = state.sceneConfigs.webp;
      cfg.quality = Number(e.target.value);
      cfg.qualityTier = 'custom';
      configMod.saveState(state);
      syncFormFromState();
    });
    $('chkWebpLossless').addEventListener('change', (e) => {
      state.sceneConfigs.webp.lossless = e.target.checked;
      configMod.saveState(state);
      syncFormFromState();
    });
    $('webpLoopGroup').addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn) return;
      const mode = btn.dataset.loop;
      const cfg = state.sceneConfigs.webp;
      cfg.loopMode = mode;
      if (mode === 'infinite') cfg.loopCount = 0;
      else if (mode === 'once') cfg.loopCount = 1;
      else if (!cfg.loopCount || cfg.loopCount < 2) cfg.loopCount = 2;
      configMod.saveState(state);
      syncFormFromState();
    });
    $('inputWebpLoopCount').addEventListener('input', (e) => {
      state.sceneConfigs.webp.loopCount = Math.max(0, Math.round(Number(e.target.value) || 0));
      configMod.saveState(state);
    });

    $('chkWebpTargetSize').addEventListener('change', (e) => {
      state.sceneConfigs.webp.targetSizeEnabled = e.target.checked;
      configMod.saveState(state);
      syncFormFromState();
    });
    $('webpSizePresetGroup').addEventListener('click', (e) => {
      const btn = e.target.closest('.preset-chip');
      if (!btn) return;
      state.sceneConfigs.webp.targetSizeKB = Number(btn.dataset.kb) || 500;
      configMod.saveState(state);
      syncFormFromState();
    });
    $('inputWebpTargetKB').addEventListener('input', (e) => {
      state.sceneConfigs.webp.targetSizeKB = Math.max(10, Math.round(Number(e.target.value) || 500));
      configMod.saveState(state);
      syncFormFromState();
    });
    $('inputWebpMinQ').addEventListener('input', (e) => {
      state.sceneConfigs.webp.minQuality = Math.max(5, Math.min(95, Math.round(Number(e.target.value) || 30)));
      configMod.saveState(state);
    });
    $('chkWebpAutoDegrade').addEventListener('change', (e) => {
      state.sceneConfigs.webp.autoDegradeFallback = e.target.checked;
      configMod.saveState(state);
    });
    $('selectWebpCompression').addEventListener('change', (e) => {
      state.sceneConfigs.webp.compressionLevel = Number(e.target.value);
      configMod.saveState(state);
    });
    $('selectWebpPreset').addEventListener('change', (e) => {
      state.sceneConfigs.webp.preset = e.target.value;
      configMod.saveState(state);
    });

    // PNG Sequence Controls
    $('selectPngFps').addEventListener('change', (e) => {
      state.sceneConfigs.pngseq.fpsMode = e.target.value;
      configMod.saveState(state);
      syncFormFromState();
    });
    $('inputPngCustomFps').addEventListener('input', (e) => {
      state.sceneConfigs.pngseq.customFps = Math.max(1, Math.min(120, Number(e.target.value) || 30));
      configMod.saveState(state);
      updateGeometryBadge();
    });
    $('chkPngMaxFrames').addEventListener('change', (e) => {
      state.sceneConfigs.pngseq.maxFramesEnabled = e.target.checked;
      configMod.saveState(state);
      syncFormFromState();
    });
    $('inputPngMaxFrames').addEventListener('input', (e) => {
      state.sceneConfigs.pngseq.maxFrames = Math.max(1, Math.round(Number(e.target.value) || 60));
      configMod.saveState(state);
      updateGeometryBadge();
    });
    bindScaleControls('pngseq', 'png');

    // Global Controls
    $('timeSpanGroup').addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn) return;
      state.timeSpanMode = btn.dataset.span;
      configMod.saveState(state);
      syncFormFromState();
      renderCompCard();
    });

    $('inputOutputPrefix').addEventListener('input', (e) => {
      state.outputPrefix = e.target.value;
      configMod.saveState(state);
      updatePrefixPreviewHint();
    });
    $('btnClearOutputPrefix').addEventListener('click', () => {
      state.outputPrefix = '';
      $('inputOutputPrefix').value = '';
      configMod.saveState(state);
      updatePrefixPreviewHint();
    });

    $('btnPickOutputDir').addEventListener('click', pickOutputDir);
    $('btnResetOutputDir').addEventListener('click', () => {
      state.outputDir = '';
      configMod.saveState(state);
      syncFormFromState();
    });

    // Accordion
    $('btnToggleAdvanced').addEventListener('click', () => {
      const body = $('advancedBody');
      const expanded = body.classList.toggle('hidden') === false;
      $('btnToggleAdvanced').setAttribute('aria-expanded', String(expanded));
    });

    // Advanced MP4 fields
    $('selectLayout').addEventListener('change', (e) => {
      getActiveEditingConfig().layout = e.target.value;
      configMod.saveState(state);
      updateGeometryBadge();
    });

    $('chkAlphaHalfScale').addEventListener('change', (e) => {
      getActiveEditingConfig().alphaHalfScale = e.target.checked;
      configMod.saveState(state);
      updateGeometryBadge();
    });

    $('chkEnableVapc').addEventListener('change', (e) => {
      getActiveEditingConfig().enableVapc = e.target.checked;
      configMod.saveState(state);
    });

    $('selectRateControl').addEventListener('change', (e) => {
      getActiveEditingConfig().rateControl = e.target.value;
      configMod.saveState(state);
      syncFormFromState();
    });

    $('selectPixelAlign').addEventListener('change', (e) => {
      getActiveEditingConfig().pixelAlign = Number(e.target.value) || 2;
      configMod.saveState(state);
      updateGeometryBadge();
    });

    $('selectEncodePreset').addEventListener('change', (e) => {
      getActiveEditingConfig().encodePreset = e.target.value;
      configMod.saveState(state);
    });

    $('selectH264Profile').addEventListener('change', (e) => {
      getActiveEditingConfig().h264Profile = e.target.value;
      configMod.saveState(state);
    });

    $('selectConflict').addEventListener('change', (e) => {
      state.conflictStrategy = e.target.value;
      configMod.saveState(state);
    });

    $('inputFfmpegPath').addEventListener('change', (e) => {
      state.customFfmpegPath = e.target.value.trim();
      configMod.saveState(state);
      detectFFmpeg();
    });

    $('btnRecheckFfmpeg').addEventListener('click', detectFFmpeg);

    // Auto-update controls
    $('btnCheckUpdateManual').addEventListener('click', () => runCheckForUpdates(true));
    $('inputUpdateMirror').addEventListener('change', (e) => {
      state.updateMirrorPrefix = e.target.value.trim();
      $('inputDepMirror').value = state.updateMirrorPrefix;
      configMod.saveState(state);
    });
    $('btnOpenUpdateModal').addEventListener('click', () => {
      if (latestUpdateInfo) openUpdateModal(latestUpdateInfo);
    });
    $('btnDismissUpdate').addEventListener('click', () => {
      if (latestUpdateInfo) {
        state.skippedUpdateVersion = latestUpdateInfo.latestVersion;
        configMod.saveState(state);
      }
      renderUpdateBanner();
    });
    $('btnCloseUpdateModal').addEventListener('click', closeUpdateModal);
    $('updateModal').addEventListener('click', (e) => {
      if (e.target === $('updateModal') && !isUpdatingPlugin) closeUpdateModal();
    });
    $('btnUpdateOpenBrowser').addEventListener('click', () => {
      const url = (latestUpdateInfo && latestUpdateInfo.htmlUrl)
        || `https://github.com/${updater.DEFAULT_REPO}/releases/latest`;
      openExternalUrl(url);
    });
    $('btnUpdateSkipVersion').addEventListener('click', () => {
      if (latestUpdateInfo) {
        state.skippedUpdateVersion = latestUpdateInfo.latestVersion;
        configMod.saveState(state);
      }
      renderUpdateBanner();
      closeUpdateModal();
    });
    $('btnStartUpdate').addEventListener('click', executePluginUpdate);
    $('btnCancelUpdate').addEventListener('click', () => {
      if (updateCancelToken) updateCancelToken.cancel();
    });
    $('btnReloadPanel').addEventListener('click', () => {
      window.location.reload();
    });

    $('btnResetScenePreset').addEventListener('click', () => {
      configMod.resetSceneToPreset(state, presets, editingScene);
      forceCustomMultUI[editingScene] = false;
      configMod.saveState(state);
      renderSceneControls();
    });

    $('btnClearResults').addEventListener('click', () => {
      exportResults = [];
      renderResults();
    });

    // Export & Cancel
    $('btnExport').addEventListener('click', startExport);
    $('btnCancel').addEventListener('click', () => {
      if (activeCancelToken) {
        activeCancelToken.cancel();
      }
    });

    // Preview Modal Events
    $('btnClosePreview').addEventListener('click', closePreviewModal);
    $('previewModal').addEventListener('click', (e) => {
      if (e.target === $('previewModal')) closePreviewModal();
    });

    $('previewBgGroup').addEventListener('click', (e) => {
      const btn = e.target.closest('.bg-chip');
      if (!btn) return;
      $('previewBgGroup').querySelectorAll('.bg-chip').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      const stage = $('previewStage');
      stage.classList.remove('bg-checker', 'bg-black', 'bg-white', 'bg-magenta');
      stage.classList.add(btn.dataset.bg);
    });

    $('btnPreviewPlayPause').addEventListener('click', () => {
      if (!currentPreviewItem) return;
      if (currentPreviewItem.sceneId === 'webp') {
        $('previewImage').src = `${toFileUrl(currentPreviewItem.outputPath)}?t=${Date.now()}`;
        return;
      }
      if (currentPreviewItem.sceneId === 'pngseq') {
        pngSeqPaused = !pngSeqPaused;
        $('btnPreviewPlayPause').textContent = pngSeqPaused ? '播放' : '暂停';
        return;
      }
      const v = $('previewVideo');
      if (v.paused) {
        v.play().catch(() => {});
        $('btnPreviewPlayPause').textContent = '暂停';
      } else {
        v.pause();
        $('btnPreviewPlayPause').textContent = '播放';
      }
    });

    $('btnPreviewReveal').addEventListener('click', () => {
      if (!currentPreviewItem) return;
      if (currentPreviewItem.sceneId === 'pngseq') {
        openFolderInFileManager(currentPreviewItem.outputPath);
      } else {
        revealInFileManager(currentPreviewItem.outputPath);
      }
    });

    $('btnOpenSystemPlayer').addEventListener('click', () => {
      if (currentPreviewItem) openInSystemPlayer(currentPreviewItem.outputPath);
    });

    // Auto-refresh comp info when user returns focus to the panel
    window.addEventListener('focus', () => {
      if (!isExporting) refreshAEContext();
    });
  }

  // ---- Init ----
  bindEvents();
  renderSceneControls();
  detectFFmpeg();
  refreshAEContext();
  // Quiet background update check (respects 24h cooldown & fails silently offline)
  setTimeout(() => runCheckForUpdates(false), 1200);
})();
