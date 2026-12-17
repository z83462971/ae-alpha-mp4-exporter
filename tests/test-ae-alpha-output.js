'use strict';

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const jsx = fs.readFileSync(path.join(__dirname, '../plugin/jsx/host.jsx'), 'utf8');

function fixture(templates) {
  function CompItem() {}
  const comp = Object.assign(new CompItem(), {
    id: 1, name: 'Alpha sample', numLayers: 0, frameRate: 25,
    duration: 1, time: 0, workAreaStart: 0, workAreaDuration: 1
  });
  function File(name) {
    this.fsName = name;
    this.name = name.split('/').pop();
  }
  function Folder(name) { this.fsName = name; this.exists = true; }
  const attempted = [];
  let generation = 0, profile, outputFile, activeItem, renders = 0, removes = 0;
  const rq = {
    numItems: 0,
    items: {
      add() {
        profile = null;
        outputFile = null;
        activeItem = {
          outputModule() {
            const valid = generation;
            function check() { assert.strictEqual(valid, generation, 'stale OutputModule'); }
            return {
              templates: Object.keys(templates),
              applyTemplate(name) {
                check();
                attempted.push(name);
                profile = templates[name];
                if (profile.fail) throw new Error('template cannot be applied');
                generation++;
              },
              getSettings(kind) {
                check();
                assert.strictEqual(kind, 'STRING');
                return profile.settings;
              },
              setSettings(values) {
                check();
                assert.deepStrictEqual(Object.keys(values), ['Output Audio']);
                generation++;
              },
              get file() { check(); return outputFile; },
              set file(value) { check(); outputFile = value; }
            };
          },
          remove() { removes++; }
        };
        return activeItem;
      }
    },
    render() {
      renders++;
      assert(outputFile, 'render requires an output file');
      activeItem.status = 'DONE';
    }
  };
  const context = vm.createContext({
    app: { version: '26.0', isoLanguage: 'zh_CN', project: { activeItem: comp, renderQueue: rq } },
    CompItem, File, Folder, GetSettingsFormat: { STRING: 'STRING' }, RQItemStatus: { DONE: 'DONE' }
  });
  vm.runInContext(jsx, context);
  return {
    attempted, renders: () => renders, removes: () => removes,
    export: () => JSON.parse(context.AlphaMP4Host.renderCompToTemp(JSON.stringify({ tempDir: '/tmp/probe' }))),
    preflight: () => JSON.parse(context.AlphaMP4Host.checkEnvironment())
  };
}
const mov = { settings: { Format: 'QuickTime', Channels: 'RGB + Alpha' } };
const tiff = { settings: { 格式: 'TIFF 序列', 通道: 'RGB ＋ Alpha' } };

{
  const ae = fixture({ '仅 Alpha': mov, '使用 Alpha 无损': mov, '具有 Alpha 的高品质': mov });
  const r = ae.export();
  assert.strictEqual(r.templateName, '具有 Alpha 的高品质');
  assert.strictEqual(r.renderedFilePath, '/tmp/probe/intermediate.mov');
  assert.deepStrictEqual(ae.attempted, ['具有 Alpha 的高品质']);
  assert.strictEqual(ae.renders(), 1);
}
{
  const ae = fixture({
    '具有 Alpha 的高品质': { fail: true },
    '使用 Alpha 无损': { settings: { Format: 'QuickTime', Channels: 'RGB' } },
    '带有 Alpha 的 TIFF 序列': tiff
  });
  const pre = ae.preflight();
  assert.strictEqual(pre.matchedTemplate, '带有 Alpha 的 TIFF 序列');
  assert.strictEqual(ae.renders(), 0);
  const r = ae.export();
  assert.strictEqual(r.inputMode, 'sequence');
  assert.strictEqual(r.renderedFilePath, '/tmp/probe/frame_[#####].tif');
  assert.strictEqual(ae.removes(), 2);
}
{
  const ae = fixture({ 'Alpha Only': mov, 'High Quality with Alpha': mov });
  assert.strictEqual(ae.export().templateName, 'High Quality with Alpha');
}
{
  const ae = fixture({
    '仅 Alpha': mov,
    'High Quality with Alpha': { settings: { Format: 'QuickTime', Channels: 'Alpha' } }
  });
  assert.strictEqual(ae.preflight().hasAlphaTemplate, false);
  assert.match(ae.export().error, /未确认 RGB \+ Alpha/);
  assert.strictEqual(ae.renders(), 0);
  assert.deepStrictEqual(ae.attempted, ['High Quality with Alpha', 'High Quality with Alpha']);
}
console.log('AE alpha output host regression tests passed');
