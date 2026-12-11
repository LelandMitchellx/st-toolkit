import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'bun:test';
import { streamChunkFile } from '../src/extract.ts';
import { runPipeline } from '../src/pipeline.ts';
import { fixture, chunkResponse, finalResponse } from './test-helpers.ts';

test('中断后变更输入、切片参数、模型或预设时不复用旧卷，重置临时缓存并清理', async () => {
  for (const change of [{ chunkSize: 1 }, { modelIdentity: 'other' }, { presetIdentity: 'other' }, { maxInputChars: 50000 }]) {
    await fixture(async f => {
      const controller = new AbortController();
      let calls = 0;
      await assert.rejects(runPipeline({ ...f.options, signal: controller.signal, callModel: async request => {
        calls++;
        if (calls === 2) controller.abort(new Error('中断'));
        return request.phase === 'final' ? finalResponse : chunkResponse(calls);
      }}), /中断/);
      assert.ok(fs.existsSync(path.join(f.cache, 'progress.json')));
      await runPipeline({ ...f.options, ...change });
      assert.match(f.requests[0].userPrompt, /无前置剧情/, '变更参数后必须从第 1 卷重算，不得复用旧缓存');
      assert.equal(fs.existsSync(f.cache), false);
      assert.ok(fs.existsSync(f.report));
    });
  }
  await fixture(async f => {
    const controller = new AbortController();
    let calls = 0;
    await assert.rejects(runPipeline({ ...f.options, signal: controller.signal, callModel: async request => {
      calls++;
      if (calls === 2) controller.abort(new Error('中断'));
      return request.phase === 'final' ? finalResponse : chunkResponse(calls);
    }}), /中断/);
    fs.appendFileSync(f.input, '\n' + JSON.stringify({ name: '角色', mes: '新结局' }));
    await runPipeline(f.options);
    assert.match(f.requests[0].userPrompt, /无前置剧情/, '输入变化后必须重置临时缓存');
    assert.equal(fs.existsSync(f.cache), false);
  });
});

test('空响应、格式不合格和调用错误不能写入完成检查点', async () => {
  for (const content of ['', '只有剧情，没有当前局面', '### 【剧情梗概】\n\n### 【当前局面】\n局面']) {
    await fixture(async f => {
      await assert.rejects(runPipeline({ ...f.options, callModel: async () => content }));
      assert.equal(fs.existsSync(path.join(f.cache, 'progress.json')), false);
      assert.equal(fs.existsSync(path.join(f.cache, '.chunk_0001.md')), false);
      assert.equal(fs.existsSync(f.report), false);
    });
  }
  await fixture(async f => {
    await assert.rejects(runPipeline({ ...f.options, callModel: async () => { throw new Error('length'); } }), /length/);
    assert.equal(fs.existsSync(path.join(f.cache, 'progress.json')), false);
  });
});

test('临时缓存缺口从正确前情重算，使后续状态依赖失效并最终清理', async () => {
  for (const gap of [1, 2, 'corrupt']) await fixture(async f => {
    let failedOnce = false;
    await assert.rejects(runPipeline({
      ...f.options,
      callModel: async request => {
        if (request.phase === 'final' && !failedOnce) { failedOnce = true; throw new Error('汇总临时失败'); }
        f.requests.push(request);
        return request.phase === 'final' ? finalResponse : chunkResponse(f.requests.length);
      }
    }), /汇总临时失败/);
    if (gap === 'corrupt') fs.writeFileSync(path.join(f.cache, '.chunk_0001.md'), '损坏的梗概');
    else fs.rmSync(path.join(f.cache, `.chunk_000${gap}.md`));
    await runPipeline(f.options);
    const prompt = f.requests[2].userPrompt;
    assert.doesNotMatch(prompt, /局面2/);
    if (gap === 2) { assert.match(prompt, /局面1/); assert.equal(f.requests.length, 4); }
    else { assert.match(prompt, /无前置剧情/); assert.equal(f.requests.length, 5); }
    assert.equal(fs.existsSync(f.cache), false);
  });
});

