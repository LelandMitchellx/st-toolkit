import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { CLEANER_VERSION, streamChunkFile, loadChunkManifest, readChunkMessages, formatMessage } from './extract.ts';
import { withOutputLocks, writeTextAtomic, assertDifferentFile } from './files.ts';

const ROOT_DIR = fileURLToPath(new URL('../', import.meta.url));
export type ModelRequest = { systemPrompt: string; userPrompt: string; phase: 'chunk' | 'merge' | 'final' };
export type ModelCaller = (request: ModelRequest) => Promise<string>;
export type PipelineOptions = {
  input: string; manifest?: boolean; outputDir?: string; chunkSize?: number; maxInputChars?: number;
  dryRun?: boolean; modelIdentity: string; callModel: ModelCaller; promptChars?: number;
  presetIdentity?: string; protectedFiles?: string[]; signal?: AbortSignal; onProgress?: (message: string) => void;
};
type Progress = { cleanerVersion: number; fingerprint: string; completedChunks: Record<string, boolean>; lastStatus: string };

export function readStatus(summary: string): string {
  let status = '';
  for (const heading of ['### 【本卷剧情梗概】', '### 【最新状态看板】']) {
    const body = summary.split(heading)[1]?.split(/^### /m)[0]?.trim();
    if (!body) throw new Error('总结缺少非空章节：' + heading);
    if (heading.includes('状态看板')) status = body;
  }
  return status;
}

export async function requestModel(request: ModelRequest, options: Pick<PipelineOptions, 'callModel' | 'maxInputChars' | 'promptChars' | 'signal'>): Promise<string> {
  options.signal?.throwIfAborted();
  if (request.systemPrompt.length + request.userPrompt.length + (options.promptChars ?? 0) > (options.maxInputChars ?? 60000)) {
    throw new Error('请求超出字符预算，已在调用模型前停止；请提高 --max-input-chars 或缩短预设、状态或总结。');
  }
  const result = await options.callModel(request);
  options.signal?.throwIfAborted();
  if (typeof result !== 'string' || !result.trim()) throw new Error('模型返回空响应或非文本响应');
  if (request.phase === 'chunk') readStatus(result);
  if (request.phase === 'final') {
    if (!result.includes('# 全剧剧情编年史与人物关系录')) throw new Error('最终汇总缺少标题');
    for (const heading of ['## 一、背景与参与者', '## 二、阶段编年史', '## 三、人物与阵营关系', '## 四、任务、承诺与伏笔', '## 五、玩法机制、道具与规矩总录']) {
      const body = result.split(heading)[1]?.split(/^#{1,2} /m)[0]?.trim();
      if (!body) throw new Error('最终汇总缺少非空章节：' + heading);
    }
  }
  return result.trim();
}

export async function rollupSummaries(summaries: string[], config: Pick<PipelineOptions, 'callModel' | 'maxInputChars' | 'promptChars' | 'signal'> & { systemPrompt: string }): Promise<string> {
  const prefix = '以下是按顺序排列的剧情纪事；保留消息来源编号，禁止补写事实：\n\n';
  const mergeInstruction = '\n这是中间归并：压缩到原输入一半以内，保留关键事实和原消息编号。';
  const budget = (config.maxInputChars ?? 60000) - config.systemPrompt.length - (config.promptChars ?? 0) - prefix.length - mergeInstruction.length;
  if (budget <= 0) throw new Error('汇总字符预算不足以容纳提示词和预设');
  let level = summaries;
  for (let depth = 0; depth < 8; depth++) {
    if (level.join('\n\n').length <= budget) return requestModel({ systemPrompt: config.systemPrompt, userPrompt: prefix + level.join('\n\n'), phase: 'final' }, config);
    const groups: string[][] = [];
    let group: string[] = [], size = 0;
    for (const text of level) {
      if (text.length > budget) throw new Error('单份总结超出汇总字符预算；请提高 --max-input-chars，分卷缓存已保留。');
      if (size + text.length + 2 > budget && group.length) { groups.push(group); group = []; size = 0; }
      group.push(text); size += text.length + 2;
    }
    if (group.length) groups.push(group);
    const next: string[] = [];
    for (const batch of groups) next.push(await requestModel({
      systemPrompt: config.systemPrompt + mergeInstruction, userPrompt: prefix + batch.join('\n\n'), phase: 'merge'
    }, config));
    if (next.join('\n\n').length >= level.join('\n\n').length) throw new Error('分层汇总未缩短内容，已停止以避免无效重复调用。');
    level = next;
  }
  throw new Error('分层汇总超过 8 层，已停止；请提高字符预算。');
}

export async function runPipeline(options: PipelineOptions) {
  const input = path.resolve(options.input);
  if (!fs.statSync(input).isFile()) throw new Error('输入必须是文件');
  const supplied = options.manifest ? loadChunkManifest(input) : null;
  const stem = path.basename(supplied?.source || input).replace(/\.[^.]+$/, '');
  const baseDir = path.resolve(options.outputDir || path.dirname(input));
  const cacheDir = path.basename(baseDir) === stem ? baseDir : path.join(baseDir, stem);
  const reportPath = path.join(cacheDir, 'summary.md');
  const sourceInputs = [input, ...(supplied?.chunkManifest.map(c => c.path) || [])];
  const protectedInputs = [...sourceInputs, ...(options.protectedFiles ?? [])];
  for (const file of protectedInputs) {
    assertDifferentFile(file, reportPath);
    const relative = path.relative(cacheDir, fs.realpathSync(file));
    if (!options.manifest && !relative.startsWith('..') && !path.isAbsolute(relative)) throw new Error('输入文件不能位于本次生成的缓存目录内');
  }
  return withOutputLocks([cacheDir, reportPath], async () => {
    const chunkSize = options.chunkSize ?? 100;
    const maxInputChars = options.maxInputChars ?? 60000;
    for (const [name, value] of [['chunkSize', chunkSize], ['maxInputChars', maxInputChars]] as const) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error(name + ' 必须是正整数');
    }
    const log = options.onProgress ?? (() => {});
    const config = { ...options, maxInputChars };
    options.signal?.throwIfAborted();
    fs.mkdirSync(cacheDir, { recursive: true });
    const progressPath = path.join(cacheDir, 'progress.json');
    for (const file of protectedInputs) assertDifferentFile(file, progressPath);
    const chunkPromptTemplate = fs.readFileSync(path.join(ROOT_DIR, 'prompts/chunk-summary.md'), 'utf8');
    const rollupPromptTemplate = fs.readFileSync(path.join(ROOT_DIR, 'prompts/final-rollup.md'), 'utf8');
    const inputHash = createHash('sha256');
    for (const file of sourceInputs) {
      inputHash.update(path.basename(file));
      for await (const buffer of fs.createReadStream(file)) { options.signal?.throwIfAborted(); inputHash.update(buffer); }
    }
    const fingerprint = createHash('sha256').update(JSON.stringify({
      schema: 2, cleanerVersion: CLEANER_VERSION, input: fs.realpathSync(input), content: inputHash.digest('hex'),
      chunkSize: supplied ? null : chunkSize, maxInputChars, model: options.modelIdentity,
      preset: options.presetIdentity ?? '', chunkPromptTemplate, rollupPromptTemplate
    })).digest('hex');
    let progress: Progress = { cleanerVersion: CLEANER_VERSION, fingerprint, completedChunks: {}, lastStatus: '' };
    if (fs.existsSync(progressPath)) {
      let parsed: Progress;
      try {
        parsed = JSON.parse(fs.readFileSync(progressPath, 'utf8'));
        if (!parsed || !parsed.completedChunks || typeof parsed.completedChunks !== 'object' || Array.isArray(parsed.completedChunks)
          || !Object.entries(parsed.completedChunks).every(([key, value]) => /^[1-9]\d*$/.test(key) && value === true)
          || typeof parsed.lastStatus !== 'string') throw new Error('检查点结构无效');
      } catch (error) { throw new Error('检查点损坏，请使用新的输出目录；原缓存已保留。', { cause: error }); }
      if (Object.keys(parsed.completedChunks).length && parsed.fingerprint !== fingerprint) {
        throw new Error('输入、切片参数、提示词、预设或模型配置已改变，缓存不匹配；请使用新的输出目录，原缓存已保留。');
      }
      progress = { ...parsed, cleanerVersion: CLEANER_VERSION, fingerprint };
    }
    const chunkBudget = Math.floor((maxInputChars - chunkPromptTemplate.length - (options.promptChars ?? 0) - 512) / 2);
    if (chunkBudget <= 0) throw new Error('字符预算不足以容纳提示词和预设');
    log(supplied ? '验证已有切片清单' : '正在清洗与切片');
    const { chunkManifest, totalTurns } = supplied || await streamChunkFile(input, chunkSize, cacheDir, { maxChars: chunkBudget, signal: options.signal });
    if (!totalTurns) throw new Error('输入中没有有效消息');
    if (supplied) for (const chunk of chunkManifest) {
      options.signal?.throwIfAborted();
      const chars = readChunkMessages(chunk.path).reduce((size, message, i) => size + formatMessage(message, chunk.startMessage + i).length + 2, 0);
      if (chars > chunkBudget) throw new Error('清单第 ' + chunk.index + ' 卷超出字符预算；请重新切片或提高 --max-input-chars');
    }
    const result = { reportPath, cacheDir, manifestPath: supplied ? input : path.join(cacheDir, 'manifest.json'), totalMessages: totalTurns, totalChunks: chunkManifest.length, dryRun: Boolean(options.dryRun) };
    log(`有效消息 ${totalTurns} 条，共 ${chunkManifest.length} 卷`);
    if (options.dryRun) return result;
    const summaries: string[] = [];
    let currentStatus = '', reusablePrefix = true;
    const saveProgress = () => writeTextAtomic(progressPath, JSON.stringify(progress, null, 2));
    for (let i = 0; i < chunkManifest.length; i++) {
      options.signal?.throwIfAborted();
      const chunk = chunkManifest[i];
      const key = String(chunk.index);
      const summaryFile = path.join(cacheDir, '.chunk_' + key.padStart(4, '0') + '.md');
      for (const file of protectedInputs) assertDifferentFile(file, summaryFile);
      if (reusablePrefix && progress.completedChunks[key] && fs.existsSync(summaryFile)) {
        try {
          const existing = fs.readFileSync(summaryFile, 'utf8');
          currentStatus = readStatus(existing); summaries.push('=== 第 ' + key + ' 卷纪事 ===\n' + existing);
          log(`第 ${key} 卷已完成，跳过`); continue;
        } catch { log(`第 ${key} 卷缓存无效，将重算本卷及后续卷`); }
      }
      if (reusablePrefix) {
        reusablePrefix = false;
        const invalid = Object.keys(progress.completedChunks).filter(k => Number(k) >= chunk.index);
        for (const k of invalid) delete progress.completedChunks[k];
        if (invalid.length) { progress.lastStatus = currentStatus; saveProgress(); }
      }
      log(`[${i + 1}/${chunkManifest.length}] 正在总结第 ${key} 卷`);
      const turns = readChunkMessages(chunk.path);
      const userPrompt = '[前情状态看板]\n' + (currentStatus.trim() || '（此为故事序幕，无前置状态）')
        + '\n\n[本卷对话内容]\n' + turns.map((m, n) => formatMessage(m, chunk.startMessage + n)).join('\n\n');
      const summary = await requestModel({ systemPrompt: chunkPromptTemplate, userPrompt, phase: 'chunk' }, config);
      const sourced = `> 来源：消息 ${chunk.startMessage}–${chunk.endMessage}（本次输入中保留的消息，从 1 起编号）\n\n${summary}`;
      writeTextAtomic(summaryFile, sourced);
      summaries.push('=== 第 ' + key + ' 卷纪事 ===\n' + sourced);
      currentStatus = readStatus(summary);
      progress.completedChunks[key] = true; progress.lastStatus = currentStatus; saveProgress();
    }
    log('正在汇总最终编年史');
    const finalReport = await rollupSummaries(summaries, { ...config, systemPrompt: rollupPromptTemplate });
    writeTextAtomic(reportPath, ['> 来源文件：' + path.basename(supplied?.source || input) + '；消息编号与切片 manifest.json 对应。', '', finalReport, '', '---', '', '# 附录：全剧各分卷原始梗概归档', summaries.join('\n\n')].join('\n'));
    log('总结完成：' + reportPath);
    return result;
  });
}
