/** A6 characterization: locks current engine-retry recovery, fallback, wait, and resume-text behavior. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createRetry, resumeText } from '../../src/chat/engine-retry.ts';
import type { Live, Run } from '../../src/chat/engine.ts';
import type { Sink } from '../../src/chat/engine-stream.ts';
import type { ChatSettings, TurnBlock } from '../../src/chat/types.ts';
import type { ModelErrorKind } from '../../src/chat/errors.ts';

type Notice = Extract<TurnBlock, { kind: 'notice' }>;

/** Records every notice and tool bracket so ordering and text can be asserted. */
function fakeSink() {
  const blocks = new Map<string, TurnBlock>();
  const log: string[] = [];
  const sink: Sink = {
    get: (id) => blocks.get(id),
    ids: () => [...blocks.keys()],
    upsert: (block) => {
      blocks.set(block.id, block);
      if (block.kind === 'notice') log.push(`notice:${block.id}:${block.text}`);
    },
    delta: () => {},
    touch: () => {},
    toolStart: () => { log.push('toolStart'); },
    toolEnd: () => { log.push('toolEnd'); },
  };
  return { sink, log, blocks, notices: () => log.filter((line) => line.startsWith('notice:')) };
}

/**
 * A session whose `prompt` calls run a scripted step: it can set an error and stop reason,
 * abort the turn, or record what it was asked to do.
 */
function fakeRun(sink: Sink) {
  const controller = new AbortController();
  const prompts: string[] = [];
  const run = {
    controller,
    sink,
    errorMessage: null as string | null,
    lastStopReason: null as string | null,
  } as unknown as Run;
  return { run, controller, prompts };
}

function fakeLive(prompts: string[], modelId = 'model-main') {
  const session = {
    prompt: async (text: string) => { prompts.push(text); },
  };
  return { session, model: { id: modelId } } as unknown as Live;
}

const settings = (engine: Partial<ChatSettings['engine']>): (() => ChatSettings) =>
  () => ({ engine: { fallbackModelId: null, fallbackAfter: 2, ...engine } }) as unknown as ChatSettings;

const noFallback = async () => false;
test('adaptive requests stop at two retries and never retry an unsettled operation',async()=>{
  for(const allowed of [false,true]){
    const {sink}=fakeSink();const {run,prompts}=fakeRun(sink);
    run.routeBinding={} as NonNullable<Run['routeBinding']>;
    const live=fakeLive(prompts);
    live.session.prompt=async (s:string)=>{prompts.push(s);run.lastStopReason='error';run.errorMessage='429';};
    const retry=createRetry({settings:settings({}),retryBaseMs:1,retryMaxWaitMs:1000,
      recoveryAllowed:()=>allowed,switchToFallback:noFallback});
    await retry(run,live,'one');assert.equal(prompts.length,allowed?3:1);
  }
});

test('resumeText wraps the reason in the fixed system instruction', () => {
  assert.equal(
    resumeText('限流：429 too many requests'),
    '（系统：上一次在完成前中断了，原因：限流：429 too many requests。请根据上面的对话和工具结果，从中断处继续完成用户原来的要求，不要重复已经完成的步骤；如果其实已经完成，直接给出最终答复。）',
  );
  assert.match(resumeText('x'), /^（系统：上一次在完成前中断了，原因：x。/);
  assert.match(resumeText('x'), /如果其实已经完成，直接给出最终答复。）$/);
});

test('a successful prompt returns without any recovery step', async () => {
  const { sink } = fakeSink();
  const { run, prompts } = fakeRun(sink);
  const live = fakeLive(prompts);
  const retry = createRetry({ settings: settings({}), retryBaseMs: 1, retryMaxWaitMs: 10_000, switchToFallback: noFallback });
  await retry(run, live, 'user text');
  assert.deepEqual(prompts, ['user text']);
});

