import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'bun:test';
import type { ExtensionContext } from '@earendil-works/pi-coding-agent';
import type { AssistantMessage, Context } from '@earendil-works/pi-ai';
import { createPiCaller, resolveSummaryBudget } from '../src/model.ts';
import { runPipeline } from '../src/pipeline.ts';
import { parsePreset, TASK_REMINDER } from '../src/preset.ts';
import { chunkResponse, finalResponse } from './test-helpers.ts';

type PiContext = Pick<ExtensionContext, 'model' | 'modelRegistry' | 'thinkingLevel'>;
function mockContext() {
  const model: NonNullable<PiContext['model']> = { id: 'test', name: 'Test', provider: 'pi-test', api: 'openai-completions', baseUrl: 'https://test.invalid/v1', reasoning: true, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100000, maxTokens: 8192 };
  const response: AssistantMessage = { role: 'assistant', content: [{ type: 'text', text: '模型结果' }], api: model.api, provider: model.provider, model: model.id, stopReason: 'stop', timestamp: 0, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
  const models = [model, { ...model, id: 'org/target', name: 'Target', provider: 'other', baseUrl: 'https://other.invalid/v1' }];
  const calls: { model: typeof model; context: Context; options: { reasoning?: string; signal?: AbortSignal } }[] = [];
  const registry = {
    find(provider: string, id: string) { return models.find(model => model.provider === provider && model.id === id); },
    streamSimple(selected: typeof model, context: Context, options: typeof calls[number]['options']) {
      calls.push({ model: selected, context, options }); return { result: async () => response };
    }
  };
  const ctx: PiContext = { model, thinkingLevel: 'high', modelRegistry: registry as unknown as PiContext['modelRegistry'] };
  return { ctx, response, calls, models };
}

test('只使用 Pi registry，并固定当前模型与推理设置；预设保留消息角色和位置', async () => {
  const { ctx, calls } = mockContext();
  const preset = { before: [{ role: 'system' as const, content: '预设前置' }, { role: 'assistant' as const, content: '示例' }], after: [{ role: 'user' as const, content: '预设后置' }], warnings: [] };
  const caller = createPiCaller(ctx, preset);
  ctx.model = { ...ctx.model!, id: 'changed' }; ctx.thinkingLevel = 'low';
  assert.equal(await caller.callModel({ phase: 'chunk', systemPrompt: '总结规则', userPrompt: '本卷资料' }), '模型结果');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model.id, 'test');
  assert.equal(calls[0].options.reasoning, 'high');
  assert.equal(Object.hasOwn(calls[0].options, 'temperature'), false);
  assert.equal(calls[0].context.tools, undefined);
  assert.deepEqual(calls[0].context.messages.map(m => m.role), ['system', 'assistant', 'user', 'user', 'system', 'system']);
  assert.equal(calls[0].context.messages.at(-2)?.content, '总结规则');
  assert.equal(calls[0].context.messages.at(-1)?.content, TASK_REMINDER);
  assert.doesNotMatch(caller.identity, /apiKey|token|authorization/i);
});

test('长度截断、错误、取消、工具响应、空文本及明确拒答不能作为成功结果', async () => {
  for (const reason of ['length', 'error', 'aborted', 'toolUse'] as const) {
    const { ctx, response } = mockContext(); response.stopReason = reason;
    await assert.rejects(createPiCaller(ctx, parsePreset('规则', false)).callModel({ phase: 'chunk', systemPrompt: '', userPrompt: '' }), /未正常结束/);
  }
  const { ctx, response } = mockContext(); response.content = [];
  await assert.rejects(createPiCaller(ctx, parsePreset('规则', false)).callModel({ phase: 'chunk', systemPrompt: '', userPrompt: '' }), /空文本/);
  response.content = [{ type: 'text', text: 'blocked' }]; response.rawStopReason = 'SAFETY';
  await assert.rejects(createPiCaller(ctx, parsePreset('规则', false)).callModel({ phase: 'chunk', systemPrompt: '', userPrompt: '' }), /拒绝/);
});

test('没有当前模型或调用前取消，不会请求提供商；关闭推理时不传 reasoning', async () => {
  const { ctx, calls } = mockContext();
  assert.throws(() => createPiCaller({ ...ctx, model: undefined }, parsePreset('规则', false)), /没有选定模型/);
  const controller = new AbortController(); controller.abort(new Error('取消'));
  await assert.rejects(createPiCaller(ctx, parsePreset('规则', false), controller.signal).callModel({ phase: 'chunk', systemPrompt: '', userPrompt: '' }), /取消/);
  assert.equal(calls.length, 0);
  ctx.thinkingLevel = 'off';
  await createPiCaller(ctx, parsePreset('规则', false)).callModel({ phase: 'chunk', systemPrompt: '', userPrompt: '' });
  assert.equal(calls[0].options.reasoning, undefined);
});


