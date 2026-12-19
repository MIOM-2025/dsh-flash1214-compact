/**
 * Pure helpers for dsh-flash1214-compact.
 * No host imports: these functions are unit-tested standalone.
 */

export const PLUGIN_KIND = 'flash1214-compact';
export const TOOL_NAME = 'flash1214_compact';
export const MEMORY_TOOL_NAME = 'flash1214_memory';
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
    minStepsBetweenCompactions: positiveInteger(source.minStepsBetweenCompactions, 2),
    maxMemoryChars: positiveInteger(source.maxMemoryChars, 8000),
    dataDir: typeof source.dataDir === 'string' ? source.dataDir.trim() : '',
  };
}

/**
 * Whether the per-step reminder should be shown.
 * Too frequent: after a compaction, skip the next steps until the minimum gap passes.
 * Too rare: once the context reaches the soft target, always remind.
 */
export function shouldRemindStep({ step, lastCompactStep, ratio, thresholdRatio, minStepsBetweenCompactions }) {
  const overSoft = typeof ratio === 'number' && Number.isFinite(ratio) && ratio >= thresholdRatio;
  if (overSoft) return true;
  const gap = Number.isFinite(minStepsBetweenCompactions) && minStepsBetweenCompactions > 0 ? minStepsBetweenCompactions : 2;
  if (lastCompactStep > 0 && step - lastCompactStep < gap) return false;
  return true;
}

