import assert from 'node:assert/strict';
import { test } from 'bun:test';
import { parsePreset, presetChars, TASK_REMINDER } from '../src/preset.ts';

function data() { return {
  prompts: [
    { identifier: 'after', role: 'assistant', content: '后置' },
    { identifier: 'disabled', role: 'system', content: '{{unsupported}}' },
    { identifier: 'chatHistory', marker: true },
    { identifier: 'worldInfoBefore', marker: true },
    { identifier: 'before', role: 'system', content: '前置', injection_position: 0 }
  ],
  prompt_order: [100, 101].map(character_id => ({ character_id, order: [
    { identifier: 'before', enabled: true }, { identifier: 'disabled', enabled: false },
    { identifier: 'worldInfoBefore', enabled: true }, { identifier: 'chatHistory', enabled: true }, { identifier: 'after', enabled: true }
  ] }))
}; }

test('酒馆预设按启用排序编译，保留角色及历史位置，并明确未加载的外部内容', () => {
  const value = data();
  assert.throws(() => parsePreset(JSON.stringify(value), true), /多套排序/);
  const preset = parsePreset(JSON.stringify(value), true, '101');
  assert.deepEqual(preset.before, [{ role: 'system', content: '前置' }]);
  assert.deepEqual(preset.after, [{ role: 'assistant', content: '后置' }]);
  assert.equal(preset.order, '101');
  assert.ok(preset.warnings.some(w => w.includes('worldInfoBefore')));
  assert.equal(presetChars(preset), TASK_REMINDER.length + 4);
  assert.throws(() => parsePreset(JSON.stringify(value), true, 'missing'), /找不到/);
});

test('未展开宏、深度注入、无效结构和缺失排序项在调用前明确拒绝', () => {
  assert.throws(() => parsePreset('规则 {{char}}', false), /未解析/);
  for (const change of [
    (value: ReturnType<typeof data>) => { value.prompts[4].injection_position = 1; },
    (value: ReturnType<typeof data>) => { value.prompt_order[0].order[0].identifier = 'missing'; },
    (value: ReturnType<typeof data>) => { value.prompts[4].content = '{{char}}'; }
  ]) {
    const value = data(); change(value);
    assert.throws(() => parsePreset(JSON.stringify(value), true, '100'));
  }
  assert.throws(() => parsePreset('{}', true), /prompts/);
  assert.throws(() => parsePreset('', false), /为空/);
  assert.deepEqual(parsePreset('普通系统规则', false).before, [{ role: 'system', content: '普通系统规则' }]);
});


test('按标识选择绕过多套排序及禁用状态，按参数顺序前置并保留角色', () => {
  const value = data();
  value.prompts[1].content = '显式选择的禁用条目';
  const preset = parsePreset(JSON.stringify(value), true, undefined, ['after', 'disabled', 'before']);
  assert.deepEqual(preset.before, [
    { role: 'assistant', content: '后置' },
    { role: 'system', content: '显式选择的禁用条目' },
    { role: 'system', content: '前置' }
  ]);
  assert.deepEqual(preset.after, []);
  assert.equal(preset.order, undefined);
  assert.equal(presetChars(preset), TASK_REMINDER.length + preset.before.reduce((n, m) => n + m.content.length, 0));
  assert.deepEqual(parsePreset(JSON.stringify({ prompts: value.prompts }), true, undefined, ['before']).before, [{ role: 'system', content: '前置' }]);
});

test('条目选择验证缺失、重复、空值、内容标记及与排序互斥；仅校验选中内容', () => {
  const text = JSON.stringify(data());
  assert.deepEqual(parsePreset(text, true, undefined, ['before']).before, [{ role: 'system', content: '前置' }]);
  for (const ids of [[], [''], [' '], ['before', 'before'], ['missing'], ['chatHistory'], ['worldInfoBefore'], ['disabled']]) {
    assert.throws(() => parsePreset(text, true, undefined, ids));
  }
  assert.throws(() => parsePreset(text, true, '100', ['before']), /不能同时/);
  assert.throws(() => parsePreset('普通规则', false, undefined, ['before']), /仅支持酒馆 JSON/);
  const value = data(); value.prompts[4].injection_position = 1;
  assert.throws(() => parsePreset(JSON.stringify(value), true, undefined, ['before']), /深度注入/);
  const empty = { prompts: [{ identifier: 'empty', role: 'system', content: ' ' }] };
  assert.throws(() => parsePreset(JSON.stringify(empty), true, undefined, ['empty']), /内容为空/);
});
