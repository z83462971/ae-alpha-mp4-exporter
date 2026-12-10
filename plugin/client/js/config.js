'use strict';

const fs = require('fs');
const path = require('path');

const STORAGE_KEY = 'ae_alpha_mp4_exporter_settings_v1';

function loadScenePresets(clientDir) {
  const presetsPath = path.join(clientDir, 'presets', 'scenes.json');
  const raw = fs.readFileSync(presetsPath, 'utf8');
  return JSON.parse(raw);
}

function createDefaultState(presets) {
  const h5 = presets.scenes.h5.defaults;
  const krn = presets.scenes.krn.defaults;

  return {
    sceneMode: 'h5', // 'h5' | 'krn' | 'both'
    fpsMode: 'comp', // 'comp' | '15' | '24' | '25' | '30' | '60' | 'custom'
    customFps: 30,
    scaleMode: 'percent', // 'percent' | 'custom'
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
    // Active scene settings (synced when switching between H5 & KRN, preserved separately per scene!)
    sceneConfigs: {
      h5: Object.assign({}, h5),
      krn: Object.assign({}, krn)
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
    return {
      sceneMode: ['h5', 'krn', 'both'].includes(saved.sceneMode) ? saved.sceneMode : defaults.sceneMode,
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
      sceneConfigs: {
        h5: Object.assign({}, defaults.sceneConfigs.h5, (saved.sceneConfigs && saved.sceneConfigs.h5) || {}),
        krn: Object.assign({}, defaults.sceneConfigs.krn, (saved.sceneConfigs && saved.sceneConfigs.krn) || {})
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
  loadScenePresets,
  createDefaultState,
  loadSavedState,
  saveState,
  resetSceneToPreset
};
