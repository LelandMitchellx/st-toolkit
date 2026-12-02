import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'bun:test';
import { streamExtractToFile, streamChunkFile } from '../src/extract.ts';
import { withOutputLocks } from '../src/files.ts';

test('拒绝同一路径、硬链接和符号链接覆盖原始日志', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-safety-'));
  try {
    const input = path.join(dir, 'chat.jsonl');
    const raw = JSON.stringify({ name: '玩家', is_user: true, mes: '必须保留' });
    fs.writeFileSync(input, raw);
    const hard = path.join(dir, 'hard.jsonl');
    fs.linkSync(input, hard);
    const aliases = [input, hard];
    const symbolic = path.join(dir, 'symbolic.jsonl');
    try { fs.symlinkSync(input, symbolic); aliases.push(symbolic); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error; }
    for (const output of aliases) {
      await assert.rejects(streamExtractToFile(input, output), /同一文件/);
      assert.equal(fs.readFileSync(input, 'utf8'), raw);
    }
    assert.equal((await streamExtractToFile(input, path.join(dir, 'clean.md'))).totalTurns, 1);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('损坏JSON报告行号并停止，保留已有导出且不留下临时文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-invalid-'));
  try {
    const input = path.join(dir, 'chat.jsonl'), output = path.join(dir, 'clean.md');
    fs.writeFileSync(input, [JSON.stringify({ user_name: '元数据' }), JSON.stringify({ mes: '有效正文' }), '{broken'].join('\n'));
    fs.writeFileSync(output, '原有导出');
    await assert.rejects(streamExtractToFile(input, output), /第 3 行 JSON 损坏/);
    await assert.rejects(streamChunkFile(input, 2, path.join(dir, 'cache')), /第 3 行 JSON 损坏/);
    assert.equal(fs.readFileSync(output, 'utf8'), '原有导出');
    assert.equal(fs.readdirSync(dir).some(file => file.endsWith('.tmp')), false);
    assert.equal(fs.existsSync(path.join(dir, 'cache', 'manifest.json')), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});


test('切片输出与原始日志碰撞时拒绝覆盖，取消导出不替换已有文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-collision-'));
  try {
    const input = path.join(dir, '.chunk_0001.json');
    const raw = JSON.stringify({ name: '玩家', is_user: true, mes: '原始记录' });
    fs.writeFileSync(input, raw);
    await assert.rejects(streamChunkFile(input, 2, dir), /同一文件/);
    assert.equal(fs.readFileSync(input, 'utf8'), raw);
    const output = path.join(dir, 'clean.md'); fs.writeFileSync(output, '原有导出');
    const controller = new AbortController(); controller.abort(new Error('已取消'));
    await assert.rejects(streamExtractToFile(input, output, { signal: controller.signal }), /已取消/);
    assert.equal(fs.readFileSync(output, 'utf8'), '原有导出');
    assert.equal(fs.readdirSync(dir).some(file => file.endsWith('.tmp')), false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('相同输出目录及其子目录不能并发运行，异常后释放锁', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-lock-'));
  try {
    await withOutputLocks([dir], async () => {
      await assert.rejects(withOutputLocks([path.join(dir, 'child')], async () => 1), /已有任务/);
    });
    await assert.rejects(withOutputLocks([dir], async () => { throw new Error('故障'); }), /故障/);
    assert.equal(await withOutputLocks([dir], async () => 42), 42);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
