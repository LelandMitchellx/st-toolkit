import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'bun:test';
import { streamChunkFile } from '../src/extract.ts';
import { runPipeline } from '../src/pipeline.ts';
import { fixture, chunkResponse, finalResponse } from './test-helpers.ts';

test('输入、切片参数、模型及预设变化拒绝复用缓存，原缓存完整', async () => {
  await fixture(async f => {
    await runPipeline(f.options);
    const progressFile = path.join(f.cache, 'progress.json');
    const before = fs.readFileSync(progressFile, 'utf8');
    for (const change of [{ chunkSize: 4 }, { modelIdentity: 'other' }, { presetIdentity: 'other' }, { maxInputChars: 50000 }]) {
      await assert.rejects(runPipeline({ ...f.options, ...change }), /缓存不匹配/);
    }
    fs.appendFileSync(f.input, '\n' + JSON.stringify({ name: '角色', mes: '新结局' }));
    await assert.rejects(runPipeline(f.options), /缓存不匹配/);
    assert.equal(f.requests.length, 3);
    assert.equal(fs.readFileSync(progressFile, 'utf8'), before);
  });
});

test('空响应、格式不合格和调用错误不能写入完成检查点', async () => {
  for (const content of ['', '只有剧情，没有状态看板', '### 【本卷剧情梗概】\n\n### 【最新状态看板】\n状态']) {
    await fixture(async f => {
      await assert.rejects(runPipeline({ ...f.options, callModel: async () => content }));
      assert.equal(fs.existsSync(path.join(f.cache, 'progress.json')), false);
      assert.equal(fs.existsSync(path.join(f.cache, '.chunk_0001.md')), false);
      assert.equal(fs.existsSync(path.join(f.cache, 'summary.md')), false);
    });
  }
  await fixture(async f => {
    await assert.rejects(runPipeline({ ...f.options, callModel: async () => { throw new Error('length'); } }), /length/);
    assert.equal(fs.existsSync(path.join(f.cache, 'progress.json')), false);
  });
});

test('缓存缺口从正确前情重算，使后续状态依赖失效', async () => {
  for (const gap of [1, 2, 'corrupt']) await fixture(async f => {
    await runPipeline(f.options);
    if (gap === 'corrupt') fs.writeFileSync(path.join(f.cache, '.chunk_0001.md'), '损坏的梗概');
    else fs.rmSync(path.join(f.cache, `.chunk_000${gap}.md`));
    await runPipeline(f.options);
    const prompt = f.requests[3].userPrompt;
    assert.doesNotMatch(prompt, /状态2/);
    if (gap === 2) { assert.match(prompt, /状态1/); assert.equal(f.requests.length, 5); }
    else { assert.match(prompt, /无前置状态/); assert.equal(f.requests.length, 6); }
  });
});

test('清单迁移后独立总结，检测切片变化与路径伪造', async () => {
  await fixture(async f => {
    const prepared = path.join(f.dir, 'prepared');
    await streamChunkFile(f.input, 2, prepared, { maxChars: 1000 });
    const relocated = path.join(f.dir, 'relocated');
    fs.renameSync(prepared, relocated);
    const manifest = path.join(relocated, 'manifest.json');
    fs.rmSync(f.input);
    const options = { ...f.options, input: manifest, manifest: true };
    await runPipeline(options);
    await runPipeline(options);
    assert.equal(f.requests.length, 4);
    const chunk = path.join(relocated, '.chunk_0001.json');
    const messages = JSON.parse(fs.readFileSync(chunk, 'utf8')); messages[0].text = '编辑后的消息';
    fs.writeFileSync(chunk, JSON.stringify(messages));
    await assert.rejects(runPipeline(options), /缓存不匹配/);
    const data = JSON.parse(fs.readFileSync(manifest, 'utf8')); data.chunks[0].file = '../outside.json';
    fs.writeFileSync(manifest, JSON.stringify(data));
    await assert.rejects(runPipeline(options), /文件名无效/);
    assert.equal(f.requests.length, 4);
  });
});

test('取消后保留完成卷，后续同配置可以续跑', async () => {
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
    await runPipeline(f.options);
    assert.equal(f.requests.length, 2);
    assert.match(f.requests[0].userPrompt, /状态1/);
  });
});

test('检查点损坏时停止，原日志与检查点保持原样', async () => {
  await fixture(async f => {
    fs.mkdirSync(f.cache); fs.writeFileSync(path.join(f.cache, 'progress.json'), '{broken');
    const original = fs.readFileSync(f.input, 'utf8');
    await assert.rejects(runPipeline(f.options), /检查点损坏/);
    assert.equal(fs.readFileSync(f.input, 'utf8'), original);
    assert.equal(fs.readFileSync(path.join(f.cache, 'progress.json'), 'utf8'), '{broken');
    assert.equal(f.requests.length, 0);
  });
});


test('预览使用自定义目录时隔离，同目录预览不触碰正式进度与最终总结', async () => {
  await fixture(async f => {
    await runPipeline(f.options);
    const progressPath = path.join(f.cache, 'progress.json');
    const before = fs.readFileSync(progressPath, 'utf8');
    const chunkBefore = fs.readFileSync(path.join(f.cache, '.chunk_0001.json'), 'utf8');
    const previewDir = path.join(f.dir, 'custom_preview');
    const preview = await runPipeline({ ...f.options, dryRun: true, outputDir: previewDir, chunkSize: 100, modelIdentity: 'preview-other' });
    assert.notEqual(preview.cacheDir, f.cache);
    assert.equal(f.requests.length, 3);
    assert.equal(fs.readFileSync(progressPath, 'utf8'), before);
    assert.equal(fs.readFileSync(path.join(f.cache, '.chunk_0001.json'), 'utf8'), chunkBefore);
  });
});

test('最终汇总不合格保留已有报告和完成卷，并保护预设源文件', async () => {
  await fixture(async f => {
    fs.mkdirSync(f.cache, { recursive: true });
    const report = path.join(f.cache, 'summary.md'); fs.writeFileSync(report, '原有报告');
    await assert.rejects(runPipeline({ ...f.options, callModel: async request => request.phase === 'final' ? '拒答或不合格内容' : chunkResponse() }), /最终汇总缺少/);
    assert.equal(fs.readFileSync(report, 'utf8'), '原有报告');
    const progress = JSON.parse(fs.readFileSync(path.join(f.cache, 'progress.json'), 'utf8'));
    assert.deepEqual(progress.completedChunks, { '1': true, '2': true });
    await assert.rejects(runPipeline({ ...f.options, protectedFiles: [report] }), /同一文件/);
  });
});
