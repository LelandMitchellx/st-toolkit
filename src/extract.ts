#!/usr/bin/env bun
/**
 * st-toolkit extract.ts
 * 工业级酒馆聊天日志（JSONL / Markdown / TXT）流式脱水与格式化提取工具
 * Bun + TypeScript，无第三方运行时依赖
 */

import fs from 'node:fs';
import readline from 'node:readline';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { assertDifferentFile, writeTextAtomic } from './files.ts';
export interface Message {
  name: string;
  role?: 'User' | 'Assistant' | 'System' | '玩家' | '角色' | '旁白/系统';
  isUser?: boolean;
  text: string;
}

export interface ChunkInfo {
  index: number;
  file: string;
  turns: number;
  path: string;
  startMessage: number;
  endMessage: number;
}

type OutputFormat = 'markdown' | 'text';
type ExtractArgs = {
  inputFile: string | null;
  outputFile: string | null;
  format: OutputFormat;
  chunkSize: number | null;
  maxChars: number;
  help: boolean;
};


export const CLEANER_VERSION = 4;

const AUXILIARY_TAGS = new Set([
  'style', 'script', 'draft', 'analysis', 'think', 'thinking', 'think_nya',
  'jsonpatch', 'updatevariable', 'initvar', 'status_screen', 'statusplaceholderimpl',
  'summary', 'action', 'options', 'option', 'comment', 'writing_covenant',
  'ta_status', 'ta_plan', 'ta_npc_inner', 'ta_hub', 'ta_choices', 'ta_plot',
  'ta_bond', 'ta_fun', 'ta_explore', 'ta_record', 'ta_user_record', 'bbs_start'
]);
const NARRATIVE_TAGS = new Set(['now_plot', 'game', 'ta_zh']);
const PATCH_OPS = new Set(['add', 'remove', 'replace', 'move', 'copy', 'test', 'delta', 'insert']);

function isPatch(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0 && value.every(isPatch);
  return value !== null && typeof value === 'object'
    && 'op' in value && typeof value.op === 'string' && PATCH_OPS.has(value.op)
    && 'path' in value && typeof value.path === 'string';
}

function stripJsonPatches(text: string) {
  let output = '';
  let cursor = 0;
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== '{' && text[start] !== '[') continue;
    const stack = [];
    let quoted = false;
    let escaped = false;
    let end = start;
    for (; end < text.length; end++) {
      const char = text[end];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === '\\') escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if (char === '{' || char === '[') stack.push(char);
      else if (char === '}' || char === ']') {
        if (stack.pop() !== (char === '}' ? '{' : '[')) break;
        if (stack.length === 0) {
          try {
            if (isPatch(JSON.parse(text.slice(start, end + 1)))) {
              output += text.slice(cursor, start);
              cursor = end + 1;
            }
            start = end;
          } catch { /* 普通括号文本按原样保留。 */ }
          break;
        }
      }
    }
  }
  return output + text.slice(cursor);
}

/** 保留正文和未知标签中的文字，仅移除明确的辅助内容。 */
export function cleanText(text: unknown): string {
  if (typeof text !== 'string' || !text) return '';
  const source = text.replace(/\r\n?/g, '\n').replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  const hidden: string[] = [];
  const parts: string[] = [];
  let cursor = 0;
  const tags = /<(\/?)\s*([a-zA-Z][\w:-]*)(?:\s+[^<>]*?)?\s*(\/?)>/g;
  for (const match of source.matchAll(tags)) {
    if (hidden.length === 0) parts.push(source.slice(cursor, match.index));
    const [, closing, rawTag, selfClosing] = match;
    const tag = rawTag.toLowerCase();
    // shortcut: 未闭合辅助块遇到正文容器时恢复；复杂模板需专门解析器。
    if (!closing && NARRATIVE_TAGS.has(tag) && hidden.length > 0
      && !new RegExp(`</\\s*${hidden[0]}\\s*>`, 'i').test(source.slice(match.index))) {
      hidden.length = 0;
    }
    if (AUXILIARY_TAGS.has(tag)) {
      if (closing) {
        const index = hidden.lastIndexOf(tag);
        if (index !== -1) hidden.length = index;
      } else if (!selfClosing) hidden.push(tag);
    } else if (hidden.length === 0 && /^(br|hr|p|div|scene_time|now_plot|game|ta_zh)$/.test(tag)) {
      parts.push('\n');
    }
    cursor = match.index + match[0].length;
  }
  if (hidden.length === 0) parts.push(source.slice(cursor));
  return stripJsonPatches(parts.join(''))
    .replace(/```(?:json|jsonpatch)?[ \t]*\n\s*```/gi, '')
    .replace(/\{\{(?:get|set|inc|dec)var::[^}]+\}\}/gi, '')
    .replace(/\{\{(?:roll|random|dice)::[^}]+\}\}/gi, '')
    .replace(/data:image\/[^;]+;base64,[A-Za-z0-9+/=]+/g, '[图片数据已剔除]')
    .replace(/\[System Note:[\s\S]*?\]/gi, '')
    .replace(/\[OOC:[\s\S]*?\]/gi, '')
    .replace(/\(OOC:[\s\S]*?\)/gi, '')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// shortcut: Markdown 仅识别本工具的轮次/说话人标题；任意 Markdown 需专门的导入器。
