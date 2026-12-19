// Integration test: drives the real plugin entry with a fake Cordis context and session.
// Run inside an environment where @deepseek-ai packages resolve (a DSH profile / node_modules).
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apply } from '../lib/index.js';

const FLASH = { provider: 'deepseek-account', model: 'deepseek-flash' };
const toolNamed = (list, name) => list.find((entry) => entry.definition.name === name);

function makeSession(id) {
  const events = new Map();
  let nextSeq = 0;
  const surface = { nodes: [], replaceGeneration: 0 };
  function add(type, data, opts = {}) {
    const seq = nextSeq++;
    const event = { seq, type, data };
    events.set(seq, event);
    if (opts.surfaceOp === 'append' || opts.surfaceOp === undefined) {
      surface.nodes.push(seq);
    } else if (opts.surfaceOp && opts.surfaceOp.op === 'replace') {
      const start = surface.nodes.indexOf(opts.surfaceOp.startSeq);
      const end = surface.nodes.indexOf(opts.surfaceOp.endSeq);
      assert.ok(start >= 0 && end >= start, 'replace range must be in the surface');
      surface.nodes.splice(start, end - start + 1, seq);
      surface.replaceGeneration += 1;
      event.surfaceOp = opts.surfaceOp;
    }
    return event;
  }
  return {
    id,
    surface,
    eventAt(seq) { return events.get(seq); },
    append(type, data, opts = {}) { return add(type, data, opts); },
    add,
  };
}

function makeCtx() {
  const registeredTools = [];
  const commands = [];
  const contexts = [];
  const handlers = new Map();
  const meter = {
    measure(session) {
      return { nodes: session.surface.nodes.map((seq) => ({ seq, heuristicTokens: 50, tokens: 50 })) };
    },
    estimateMessage() { return 10; },
  };
  const ctx = {
    tools: { register(definition, options) { registeredTools.push({ definition, options }); return () => {}; } },
    inject(deps, fn) {
      if (deps.includes('commands')) fn({ commands: { register(command) { commands.push(command); return () => {}; } } });
      if (deps.includes('systemPrompt')) fn({ systemPrompt: { context(entry) { contexts.push(entry); return () => {}; } } });
    },
    on(event, fn) {
      const list = handlers.get(event) || [];
      list.push(fn);
      handlers.set(event, list);
      return () => {};
    },
    get(name) { return name === 'tokenMeter' ? meter : undefined; },
    logger: { warn() {} },
  };
  return { ctx, registeredTools, commands, contexts, handlers };
}

const userText = (text, source) => ({ content: [{ type: 'text', text }], source });
const assistant = (blocks) => ({ message: { content: blocks } });
const toolCall = (id, name) => ({ type: 'tool-call', id, name, arguments: '{}' });
const toolResult = (id) => ({ message: { toolCallId: id, isError: false } });

