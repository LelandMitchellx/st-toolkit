import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { CLEANER_VERSION, streamChunkFile, loadChunkManifest, readChunkMessages, formatMessage } from './extract.ts';
import { withOutputLocks, writeTextAtomic, assertDifferentFile } from './files.ts';

const ROOT_DIR = fileURLToPath(new URL('../', import.meta.url));
export type ModelRequest = { systemPrompt: string; userPrompt: string; phase: 'chunk' | 'merge' | 'final' };
export type ModelCaller = (request: ModelRequest) => Promise<string>;
export type PipelineOptions = {
  input: string; manifest?: boolean; output?: string; outputDir?: string; chunkSize?: number; maxInputChars?: number;
  dryRun?: boolean; detail?: boolean; modelIdentity: string; callModel: ModelCaller; promptChars?: number;
  presetIdentity?: string; protectedFiles?: string[]; signal?: AbortSignal; onProgress?: (message: string) => void;
};
type Progress = { cleanerVersion: number; fingerprint: string; completedChunks: Record<string, boolean>; lastStatus: string };

const SUMMARY_MODES = {
  brief: {
    chunkPrompt: 'prompts/brief-summary.md',
    rollupPrompt: 'prompts/brief-summary.md',
    chunkHeadings: ['### 【剧情梗概】', '### 【当前局面】'] as const,
    finalHeadings: ['### 【剧情梗概】', '### 【当前局面】'] as const,
    statusHeading: '### 【当前局面】',
    finalTitle: undefined as string | undefined,
    contextLabel: '[前情局面]',
    emptyContext: '（此为故事开篇，无前置剧情）',
    rollupLog: '正在合并剧情梗概',
  },
  detailed: {
    chunkPrompt: 'prompts/chunk-summary.md',
    rollupPrompt: 'prompts/final-rollup.md',
    chunkHeadings: ['### 【本卷剧情梗概】', '### 【最新状态看板】'] as const,
    finalHeadings: ['## 一、背景与参与者', '## 二、阶段编年史', '## 三、人物与阵营关系', '## 四、任务、承诺与伏笔', '## 五、玩法机制、道具与规矩总录'] as const,
    statusHeading: '### 【最新状态看板】',
    finalTitle: '# 全剧剧情编年史与人物关系录' as string | undefined,
    contextLabel: '[前情状态看板]',
    emptyContext: '（此为故事序幕，无前置状态）',
    rollupLog: '正在汇总最终编年史',
  },
};
const summaryMode = (detail?: boolean) => detail ? SUMMARY_MODES.detailed : SUMMARY_MODES.brief;

function readSections(text: string, headings: readonly string[], errorPrefix: string, statusHeading?: string): string {
  let status = '';
  for (const heading of headings) {
    const boundary = heading.startsWith('### ') ? /^#{1,3} /m : /^#{1,2} /m;
    const body = text.split(heading)[1]?.split(boundary)[0]?.trim();
    if (!body) throw new Error(errorPrefix + heading);
    if (statusHeading && heading === statusHeading) status = body;
  }
  return status;
}

export function readStatus(summary: string, detail = false): string {
  const mode = summaryMode(detail);
  return readSections(summary, mode.chunkHeadings, '总结缺少非空章节：', mode.statusHeading);
}

export async function requestModel(request: ModelRequest, options: Pick<PipelineOptions, 'callModel' | 'maxInputChars' | 'promptChars' | 'signal' | 'detail'>): Promise<string> {
  options.signal?.throwIfAborted();
  if (request.systemPrompt.length + request.userPrompt.length + (options.promptChars ?? 0) > (options.maxInputChars ?? 60000)) {
    throw new Error('请求超出字符预算，已在调用模型前停止；请提高 --max-input-chars 或缩短预设、状态或总结。');
  }
  const result = await options.callModel(request);
  options.signal?.throwIfAborted();
  if (typeof result !== 'string' || !result.trim()) throw new Error('模型返回空响应或非文本响应');
  const mode = summaryMode(options.detail);
  if (request.phase === 'chunk') readStatus(result, options.detail);
  if (request.phase === 'final') {
    if (mode.finalTitle && !result.includes(mode.finalTitle)) throw new Error('最终汇总缺少标题');
    readSections(result, mode.finalHeadings, '最终汇总缺少非空章节：');
  }
  return result.trim();
}