async function* readMarkdownMessages(lines: AsyncIterable<string>): AsyncGenerator<Message> {
  let message: Omit<Message, 'text'> | null = null;
  let body: string[] = [];
  let fence: string | null = null;
  let awaitingReply = false;
  let messageCount = 0;

  function finishMessage(roundEnd: boolean): Message | null {
    if (!message) return null;
    let text = body.join('\n').trim();
    if (roundEnd && awaitingReply) text = text.replace(/\n\n> 待回复$/, '').trimEnd();
    const result = text ? { ...message, text } : null;
    message = null;
    body = [];
    return result;
  }

  for await (const line of lines) {
    const trimmed = line.trim();
    const fenceMatch = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (message && fenceMatch) {
      if (!fence) fence = fenceMatch[1];
      else if (fenceMatch[1][0] === fence[0] && fenceMatch[1].length >= fence.length && !fenceMatch[2].trim()) fence = null;
      body.push(line);
      continue;
    }
    if (fence) {
      body.push(line);
      continue;
    }
    const heading = trimmed.match(/^### (User|Assistant|System|Q|A|旁白\/系统) · (.+)$/i);
    const legacyHeading = trimmed.match(/^### 【(.+)】$/);
    const roundHeading = /^## (?:开场白|第 \d+ 轮)$/.test(trimmed);
    if (heading || legacyHeading || roundHeading) {
      const isQuestionHeading = heading ? ['Q', 'USER'].includes(heading[1].toUpperCase()) : false;
      const previous = finishMessage(roundHeading || isQuestionHeading);
      if (previous) {
        messageCount++;
        yield previous;
      }
      if (heading) {
        const [, label, name] = heading;
        const normalized = label.toUpperCase();
        const isUserRole = normalized === 'Q' || normalized === 'USER';
        const isSysRole = normalized === 'SYSTEM' || label === '旁白/系统';
        const role = isUserRole ? 'User' : isSysRole ? 'System' : 'Assistant';
        message = { name, role, isUser: isUserRole };
        if (isUserRole) awaitingReply = true;
        else if (!isSysRole) awaitingReply = false;
      } else if (legacyHeading) message = { name: legacyHeading[1] };
    } else if (message) body.push(line);
  }
  const last = finishMessage(true);
  if (last) {
    messageCount++;
    yield last;
  }
  if (messageCount === 0) throw new Error('Markdown 中没有可识别的消息；请使用本工具导出的 Q/A 或【说话人】标题。');
}

/**
 * 流式切分 JSONL、脱水 Markdown 或 TXT（供 Pipeline / Summarize 消费）
 */
async function* readMessages(filePath: string): AsyncGenerator<Message> {
  const input = fs.createReadStream(filePath, { encoding: 'utf8' });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  try {
    if (/\.(?:md|markdown)$/i.test(filePath)) {
      yield* readMarkdownMessages(lines);
      return;
    }
    let lineNumber = 0;
    let speaker = '旁白/角色';
    for await (const line of lines) {
      lineNumber++;
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (/\.(?:jsonl|json)$/i.test(filePath)) {
        let item;
        try { item = JSON.parse(trimmed); }
        catch { throw new Error(`第 ${lineNumber} 行 JSON 损坏；已停止，未静默跳过记录。`); }
        if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`第 ${lineNumber} 行必须是消息或元数据对象`);
        const raw = item.mes ?? item.text ?? item.content;
        if (raw == null) continue;
        if (typeof raw !== 'string' || (item.name != null && typeof item.name !== 'string')) {
          throw new Error(`第 ${lineNumber} 行消息字段类型无效`);
        }
        const text = cleanText(raw);
        if (text) {
          const isUser = Boolean(item.is_user);
          const rawRole = typeof item.role === 'string' ? item.role.trim().toLowerCase() : '';
          const role = rawRole === 'user' ? 'User'
            : rawRole === 'system' ? 'System'
            : rawRole === 'assistant' ? 'Assistant'
            : isUser ? 'User'
            : item.is_system ? 'System'
            : 'Assistant';
          yield { name: item.name || role, role, isUser, text };
        }
      } else {
        const match = trimmed.match(/^([\w\u4e00-\u9fa5]{1,20})[:：]\s*(.*)$/);
        if (match) speaker = match[1];
        const text = cleanText(match ? match[2] : trimmed);
        if (text) yield { name: speaker, text };
      }
    }
  } finally { lines.close(); input.destroy(); }
}

export function readChunkMessages(filePath: string): Message[] {
  try {
    const messages = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!Array.isArray(messages) || !messages.length || !messages.every(message =>
      message && typeof message.name === 'string' && typeof message.text === 'string' && message.text.trim()
      && (message.role === undefined || ['User', 'Assistant', 'System', '玩家', '角色', '旁白/系统'].includes(message.role))
      && (message.isUser === undefined || typeof message.isUser === 'boolean'))) throw new Error('无效的消息切片');
    return messages;
  } catch (error) {
    throw new Error(`无法读取消息切片 ${filePath}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

export function loadChunkManifest(manifestPath: string) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    throw new Error(`无法读取切片清单 ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
  if (data?.version !== 1 || typeof data.source !== 'string' || !data.source
    || !Number.isSafeInteger(data.totalMessages) || data.totalMessages <= 0
    || !Array.isArray(data.chunks) || !data.chunks.length) throw new Error('切片清单结构或版本无效');
  const root = fs.realpathSync(path.dirname(manifestPath));
  let totalTurns = 0;
  const chunkManifest: ChunkInfo[] = data.chunks.map((item: ChunkInfo, i: number) => {
    const file = `.chunk_${String(i + 1).padStart(4, '0')}.json`;
    if (!item || item.index !== i + 1 || item.file !== file) throw new Error('清单切片序号或文件名无效');
    const chunkPath = fs.realpathSync(path.join(root, file));
    if (!chunkPath.startsWith(root + path.sep)) throw new Error('清单切片不能位于清单目录之外');
    const messages = readChunkMessages(chunkPath);
    if (item.turns !== messages.length || item.startMessage !== totalTurns + 1
      || item.endMessage !== totalTurns + messages.length) throw new Error('清单消息数量或来源范围不连续');
    totalTurns += messages.length;
    return { ...item, path: chunkPath };
  });
  if (data.totalMessages !== totalTurns) throw new Error('清单总消息数与切片不一致');
  return { source: data.source as string, chunkManifest, totalTurns };
}

export function formatMessage(message: Message, index: number): string {
  const tag = message.role ? `${message.name} [${message.role}]` : message.name;
  return `[消息 ${index}]【${tag}】：${message.text}`;
}

export async function streamChunkFile(filePath: string, chunkSize: number, cacheDir: string, options: { maxChars?: number; signal?: AbortSignal } = {}) {
  if (!Number.isSafeInteger(chunkSize) || chunkSize <= 0) throw new Error('chunkSize 必须是正整数');
  const maxChars = options.maxChars ?? 60000;
  if (!Number.isSafeInteger(maxChars) || maxChars <= 0) throw new Error('maxChars 必须是正整数');
  options.signal?.throwIfAborted();
  fs.mkdirSync(cacheDir, { recursive: true });
  assertDifferentFile(filePath, path.join(cacheDir, 'manifest.json'));
  let currentChunk: Message[] = [], round: Message[] = [];
  let totalTurns = 0, chunkChars = 0, roundChars = 0;
  const chunkManifest: ChunkInfo[] = [];
  function flushChunk() {
    if (!currentChunk.length) return;
    const index = chunkManifest.length + 1;
    const file = '.chunk_' + String(index).padStart(4, '0') + '.json';
    const chunkPath = path.join(cacheDir, file);
    assertDifferentFile(filePath, chunkPath);
    writeTextAtomic(chunkPath, JSON.stringify(currentChunk, null, 2));
    chunkManifest.push({ index, file, path: chunkPath, turns: currentChunk.length,
      startMessage: totalTurns - currentChunk.length + 1, endMessage: totalTurns });
    currentChunk = []; chunkChars = 0;
  }
  function appendRound() {
    if (!round.length) return;
    if (currentChunk.length >= chunkSize || chunkChars + roundChars > maxChars) flushChunk();
    currentChunk.push(...round); totalTurns += round.length; chunkChars += roundChars;
    round = []; roundChars = 0;
  }
  for await (const message of readMessages(filePath)) {
    options.signal?.throwIfAborted();
    if (message.isUser !== false) appendRound();
    round.push(message);
    roundChars += formatMessage(message, totalTurns + round.length).length + 2;
    if (roundChars > maxChars) throw new Error(`单轮问答超出字符预算 ${maxChars}（从消息 ${totalTurns + 1} 开始）；请提高预算或人工拆分这轮，未截断正文。`);
  }
  options.signal?.throwIfAborted();
  appendRound(); flushChunk();
  writeTextAtomic(path.join(cacheDir, 'manifest.json'), JSON.stringify({
    version: 1, source: fs.realpathSync(filePath), totalMessages: totalTurns, maxChars, chunks: chunkManifest
  }, null, 2));
  return { chunkManifest, totalTurns };
}

export async function streamExtractToFile(filePath: string, outputPath: string, options: { format?: OutputFormat; signal?: AbortSignal } = {}) {
  if (fs.existsSync(outputPath)) {
    const input = fs.statSync(filePath, { bigint: true });
    const output = fs.statSync(outputPath, { bigint: true });
    if (fs.realpathSync(filePath) === fs.realpathSync(outputPath)
      || (input.ino !== 0n && input.dev === output.dev && input.ino === output.ino)) {
      throw new Error('输入和输出指向同一文件，已拒绝覆盖原始日志。');
    }
  }
  const temporary = path.join(path.dirname(outputPath), '.' + path.basename(outputPath) + '.' + randomUUID() + '.tmp');
  const output = fs.createWriteStream(temporary, { encoding: 'utf8', flags: 'wx' });
  const completion = finished(output);
  void completion.catch(() => {});
  const format = options.format || 'markdown';
  const speakers = new Set<string>();
  let totalTurns = 0, totalChars = 0, roundIndex = 0;
  let awaitingReply = false, openingWritten = false;
  async function write(text: string) { if (!output.write(text)) await once(output, 'drain'); }
  try {
    if (format === 'markdown') {
      await write('# ' + path.basename(filePath).replace(/\.[^.]+$/, '') + ' - 对话脱水实录\n\n> 自动脱水提取工具：st-toolkit\n\n---\n\n');
    }
    for await (const message of readMessages(filePath)) {
      options.signal?.throwIfAborted();
      const { name, role, isUser, text } = message;
      speakers.add(name); totalTurns++; totalChars += text.length;
      if (isUser) roundIndex++;
      if (format !== 'markdown') { await write(`【${name}】：${text}\n\n`); continue; }
      if (isUser === undefined) { await write(`### 【${name}】\n${text}\n\n`); continue; }
      let prefix = '';
      if (isUser) {
        if (awaitingReply) prefix += '> 待回复\n\n';
        prefix += `## 第 ${roundIndex} 轮\n\n`;
        awaitingReply = true;
      } else if (!roundIndex && !openingWritten) { prefix += '## 开场白\n\n'; openingWritten = true; }
      const label = role || (isUser ? 'User' : 'Assistant');
      if (label !== 'User' && label !== 'System') awaitingReply = false;
      await write(`${prefix}### ${label} · ${name}\n\n${text}\n\n`);
    }
    if (format === 'markdown' && awaitingReply) await write('> 待回复\n\n');
    output.end(); await completion;
    options.signal?.throwIfAborted();
    fs.renameSync(temporary, outputPath);
    return { totalTurns, totalRounds: roundIndex, totalChars, speakers: Array.from(speakers) };
  } finally {
    output.destroy();
    await completion.catch(() => {});
    fs.rmSync(temporary, { force: true });
  }
}

// 命令行参数解析
function parseArgs(argv: string[]) {
  const args: ExtractArgs = {
    inputFile: null,
    outputFile: null,
    format: 'markdown',
    chunkSize: null,
    maxChars: 60000,
    help: false
  };

  const rest = argv.slice(2);
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--help' || arg === '-h') {
      args.help = true;
    } else if (arg === '--output' || arg === '-o') {
      args.outputFile = rest[++i];
    } else if (arg === '--format' || arg === '-f') {
      const value = rest[++i];
      const format = value === 'txt' ? 'text' : value === 'md' ? 'markdown' : value;
      if (format !== 'markdown' && format !== 'text') throw new Error('--format 必须是 markdown 或 text');
      args.format = format;
    } else if (arg === '--max-chars') {
      args.maxChars = Number(rest[++i]);
      if (!Number.isSafeInteger(args.maxChars) || args.maxChars <= 0) throw new Error('--max-chars 必须是正整数');
    } else if (arg === '--chunk-size' || arg === '-c') {
      args.chunkSize = Number(rest[++i]);
      if (!Number.isSafeInteger(args.chunkSize) || args.chunkSize <= 0) {
        throw new Error('--chunk-size 必须是正整数');
      }
    } else if (!arg.startsWith('-') && !args.inputFile) {
      args.inputFile = arg;
    }
  }
  return args;
}

