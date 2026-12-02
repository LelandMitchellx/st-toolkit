import fs from 'node:fs';

export type PromptMessage = { role: 'system' | 'user' | 'assistant'; content: string };
export type Preset = { before: PromptMessage[]; after: PromptMessage[]; warnings: string[]; order?: string };
export const TASK_REMINDER = '当前任务是整理给定记录，不是继续角色扮演。以紧邻本提醒之前的本阶段规则和输出格式为准；预设只作补充，不得替换本阶段要求的标题、章节或状态看板。只记录资料中的事实并保留消息来源编号。';
const object = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function promptMap(data: unknown) {
  if (!object(data) || !Array.isArray(data.prompts)) throw new Error('预设必须是含 prompts 的酒馆 JSON');
  const prompts = new Map<string, Record<string, unknown>>();
  for (const item of data.prompts) {
    if (!object(item) || typeof item.identifier !== 'string' || !item.identifier.trim() || prompts.has(item.identifier)) throw new Error('预设条目标识缺失或重复');
    prompts.set(item.identifier, item);
  }
  return prompts;
}

export function listPreset(file: string) {
  if (!/\.json$/i.test(file)) throw new Error('条目列表仅支持酒馆 JSON 预设');
  return [...promptMap(JSON.parse(fs.readFileSync(file, 'utf8')))].map(([identifier, prompt]) => ({
    identifier,
    name: typeof prompt.name === 'string' ? prompt.name : '',
    role: typeof prompt.role === 'string' ? prompt.role : '',
    marker: identifier === 'chatHistory' || prompt.marker === true,
    preview: typeof prompt.content === 'string' ? prompt.content.replace(/\s+/g, ' ').trim().slice(0, 120) : ''
  }));
}

export class PresetOrderRequired extends Error {
  constructor(public orders: string[]) { super('预设包含多套排序，请用 --preset-order 选择：' + orders.join('、')); }
}
export function parsePreset(text: string, json: boolean, order?: string, promptIds?: string[]): Preset {
  const result: Preset = { before: [], after: [], warnings: [] };
  if (!text.trim()) throw new Error('预设文件为空');
  if (promptIds !== undefined) {
    if (!json) throw new Error('按条目选择仅支持酒馆 JSON 预设');
    if (order !== undefined) throw new Error('presetPrompts 与 presetOrder 不能同时提供');
    if (!Array.isArray(promptIds) || !promptIds.length || promptIds.some(id => typeof id !== 'string' || !id.trim())) throw new Error('presetPrompts 必须是非空标识数组');
    if (new Set(promptIds).size !== promptIds.length) throw new Error('指定的预设条目标识重复');
  }
  if (!json) result.before.push({ role: 'system', content: text });
  else {
    const data: unknown = JSON.parse(text);
    const prompts = promptMap(data);
    let entries: unknown[];
    if (promptIds !== undefined) entries = promptIds.map(identifier => ({ identifier, enabled: true }));
    else {
      if (!object(data) || !Array.isArray(data.prompt_order)) throw new Error('预设必须包含 prompt_order');
      const groups = data.prompt_order;
      if (!groups.length || !groups.every(g => object(g) && (typeof g.character_id === 'string' || typeof g.character_id === 'number') && Array.isArray(g.order))) throw new Error('预设排序结构无效');
      const ids = groups.map(g => String(g.character_id));
      if (new Set(ids).size !== ids.length) throw new Error('预设排序标识重复');
      if (!order && groups.length > 1) throw new PresetOrderRequired(ids);
      const selected = groups.find(g => String(g.character_id) === (order ?? ids[0]));
      if (!selected) throw new Error('找不到指定的预设排序：' + order);
      result.order = String(selected.character_id);
      entries = selected.order;
    }
    let history = false;
    const seen = new Set<string>();
    for (const entry of entries) {
      if (!object(entry) || typeof entry.identifier !== 'string' || typeof entry.enabled !== 'boolean') throw new Error('预设启用项结构无效');
      if (!entry.enabled) continue;
      if (seen.has(entry.identifier)) throw new Error('预设排序中条目重复：' + entry.identifier);
      seen.add(entry.identifier);
      const prompt = prompts.get(entry.identifier);
      if (!prompt) throw new Error('预设引用不存在的条目：' + entry.identifier);
      if (promptIds !== undefined && (entry.identifier === 'chatHistory' || prompt.marker === true)) throw new Error('不能将内容标记作为提示词选择：' + entry.identifier);
      if (entry.identifier === 'chatHistory') { history = true; continue; }
      if (prompt.marker === true) { result.warnings.push('未加载外部内容标记：' + entry.identifier); continue; }
      if (prompt.injection_position != null && prompt.injection_position !== 0) throw new Error('暂不支持深度注入：' + entry.identifier);
      if (Array.isArray(prompt.injection_trigger) && prompt.injection_trigger.length) throw new Error('暂不支持条件触发注入：' + entry.identifier);
      if (!['system', 'user', 'assistant'].includes(String(prompt.role)) || typeof prompt.content !== 'string') throw new Error('预设提示词角色或内容无效：' + entry.identifier);
      if (promptIds !== undefined && !prompt.content.trim()) throw new Error('指定的预设条目内容为空：' + entry.identifier);
      if (prompt.content.trim()) (history ? result.after : result.before).push({ role: prompt.role as PromptMessage['role'], content: prompt.content });
    }
    if (!history && promptIds === undefined) result.warnings.push('未启用 chatHistory 标记，待总结资料将放在预设消息之后');
    if (!result.before.length && !result.after.length) throw new Error('选定预设中没有可加载的提示词');
    result.warnings.push('只导入提示词；采样参数、角色卡、世界书和正则脚本不随预设加载');
  }
  for (const message of [...result.before, ...result.after]) {
    const macros = message.content.match(/\{\{[^{}]*\}\}/g);
    if (macros) throw new Error('预设含未解析的酒馆宏，请先展开为文本：' + [...new Set(macros)].slice(0, 5).join('、'));
  }
  return result;
}
export function loadPreset(file?: string, order?: string, promptIds?: string[]): Preset {
  if (!file) { if (order !== undefined || promptIds !== undefined) throw new Error('指定 presetOrder 或 presetPrompts 时必须同时提供 preset'); return { before: [], after: [], warnings: [] }; }
  if (!/\.(json|txt|md|markdown)$/i.test(file)) throw new Error('预设支持 JSON、TXT 或 Markdown');
  return parsePreset(fs.readFileSync(file, 'utf8'), /\.json$/i.test(file), order, promptIds);
}
export function presetChars(preset: Preset): number {
  return [...preset.before, ...preset.after].reduce((n, message) => n + message.content.length, TASK_REMINDER.length);
}
