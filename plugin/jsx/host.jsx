/*
 * Alpha MP4 Exporter - After Effects ExtendScript Host (ES3 compatible)
 * Supports both built-in Alpha Output Module templates (ProRes 4444 / Lossless with Alpha)
 * and PNG/TIFF image sequences across English and Chinese AE versions.
 */

var AlphaMP4Host = (function () {
  var JSONUtil = {
    escapeStr: function (s) {
      var str = String(s);
      var out = '"';
      for (var i = 0; i < str.length; i++) {
        var c = str.charAt(i);
        var code = str.charCodeAt(i);
        if (c === '"') out += '\\"';
        else if (c === '\\') out += '\\\\';
        else if (c === '\b') out += '\\b';
        else if (c === '\f') out += '\\f';
        else if (c === '\n') out += '\\n';
        else if (c === '\r') out += '\\r';
        else if (c === '\t') out += '\\t';
        else if (code < 32) {
          var hex = code.toString(16);
          while (hex.length < 4) hex = '0' + hex;
          out += '\\u' + hex;
        } else {
          out += c;
        }
      }
      return out + '"';
    },

    stringify: function (val) {
      if (val === null || val === undefined) return 'null';
      var t = typeof val;
      if (t === 'number') return isFinite(val) ? String(val) : 'null';
      if (t === 'boolean') return val ? 'true' : 'false';
      if (t === 'string') return JSONUtil.escapeStr(val);
      if (val instanceof Array) {
        var arr = [];
        for (var i = 0; i < val.length; i++) {
          arr.push(JSONUtil.stringify(val[i]));
        }
        return '[' + arr.join(',') + ']';
      }
      if (t === 'object') {
        var pairs = [];
        for (var k in val) {
          if (val.hasOwnProperty(k) && val[k] !== undefined && typeof val[k] !== 'function') {
            pairs.push(JSONUtil.escapeStr(k) + ':' + JSONUtil.stringify(val[k]));
          }
        }
        return '{' + pairs.join(',') + '}';
      }
      return 'null';
    },

    parse: function (str) {
      if (typeof JSON !== 'undefined' && JSON.parse) {
        return JSON.parse(str);
      }
      return eval('(' + str + ')');
    }
  };

  function serializeComp(comp) {
    if (!comp || !(comp instanceof CompItem)) return null;
    var hasAudio = false;
    try {
      for (var i = 1; i <= comp.numLayers; i++) {
        var layer = comp.layer(i);
        if (layer.hasAudio && layer.audioEnabled) {
          hasAudio = true;
          break;
        }
      }
    } catch (e) {
      hasAudio = false;
    }

    var fps = comp.frameRate || 30;
    var totalFrames = Math.max(1, Math.round(comp.duration * fps));
    var currentFrame = Math.max(0, Math.min(totalFrames - 1, Math.round(comp.time * fps)));
    var workAreaStartFrame = Math.max(0, Math.round(comp.workAreaStart * fps));
    var workAreaEndFrame = Math.max(
      workAreaStartFrame,
      Math.min(totalFrames - 1, Math.round((comp.workAreaStart + comp.workAreaDuration) * fps) - 1)
    );

    return {
      id: comp.id,
      name: comp.name,
      width: comp.width,
      height: comp.height,
      pixelAspect: comp.pixelAspect,
      frameRate: fps,
      duration: comp.duration,
      currentTime: comp.time,
      currentFrame: currentFrame,
      totalFrames: totalFrames,
      workAreaStart: comp.workAreaStart,
      workAreaDuration: comp.workAreaDuration,
      workAreaStartFrame: workAreaStartFrame,
      workAreaEndFrame: workAreaEndFrame,
      hasAudio: hasAudio
    };
  }

  function findCompById(compId) {
    if (!app.project) return null;
    for (var i = 1; i <= app.project.numItems; i++) {
      var item = app.project.item(i);
      if (item instanceof CompItem && item.id === compId) {
        return item;
      }
    }
    return null;
  }

  function getContext() {
    try {
      if (!app.project) {
        return JSONUtil.stringify({
          ok: false,
          error: '未检测到打开的 After Effects 工程'
        });
      }

      var projectPath = '';
      var projectName = '';
      if (app.project.file) {
        projectPath = app.project.file.fsName;
        projectName = app.project.file.name;
      }

      var activeComp = null;
      if (app.project.activeItem && app.project.activeItem instanceof CompItem) {
        activeComp = serializeComp(app.project.activeItem);
      }

      var selectedComps = [];
      var sel = app.project.selection;
      if (sel && sel.length) {
        for (var i = 0; i < sel.length; i++) {
          if (sel[i] instanceof CompItem) {
            selectedComps.push(serializeComp(sel[i]));
          }
        }
      }

      return JSONUtil.stringify({
        ok: true,
        projectPath: projectPath,
        projectName: projectName,
        appVersion: app.version,
        locale: app.isoLanguage || '',
        activeComp: activeComp,
        selectedComps: selectedComps
      });
    } catch (err) {
      return JSONUtil.stringify({
        ok: false,
        error: '获取 AE 工程上下文失败: ' + err.toString()
      });
    }
  }

  function trySetOmSetting(om, key, val) {
    try {
      var obj = {};
      obj[key] = val;
      om.setSettings(obj);
      return true;
    } catch (e) {
      return false;
    }
  }

  function trySetAnyKeyVal(om, keys, values) {
    for (var i = 0; i < keys.length; i++) {
      for (var j = 0; j < values.length; j++) {
        if (trySetOmSetting(om, keys[i], values[j])) {
          return true;
        }
      }
    }
    return false;
  }

  function getOmSettingsSafe(om) {
    try {
      return om.getSettings(GetSettingsFormat.STRING_SETTABLE) || {};
    } catch (e) {
      return {};
    }
  }

  function readFormatString(settings) {
    if (!settings) return '';
    if (settings['Format']) return String(settings['Format']);
    if (settings['格式']) return String(settings['格式']);
    for (var k in settings) {
      if (settings.hasOwnProperty(k) && /format|格式/i.test(k)) {
        return String(settings[k]);
      }
    }
    return '';
  }

  function detectFormatInfo(formatStr, templateName) {
    var combined = (String(formatStr || '') + ' ' + String(templateName || '')).toLowerCase();
    if (combined.indexOf('png') >= 0) {
      return { mode: 'sequence', ext: 'png' };
    }
    if (combined.indexOf('tiff') >= 0 || combined.indexOf('tif') >= 0) {
      return { mode: 'sequence', ext: 'tif' };
    }
    if (combined.indexOf('targa') >= 0 || combined.indexOf('tga') >= 0) {
      return { mode: 'sequence', ext: 'tga' };
    }
    if (combined.indexOf('openexr') >= 0 || combined.indexOf('exr') >= 0) {
      return { mode: 'sequence', ext: 'exr' };
    }
    if (combined.indexOf('photoshop') >= 0 || combined.indexOf('psd') >= 0) {
      return { mode: 'sequence', ext: 'psd' };
    }
    if (combined.indexOf('sequence') >= 0 || combined.indexOf('序列') >= 0) {
      return { mode: 'sequence', ext: 'png' };
    }
    if (combined.indexOf('avi') >= 0) {
      return { mode: 'video', ext: 'avi' };
    }
    return { mode: 'video', ext: 'mov' };
  }

  /**
   * Pick all candidate built-in Alpha Output Module templates sorted by priority
   * across English & Chinese AE versions.
   * AE 2023+ ships with "High Quality with Alpha" / "具有 Alpha 的高品质" / "带 Alpha 的高质量" (Apple ProRes 4444).
   * AE 2019-2022 ships with "Lossless with Alpha" / "使用 Alpha 无损耗" / "带 Alpha 的无损".
   */
  function pickBestAlphaTemplate(om) {
    var templates = om.templates || [];
    var visible = [];
    for (var i = 0; i < templates.length; i++) {
      var name = String(templates[i]);
      if (name.indexOf('_HIDDEN') === 0) continue;
      visible.push(name);
    }

    var rules = [
      // Priority 1: Built-in High Quality with Alpha (ProRes 4444, super fast & Straight Alpha)
      /high\s*quality.*alpha|alpha.*high\s*quality|(高质量|高品质).*alpha|alpha.*(高质量|高品质)/i,
      // Priority 2: ProRes 4444 templates
      /prores\s*4444/i,
      // Priority 3: Built-in Lossless with Alpha (Animation / ProRes 4444)
      /lossless.*alpha|alpha.*lossless|(无损|无损耗).*alpha|alpha.*(无损|无损耗)/i,
      // Priority 4: PNG Sequence with Alpha
      /png.*alpha|alpha.*png/i,
      // Priority 5: TIFF Sequence with Alpha
      /tiff?.*alpha|alpha.*tiff?/i,
      // Priority 6: Any visible template mentioning Alpha (excluding Alpha-only matte templates)
      /alpha/i
    ];

    var candidates = [];
    var seen = {};

    for (var r = 0; r < rules.length; r++) {
      for (var j = 0; j < visible.length; j++) {
        var tName = visible[j];
        if (seen[tName]) continue;
        // Skip "Alpha Only" templates that omit RGB
        if (/alpha\s*only|仅\s*alpha/i.test(tName)) continue;
        if (rules[r].test(tName)) {
          seen[tName] = true;
          candidates.push(tName);
        }
      }
    }

    return {
      found: candidates.length > 0,
      name: candidates.length > 0 ? candidates[0] : '',
      candidates: candidates,
      allVisible: visible
    };
  }

  function enforceStraightAlphaAndAudio(om, includeAudio) {
    // Enforce RGB + Alpha channels & Straight (Unmatted) color to avoid dark halos
    trySetAnyKeyVal(om, ['Channels', '通道'], ['RGB + Alpha', 'RGB+Alpha']);
    trySetAnyKeyVal(
      om,
      ['Color', '颜色'],
      ['Straight (Unmatted)', '直通(无杂边)', '直接(无杂边)', '直通（无杂边）', '直接（无杂边）']
    );
    trySetAnyKeyVal(om, ['Depth', '深度'], ['Millions of Colors+', '数百万种颜色+', '百万种颜色+']);

    if (includeAudio) {
      trySetAnyKeyVal(
        om,
        ['Output Audio', '输出音频'],
        ['On', 'Auto', '2', '开', '自动', '音频输出自动']
      );
    } else {
      trySetAnyKeyVal(
        om,
        ['Output Audio', '输出音频'],
        ['Off', '0', '关', '音频输出关']
      );
    }
  }

  function configureAlphaOutputModule(om, includeAudio) {
    // Strategy 1: Try all candidate Alpha Output Module templates in priority order
    var pick = pickBestAlphaTemplate(om);
    var errors = [];
    var candidates = pick.candidates || (pick.found ? [pick.name] : []);

    for (var c = 0; c < candidates.length; c++) {
      var tplName = candidates[c];
      try {
        om.applyTemplate(tplName);
        enforceStraightAlphaAndAudio(om, includeAudio);
        var cur = getOmSettingsSafe(om);
        var fmtStr = readFormatString(cur);
        var info = detectFormatInfo(fmtStr, tplName);
        return {
          ok: true,
          strategy: 'template',
          templateName: tplName,
          formatStr: fmtStr,
          mode: info.mode,
          ext: info.ext
        };
      } catch (tplErr) {
        errors.push(tplName + ': ' + tplErr.toString());
      }
    }

    // Strategy 2: Directly set Format to PNG Sequence / QuickTime / TIFF Sequence
    var formatOk = trySetAnyKeyVal(
      om,
      ['Format', '格式'],
      ['PNG Sequence', 'PNG 序列', 'PNG序列', 'QuickTime', 'TIFF Sequence', 'TIFF 序列', 'TIFF序列']
    );

    if (formatOk) {
      enforceStraightAlphaAndAudio(om, includeAudio);
      var cur2 = getOmSettingsSafe(om);
      var fmtStr2 = readFormatString(cur2);
      var info2 = detectFormatInfo(fmtStr2, '');
      return {
        ok: true,
        strategy: 'setSettings',
        templateName: '',
        formatStr: fmtStr2,
        mode: info2.mode,
        ext: info2.ext
      };
    }

    return {
      ok: false,
      templates: pick.allVisible,
      triedCandidates: candidates,
      errors: errors,
      currentSettings: getOmSettingsSafe(om)
    };
  }

  function configureWavOutputModule(om) {
    var ok = trySetAnyKeyVal(om, ['Format', '格式'], ['WAV', 'WAV Audio', 'WAV 音频']);
    if (!ok) return false;
    trySetAnyKeyVal(om, ['Output Audio', '输出音频'], ['On', 'Auto', '开', '自动']);
    return true;
  }

  function configureFrameRate(rqItem, compFps, targetFps) {
    if (!targetFps || targetFps <= 0 || Math.abs(targetFps - compFps) < 0.001) {
      return compFps;
    }

    var attempts = [
      { "Use comp's frame rate": false, 'Frame Rate': targetFps },
      { 'Frame Rate': targetFps },
      { '使用合成的帧速率': false, '帧速率': targetFps },
      { '帧速率': targetFps }
    ];

    var applied = false;
    for (var i = 0; i < attempts.length; i++) {
      try {
        rqItem.setSettings(attempts[i]);
        applied = true;
        break;
      } catch (e) {}
    }

    if (applied) {
      try {
        var cur = rqItem.getSettings(GetSettingsFormat.NUMBER_SETTABLE);
        if (cur) {
          if (cur['Frame Rate'] && cur['Frame Rate'] > 0) {
            return Number(cur['Frame Rate']);
          }
          if (cur['帧速率'] && cur['帧速率'] > 0) {
            return Number(cur['帧速率']);
          }
        }
      } catch (e3) {}
      return targetFps;
    }

    return compFps;
  }

  function renderCompToTemp(optionsJson) {
    var rq = app.project ? app.project.renderQueue : null;
    if (!rq) {
      return JSONUtil.stringify({ ok: false, error: '无法访问 AE 渲染队列' });
    }

    var opts;
    try {
      opts = JSONUtil.parse(optionsJson);
    } catch (parseErr) {
      return JSONUtil.stringify({ ok: false, error: '参数解析失败: ' + parseErr.toString() });
    }

    var comp = opts.compId ? findCompById(opts.compId) : null;
    if (!comp && app.project.activeItem instanceof CompItem) {
      comp = app.project.activeItem;
    }
    if (!comp) {
      return JSONUtil.stringify({ ok: false, error: '未找到目标合成，请先在 AE 中打开或选中合成' });
    }

    var tempFolder = new Folder(opts.tempDir);
    if (!tempFolder.exists) {
      tempFolder.create();
    }

    var savedQueueStates = [];
    var rqItem = null;

    try {
      for (var i = 1; i <= rq.numItems; i++) {
        var existing = rq.item(i);
        if (existing.status === RQItemStatus.QUEUED) {
          savedQueueStates.push({ item: existing, render: existing.render });
          existing.render = false;
        }
      }

      rqItem = rq.items.add(comp);

      var startTime = 0;
      var duration = comp.duration;
      if (opts.timeSpanMode === 'workArea') {
        startTime = comp.workAreaStart;
        duration = comp.workAreaDuration;
      }
      rqItem.timeSpanStart = startTime;
      rqItem.timeSpanDuration = duration;

      var renderedFps = configureFrameRate(rqItem, comp.frameRate, Number(opts.targetFps) || 0);
      var compInfo = serializeComp(comp);
      var wantAudio = Boolean(opts.includeAudio && compInfo && compInfo.hasAudio);

      var omMain = rqItem.outputModule(1);
      var cfg = configureAlphaOutputModule(omMain, wantAudio);
      if (!cfg.ok) {
        var tplList = cfg.templates && cfg.templates.length ? cfg.templates.join(', ') : '(无)';
        var detailErr = cfg.errors && cfg.errors.length ? ' 模板应用失败详情: [' + cfg.errors.join(' | ') + ']。' : '';
        throw new Error(
          '无法配置带 Alpha 通道的输出模块。' +
            detailErr +
            ' 当前可用模板: [' +
            tplList +
            ']。请在 AE「编辑 -> 模板 -> 输出模块」中确保存在带 Alpha 的模板（如 High Quality with Alpha / 具有 Alpha 的高品质）。'
        );
      }

      var renderedFilePath = '';
      var audioPath = '';

      if (cfg.mode === 'sequence') {
        var seqFile = new File(tempFolder.fsName + '/frame_[#####].' + cfg.ext);
        omMain.file = seqFile;
        renderedFilePath = omMain.file ? omMain.file.fsName : seqFile.fsName;

        if (wantAudio) {
          try {
            var omAudio = rqItem.outputModules.add();
            if (configureWavOutputModule(omAudio)) {
              var wavFile = new File(tempFolder.fsName + '/audio.wav');
              omAudio.file = wavFile;
              audioPath = omAudio.file ? omAudio.file.fsName : wavFile.fsName;
            } else {
              omAudio.remove();
            }
          } catch (audioErr) {
            audioPath = '';
          }
        }
      } else {
        var vidFile = new File(tempFolder.fsName + '/intermediate.' + cfg.ext);
        omMain.file = vidFile;
        renderedFilePath = omMain.file ? omMain.file.fsName : vidFile.fsName;
      }

      rq.render();

      var status = rqItem.status;
      if (status === RQItemStatus.USER_STOPPED) {
        return JSONUtil.stringify({ ok: false, cancelled: true, error: '用户取消了 AE 渲染' });
      }
      if (status !== RQItemStatus.DONE) {
        return JSONUtil.stringify({
          ok: false,
          error: 'AE 渲染未正常完成 (status=' + String(status) + ')'
        });
      }

      var expectedFrames = Math.max(1, Math.round(duration * renderedFps));

      return JSONUtil.stringify({
        ok: true,
        compId: comp.id,
        compName: comp.name,
        width: comp.width,
        height: comp.height,
        compFps: comp.frameRate,
        renderedFps: renderedFps,
        duration: duration,
        expectedFrames: expectedFrames,
        inputMode: cfg.mode,
        ext: cfg.ext,
        templateName: cfg.templateName,
        renderedFilePath: renderedFilePath,
        tempDir: tempFolder.fsName,
        audioPath: audioPath
      });
    } catch (err) {
      return JSONUtil.stringify({
        ok: false,
        error: 'AE 渲染阶段异常: ' + err.toString()
      });
    } finally {
      try {
        if (rqItem) {
          rqItem.remove();
        }
      } catch (cleanupErr) {}

      for (var j = 0; j < savedQueueStates.length; j++) {
        try {
          if (savedQueueStates[j].item && savedQueueStates[j].item.status === RQItemStatus.QUEUED) {
            savedQueueStates[j].item.render = savedQueueStates[j].render;
          }
        } catch (restoreErr) {}
      }
    }
  }

  function captureSingleFrame(optionsJson) {
    var opts;
    try {
      opts = JSONUtil.parse(optionsJson);
    } catch (parseErr) {
      return JSONUtil.stringify({ ok: false, error: '参数解析失败: ' + parseErr.toString() });
    }

    var comp = opts.compId ? findCompById(opts.compId) : null;
    if (!comp && app.project && app.project.activeItem instanceof CompItem) {
      comp = app.project.activeItem;
    }
    if (!comp) {
      return JSONUtil.stringify({ ok: false, error: '未找到目标合成，请先在 AE 中打开或选中合成' });
    }

    var fps = comp.frameRate || 30;
    var frameDur = 1 / fps;
    var maxTime = Math.max(0, comp.duration - frameDur);
    var targetTime = comp.time;
    var frameMode = opts.frameMode || 'current';
    var spanMode = opts.timeSpanMode || 'workArea';

    if (frameMode === 'first') {
      targetTime = spanMode === 'workArea' ? comp.workAreaStart : 0;
    } else if (frameMode === 'last') {
      var spanEnd = spanMode === 'workArea'
        ? (comp.workAreaStart + comp.workAreaDuration)
        : comp.duration;
      targetTime = Math.max(0, spanEnd - frameDur);
    } else if (frameMode === 'custom') {
      var reqFrame = Math.max(0, Math.round(Number(opts.customFrame) || 0));
      targetTime = reqFrame * frameDur;
    }

    if (targetTime < 0) targetTime = 0;
    if (targetTime > maxTime) targetTime = maxTime;

    var frameIndex = Math.max(0, Math.round(targetTime * fps));
    var outFile = new File(opts.outputPath);
    if (outFile.parent && !outFile.parent.exists) {
      outFile.parent.create();
    }
    if (outFile.exists) {
      try { outFile.remove(); } catch (rmErr) {}
    }

    var origRes = null;
    try {
      origRes = comp.resolutionFactor;
      comp.resolutionFactor = [1, 1];
    } catch (resErr) {
      origRes = null;
    }

    try {
      // Strategy 1: Native AE saveFrameToPng (instant, no Render Queue flash, full RGBA transparency)
      if (typeof comp.saveFrameToPng === 'function') {
        try {
          comp.saveFrameToPng(targetTime, outFile);
          // Poll briefly because saveFrameToPng writes asynchronously in newer AE builds.
          // Re-instantiate File each tick so ExtendScript never returns stale cached length.
          var waited = 0;
          var lastLen = -1;
          var stableTicks = 0;
          var latestProbe = outFile;
          while (waited < 6000) {
            latestProbe = new File(opts.outputPath);
            if (latestProbe.exists && latestProbe.length > 0) {
              if (latestProbe.length === lastLen) {
                stableTicks++;
                if (stableTicks >= 2) break;
              } else {
                lastLen = latestProbe.length;
                stableTicks = 0;
              }
            }
            $.sleep(50);
            waited += 50;
          }

          if (latestProbe.exists && latestProbe.length > 0) {
            return JSONUtil.stringify({
              ok: true,
              strategy: 'saveFrameToPng',
              outputPath: latestProbe.fsName,
              compId: comp.id,
              compName: comp.name,
              width: comp.width,
              height: comp.height,
              frameIndex: frameIndex,
              time: targetTime
            });
          }
        } catch (saveErr) {
          // Fall through to Strategy 2 (1-frame render queue fallback)
        }
      }

      // Strategy 2: Render Queue 1-frame fallback
      var rq = app.project ? app.project.renderQueue : null;
      if (!rq) {
        return JSONUtil.stringify({ ok: false, error: '无法通过 saveFrameToPng 或渲染队列导出单帧' });
      }

      var tempFolder = outFile.parent;
      var savedQueueStates = [];
      var rqItem = null;
      try {
        for (var i = 1; i <= rq.numItems; i++) {
          var existing = rq.item(i);
          if (existing.status === RQItemStatus.QUEUED) {
            savedQueueStates.push({ item: existing, render: existing.render });
            existing.render = false;
          }
        }

        rqItem = rq.items.add(comp);
        rqItem.timeSpanStart = targetTime;
        rqItem.timeSpanDuration = frameDur;

        var om = rqItem.outputModule(1);
        var cfg = configureAlphaOutputModule(om, false);
        if (!cfg.ok) {
          throw new Error('无法配置带 Alpha 的输出模块用于单帧渲染');
        }

        var fallbackFile = cfg.mode === 'sequence'
          ? new File(tempFolder.fsName + '/frame_[#####].' + cfg.ext)
          : new File(tempFolder.fsName + '/single_frame.' + cfg.ext);
        om.file = fallbackFile;

        rq.render();
        if (rqItem.status !== RQItemStatus.DONE) {
          throw new Error('单帧渲染未完成 (status=' + String(rqItem.status) + ')');
        }

        return JSONUtil.stringify({
          ok: true,
          strategy: 'renderQueue',
          inputMode: cfg.mode,
          ext: cfg.ext,
          tempDir: tempFolder.fsName,
          renderedFilePath: om.file ? om.file.fsName : fallbackFile.fsName,
          compId: comp.id,
          compName: comp.name,
          width: comp.width,
          height: comp.height,
          frameIndex: frameIndex,
          time: targetTime
        });
      } finally {
        try { if (rqItem) rqItem.remove(); } catch (e1) {}
        for (var j = 0; j < savedQueueStates.length; j++) {
          try {
            if (savedQueueStates[j].item && savedQueueStates[j].item.status === RQItemStatus.QUEUED) {
              savedQueueStates[j].item.render = savedQueueStates[j].render;
            }
          } catch (e2) {}
        }
      }
    } catch (err) {
      return JSONUtil.stringify({
        ok: false,
        error: '单帧导出异常: ' + err.toString()
      });
    } finally {
      if (origRes) {
        try { comp.resolutionFactor = origRes; } catch (restoreResErr) {}
      }
    }
  }

  function selectFolder(defaultPath) {
    try {
      var initial = defaultPath ? new Folder(defaultPath) : Folder.desktop;
      var chosen = initial.selectDlg('选择导出目录');
      if (!chosen) {
        return JSONUtil.stringify({ ok: false, cancelled: true });
      }
      return JSONUtil.stringify({ ok: true, path: chosen.fsName });
    } catch (err) {
      return JSONUtil.stringify({ ok: false, error: err.toString() });
    }
  }

  function checkEnvironment() {
    try {
      var res = {
        ok: true,
        appVersion: app.version || '',
        locale: app.isoLanguage || '',
        hasProject: Boolean(app.project),
        hasAlphaTemplate: false,
        matchedTemplate: '',
        templateCount: 0,
        status: 'checked'
      };

      if (!app.project || !app.project.renderQueue) {
        res.status = 'no-project';
        return JSONUtil.stringify(res);
      }

      var rq = app.project.renderQueue;
      var tempRqItem = null;
      var om = null;

      try {
        // Prefer an existing QUEUED item (editable); otherwise add a temporary probe item safely
        for (var q = 1; q <= rq.numItems; q++) {
          try {
            if (rq.item(q).status === RQItemStatus.QUEUED) {
              om = rq.item(q).outputModule(1);
              break;
            }
          } catch (qErr) {}
        }

        if (!om) {
          var probeComp = null;
          if (app.project.activeItem && app.project.activeItem instanceof CompItem) {
            probeComp = app.project.activeItem;
          } else {
            for (var i = 1; i <= app.project.numItems; i++) {
              if (app.project.item(i) instanceof CompItem) {
                probeComp = app.project.item(i);
                break;
              }
            }
          }
          if (probeComp) {
            tempRqItem = rq.items.add(probeComp);
            om = tempRqItem.outputModule(1);
          }
        }

        if (om) {
          var pick = pickBestAlphaTemplate(om);
          res.hasAlphaTemplate = pick.found;
          res.matchedTemplate = pick.name || '';
          res.candidateTemplates = pick.candidates || [];
          res.templateCount = pick.allVisible ? pick.allVisible.length : 0;
        } else {
          res.status = 'no-comp';
        }
      } finally {
        try {
          if (tempRqItem) tempRqItem.remove();
        } catch (cleanupErr) {}
      }

      return JSONUtil.stringify(res);
    } catch (err) {
      return JSONUtil.stringify({
        ok: false,
        error: 'AE 环境体检失败: ' + err.toString()
      });
    }
  }

  return {
    getContext: getContext,
    checkEnvironment: checkEnvironment,
    pickBestAlphaTemplate: pickBestAlphaTemplate,
    configureAlphaOutputModule: configureAlphaOutputModule,
    renderCompToTemp: renderCompToTemp,
    // Keep backwards-compatible alias
    renderCompToPngSequence: renderCompToTemp,
    captureSingleFrame: captureSingleFrame,
    selectFolder: selectFolder
  };
})();
