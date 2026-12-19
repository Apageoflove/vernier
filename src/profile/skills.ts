// Fixed local workflow guidance and a bounded skill selector without runtime skill discovery.

export type TaskIntentKind = 'read' | 'small' | 'large';
export type SkillName =
  | 'brainstorming'
  | 'writing-plans'
  | 'test-driven-development'
  | 'systematic-debugging'
  | 'verification-before-completion'
  | 'coding-quality-gates'
  | 'frontend-design'
  | 'feature-pipeline'
  | 'personal-context';

export interface SkillIntent {
  kind: TaskIntentKind;
  design?: boolean;
  behavior?: boolean;
  failed?: boolean;
  engineering?: boolean;
  visual?: boolean;
  personal?: boolean;
  deliverable?: boolean;
}

export interface SkillGuidance {
  core: string[];
  skills: Partial<Record<SkillName, string>>;
}

export interface SelectedSkills {
  skills: SkillName[];
  guidance: SkillGuidance;
  mode: 'advisory' | 'required';
}

const skillGuidance: Record<SkillName, string> = {
  brainstorming: '先澄清需求与边界，再动手实现。',
  'writing-plans': '大任务先写分阶段计划，并按可验收单元推进。',
  'test-driven-development': '改变行为时先写失败测试，再实现到通过。',
  'systematic-debugging': '故障或回归失败时先定位根因，再做修复。',
  'coding-quality-gates': '工程任务执行对应语言的质量检查，并保留证据。',
  'verification-before-completion': '交付前逐项核对原始需求和实际产物。',
  'frontend-design': '涉及视觉时按设计意图检查界面层级与可读性。',
  'feature-pipeline': '复杂工程按分阶段流水线编排，只加载必要内容。',
  'personal-context': '个人学习或职业语境下只取最小必要侧写。',
};
const allowedFlags = new Set(['design', 'behavior', 'failed', 'engineering', 'visual', 'personal', 'deliverable']);

/** Select only the skills whose explicit triggers are present in the intent. */
export function selectSkills(intent: SkillIntent): SelectedSkills {
  assertIntent(intent);
  const skills: SkillName[] = [];
  if (intent.design) skills.push('brainstorming');
  if (intent.kind === 'large') skills.push('writing-plans');
  if (intent.behavior && intent.kind !== 'read') skills.push('test-driven-development');
  if (intent.failed) skills.push('systematic-debugging');
  if (intent.engineering) skills.push('coding-quality-gates');
  if (intent.deliverable) skills.push('verification-before-completion');
  if (intent.visual) skills.push('frontend-design');
  if (intent.kind === 'large' && intent.engineering) skills.push('feature-pipeline');
  if (intent.personal) skills.push('personal-context');

  return {
    skills,
    guidance: guidanceFor(skills),
    mode: intent.kind === 'read' ? 'advisory' : 'required',
  };
}

/** Return the five fixed default workflow lines shared by every task. */
export function hostGuidance(): string[] {
  return [
    '默认使用中文，先给结论，再给核对所需细节。',
    '每个模块完成后立即运行最小相关测试，通过再继续；多轮迭代用最新版本重跑累计回归清单。',
    '主控必须亲自重读实际改动并独立重跑最小相关测试；执行方自报结果只能作为待核验证据。',
    '工作产物、缓存、临时文件和报告只写入用户为当前任务指定的目录。',
    '保留历史回归问题，失败先修复，再用最新版本完整重跑。',
  ];
}

/** Build the host prompt bundle from the fixed core and the selected skill explanations. */
function guidanceFor(skills: SkillName[]): SkillGuidance {
  return {
    core: hostGuidance(),
    skills: Object.fromEntries(skills.map((skill) => [skill, skillGuidance[skill]])) as Partial<Record<SkillName, string>>,
  };
}

/** Reject malformed objects and unknown flags so callers cannot silently broaden the profile. */
function assertIntent(intent: SkillIntent): void {
  if (intent === null || typeof intent !== 'object' || Array.isArray(intent)) {
    throw new Error('intent must be an object');
  }
  if (!['read', 'small', 'large'].includes((intent as SkillIntent).kind)) {
    throw new Error('intent.kind must be read, small, or large');
  }
  for (const flag of Object.keys(intent)) {
    if (flag !== 'kind' && (!allowedFlags.has(flag) || typeof intent[flag as keyof SkillIntent] !== 'boolean')) {
      throw new Error(`unknown or invalid intent flag: ${flag}`);
    }
  }
}
