import assert from 'node:assert/strict';
import { test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { runPipeline } from '../src/pipeline.ts';
import { fixture, detailedChunkResponse, detailedFinalResponse } from './test-helpers.ts';

test('逐卷总结传递当前局面与来源，同目录仅保留核心 md 并自动清理全部缓存', async () => {
  await fixture(async f => {
    const result = await runPipeline(f.options);
    assert.equal(result.reportPath, f.report);
    assert.equal(f.requests.length, 3);
    assert.equal(f.requests[0].systemPrompt, f.requests[2].systemPrompt, '默认精简模式分卷与汇总共用统一提示词');
    assert.match(f.requests[0].userPrompt, /\[前情局面\][\s\S]*\[消息 1\][\s\S]*第一问[\s\S]*\[消息 2\][\s\S]*第一答/);
    assert.match(f.requests[1].userPrompt, /局面1[\s\S]*第二问[\s\S]*第二答/);
    assert.match(f.requests[2].userPrompt, /事件1[\s\S]*事件2/);
    const report = fs.readFileSync(f.report, 'utf8');
    assert.match(report, /### 【剧情梗概】[\s\S]*\[消息 1–4\][\s\S]*### 【当前局面】/);
    assert.doesNotMatch(report, /全剧各分卷原始梗概归档/);
    assert.deepEqual(fs.readdirSync(f.dir).sort(), ['chat.jsonl', 'chat.summary.md'], '输出目录只保留原始输入与单份核心总结');
    assert.equal(fs.existsSync(f.cache), false, '完成后临时缓存目录已自动清理');
    await runPipeline({ ...f.options, detail: true, callModel: async request => request.phase === 'final' ? detailedFinalResponse : detailedChunkResponse(1) });
    assert.match(fs.readFileSync(f.report, 'utf8'), /全剧剧情编年史与人物关系录/);
    assert.equal(fs.existsSync(f.cache), false);
  });
});

test('详细模式使用独立两套提示词并输出五章编年史', async () => {
  await fixture(async f => {
    let calls = 0;
    const requests = [] as typeof f.requests;
    await runPipeline({
      ...f.options,
      detail: true,
      callModel: async request => {
        requests.push(request);
        calls++;
        return request.phase === 'final' ? detailedFinalResponse : detailedChunkResponse(calls);
      }
    });
    assert.equal(requests.length, 3);
    assert.notEqual(requests[0].systemPrompt, requests[2].systemPrompt, '详细模式分卷与汇总提示词各自独立');
    assert.match(requests[0].userPrompt, /\[前情状态看板\]/);
    assert.match(requests[1].userPrompt, /状态1/);
    const report = fs.readFileSync(f.report, 'utf8');
    assert.match(report, /全剧剧情编年史与人物关系录[\s\S]*五、玩法机制、道具与规矩总录/);
    assert.deepEqual(fs.readdirSync(f.dir).sort(), ['chat.jsonl', 'chat.summary.md']);
    assert.equal(fs.existsSync(f.cache), false);
  });
});

test('预览只在本地切片计算分卷数，不写总结、不请求模型且不留缓存', async () => {
  await fixture(async f => {
    const result = await runPipeline({ ...f.options, dryRun: true });
    assert.ok(result.dryRun);
    assert.equal(result.totalMessages, 4);
    assert.equal(result.totalChunks, 2);
    assert.equal(f.requests.length, 0);
    assert.equal(fs.existsSync(result.reportPath), false);
    assert.equal(fs.existsSync(f.cache), false);
    assert.deepEqual(fs.readdirSync(f.dir), ['chat.jsonl']);
  });
});
