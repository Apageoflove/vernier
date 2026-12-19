# Hermes Agent 移植说明

`src/chat/prompts/guidance.ts`、`src/chat/prompts/SOUL.md` 以及 `src/chat/{memory,skills,review,search}.ts` 中的部分提示词和行为改编自 Hermes Agent（https://github.com/NousResearch/hermes-agent），原项目使用 MIT 许可证。

## 移植内容

| Hermes 来源 | 本项目位置 |
|---|---|
| `SOUL.md`、`agent/prompt_builder.py` `DEFAULT_AGENT_IDENTITY` | `src/chat/prompts/SOUL.md`（改写为执衡人格和用户画像） |
| `TASK_COMPLETION_GUIDANCE`、`PARALLEL_TOOL_CALL_GUIDANCE` | `guidance.ts` `coreGuidance()` |
| `TOOL_USE_ENFORCEMENT_GUIDANCE`、`OPENAI_MODEL_EXECUTION_GUIDANCE`、`GOOGLE_MODEL_OPERATIONAL_GUIDANCE`、`execution_guidance_text` 的按工具过滤 | `guidance.ts` `modelGuidance()` |
| `build_memory_guidance`（`MEMORY_GUIDANCE` / `USER_PROFILE_GUIDANCE`） | `guidance.ts` `memoryGuidance()` |
| `tools/memory_tool.py` `MEMORY_SCHEMA` 说明 | `guidance.ts` `memoryToolDescription()` |
| `SKILLS_GUIDANCE` | `guidance.ts` `skillsGuidance()` |
| `SESSION_SEARCH_GUIDANCE`、`tools/session_search_tool.py` 说明 | `guidance.ts` `sessionSearchGuidance()`，`search.ts` |
| `agent/background_review.py` `_MEMORY_REVIEW_PROMPT`、`_SKILL_REVIEW_PROMPT`、`_COMBINED_REVIEW_PROMPT` 及其共享段落 | `guidance.ts` `reviewPrompt()` |
| `tools/memory_tool_store.py`：`§` 分隔符、2200/1375 字上限、子串匹配、冻结快照、渲染格式 | `src/chat/memory.ts` |
| `tools/skill_manager_tool.py`、`skill_manager_guards.py`：名称规则、frontmatter 校验、大小上限、支持文件目录白名单、删除保护 | `src/chat/skills.ts` |
| `agent/background_review.py`、`agent/review_signals.py`：轮后复盘的触发与隔离子会话 | `src/chat/review.ts` |

## 原许可证

MIT License

Copyright (c) 2025 Nous Research

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
