import fs from 'node:fs';
import path from 'node:path';
import { Type } from 'typebox';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { streamExtractToFile, streamChunkFile } from './extract.ts';
import { runPipeline } from './pipeline.ts';
import { createPiCaller, resolveSummaryBudget } from './model.ts';
import { loadPreset, listPreset, parsePreset, presetChars, PresetOrderRequired } from './preset.ts';
import { withOutputLocks } from './files.ts';
import { parseCommand, validateOptions, HELP, type ChatOptions } from './command.ts';

export async function runChat(options: ChatOptions, ctx: ExtensionContext, signal: AbortSignal, onProgress: (text: string) => void) {
  validateOptions(options);
  if (!options.input.trim()) throw new Error('请提供聊天文件或切片清单路径');
  const input = path.resolve(ctx.cwd, options.input);
  if (!fs.statSync(input).isFile()) throw new Error('输入必须是文件');
  const stem = path.basename(input).replace(/\.[^.]+$/, '');
  const output = options.output ? path.resolve(ctx.cwd, options.output) : undefined;
  signal.throwIfAborted();
  if (options.action === 'preset') return { action: options.action, input, prompts: listPreset(input) };
  if (options.action === 'extract') {
    const ext = options.format === 'text' ? '.txt' : '.md';
    const isFileTarget = Boolean(output && /\.(md|txt)$/i.test(output) && (!fs.existsSync(output) || !fs.statSync(output).isDirectory()));
    const reportPath = output
      ? (isFileTarget ? output : path.join(output, `${stem}.clean${ext}`))
      : path.join(path.dirname(input), `${stem}.clean${ext}`);
    return withOutputLocks([reportPath], async () => {
      fs.mkdirSync(path.dirname(reportPath), { recursive: true });
      onProgress('正在本地清洗与导出');
      const result = await streamExtractToFile(input, reportPath, { format: options.format, signal });
      return { action: options.action, reportPath, totalMessages: result.totalTurns, totalRounds: result.totalRounds, totalChars: result.totalChars };
    });
  }
  if (options.action === 'chunk') {
    const baseDir = output ?? path.dirname(input);
    const cacheDir = path.basename(baseDir) === stem ? baseDir : path.join(baseDir, stem);
    return withOutputLocks([cacheDir], async () => {
      onProgress('正在本地清洗与切片');
      const result = await streamChunkFile(input, options.chunkSize ?? 50, cacheDir, { maxChars: options.maxChars ?? 24000, signal });
      if (!result.totalTurns) throw new Error('输入中没有有效消息');
      return { action: options.action, manifestPath: path.join(cacheDir, 'manifest.json'), totalMessages: result.totalTurns, totalChunks: result.chunkManifest.length };
    });
  }
  const presetPath = options.preset ? path.resolve(ctx.cwd, options.preset) : undefined;
  let preset;
  try { preset = loadPreset(presetPath, options.presetOrder, options.presetPrompts); }
  catch (error) {
    if (!(error instanceof PresetOrderRequired) || !ctx.hasUI || error.orders.length > 4) throw error;
    const selected = await ctx.ui.select('选择预设启用排序', error.orders);
    if (!selected) throw new Error('已取消预设选择');
    preset = loadPreset(presetPath, selected, options.presetPrompts);
  }
  if (options.prompt !== undefined) preset.before.push(...parsePreset(options.prompt, false).before);
  for (const warning of preset.warnings) onProgress(warning);
  onProgress('预设消息 ' + (preset.before.length + preset.after.length) + ' 条，占用字符 ' + presetChars(preset));
  const thinking = options.thinking ?? (ctx.thinkingLevel === 'off' ? 'off' : 'low');
  const caller = options.dryRun
    ? { identity: 'dry-run', model: undefined, contextWindow: options.model === undefined ? ctx.model?.contextWindow : undefined, callModel: async () => { throw new Error('预览不得调用模型'); } }
    : createPiCaller(ctx, preset, signal, options.model, thinking);
  const autoBudget = resolveSummaryBudget(caller.contextWindow);
  const chunkSize = options.chunkSize ?? autoBudget.chunkSize;
  const maxInputChars = options.maxInputChars ?? autoBudget.maxInputChars;
  if (!options.dryRun) onProgress('使用 Pi 模型：' + caller.model);
  onProgress(`分卷预算：目标 ${chunkSize} 条/卷，请求上限 ${maxInputChars} 字符`);
  const result = await runPipeline({
    input, manifest: options.manifest ?? path.basename(input).toLowerCase() === 'manifest.json', output,
    chunkSize, maxInputChars, dryRun: options.dryRun, detail: options.detail,
    callModel: caller.callModel, modelIdentity: caller.identity, promptChars: presetChars(preset),
    presetIdentity: JSON.stringify({ version: 1, before: preset.before, after: preset.after }), protectedFiles: presetPath ? [presetPath] : [], signal, onProgress
  });
  return { action: options.action, ...result, model: caller.model, warnings: preset.warnings };
}

