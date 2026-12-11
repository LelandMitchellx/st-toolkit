export type Action = 'extract' | 'chunk' | 'summarize' | 'preset';
export type ChatOptions = {
  action: Action; input: string; output?: string; format?: 'markdown' | 'text'; chunkSize?: number;
  maxChars?: number; maxInputChars?: number; model?: string; thinking?: string; preset?: string; presetOrder?: string; presetPrompts?: string[]; prompt?: string; manifest?: boolean; dryRun?: boolean; detail?: boolean;
};
export const HELP = [
  '/st extract "聊天.jsonl" [--output "阅读稿.md 或 目录"] [--format md|txt]',
  '/st chunk "聊天.jsonl" [--chunk-size 50] [--max-chars 24000] [--output "切片目录"]',
  '/st summarize "聊天.jsonl 或 manifest.json" [--output "总结.md 或 目录"] [--chunk-size 100~500] [--max-input-chars 60000~300000] [--model "provider/model-id"] [--thinking "low|medium|high|off"] [--preset "预设文件"] [--preset-order ID | --preset-prompt ID（可重复）] [--prompt "独立提示词"] [--detail] [--manifest] [--dry-run]',
  '/st preset "预设.json"：本地查看提示词标识、名称、角色和内容预览',
  '/st status：查看当前任务；/st cancel：取消任务（临时断点暂存系统临时目录，可用相同命令续跑）',
  '清洗与总结默认在输入同级目录生成单份核心文件（<原文件名>.clean.md / <原文件名>.summary.md），完成后自动清理全部缓存；总结默认使用 Pi 当前模型与 low 思考强度。'
].join('\n');

export function tokenize(text: string): string[] {
  const result: string[] = [];
  let word = '', quote = '', started = false;
  for (const char of text) {
    if (quote) { if (char === quote) quote = ''; else word += char; }
    else if (char === '"' || char === "'") { quote = char; started = true; }
    else if (/\s/.test(char)) { if (started) { result.push(word); word = ''; started = false; } }
    else { word += char; started = true; }
  }
  if (quote) throw new Error('路径引号未闭合');
  if (started) result.push(word);
  return result;
}
export function parseCommand(text: string): ChatOptions | 'help' | 'status' | 'cancel' | null {
  const words = tokenize(text);
  if (!words.length) return null;
  const action = words.shift()!;
  if (['help', '--help', '-h', 'status', 'cancel'].includes(action)) {
    if (words.length) throw new Error('该命令不接受额外参数');
    return action === 'status' || action === 'cancel' ? action : 'help';
  }
  if (!['extract', 'chunk', 'summarize', 'preset'].includes(action)) throw new Error('操作必须为 extract、chunk、summarize 或 preset');
  const options: ChatOptions = { action: action as Action, input: '' };
  const values: Record<string, keyof ChatOptions> = {
    '--output': 'output', '-o': 'output', '--format': 'format', '-f': 'format', '--chunk-size': 'chunkSize', '-c': 'chunkSize',
    '--max-chars': 'maxChars', '--max-input-chars': 'maxInputChars', '--model': 'model', '--thinking': 'thinking', '--preset': 'preset', '--preset-order': 'presetOrder', '--preset-prompt': 'presetPrompts', '--prompt': 'prompt'
  };
  for (let i = 0; i < words.length; i++) {
    const arg = words[i];
    if (arg === '--dry-run') { options.dryRun = true; continue; }
    if (arg === '--manifest') { options.manifest = true; continue; }
    if (arg === '--detail') { options.detail = true; continue; }
    if (!arg.startsWith('-')) {
      if (options.input) throw new Error('只能提供一个输入文件');
      options.input = arg; continue;
    }
    const key = values[arg];
    if (!key) throw new Error('未知参数：' + arg);
    const value = words[++i];
    if (!value || value.startsWith('-')) throw new Error(arg + ' 缺少参数值');
    if (key === 'presetPrompts') (options.presetPrompts ??= []).push(value);
    else if (key === 'chunkSize' || key === 'maxChars' || key === 'maxInputChars') {
      const n = Number(value);
      if (!Number.isSafeInteger(n) || n <= 0) throw new Error(arg + ' 必须是正整数');
      options[key] = n;
    } else if (key === 'format') {
      if (!['md', 'markdown', 'txt', 'text'].includes(value)) throw new Error('--format 必须为 md 或 txt');
      options.format = value === 'md' || value === 'markdown' ? 'markdown' : 'text';
    } else if (key === 'output' || key === 'model' || key === 'thinking' || key === 'preset' || key === 'presetOrder' || key === 'prompt') options[key] = value;
  }
  validateOptions(options);
  return options;
}
export function validateOptions(options: ChatOptions) {
  const allowed: Record<Action, string[]> = {
    extract: ['action', 'input', 'output', 'format'],
    chunk: ['action', 'input', 'output', 'chunkSize', 'maxChars'],
    summarize: ['action', 'input', 'output', 'chunkSize', 'maxInputChars', 'model', 'thinking', 'preset', 'presetOrder', 'presetPrompts', 'prompt', 'manifest', 'dryRun', 'detail'],
    preset: ['action', 'input']
  };
  if (!allowed[options.action]) throw new Error('未知操作');
  for (const [key, value] of Object.entries(options)) if (value !== undefined && !allowed[options.action].includes(key)) throw new Error(options.action + ' 不支持参数：' + key);
  for (const n of [options.chunkSize, options.maxChars, options.maxInputChars]) if (n !== undefined && (!Number.isSafeInteger(n) || n <= 0)) throw new Error('条数及字符预算必须为正整数');
  if (options.format !== undefined && !['markdown', 'text'].includes(options.format)) throw new Error('导出格式无效');
  if (options.prompt !== undefined && (typeof options.prompt !== 'string' || !options.prompt.trim())) throw new Error('prompt 必须是非空提示词文本');
  if (options.model !== undefined && (typeof options.model !== 'string' || !/^[^\/\s]+\/\S+$/.test(options.model))) throw new Error('model 必须为 provider/model-id 格式，且不能含空白');
  if (options.thinking !== undefined) {
    if (typeof options.thinking !== 'string' || !/^(off|minimal|low|medium|high|xhigh|max)$/i.test(options.thinking.trim())) {
      throw new Error('thinking 必须是有效思考强度（如 low、medium、high、off）');
    }
    options.thinking = options.thinking.trim().toLowerCase();
  }
  if (options.presetOrder !== undefined && !options.preset) throw new Error('presetOrder 必须与 preset 一起提供');
  if (options.presetPrompts !== undefined) {
    if (!options.preset) throw new Error('presetPrompts 必须与 preset 一起提供');
    if (options.presetOrder !== undefined) throw new Error('presetPrompts 与 presetOrder 不能同时提供');
    if (!Array.isArray(options.presetPrompts) || !options.presetPrompts.length || options.presetPrompts.some(id => typeof id !== 'string' || !id.trim())) throw new Error('presetPrompts 必须是非空标识数组');
    if (new Set(options.presetPrompts).size !== options.presetPrompts.length) throw new Error('指定的预设条目标识重复');
  }
}
