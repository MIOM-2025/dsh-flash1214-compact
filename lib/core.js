/**
 * Pure helpers for dsh-flash1214-compact.
 * No host imports: these functions are unit-tested standalone.
 */

export const PLUGIN_KIND = 'flash1214-compact';
export const TOOL_NAME = 'flash1214_compact';
export const COMMAND_NAME = 'flash1214';
export const DEFAULT_MODELS = Object.freeze(['deepseek-flash']);

function normalizeModels(value) {
  const list = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : DEFAULT_MODELS;
  const models = [...new Set(list.map((item) => String(item).trim().toLowerCase()).filter(Boolean))];
  return models.length > 0 ? models : [...DEFAULT_MODELS];
}

function clampRatio(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 && number <= 1 ? number : fallback;
}

function positiveInteger(value, fallback) {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : fallback;
}

export function resolveOptions(config) {
  const source = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  return {
    enabled: source.enabled !== false,
    restrictModels: source.restrictModels !== false,
    models: normalizeModels(source.models),
    thresholdRatio: clampRatio(source.thresholdRatio, 0.25),
    remindEveryStep: source.remindEveryStep !== false,
    remindOnTurnEnd: source.remindOnTurnEnd !== false,
    maxSummaryChars: positiveInteger(source.maxSummaryChars, 12000),
    dataDir: typeof source.dataDir === 'string' ? source.dataDir.trim() : '',
  };
}

