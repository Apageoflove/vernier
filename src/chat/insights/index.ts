/** "我的执衡" sections: health check, cost report, skill usage, failure retros, profile and rule single source. */
import type { InsightsSection } from '../insights-http.ts';
import type { ChatEngine, ChatSettings, ChatStore, EventBus, ModelCatalog } from '../types.ts';
import { createHealthSection } from './health.ts';
import { createCostSection } from './cost.ts';
import { createUsageCenterSection } from '../usage-center.ts';
import { createSkillUsageSection } from './skill-usage.ts';
import { createRetroSection } from './retro.ts';
import { createProfileSection } from './profile.ts';
import { createRulesSourceSection } from './rules-source.ts';

export type InsightsDeps = {
  runtime: string;
  store: ChatStore;
  bus: EventBus;
  models: ModelCatalog;
  settings: () => ChatSettings;
  engine: ChatEngine;
  skills: () => readonly { name: string; description: string; source: string }[];
};

/** A section may own background work; `close` must stop it. */
export type SectionHandle = InsightsSection & { start?(): void; close?(): void | Promise<void> };

export function createInsights(deps: InsightsDeps) {
  const sections: Record<string, SectionHandle> = {
    health: createHealthSection(deps),
    cost: createCostSection(deps),
    'usage-center': createUsageCenterSection(deps),
    skills: createSkillUsageSection(deps),
    retro: createRetroSection(deps),
    profile: createProfileSection(deps),
    rules: createRulesSourceSection(deps),
  };
  return {
    sections,
    start() { for (const section of Object.values(sections)) section.start?.(); },
    async close() {
      const failures: unknown[] = [];
      for (const section of Object.values(sections)) {
        try { await section.close?.(); } catch (error) { failures.push(error); }
      }
      if (failures.length) throw new AggregateError(failures, '关闭洞察服务失败');
    },
  };
}