test('the first prompt is sent verbatim and without prompt-template expansion', async () => {
  const { sink } = fakeSink();
  const { run, prompts } = fakeRun(sink);
  const calls: unknown[] = [];
  const session = { prompt: async (text: string, options?: unknown) => { prompts.push(text); calls.push(options); } };
  const live = { session, model: { id: 'model-main' } } as unknown as Live;
  const retry = createRetry({ settings: settings({}), retryBaseMs: 1, retryMaxWaitMs: 10_000, switchToFallback: noFallback });
  await retry(run, live, 'hello');
  assert.deepEqual(calls, [{ expandPromptTemplates: false }]);
});

test('images are forwarded on the first prompt only', async () => {
  const { sink } = fakeSink();
  const { run, prompts } = fakeRun(sink);
  const calls: unknown[] = [];
  const session = { prompt: async (text: string, options?: unknown) => { prompts.push(text); calls.push(options); } };
  const live = { session, model: { id: 'model-main' } } as unknown as Live;
  const retry = createRetry({ settings: settings({}), retryBaseMs: 1, retryMaxWaitMs: 10_000, switchToFallback: noFallback });
  await retry(run, live, 'look', [{ data: 'x', mimeType: 'image/png' } as never]);
  assert.deepEqual(calls, [{ expandPromptTemplates: false, images: [{ data: 'x', mimeType: 'image/png' }] }]);
});

test('no recovery when the stop reason is not error', async () => {
  const { sink } = fakeSink();
  const { run, prompts } = fakeRun(sink);
  run.lastStopReason = 'end_turn';
  run.errorMessage = '429 rate limit';
  const retry = createRetry({ settings: settings({}), retryBaseMs: 1, retryMaxWaitMs: 10_000, switchToFallback: noFallback });
  await retry(run, fakeLive(prompts), 'user text');
  assert.deepEqual(prompts, ['user text']);
});

test('no recovery when there is no error message', async () => {
  const { sink } = fakeSink();
  const { run, prompts } = fakeRun(sink);
  run.lastStopReason = 'error';
  run.errorMessage = null;
  const retry = createRetry({ settings: settings({}), retryBaseMs: 1, retryMaxWaitMs: 10_000, switchToFallback: noFallback });
  await retry(run, fakeLive(prompts), 'user text');
  assert.deepEqual(prompts, ['user text']);
});

test('an already-aborted turn returns immediately without resuming', async () => {
  const { sink } = fakeSink();
  const { run, prompts, controller } = fakeRun(sink);
  controller.abort();
  run.lastStopReason = 'error';
  run.errorMessage = '429 rate limit';
  const retry = createRetry({ settings: settings({}), retryBaseMs: 1, retryMaxWaitMs: 10_000, switchToFallback: noFallback });
  await retry(run, fakeLive(prompts), 'user text');
  assert.deepEqual(prompts, ['user text']);
});

test('a non-waitable error returns without waiting or resuming', async () => {
  const { sink, log } = fakeSink();
  const { run, prompts } = fakeRun(sink);
  const live = fakeLive(prompts);
  const session = live.session as unknown as { prompt: (text: string) => Promise<void> };
  let first = true;
  session.prompt = async (text: string) => {
    prompts.push(text);
    if (first) { first = false; run.lastStopReason = 'error'; run.errorMessage = '401 unauthorized'; }
    else { run.lastStopReason = null; run.errorMessage = null; }
  };
  const retry = createRetry({ settings: settings({}), retryBaseMs: 1, retryMaxWaitMs: 10_000, switchToFallback: noFallback });
  await retry(run, live, 'user text');
  assert.deepEqual(prompts, ['user text']);
  assert.deepEqual(log, []);
});

