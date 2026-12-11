import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'bun:test';
import { streamChunkFile, formatMessage, type Message } from '../src/extract.ts';
import { rollupSummaries, requestModel, type ModelRequest } from '../src/pipeline.ts';
import { finalResponse } from './test-helpers.ts';

test('字符预算按完整问答切分，清单区间连续，超长单轮停止', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-budget-'));
  try {
    const input = path.join(dir, 'chat.jsonl');
    fs.writeFileSync(input, Array.from({ length: 6 }, (_, i) => JSON.stringify({ name: '角色', is_user: i % 2 === 0, mes: '字'.repeat(40) })).join('\n'));
    const result = await streamChunkFile(input, 100, path.join(dir, 'cache'), { maxChars: 160 });
    assert.equal(result.chunkManifest.length, 3);
    for (const chunk of result.chunkManifest) {
      const messages: Message[] = JSON.parse(fs.readFileSync(chunk.path, 'utf8'));
      assert.equal(messages.length, 2);
      assert.equal(messages[0].isUser, true); assert.equal(messages[1].isUser, false);
      assert.ok(messages.map((m, i) => formatMessage(m, chunk.startMessage + i)).join('\n\n').length <= 160);
      assert.equal(chunk.startMessage, chunk.index * 2 - 1); assert.equal(chunk.endMessage, chunk.index * 2);
    }
    await assert.rejects(streamChunkFile(input, 100, path.join(dir, 'small'), { maxChars: 80 }), /单轮问答超出字符预算/);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'cache', 'manifest.json'), 'utf8'));
    assert.equal(manifest.totalMessages, 6); assert.equal(manifest.source, fs.realpathSync(input));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('分层汇总包含预设预算，超长单份及不收敛时停止', async () => {
  const requests: ModelRequest[] = [];
  let echo = false;
  const config = { systemPrompt: '客观归并', maxInputChars: 500, promptChars: 80, async callModel(request: ModelRequest) {
    requests.push(request);
    return echo ? request.userPrompt : request.phase === 'final' ? finalResponse : '归并事实' + requests.length;
  }};
  const summaries = Array.from({ length: 8 }, (_, i) => `[消息 ${i + 1}]` + '事'.repeat(140));
  assert.match(await rollupSummaries(summaries, config), /剧情梗概[\s\S]*当前局面/);
  assert.ok(requests.length > 1);
  for (const request of requests) assert.ok(request.systemPrompt.length + request.userPrompt.length + config.promptChars <= 500);
  const before = requests.length;
  await assert.rejects(rollupSummaries(['字'.repeat(600)], config), /单份总结超出/);
  assert.equal(requests.length, before);
  echo = true;
  await assert.rejects(rollupSummaries(summaries, config), /未缩短/);
});

test('预设和前情超出请求预算时，在调用模型前停止', async () => {
  let calls = 0;
  await assert.rejects(requestModel({ phase: 'chunk', systemPrompt: '系统', userPrompt: '资料'.repeat(100) }, {
    maxInputChars: 250, promptChars: 100, callModel: async () => { calls++; return ''; }
  }), /调用模型前停止/);
  assert.equal(calls, 0);
});
