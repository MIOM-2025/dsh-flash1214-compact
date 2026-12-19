import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from '../lib/core.js';

test('defaults match the 25% soft target and the 1214 model limit', () => {
  const opts = core.resolveOptions(undefined);
  assert.equal(opts.enabled, true);
  assert.equal(opts.restrictModels, true);
  assert.deepEqual(opts.models, ['deepseek-flash']);
  assert.equal(opts.thresholdRatio, 0.25);
  assert.equal(opts.maxSummaryChars, 12000);
});

test('invalid ratio falls back and models are normalized', () => {
  const opts = core.resolveOptions({ thresholdRatio: 2, models: [' DeepSeek-Flash ', '', 'deepseek-flash'] });
  assert.equal(opts.thresholdRatio, 0.25);
  assert.deepEqual(opts.models, ['deepseek-flash']);
});

test('model gate defaults to deepseek-flash and can be unlocked', () => {
  const opts = core.resolveOptions(undefined);
  assert.equal(core.modelEligible({ provider: 'deepseek-account', model: 'deepseek-flash' }, opts), true);
  assert.equal(core.modelEligible({ provider: 'deepseek-account', model: 'deepseek-pro' }, opts), false);
  assert.equal(core.modelEligible(undefined, opts), false);
  const open = core.resolveOptions({ restrictModels: false });
  assert.equal(core.modelEligible({ model: 'anything' }, open), true);
  const wild = core.resolveOptions({ models: ['deepseek-*'] });
  assert.equal(core.modelEligible({ model: 'deepseek-v4.1-flash-1214' }, wild), true);
});

test('session files are safe and deterministic', () => {
  assert.equal(core.sessionFileBase('session-abc'), 'session-abc');
  const a = core.sessionFileBase('a/b:c');
  assert.equal(a, core.sessionFileBase('a/b:c'));
  assert.match(a, /^[A-Za-z0-9._-]+$/);
  assert.notEqual(core.sessionFileBase('a/b'), core.sessionFileBase('a_b'));
});

test('parseCommand', () => {
  assert.equal(core.parseCommand(''), 'status');
  assert.equal(core.parseCommand(' on '), 'on');
  assert.equal(core.parseCommand('OFF'), 'off');
  assert.equal(core.parseCommand('status'), 'status');
  assert.equal(core.parseCommand('wat'), 'help');
});

test('selectCompactionSpan compresses old turns and keeps the latest assistant message', () => {
  const nodes = [
    { seq: 0, type: 'system/message' },
    { seq: 1, type: 'user/message' },
    { seq: 2, type: 'assistant/message' },
    { seq: 3, type: 'tool/result' },
    { seq: 4, type: 'assistant/message' },
  ];
  assert.deepEqual(core.selectCompactionSpan(nodes), { startIdx: 1, endIdx: 3, startSeq: 1, endSeq: 3 });
});

test('selectCompactionSpan starts after the last frozen checkpoint', () => {
  const nodes = [
    { seq: 10, type: 'system/message' },
    { seq: 11, type: 'user/message', isCheckpoint: true },
    { seq: 12, type: 'assistant/message' },
    { seq: 13, type: 'tool/result' },
    { seq: 14, type: 'user/message' },
    { seq: 15, type: 'assistant/message' },
    { seq: 16, type: 'tool/result' },
    { seq: 17, type: 'assistant/message' },
  ];
  assert.deepEqual(core.selectCompactionSpan(nodes), { startIdx: 2, endIdx: 6, startSeq: 12, endSeq: 16 });
});

test('selectCompactionSpan returns null when nothing remains to compress', () => {
  assert.equal(core.selectCompactionSpan([{ seq: 0, type: 'system/message' }, { seq: 1, type: 'assistant/message' }]), null);
  assert.equal(core.selectCompactionSpan([{ seq: 0, type: 'system/message' }, { seq: 1, type: 'user/message', isCheckpoint: true }, { seq: 2, type: 'assistant/message' }]), null);
});

test('checkpoint text carries the step, memory path and summary', () => {
  const text = core.buildCheckpointText('目标：修好 X\n下一步：验证 Y', { step: 7, memoryPath: '/tmp/m.md' });
  assert.match(text, /step 7/);
  assert.match(text, /\/tmp\/m\.md/);
  assert.match(text, /下一步：验证 Y/);
});

