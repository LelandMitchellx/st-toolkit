import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'bun:test';
import { loadChunkManifest, streamChunkFile } from '../src/extract.ts';

test('外部清单拒绝不支持的版本、不连续的消息范围及错误消息结构', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-manifest-'));
  try {
    const input = path.join(dir, 'chat.jsonl');
    fs.writeFileSync(input, JSON.stringify({ name: '角色', mes: '正文' }));
    await streamChunkFile(input, 2, dir);
    const file = path.join(dir, 'manifest.json');
    const original = fs.readFileSync(file, 'utf8');
    assert.equal(loadChunkManifest(file).totalTurns, 1);
    for (const field of ['version', 'totalMessages', 'startMessage', 'endMessage']) {
      const data = JSON.parse(original);
      if (field === 'version' || field === 'totalMessages') data[field]++;
      else data.chunks[0][field]++;
      fs.writeFileSync(file, JSON.stringify(data));
      assert.throws(() => loadChunkManifest(file), /版本无效|总消息数|来源范围不连续/);
    }
    const legacyData = JSON.parse(original);
    legacyData.chunks[0].file = 'chunk_0001.json';
    fs.writeFileSync(file, JSON.stringify(legacyData));
    assert.throws(() => loadChunkManifest(file), /清单切片序号或文件名无效/);
    fs.writeFileSync(file, original);
    fs.writeFileSync(path.join(dir, '.chunk_0001.json'), JSON.stringify([{ name: '角色', text: 123 }]));
    assert.throws(() => loadChunkManifest(file), /无效的消息切片/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