export default function stToolkit(pi: ExtensionAPI) {
  let active: { controller: AbortController; progress: string; action: string } | undefined;
  const resultText = (details: unknown) => JSON.stringify(details, null, 2);
  async function execute(options: ChatOptions, ctx: ExtensionContext, signal?: AbortSignal, update?: (text: string) => void) {
    if (active) throw new Error('已有酒馆任务运行；使用 /st status 查看或 /st cancel 取消');
    const controller = new AbortController();
    const abort = () => controller.abort(signal?.reason);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    const job = { controller, progress: '准备任务', action: options.action };
    active = job;
    try {
      return await runChat(options, ctx, controller.signal, text => {
        job.progress = text;
        ctx.ui.setStatus('st-toolkit', '酒馆：' + text);
        update?.(text);
      });
    } finally {
      signal?.removeEventListener('abort', abort);
      if (active === job) active = undefined;
      ctx.ui.setStatus('st-toolkit', undefined);
    }
  }
  pi.registerTool({
    name: 'st_chat', label: '酒馆聊天工具',
    description: '本地提取、脱水、导出或切片 SillyTavern JSONL / 简单 TXT / 本工具阅读 Markdown；总结默认使用 Pi 当前模型，也可用 model 指定已注册模型，认证由 Pi 处理；支持直接传入 prompt 提示词文本、可选预设和按 identifier 选择提示词。preset 操作本地列出酒馆 JSON 提示词标识、名称、角色和简短预览。聊天操作默认只返回路径和统计。',
    parameters: Type.Object({
      action: Type.Union([Type.Literal('extract'), Type.Literal('chunk'), Type.Literal('summarize'), Type.Literal('preset')]),
      input: Type.String({ description: '聊天文件、manifest.json 或 preset 操作的酒馆 JSON 预设路径，相对当前工作目录' }),
      output: Type.Optional(Type.String({ description: 'extract/summarize 为输出文件或目录（省略时在输入同级目录生成 <文件名>.clean.md 或 <文件名>.summary.md）；chunk 为切片目录' })),
      format: Type.Optional(Type.Union([Type.Literal('markdown'), Type.Literal('text')])),
      chunkSize: Type.Optional(Type.Integer({ minimum: 1, description: '每卷目标消息数，保留完整问答；chunk 默认50，summarize 按模型上下文自动适配（100~500）' })),
      maxChars: Type.Optional(Type.Integer({ minimum: 1, description: '仅切片：正文字符预算，默认24000' })),
      maxInputChars: Type.Optional(Type.Integer({ minimum: 1, description: '仅总结：整个请求的字符预算，默认按模型上下文自动适配（60000~300000），不等于 token 数' })),
      model: Type.Optional(Type.String({ minLength: 3, description: '仅总结：Pi 已注册模型，格式为 provider/model-id；省略时使用当前模型，不切换主会话模型' })),
      thinking: Type.Optional(Type.String({ description: '仅总结：思考强度，支持 low、medium、high、off 等；默认采用 low 以加快提炼速度并降低拦截风险' })),
      preset: Type.Optional(Type.String({ description: '仅总结：可选 TXT/Markdown 提示词或酒馆 JSON 预设路径' })),
      presetOrder: Type.Optional(Type.String({ description: '酒馆 JSON 中选用的 prompt_order character_id' })),
      presetPrompts: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1, uniqueItems: true, description: '仅总结：按此顺序只加载指定 identifier，忽略启用状态，不能与 presetOrder 同用' })),
      prompt: Type.Optional(Type.String({ minLength: 1, description: '仅总结：直接传入独立提示词文本，作为 system 消息放在资料之前；可单独使用或追加到预设前置消息之后' })),
      manifest: Type.Optional(Type.Boolean({ description: '输入是否为切片清单；默认根据文件名 manifest.json 识别' })),
      dryRun: Type.Optional(Type.Boolean({ description: '仅总结：本地预览切片及预设预算，不调用模型' })),
      detail: Type.Optional(Type.Boolean({ description: '仅总结：启用详细编年史与状态台账模式；默认输出精简故事梗概' }))
    }),
    async execute(_id, params, signal, onUpdate, ctx) {
      const details = await execute(params, ctx, signal, text => onUpdate?.({ content: [{ type: 'text', text }], details: {} }));
      return { content: [{ type: 'text', text: resultText(details) }], details };
    }
  });
  pi.registerCommand('st', {
    description: '酒馆提取、切片、Pi 模型总结；/st help 查看参数，/st status 或 /st cancel 管理任务',
    getArgumentCompletions(prefix) {
      const items = [
        { value: 'extract', label: 'extract', description: '本地清洗并导出阅读稿' },
        { value: 'chunk', label: 'chunk', description: '按完整问答切片，生成消息清单' },
        { value: 'summarize', label: 'summarize', description: '使用 Pi 当前或指定模型逐卷总结并汇总' },
        { value: 'preset', label: 'preset', description: '查看预设提示词标识、名称与预览' },
        { value: 'status', label: 'status', description: '查看当前任务与阶段' },
        { value: 'cancel', label: 'cancel', description: '取消任务（临时断点暂存系统临时目录）' },
        { value: 'help', label: 'help', description: '查看命令帮助与参数' }
      ].filter(item => item.value.startsWith(prefix));
      return items.length ? items : null;
    },
    async handler(args, ctx) {
      try {
        let options = parseCommand(args);
        if (options === 'help') { ctx.ui.notify(HELP, 'info'); return; }
        if (options === 'status') { ctx.ui.notify(active ? active.action + '：' + active.progress : '没有运行中的酒馆任务', 'info'); return; }
        if (options === 'cancel') { active?.controller.abort(new Error('用户取消任务')); ctx.ui.notify(active ? '已请求取消；临时断点暂存系统临时目录，可用相同命令续跑' : '没有运行中的酒馆任务', 'info'); return; }
        if (!options) {
          if (!ctx.hasUI) throw new Error(HELP);
          const choice = await ctx.ui.select('酒馆聊天工具', ['提取为阅读稿', '按完整问答切片', '使用 Pi 当前模型总结', '查看预设条目']);
          if (!choice) return;
          options = { action: choice === '提取为阅读稿' ? 'extract' : choice === '按完整问答切片' ? 'chunk' : choice === '使用 Pi 当前模型总结' ? 'summarize' : 'preset', input: '' };
        }
        if (!options.input) {
          if (!ctx.hasUI) throw new Error('请提供输入文件路径');
          const input = await ctx.ui.input(options.action === 'preset' ? '酒馆 JSON 预设路径' : '聊天文件或切片清单路径');
          if (!input?.trim()) return;
          options.input = input.trim().replace(/^"(.*)"$/, '$1');
        }
        // 命令立即返回，让长任务运行时仍可使用 status/cancel。
        void execute(options, ctx).then(details => {
          pi.sendMessage({ customType: 'st-toolkit', content: resultText(details), display: true }, { triggerTurn: false });
        }).catch(error => {
          ctx.ui.notify('酒馆任务停止：' + (error instanceof Error ? error.message : String(error)) + '；临时断点已暂存系统临时目录，可用相同命令续跑。', 'error');
        });
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), 'error'); }
    }
  });
  pi.on('session_shutdown', async () => { active?.controller.abort(new Error('Pi 正在关闭')); });
  pi.on('session_before_switch', async () => { active?.controller.abort(new Error('Pi 会话将切换')); });
}