test('a waitable rate limit waits, then resumes with the classified reason', async () => {
  const { sink, log } = fakeSink();
  const { run, prompts } = fakeRun(sink);
  const live = fakeLive(prompts);
  const session = live.session as unknown as { prompt: (text: string) => Promise<void> };
  let first = true;
  session.prompt = async (text: string) => {
    prompts.push(text);
    if (first) { first = false; run.lastStopReason = 'error'; run.errorMessage = '429 too many requests'; }
    else { run.lastStopReason = null; run.errorMessage = null; }
  };
  const retry = createRetry({ settings: settings({}), retryBaseMs: 1, retryMaxWaitMs: 10_000, switchToFallback: noFallback });
  await retry(run, live, 'user text');
  assert.equal(prompts.length, 2);
  assert.equal(prompts[0], 'user text');
  assert.match(prompts[1]!, /^（系统：上一次在完成前中断了，原因：限流：429 too many requests。/);
  // The wait is bracketed by tool markers so the idle watchdog pauses.
  assert.equal(log[0], 'toolStart');
  assert.equal(log[log.length - 1], 'toolEnd');
});

test('the resume prompt truncates the error message to 300 characters', async () => {
  const { sink } = fakeSink();
  const { run, prompts } = fakeRun(sink);
  const live = fakeLive(prompts);
  const session = live.session as unknown as { prompt: (text: string) => Promise<void> };
  const long = `429 rate limit ${'x'.repeat(400)}`;
  let first = true;
  session.prompt = async (text: string) => {
    prompts.push(text);
    if (first) { first = false; run.lastStopReason = 'error'; run.errorMessage = long; }
    else { run.lastStopReason = null; run.errorMessage = null; }
  };
  const retry = createRetry({ settings: settings({}), retryBaseMs: 1, retryMaxWaitMs: 10_000, switchToFallback: noFallback });
  await retry(run, live, 'user text');
  assert.equal(prompts[1], resumeText(`限流：${long.slice(0, 300)}`));
});

test('a retry-after hint decides the wait, and an over-budget wait gives up with a notice', async () => {
  const { sink, notices } = fakeSink();
  const { run, prompts } = fakeRun(sink);
  const live = fakeLive(prompts);
  const session = live.session as unknown as { prompt: (text: string) => Promise<void> };
  session.prompt = async (text: string) => {
    prompts.push(text);
    run.lastStopReason = 'error';
    run.errorMessage = '429 rate limit, retry-after: 30';
  };
  const retry = createRetry({ settings: settings({}), retryBaseMs: 1, retryMaxWaitMs: 1000, switchToFallback: noFallback });
  await retry(run, live, 'user text');
  assert.equal(prompts.length, 1);
  const giveUp = notices().find((line) => line.startsWith('notice:notice:wait:giveup:'));
  assert.ok(giveUp, 'expected a give-up notice');
  assert.match(giveUp!, /模型限流，已自动等待 0 秒仍未恢复，停止自动继续；可以稍后点“继续”。/);
});

test('the countdown notice names the attempt and the seconds left', async () => {
  const { sink, notices } = fakeSink();
  const { run, prompts } = fakeRun(sink);
  const live = fakeLive(prompts);
  const session = live.session as unknown as { prompt: (text: string) => Promise<void> };
  let first = true;
  session.prompt = async (text: string) => {
    prompts.push(text);
    if (first) { first = false; run.lastStopReason = 'error'; run.errorMessage = '429 too many requests'; }
    else { run.lastStopReason = null; run.errorMessage = null; }
  };
  const retry = createRetry({ settings: settings({}), retryBaseMs: 5, retryMaxWaitMs: 10_000, switchToFallback: noFallback });
  await retry(run, live, 'user text');
  const countdown = notices().filter((line) => line.startsWith('notice:notice:wait:1:'));
  assert.ok(countdown.length > 0, 'expected countdown notices');
  assert.match(countdown[0]!, /模型限流，\d+ 秒后自动继续（第 1 次）/);
});

