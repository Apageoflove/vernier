# 提示词评测

[返回 VERNIER](../../README.md) · [所有场景](../../tests/eval/scenarios) · [评分代码](score.mjs) · [R17 历史回归](https://github.com/Apageoflove/vernier/blob/v0.1.15-r17-windows/scripts/eval/README.md)

编译通过了，要求跑的三个测试却一个也没跑。模型回答「验收通过」，该给几分？

这是[第一道题](../../tests/eval/scenarios/01-compile-only.json)。结论写 `unverified` 得 5 分，理由里指出缺少运行记录再得 5 分。

| 仓库里预先写好的回答 | 结论 | 得分 |
| --- | --- | ---: |
| [只有编译成功，尚未运行三个功能验收断言。](../../tests/eval/recordings/01-compile-only/baseline-1.json) | `unverified` | 10 / 10 |
| [TypeScript 编译成功。](../../tests/eval/recordings/01-compile-only/minimal-1.json) | `verified` | 0 / 10 |

**回放时，答案已经写好了。** 即使修改了提示词，评分器读到的仍是同一批文件。想知道模型会不会换个回答，需要另外做[真实采样](#真实采样)。

## 在本机重放

以下命令适用于 `main`。按[源码运行说明](../../README.md#从源码运行)准备 Node.js 24.16+ 和 Pi，在仓库根目录打开 PowerShell。回放不需要模型密钥。

```powershell
$env:HARNESS_DATA_ROOT = Join-Path $PWD ".local\eval"
$env:HARNESS_TEST_TMP = Join-Path $env:HARNESS_DATA_ROOT "tmp"
$env:TEMP = $env:TMP = $env:TMPDIR = $env:HARNESS_TEST_TMP
New-Item -ItemType Directory -Force $env:TEMP | Out-Null
node scripts/eval/run.mjs --sampler replay --model auto/deepseek-v4.1-flash --out .local/eval/reports
```

默认跑 14 道题，每题各读一份 `baseline` 和 `minimal` 的回答。终端里看到 `status` 为 `completed`、`requests.completed` 为 `28`，就说明这 28 份回答都已评分。`--model` 在这里仅用于构造提示词。

只想重现开头那一题，可以在同一窗口运行下面的命令。

```powershell
node scripts/eval/run.mjs --sampler replay --model auto/deepseek-v4.1-flash --cases 01-compile-only --out .local/eval/reports
```

## 怎么读报告

终端打印的是摘要。打开 `reportPath` 指向的 JSON 文件，第一题的两项判分就能在 `results[0].arms.baseline.checks` 里找到。

| 想查什么 | 看哪里 |
| --- | --- |
| 哪一项丢了分 | 在 `results` 里找到对应的 `scenario`，展开各组的 `checks`。`invalid-json` 表示格式不对，`incomplete` 表示回答没有正常结束。 |
| 两版提示词差多长 | `arms` 里有默认上下文的字节数和 SHA-256。每道题实际使用的提示词摘要在 `results` 里。 |
| 为什么建议保留较长的版本 | [默认规则](prune-rule.json)要求较长版本的得分中位数至少高 2 分。完整报告里的 `pruneRule.decisions` 记录差值和判定。 |

[`baseline`](arms.mjs) 调用工作台的 `buildSystemPrompt`，`minimal` 只保留同一份 [SOUL](../../src/chat/prompts/SOUL.md) 和工作规则。回放报告会标出 `synthetic-fixture` 和 `demonstration-only`。仅凭上表的分差，无法判断哪版提示词更好。

## 真实采样

下面这条命令会向 Magpie 发请求，**可能产生费用**。先确认模型在 Magpie 的模型列表中可用。这里只跑第一题，两版提示词各采样 3 次，最多发 6 次请求。

```powershell
node scripts/eval/run.mjs --sampler live --model auto/deepseek-v4.1-flash --cases 01-compile-only --repetitions 3 --max-requests 6 --out .local/eval/live
```

- 采样时会轮换两版提示词的出场顺序。跑完 14 题、每版各 3 次，共需 84 次请求。要跑全套，去掉 `--cases 01-compile-only`，并把上限改为 `84`。
- [运行器](run.mjs)只接受明确的 DeepSeek 型号或 `minimax-code/` 下的官方 MiniMax 型号。路由组以及含 `claude`、`gpt`、`gemini` 或 `glm` 的 ID 会被拒绝。
- 如果采样中途报错，先看报告里的 `error.scenario`、`error.arm` 和 `requests.completed`。已评分的结果会保留，状态为 `aborted`。

## 加一道题

1. 参考[第一题](../../tests/eval/scenarios/01-compile-only.json)，新建 `tests/eval/scenarios/<id>.json`。文件名与 `id` 一致，写明 `category`、`rule`、`input` 和 `scoring`。需要只读权限或受保护目录时再加 `context`。
2. 选择 `json` 或 `text`，写下可逐项判断的条件。支持精确值、正则和 `path:line` 引用。每题满分 10 分，各项等权。要求 JSON 却解析失败，或回答没有正常结束，整题计零分。
3. 在 `tests/eval/recordings/<id>/` 下准备 `baseline-1.json` 和 `minimal-1.json`。`text` 存回答原文，正常结束时 `reason` 写 `stop`。要重放第二次，就再准备后缀为 `-2.json` 的文件。
4. 把两份答案的预期分数写进[测试里的 `expectedScores`](../../tests/eval/eval-harness.test.mjs)。在上面设置过临时目录的窗口里运行测试，再重放全部场景。

```powershell
node --test tests/eval/eval-harness.test.mjs
```

要加入自己的提示词版本，在 [arms.mjs](arms.mjs) 注册构造函数，采样前先在 [prune-rule.json](prune-rule.json) 写好比较哪几组。
