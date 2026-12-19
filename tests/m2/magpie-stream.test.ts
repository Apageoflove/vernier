import assert from "node:assert/strict";
import { test } from "node:test";

import {
  MagpieStreamError,
  openStream,
  type MagpieStreamMessage,
} from "../../src/provider/magpie.ts";

type MagpieStreamRequest = Parameters<typeof openStream>[0];

type FetchCall = { input: Parameters<typeof fetch>[0]; init?: Parameters<typeof fetch>[1] };
type StreamChunk = string | Uint8Array;

type StreamResponseOptions = {
  status?: number;
  chunks?: readonly StreamChunk[];
  contentType?: string;
  close?: boolean;
  onCancel?: () => void;
};

function streamBody(chunks: readonly StreamChunk[], close: boolean, onCancel?: () => void): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk);
      }
      if (close) controller.close();
    },
    cancel() {
      onCancel?.();
    },
  });
}

function sseResponse({
  status = 200,
  chunks = [],
  contentType = "text/event-stream",
  close = true,
  onCancel,
}: StreamResponseOptions = {}): Response {
  return new Response(streamBody(chunks, close, onCancel), {
    status,
    headers: { "content-type": contentType },
  });
}

function hangingResponse(...chunks: readonly StreamChunk[]): Response {
  return sseResponse({ chunks, close: false });
}