/** Validate the fixed route section (已完成 / 下一步 / 未来计划). Returns '' when valid. */
export function validateRoute(text) {
  const lines = String(text ?? '').split(/\r?\n/);
  let start = -1;
  for (let index = 0; index < lines.length; index += 1) {
    if (/^#{2,3}\s*\[\s*(10|[1-9])\s*\]\s*.*任务路线/.test(lines[index])) { start = index; break; }
  }
  if (start < 0) {
    return '长期记忆 md 必须固定包含任务路线区块「## [10] 任务路线」：已完成（每步一条简短记录）、下一步、未来计划。';
  }
  const body = [];
  for (let index = start + 1; index < lines.length; index += 1) {
    if (/^#{2,3}\s/.test(lines[index])) break;
    body.push(lines[index]);
  }
  const route = body.join('\n');
  const missing = [];
  if (!/已完成|已做/.test(route)) missing.push('已完成');
  if (!/下一步/.test(route)) missing.push('下一步');
  if (!/未来/.test(route)) missing.push('未来计划');
  if (missing.length > 0) {
    return `任务路线区块缺少：${missing.join('、')}；需写明已完成（每步一句）、下一步、未来计划。`;
  }
  if (!/^\s*[-*]\s+\S/m.test(route)) {
    return '任务路线区块需要实际内容（已完成步骤列表、下一步、未来计划），不能为空。';
  }
  return '';
}

/** Validate the AI-rewritten memory md. Returns an error string, or '' when valid. */
export function validateMemory(markdown, maxChars) {
  const text = String(markdown ?? '');
  if (text.length > maxChars) {
    return `长期记忆过长（${text.length} 字符 > ${maxChars}）；先审核整份 md，删掉过远/不重要的条目（0 级）再写。`;
  }
  if (/\[\s*0\s*\]/.test(text)) {
    return '不要写入 0 级条目：0 级=直接遗忘，应从 md 中删除，不能写进 md。';
  }
  for (const line of text.split(/\r?\n/)) {
    if (!/^#{2,3}\s/.test(line)) continue;
    if (!/^#{2,3}\s*\[\s*(10|[1-9])\s*\]\s+\S/.test(line)) {
      return `条目需形如「## [1-10] 标题」，当前行不合法：${line.slice(0, 40)}`;
    }
  }
  const routeProblem = validateRoute(text);
  if (routeProblem) return routeProblem;
  return '';
}

export const ROUTE_TEMPLATE = [
  '## [10] 任务路线',
  '- 目标：这个任务最终要达成什么',
  '- 已完成：',
  '  - step N：一句话说明这一步做了什么',
  '- 下一步：接下来马上要做什么',
  '- 未来计划：后面计划做哪些步骤、还有什么待办',
].join('\n');

export function memoryHistoryFilename(step, now) {
  const order = String(Math.max(0, Math.floor(Number(step) || 0))).padStart(4, '0');
  const stamp = String(now ?? new Date().toISOString()).replace(/[:.]/g, '-');
  return `step-${order}-${stamp}.md`;
}

export const MEMORY_GUIDE = '长期记忆 md 规则：条目以「## [等级] 标题」开头，等级 1–10（10=绝对不能遗忘，1=几乎可忽略）；等级 0=直接遗忘/删除，不写入 md。md 必须固定包含任务路线区块「## [10] 任务路线」：写清已完成（每一步一条简短记录：step N：这一步做了什么）、下一步要做什么、未来计划要做什么；每次压缩都要更新该区块——把本步加进已完成、更新下一步与未来计划，旧步骤的简短记录保留（需要细节时可用 flash1214_memory 的 history 参数读旧版 md 回顾）。每次压缩前先用 flash1214_memory 读整份 md：删除过远/不重要（0 级）的条目、更新等级、补充重要记忆，再把重写后的整份 md 传给 flash1214_compact 的 memory 参数；summary 不要复述 md 里的条目。';

export const STEP_REMINDER_RULE = '本步完成：进入下一步前，如有不再需要的细节，就调用 flash1214_compact 压缩（目标·下一步·踩过的坑）。每步都可压，不必等任务结束；别太频繁也别等太满。';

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
    '条目格式：## [等级] 标题（等级 1–10；10=绝不能忘；0=直接删除、不写入）。',
    '固定任务路线区块（每次压缩都要更新：把本步加进已完成，更新下一步与未来计划，旧步骤一句话记录保留）：',
    '',
    ...ROUTE_TEMPLATE.split('\n'),
    '',
    '每次压缩前先读整份 md，删除过远/不重要的条目后重写。关闭插件不会删除本文件。',
    '',
    '',
  ].join('\n');
}

export function memoryBlock(summary, meta = {}) {
  const step = meta.step ? ` · step ${meta.step}` : '';
  return `## [5] ${meta.now ?? new Date().toISOString()}${step}\n\n${String(summary).trim()}\n\n---\n\n`;
}

export function buildStepReminderText(ratio) {
  const suffix = typeof ratio === 'number' && Number.isFinite(ratio)
    ? `（当前上下文占用约 ${Math.round(ratio * 100)}%）`
    : '';
  return STEP_REMINDER_RULE + suffix;
}

export function buildTurnEndReminderText() {
  return '本轮工作即将结束，上下文里还有未压缩的工作。请先调用 flash1214_memory 读整份长期记忆 md、审核清理（删掉过远/不重要的条目），再调用 flash1214_compact 传 summary 与重写后的 memory，最后给出简短收尾；不要重复已完成的工作。';
}

export function buildContextText({ memoryPath, thresholdRatio }) {
  const percent = Math.round(thresholdRatio * 100);
  return [
    '### Flash 1214 省 token（已开启）',
    `- 长期记忆文件：\`${memoryPath}\``,
    `- 压缩时机：${STEP_REMINDER_RULE} 是否压缩、何时压缩、强调什么，由你判断；换阶段、旧细节不再需要、或接近软目标时最合适。`,
    '- ' + MEMORY_GUIDE,
    '- 调用：先用 `flash1214_memory` 读整份 md，再用 `flash1214_compact({ summary, memory })`：summary 只写当前进度/下一步/踩过的坑（不复述 md），memory 是审核整理后的整份 md。',
    '- 旧版回顾：每次全量重写前插件会自动把旧版 md 备份到 `memory-history/<会话id>/`；需要细节时用 `flash1214_memory({ history: "list" })` 列出旧版、`flash1214_memory({ history: "文件名" })` 读某份旧版。',
    `- 上下文占用尽量不超过 ${percent}%（软目标，不是硬上限，任务大时可以超过）。`,
  ].join('\n');
}
