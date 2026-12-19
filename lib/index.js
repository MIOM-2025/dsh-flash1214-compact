import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import z from '@deepseek-ai/schemastery';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { toolPairingBalancedAfter, toolPairingBalancedBefore } from '@deepseek-ai/dsh-compaction';
import * as core from './core.js';

export const name = 'flash1214-compact';
export const inject = ['tools'];
export const Config = z.object({
  enabled: z.boolean().default(true).description('全局开关；关闭后不干预任何会话，已有数据保留。会话内可用 /flash1214 on|off 单独切换'),
  restrictModels: z.boolean().default(true).description('默认只对 models 列出的模型生效；设为 false 解除模型限制'),
  models: z.array(z.string()).default(['deepseek-flash']).description('受限模型列表：model、provider/model 或带 * 的匹配模式'),
  thresholdRatio: z.number().default(0.25).description('上下文占用的软目标（0-1），只用于提醒，不是硬上限'),
  remindEveryStep: z.boolean().default(true).description('每完成一步后督促 AI 评估是否压缩'),
  remindOnTurnEnd: z.boolean().default(true).description('回合结束前督促 AI 压缩尚未压缩的工作'),
  maxSummaryChars: z.number().default(12000).description('单次压缩摘要的最大字符数'),
  minStepsBetweenCompactions: z.number().default(2).description('两次压缩之间至少间隔的步数（默认 2，即压缩后的下一步不提醒）；接近软目标时仍会提醒'),
  maxMemoryChars: z.number().default(8000).description('长期记忆 md 的最大字符数；超过时要求先清理再写'),
  dataDir: z.string().default('').description('状态与记忆 md 的目录；留空使用 ~/.dsh/flash1214-compact'),
});

const CHECKPOINT_SUMMARY = '上下文压缩摘要';
const STEP_REMINDER_SUMMARY = '步骤完成，提醒评估压缩';
const TURN_REMINDER_SUMMARY = '任务结束前提醒压缩';

function notice(text, extraSource = {}) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: core.PLUGIN_KIND, form: 'notice', ...extraSource },
  });
}