export async function rollupSummaries(summaries: string[], config: Pick<PipelineOptions, 'callModel' | 'maxInputChars' | 'promptChars' | 'signal' | 'detail'> & { systemPrompt: string }): Promise<string> {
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
      if (text.length > budget) throw new Error('单份总结超出汇总字符预算；请提高 --max-input-chars，临时断点已暂存系统临时目录。');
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

function resolveSummaryReportPath(input: string, stem: string, target?: string): string {
  if (!target) return path.join(path.dirname(input), `${stem}.summary.md`);
  const resolved = path.resolve(target);
  const isFileTarget = /\.(md|markdown)$/i.test(resolved) && (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory());
  return isFileTarget ? resolved : path.join(resolved, `${stem}.summary.md`);
}

export function resolveTempCacheDir(input: string, reportPath: string): string {
  const workspaceKey = createHash('sha256')
    .update(JSON.stringify([fs.realpathSync(input), path.resolve(reportPath)]))
    .digest('hex')
    .slice(0, 16);
  return path.join(os.tmpdir(), 'st-toolkit-cache', workspaceKey);
}

export async function runPipeline(options: PipelineOptions) {
  const input = path.resolve(options.input);
  if (!fs.statSync(input).isFile()) throw new Error('输入必须是文件');
  const supplied = options.manifest ? loadChunkManifest(input) : null;
  const stem = path.basename(supplied?.source || input).replace(/\.[^.]+$/, '');
  const reportPath = resolveSummaryReportPath(input, stem, options.output ?? options.outputDir);
  const cacheDir = options.dryRun
    ? path.join(os.tmpdir(), 'st-toolkit-dryrun-' + randomUUID())
    : resolveTempCacheDir(input, reportPath);
  const sourceInputs = [input, ...(supplied?.chunkManifest.map(c => c.path) || [])];
  const protectedInputs = [...sourceInputs, ...(options.protectedFiles ?? [])];
  for (const file of protectedInputs) assertDifferentFile(file, reportPath);
  const lockTargets = options.dryRun ? [cacheDir] : [cacheDir, reportPath];
  return withOutputLocks(lockTargets, async () => {
    const chunkSize = options.chunkSize ?? 100;
    const maxInputChars = options.maxInputChars ?? 60000;
    for (const [name, value] of [['chunkSize', chunkSize], ['maxInputChars', maxInputChars]] as const) {
      if (!Number.isSafeInteger(value) || value <= 0) throw new Error(name + ' 必须是正整数');
    }
    const log = options.onProgress ?? (() => {});
    const config = { ...options, maxInputChars };
    options.signal?.throwIfAborted();
    try {
      fs.mkdirSync(cacheDir, { recursive: true });
      const progressPath = path.join(cacheDir, 'progress.json');
      const mode = summaryMode(options.detail);
      const chunkPromptTemplate = fs.readFileSync(path.join(ROOT_DIR, mode.chunkPrompt), 'utf8');
      const rollupPromptTemplate = fs.readFileSync(path.join(ROOT_DIR, mode.rollupPrompt), 'utf8');
      const inputHash = createHash('sha256');
      for (const file of sourceInputs) {
        inputHash.update(path.basename(file));
        for await (const buffer of fs.createReadStream(file)) { options.signal?.throwIfAborted(); inputHash.update(buffer); }
      }
      const fingerprint = createHash('sha256').update(JSON.stringify({
        schema: 2, cleanerVersion: CLEANER_VERSION, input: fs.realpathSync(input), content: inputHash.digest('hex'),
        chunkSize: supplied ? null : chunkSize, maxInputChars, model: options.modelIdentity,
        preset: options.presetIdentity ?? '', detail: Boolean(options.detail), chunkPromptTemplate, rollupPromptTemplate
      })).digest('hex');
      let progress: Progress = { cleanerVersion: CLEANER_VERSION, fingerprint, completedChunks: {}, lastStatus: '' };
      if (!options.dryRun && fs.existsSync(progressPath)) {
        let shouldReset = false;
        try {
          const parsed: Progress = JSON.parse(fs.readFileSync(progressPath, 'utf8'));
          const valid = parsed && parsed.completedChunks && typeof parsed.completedChunks === 'object' && !Array.isArray(parsed.completedChunks)
            && Object.entries(parsed.completedChunks).every(([key, value]) => /^[1-9]\d*$/.test(key) && value === true)
            && typeof parsed.lastStatus === 'string';
          if (!valid || (Object.keys(parsed.completedChunks).length && parsed.fingerprint !== fingerprint)) {
            shouldReset = true;
          } else {
            progress = { ...parsed, cleanerVersion: CLEANER_VERSION, fingerprint };
          }
        } catch {
          shouldReset = true;
        }
        if (shouldReset) {
          log('检测到临时缓存与当前配置不一致或已损坏，已重置缓存并重新总结');
          fs.rmSync(cacheDir, { recursive: true, force: true });
          fs.mkdirSync(cacheDir, { recursive: true });
        }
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
      const result = {
        reportPath,
        ...(supplied ? { manifestPath: input } : {}),
        totalMessages: totalTurns,
        totalChunks: chunkManifest.length,
        dryRun: Boolean(options.dryRun),
      };
      log(`有效消息 ${totalTurns} 条，共 ${chunkManifest.length} 卷`);
      if (options.dryRun) return result;
      const summaries: string[] = [];
      let currentStatus = '', lastRawSummary = '', reusablePrefix = true;
      const saveProgress = () => writeTextAtomic(progressPath, JSON.stringify(progress, null, 2));
      for (let i = 0; i < chunkManifest.length; i++) {
        options.signal?.throwIfAborted();
        const chunk = chunkManifest[i];
        const key = String(chunk.index);
        const summaryFile = path.join(cacheDir, '.chunk_' + key.padStart(4, '0') + '.md');
        if (reusablePrefix && progress.completedChunks[key] && fs.existsSync(summaryFile)) {
          try {
            const existing = fs.readFileSync(summaryFile, 'utf8');
            currentStatus = readStatus(existing, options.detail);
            lastRawSummary = existing.replace(/^> 来源：[^\n]*\n+/, '').trim();
            summaries.push('=== 第 ' + key + ' 卷纪事 ===\n' + existing);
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
        const userPrompt = mode.contextLabel + '\n' + (currentStatus.trim() || mode.emptyContext)
          + '\n\n[本卷对话内容]\n' + turns.map((m, n) => formatMessage(m, chunk.startMessage + n)).join('\n\n');
        const summary = await requestModel({ systemPrompt: chunkPromptTemplate, userPrompt, phase: 'chunk' }, config);
        const sourced = `> 来源：消息 ${chunk.startMessage}–${chunk.endMessage}（本次输入中保留的消息，从 1 起编号）\n\n${summary}`;
        writeTextAtomic(summaryFile, sourced);
        summaries.push('=== 第 ' + key + ' 卷纪事 ===\n' + sourced);
        lastRawSummary = summary;
        currentStatus = readStatus(summary, options.detail);
        progress.completedChunks[key] = true; progress.lastStatus = currentStatus; saveProgress();
      }
      let finalReport: string;
      if (!options.detail && chunkManifest.length === 1) {
        finalReport = lastRawSummary;
      } else {
        log(mode.rollupLog);
        finalReport = await rollupSummaries(summaries, { ...config, systemPrompt: rollupPromptTemplate });
      }
      fs.mkdirSync(path.dirname(reportPath), { recursive: true });
      const sourceNote = supplied
        ? '> 来源文件：' + path.basename(supplied.source) + '；消息编号与切片清单 ' + path.basename(input) + ' 对应。'
        : '> 来源文件：' + path.basename(input) + '；消息编号按本次输入保留的有效消息从 1 起顺序编号。';
      writeTextAtomic(reportPath, [sourceNote, '', finalReport].join('\n'));
      fs.rmSync(cacheDir, { recursive: true, force: true });
      log('总结完成：' + reportPath);
      return result;
    } finally {
      if (options.dryRun) fs.rmSync(cacheDir, { recursive: true, force: true });
    }
  });
}
