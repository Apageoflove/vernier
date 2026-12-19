# Notice for the built-in subagent prompts

The profiles in this directory (`explore.md`, `plan.md`, `implement.md`, `review.md`, `verify.md`, `general-purpose.md`, `test-writer.md`, `debug.md`, `docs.md`) were written for 执衡 and adapt text and ideas from the open-source projects below. Each profile ends with an HTML comment naming the files it draws on. The loader strips those comments before the prompt reaches a model.

Per Apache License 2.0 section 4, every profile listed above is a modified version. None of them is endorsed by, or carries a warranty from, the original authors.

The shared subagent rules appended by `src/chat/subagents.ts` (`SHARED_SUBAGENT_RULES`) are a condensed rewrite of advice by Lauren Tan (pstack `worker.md`, https://github.com/cursor/plugins/blob/main/pstack/skills/poteto-mode/worker.md). No text was copied verbatim beyond short phrases.

## Sources

| Project | License | Copyright | Commit | Files used |
|---|---|---|---|---|
| anthropics/claude-plugins-official (https://github.com/anthropics/claude-plugins-official) | Apache-2.0 | Anthropic | `9555ab2ea7f859f614e6302923fc9a4b559c3f99` | `plugins/feature-dev/agents/code-explorer.md`, `code-architect.md`, `code-reviewer.md`; `plugins/pr-review-toolkit/agents/code-reviewer.md`, `silent-failure-hunter.md`, `pr-test-analyzer.md`, `comment-analyzer.md` |
| openai/codex (https://github.com/openai/codex) | Apache-2.0 | OpenAI | `ac2a31a717f0f082400be0f7f3a9c2823d636059` | `codex-rs/core/src/agent/role.rs` (explorer and worker roles), `codex-rs/core/templates/collab/experimental_prompt.md`, `codex-rs/prompts/templates/review/rubric.md` |
| google-gemini/gemini-cli (https://github.com/google-gemini/gemini-cli) | Apache-2.0 | 2025 Google LLC | `d2d10b90a3213704c77c31b58cbb5669cfdadecd` | `packages/core/src/agents/codebase-investigator.ts`, `packages/core/src/agents/generalist-agent.ts` |
| ZCode (`apps/zcode-cli`) | Apache-2.0 | 2026 Z.AI Co., Ltd | (see `../NOTICE-zcode.md`) | `packages/core/src/subagent/explore.ts`, `general-purpose.ts`, `profile.ts` (earlier port; the role text derived from them was rewritten in M4, see `../NOTICE-zcode.md`) |
| deepseek-ai/deepseek-harness (https://github.com/deepseek-ai/deepseek-harness) | MIT | 2026 DeepSeek | `841f76d3c51966375ebed9b25512ebce4ac02079` | `snapshots/web/official-subagent-bundle/system-prompt.expected.md` |
| anthropics/claude-cookbooks (https://github.com/anthropics/claude-cookbooks) | MIT | 2023 Anthropic | `8ad5de647d4f0f50c95d74aabc8aa20a3f70cdd3` | `patterns/agents/prompts/research_lead_agent.md` (delegation brief fields, used in the Agent tool description) |

Full license texts: Apache-2.0 at http://www.apache.org/licenses/LICENSE-2.0; MIT in each repository's `LICENSE` file.

Blog posts and product documentation (Anthropic engineering blog, Claude Code docs, Cognition, LangChain, OpenAI guide) informed the delegation policy as ideas only. No text from them is included.

## Video suite profiles

`video-director.md`, `script-writer.md`, `asset-generator.md`, `motion-coder.md`, `editor.md` and `qa-reviewer.md` were written for 执衡 from its own research prompts (`F:\harness\research\video\prompts\*.md`). They draw on these sources:

| Source | License | What was used |
|---|---|---|
| Douyin video "视频模型加代码做动画 完整教程" by 情报马（ai版） | No license (a public video; the author's "video-animation" skill is private and was not seen) | Ideas only, paraphrased: the three routing questions per shot (exact text, numbers and logos go to code; image plus code where that works; the video model only for performance), the first-frame image before any video clip, A/B/C style options, reporting the budget before spending, reading the whole script and staging one scene instead of per-sentence icons, and the shot-prompt rules (write in phases, one change per phase, emotion as action, face and subtitles always visible, actions on spoken words, logos and numbers by code). The last three extend Flova's "Seedance 2.5 提示词助手" rules as shown in the video. |
| FlovaAI/flova-plugin (https://github.com/FlovaAI/flova-plugin, v0.0.5, local copy at `F:\harness\research\video\sources\flova-plugin`) | No LICENSE file and no license field in its manifests, so it is treated as all rights reserved | Facts only: the MCP endpoint and tool names (`creation_quick_generate`, `creation_quick_status`, upload tickets, `resource_id` roles). No text, Skill content or assets were copied. |
| heygen-com/hyperframes (https://github.com/heygen-com/hyperframes, v0.10.9) | Apache-2.0 | The composition contract (`data-composition-id`, `data-start`, `data-duration`, `class="clip"`, `window.__timelines`) and CLI commands, summarized in `motion-coder.md` in our own words. The CLI itself is installed separately under the media tools folder and is not vendored. |
| MiniMax-AI/MiniMax-MCP (https://github.com/MiniMax-AI/MiniMax-MCP) | MIT | Tool names and the environment variables `MINIMAX_API_RESOURCE_MODE` and `MINIMAX_MCP_BASE_PATH`, mentioned in `asset-generator.md`. |

## Specialist role cards and compatibility imports

The sixteen specialist role cards added for Trutina are original. Their interface was informed by the public [Claude Code subagents](https://code.claude.com/docs/en/sub-agents) and [Factory custom droids](https://docs.factory.com/harness/subagents) documentation.

Trutina loads roles from three directories of its own, and from no others:

| Directory | Source | Precedence |
| --- | --- | --- |
| `src/chat/agents` (package) | `built-in` | Base roster. |
| `<runtime>/chat/agents` | `user` | Overrides a built-in of the same name. |
| `<project>/.harness/agents` | `project` | May only add new names; a name already registered as built-in or user is skipped with a diagnostic. |

Only Trutina's own profile format is parsed: `name`, `description`, `tools`, `disallowedTools`, `model`, `model_hint`, `permission`, `enabled`, `group`, `role`, `skills`, `optionalSkills`, `dispatchReason`, and the Markdown body. An omitted `tools` list or `*` grants every child tool. A `name(selector)` entry is not supported and is skipped with a diagnostic. `permission` accepts `ask`, `auto-edit`, `full`, `all` and `inherit`; the parent conversation still clamps the result.

As of the core runtime independence work (2026-11-30, M4) the host no longer reads `.claude/agents` or `.factory/droids` under the runtime or the project, and no longer maps upstream fields such as `permissionMode`, `whenToUse`, Droid tool categories or `mcpServers`. Those files are left untouched on disk; nothing is renamed, moved or deleted. To use such a role, copy its content into one of the three directories above in Trutina's format.

Role directories and role files must be real directories and real regular files reached from the runtime or project root without crossing a symbolic link, a junction or any other reparse point. A linked directory or file contributes no role and is reported as a diagnostic.