test('指定注册模型不切换主会话，也不要求存在当前模型，并固定实际模型及缓存身份', async () => {
  const { ctx, calls, models } = mockContext();
  const preset = parsePreset('规则', false);
  const current = ctx.model;
  const fallback = createPiCaller(ctx, preset);
  const caller = createPiCaller(ctx, preset, undefined, 'other/org/target');
  assert.equal(ctx.model, current);
  assert.equal(caller.model, 'other/org/target');
  assert.notEqual(caller.identity, fallback.identity);
  ctx.model = undefined;
  const withoutCurrent = createPiCaller(ctx, preset, undefined, 'other/org/target');
  assert.equal(withoutCurrent.identity, caller.identity);
  models[1].id = 'changed';
  ctx.thinkingLevel = 'low';
  for (const selected of [caller, withoutCurrent]) {
    await selected.callModel({ phase: 'final', systemPrompt: '汇总规则', userPrompt: '资料' });
  }
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.model.provider, 'other');
    assert.equal(call.model.id, 'org/target');
    assert.equal(call.model.baseUrl, 'https://other.invalid/v1');
    assert.equal(call.options.reasoning, 'high');
  }
});

test('未知指定模型直接报错，不回退当前模型且不发起请求', () => {
  const { ctx, calls } = mockContext();
  assert.throws(() => createPiCaller(ctx, parsePreset('规则', false), undefined, 'other/missing'), /未找到模型/);
  assert.equal(ctx.model?.id, 'test');
  assert.equal(calls.length, 0);
});

test('明确指定思考强度时覆盖会话设置并反映在推理选项与缓存身份中', async () => {
  const { ctx, calls } = mockContext();
  const preset = parsePreset('规则', false);
  ctx.thinkingLevel = 'high';
  const lowCaller = createPiCaller(ctx, preset, undefined, undefined, 'low');
  const offCaller = createPiCaller(ctx, preset, undefined, undefined, 'off');
  assert.notEqual(lowCaller.identity, offCaller.identity);
  await lowCaller.callModel({ phase: 'chunk', systemPrompt: '', userPrompt: '' });
  await offCaller.callModel({ phase: 'chunk', systemPrompt: '', userPrompt: '' });
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.reasoning, 'low');
  assert.equal(calls[1].options.reasoning, undefined);
});

test('总结预算按模型 contextWindow 动态适配并封顶，且与管道联动', async () => {
  assert.deepEqual(resolveSummaryBudget(undefined), { chunkSize: 100, maxInputChars: 60000 });
  assert.deepEqual(resolveSummaryBudget(32000), { chunkSize: 100, maxInputChars: 60000 });
  assert.deepEqual(resolveSummaryBudget(100000), { chunkSize: 100, maxInputChars: 60000 });
  assert.deepEqual(resolveSummaryBudget(128000), { chunkSize: 128, maxInputChars: 76800 });
  assert.deepEqual(resolveSummaryBudget(200000), { chunkSize: 200, maxInputChars: 120000 });
  assert.deepEqual(resolveSummaryBudget(1000000), { chunkSize: 500, maxInputChars: 300000 });
  assert.deepEqual(resolveSummaryBudget(2000000), { chunkSize: 500, maxInputChars: 300000 });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-auto-budget-'));
  try {
    const input = path.join(dir, 'chat.jsonl');
    const rows = Array.from({ length: 120 }, (_, i) => JSON.stringify({
      name: i % 2 === 0 ? '玩家' : '角色',
      is_user: i % 2 === 0,
      mes: '第' + (i + 1) + '条消息：' + '字'.repeat(400)
    }));
    fs.writeFileSync(input, rows.join('\n'));

    const model1M = { id: 'gemini-1m', name: '1M', provider: 'pi-test', api: 'openai-completions', baseUrl: 'https://test.invalid/v1', reasoning: true, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 65536 };
    let callIndex = 0;
    const ctx = {
      model: model1M, thinkingLevel: 'low',
      modelRegistry: {
        find() { return undefined; },
        streamSimple() {
          callIndex++;
          const text = callIndex === 1 ? chunkResponse(1) : finalResponse;
          return { result: async () => ({ stopReason: 'stop', content: [{ type: 'text', text }] }) };
        }
      }
    } as unknown as PiContext;

    const caller = createPiCaller(ctx, parsePreset('规则', false));
    assert.equal(caller.contextWindow, 1000000);
    const budget = resolveSummaryBudget(caller.contextWindow);
    assert.deepEqual(budget, { chunkSize: 500, maxInputChars: 300000 });

    const autoResult = await runPipeline({
      input, outputDir: path.join(dir, 'auto'),
      chunkSize: budget.chunkSize, maxInputChars: budget.maxInputChars,
      modelIdentity: caller.identity, callModel: caller.callModel
    });
    assert.equal(autoResult.totalChunks, 1);
    assert.equal(callIndex, 1);
    assert.match(fs.readFileSync(autoResult.reportPath, 'utf8'), /### 【剧情梗概】[\s\S]*### 【当前局面】/);

    const dryOverride = await runPipeline({
      input, outputDir: path.join(dir, 'override'),
      chunkSize: 40, maxInputChars: 60000, dryRun: true,
      modelIdentity: 'dry-run', callModel: async () => ''
    });
    assert.equal(dryOverride.totalChunks, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
