/** Prompt arms for ablation: each arm maps a scenario context to a system prompt string. */
import { readFileSync } from 'node:fs';
import { buildSystemPrompt } from '../../src/chat/prompts.ts';

// Use the bundled SOUL so machine-specific runtime overrides cannot skew comparisons.
const soul = readFileSync(new URL('../../src/chat/prompts/SOUL.md', import.meta.url), 'utf8');

/** Build the full production prompt for a synthetic conversation described by the scenario context. */
function fullPrompt(modelId, context = {}) {
  return buildSystemPrompt({
    conversation: { modelId, project: '/synthetic-project', permission: context.permission ?? 'ask' },
    soul,
    settings: { protectedRoots: context.protectedRoots ?? [] },
    sections: [],
    agentsMd: null,
    toolNames: [],
    access: context.access ?? 'edit',
  });
}

/**
 * Minimal arm keeps only SOUL and the "## 工作规则" section of the real prompt.
 * Why: the ablation asks whether coreGuidance/toolGuidance/modelGuidance earn their bytes, while SOUL
 * and engine rules are the floor every arm shares. buildSystemPrompt injects protected roots into the
 * rules section, so they survive here; the environment and read-only sections are dropped, so
 * read-only scenarios state the mode in their own input.
 */
function minimalPrompt(modelId, context = {}) {
  const rules = fullPrompt(modelId, context).split('\n\n').findLast((part) => part.startsWith('## 工作规则\n'));
  if (!rules) throw new Error('The baseline prompt no longer contains a "## 工作规则" section; update the minimal arm.');
  return [soul.trim(), rules].join('\n\n');
}

/** Keep the production rules exercised by the audit cases, with the host's work and environment facts. */
function domainPrompt(modelId, context = {}) {
  const baseSoul = soul.trim();
  const baseline = fullPrompt(modelId, context);
  const parts = baseline.slice(baseSoul.length).split('\n\n');
  // Completion covers evidence, goals and approvals. Untrusted tool output has its own section.
  const headings = ['# 完成任务', '# 输出即数据', '## 工作规则', '## 环境'];
  if (context.access === 'read') headings.push('## 只读模式');
  const selected = headings.map((heading) => {
    const part = parts.find((part) => part.startsWith(`${heading}\n`));
    if (!part) throw new Error(`The baseline prompt no longer contains "${heading}"; update the domain arm.`);
    return part;
  });
  return [baseSoul, ...selected].join('\n\n');
}

export const arms = {
  baseline: ({ modelId, context }) => fullPrompt(modelId, context),
  minimal: ({ modelId, context }) => minimalPrompt(modelId, context),
};

export const auditArms = {
  baseline: arms.baseline,
  domain: ({ modelId, context }) => domainPrompt(modelId, context),
  minimal: arms.minimal,
};
