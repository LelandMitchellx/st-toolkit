import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { test } from 'bun:test';
import { fixture, chunkResponse, finalResponse } from './test-helpers.ts';

test('Pi 官方按包入口加载与子命令补全；真实工具完成提取、切片和零调用预览', async () => {
  const install = fileURLToPath(new URL('../../../install/', import.meta.url));
  const version = fs.readFileSync(path.join(install, 'current-version'), 'utf8').trim();
  const loader = pathToFileURL(path.join(install, 'releases', version, 'node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js')).href;
  const { discoverAndLoadExtensions } = await import(loader);
  const { CombinedAutocompleteProvider } = await import(pathToFileURL(path.join(install, 'releases', version, 'node_modules/@earendil-works/pi-tui/dist/autocomplete.js')).href);
  await fixture(async f => {
    const result = await discoverAndLoadExtensions([fileURLToPath(new URL('../', import.meta.url))], f.dir, f.dir);
    const runtime = result.runtime;
    assert.equal(result.extensions.length, 1);
    assert.deepEqual(result.errors, []);
    const extension = result.extensions[0];
    assert.deepEqual([...extension.tools.keys()], ['st_chat']);
    assert.deepEqual([...extension.commands.keys()], ['st']);
    const tool = extension.tools.get('st_chat').definition;
    const controller = new AbortController();
    const provider = new CombinedAutocompleteProvider([...extension.commands.values()], f.dir);
    const suggest = (line: string) => provider.getSuggestions([line], 0, line.length, { signal: controller.signal });
    const commands = await suggest('/st ');
    assert.ok(commands, '/st 空格后应显示子命令候选');
    assert.deepEqual(commands.items.map((item: { value: string }) => item.value), ['extract', 'chunk', 'summarize', 'preset', 'status', 'cancel', 'help']);
    assert.ok(commands.items.every((item: { description?: string }) => item.description));
    const partial = await suggest('/st su');
    assert.deepEqual(partial?.items.map((item: { value: string }) => item.value), ['summarize']);
    assert.deepEqual((await suggest('/st s'))?.items.map((item: { value: string }) => item.value), ['summarize', 'status']);
    assert.equal(provider.applyCompletion(['/st su'], 0, 6, partial.items[0], partial.prefix).lines[0], '/st summarize');
    assert.equal(await suggest('/st unknown'), null);
    assert.equal(await suggest('/st summarize '), null);
    const ctx = { cwd: f.dir, hasUI: false, ui: { setStatus() {} }, get modelRegistry() { throw new Error('本地操作不得读取模型认证'); } };
    const extracted = await tool.execute('extract', { action: 'extract', input: f.input }, controller.signal, undefined, ctx);
    assert.equal(extracted.details.totalMessages, 4);
    assert.equal(extracted.details.reportPath, path.join(f.dir, 'chat.clean.md'));
    assert.ok(fs.existsSync(extracted.details.reportPath));
    assert.equal(fs.existsSync(path.join(f.dir, 'chat')), false, 'extract 默认不建立子目录');
    assert.doesNotMatch(extracted.content[0].text, /第一问|第一答/);
    assert.equal(extracted.details.totalRounds, 2);
    const textExport = await tool.execute('extract-text', { action: 'extract', input: f.input, format: 'text', output: path.join(f.dir, 'reading.txt') }, controller.signal, undefined, ctx);
    assert.equal(textExport.details.totalMessages, 4);
    assert.equal(textExport.details.totalRounds, extracted.details.totalRounds);
    const chunked = await tool.execute('chunk', { action: 'chunk', input: f.input, chunkSize: 2 }, controller.signal, undefined, ctx);
    assert.equal(chunked.details.totalChunks, 2);
    const preview = await tool.execute('preview', { action: 'summarize', input: chunked.details.manifestPath, model: 'unresolved/model', dryRun: true }, controller.signal, undefined, ctx);
    assert.ok(preview.details.dryRun);
    assert.equal(preview.details.totalChunks, 2);
    assert.equal(fs.existsSync(preview.details.reportPath), false);
    const presetFile = path.join(f.dir, '预设 文件.json');
    fs.writeFileSync(presetFile, JSON.stringify({ prompts: [
      { identifier: 'selected', name: '示例规则', role: 'system', content: '规则\n' + '长'.repeat(150) },
      { identifier: 'chatHistory', marker: true }
    ] }));
    const listed = await tool.execute('preset', { action: 'preset', input: presetFile }, controller.signal, undefined, ctx);
    assert.deepEqual(listed.details.prompts.map((p: { identifier: string }) => p.identifier), ['selected', 'chatHistory']);
    assert.equal(listed.details.prompts[0].name, '示例规则');
    assert.equal(listed.details.prompts[0].role, 'system');
    assert.equal(listed.details.prompts[0].preview.length, 120);
    assert.doesNotMatch(listed.details.prompts[0].preview, /\n/);
    assert.equal(listed.details.prompts[1].marker, true);
    const commandFinished = new Promise<string>((resolve, reject) => {
      runtime.sendMessage = (message: { content: string }) => resolve(message.content);
      void extension.commands.get('st').handler('preset "' + presetFile + '"', Object.assign(Object.create(ctx), {
        ui: { ...ctx.ui, notify(message: string, kind: string) { if (kind === 'error') reject(new Error(message)); } }
      })).catch(reject);
    });
    assert.deepEqual(JSON.parse(await commandFinished), listed.details);
  });
}, 15000);