function escapeRegExp(text) {
  return text.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

function matchModel(pattern, provider, model) {
  const wanted = String(pattern || '').trim().toLowerCase();
  if (!wanted) return false;
  const full = provider && model ? `${provider}/${model}` : model || provider;
  if (!wanted.includes('*')) return wanted === model || wanted === full || wanted === provider;
  const regex = new RegExp('^' + wanted.split('*').map(escapeRegExp).join('.*') + '$');
  return regex.test(model) || regex.test(full);
}

/**
 * Whether the routed model is allowed to use the plugin.
 * @param selection - the step's model selection ({ provider, model }).
 * @param options - resolved options from resolveOptions().
 */
export function modelEligible(selection, options) {
  const opts = options && typeof options === 'object' ? options : resolveOptions(undefined);
  if (!opts.restrictModels) return true;
  if (!selection || typeof selection !== 'object') return false;
  const provider = String(selection.provider ?? '').trim().toLowerCase();
  const model = String(selection.model ?? '').trim().toLowerCase();
  if (!model && !provider) return false;
  return opts.models.some((pattern) => matchModel(pattern, provider, model));
}

export function sessionFileBase(sessionId) {
  const id = String(sessionId ?? 'unknown');
  const safe = id.replace(/[^A-Za-z0-9._-]/g, '_');
  if (safe === id && safe.length <= 120) return safe;
  let hash = 2166136261;
  for (let index = 0; index < id.length; index += 1) {
    hash ^= id.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `${safe.slice(0, 100)}-${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

export function parseCommand(rawInput) {
  const first = String(rawInput ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean)[0] ?? 'status';
  if (['on', 'enable', '1', 'true'].includes(first)) return 'on';
  if (['off', 'disable', '0', 'false'].includes(first)) return 'off';
  if (['status', 'state'].includes(first)) return 'status';
  return 'help';
}

export function isCheckpointEvent(event) {
  return Boolean(event) && event.type === 'user/message' && event.data?.source?.kind === PLUGIN_KIND && event.data?.source?.checkpoint === true;
}

function skipHead(nodes, start, end) {
  let index = start;
  while (index <= end && (nodes[index]?.type === 'system/message' || nodes[index]?.type === 'developer/message')) index += 1;
  return index;
}

/**
 * Choose the older surface span to replace with one summary node.
 * The span starts after the last frozen checkpoint (or after the leading
 * system/developer nodes) and ends just before the latest assistant message,
 * so the current step and its tool results stay verbatim.
 *
 * @param nodes - surface order items: { seq, type, isCheckpoint }.
 * @returns {{startIdx:number,endIdx:number,startSeq:number,endSeq:number}|null}
 */
export function selectCompactionSpan(nodes) {
  if (!Array.isArray(nodes) || nodes.length === 0) return null;
  let checkpoint = -1;
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    if (nodes[index]?.isCheckpoint) { checkpoint = index; break; }
  }
  let lastAssistant = -1;
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    if (nodes[index]?.type === 'assistant/message') { lastAssistant = index; break; }
  }
  let start = checkpoint >= 0 ? checkpoint + 1 : 0;
  let end = lastAssistant >= 0 ? lastAssistant - 1 : nodes.length - 1;
  start = skipHead(nodes, start, end);
  for (let index = end; index >= start; index -= 1) {
    if (nodes[index]?.type === 'developer/message') { start = index + 1; break; }
  }
  while (end >= start && nodes[end]?.type === 'system/message') end -= 1;
  if (start > end) return null;
  return { startIdx: start, endIdx: end, startSeq: nodes[start].seq, endSeq: nodes[end].seq };
}

/**
 * Work that happened after the last frozen checkpoint, used to decide whether a
 * turn-end reminder is due. Plugin-owned user messages (reminders, checkpoints)
 * are never counted as work.
 * @param entries - surface order items: { seq, type, sourceKind?, isCheckpoint?, toolCalls?: string[] }.
 */
export function analyzeWorkAfterCheckpoint(entries, ignoreAssistantSeq = 0) {
  let checkpoint = -1;
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (entries[index]?.isCheckpoint) { checkpoint = index; break; }
  }
  let hasOtherToolCall = false;
  let hasUser = false;
  let lastWorkSeq = 0;
  for (let index = checkpoint + 1; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry) continue;
    if (entry.type === 'assistant/message') {
      if (entry.seq === ignoreAssistantSeq) continue; // the assistant message that triggered the compaction
      for (const call of entry.toolCalls ?? []) {
        if (call !== TOOL_NAME) { hasOtherToolCall = true; lastWorkSeq = entry.seq; }
      }
    } else if (entry.type === 'user/message' && entry.sourceKind === 'user') {
      // Only real user input counts; host-injected context (runtime-context, skill-catalog,
      // time-context, ...) and plugin reminders must not create "new work".
      hasUser = true;
      lastWorkSeq = entry.seq;
    }
  }
  return { hasOtherToolCall, hasUser, workKey: lastWorkSeq + ':' + (hasOtherToolCall ? 'tool' : 'user') };
}

export function buildCheckpointText(summary, meta = {}) {
  const header = `[Flash 1214 压缩摘要${meta.step ? ` · step ${meta.step}` : ''}]`;
  const lines = [header];
  if (meta.memoryPath) lines.push(`长期记忆：${meta.memoryPath}`);
  lines.push('', String(summary).trim());
  return lines.join('\n');
}

export function memoryHeader(sessionId, now) {
  return [
    '# Flash 1214 长期记忆',
    '',
    `- 会话：\`${String(sessionId)}\``,
    `- 创建：${now}`,
    '',
    '本文件由 flash1214-compact 维护：每次压缩时，AI 撰写的摘要追加在此；关闭插件不会删除。',
    '',
    '',
  ].join('\n');
}

export function memoryBlock(summary, meta = {}) {
  const step = meta.step ? ` · step ${meta.step}` : '';
  return `## ${meta.now ?? new Date().toISOString()}${step}\n\n${String(summary).trim()}\n\n---\n\n`;
}

export function buildStepReminderText(ratio) {
  const suffix = typeof ratio === 'number' && Number.isFinite(ratio)
    ? `（当前上下文占用约 ${Math.round(ratio * 100)}%）`
    : '';
  return '本步完成：需要时调用 flash1214_compact 压缩上下文（目标·下一步·踩过的坑）；任务完成后必须压缩。' + suffix;
}

export function buildTurnEndReminderText() {
  return '本轮工作即将结束，上下文里还有未压缩的工作。请先调用 flash1214_compact 写入最终摘要（目标与约束、结论与产出、下一步、踩过的坑、关键证据路径），再给出简短收尾；不要重复已完成的工作。';
}

export function buildContextText({ memoryPath, thresholdRatio }) {
  const percent = Math.round(thresholdRatio * 100);
  return [
    '### Flash 1214 省 token（已开启）',
    `- 长期记忆文件：\`${memoryPath}\``,
    '- 需要压缩时调用 `flash1214_compact`，摘要由你撰写：目标与约束/验收、下一步要做什么、这一步踩过的坑、关键路径与证据。压缩会用该摘要替换较早的上下文，并把摘要追加进长期记忆文件。',
    `- 上下文占用尽量不超过 ${percent}%（软目标，不是硬上限；任务大时可以超过）；任务完成后一定要压缩。`,
    '- 是否压缩、何时压缩、摘要强调哪些内容，由你判断。',
  ].join('\n');
}