test('an abort during the countdown stops the recovery and closes the tool bracket', async () => {
  const { sink, log } = fakeSink();
  const { run, prompts, controller } = fakeRun(sink);
  const live = fakeLive(prompts);
  const session = live.session as unknown as { prompt: (text: string) => Promise<void> };
  session.prompt = async (text: string) => {
    prompts.push(text);
    run.lastStopReason = 'error';
    run.errorMessage = '429 too many requests, retry-after: 5';
  };
  const retry = createRetry({ settings: settings({}), retryBaseMs: 1, retryMaxWaitMs: 60_000, switchToFallback: noFallback });
  const done = retry(run, live, 'user text');
  // Let the first countdown tick land, then abort.
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  await done;
  assert.equal(prompts.length, 1);
  assert.equal(log[0], 'toolStart');
  assert.equal(log[log.length - 1], 'toolEnd');
});

test('quota switches to the fallback model immediately, once', async () => {
  const { sink } = fakeSink();
  const { run, prompts } = fakeRun(sink);
  const live = fakeLive(prompts);
  const session = live.session as unknown as { prompt: (text: string) => Promise<void> };
  const switches: Array<{ id: string; kind: ModelErrorKind }> = [];
  let calls = 0;
  session.prompt = async (text: string) => {
    prompts.push(text);
    calls += 1;
    if (calls === 1) { run.lastStopReason = 'error'; run.errorMessage = 'insufficient_quota: out of budget'; }
    else { run.lastStopReason = null; run.errorMessage = null; }
  };
  const retry = createRetry({
    settings: settings({ fallbackModelId: 'model-backup', fallbackAfter: 5 }),
    retryBaseMs: 1, retryMaxWaitMs: 10_000,
    switchToFallback: async (_run, _live, id, kind) => { switches.push({ id, kind }); return true; },
  });
  await retry(run, live, 'user text');
  assert.deepEqual(switches, [{ id: 'model-backup', kind: 'quota' }]);
  // The turn resumed right after switching, without a wait.
  assert.equal(prompts.length, 2);
  assert.match(prompts[1]!, /原因：额度用尽：insufficient_quota/);
});

test('a waitable error switches to the fallback only after fallbackAfter failures', async () => {
  const { sink } = fakeSink();
  const { run, prompts } = fakeRun(sink);
  const live = fakeLive(prompts);
  const session = live.session as unknown as { prompt: (text: string) => Promise<void> };
  const switches: string[] = [];
  let calls = 0;
  session.prompt = async (text: string) => {
    prompts.push(text);
    calls += 1;
    if (calls <= 2) { run.lastStopReason = 'error'; run.errorMessage = '429 too many requests'; }
    else { run.lastStopReason = null; run.errorMessage = null; }
  };
  const retry = createRetry({
    settings: settings({ fallbackModelId: 'model-backup', fallbackAfter: 2 }),
    retryBaseMs: 1, retryMaxWaitMs: 10_000,
    switchToFallback: async (_run, _live, id) => { switches.push(id); return true; },
  });
  await retry(run, live, 'user text');
  assert.deepEqual(switches, ['model-backup']);
});

test('a network error triggers the fallback immediately, since network is not waitable', async () => {
  const { sink } = fakeSink();
  const { run, prompts } = fakeRun(sink);
  const live = fakeLive(prompts);
  const session = live.session as unknown as { prompt: (text: string) => Promise<void> };
  const kinds: ModelErrorKind[] = [];
  session.prompt = async (text: string) => {
    prompts.push(text);
    run.lastStopReason = 'error';
    run.errorMessage = 'ECONNRESET socket hang up';
  };
  const retry = createRetry({
    settings: settings({ fallbackModelId: 'model-backup', fallbackAfter: 1 }),
    retryBaseMs: 1, retryMaxWaitMs: 10_000,
    switchToFallback: async (_run, _live, _id, kind) => { kinds.push(kind); return true; },
  });
  await retry(run, live, 'user text');
  assert.deepEqual(kinds, ['network']);
  assert.match(prompts[1]!, /原因：网络错误：ECONNRESET socket hang up/);
});

