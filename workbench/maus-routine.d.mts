/** Validated native role and routine values returned by the shared browser/server importer. */
export function mausRole(row: unknown): { id: string; name: string; soul: string };
export function mausRoutine(row: unknown, roleId: string): {
  id: string;
  botId: string;
  runOn: 'maus';
  target: 'bot';
  name: string;
  prompt: string;
  schedule: { type: 'once'; at: number } | { type: 'interval'; anchorAt: number; everyMinutes: number };
  durationMinutes: number;
  timeoutMinutes: number;
  overlap: 'skip' | 'queue';
};