test('工具按选择及独立文本发送分卷与汇总提示词，并按实际消息保护缓存', async () => {
  const install = fileURLToPath(new URL('../../../install/', import.meta.url));
  const version = fs.readFileSync(path.join(install, 'current-version'), 'utf8').trim();
  const loader = pathToFileURL(path.join(install, 'releases', version, 'node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js')).href;
  const { loadExtensions } = await import(loader);
  await fixture(async f => {
    const loaded = await loadExtensions([fileURLToPath(new URL('../src/index.ts', import.meta.url))], f.dir);
    assert.deepEqual(loaded.errors, []);
    const tool = loaded.extensions[0].tools.get('st_chat').definition;
    const presetFile = path.join(f.dir, 'preset.json');
    const preset = {
      prompts: [
        { identifier: 'primary', role: 'system', content: '所选规则 A' },
        { identifier: 'secondary', role: 'user', content: '所选规则 B' },
        { identifier: 'ignored', role: 'system', content: '{{char}}', injection_position: 1 }
      ],
      prompt_order: [100, 101].map(character_id => ({ character_id, order: [{ identifier: 'primary', enabled: false }] }))
    };
    fs.writeFileSync(presetFile, JSON.stringify(preset));
    const calls: { messages: { role: string; content: unknown }[] }[] = [];
    let failAtCall: number | undefined;
    const replies = [
      chunkResponse(1), chunkResponse(2), finalResponse,
      chunkResponse(1), chunkResponse(2), finalResponse,
      chunkResponse(1), chunkResponse(2), finalResponse,
      chunkResponse(1), chunkResponse(2), finalResponse,
      chunkResponse(1), chunkResponse(2), finalResponse,
      chunkResponse(1), chunkResponse(2), finalResponse,
    ];
    const summaryModel = { id: 'org/target', provider: 'other', api: 'openai-completions', baseUrl: 'https://other.invalid/v1' };
    const selectedModels: string[] = [];
    const updates: string[] = [];
    const ctx = {
      cwd: f.dir, hasUI: false, ui: { setStatus() {} }, thinkingLevel: 'off',
      model: { id: 'test', provider: 'pi-test', api: 'openai-completions', baseUrl: 'https://test.invalid/v1' },
      modelRegistry: {
        find(provider: string, id: string) { return provider === summaryModel.provider && id === summaryModel.id ? summaryModel : undefined; },
        streamSimple(model: { provider: string; id: string }, context: typeof calls[number], options?: { reasoning?: string }) {
          selectedModels.push(model.provider + '/' + model.id);
          calls.push(Object.assign(context, { options }));
          if (failAtCall === calls.length) {
            return { result: async () => { throw new Error('模拟中断'); } };
          }
          const text = replies[calls.length - 1] ?? '';
          return { result: async () => ({ stopReason: 'stop', content: [{ type: 'text', text }] }) };
        }
      }
    };
    const options = { action: 'summarize', input: f.input, output: f.dir, chunkSize: 2, model: 'other/org/target', preset: presetFile, presetPrompts: ['secondary', 'primary'], prompt: '额外规则\n第二行' };
    const signal = new AbortController().signal;
    const result = await tool.execute('summary', options, signal, (update: { content: { text: string }[] }) => updates.push(update.content[0].text), ctx);
    assert.equal(result.details.reportPath, f.report);
    assert.ok(fs.existsSync(result.details.reportPath));
    assert.equal(fs.existsSync(f.cache), false, '总结完成后自动清理临时缓存');
    assert.equal(fs.existsSync(path.join(f.dir, 'chat')), false, '默认不在同目录生成缓存子文件夹');
    assert.equal(calls.length, 3);
    assert.equal(result.details.model, options.model);
    assert.equal(ctx.model.id, 'test');
    assert.deepEqual(selectedModels, [options.model, options.model, options.model]);
    assert.ok(updates.includes('使用 Pi 模型：' + options.model));
    for (const call of calls) {
      assert.deepEqual(call.messages.slice(0, 3).map(({ role, content }) => ({ role, content })), [
        { role: 'user', content: '所选规则 B' }, { role: 'system', content: '所选规则 A' },
        { role: 'system', content: options.prompt }
      ]);
      assert.doesNotMatch(JSON.stringify(call.messages), /\{\{char\}\}/);
    }
    failAtCall = 5;
    await assert.rejects(tool.execute('interrupt', options, signal, undefined, ctx), /模拟中断/);
    failAtCall = undefined;
    assert.ok(fs.existsSync(path.join(f.cache, 'progress.json')));
    preset.prompts[2].content = '{{changed}}';
    fs.writeFileSync(presetFile, JSON.stringify(preset));
    await tool.execute('resume-unselected-change', options, signal, undefined, ctx);
    assert.equal(calls.length, 7, '仅未选中条目改动时可复用第1卷临时缓存续跑');
    assert.equal(fs.existsSync(f.cache), false);
    await assert.rejects(tool.execute('unknown-model', { ...options, model: 'other/missing' }, signal, undefined, ctx), /未找到模型/);
    failAtCall = 9;
    await assert.rejects(tool.execute('interrupt-2', options, signal, undefined, ctx), /模拟中断/);
    failAtCall = undefined;
    preset.prompts[0].content = '选中规则有改动';
    fs.writeFileSync(presetFile, JSON.stringify(preset));
    await tool.execute('changed-content', options, signal, undefined, ctx);
    assert.equal(calls.length, 12, '选中规则改动后重置缓存并完整重跑 3 次请求');
    assert.equal(fs.existsSync(f.cache), false);
    const standalone = { action: 'summarize', input: f.input, output: path.join(f.dir, 'standalone'), chunkSize: 2, prompt: '仅使用这份独立提示词\n第二段' };
    await tool.execute('standalone', standalone, signal, undefined, ctx);
    assert.equal(calls.length, 15);
    assert.deepEqual(selectedModels.slice(12), ['pi-test/test', 'pi-test/test', 'pi-test/test']);
    for (const call of calls.slice(12)) {
      assert.deepEqual({ role: call.messages[0].role, content: call.messages[0].content }, { role: 'system', content: standalone.prompt });
      assert.doesNotMatch(JSON.stringify(call.messages), /所选规则 A|所选规则 B|额外规则/);
    }
    for (const prompt of [' ', '{{char}}']) {
      await assert.rejects(tool.execute('invalid-inline', { ...standalone, prompt }, signal, undefined, ctx), /非空|未解析/);
    }
    await assert.rejects(tool.execute('inline-budget', { ...standalone, output: path.join(f.dir, 'budget'), prompt: 'x'.repeat(60000), dryRun: true }, signal, undefined, ctx), /字符预算不足/);
    assert.equal(calls.length, 15);
    ctx.thinkingLevel = 'high';
    const lowDefault = { action: 'summarize', input: f.input, output: path.join(f.dir, 'low-default'), chunkSize: 2, prompt: '默认思考强度测试' };
    await tool.execute('low-default', lowDefault, signal, undefined, ctx);
    assert.equal(calls.length, 18);
    for (const call of (calls.slice(15) as any[])) assert.equal(call.options?.reasoning, 'low');
    const highOverride = { action: 'summarize', input: f.input, output: path.join(f.dir, 'high-override'), chunkSize: 2, prompt: '覆盖思考强度测试', thinking: 'high' };
    await tool.execute('high-override', highOverride, signal, undefined, ctx);
    assert.equal(calls.length, 21);
    for (const call of (calls.slice(18) as any[])) assert.equal(call.options?.reasoning, 'high');
  });
}, 15000);