async function main() {
  const dataDir = mkdtempSync(join(tmpdir(), 'flash1214-'));
  const { ctx, registeredTools, commands, contexts, handlers } = makeCtx();
  apply(ctx, { dataDir, models: ['deepseek-flash'], restrictModels: true });

  const session = makeSession('session-test-1');
  session.add('system/message', {});
  session.add('user/message', userText('do work', { kind: 'user' }));
  session.add('assistant/message', assistant([{ type: 'text', text: 'run bash' }, toolCall('call-1', 'bash')]));
  session.add('tool/result', toolResult('call-1'));
  // The assistant message that invokes the compaction tool (wrapped by run_code in PTC).
  session.add('assistant/message', assistant([toolCall('call-2', 'run_code')]));

  const steered = [];
  const agent = { session, steer: async (message) => { steered.push(message); } };
  const tool = toolNamed(registeredTools, 'flash1214_compact');
  assert.ok(tool, 'compact tool registered');

  const result = await tool.definition.execute({ summary: '目标=测试；下一步=继续；坑=无' }, { agent });
  assert.equal(result.status, 'compressed');
  assert.equal(result.replaced, 3);

  const memoryFile = result.memoryFile;
  assert.ok(existsSync(memoryFile), 'memory md exists');
  const memory = readFileSync(memoryFile, 'utf8');
  assert.match(memory, /目标=测试/);
  assert.ok(!session.surface.nodes.includes(1), 'old user message was replaced');
  const checkpointSeq = session.surface.nodes.find((seq) => session.eventAt(seq).data?.source?.checkpoint === true);
  assert.ok(checkpointSeq !== undefined, 'checkpoint node is on the surface');
  assert.match(JSON.stringify(session.eventAt(checkpointSeq).data.content), /下一步=继续/);

  // The memory read tool returns the md; the compact tool can rewrite the whole md with levels.
  const memTool = toolNamed(registeredTools, 'flash1214_memory');
  assert.ok(memTool, 'memory read tool registered');
  const memRead = await memTool.definition.execute({}, { agent });
  assert.equal(memRead.exists, true);
  assert.match(memRead.content, /目标=测试/);
  await assert.rejects(tool.definition.execute({ summary: 'x', memory: '## [0] 删除\n- x' }, { agent }), /0 级/);

  // The step finishes: the run_code tool result, then the next pre-step.
  session.add('tool/result', toolResult('call-2'));
  const preStep = handlers.get('agent/pre-step')[0];
  const decision = await preStep(
    { agent, step: 5, modelSelection: FLASH, messages: [] },
    async () => ({ kind: 'enter', messages: [] }),
  );
  assert.equal(decision.kind, 'enter');
  assert.ok(decision.messages.some((message) => message.source?.kind === 'flash1214-compact' && message.source?.reminder === 'step'));

  // Host appends its own context messages and the final answer.
  session.add('user/message', userText('本步完成：提醒', { kind: 'flash1214-compact', form: 'notice', reminder: 'step' }));
  session.add('user/message', userText('Current runtime context', { kind: 'runtime-context' }));
  session.add('user/message', userText('<system-reminder> skills', { kind: 'skill-catalog' }));
  session.add('assistant/message', assistant([{ type: 'text', text: 'done' }]));

  const turnStopping = handlers.get('agent/turn-stopping')[0];
  await turnStopping({ agent, signal: { aborted: false } });
  assert.equal(steered.length, 0, 'no turn-end reminder right after a compaction');

  // New work later in the same session still gets one reminder.
  session.add('assistant/message', assistant([toolCall('call-3', 'bash')]));
  session.add('tool/result', toolResult('call-3'));
  await turnStopping({ agent, signal: { aborted: false } });
  assert.equal(steered.length, 1, 'new work gets a turn-end reminder');
  await turnStopping({ agent, signal: { aborted: false } });
  assert.equal(steered.length, 1, 'same work is reminded only once');

  // A second compaction keeps the first frozen checkpoint prefix intact.
  session.add('user/message', userText('本轮工作即将结束：提醒压缩', { kind: 'flash1214-compact', form: 'notice', reminder: 'turn-end' }));
  session.add('user/message', userText('本步完成：提醒', { kind: 'flash1214-compact', form: 'notice', reminder: 'step' }));
  session.add('assistant/message', assistant([toolCall('call-4', 'run_code')]));
  const second = await tool.definition.execute({ summary: '第二轮摘要', memory: '## [10] 绝不能忘\n- 第二轮目标\n\n## [10] 任务路线\n- 已完成：\n  - step 1：第一轮\n  - step 2：第二轮\n- 下一步：验证\n- 未来计划：发布\n\n## [4] 次要\n- 细节' }, { agent });
  assert.equal(second.status, 'compressed');
  assert.ok(session.surface.nodes.includes(checkpointSeq), 'the first checkpoint stays (no rewrite of the frozen prefix)');
  const checkpoints = session.surface.nodes.filter((seq) => session.eventAt(seq).data?.source?.checkpoint === true);
  assert.equal(checkpoints.length, 2, 'a new checkpoint is added in place of later history');
  assert.match(readFileSync(memoryFile, 'utf8'), /第二轮目标/);
  assert.match(readFileSync(memoryFile, 'utf8'), /## \[10\] 绝不能忘/);
  assert.match(readFileSync(memoryFile, 'utf8'), /## \[10\] 任务路线/);
  assert.ok(second.backupFile && existsSync(second.backupFile), 'old memory md is backed up before rewrite');
  assert.match(readFileSync(second.backupFile, 'utf8'), /目标=测试/, 'backup holds the previous version');
  const historyList = await memTool.definition.execute({ history: 'list' }, { agent });
  assert.match(historyList.content, /step-000\d-/);
  const historyName = historyList.content.split('\n')[0];
  const historyRead = await memTool.definition.execute({ history: historyName }, { agent });
  assert.match(historyRead.content, /目标=测试/);
  await assert.rejects(memTool.definition.execute({ history: '../x.md' }, { agent }), /不能带路径/);

  // Runtime context names the memory file.
  const contextText = contexts[0].text({ agent, modelSelection: FLASH });
  assert.match(contextText, /Flash 1214 省 token/);
  assert.match(contextText, /memory\/session-test-1\.md/);

  // Session command: off keeps data and hides the tool; on restores it.
  const command = commands[0];
  assert.equal(command.name, 'flash1214');
  const off = command.handler({ agent, rawInput: 'off' });
  assert.equal(off.kind, 'success');
  assert.equal(tool.options.when({ agent, modelSelection: FLASH }), false);
  assert.ok(existsSync(memoryFile), 'turning the feature off keeps the memory file');
  await assert.rejects(tool.definition.execute({ summary: 'x' }, { agent }), /已关闭/);
  const status = command.handler({ agent, rawInput: 'status' });
  assert.match(status.text, /关闭/);
  const on = command.handler({ agent, rawInput: 'on' });
  assert.equal(on.kind, 'success');
  assert.equal(tool.options.when({ agent, modelSelection: FLASH }), true);
  assert.equal(tool.options.when({ agent, modelSelection: { provider: 'x', model: 'other-model' } }), false);

  // Turning it off persists across a plugin reload, and the memory stays.
  command.handler({ agent, rawInput: 'off' });
  const reloaded = makeCtx();
  apply(reloaded.ctx, { dataDir, models: ['deepseek-flash'], restrictModels: true });
  assert.equal(toolNamed(reloaded.registeredTools, 'flash1214_compact').options.when({ agent, modelSelection: FLASH }), false, 'the off state survives reload');
  assert.ok(existsSync(memoryFile), 'memory survives reload and off');

  // Unlocking the model restriction through config.
  const unlocked = makeCtx();
  apply(unlocked.ctx, { dataDir: mkdtempSync(join(tmpdir(), 'flash1214-')), restrictModels: false });
  const unlockTool = toolNamed(unlocked.registeredTools, 'flash1214_compact');
  assert.equal(unlockTool.options.when({ agent, modelSelection: { provider: 'x', model: 'other-model' } }), true);

  // DSH 0.2.0-rc.2 style: no modelSelection in the payload, no when-condition support.
  const oldCtx = makeCtx();
  apply(oldCtx.ctx, { dataDir: mkdtempSync(join(tmpdir(), 'flash1214-old-')), models: ['deepseek-flash'], restrictModels: true });
  const oldSession = makeSession('session-old-host');
  oldSession.add('system/message', {});
  oldSession.add('user/message', userText('do work', { kind: 'user' }));
  oldSession.add('assistant/message', { message: { content: [{ type: 'text', text: 'first step' }], source: { provider: 'deepseek-account', model: 'deepseek-flash' } } });
  oldSession.add('assistant/message', { message: { content: [toolCall('call-old', 'run_code')], source: { provider: 'deepseek-account', model: 'deepseek-flash' } } });
  const oldAgent = { session: oldSession, steer: async () => {} };
  const oldTool = toolNamed(oldCtx.registeredTools, 'flash1214_compact');
  const oldResult = await oldTool.definition.execute({ summary: '老宿主摘要' }, { agent: oldAgent });
  assert.equal(oldResult.status, 'compressed');
  oldSession.add('tool/result', toolResult('call-old'));
  const oldDecision = await oldCtx.handlers.get('agent/pre-step')[0](
    { agent: oldAgent, step: 2, messages: [] },
    async () => ({ kind: 'enter', messages: [] }),
  );
  assert.ok(oldDecision.messages.some((m) => m.source?.kind === 'flash1214-compact' && m.source?.reminder === 'step'), 'reminds without modelSelection in the payload');

  // Old hosts do no model identification: even a session whose last assistant source says
  // another model is handled (no modelSelection => no model gate, no tool hiding).
  const otherCtx = makeCtx();
  apply(otherCtx.ctx, { dataDir: mkdtempSync(join(tmpdir(), 'flash1214-other-')), models: ['deepseek-flash'], restrictModels: true });
  const otherSession = makeSession('session-other-model');
  otherSession.add('system/message', {});
  otherSession.add('user/message', userText('hi', { kind: 'user' }));
  otherSession.add('assistant/message', { message: { content: [{ type: 'text', text: 'x' }], source: { provider: 'deepseek-account', model: 'deepseek-pro' } } });
  const otherAgent = { session: otherSession, steer: async () => {} };
  const otherDecision = await otherCtx.handlers.get('agent/pre-step')[0](
    { agent: otherAgent, step: 2, messages: [] },
    async () => ({ kind: 'enter', messages: [] }),
  );
  assert.ok(otherDecision.messages.some((m) => m.source?.kind === 'flash1214-compact' && m.source?.reminder === 'step'), 'no model identification on an old host');

  console.log('integration test OK');
}

main().catch((error) => { console.error(error); process.exit(1); });
