import { randomUUID } from "node:crypto";
import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { previewMode } from "@/lib/hermes/preview";
import {
  addUserMessage,
  createAssistantMessage,
  getOrgRoom,
  updateAssistantMessage,
} from "@/lib/hermes/org-rooms";
import { crossOriginBlocked, rateLimit } from "@/lib/hermes/rate-limit";
import { streamRuntimeChat } from "@/lib/hermes/runtime-client";
import { resolveAuthorizedRuntimeTarget } from "@/lib/hermes/runtime-target";

export const runtime = "nodejs";
export const maxDuration = 300;

const ROOM_ID = /^[a-zA-Z0-9_-]{1,80}$/;

async function consumeSse(
  body: ReadableStream<Uint8Array>,
  onEvent: (eventName: string, payload: Record<string, unknown>) => void,
  signal: AbortSignal,
) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let pending = "";
  while (true) {
    const { done, value } = await reader.read();
    pending += decoder.decode(value, { stream: !done }).replace(/\r\n/g, "\n");
    const frames = pending.split("\n\n");
    pending = frames.pop() || "";
    for (const frame of frames) {
      let eventName = "message";
      const dataLines: string[] = [];
      for (const line of frame.split("\n")) {
        if (line.startsWith("event:")) eventName = line.slice(6).trim();
        if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
      }
      if (dataLines.length === 0) continue;
      onEvent(eventName, JSON.parse(dataLines.join("\n")) as Record<string, unknown>);
    }
    if (done) break;
    if (signal.aborted) throw new DOMException("The request was aborted.", "AbortError");
  }
}

export async function POST(
  request: Request,
  context: { params: Promise<{ roomId: string }> },
) {
  try {
    const identity = await requireDashboardIdentity();
    if (crossOriginBlocked(request)) {
      return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    }
    if (!rateLimit(`room:${identity.userId}`, { limit: 30, windowSeconds: 60 })) {
      return NextResponse.json({ error: "Ask Stack needs a breather — try again in a moment." }, { status: 429 });
    }
    const { roomId } = await context.params;
    if (!ROOM_ID.test(roomId)) {
      return NextResponse.json({ error: "Invalid room id." }, { status: 400 });
    }
    const room = await getOrgRoom(identity, roomId);
    if (!room) return NextResponse.json({ error: "Room not found." }, { status: 404 });

    const body = (await request.json()) as { content?: unknown };
    const content = typeof body.content === "string" ? body.content.trim() : "";
    if (!content || content.length > 20_000) {
      return NextResponse.json(
        { error: "Message must contain between 1 and 20,000 characters." },
        { status: 400 },
      );
    }

    // The room transcript is the system of record; the runtime session is only
    // the execution context for this turn. The user message lands first so the
    // whole org sees the question even if the reply fails.
    await addUserMessage(identity, room, content);
    const assistantMessageId = randomUUID();
    await createAssistantMessage(identity, room, assistantMessageId, previewMode ? "gpt-5.6-terra" : null);

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (eventName: string, payload: Record<string, unknown>) => {
          try {
            controller.enqueue(encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`));
          } catch {
            // The client is gone; the abort path below marks the turn stopped.
          }
        };
        let buffer = "";
        try {
          if (previewMode) {
            const reply = "I'm Ask Stack — this room runs on the company brain. In local preview I echo a canned reply; once Supabase and the runtime are connected, every member's message here gets a real answer with company context.";
            const chunks = reply.match(/.{1,30}/gs) ?? [];
            for (const chunk of chunks) {
              if (request.signal.aborted) throw new DOMException("The request was aborted.", "AbortError");
              buffer += chunk;
              await updateAssistantMessage(identity, roomId, assistantMessageId, { content: buffer });
              send("assistant.delta", { delta: chunk, messageId: assistantMessageId });
              await new Promise((resolve) => setTimeout(resolve, 90));
            }
            await updateAssistantMessage(identity, roomId, assistantMessageId, { status: "complete" });
            send("assistant.completed", { content: buffer, messageId: assistantMessageId });
          } else {
            const target = await resolveAuthorizedRuntimeTarget(identity, "company");
            const sessionId = `room_${createHash("sha256")
              .update(`${identity.organizationId}:${roomId}`)
              .digest("hex")
              .slice(0, 16)}`;
            const response = await streamRuntimeChat({
              message: content,
              sessionId,
              sessionKey: `hub:company:room:${roomId}`,
              signal: request.signal,
              target,
              title: `Room ${room.name}`,
            });
            await consumeSse(response.body!, (eventName, payload) => {
              if (eventName === "assistant.delta" && typeof payload.delta === "string") {
                buffer += payload.delta;
                void updateAssistantMessage(identity, roomId, assistantMessageId, { content: buffer });
                send("assistant.delta", { delta: payload.delta, messageId: assistantMessageId });
              } else if (eventName === "assistant.completed" && typeof payload.content === "string") {
                buffer = payload.content;
              } else if (eventName === "error") {
                throw new Error(
                  typeof payload.message === "string" ? payload.message : "Ask Stack stopped unexpectedly.",
                );
              }
            }, request.signal);
            await updateAssistantMessage(identity, roomId, assistantMessageId, {
              content: buffer,
              status: "complete",
            });
            send("assistant.completed", { content: buffer, messageId: assistantMessageId });
          }
        } catch (error) {
          const aborted =
            request.signal.aborted
            || (error instanceof DOMException && error.name === "AbortError");
          if (aborted) {
            await updateAssistantMessage(identity, roomId, assistantMessageId, { status: "stopped" });
            send("assistant.stopped", { messageId: assistantMessageId });
          } else {
            const message = error instanceof Error ? error.message : "Ask Stack is unavailable.";
            await updateAssistantMessage(identity, roomId, assistantMessageId, {
              content: buffer,
              errorText: message,
              status: "error",
            });
            send("error", { message, messageId: assistantMessageId });
          }
        } finally {
          send("done", {});
          try { controller.close(); } catch { /* already closed */ }
        }
      },
    });

    return new Response(stream, {
      headers: {
        "Cache-Control": "private, no-cache, no-store",
        "Content-Type": "text/event-stream; charset=utf-8",
        "X-Accel-Buffering": "no",
      },
      status: 200,
    });
  } catch (error) {
    if (error instanceof DashboardAuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "The message could not be sent." }, { status: 502 });
  }
}