test('memory files accumulate with a header once', () => {
  const head = core.memoryHeader('session-1', '2026-12-18T00:00:00.000Z');
  assert.match(head, /# Flash 1214 长期记忆/);
  assert.match(head, /session-1/);
  const block = core.memoryBlock('摘要 A', { now: '2026-12-18T00:01:00.000Z', step: 3 });
  assert.match(block, /摘要 A/);
  assert.match(block, /step 3/);
});

test('context text states the soft target and AI-owned decisions', () => {
  const text = core.buildContextText({ memoryPath: '/tmp/a.md', thresholdRatio: 0.25 });
  assert.match(text, /25%/);
  assert.match(text, /软目标，不是硬上限/);
  assert.match(text, /由你判断/);
});

test('plugin reminders are not counted as new work', () => {
  const entries = [
    { seq: 1, type: 'user/message', sourceKind: 'user' },
    { seq: 2, type: 'assistant/message', toolCalls: ['bash'] },
    { seq: 3, type: 'user/message', sourceKind: 'flash1214-compact' },
    { seq: 4, type: 'user/message', sourceKind: 'flash1214-compact', isCheckpoint: true },
    { seq: 5, type: 'assistant/message', toolCalls: ['run_code'] },
    { seq: 6, type: 'user/message', sourceKind: 'flash1214-compact' },
    { seq: 7, type: 'user/message', sourceKind: 'runtime-context' },
    { seq: 8, type: 'user/message', sourceKind: 'skill-catalog' },
    { seq: 9, type: 'assistant/message', toolCalls: [] },
  ];
  const work = core.analyzeWorkAfterCheckpoint(entries);
  assert.equal(work.hasOtherToolCall, true);
  assert.equal(work.hasUser, false);
  assert.equal(work.workKey, '5:tool');
  const same = core.analyzeWorkAfterCheckpoint(entries.concat([
    { seq: 10, type: 'user/message', sourceKind: 'flash1214-compact' },
    { seq: 11, type: 'user/message', sourceKind: 'runtime-context' },
  ]));
  assert.equal(same.workKey, work.workKey);
  const newUser = core.analyzeWorkAfterCheckpoint(entries.concat([{ seq: 12, type: 'user/message', sourceKind: 'user' }]));
  assert.equal(newUser.hasUser, true);
  assert.equal(newUser.workKey, '12:tool');
});

test('the assistant message that triggered compaction is ignored', () => {
  const entries = [
    { seq: 1, type: 'user/message', sourceKind: 'user' },
    { seq: 2, type: 'user/message', sourceKind: 'flash1214-compact', isCheckpoint: true },
    { seq: 3, type: 'assistant/message', toolCalls: ['run_code'] },
    { seq: 4, type: 'tool/result' },
    { seq: 5, type: 'user/message', sourceKind: 'runtime-context' },
    { seq: 6, type: 'assistant/message', toolCalls: [] },
  ];
  const ignored = core.analyzeWorkAfterCheckpoint(entries, 3);
  assert.equal(ignored.hasOtherToolCall, false);
  assert.equal(ignored.hasUser, false);
  const laterWork = core.analyzeWorkAfterCheckpoint(entries.concat([{ seq: 7, type: 'assistant/message', toolCalls: ['bash'] }]), 3);
  assert.equal(laterWork.hasOtherToolCall, true);
  assert.equal(laterWork.workKey, '7:tool');
});

test('step reminder frequency: not too soon, never too late', () => {
  assert.equal(core.shouldRemindStep({ step: 5, lastCompactStep: 4, ratio: 0.1, thresholdRatio: 0.25, minStepsBetweenCompactions: 2 }), false);
  assert.equal(core.shouldRemindStep({ step: 6, lastCompactStep: 4, ratio: 0.1, thresholdRatio: 0.25, minStepsBetweenCompactions: 2 }), true);
  assert.equal(core.shouldRemindStep({ step: 5, lastCompactStep: 4, ratio: 0.3, thresholdRatio: 0.25, minStepsBetweenCompactions: 2 }), true);
  assert.equal(core.shouldRemindStep({ step: 3, lastCompactStep: 0, ratio: null, thresholdRatio: 0.25, minStepsBetweenCompactions: 2 }), true);
});

test('memory validation enforces levels 1-10, rejects 0 and oversized md', () => {
  assert.equal(core.validateMemory('## [10] 目标\n- 不能忘', 100), '');
  assert.equal(core.validateMemory('## [1] minor\nx', 100), '');
  assert.match(core.validateMemory('## [0] gone\nx', 100), /0 级/);
  assert.match(core.validateMemory('## 无等级\nx', 100), /1-10/);
  assert.match(core.validateMemory('## [10] a\n' + 'x'.repeat(120), 100), /过长/);
});

test('frequency and memory-size defaults', () => {
  const opts = core.resolveOptions(undefined);
  assert.equal(opts.minStepsBetweenCompactions, 2);
  assert.equal(opts.maxMemoryChars, 8000);
});

test('reminders are short and actionable', () => {
  assert.match(core.buildStepReminderText(), /flash1214_compact/);
  assert.match(core.buildStepReminderText(0.31), /31%/);
  assert.match(core.buildTurnEndReminderText(), /flash1214_compact/);
});