export function apply(ctx, config) {
  const options = core.resolveOptions(config);
  const dshHome = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim() !== '' ? process.env.DSH_HOME : join(homedir(), '.dsh');
  const root = options.dataDir || join(dshHome, 'flash1214-compact');
  const sessionDir = join(root, 'sessions');
  const memoryDir = join(root, 'memory');
  const memoryHistoryRoot = join(root, 'memory-history');

  const states = new Map();
  const lastSelection = new Map();
  const lastStep = new Map();
  const busy = new Set();
  const settlePending = new Set();

  const warn = (message) => {
    try {
      if (typeof ctx.logger?.warn === 'function') ctx.logger.warn('flash1214-compact: ' + message);
    } catch { /* logging must never break the turn */ }
  };

  const statePath = (sessionId) => join(sessionDir, core.sessionFileBase(sessionId) + '.json');
  const memoryPath = (sessionId) => join(memoryDir, core.sessionFileBase(sessionId) + '.md');
  const memoryHistoryDir = (sessionId) => join(memoryHistoryRoot, core.sessionFileBase(sessionId));

  function readState(sessionId) {
    const cached = states.get(sessionId);
    if (cached !== undefined) return cached;
    let saved = {};
    try { saved = JSON.parse(readFileSync(statePath(sessionId), 'utf8')); } catch { saved = {}; }
    const state = {
      enabled: typeof saved.enabled === 'boolean' ? saved.enabled : true,
      reminderKey: typeof saved.reminderKey === 'string' ? saved.reminderKey : '',
      ignoreAssistantSeq: typeof saved.ignoreAssistantSeq === 'number' && Number.isFinite(saved.ignoreAssistantSeq) ? saved.ignoreAssistantSeq : 0,
      lastCompactStep: typeof saved.lastCompactStep === 'number' && Number.isFinite(saved.lastCompactStep) ? saved.lastCompactStep : 0,
    };
    states.set(sessionId, state);
    return state;
  }

  function writeState(sessionId, patch) {
    const next = { ...readState(sessionId), ...patch };
    states.set(sessionId, next);
    try {
      mkdirSync(sessionDir, { recursive: true });
      writeFileSync(statePath(sessionId), JSON.stringify({ ...next, updatedAt: new Date().toISOString() }, null, 2));
    } catch (error) {
      warn('无法写入会话状态：' + (error?.message ?? error));
    }
    return next;
  }

  const activeFor = (sessionId) => options.enabled && readState(sessionId).enabled;

  const selectionAllowed = (selection) => core.modelEligible(selection, options);

  // Hosts without modelSelection (DSH 0.2.0-rc.2) do no model identification at all:
  // no model gate, no tool hiding by model. Only an explicit selection is checked.
  const passesModelGate = (selection) => !selection || selectionAllowed(selection);

  function contextRatio(session) {
    try {
      const meter = ctx.get('tokenMeter');
      if (!meter || typeof meter.contextPressure !== 'function') return null;
      const pressure = meter.contextPressure(session) ?? {};
      const used = pressure.projectedTokens ?? pressure.pressureTokens;
      const window = pressure.contextWindow;
      if (typeof used === 'number' && typeof window === 'number' && window > 0) return used / window;
    } catch { /* meter is optional */ }
    return null;
  }

  function writeMemory(sessionId, summary, meta) {
    mkdirSync(memoryDir, { recursive: true });
    const file = memoryPath(sessionId);
    const head = existsSync(file) ? '' : core.memoryHeader(sessionId, meta.now);
    appendFileSync(file, head + core.memoryBlock(summary, meta), 'utf8');
  }

  function backupMemoryMd(sessionId, step, now) {
    const file = memoryPath(sessionId);
    if (!existsSync(file)) return '';
    try {
      const dir = memoryHistoryDir(sessionId);
      mkdirSync(dir, { recursive: true });
      const target = join(dir, core.memoryHistoryFilename(step, now));
      copyFileSync(file, target);
      return target;
    } catch (error) {
      warn('无法备份旧版长期记忆：' + (error?.message ?? error));
      return '';
    }
  }

  function writeMemoryMd(sessionId, markdown, meta = {}) {
    mkdirSync(memoryDir, { recursive: true });
    const backup = backupMemoryMd(sessionId, meta.step, meta.now);
    writeFileSync(memoryPath(sessionId), markdown, 'utf8');
    return backup;
  }

  function chooseSpan(session) {
    const rows = session.surface.nodes.map((seq) => ({ seq, event: session.eventAt(seq) }));
    const infos = rows.map(({ seq, event }) => ({
      seq,
      type: event.type,
      isCheckpoint: core.isCheckpointEvent(event),
    }));
    const base = core.selectCompactionSpan(infos);
    if (base === null) return null;
    for (let endIdx = base.endIdx; endIdx >= base.startIdx; endIdx -= 1) {
      const startSeq = infos[base.startIdx].seq;
      const endSeq = infos[endIdx].seq;
      try {
        if (toolPairingBalancedBefore(session, startSeq) && toolPairingBalancedAfter(session, endSeq)) {
          return { rows, startIdx: base.startIdx, endIdx, startSeq, endSeq };
        }
      } catch { /* unsafe boundary; try a shorter span */ }
    }
    return null;
  }

  function compact(session, summary, memory) {
    if (busy.has(session.id)) throw new Error('已有一个压缩操作在进行，请稍后再试。');
    if (memory !== undefined) {
      const problem = core.validateMemory(memory, options.maxMemoryChars);
      if (problem) throw new Error(problem);
    }
    busy.add(session.id);
    try {
      const span = chooseSpan(session);
      if (span === null) {
        throw new Error('当前没有可压缩的较早消息（需要保留最新的助手消息；若刚压缩过，请等完成下一步后再压缩）。');
      }
      const step = lastStep.get(session.id) ?? 0;
      const checkpoint = notice(
        core.buildCheckpointText(summary, { step, memoryPath: memoryPath(session.id) }),
        { checkpoint: true, summary: CHECKPOINT_SUMMARY },
      );
      try {
        const meter = ctx.get('tokenMeter');
        if (meter && typeof meter.measure === 'function' && typeof meter.estimateMessage === 'function') {
          const measurement = meter.measure(session);
          const nodes = Array.isArray(measurement?.nodes) ? measurement.nodes : [];
          const shadowed = nodes.slice(span.startIdx, span.endIdx + 1).reduce((total, node) => {
            const count = typeof node?.heuristicTokens === 'number' ? node.heuristicTokens : (typeof node?.tokens === 'number' ? node.tokens : 0);
            return total + count;
          }, 0);
          const next = meter.estimateMessage(checkpoint);
          if (shadowed > 0 && typeof next === 'number' && next >= shadowed) {
            throw new Error('摘要约 ' + next + ' tokens，不小于要压缩的约 ' + shadowed + ' tokens；请写短一些再调用。');
          }
        }
      } catch (error) {
        if (String(error?.message ?? '').startsWith('摘要约 ')) throw error;
      }
      const sourceEventSeqs = span.rows.slice(span.startIdx, span.endIdx + 1).map(({ seq }) => seq);
      let triggeringAssistantSeq = 0;
      for (let index = span.rows.length - 1; index >= 0; index -= 1) {
        if (span.rows[index].event.type === 'assistant/message') { triggeringAssistantSeq = span.rows[index].seq; break; }
      }
      const now = new Date().toISOString();
      let backupFile = '';
      if (memory !== undefined) backupFile = writeMemoryMd(session.id, memory, { step, now });
      else writeMemory(session.id, summary, { now, step });
      const appended = session.append('user/message', checkpoint, {
        surfaceOp: { op: 'replace', startSeq: span.startSeq, endSeq: span.endSeq },
        sourceEventSeqs,
      });
      // 触发压缩的那条助手消息（可能是包着 run_code 的间接调用）不再算作新工作；
      // 之后真正的工具调用仍会被统计。等下一步 pre-step 再写准去重键。
      writeState(session.id, { ignoreAssistantSeq: triggeringAssistantSeq, lastCompactStep: step });
      settlePending.add(session.id);
      return {
        replaced: sourceEventSeqs.length,
        checkpointSeq: appended?.seq,
        startSeq: span.startSeq,
        endSeq: span.endSeq,
        memoryFile: memoryPath(session.id),
        backupFile,
      };
    } finally {
      busy.delete(session.id);
    }
  }

  function analyzeWork(session) {
    const entries = session.surface.nodes.map((seq) => {
      const event = session.eventAt(seq);
      const toolCalls = event.type === 'assistant/message' && Array.isArray(event.data?.message?.content)
        ? event.data.message.content.filter((block) => block?.type === 'tool-call').map((block) => block.name)
        : [];
      return {
        seq,
        type: event.type,
        sourceKind: event.type === 'user/message' ? event.data?.source?.kind : undefined,
        isCheckpoint: core.isCheckpointEvent(event),
        toolCalls,
      };
    });
    return core.analyzeWorkAfterCheckpoint(entries, readState(session.id).ignoreAssistantSeq);
  }

  ctx.tools.register(
    defineTool({
      name: core.MEMORY_TOOL_NAME,
      description: '读取本会话的长期记忆 md。压缩前先读它：审核整份 md，删除过远/不重要（0 级）的条目、更新等级、补充重要记忆，并更新任务路线区块（已完成每步一句、下一步、未来计划），再把重写后的整份 md 传给 flash1214_compact 的 memory 参数。可选参数 history：传 "list" 列出旧版 md，传某个旧版文件名读取旧版内容（回顾旧版数据）；不传读当前 md。',
      parameters: {
        history: {
          type: 'string',
          description: '可选：传 "list" 列出旧版长期记忆 md 文件名；传某个旧版文件名读取该旧版内容（回顾旧版数据）；不传读当前 md。',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            path: { type: 'string', required: true },
            exists: { type: 'boolean', required: true },
            content: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: ((!value?.exists && !value?.content) ? '（尚未创建长期记忆 md；首次压缩时会创建）\n' : '') + String(value?.content ?? '') }],
      },
      async execute(args, exec) {
        const session = exec?.agent?.session;
        if (!session) throw new Error('当前没有会话。');
        if (!activeFor(session.id)) throw new Error('本会话的 Flash 1214 省 token 已关闭，可用 /flash1214 on 开启。');
        const historyArg = args?.history === undefined ? '' : String(args.history).trim();
        if (historyArg) {
          const dir = memoryHistoryDir(session.id);
          const names = existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.md')).sort() : [];
          if (historyArg === 'list') {
            const content = names.length > 0
              ? names.join('\n')
              : '（还没有旧版记忆 md；每次全量重写长期记忆前会自动备份旧版。）';
            return { path: dir, exists: names.length > 0, content };
          }
          if (!/^[A-Za-z0-9._-]+\.md$/.test(historyArg)) {
            throw new Error('history 参数请传 "list" 或某个旧版 md 文件名（不能带路径）。');
          }
          if (!names.includes(historyArg)) {
            throw new Error('没有找到旧版记忆：' + historyArg + '。先用 history: "list" 查看可用旧版。');
          }
          const target = join(dir, historyArg);
          return { path: target, exists: true, content: readFileSync(target, 'utf8') };
        }
        const file = memoryPath(session.id);
        const exists = existsSync(file);
        return { path: file, exists, content: exists ? readFileSync(file, 'utf8') : '' };
      },
    }),
    {
      when: ({ agent, modelSelection }) => {
        if (!agent?.session) return false;
        if (modelSelection && !selectionAllowed(modelSelection)) return false;
        return activeFor(agent.session.id);
      },
    },
  );

  ctx.tools.register(
    defineTool({
      name: core.TOOL_NAME,
      description:
        '把当前会话较早的上下文压成一段由你撰写的交接摘要，替换旧消息以省 token，并写入本会话的长期记忆 md。每完成一步都可以调用，不必等整个任务结束；换阶段、旧细节不再需要、或上下文接近软目标 25% 时压一次；别太频繁（刚压过就先别压），也别等太满。压缩前先用 flash1214_memory 读整份 md、审核清理过远/不重要（0 级）的条目并更新任务路线区块（已完成每步一句、下一步、未来计划），再把重写后的整份 md 作为 memory 传入。summary 只写当前进度、下一步、踩过的坑，不要复述 md 里的条目。调用成功后模型看到的历史只剩该摘要与摘要之后的最近消息。',
      parameters: {
        summary: {
          type: 'string',
          required: true,
          description: '交接摘要（markdown）：当前进度/目标与约束、下一步、踩过的坑与关键路径；不要复述长期记忆 md 里已有的条目。',
        },
        memory: {
          type: 'string',
          description: '重写后的整份长期记忆 md：条目形如「## [1-10] 标题」，必须固定包含任务路线区块「## [10] 任务路线」（已完成每步一句、下一步、未来计划）；不要传 0 级条目。不传则退回旧行为（把 summary 追加到 md）。',
        },
      },
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            status: { type: 'string', required: true },
            replaced: { type: 'number', required: true },
            memoryFile: { type: 'string', required: true },
            backupFile: { type: 'string' },
            message: { type: 'string', required: true },
          },
        },
        render: (_args, value) => [{ type: 'text', text: String(value?.message ?? '上下文已压缩。') }],
      },
      async execute(args, exec) {
        const session = exec?.agent?.session;
        if (!session) throw new Error('当前没有可压缩的会话。');
        if (!activeFor(session.id)) throw new Error('本会话的 Flash 1214 省 token 已关闭，可用 /flash1214 on 开启。');
        const selection = exec?.modelSelection;
        if (selection && !core.modelEligible(selection, options)) {
          throw new Error('当前模型不在 Flash 1214 限制列表（models）内；如需使用请设 restrictModels: false。');
        }
        const summary = String(args?.summary ?? '').trim();
        if (!summary) throw new Error('summary 不能为空：请写入目标与约束、下一步、踩过的坑和关键路径。');
        if (summary.length > options.maxSummaryChars) {
          throw new Error('summary 过长（' + summary.length + ' 字符 > ' + options.maxSummaryChars + '）；只保留下一步真正需要的信息。');
        }
        const memory = args?.memory === undefined ? undefined : String(args.memory);
        const result = compact(session, summary, memory);
        return {
          status: 'compressed',
          replaced: result.replaced,
          memoryFile: result.memoryFile,
          backupFile: result.backupFile,
          message: '上下文已压缩：用摘要替换了 ' + result.replaced + ' 条较早消息；摘要之后的最近消息保持原样。'
            + (memory !== undefined ? '长期记忆 md 已按你的版本全量重写。' : '摘要已追加到长期记忆 ' + result.memoryFile + '。')
            + (result.backupFile ? '旧版 md 已备份到 ' + result.backupFile + '（可用 flash1214_memory 的 history 参数回顾旧版）。' : '')
            + '下一步继续工作，不要重复已压缩的内容。',
        };
      },
    }),
    {
      when: ({ agent, modelSelection }) => {
        if (!agent?.session) return false;
        if (modelSelection && !selectionAllowed(modelSelection)) return false;
        return activeFor(agent.session.id);
      },
    },
  );

  ctx.inject(['commands'], (scope) => {
    scope.commands.register({
      definitionId: 'dsh-flash1214-compact',
      name: core.COMMAND_NAME,
      description: '开关 Flash 1214 上下文压缩与长期记忆（on | off | status）',
      input: { hint: '[on|off|status]' },
      handler: ({ agent, rawInput }) => {
        const session = agent?.session;
        const action = core.parseCommand(rawInput);
        if (action === 'help') return { kind: 'error', text: '用法：/flash1214 on | off | status' };
        if (!session) return { kind: 'error', text: '当前没有会话。' };
        if (action === 'on' || action === 'off') {
          writeState(session.id, { enabled: action === 'on' });
          return {
            kind: 'success',
            text: action === 'on'
              ? 'Flash 1214 省 token 已开启。'
              : 'Flash 1214 省 token 已关闭；已有记忆 md 与记录保留，不会删除。',
          };
        }
        const enabled = activeFor(session.id);
        const ratio = contextRatio(session);
        const selection = lastSelection.get(session.id);
        const file = memoryPath(session.id);
        const lines = [
          'Flash 1214 省 token：' + (enabled ? '开启' : '关闭'),
          '模型限制：' + (options.restrictModels ? '仅 ' + options.models.join('、') : '不限制')
            + (selection ? '（当前 ' + (selection.provider ?? '?') + '/' + (selection.model ?? '?') + '）' : ''),
          '上下文占用：' + (typeof ratio === 'number' ? Math.round(ratio * 100) + '%（软目标 ' + Math.round(options.thresholdRatio * 100) + '%）' : '未知（缺少 tokenMeter）'),
          '长期记忆：' + file + (existsSync(file) ? '' : '（尚未创建，首次压缩时创建）'),
          '切换：/flash1214 on 或 /flash1214 off',
        ];
        return { kind: 'success', text: lines.join('\n') };
      },
    });
  });

  ctx.inject(['systemPrompt'], (scope) => {
    scope.systemPrompt.context({
      name: 'flash1214:compact',
      order: 9000,
      text: (context) => {
        try {
          const session = context?.agent?.session;
          if (!session) return '';
          const selection = context?.modelSelection;
          if (!activeFor(session.id) || !passesModelGate(selection)) return '';
          return core.buildContextText({ memoryPath: memoryPath(session.id), thresholdRatio: options.thresholdRatio });
        } catch { return ''; }
      },
    });
  });

  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next();
    try {
      if (decision.kind !== 'enter') return decision;
      const session = payload?.agent?.session;
      if (!session) return decision;
      const selection = payload?.modelSelection;
      if (selection) lastSelection.set(session.id, { provider: selection.provider, model: selection.model });
      lastStep.set(session.id, Number(payload?.step ?? 0));
      if (settlePending.has(session.id)) {
        settlePending.delete(session.id);
        try { writeState(session.id, { reminderKey: analyzeWork(session).workKey }); } catch { /* 去重只是提醒优化 */ }
      }
      if (!options.remindEveryStep || !activeFor(session.id) || !passesModelGate(selection)) return decision;
      const step = Number(payload?.step ?? 0);
      if (!Number.isFinite(step) || step <= 1) return decision;
      if (decision.messages.some((entry) => entry?.source?.kind === core.PLUGIN_KIND && entry?.source?.reminder === 'step')) return decision;
      const ratio = contextRatio(session);
      if (!core.shouldRemindStep({
        step,
        lastCompactStep: readState(session.id).lastCompactStep ?? 0,
        ratio,
        thresholdRatio: options.thresholdRatio,
        minStepsBetweenCompactions: options.minStepsBetweenCompactions,
      })) return decision;
      const reminder = notice(core.buildStepReminderText(typeof ratio === 'number' ? ratio : undefined), { reminder: 'step', summary: STEP_REMINDER_SUMMARY });
      return { ...decision, messages: [...decision.messages, reminder] };
    } catch (error) {
      warn('pre-step 提醒失败：' + (error?.message ?? error));
      return decision;
    }
  });

  ctx.on('agent/turn-stopping', async (payload) => {
    try {
      if (!options.remindOnTurnEnd || !options.enabled) return;
      if (payload?.signal?.aborted) return;
      const agent = payload?.agent;
      const session = agent?.session;
      if (!session || !activeFor(session.id)) return;
      const selection = lastSelection.get(session.id);
      if (!passesModelGate(selection)) return;
      const work = analyzeWork(session);
      const ratio = contextRatio(session);
      const worthReminding = work.hasOtherToolCall || (work.hasUser && typeof ratio === 'number' && ratio >= options.thresholdRatio);
      if (!worthReminding) return;
      const state = readState(session.id);
      if (state.reminderKey === work.workKey) return;
      writeState(session.id, { reminderKey: work.workKey });
      const reminder = notice(core.buildTurnEndReminderText(), { reminder: 'turn-end', summary: TURN_REMINDER_SUMMARY });
      if (typeof agent.steer === 'function') await agent.steer(reminder);
      else if (typeof agent.followup === 'function') await agent.followup(reminder);
    } catch (error) {
      warn('turn-stopping 提醒失败：' + (error?.message ?? error));
    }
  });
}
