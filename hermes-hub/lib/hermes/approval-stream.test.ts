import assert from "node:assert/strict";
import test from "node:test";
import { createApprovalStreamSync } from "./approval-stream.ts";
import { wrapTrackedRuntimeStream } from "./chat-command.ts";

const reference = "f351e782-7db8-431a-8b90-e62a164b1949";
const encode = (value: string) => new TextEncoder().encode(value);
const frame = `event: tool.completed\r\ndata: ${JSON.stringify({ result: { status: "approval_required", proposal_id: reference } })}\r\n\r\n`;

test("approval is registered before its live event is forwarded, with no polling or EOF", async () => {
  let release!: () => void;
  let entered!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  let source!: ReadableStreamDefaultController<Uint8Array>;
  let registered = false;
  const reader = wrapTrackedRuntimeStream(new ReadableStream({ start(c) { source = c; } }), () => {}, {
    beforeForward: createApprovalStreamSync(async ref => {
      assert.equal(ref, reference);
      entered();
      await held;
      registered = true;
    }),
  }).getReader();
  source.enqueue(encode(frame));
  let delivered = false;
  const read = reader.read().then(result => { delivered = true; assert.equal(registered, true); return result; });
  await started;
  assert.equal(delivered, false);
  release();
  assert.equal(new TextDecoder().decode((await read).value), frame);
  source.close();
  await reader.read();
});

test("chunk boundaries, duplicate results and non-tool content cannot cause duplicate registration", async () => {
  for (const split of [0, 1, frame.length - 1, frame.length]) {
    const refs: string[] = [];
    const sync = createApprovalStreamSync(async ref => { refs.push(ref); });
    await sync(encode(frame.slice(0, split)));
    await sync(encode(frame.slice(split)));
    await sync(encode(frame));
    await sync(encode(frame.replace("tool.completed", "assistant.delta")));
    await sync(encode(`event: tool.started\ndata: {"args":{"status":"approval_required","proposal_id":"${reference}"}}\n\n`));
    assert.deepEqual(refs, [reference]);
  }
});

test("registration outage preserves stream bytes and terminal recovery", async () => {
  const bytes = encode(`${frame}event: assistant.completed\ndata: {"content":"Review the request","persisted_message_id":"42"}\n\n`);
  const outcomes: string[] = [];
  const body = wrapTrackedRuntimeStream(new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }), state => { outcomes.push(state); }, {
    beforeForward: createApprovalStreamSync(async () => { throw new Error("worker offline"); }),
  });
  assert.equal(await new Response(body).text(), new TextDecoder().decode(bytes));
  assert.deepEqual(outcomes, ["succeeded"]);
});

 test("unterminated approval frame is registered before browser EOF", async () => {
  const refs: string[] = [];
  const bytes = encode(frame.trimEnd());
  const body = wrapTrackedRuntimeStream(new ReadableStream({ start(c) { c.enqueue(bytes); c.close(); } }), () => {}, {
    beforeForward: createApprovalStreamSync(async ref => { refs.push(ref); }),
  });
  assert.equal(await new Response(body).text(), new TextDecoder().decode(bytes));
  assert.deepEqual(refs, [reference]);
});
