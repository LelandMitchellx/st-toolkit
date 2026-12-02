import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

export function assertDifferentFile(input: string, output: string) {
  if (path.resolve(input) === path.resolve(output)) throw new Error('输入和输出指向同一文件，已拒绝覆盖原始日志。');
  if (!fs.existsSync(output)) return;
  const a = fs.statSync(input, { bigint: true }), b = fs.statSync(output, { bigint: true });
  if (fs.realpathSync(input) === fs.realpathSync(output) || (a.ino !== 0n && a.dev === b.dev && a.ino === b.ino)) {
    throw new Error('输入和输出指向同一文件，已拒绝覆盖原始日志。');
  }
}

export function writeTextAtomic(file: string, text: string) {
  const temporary = file + '.' + randomUUID() + '.tmp';
  try { fs.writeFileSync(temporary, text, { encoding: 'utf8', flag: 'wx' }); fs.renameSync(temporary, file); }
  finally { fs.rmSync(temporary, { force: true }); }
}

const busy = new Set<string>();
function outputKey(file: string): string {
  let ancestor = path.resolve(file), suffix = '';
  while (!fs.existsSync(ancestor)) { suffix = path.join(path.basename(ancestor), suffix); ancestor = path.dirname(ancestor); }
  const key = path.join(fs.realpathSync(ancestor), suffix);
  return process.platform === 'win32' ? key.toLowerCase() : key;
}
export async function withOutputLocks<T>(files: string[], run: () => Promise<T>): Promise<T> {
  const keys = [...new Set(files.map(outputKey))];
  if (keys.some(key => [...busy].some(other => key === other || key.startsWith(other + path.sep) || other.startsWith(key + path.sep)))) {
    throw new Error('该输出文件或目录已有任务运行，请等待完成或先取消');
  }
  for (const key of keys) busy.add(key);
  try { return await run(); } finally { for (const key of keys) busy.delete(key); }
}
