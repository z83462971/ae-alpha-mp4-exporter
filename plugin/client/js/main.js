/* global CSInterface, SystemPath, AlphaMp4WebGLPreview */
(function () {
  'use strict';

  const nodeRequire = (typeof window !== 'undefined' && window.cep_node && window.cep_node.require)
    ? window.cep_node.require
    : require;

  const path = nodeRequire('path');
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

  const presets = configMod.loadScenePresets(clientDir);
  let state = configMod.loadSavedState(presets);

  // Runtime state
  let aeContext = {
    projectPath: '',
    activeComp: null,
    selectedComps: []
  };
  let targetMode = 'active'; // 'active' | 'selected'
  let editingScene = state.sceneMode === 'krn' ? 'krn' : 'h5';
  let ffmpegInfo = { found: false, path: '', version: '', source: '' };
  let isExporting = false;
  let activeCancelToken = null;
  let exportResults = [];
  let previewInstance = null;
  let currentPreviewItem = null;

  const $ = (id) => document.getElementById(id);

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

  function revealInFileManager(filePath) {
    if (!filePath) return;
    if (process.platform === 'darwin') {
      execFile('open', ['-R', filePath], { windowsHide: true }, () => {});
    } else if (process.platform === 'win32') {
      execFile('explorer.exe', ['/select,' + filePath], { windowsHide: true }, () => {});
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
      $('btnExport').disabled = true;
      updateGeometryBadge();
      return;
    }

    if (comps.length === 1) {
      const c = comps[0];
      $('compNameText').textContent = c.name;
      const spanDur = state.timeSpanMode === 'workArea' ? c.workAreaDuration : c.duration;
      $('compMetaText').textContent =
        `${c.width}×${c.height} · ${Number(c.frameRate).toFixed(2).replace(/\.00$/, '')} fps · 时长 ${formatDuration(spanDur)}${c.hasAudio ? ' · 含音频' : ''}`;
    } else {
      $('compNameText').textContent = `批量模式：已选 ${comps.length} 个合成`;
      const names = comps.slice(0, 3).map((c) => c.name).join('、');
      $('compMetaText').textContent = comps.length > 3 ? `${names} 等 ${comps.length} 个合成` : names;
    }

    $('btnExport').disabled = isExporting || !ffmpegInfo.found;
    updateGeometryBadge();
  }

  function updateGeometryBadge() {
    const comps = getEffectiveTargetComps();
    const sample = comps[0];
    if (!sample) {
      $('geometryPreviewBadge').textContent = '--';
      return;
    }
    const cfg = getActiveEditingConfig();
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

  function renderSceneControls() {
    $('sceneModeGroup').querySelectorAll('.seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.scene === state.sceneMode);
    });

    const dualTabs = $('dualEditTabs');
    if (state.sceneMode === 'both') {
      dualTabs.classList.remove('hidden');
      dualTabs.querySelectorAll('.dual-tab').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.editScene === editingScene);
      });
      $('sceneDescText').textContent =
        '双端模式：复用单次 AE 渲染，连续输出 H5 与 KRN 两份透明 MP4，可点击上方分别微调各端参数。';
    } else {
      dualTabs.classList.add('hidden');
      editingScene = state.sceneMode;
      $('sceneDescText').textContent = presets.scenes[editingScene].summary;
    }

    syncFormFromState();
  }

  function syncFormFromState() {
    const cfg = getActiveEditingConfig();

    // Global controls
    $('selectFps').value = state.fpsMode;
    $('inputCustomFps').value = state.customFps;
    $('inputCustomFps').classList.toggle('hidden', state.fpsMode !== 'custom');

    $('selectScale').value = state.scaleMode === 'custom' ? 'custom' : String(state.scalePercent);
    $('customSizeRow').classList.toggle('hidden', state.scaleMode !== 'custom');
    $('inputCustomW').value = state.customWidth;
    $('inputCustomH').value = state.customHeight;

    $('timeSpanGroup').querySelectorAll('.seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.span === state.timeSpanMode);
    });

    $('chkIncludeAudio').checked = Boolean(state.includeAudio);
    $('inputOutputDir').value = state.outputDir || '';
    $('selectConflict').value = state.conflictStrategy;
    $('inputFfmpegPath').value = state.customFfmpegPath || '';

    // Per-scene controls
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

    // Advanced controls
    $('selectLayout').value = cfg.layout;
    $('chkAlphaHalfScale').checked = Boolean(cfg.alphaHalfScale);
    $('chkEnableVapc').checked = Boolean(cfg.enableVapc);
    $('selectRateControl').value = cfg.rateControl;
    $('selectPixelAlign').value = String(cfg.pixelAlign);
    $('selectEncodePreset').value = cfg.encodePreset;
    $('selectH264Profile').value = cfg.h264Profile;

    updateGeometryBadge();
  }

  function renderFfmpegStatus() {
    const pill = $('btnFfmpegStatus');
    const txt = $('ffmpegStatusText');
    const detail = $('ffmpegDetailText');
    pill.classList.remove('status-loading', 'status-ok', 'status-error');

    if (ffmpegInfo.found) {
      pill.classList.add('status-ok');
      const srcLabel = ffmpegInfo.source === 'bundled'
        ? '内置'
        : (ffmpegInfo.source === 'custom' ? '手动' : '本机');
      txt.textContent = `FFmpeg (${srcLabel})`;
      detail.textContent = `已就绪 [${srcLabel}]：${ffmpegInfo.path} (v${ffmpegInfo.version})`;
    } else {
      pill.classList.add('status-error');
      txt.textContent = '未找到 FFmpeg';
      detail.textContent = ffmpegInfo.error || '未检测到可用 FFmpeg';
    }
    $('btnExport').disabled = isExporting || !ffmpegInfo.found || getEffectiveTargetComps().length === 0;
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
      const sceneTagClass = item.sceneId === 'krn' ? 'tag-krn' : 'tag-h5';
      const sceneLabel = item.sceneId.toUpperCase();
      const vapcBadge = item.hasVapc ? '<span class="tag-badge tag-vapc">vapc</span>' : '';

      el.innerHTML = `
        <div class="result-top">
          <span class="result-name" title="${item.outputPath}">${item.fileName}</span>
          <div class="result-badges">
            <span class="tag-badge ${sceneTagClass}">${sceneLabel}</span>
            ${vapcBadge}
          </div>
        </div>
        <div class="result-meta">
          ${formatBytes(item.fileSize)} · 视频 ${item.geometry.videoW}×${item.geometry.videoH} · ${item.codec.toUpperCase()} · ${item.fps} fps · ${(item.elapsedMs / 1000).toFixed(1)}s
        </div>
        <div class="result-actions">
          <button type="button" class="secondary-btn compact-btn btn-preview">透明预览</button>
          <button type="button" class="secondary-btn compact-btn btn-reveal">定位文件</button>
          <button type="button" class="secondary-btn compact-btn btn-copy">复制路径</button>
        </div>
      `;

      el.querySelector('.btn-preview').addEventListener('click', () => openPreviewModal(item));
      el.querySelector('.btn-reveal').addEventListener('click', () => revealInFileManager(item.outputPath));
      el.querySelector('.btn-copy').addEventListener('click', (e) => {
        copyTextToClipboard(item.outputPath);
        e.target.textContent = '已复制';
        setTimeout(() => { e.target.textContent = '复制路径'; }, 1200);
      });

      list.appendChild(el);
    });
  }

  // ---- Preview Modal ----

  function openPreviewModal(item) {
    currentPreviewItem = item;
    $('previewTitle').textContent = item.fileName;
    $('previewSubtitle').textContent =
      `显示 ${item.geometry.displayW}×${item.geometry.displayH} · ${item.codec.toUpperCase()} · ${item.fps} fps · ${formatBytes(item.fileSize)}`;
    $('previewFallback').classList.add('hidden');
    $('btnPreviewPlayPause').textContent = '暂停';
    $('previewModal').classList.remove('hidden');

    const videoEl = $('previewVideo');
    const canvasEl = $('previewCanvas');

    if (!previewInstance) {
      previewInstance = new AlphaMp4WebGLPreview(canvasEl, videoEl, (errMsg) => {
        showPreviewFallback(errMsg);
      });

      videoEl.addEventListener('error', () => {
        if (!currentPreviewItem) return;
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
    if (previewInstance) {
      previewInstance.stop();
    }
    currentPreviewItem = null;
    $('previewModal').classList.add('hidden');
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
        '选择透明 MP4 导出目录',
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

    isExporting = true;
    activeCancelToken = exporter.createCancelToken();
    $('btnExport').classList.add('hidden');
    $('btnCancel').classList.remove('hidden');
    $('progressBox').classList.remove('hidden');
    $('progressBarFill').style.width = '0%';
    $('progressPercentText').textContent = '0%';
    $('progressPhaseBadge').textContent = '准备中';
    $('progressDetailText').textContent = '正在初始化导出任务...';

    try {
      const { results } = await exporter.runExportPipeline({
        comps,
        projectPath: aeContext.projectPath,
        state,
        presets,
        ffmpegPath: ffmpegInfo.path,
        cancelToken: activeCancelToken,
        renderCompInAE: (opts) => {
          const payload = JSON.stringify(JSON.stringify(opts));
          return evalScriptAsync(`AlphaMP4Host.renderCompToPngSequence(${payload})`);
        },
        onProgress: (info) => {
          const phaseLabel = info.phase === 'ae-render' ? 'AE 渲染' : 'FFmpeg 转码';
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
      $('progressDetailText').textContent = `成功导出 ${results.length} 个透明 MP4 文件`;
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

  function bindEvents() {
    $('btnRefreshComp').addEventListener('click', refreshAEContext);

    $('btnFfmpegStatus').addEventListener('click', () => {
      const body = $('advancedBody');
      const header = $('btnToggleAdvanced');
      if (body.classList.contains('hidden')) {
        body.classList.remove('hidden');
        header.setAttribute('aria-expanded', 'true');
      }
      $('inputFfmpegPath').focus();
    });

    $('batchToggleWrap').addEventListener('click', (e) => {
      const btn = e.target.closest('.mini-seg-btn');
      if (!btn) return;
      targetMode = btn.dataset.targetMode;
      renderCompCard();
    });

    $('sceneModeGroup').addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn) return;
      state.sceneMode = btn.dataset.scene;
      if (state.sceneMode !== 'both') {
        editingScene = state.sceneMode;
      }
      configMod.saveState(state);
      renderSceneControls();
    });

    $('dualEditTabs').addEventListener('click', (e) => {
      const btn = e.target.closest('.dual-tab');
      if (!btn) return;
      editingScene = btn.dataset.editScene;
      renderSceneControls();
    });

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
      // Sync CRF with current quality tier for the newly selected codec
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

    $('timeSpanGroup').addEventListener('click', (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn) return;
      state.timeSpanMode = btn.dataset.span;
      configMod.saveState(state);
      syncFormFromState();
      renderCompCard();
    });

    $('chkIncludeAudio').addEventListener('change', (e) => {
      state.includeAudio = e.target.checked;
      configMod.saveState(state);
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

    // Advanced fields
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

    $('btnResetScenePreset').addEventListener('click', () => {
      configMod.resetSceneToPreset(state, presets, editingScene);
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
      if (currentPreviewItem) revealInFileManager(currentPreviewItem.outputPath);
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
})();
