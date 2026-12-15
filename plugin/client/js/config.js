'use strict';

const fs = require('fs');
const path = require('path');

const STORAGE_KEY = 'ae_alpha_mp4_exporter_settings_v1';
const VALID_SCENES = ['h5', 'krn', 'webp', 'pngseq'];

function loadScenePresets(clientDir) {
  const presetsPath = path.join(clientDir, 'presets', 'scenes.json');
  const raw = fs.readFileSync(presetsPath, 'utf8');
  return JSON.parse(raw);
}

function normalizeSelectedScenes(rawScenes, legacySceneMode) {
  if (Array.isArray(rawScenes)) {
    const filtered = [];
    for (const id of VALID_SCENES) {
      if (rawScenes.includes(id)) filtered.push(id);
    }
    if (filtered.length > 0) return filtered;
  }
  if (legacySceneMode === 'both') return ['h5', 'krn'];
  if (legacySceneMode === 'krn') return ['krn'];
  if (legacySceneMode === 'webp') return ['webp'];
  if (legacySceneMode === 'pngseq') return ['pngseq'];
  return ['h5'];
}

function createDefaultState(presets) {
  const h5 = presets.scenes.h5.defaults;
  const krn = presets.scenes.krn.defaults;
  const webp = presets.scenes.webp.defaults;
  const pngseq = presets.scenes.pngseq.defaults;

  return {
    selectedScenes: ['h5'], // multi-select subset of ['h5', 'krn', 'webp', 'pngseq']
    sceneMode: 'h5', // legacy mirror for backward compatibility
    outputPrefix: '', // global custom filename prefix (blank = comp name)
    fpsMode: 'comp', // MP4 global FPS: 'comp' | '15' | '24' | '25' | '30' | '60' | 'custom'
    customFps: 30,
    scaleMode: 'percent', // MP4 global scale: 'percent' | 'custom'
    scalePercent: 100,
    customWidth: '',
    customHeight: '',
    timeSpanMode: 'workArea', // 'workArea' | 'fullComp'
    includeAudio: false,
    outputDir: '',
    conflictStrategy: 'increment', // 'increment' | 'overwrite'
    customFfmpegPath: '',
    updateMirrorPrefix: '',
    lastUpdateCheckAt: 0,
    skippedUpdateVersion: '',
    singleFrame: {
      frameMode: 'current', // 'current' | 'first' | 'last' | 'custom'
      customFrame: 0,
      format: 'png', // 'png' | 'webp'
      scaleMultiplier: 1, // 1 | 0.75 | 0.5
      webpQuality: 85
    },
    // Per-scene settings preserved independently across H5, KRN, WebP, and PNG Sequence
    sceneConfigs: {
      h5: Object.assign({}, h5),
      krn: Object.assign({}, krn),
      webp: Object.assign({}, webp),
      pngseq: Object.assign({}, pngseq)
    }
  };
}

function loadSavedState(presets) {
  const defaults = createDefaultState(presets);
  if (typeof window === 'undefined' || !window.localStorage) {
    return defaults;
  }
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaults;
    const saved = JSON.parse(raw);
    const selectedScenes = normalizeSelectedScenes(saved.selectedScenes, saved.sceneMode);
    const savedSf = saved.singleFrame || {};

    return {
      selectedScenes,
      sceneMode: selectedScenes.length === 2 && selectedScenes.includes('h5') && selectedScenes.includes('krn')
        ? 'both'
        : selectedScenes[0],
      outputPrefix: typeof saved.outputPrefix === 'string' ? saved.outputPrefix : '',
      fpsMode: saved.fpsMode || defaults.fpsMode,
      customFps: Number(saved.customFps) || defaults.customFps,
      scaleMode: saved.scaleMode === 'custom' ? 'custom' : 'percent',
      scalePercent: Number(saved.scalePercent) || 100,
      customWidth: saved.customWidth != null ? String(saved.customWidth) : '',
      customHeight: saved.customHeight != null ? String(saved.customHeight) : '',
      timeSpanMode: saved.timeSpanMode === 'fullComp' ? 'fullComp' : 'workArea',
      includeAudio: Boolean(saved.includeAudio),
      outputDir: typeof saved.outputDir === 'string' ? saved.outputDir : '',
      conflictStrategy: saved.conflictStrategy === 'overwrite' ? 'overwrite' : 'increment',
      customFfmpegPath: typeof saved.customFfmpegPath === 'string' ? saved.customFfmpegPath : '',
      updateMirrorPrefix: typeof saved.updateMirrorPrefix === 'string' ? saved.updateMirrorPrefix : '',
      lastUpdateCheckAt: Number(saved.lastUpdateCheckAt) || 0,
      skippedUpdateVersion: typeof saved.skippedUpdateVersion === 'string' ? saved.skippedUpdateVersion : '',
      singleFrame: {
        frameMode: ['current', 'first', 'last', 'custom'].includes(savedSf.frameMode)
          ? savedSf.frameMode
          : defaults.singleFrame.frameMode,
        customFrame: Math.max(0, Math.round(Number(savedSf.customFrame) || 0)),
        format: savedSf.format === 'webp' ? 'webp' : 'png',
        scaleMultiplier: [1, 0.75, 0.5].includes(Number(savedSf.scaleMultiplier))
          ? Number(savedSf.scaleMultiplier)
          : 1,
        webpQuality: Math.max(1, Math.min(100, Number(savedSf.webpQuality) || 85))
      },
      sceneConfigs: {
        h5: Object.assign({}, defaults.sceneConfigs.h5, (saved.sceneConfigs && saved.sceneConfigs.h5) || {}),
        krn: Object.assign({}, defaults.sceneConfigs.krn, (saved.sceneConfigs && saved.sceneConfigs.krn) || {}),
        webp: Object.assign({}, defaults.sceneConfigs.webp, (saved.sceneConfigs && saved.sceneConfigs.webp) || {}),
        pngseq: Object.assign({}, defaults.sceneConfigs.pngseq, (saved.sceneConfigs && saved.sceneConfigs.pngseq) || {})
      }
    };
  } catch (e) {
    return defaults;
  }
}

function saveState(state) {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (e) {
    // Ignore storage quota errors
  }
}

function resetSceneToPreset(state, presets, sceneId) {
  if (presets.scenes[sceneId]) {
    state.sceneConfigs[sceneId] = Object.assign({}, presets.scenes[sceneId].defaults);
  }
  return state;
}

module.exports = {
  STORAGE_KEY,
  VALID_SCENES,
  loadScenePresets,
  normalizeSelectedScenes,
  createDefaultState,
  loadSavedState,
  saveState,
  resetSceneToPreset
};
