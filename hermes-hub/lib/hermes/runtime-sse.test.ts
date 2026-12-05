import assert from "node:assert/strict";
import test from "node:test";
import { consumeRuntimeSse, RuntimeSseDecoder } from "./runtime-sse.ts";

test("CRLF split between chunks dispatches before EOF", () => {
  const decoder = new RuntimeSseDecoder();
  const encode = (text: string) => new TextEncoder().encode(text);
  const first = decoder.push(encode('event: assistant.delta\r\ndata: {"delta":"hello"}\r\n\r'));
  const second = decoder.push(encode('\n'));
  assert.deepEqual([...first, ...second], [{ eventName: "assistant.delta", payload: { delta: "hello" } }]);
});

test("all byte boundaries preserve CRLF, multiline JSON, Unicode and event order", () => {
  const bytes = new TextEncoder().encode('event: assistant.delta\r\ndata: {\r\ndata: "delta":"你好"}\r\n\r\nevent: tool.started\ndata: {"tool_name":"browser_execute"}\n\n');
  const expected = [
    { eventName: "assistant.delta", payload: { delta: "你好" } },
    { eventName: "tool.started", payload: { tool_name: "browser_execute" } },
  ];
  for (let split = 0; split <= bytes.length; split++) {
    const decoder = new RuntimeSseDecoder();
    assert.deepEqual([...decoder.push(bytes.slice(0, split)), ...decoder.push(bytes.slice(split))], expected, `split ${split}`);
  }
  const decoder = new RuntimeSseDecoder();
  assert.deepEqual(Array.from(bytes).flatMap((byte) => decoder.push(Uint8Array.of(byte))), expected);
});

test("consumer delivers the first delta while upstream is still open", async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(new ReadableStream<Uint8Array>({ start(value) { controller = value; } }));
  let received!: () => void;
  const firstEvent = new Promise<void>((resolve) => { received = resolve; });
  const consuming = consumeRuntimeSse(response, () => received());
  controller.enqueue(new TextEncoder().encode('event: assistant.delta\r\ndata: {"delta":"hello"}\r\n\r'));
  controller.enqueue(new TextEncoder().encode('\n'));
  try {
    await Promise.race([firstEvent, new Promise((_, reject) => setTimeout(() => reject(new Error("delta waited for EOF")), 100))]);
  } finally {
    controller.close();
    await consuming;
  }
});

test("malformed JSON remains a consumer error", () => {
  assert.throws(() => new RuntimeSseDecoder().push(new TextEncoder().encode('event: assistant.delta\ndata: invalid\n\n')), SyntaxError);
});

test("runtime SSE decoder handles split CRLF frames and multiline data", () => {
  const decoder = new RuntimeSseDecoder<{ delta: string }>();
  assert.deepEqual(decoder.push(new TextEncoder().encode("event: assistant.del")), []);
  assert.deepEqual(
    decoder.push(new TextEncoder().encode("ta\r\ndata: {\"delta\":\"hi\"}\r\n\r\n")),
    [{ eventName: "assistant.delta", payload: { delta: "hi" } }],
  );
});

test("runtime SSE consumer emits a terminal frame without a trailing blank line", async () => {
  const response = new Response("event: assistant.completed\ndata: {\"content\":\"done\"}");
  const events: Array<{ eventName: string; payload: { content: string } }> = [];
  await consumeRuntimeSse<{ content: string }>(response, (event) => events.push(event));
  assert.deepEqual(events, [{ eventName: "assistant.completed", payload: { content: "done" } }]);
});

test("runtime SSE consumer cancels its attachment when an event handler fails", async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("event: run.failed\ndata: {\"message\":\"failed\"}\n\n"));
    },
    cancel() {
      cancelled = true;
    },
  }));
  await assert.rejects(
    consumeRuntimeSse(response, () => { throw new Error("runtime failed"); }),
    /runtime failed/,
  );
  assert.equal(cancelled, true);
});