function sse(...events: unknown[]): readonly string[] {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`);
}

function splitUtf8(text: string): readonly Uint8Array[] {
  const bytes = new TextEncoder().encode(text);
  const splitAt = Math.ceil(bytes.length / 2);
  return [bytes.subarray(0, splitAt), bytes.subarray(splitAt)];
}

async function collect(messages: AsyncIterable<MagpieStreamMessage>): Promise<MagpieStreamMessage[]> {
  const result: MagpieStreamMessage[] = [];
  for await (const message of messages) result.push(message);
  return result;
}

function request(overrides: Partial<MagpieStreamRequest> = {}): MagpieStreamRequest {
  return {
    modelId: "kiro/claude-opus-5.5",
    transport: "openai",
    messages: [{ role: "user", content: "你好" }],
    firstContentTimeoutMs: 250,
    idleTimeoutMs: 250,
    totalTimeoutMs: 250,
    ...overrides,
  };
}

test("openStream uses OpenAI transport and yields text, tools, usage, and request id", async () => {
  const calls: FetchCall[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ input, init });
    return sseResponse({
      chunks: [
        ...sse(
          { id: "request-1", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] },
          { id: "request-1", object: "chat.completion.chunk", choices: [{ delta: { content: "你" } }] },
          { id: "request-1", object: "chat.completion.chunk", choices: [{ delta: { content: "好" } }] },
          {
            id: "request-1",
            object: "chat.completion.chunk",
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, id: "tool-1", function: { name: "lookup", arguments: "{\"q\":" } },
                  ],
                },
              },
            ],
          },
          {
            id: "request-1",
            object: "chat.completion.chunk",
            choices: [
              {
                delta: {
                  tool_calls: [
                    { index: 0, function: { arguments: '"你好"}' } },
                  ],
                },
              },
            ],
          },
          {
            id: "request-1",
            object: "chat.completion.chunk",
            choices: [{ delta: {}, finish_reason: "tool_calls" }],
            usage: { input_tokens: 3, output_tokens: 2 },
          },
        ),
        "data: [DONE]\n\n",
      ],
    });
  };

  const messages = await collect(openStream(request(), { fetcher }));

  assert.deepEqual(messages, [
    { type: "request-id", id: "request-1" },
    { type: "text", text: "你" },
    { type: "text", text: "好" },
    { type: "tool-call", id: "tool-1", name: "lookup", arguments: "{\"q\":\"你好\"}" },
    { type: "usage", inputTokens: 3, outputTokens: 2 },
    { type: "end", reason: "tool_calls" },
  ]);
  assert.equal(String(calls[0].input), "http://127.0.0.1:3425/v1/chat/completions");
  const body = JSON.parse(String(calls[0].init?.body));
  assert.equal(body.model, "kiro/claude-opus-5.5");
  assert.equal(body.stream, true);
  assert.equal((calls[0].init?.headers as Record<string, string>)["content-type"], "application/json");
  assert.ok(calls[0].init?.signal instanceof AbortSignal);
});

test("openStream uses Anthropic transport, split UTF-8, and ignores empty thinking", async () => {
  const textDelta = "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"你好\"}}\n\n";
  const fetcher: typeof fetch = async (input, init) => {
    assert.equal(String(input), "http://127.0.0.1:3425/v1/messages");
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, "factory/claude-opus-5-5");
    assert.equal(body.stream, true);
    assert.equal(body.max_tokens, 128000);
    return sseResponse({
      chunks: [
        "data: {\"type\":\"message_start\",\"message\":{\"id\":\"request-2\"}}\n\n",
        "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\"}}\n\n",
        ...splitUtf8(textDelta),
        "data: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"thinking\"}}\n\n",
        "data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"thinking_delta\",\"thinking\":\"\"}}\n\n",
        "data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"signature_delta\",\"signature\":\"sig\"}}\n\n",
        "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"input_tokens\":4,\"output_tokens\":5}}\n\n",
      ],
    });
  };

  const messages = await collect(
    openStream(
      request({
        modelId: "factory/claude-opus-5-5",
        transport: "anthropic",
        maxOutputTokens: 128000,
      }),
      { fetcher },
    ),
  );

  assert.deepEqual(messages, [
    { type: "request-id", id: "request-2" },
    { type: "text", text: "你好" },
    { type: "usage", inputTokens: 4, outputTokens: 5 },
    { type: "end", reason: "end_turn" },
  ]);
});

test("openStream uses Responses transport for models with only /v1/responses", async () => {
  const calls: FetchCall[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ input, init });
    const body = JSON.parse(String(init?.body));
    assert.equal(body.model, "codex/gpt-6.2-sol");
    assert.equal(body.stream, true);
    return sseResponse({
      chunks: [
        "event: response.output_text.delta\n",
        "data: {\"type\":\"response.output_text.delta\",\"response_id\":\"request-5\",\"delta\":\"你\"}\n\n",
        "event: response.output_text.delta\n",
        "data: {\"type\":\"response.output_text.delta\",\"response_id\":\"request-5\",\"delta\":\"好\"}\n\n",
        "event: response.function_call_arguments.delta\n",
        "data: {\"type\":\"response.function_call_arguments.delta\",\"response_id\":\"request-5\",\"item_id\":\"tool-2\",\"delta\":\"{\\\"q\\\":\\\"你好\\\"}\"}\n\n",
        "event: response.function_call_arguments.done\n",
        "data: {\"type\":\"response.function_call_arguments.done\",\"response_id\":\"request-5\",\"item_id\":\"tool-2\",\"name\":\"lookup\",\"arguments\":\"{\\\"q\\\":\\\"你好\\\"}\"}\n\n",
        "event: response.completed\n",
        "data: {\"type\":\"response.completed\",\"response\":{\"id\":\"request-5\",\"usage\":{\"input_tokens\":6,\"output_tokens\":7}}}\n\n",
      ],
    });
  };

  const messages = await collect(
    openStream(
      request({
        modelId: "codex/gpt-6.2-sol",
        transport: "responses",
        messages: [{ role: "user", content: "你好" }],
      }),
      { fetcher },
    ),
  );

  assert.deepEqual(messages, [
    { type: "request-id", id: "request-5" },
    { type: "text", text: "你" },
    { type: "text", text: "好" },
    { type: "tool-call", id: "tool-2", name: "lookup", arguments: "{\"q\":\"你好\"}" },
    { type: "usage", inputTokens: 6, outputTokens: 7 },
    { type: "end", reason: "completed" },
  ]);
  assert.equal(String(calls[0].input), "http://127.0.0.1:3425/v1/responses");
});

test("openStream surfaces Responses error and incomplete events without content", async () => {
  const errorFetch: typeof fetch = async () =>
    sseResponse({
      chunks: [
        "event: response.error\n",
        "data: {\"type\":\"response.error\",\"response\":{\"error\":{\"message\":\"upstream unavailable\"}}}\n\n",
      ],
    });
  await assert.rejects(
    () =>
      collect(
        openStream(request({ modelId: "codex/gpt-6.2-sol", transport: "responses" }), { fetcher: errorFetch }),
      ),
    (error: unknown) => {
      assert.ok(error instanceof MagpieStreamError);
      assert.equal(error.phase, "sse-error");
      assert.equal(error.message, "upstream unavailable");
      return true;
    },
  );

  const incompleteFetch: typeof fetch = async () =>
    sseResponse({
      chunks: [
        "event: response.incomplete\n",
        "data: {\"type\":\"response.incomplete\",\"response\":{\"incomplete_details\":{\"reason\":\"max_output_tokens\"}}}\n\n",
      ],
    });
  await assert.rejects(
    () =>
      collect(
        openStream(request({ modelId: "codex/gpt-6.2-sol", transport: "responses" }), { fetcher: incompleteFetch }),
      ),
    (error: unknown) => {
      assert.ok(error instanceof MagpieStreamError);
      assert.equal(error.phase, "sse-error");
      assert.equal(error.message, "incomplete: max_output_tokens");
      return true;
    },
  );
});

test("openStream distinguishes HTTP status and SSE error payloads", async () => {
  const rateLimit: typeof fetch = async () => new Response("{}", { status: 429 });
  await assert.rejects(
    () => collect(openStream(request(), { fetcher: rateLimit })),
    (error: unknown) => {
      assert.ok(error instanceof MagpieStreamError);
      assert.equal(error.phase, "http");
      assert.equal(error.status, 429);
      return true;
    },
  );

  const sseError: typeof fetch = async () =>
    sseResponse({ chunks: sse({ error: { message: "quota exhausted", type: "rate_limit" } }) });
  await assert.rejects(
    () => collect(openStream(request(), { fetcher: sseError })),
    (error: unknown) => {
      assert.ok(error instanceof MagpieStreamError);
      assert.ok(error instanceof MagpieStreamError);
      assert.equal(error.phase, "sse-error");
      assert.equal(error.status, null);
      assert.equal(error.message, "quota exhausted");
      return true;
    },
  );
});

test("openStream rejects malformed SSE JSON and unsupported event payloads", async () => {
  const malformed: typeof fetch = async () => sseResponse({ chunks: ["data: not-json\n\n"] });
  await assert.rejects(
    () => collect(openStream(request(), { fetcher: malformed })),
    (error: unknown) => {
      assert.ok(error instanceof MagpieStreamError);
      assert.equal(error.phase, "protocol");
      return true;
    },
  );

  const malformedEvent: typeof fetch = async () =>
    sseResponse({ chunks: sse({ type: "content_block_delta" }) });
  await assert.rejects(
    () => collect(openStream(request({ transport: "anthropic" }), { fetcher: malformedEvent })),
    (error: unknown) => {
      assert.ok(error instanceof MagpieStreamError);
      assert.equal(error.phase, "protocol");
      return true;
    },
  );
});

test("openStream heartbeat and usage do not satisfy the first-content timeout", async () => {
  const heartbeat: typeof fetch = async () =>
    hangingResponse(
      ...sse({ id: "request-3", object: "chat.completion.chunk", choices: [{ delta: {} }] }),
      ": heartbeat\n\n",
    );

  await assert.rejects(
    () =>
      collect(
        openStream(request({ firstContentTimeoutMs: 25, idleTimeoutMs: 200, totalTimeoutMs: 500 }), {
          fetcher: heartbeat,
        }),
      ),
    (error: unknown) => {
      assert.ok(error instanceof MagpieStreamError);
      assert.equal(error.phase, "first-content");
      assert.equal(error.status, null);
      return true;
    },
  );
});

test("openStream reports idle and total timeouts after produced content", async () => {
  const text = sse({ id: "request-4", object: "chat.completion.chunk", choices: [{ delta: { content: "部分" } }] });
  await assert.rejects(
    () =>
      collect(
        openStream(request({ firstContentTimeoutMs: 200, idleTimeoutMs: 25, totalTimeoutMs: 500 }), {
          fetcher: async () => hangingResponse(...text),
        }),
      ),
    (error: unknown) => {
      assert.ok(error instanceof MagpieStreamError);
      assert.equal(error.phase, "idle");
      assert.equal(error.producedContent, true);
      return true;
    },
  );

  await assert.rejects(
    () =>
      collect(
        openStream(request({ firstContentTimeoutMs: 200, idleTimeoutMs: 500, totalTimeoutMs: 25 }), {
          fetcher: async () => hangingResponse(...text),
        }),
      ),
    (error: unknown) => {
      assert.ok(error instanceof MagpieStreamError);
      assert.equal(error.phase, "total");
      assert.equal(error.producedContent, true);
      return true;
    },
  );
});

test("openStream respects caller abort and cancels the HTTP stream", async () => {
  const controller = new AbortController();
  let bodyCancelled = false;
  const fetcher: typeof fetch = async (input, init) => {
    assert.equal(String(input), "http://127.0.0.1:3425/v1/chat/completions");
    assert.ok(init?.signal instanceof AbortSignal);
    return sseResponse({
      chunks: [": keep-alive\n\n"],
      close: false,
      onCancel: () => {
        bodyCancelled = true;
      },
    });
  };
  const timer = setTimeout(() => controller.abort(), 25);

  try {
    await assert.rejects(
      () =>
        collect(
          openStream(request({ firstContentTimeoutMs: 500, idleTimeoutMs: 500, totalTimeoutMs: 500 }), {
            fetcher,
            signal: controller.signal,
          }),
        ),
      (error: unknown) => {
        assert.ok(error instanceof MagpieStreamError);
        assert.equal(error.phase, "abort");
        assert.equal(error.status, null);
        return true;
      },
    );
  } finally {
    clearTimeout(timer);
  }
  assert.equal(bodyCancelled, true);
});

test("openStream rejects a pre-aborted signal before calling fetch", async () => {
  const controller = new AbortController();
  controller.abort();
  const calls: FetchCall[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    calls.push({ input, init });
    return sseResponse();
  };

  await assert.rejects(
    () =>
      collect(
        openStream(request({ firstContentTimeoutMs: 500, idleTimeoutMs: 500, totalTimeoutMs: 500 }), {
          fetcher,
          signal: controller.signal,
        }),
      ),
    (error: unknown) => {
      assert.ok(error instanceof MagpieStreamError);
      assert.equal(error.phase, "abort");
      assert.equal(calls.length, 0);
      return true;
    },
  );
});

test("openStream first-content timeout covers a fetch that never returns headers", async () => {
  const fetcher: typeof fetch = () => new Promise<Response>(() => undefined);

  await assert.rejects(
    () =>
      collect(
        openStream(request({ firstContentTimeoutMs: 25, idleTimeoutMs: 500, totalTimeoutMs: 500 }), {
          fetcher,
        }),
      ),
    (error: unknown) => {
      assert.ok(error instanceof MagpieStreamError);
      assert.equal(error.phase, "first-content");
      assert.equal(error.status, null);
      assert.equal(error.producedContent, false);
      return true;
    },
  );
});

test("openStream cleans up when the consumer stops reading early", async () => {
  let bodyCancelled = false;
  const fetcher: typeof fetch = async () =>
    sseResponse({
      chunks: [
        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"你好\"}}\n\n",
      ],
      close: false,
      onCancel: () => {
        bodyCancelled = true;
      },
    });

  const stream = openStream(request({ transport: "anthropic" }), { fetcher });
  for await (const message of stream) {
    assert.deepEqual(message, { type: "text", text: "你好" });
    break;
  }

  assert.equal(bodyCancelled, true);
});