test('清单迁移后独立总结并同目录输出，检测切片变化与路径伪造', async () => {
  await fixture(async f => {
    const prepared = path.join(f.dir, 'prepared');
    await streamChunkFile(f.input, 2, prepared, { maxChars: 1000 });
    const relocated = path.join(f.dir, 'relocated');
    fs.renameSync(prepared, relocated);
    const manifest = path.join(relocated, 'manifest.json');
    fs.rmSync(f.input);
    const options = { ...f.options, input: manifest, manifest: true, outputDir: undefined };
    const result = await runPipeline(options);
    assert.equal(result.reportPath, path.join(relocated, 'chat.summary.md'));
    assert.ok(fs.existsSync(result.reportPath));
    assert.equal(fs.existsSync(path.join(relocated, 'progress.json')), false);
    const chunk = path.join(relocated, '.chunk_0001.json');
    const messages = JSON.parse(fs.readFileSync(chunk, 'utf8')); messages[0].text = '编辑后的消息';
    fs.writeFileSync(chunk, JSON.stringify(messages));
    await runPipeline(options);
    assert.match(f.requests[3].userPrompt, /编辑后的消息/);
    const data = JSON.parse(fs.readFileSync(manifest, 'utf8')); data.chunks[0].file = '../outside.json';
    fs.writeFileSync(manifest, JSON.stringify(data));
    await assert.rejects(runPipeline(options), /文件名无效/);
  });
});

test('取消后临时缓存保留完成卷，后续同配置可以续跑并在完成后清理', async () => {
  await fixture(async f => {
    const controller = new AbortController();
    let calls = 0;
    await assert.rejects(runPipeline({ ...f.options, signal: controller.signal, callModel: async request => {
      calls++;
      if (calls === 2) controller.abort(new Error('用户取消'));
      return request.phase === 'final' ? finalResponse : chunkResponse(calls);
    }}), /用户取消/);
    const progress = JSON.parse(fs.readFileSync(path.join(f.cache, 'progress.json'), 'utf8'));
    assert.deepEqual(progress.completedChunks, { '1': true });
    assert.deepEqual(fs.readdirSync(f.dir), ['chat.jsonl']);
    await runPipeline(f.options);
    assert.equal(f.requests.length, 2);
    assert.match(f.requests[0].userPrompt, /局面1/);
    assert.equal(fs.existsSync(f.cache), false);
    assert.deepEqual(fs.readdirSync(f.dir).sort(), ['chat.jsonl', 'chat.summary.md']);
  });
});

test('临时检查点损坏时自动重置并重算，原日志保持原样', async () => {
  await fixture(async f => {
    fs.mkdirSync(f.cache, { recursive: true });
    fs.writeFileSync(path.join(f.cache, 'progress.json'), '{broken');
    const original = fs.readFileSync(f.input, 'utf8');
    await runPipeline(f.options);
    assert.equal(fs.readFileSync(f.input, 'utf8'), original);
    assert.equal(f.requests.length, 3);
    assert.equal(fs.existsSync(f.cache), false);
    assert.ok(fs.existsSync(f.report));
  });
});

test('同目录预览隔离，不触碰正式中断缓存与已有总结', async () => {
  await fixture(async f => {
    const controller = new AbortController();
    let calls = 0;
    await assert.rejects(runPipeline({ ...f.options, signal: controller.signal, callModel: async request => {
      calls++;
      if (calls === 2) controller.abort(new Error('中断'));
      return request.phase === 'final' ? finalResponse : chunkResponse(calls);
    }}), /中断/);
    const progressPath = path.join(f.cache, 'progress.json');
    const before = fs.readFileSync(progressPath, 'utf8');
    const chunkBefore = fs.readFileSync(path.join(f.cache, '.chunk_0001.json'), 'utf8');
    const preview = await runPipeline({ ...f.options, dryRun: true, chunkSize: 100, modelIdentity: 'preview-other' });
    assert.equal(preview.totalChunks, 1);
    assert.equal(f.requests.length, 0);
    assert.equal(fs.readFileSync(progressPath, 'utf8'), before);
    assert.equal(fs.readFileSync(path.join(f.cache, '.chunk_0001.json'), 'utf8'), chunkBefore);
  });
});

test('最终汇总不合格保留已有报告和中断缓存，并保护预设源文件', async () => {
  await fixture(async f => {
    fs.writeFileSync(f.report, '原有报告');
    await assert.rejects(runPipeline({ ...f.options, callModel: async request => request.phase === 'final' ? '拒答或不合格内容' : chunkResponse() }), /最终汇总缺少/);
    assert.equal(fs.readFileSync(f.report, 'utf8'), '原有报告');
    const progress = JSON.parse(fs.readFileSync(path.join(f.cache, 'progress.json'), 'utf8'));
    assert.deepEqual(progress.completedChunks, { '1': true, '2': true });
    await assert.rejects(runPipeline({ ...f.options, protectedFiles: [f.report] }), /同一文件/);
  });
});
