import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ACTION_POOL_KEYS,
  MOTION_ACTION_DEFINITIONS,
  getAllMotionActionIds,
  getActionIdsForPool,
  getMotionActionDefinition,
} from '../src/renderer/pet/action-definitions.js';

const STAND_IDLE = [
  'nod', 'shake_head', 'look_left', 'look_right', 'look_up', 'look_down',
  'ear_twitch_1', 'ear_twitch_2', 'happy', 'surprised', 'sad', 'cheer', 'hold_pig', 'play_game',
  'eat_chips', 'eat_two_chips', 'hello', 'drool', 'question', 'idea', 'thinking',
];
const SIT_IDLE = [
  'nod', 'shake_head', 'look_left', 'look_right', 'look_up', 'look_down',
  'ear_twitch_1', 'ear_twitch_2', 'hold_pig', 'play_game',
  'eat_chips', 'eat_two_chips', 'hello', 'drool', 'question', 'idea', 'thinking',
];
const CLICK_STAND = [
  'nod', 'shake_head', 'ear_twitch_1', 'ear_twitch_2', 'happy', 'surprised', 'sad', 'cheer',
  'hold_pig', 'play_game', 'eat_chips', 'eat_two_chips', 'hello', 'drool', 'question', 'idea', 'thinking',
];
const CLICK_SIT = [
  'nod', 'shake_head', 'ear_twitch_1', 'ear_twitch_2', 'hold_pig', 'play_game',
  'eat_chips', 'eat_two_chips', 'hello', 'drool', 'question', 'idea', 'thinking',
];

test('动作池保持既有成员和顺序', () => {
  assert.deepEqual(getActionIdsForPool(ACTION_POOL_KEYS.IDLE_STAND), STAND_IDLE);
  assert.deepEqual(getActionIdsForPool(ACTION_POOL_KEYS.IDLE_SIT), SIT_IDLE);
  assert.deepEqual(getActionIdsForPool(ACTION_POOL_KEYS.CLICK_STAND), CLICK_STAND);
  assert.deepEqual(getActionIdsForPool(ACTION_POOL_KEYS.CLICK_SIT), CLICK_SIT);
});

test('每个动作 ID 唯一且都能查询到定义', () => {
  const ids = getAllMotionActionIds();
  assert.equal(new Set(ids).size, ids.length);
  assert.equal(MOTION_ACTION_DEFINITIONS.length, 21);
  for (const id of ids) {
    assert.equal(getMotionActionDefinition(id)?.id, id);
  }
});

test('坐姿点击池是点击池与坐姿池的交集', () => {
  const click = new Set(getActionIdsForPool(ACTION_POOL_KEYS.CLICK_STAND));
  const sit = new Set(getActionIdsForPool(ACTION_POOL_KEYS.IDLE_SIT));
  const expected = [...click].filter((id) => sit.has(id));
  assert.deepEqual(getActionIdsForPool(ACTION_POOL_KEYS.CLICK_SIT), expected);
});

test('未知动作池和未知动作会明确失败', () => {
  assert.throws(() => getActionIdsForPool('unknown'), /Unknown action pool/);
  assert.equal(getMotionActionDefinition('not-an-action'), null);
});

test('model3.json、motions 磁盘文件与动作定义表一一对应且曲线元数据完整', () => {
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const modelDir = path.join(rootDir, 'model', 'daimeow');
  const motionsDir = path.join(modelDir, 'motions');
  const model3 = JSON.parse(fs.readFileSync(path.join(modelDir, 'daimeow.model3.json'), 'utf8'));
  const cdi3 = JSON.parse(fs.readFileSync(path.join(modelDir, 'daimeow.cdi3.json'), 'utf8'));
  const cdiParams = new Set(cdi3.Parameters.map((p) => p.Id));

  const registeredFiles = [];
  for (const list of Object.values(model3.FileReferences.Motions || {})) {
    for (const item of list) registeredFiles.push(path.basename(item.File));
  }
  const diskFiles = fs.readdirSync(motionsDir).filter((f) => f.endsWith('.motion3.json')).sort();
  assert.deepEqual([...registeredFiles].sort(), diskFiles);

  const registeredIds = registeredFiles.map((f) => f.replace(/\.motion3\.json$/, '')).sort();
  assert.deepEqual(registeredIds, [...getAllMotionActionIds()].sort());

  for (const file of diskFiles) {
    const motion = JSON.parse(fs.readFileSync(path.join(motionsDir, file), 'utf8'));
    const meta = motion.Meta || {};
    let segSum = 0;
    let pointSum = 0;
    for (const curve of motion.Curves || []) {
      assert.ok(cdiParams.has(curve.Id), `${file}: 未知参数 ${curve.Id}`);
      const s = curve.Segments || [];
      const n = (s.length - 2) / 3;
      assert.ok(Number.isInteger(n) && n >= 1, `${file}/${curve.Id}: Segments 长度异常`);
      segSum += n;
      pointSum += n + 1;
      const lastT = s[s.length - 2];
      assert.ok(Math.abs(lastT - meta.Duration) <= 1e-4, `${file}/${curve.Id}: 末点时间与 Duration 不一致`);
    }
    assert.equal(meta.CurveCount, (motion.Curves || []).length, `${file}: CurveCount 不一致`);
    assert.equal(meta.TotalSegmentCount, segSum, `${file}: TotalSegmentCount 不一致`);
    assert.equal(meta.TotalPointCount, pointSum, `${file}: TotalPointCount 不一致`);
  }
});