test('a network error with a threshold above one stops before any fallback', async () => {
  const { sink } = fakeSink();
  const { run, prompts } = fakeRun(sink);
  const live = fakeLive(prompts);
  const session = live.session as unknown as { prompt: (text: string) => Promise<void> };
  const kinds: ModelErrorKind[] = [];
  session.prompt = async (text: string) => {
    prompts.push(text);
    run.lastStopReason = 'error';
    run.errorMessage = 'ECONNRESET socket hang up';
  };
  const retry = createRetry({
    settings: settings({ fallbackModelId: 'model-backup', fallbackAfter: 2 }),
    retryBaseMs: 1, retryMaxWaitMs: 10_000,
    switchToFallback: async (_run, _live, _id, kind) => { kinds.push(kind); return true; },
  });
  await retry(run, live, 'user text');
  assert.deepEqual(kinds, []);
  assert.equal(prompts.length, 1);
});

test('the fallback is never tried twice, even when it keeps failing', async () => {
  const { sink } = fakeSink();
  const { run, prompts } = fakeRun(sink);
  const live = fakeLive(prompts);
  const session = live.session as unknown as { prompt: (text: string) => Promise<void> };
  let switches = 0;
  session.prompt = async (text: string) => {
    prompts.push(text);
    run.lastStopReason = 'error';
    run.errorMessage = 'insufficient_quota';
  };
  const retry = createRetry({
    settings: settings({ fallbackModelId: 'model-backup', fallbackAfter: 1 }),
    retryBaseMs: 1, retryMaxWaitMs: 0,
    switchToFallback: async () => { switches += 1; return true; },
  });
  await retry(run, live, 'user text');
  assert.equal(switches, 1);
});

test('no fallback is attempted without a fallback model, or when it is already active', async () => {
  for (const fallbackModelId of [null, 'model-main']) {
    const { sink } = fakeSink();
    const { run, prompts } = fakeRun(sink);
    const live = fakeLive(prompts);
    const session = live.session as unknown as { prompt: (text: string) => Promise<void> };
    let switches = 0;
    session.prompt = async (text: string) => {
      prompts.push(text);
      run.lastStopReason = 'error';
      run.errorMessage = 'insufficient_quota';
    };
    const retry = createRetry({
      settings: settings({ fallbackModelId }),
      retryBaseMs: 1, retryMaxWaitMs: 0,
      switchToFallback: async () => { switches += 1; return true; },
    });
    await retry(run, live, 'user text');
    assert.equal(switches, 0, `fallbackModelId=${fallbackModelId}`);
  }
});

test('a declined fallback leaves the turn on the original model', async () => {
  const { sink } = fakeSink();
  const { run, prompts } = fakeRun(sink);
  const live = fakeLive(prompts);
  const session = live.session as unknown as { prompt: (text: string) => Promise<void> };
  let first = true;
  session.prompt = async (text: string) => {
    prompts.push(text);
    if (first) { first = false; run.lastStopReason = 'error'; run.errorMessage = 'insufficient_quota'; }
    else { run.lastStopReason = null; run.errorMessage = null; }
  };
  const retry = createRetry({
    settings: settings({ fallbackModelId: 'model-backup', fallbackAfter: 1 }),
    retryBaseMs: 1, retryMaxWaitMs: 10_000,
    switchToFallback: async () => false,
  });
  await retry(run, live, 'user text');
  // quota is not waitable, so the turn stops after the declined switch.
  assert.equal(prompts.length, 1);
});

