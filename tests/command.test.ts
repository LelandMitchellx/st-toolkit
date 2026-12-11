import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { parseCommand, tokenize } from '../src/command.ts';

test('命令支持带空格的 Windows 路径及总结选项', () => {
  assert.deepEqual(parseCommand('summarize "C:\\聊天 记录\\chat.jsonl" --output "D:\\总结" --chunk-size 50 --max-input-chars 50000 --preset "规则.md" --detail --dry-run'), {
    action: 'summarize', input: 'C:\\聊天 记录\\chat.jsonl', output: 'D:\\总结', chunkSize: 50, maxInputChars: 50000, preset: '规则.md', detail: true, dryRun: true
  });
  assert.deepEqual(parseCommand('extract a.jsonl --format txt'), { action: 'extract', input: 'a.jsonl', format: 'text' });
  assert.equal(parseCommand(''), null);
  assert.equal(parseCommand('status'), 'status');
  assert.equal(parseCommand('cancel'), 'cancel');
});

test('未知参数、跨操作选项、无效预算和未闭合引号提前报错', () => {
  for (const cmd of ['summarize a.jsonl -u https://example.invalid', 'extract a.jsonl --preset x.md', 'extract a.jsonl --detail', 'chunk a.jsonl --detail', 'preset a.json --detail', 'chunk a.jsonl --chunk-size 0', 'chunk a.jsonl --chunk-size NaN', 'extract a.jsonl --format html', 'summarize a b', 'summarize a --preset-order 100']) assert.throws(() => parseCommand(cmd));
  assert.throws(() => tokenize('"未闭合'), /引号/);
});


test('预设条目列表命令和重复选择参数保留路径及选择顺序', () => {
  assert.deepEqual(parseCommand('preset "C:\\预设 文件\\preset.json"'), { action: 'preset', input: 'C:\\预设 文件\\preset.json' });
  assert.deepEqual(parseCommand('summarize chat.jsonl --preset preset.json --preset-prompt after --preset-prompt before'), {
    action: 'summarize', input: 'chat.jsonl', preset: 'preset.json', presetPrompts: ['after', 'before']
  });
  for (const text of [
    'summarize chat.jsonl --preset-prompt before',
    'summarize chat.jsonl --preset preset.json --preset-order 100 --preset-prompt before',
    'summarize chat.jsonl --preset preset.json --preset-prompt before --preset-prompt before',
    'summarize chat.jsonl --preset preset.json --preset-prompt',
    'summarize chat.jsonl --preset preset.json --preset-prompt " "',
    'chunk chat.jsonl --preset-prompt before',
    'preset preset.json --output result.json'
  ]) assert.throws(() => parseCommand(text));
});


test('独立提示词支持多行、引号和与预设叠加，并拒绝空白及跨操作使用', () => {
  const prompt = '独立规则\n保留 "引号" 与 C:\\资料';
  assert.deepEqual(parseCommand("summarize chat.jsonl --prompt '" + prompt + "'"), { action: 'summarize', input: 'chat.jsonl', prompt });
  assert.deepEqual(parseCommand('summarize chat.jsonl --preset preset.json --preset-prompt main --prompt "额外规则"'), {
    action: 'summarize', input: 'chat.jsonl', preset: 'preset.json', presetPrompts: ['main'], prompt: '额外规则'
  });
  for (const command of [
    'summarize chat.jsonl --prompt', 'summarize chat.jsonl --prompt ""', 'summarize chat.jsonl --prompt " "',
    'extract chat.jsonl --prompt rules', 'chunk chat.jsonl --prompt rules', 'preset preset.json --prompt rules'
  ]) assert.throws(() => parseCommand(command));
});


test('模型选项保留提供商与含斜杠的模型 ID，并拒绝缺值、无效格式和跨操作使用', () => {
  assert.deepEqual(parseCommand('summarize chat.jsonl --model "other/org/target"'), {
    action: 'summarize', input: 'chat.jsonl', model: 'other/org/target'
  });
  for (const text of [
    'summarize chat.jsonl --model', 'summarize chat.jsonl --model ""', 'summarize chat.jsonl --model " "',
    'summarize chat.jsonl --model target', 'summarize chat.jsonl --model /target', 'summarize chat.jsonl --model other/',
    'summarize chat.jsonl --model "other/model id"', 'summarize chat.jsonl --model "my provider/target"',
    'extract chat.jsonl --model other/target', 'chunk chat.jsonl --model other/target', 'preset preset.json --model other/target'
  ]) assert.throws(() => parseCommand(text));
});

test('思考强度选项支持有效级别并规范化为小写，拒绝无效值和跨操作使用', () => {
  assert.deepEqual(parseCommand('summarize chat.jsonl --thinking low'), {
    action: 'summarize', input: 'chat.jsonl', thinking: 'low'
  });
  assert.deepEqual(parseCommand('summarize chat.jsonl --thinking HIGH'), {
    action: 'summarize', input: 'chat.jsonl', thinking: 'high'
  });
  assert.deepEqual(parseCommand('summarize chat.jsonl --thinking off'), {
    action: 'summarize', input: 'chat.jsonl', thinking: 'off'
  });
  for (const text of [
    'summarize chat.jsonl --thinking',
    'summarize chat.jsonl --thinking ""',
    'summarize chat.jsonl --thinking " "',
    'summarize chat.jsonl --thinking ultra',
    'extract chat.jsonl --thinking low',
    'chunk chat.jsonl --thinking low',
    'preset preset.json --thinking low'
  ]) assert.throws(() => parseCommand(text));
});