function printUsage() {
  console.log(`
用法:
  bun extract.ts <输入文件> [选项]

选项:
  -o, --output <路径>       输出路径（默认: 同级目录下的 <文件名>.clean.md）
  -f, --format <md|txt>     输出格式，可选 markdown (默认) 或 text
  -c, --chunk-size <条数>   按目标消息数切片；Q/A 保持完整，实际条数可超出
      --max-chars <字符数>  切片正文字符预算（默认: 60000），超长单轮报错
  -h, --help                显示帮助说明

示例:
  # 一键提取脱水为纯净 Markdown 合集 (0 Token 消耗，纯本地秒出)
  bun extract.ts ./my_chat.jsonl

  # 导出为干净纯文本
  bun extract.ts ./my_chat.jsonl -f txt -o ./clean_novel.txt

  # 仅执行每卷 50 条消息的切片（供分析或二次处理）
  bun extract.ts ./my_chat.jsonl -c 50

  # 阅读版 Markdown 也可直接切片，保留完整问答
  bun extract.ts ./my_chat.clean.md -c 50
`);
}

// CLI 执行入口
if (import.meta.main) {
  const args = parseArgs(process.argv);
  if (args.help || !args.inputFile) {
    printUsage();
    process.exit(args.help ? 0 : 1);
  }

  const inputFullPath = path.resolve(process.cwd(), args.inputFile);
  if (!fs.existsSync(inputFullPath)) {
    console.error('❌ 错误: 找不到输入文件 "' + inputFullPath + '"');
    process.exit(1);
  }

  const fileStem = path.basename(inputFullPath).replace(/\.[^.]+$/, '');
  const outDir = path.dirname(inputFullPath);

  if (args.chunkSize) {
    // 切片模式
    const targetDir = path.join(outDir, fileStem);
    const cacheDir = args.outputFile ? path.resolve(process.cwd(), args.outputFile) : targetDir;
    console.log(`✂️  正在流式切片 (目标每卷 ${args.chunkSize} 条消息，完整问答可超出)...`);
    streamChunkFile(inputFullPath, args.chunkSize, cacheDir, { maxChars: args.maxChars }).then(({ chunkManifest, totalTurns }) => {
      console.log(`✨ 切片完成！总计 ${totalTurns} 条消息，切分为 ${chunkManifest.length} 卷。`);
      console.log('📁 切片保存目录: ' + cacheDir);
    }).catch(err => {
      console.error('❌ 切片失败: ' + err.message);
      process.exit(1);
    });
  } else {
    // 单文件脱水提取模式
    const ext = args.format === 'text' ? '.txt' : '.md';
    const resolvedOutput = args.outputFile ? path.resolve(process.cwd(), args.outputFile) : undefined;
    const isFileTarget = Boolean(resolvedOutput && /\.(md|txt)$/i.test(resolvedOutput) && (!fs.existsSync(resolvedOutput) || !fs.statSync(resolvedOutput).isDirectory()));
    const outputPath = resolvedOutput
      ? (isFileTarget ? resolvedOutput : path.join(resolvedOutput, `${fileStem}.clean${ext}`))
      : path.join(outDir, `${fileStem}.clean${ext}`);
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });

    console.log('🐳 正在流式脱水提取: ' + inputFullPath);
    console.log('📝 输出目标: ' + outputPath);

    const startTime = Date.now();
    streamExtractToFile(inputFullPath, outputPath, { format: args.format }).then(({ totalTurns, totalChars, speakers }) => {
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(2);
      console.log('\n🎉 提取脱水完成！(耗时 ' + elapsed + ' 秒)');
      console.log(`📊 有效消息数: ${totalTurns} 条`);
      console.log('🔤 纯正文总字数: ' + totalChars + ' 字');
      console.log('👥 参与登场角色: ' + (speakers.join('、') || '无'));
      console.log('📄 产出文件路径: ' + outputPath);
    }).catch(err => {
      console.error('❌ 提取失败: ' + err.message);
      process.exit(1);
    });
  }
}