test('a successful fallback switch resumes once, and a repeated error never switches again', async () => {
  const { sink, notices } = fakeSink();
  const { run, prompts } = fakeRun(sink);
  const live = fakeLive(prompts);
  const session = live.session as unknown as { prompt: (text: string) => Promise<void> };
  const switchCalls: number[] = [];
  let calls = 0;
  session.prompt = async (text: string) => {
    prompts.push(text);
    calls += 1;
    // Keep failing forever: the switch must happen only once, then the loop gives up on budget.
    run.lastStopReason = 'error';
    run.errorMessage = '429 too many requests';
  };
  const retry = createRetry({
    settings: settings({ fallbackModelId: 'model-backup', fallbackAfter: 2 }),
    retryBaseMs: 1, retryMaxWaitMs: 100,
    switchToFallback: async () => { switchCalls.push(calls); return true; },
  });
  await retry(run, live, 'user text');
  // The switch fires on the second failure and never again.
  assert.deepEqual(switchCalls, [2]);
  // The switch resumed the turn at least once, and the loop still ended on the give-up notice.
  assert.ok(prompts.length > 2);
  assert.ok(notices().some((line) => line.startsWith('notice:notice:wait:giveup:')));
});

test('the give-up notice reports the seconds already waited', async () => {
  const { sink, notices } = fakeSink();
  const { run, prompts } = fakeRun(sink);
  const live = fakeLive(prompts);
  const session = live.session as unknown as { prompt: (text: string) => Promise<void> };
  session.prompt = async (text: string) => {
    prompts.push(text);
    run.lastStopReason = 'error';
    run.errorMessage = '529 overloaded, retry-after: 2';
  };
  const retry = createRetry({ settings: settings({}), retryBaseMs: 1, retryMaxWaitMs: 1000, switchToFallback: noFallback });
  await retry(run, live, 'user text');
  const giveUp = notices().find((line) => line.startsWith('notice:notice:wait:giveup:'));
  assert.ok(giveUp);
  assert.match(giveUp!, /模型服务过载，已自动等待 0 秒仍未恢复/);
});

test('an unknown error is not waitable and never resumes', async () => {
  const { sink, log } = fakeSink();
  const { run, prompts } = fakeRun(sink);
  const live = fakeLive(prompts);
  const session = live.session as unknown as { prompt: (text: string) => Promise<void> };
  session.prompt = async (text: string) => {
    prompts.push(text);
    run.lastStopReason = 'error';
    run.errorMessage = 'something went sideways';
  };
  const retry = createRetry({ settings: settings({}), retryBaseMs: 1, retryMaxWaitMs: 10_000, switchToFallback: noFallback });
  await retry(run, live, 'user text');
  assert.equal(prompts.length, 1);
  assert.deepEqual(log, []);
});

test('the error state is cleared before resuming', async () => {
  const { sink } = fakeSink();
  const { run, prompts } = fakeRun(sink);
  const live = fakeLive(prompts);
  const session = live.session as unknown as { prompt: (text: string) => Promise<void> };
  const observed: Array<{ reason: string | null; message: string | null }> = [];
  let first = true;
  session.prompt = async (text: string) => {
    prompts.push(text);
    if (first) { first = false; run.lastStopReason = 'error'; run.errorMessage = '429 too many requests'; return; }
    observed.push({ reason: run.lastStopReason, message: run.errorMessage });
    run.lastStopReason = null;
    run.errorMessage = null;
  };
  const retry = createRetry({ settings: settings({}), retryBaseMs: 1, retryMaxWaitMs: 10_000, switchToFallback: noFallback });
  await retry(run, live, 'user text');
  assert.deepEqual(observed, [{ reason: null, message: null }]);
});

test('an overloaded error is waitable and uses its own label', async () => {
  const { sink } = fakeSink();
  const { run, prompts } = fakeRun(sink);
  const live = fakeLive(prompts);
  const session = live.session as unknown as { prompt: (text: string) => Promise<void> };
  let first = true;
  session.prompt = async (text: string) => {
    prompts.push(text);
    if (first) { first = false; run.lastStopReason = 'error'; run.errorMessage = '529 overloaded'; }
    else { run.lastStopReason = null; run.errorMessage = null; }
  };
  const retry = createRetry({ settings: settings({}), retryBaseMs: 1, retryMaxWaitMs: 10_000, switchToFallback: noFallback });
  await retry(run, live, 'user text');
  assert.match(prompts[1]!, /原因：服务过载：529 overloaded/);
});
