import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveTempCacheDir, type PipelineOptions, type ModelRequest } from '../src/pipeline.ts';

export const chunkResponse = (n = 1) => `### 【剧情梗概】\n事件${n} [消息 ${n}]\n\n### 【当前局面】\n局面${n}`;
export const finalResponse = '### 【剧情梗概】\n完整故事脉络 [消息 1–4]。\n\n### 【当前局面】\n故事暂告一段落。';
export const detailedChunkResponse = (n = 1) => `### 【本卷剧情梗概】\n事件${n} [消息 ${n}]\n\n### 【最新状态看板】\n状态${n}`;
export const detailedFinalResponse = '# 全剧剧情编年史与人物关系录\n\n## 一、背景与参与者\n玩家与角色。\n\n## 二、阶段编年史\n事件 [消息 1–4]。\n\n## 三、人物与阵营关系\n关系。\n\n## 四、任务、承诺与伏笔\n未完成事项。\n\n## 五、玩法机制、道具与规矩总录\n道具与规矩记录。';

export async function fixture(run: (f: {
  dir: string; input: string; report: string; cache: string; requests: ModelRequest[]; options: PipelineOptions;
}) => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-toolkit-test-'));
  const input = path.join(dir, 'chat.jsonl');
  const report = path.join(dir, 'chat.summary.md');
  const requests: ModelRequest[] = [];
  fs.writeFileSync(input, [
    { name: '玩家', is_user: true, mes: '第一问' }, { name: '角色', mes: '第一答' },
    { name: '玩家', is_user: true, mes: '第二问' }, { name: '角色', mes: '第二答' }
  ].map(row => JSON.stringify(row)).join('\n'));
  const cache = resolveTempCacheDir(input, report);
  const options: PipelineOptions = { input, outputDir: dir, chunkSize: 2, modelIdentity: 'pi-test-model', async callModel(request) {
    requests.push(request);
    return request.phase === 'final' ? finalResponse : chunkResponse(requests.length);
  }};
  try { await run({ dir, input, report, cache, requests, options }); }
  finally {
    fs.rmSync(cache, { recursive: true, force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
