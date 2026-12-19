# ZCode 移植声明

`src/chat/subagents.ts` 和 `src/chat/agents/*.md` 曾部分移植自 ZCode（`apps/zcode-cli`）。核心运行时独立化（2026-11-30，M4）按独立规格重写了其中影响运行行为的部分，并删除了读取其他客户端配置目录的行为。本声明保留原始来源、许可与修改说明。

- 原项目：ZCode
- 版权：Copyright 2026 Z.AI Co., Ltd
- 许可：Apache License 2.0（http://www.apache.org/licenses/LICENSE-2.0）
- 原许可全文见 ZCode 仓库根目录的 `LICENSE`，原项目声明见其 `NOTICE.md`。

按 Apache-2.0 第 4 条，以下文件均为修改后的版本（Modified），不代表 ZCode 原作者的立场，也不由其提供担保。

## 移植并修改的内容

| 执衡文件 | ZCode 来源 | 修改 |
|---|---|---|
| `src/chat/agents/explore.md` | `packages/core/src/subagent/explore.ts`（`buildExploreAgentPrompt`）、`profile.ts`（Explore 描述） | 已按独立规格重写，现不含 ZCode 文本：只读边界、搜索方法、三档搜索广度、证据要求和报告格式均重新表述；工具名 read/grep/find/ls；报告首行改为 `RESULT:` |
| `src/chat/agents/general-purpose.md` | `packages/core/src/subagent/general-purpose.ts`、`profile.ts`（general-purpose 描述） | 已按独立规格重写，现不含 ZCode 文本：任务边界、归属规则、并发约束和报告格式均重新表述；报告首行改为 `RESULT:` |
| `src/chat/agents/verify.md` | 无直接来源，按 ZCode profile 格式新写 | 新增的独立验证代理，后改为英文并加 RESULT 行 |
| `src/chat/agents/plan.md`、`implement.md`、`review.md`、`test-writer.md`、`debug.md`、`docs.md` | 无 ZCode 来源，沿用 ZCode profile 格式 | 来源见 `src/chat/agents/NOTICE.md` |
| `src/chat/subagents.ts`：子代理公共说明 | `packages/core/src/subagent/system-prompt.ts`（`SUBAGENT_LAUNCHER_MESSAGES_NOTE`、`buildSubagentCommonNotes`） | 已按独立规格重写：启动约定（`LAUNCHER_NOTE`）与运行说明（`COMMON_NOTES`）改为英文要点，明确子代理看不到父会话、不能提问、不能自行提权；不再提及 `AGENTS.md` |
| `src/chat/subagents.ts`：Agent 工具描述 | `packages/core/src/tool/handlers/agent.ts`（`buildAgentProviderDescription`）、`listing.ts`（并发提示）、`profile.ts`（`formatAgentProfileForPrompt`） | 已按独立规格重写：说明子代理可见范围与宿主对报告的截断，并要求在 brief 中索取证据 |
| `src/chat/subagents.ts`：hand-back 格式 | `packages/core/src/tool/handlers/agent.ts`（`SUBAGENT_HANDBACK_FRAME`、`formatSubagentHandback`、`formatAgentUsage`、`formatAgentFailureForModel`、`SUBAGENT_PARTIAL_OUTPUT_NOTE`）；规则见 `docs/design/v2/tool/07-subagent.md` | 已按独立规格重写：改为 `[subagent-report]`/`[/subagent-report]` 包裹并缩进两格；完成与失败报告都由宿主限长，保留结果行与证据行；usage trailer 形式未变 |
| `src/chat/subagents.ts`：profile 加载 | `packages/shared/src/subagent-profile-parser.ts`、`packages/bootstrap/src/subagents.ts`、`profile.ts`（`normalizeAgentProfiles`） | 只保留内置、`<runtime>/chat/agents`、`<project>/.harness/agents` 三个目录；删除 `.claude/agents` 与 `.factory/droids` 读取及其字段映射；项目级 profile 不能覆盖同名内置或用户 profile，只能新增；目录与文件均拒绝链接和非常规类型 |
| `src/chat/subagents.ts`：子代理工具过滤 | `packages/core/src/subagent/tool-policy.ts`、`explore-tools.ts` | 改为固定白名单 read/grep/find/ls/edit/write/shell，子代理永远拿不到 Agent；删除 Droid 工具别名与类别映射 |

## 残留来源

- `SHARED_SUBAGENT_RULES` 是 pstack（Lauren Tan）建议的浓缩改写，来源见 `src/chat/agents/NOTICE.md`，与 ZCode 无关。
- `src/chat/subagents.ts` 的 frontmatter 解析、目录遍历、工具白名单和并发编排结构沿用了上述移植后的实现思路；M4 只改写提示文本、目录来源与读取方式，没有整文件重写。
- 保留 ZCode 文本的文件：无。`explore.md`、`general-purpose.md`、公共说明、Agent 工具描述、hand-back 框架与失败说明均已重写。
