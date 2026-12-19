import type { Model, Api, ThinkingLevel } from '../../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/index.js';
import type { ToolDescriptor, ToolRequest } from '../writer-tools.ts';

export type WriterOperation = {
  requestId: string;
  runId: string;
  sessionId: string;
  deadline: number;
  signal: AbortSignal;
  emit(value: unknown): Promise<void>;
};
export type WriterSettlement = { status: 'completed' | 'aborted' | 'timed_out' | 'failed'; error?: string };
export function startWriter(options: {
  sdk: string;
  adapter: string;
  sessionDir: string;
  startupMs?: number;
  signal?: AbortSignal;
  supportReadPaths?: string[];
  model: Model<Api>;
  tools: ToolDescriptor[];
  systemPrompt: string;
  thinkingLevel?: ThinkingLevel | 'off';
  handlers: {
    model(payload: unknown, operation: WriterOperation): Promise<unknown>;
    tool(payload: ToolRequest, operation: WriterOperation): Promise<unknown>;
    hook?(payload: unknown, operation: WriterOperation): Promise<unknown>;
  };
  onEvent(event: unknown): void;
}): Promise<{
  ready: { pid: number; sessionId: string };
  prompt(text: string, options: { deadline: number }): Promise<{ runId: string; sessionId: string }>;
  steer(runId: string, text: string): Promise<unknown>;
  abort(runId: string): Promise<WriterSettlement>;
  settle(runId: string): Promise<WriterSettlement>;
  close(): Promise<unknown>;
}>;
