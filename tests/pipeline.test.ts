import assert from 'node:assert/strict';
import { test } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import { CLEANER_VERSION } from '../src/extract.ts';
import { runPipeline } from '../src/pipeline.ts';
import { fixture } from './test-helpers.ts';

test('逐卷总结传递状态与来源，最终汇总并复用检查点', async () => {
  await fixture(async f => {
    const logs: string[] = [];
    const options = { ...f.options, onProgress: (text: string) => logs.push(text) };
    await runPipeline(options);
    assert.equal(f.requests.length, 3);
    assert.match(f.requests[0].userPrompt, /\[消息 1\][\s\S]*第一问[\s\S]*\[消息 2\][\s\S]*第一答/);
    assert.match(f.requests[1].userPrompt, /状态1[\s\S]*第二问[\s\S]*第二答/);
    assert.match(f.requests[2].userPrompt, /事件1[\s\S]*事件2/);
    const progress = JSON.parse(fs.readFileSync(path.join(f.cache, 'progress.json'), 'utf8'));
    assert.equal(progress.cleanerVersion, CLEANER_VERSION);
    assert.deepEqual(progress.completedChunks, { '1': true, '2': true });
    assert.match(progress.lastStatus, /状态2/);
    const report = fs.readFileSync(path.join(f.cache, 'summary.md'), 'utf8');
    assert.match(report, /全剧剧情编年史[\s\S]*事件1[\s\S]*事件2/);
    assert.match(report, /来源：消息 1–2/);
    assert.match(report, /来源：消息 3–4/);
    await runPipeline(options);
    assert.ok(logs.some(text => text.includes('第 1 卷已完成，跳过')));
    assert.equal(f.requests.length, 4, '续跑只重新汇总');
  });
});

test('预览只在本地切片，不写总结或请求模型', async () => {
  await fixture(async f => {
    const result = await runPipeline({ ...f.options, dryRun: true });
    assert.ok(result.dryRun);
    assert.ok(fs.existsSync(result.manifestPath));
    assert.equal(f.requests.length, 0);
    assert.equal(fs.existsSync(path.join(f.cache, 'progress.json')), false);
    assert.equal(fs.existsSync(result.reportPath), false);
  });
});
