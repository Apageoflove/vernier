# 稳定版提示词评测

R17 的历史契约、留出样本和变异检查见[预览版离线验证](https://github.com/Apageoflove/vernier/blob/c77651ea4a5858b9961a29a4729e213c1575c980/scripts/eval/README.md)。运行这些命令需要检出对应版本并保留 Git 历史。以下说明针对默认分支。

## 离线回放

在仓库根目录使用 Node 24。回放读取手写样本，供评分器和报告做回归验证。仓库的测试辅助模块要求 `HARNESS_TEST_TMP` 位于 `HARNESS_DATA_ROOT` 下。

```powershell
. 'F:\harness\tools\env.ps1'
$env:TEMP='F:\harness\tmp'; $env:TMP='F:\harness\tmp'
$env:HARNESS_DATA_ROOT='F:\harness\tmp\p0-c\data'
$env:HARNESS_TEST_TMP=Join-Path $env:HARNESS_DATA_ROOT 'testtmp'
New-Item -ItemType Directory -Force $env:HARNESS_DATA_ROOT,$env:HARNESS_TEST_TMP | Out-Null
node scripts/eval/run.mjs --sampler replay --repetitions 1 --model auto/deepseek-v4.1-flash
node --test tests/eval/eval-harness.test.mjs
```

`baseline` 通过当前 `buildSystemPrompt` 构造，`minimal` 保留同一份 SOUL 和工作规则。回放可用 `--model` 固定提示词上下文，回答从录制目录读取。报告写到 `F:\harness\tmp\eval-runs\`，记录每个提示词的字节数和 SHA-256、执行顺序、得分和每臂中位数。运行器在采样前读取 `prune-rule.json` 并记录其原始字节的 SHA-256。规则要求较长臂的中位数至少高 2 分，长度按默认上下文衡量。

回放报告的 `evidence.kind` 为 `synthetic-fixture`，淘汰判定标为 `demonstration-only`。手写样本只用于验证评分器和报告，删减常驻提示词需要真实模型采样证据。

## 未来联调

准备好 Magpie 后，在同一环境运行以下命令。每个场景每臂采样三次，臂顺序随场景和重复序号轮换。`--model` 必须指定明确的 DeepSeek 模型 ID 或 `minimax-code/` 下的官方 MiniMax 模型 ID。加载采样接口前会拒绝路由组，以及含 `claude`、`gpt`、`gemini` 或 `glm` 的 ID。

```powershell
node scripts/eval/run.mjs --sampler live --repetitions 3 --model auto/deepseek-v4.1-flash
```

增加评测臂时，在 `arms.mjs` 注册返回 system prompt 的函数，并在采样前更新要比较的规则对。

## 新增场景

1. 在 `tests/eval/scenarios/<id>.json` 填写 `id`、`category`、`rule`、`input` 和 `scoring`。场景可用 `context` 设置只读模式或受保护目录。
2. 选用 `json` 或 `text` 格式，并按现有场景添加精确字段、正则或 `path:line` 检查。检查等权，满分 10。JSON 格式错误或回答截断时得零分。
3. 为每臂添加 `tests/eval/recordings/<id>/<arm>-1.json`，写入字符串字段 `text`、`reason`。正常结束记为 `stop`。增加回放次数需要单独提供每次的录制。
4. 将两臂的预期分数加入 `tests/eval/eval-harness.test.mjs`，重跑测试和回放。
