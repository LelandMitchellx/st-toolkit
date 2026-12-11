---
name: st-summarize
description: 使用 st_chat 对 SillyTavern 聊天文件执行一键快捷总结。收到 /skill:st-summarize <会话路径> 或要求用 st 总结时，先输出本次明确的默认参数值，然后直接调用 st_chat 完成总结并同目录仅保留核心 md（零缓存残留）。
---

# 酒馆聊天快捷总结（st-summarize）

收到 `/skill:st-summarize <会话路径>`（或自然语言点名使用 `st-summarize` / `st` 总结某会话文件）时，按以下步骤立即执行，**不要额外弹出确认弹窗打断用户**。

## 1. 解析输入与可选覆盖参数

- 从参数中提取目标**会话路径**（支持带或不带引号的相对/绝对路径，支持 `.jsonl`、`.json`、`.txt`、`.clean.md` 或 `manifest.json`）。
- 若用户未提供任何路径，向用户询问目标会话文件路径后停止，不猜测路径。
- 检查是否附带覆盖意图或参数（未提及则使用下表默认精确值）：
  - 清洗模式（`extract` / 清洗 / 导出阅读稿）→ `action: "extract"`（`format` 默认 `"markdown"`；`--format txt` 时 `"text"`）
  - 详细模式（`--detail` / 详细版 / 编年史）→ `detail: true`
  - 自定义输出（`--output` / `-o`）→ `output`
  - 分卷条数 / 预算（`--chunk-size` / `--max-input-chars`）→ `chunkSize` / `maxInputChars`
  - 指定模型（`--model`）→ `model`
  - 思考强度（`--thinking`）→ `thinking`
  - 预设或额外提示词（`--preset` / `--preset-order` / `--preset-prompt` / `--prompt`）→ 对应参数
  - 试运行（`--dry-run` / 预览）→ `dryRun: true`

## 2. 先输出本次默认参数清单（明确值）

在调用工具前（或同一轮开头），用紧凑表格把本次实际采用的**明确参数值**输出给用户（若有覆盖参数，替换对应行）：

| 参数 | 本次默认值 / 生效值 |
| --- | --- |
| `action` | `summarize`（`extract` 默认 `format: "markdown"`） |
| `input` | `<解析后的会话路径>` |
| `detail` | `false`（标准精简梗概 `prompts/brief-summary.md`；`--detail` 时为 `true` 五章编年史） |
| `model` | 当前 Pi 会话激活模型（可直报当前会话模型 ID，不切换主会话） |
| `thinking` | `low`（若 Pi 当前思考等级为 `off` 则保持 `off`） |
| `chunkSize` | 上下文 `<= 100K` 或未知时 `100` 条/卷；`> 100K` 时按 `round(maxInputChars / 600)` 自动适配（`100~500` 条/卷） |
| `maxInputChars` | 上下文 `<= 100K` 或未知时 `60000` 字符；`> 100K` 时按 `floor(contextWindow * 0.6)` 自动适配（`60000~300000` 字符） |
| `output` | 同级目录单份 `<原文件名>.summary.md`（临时分卷存系统 `tmpdir/st-toolkit-cache`，完成后自动删除） |
| `dryRun` | `false` |

> 若能明确读出当前 Pi 会话模型的 `contextWindow`，直接一并换算出本次实际使用的 `chunkSize` 与 `maxInputChars` 数值展示给用户！

## 3. 直接调用 `st_chat` 执行

直接调用 `st_chat`（在 `fabric_exec` 中调用 `extensions.st_chat(...)`），**不要预先调用 `dryRun`，也不要等待二次确认**：

```ts
await extensions.st_chat({
  action: 'summarize',
  input: '<会话路径>',
  // 仅在用户显式指定时传入覆盖参数：detail / output / model / thinking / chunkSize / maxInputChars / preset / prompt / dryRun
});
```

## 4. 汇报结果

执行完成后，清晰反馈：
- 生成的核心文件路径（`reportPath`）
- 有效消息数（`totalMessages`）与分卷数（`totalChunks`）
- 实际使用模型（`model`）
- 如需五章详细编年史，可提示用户下次追加 `--detail`。
