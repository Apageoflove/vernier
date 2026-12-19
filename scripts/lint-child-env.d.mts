/** Types for the child-environment lint, so the guard test type-checks without importing JavaScript as `any`. */

export type LintProblem = {
  file: string;
  line: number;
  rule: string;
  message: string;
};

export const EXEMPTIONS: Map<string, string>;

export function scanSource(text: string, file: string): LintProblem[];

export function scanTree(directory: string): LintProblem[];
