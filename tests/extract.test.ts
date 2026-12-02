import assert from 'node:assert/strict';
import { test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { cleanText, streamChunkFile, streamExtractToFile, type Message } from '../src/extract.ts';
import { runPipeline } from '../src/pipeline.ts';

const patch = '[{"op":"replace","path":"/world/location","value":{"label":"room } ["}},{"op":"delta","path":"/score","value":1}]';

test('保留正文容器与未知标签中的文字，去掉草稿、注释、摘要和选项', () => {
  const input = `<draft>草稿</draft><scene_time>早晨</scene_time><now_plot><!-- 内部规划 --><p>你好。</p><custom>走向门口。</custom></now_plot><summary>重复摘要</summary><action>选项</action><UpdateVariable><JSONPatch>${patch}</JSONPatch></UpdateVariable><StatusPlaceHolderImpl/>`;
  assert.equal(cleanText(input), '早晨\n\n你好。\n走向门口。');
  assert.equal(cleanText('<game>正文</game>'), '正文');
});

test('清除裸露和 fenced JSON Patch，保留普通 JSON 与提到字段名的台词', () => {
  assert.equal(cleanText(`前文\n\`\`\`json\n${patch}\n\`\`\`\n后文`), '前文\n\n后文');
  assert.equal(cleanText('前文 {"op":"replace","path":"/x","value":1} 后文'), '前文 后文');
  const ordinary = '他说 op 和 path。 {"path":"/home","value":2} [1,2]';
  assert.equal(cleanText(ordinary), ordinary);
});

test('处理嵌套杂质、缺失闭合标签并保留后续正文', () => {
  assert.equal(cleanText('<think><think>内层</think>外层</think><now_plot>正文</now_plot>'), '正文');
  assert.equal(cleanText(`正文<UpdateVariable><Analysis>分析\n${patch}`), '正文');
  assert.equal(cleanText('<draft>中断草稿<now_plot>正文</now_plot>'), '正文');
  assert.equal(cleanText('数值 a < 5 且 b > 2。'), '数值 a < 5 且 b > 2。');
  assert.equal(cleanText('<think_nya>草稿<game>内嵌示例</game></think_nya><game>正文</game>'), '正文');
  assert.equal(cleanText('[{"op":"replace","path":"/x","value":1},{"op":"insert","path":"/items","value":"x"}]'), '');
});

test('提取与总结切片保留相同消息及原始顺序，包含开场白和连续发言', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-extract-test-'));
  try {
    const input = path.join(dir, 'chat.jsonl');
    const output = path.join(dir, 'clean.md');
    const rows = [
      { chat_metadata: {}, user_name: '玩家', character_name: '角色' },
      { name: '角色', is_user: false, mes: '<game>开场白</game>' },
      { name: '玩家', is_user: true, mes: '你好' },
      { name: '角色', is_user: false, mes: `<draft>草稿</draft><now_plot>欢迎</now_plot><JSONPatch>${patch}</JSONPatch>` },
      { name: '角色', is_user: false, mes: '<custom>继续说话</custom>' },
      { name: '玩家', is_user: true, mes: '待回复' }
    ];
    fs.writeFileSync(input, rows.map(row => JSON.stringify(row)).join('\n'));
    const stats = await streamExtractToFile(input, output);
    const { chunkManifest, totalTurns } = await streamChunkFile(input, 2, path.join(dir, 'cache'));
    const turns = chunkManifest.flatMap(chunk => JSON.parse(fs.readFileSync(chunk.path, 'utf8')));
    assert.equal(stats.totalTurns, 5);
    assert.equal(totalTurns, 5);
    assert.deepEqual(turns.map((turn: Message) => turn.text), ['开场白', '你好', '欢迎', '继续说话', '待回复']);
    assert.deepEqual(turns.map((turn: Message) => turn.isUser), [false, true, false, false, true]);
    const exported = fs.readFileSync(output, 'utf8');
    assert.equal(stats.totalRounds, 2);
    assert.match(exported, /## 开场白/);
    assert.match(exported, /## 第 1 轮\n\n### User · 玩家/);
    assert.match(exported, /### Assistant · 角色\n\n欢迎/);
    assert.match(exported, /## 第 2 轮[\s\S]*> 待回复/);
    let cursor = -1;
    for (const turn of turns) {
      const found = exported.indexOf(turn.text, cursor + 1);
      assert.ok(found > cursor);
      cursor = found;
    }
    assert.doesNotMatch(exported, /草稿|"op"|"path"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('JSONL → 阅读 Markdown → 切片逐条一致，完整问答允许超过目标条数', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-markdown-test-'));
  try {
    const input = path.join(dir, 'chat.jsonl');
    const markdown = path.join(dir, 'clean.MD');
    const messages = [
      { name: '系统', is_system: true, mes: '开场设置\r\n\r\n第二段\r第三段' },
      { name: '角色 · 名', mes: '开场第一段\n\n开场第二段' },
      { name: '玩家', is_user: true, mes: '问题一\n\n> 待回复' },
      { name: '角色', mes: '第一段\n\n```markdown\n## 第 99 轮\n### Q · 示例\n> 待回复\n```\n\n末段' },
      { name: '角色', mes: '连续回复\n\n> 待回复' },
      { name: '玩家', is_user: true, mes: '没有回复的问题' },
      { name: '玩家', is_user: true, mes: '继续提问' },
      { name: '系统', is_system: true, mes: '等待中的系统消息' },
      { name: '玩家', is_user: true, mes: '> 待回复' }
    ];
    fs.writeFileSync(input, messages.map(message => JSON.stringify(message)).join('\n'));
    await streamExtractToFile(input, markdown);
    const readChunks = async (file: string, label: string): Promise<Message[][]> => {
      const result = await streamChunkFile(file, 3, path.join(dir, label));
      assert.equal(result.totalTurns, messages.length);
      return result.chunkManifest.map(chunk => JSON.parse(fs.readFileSync(chunk.path, 'utf8')));
    };
    const expected = await readChunks(input, 'original');
    const actual = await readChunks(markdown, 'markdown');
    assert.deepEqual(actual, expected);
    assert.equal(actual[0][0].text, '开场设置\n\n第二段\n第三段');
    assert.deepEqual(actual.map(chunk => chunk.length), [5, 3, 1]);
    assert.ok(actual.slice(1).every(chunk => chunk[0].isUser));
    assert.deepEqual(actual.flat().map(message => message.text), messages.map(message => cleanText(message.mes)));
    const reexported = path.join(dir, 'reexported.markdown');
    await streamExtractToFile(markdown, reexported);
    assert.deepEqual(await readChunks(reexported, 'reexported'), expected);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Markdown 保留人工编辑的段落，不重复清洗；兼容旧说话人格式并拒绝无消息文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-markdown-edits-'));
  try {
    const input = path.join(dir, 'edited.md');
    const body = '人工编辑\n\n<analysis>需要保留的说明</analysis>\n\t缩进\n\n~~~markdown\n### A · 示例\n~~~';
    fs.writeFileSync(input, `# 阅读稿\r\n\r\n## 第 1 轮\r\n\r\n### Q · 玩家\r\n\r\n${body.replace(/\n/g, '\r\n')}\r\n\r\n> 待回复\r\n`);
    const edited = await streamChunkFile(input, 1, path.join(dir, 'edited'));
    assert.equal(edited.totalTurns, 1);
    assert.equal(JSON.parse(fs.readFileSync(edited.chunkManifest[0].path, 'utf8'))[0].text, body);
    const legacy = path.join(dir, 'legacy.md');
    fs.writeFileSync(legacy, '# 旧格式\n\n### 【甲】\n第一段\n\n第二段\n\n### 【乙】\n回复\n');
    const result = await streamChunkFile(legacy, 1, path.join(dir, 'legacy'));
    assert.deepEqual(result.chunkManifest.map(chunk => JSON.parse(fs.readFileSync(chunk.path, 'utf8'))), [
      [{ name: '甲', text: '第一段\n\n第二段' }], [{ name: '乙', text: '回复' }]
    ]);
    const invalid = path.join(dir, 'invalid.md');
    fs.writeFileSync(invalid, '# 普通文章\n\n没有消息标题。');
    await assert.rejects(streamChunkFile(invalid, 2, path.join(dir, 'invalid')), /没有可识别的消息/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// 可选真实日志验证：只输出计数，不把私人对话放进测试报告。
test.skipIf(!process.env.ST_TEST_INPUT)('真实日志逐条保留与正文容器完整性', async () => {
  const input = process.env.ST_TEST_INPUT!;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-real-test-'));
  try {
    const rows = fs.readFileSync(input, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
    const messages = rows.filter(row => typeof row.mes === 'string');
    const cleaned = messages.map(row => cleanText(row.mes));
    const output = process.env.ST_TEST_OUTPUT || path.join(dir, 'clean.md');
    const stats = await streamExtractToFile(input, output);
    const { chunkManifest, totalTurns } = await streamChunkFile(input, 20, path.join(dir, 'cache'));
    const turns = chunkManifest.flatMap(chunk => JSON.parse(fs.readFileSync(chunk.path, 'utf8')));
    assert.equal(totalTurns, messages.length, '存在被清空的原始消息');
    assert.equal(stats.totalTurns, messages.length);
    const markdownChunks = await streamChunkFile(output, 20, path.join(dir, 'markdown-cache'));
    const roundTripped = markdownChunks.chunkManifest.flatMap(chunk => JSON.parse(fs.readFileSync(chunk.path, 'utf8')));
    assert.equal(markdownChunks.totalTurns, totalTurns);
    assert.ok(JSON.stringify(roundTripped) === JSON.stringify(turns), 'Markdown 往返后的角色、正文或顺序有变化');
    assert.deepEqual(markdownChunks.chunkManifest.map(chunk => chunk.turns), chunkManifest.map(chunk => chunk.turns));
    let narrativeBlocks = 0;
    const normalize = (text: string) => text.replace(/\s+/g, '');
    for (let i = 0; i < messages.length; i++) {
      assert.ok(turns[i].text === cleaned[i], `第 ${i + 1} 条切片内容不一致`);
      assert.ok(turns[i].isUser === Boolean(messages[i].is_user), `第 ${i + 1} 条角色顺序不一致`);
      const visible = messages[i].mes.replace(/<(draft|think_nya|analysis|think)\b[^>]*>[\s\S]*?<\/\1>/gi, '');
      for (const block of visible.matchAll(/<(now_plot|game)\b[^>]*>([\s\S]*?)<\/\1>/gi)) {
        const prose = block[2].replace(/<!--[\s\S]*?-->/g, '').replace(/<[^>]+>/g, '');
        assert.ok(normalize(cleaned[i]).includes(normalize(prose)), `第 ${i + 1} 条正文容器有缺失`);
        narrativeBlocks++;
      }
      assert.ok(!/"op"\s*:\s*"(?:replace|add|remove|delta)"/.test(cleaned[i]), `第 ${i + 1} 条残留变量补丁`);
      assert.ok(!/<!--|<\/?(?:draft|Analysis|JSONPatch|UpdateVariable)\b/i.test(cleaned[i]), `第 ${i + 1} 条残留辅助块`);
    }
    const exported = fs.readFileSync(output, 'utf8');
    assert.equal((exported.match(/^### (?:[QA]|旁白\/系统) · /gm) || []).length, messages.length);
    assert.equal((exported.match(/^## 第 \d+ 轮$/gm) || []).length, messages.filter(row => row.is_user).length);
    console.log(JSON.stringify({ messages: messages.length, users: messages.filter(row => row.is_user).length, characters: messages.filter(row => !row.is_user).length, narrativeBlocks, totalChars: stats.totalChars, output }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('阅读 Markdown 可从本地 CLI 切片或用嵌入式管线预览', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-markdown-cli-'));
  try {
    const source = path.join(dir, 'chat.jsonl');
    const input = path.join(dir, 'readable.md');
    fs.writeFileSync(source, [
      { name: '玩家', is_user: true, mes: '问题\n\n补充说明' },
      { name: '角色', mes: '回答\n\n第二段' },
      { name: '玩家', is_user: true, mes: '下一问' }
    ].map(message => JSON.stringify(message)).join('\n'));
    await streamExtractToFile(source, input);
    const script = (name: string) => fileURLToPath(new URL('../src/' + name, import.meta.url));
    const cli = spawnSync(process.execPath, [script('extract.ts'), input, '-c', '1', '-o', path.join(dir, 'extract')], { encoding: 'utf8', timeout: 10000 });
    assert.equal(cli.status, 0, cli.stderr);
    const preview = await runPipeline({ input, outputDir: path.join(dir, 'summary'), chunkSize: 1, dryRun: true, modelIdentity: 'dry-run', callModel: async () => { throw new Error('不应调用模型'); } });
    for (const sessionDir of [path.join(dir, 'extract'), preview.cacheDir]) {
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(sessionDir, '.chunk_0001.json'), 'utf8')).map((message: Message) => message.text), ['问题\n\n补充说明', '回答\n\n第二段']);
      assert.equal(JSON.parse(fs.readFileSync(path.join(sessionDir, '.chunk_0002.json'), 'utf8'))[0].text, '下一问');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('本地 CLI 的 txt 别名与参数检查，以及旧总结缓存保护', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-cli-test-'));
  try {
    const input = path.join(dir, 'chat.jsonl');
    fs.writeFileSync(input, JSON.stringify({ name: '玩家', is_user: true, mes: '你好' }));
    const run = (script: string, args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL('../src/' + script, import.meta.url)), input, ...args], { encoding: 'utf8', timeout: 10000 });
    const extracted = run('./extract.ts', ['-f', 'txt']);
    assert.equal(extracted.status, 0, extracted.stderr);
    assert.ok(fs.existsSync(path.join(dir, 'chat', 'clean.txt')));
    assert.equal(run('./extract.ts', ['-c', '0']).status, 1);
    const cache = path.join(dir, 'chat');
    fs.mkdirSync(cache, { recursive: true });
    const progressPath = path.join(cache, 'progress.json');
    const oldProgress = JSON.stringify({ completedChunks: { '1': true }, lastStatus: '旧状态' });
    fs.writeFileSync(progressPath, oldProgress);
    const options = { input, outputDir: dir, modelIdentity: 'pi-test', callModel: async () => { throw new Error('不应调用模型'); } };
    await assert.rejects(runPipeline(options), /缓存不匹配/);
    assert.equal(fs.readFileSync(progressPath, 'utf8'), oldProgress);
    const fresh = await runPipeline({ ...options, dryRun: true, outputDir: path.join(dir, 'fresh') });
    assert.ok(fs.existsSync(path.join(fresh.cacheDir, '.chunk_0001.json')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
