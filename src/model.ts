import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { Message } from '@earendil-works/pi-ai';
import type { ModelCaller, ModelRequest } from './pipeline.ts';
import { TASK_REMINDER, type Preset, type PromptMessage } from './preset.ts';

export const BASE_CHUNK_SIZE = 100;
export const BASE_MAX_INPUT_CHARS = 60000;
export const MAX_AUTO_INPUT_CHARS = 300000;
export const MAX_AUTO_CHUNK_SIZE = 500;

/** 根据模型上下文窗口大小动态计算默认分卷条数与字符预算，兼顾长上下文利用率与提炼精度。 */
export function resolveSummaryBudget(contextWindow?: number): { chunkSize: number; maxInputChars: number } {
  if (typeof contextWindow !== 'number' || !Number.isFinite(contextWindow) || contextWindow <= 100000) {
    return { chunkSize: BASE_CHUNK_SIZE, maxInputChars: BASE_MAX_INPUT_CHARS };
  }
  const maxInputChars = Math.min(MAX_AUTO_INPUT_CHARS, Math.max(BASE_MAX_INPUT_CHARS, Math.floor(contextWindow * 0.6)));
  const chunkSize = Math.min(MAX_AUTO_CHUNK_SIZE, Math.max(BASE_CHUNK_SIZE, Math.round(maxInputChars / 600)));
  return { chunkSize, maxInputChars };
}

export function createPiCaller(ctx: Pick<ExtensionContext, 'model' | 'modelRegistry' | 'thinkingLevel'>, preset: Preset, signal?: AbortSignal, modelId?: string, thinkingLevel?: string): { identity: string; model: string; contextWindow?: number; callModel: ModelCaller } {
  const slash = modelId?.indexOf('/') ?? -1;
  const selected = modelId === undefined ? ctx.model : ctx.modelRegistry.find(modelId.slice(0, slash), modelId.slice(slash + 1));
  if (!selected) throw new Error(modelId === undefined ? 'Pi 当前没有选定模型，请先使用 /model 选择' : 'Pi 中未找到模型：' + modelId + '；请使用已注册的 provider/model-id');
  const model = { ...selected };
  const rawThinking = thinkingLevel ?? ctx.thinkingLevel;
  const reasoning = rawThinking === 'off' ? undefined : (rawThinking as any);
  const identity = JSON.stringify({ provider: model.provider, id: model.id, api: model.api, baseUrl: model.baseUrl, reasoning, adapter: 2 });
  function message(value: PromptMessage): Message {
    if (value.role === 'system') return { role: 'system', content: value.content, timestamp: Date.now() };
    if (value.role === 'user') return { role: 'user', content: value.content, timestamp: Date.now() };
    return {
      role: 'assistant', content: [{ type: 'text', text: value.content }], api: model.api, provider: model.provider, model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop', timestamp: Date.now()
    };
  }
  return { identity, model: model.provider + '/' + model.id, contextWindow: model.contextWindow, async callModel(request: ModelRequest) {
    signal?.throwIfAborted();
    const messages: Message[] = [
      ...preset.before.map(message),
      message({ role: 'user', content: request.userPrompt }),
      ...preset.after.map(message),
      message({ role: 'system', content: request.systemPrompt }),
      message({ role: 'system', content: TASK_REMINDER })
    ];
    const stream = ctx.modelRegistry.streamSimple(model, { messages }, { reasoning, signal });
    const response = await stream.result();
    signal?.throwIfAborted();
    if (response.stopReason !== 'stop') throw new Error('Pi 模型响应未正常结束：' + response.stopReason + (response.errorMessage ? '；' + response.errorMessage : ''));
    if (/content_filter|safety|blocklist|prohibited_content|refusal/i.test(response.rawStopReason ?? '')) throw new Error('模型或提供商拒绝了本次内容，已保留完成卷');
    const content = response.content.filter(part => part.type === 'text').map(part => part.text).join('\n').trim();
    if (!content) throw new Error('Pi 模型返回空文本，已保留完成卷');
    return content;
  }};
}
