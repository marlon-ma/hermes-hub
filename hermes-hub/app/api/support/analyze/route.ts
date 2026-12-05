import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import { previewMode } from "@/lib/hermes/preview";
import {
  analysisToText,
  SUPPORT_ANALYSIS_FIXTURES,
  type SupportClusterId,
} from "@/lib/support-clusters";
import { streamRuntimeChat } from "@/lib/hermes/runtime-client";
import { resolveAuthorizedRuntimeTarget } from "@/lib/hermes/runtime-target";

export const runtime = "nodejs";
export const maxDuration = 300;

const THEME_ID = /^[a-z]+$/;

export async function POST(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    // Same gate as the /support page: analysis reads production systems and its
    // customer-data redaction is prompt-enforced only, so it is admin-only.
    if (identity.role !== "admin" && identity.role !== "security_admin") {
      return NextResponse.json({ error: "Not found." }, { status: 404 });
    }
    const body = (await request.json()) as { theme?: unknown; themeId?: unknown };
    const theme = typeof body.theme === "string" ? body.theme.trim() : "";
    const themeId = typeof body.themeId === "string" && THEME_ID.test(body.themeId)
      ? body.themeId
      : "other";
    if (!theme || theme.length > 80) {
      return NextResponse.json({ error: "A theme is required." }, { status: 400 });
    }

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (eventName: string, payload: Record<string, unknown>) => {
          try {
            controller.enqueue(encoder.encode(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`));
          } catch {
            // client gone — abort path below.
          }
        };
        try {
          if (previewMode) {
            const fixture = SUPPORT_ANALYSIS_FIXTURES[themeId as SupportClusterId]
              ?? SUPPORT_ANALYSIS_FIXTURES.other;
            const text = analysisToText(fixture);
            const chunks = text.match(/.{1,48}/gs) ?? [];
            for (const chunk of chunks) {
              if (request.signal.aborted) throw new DOMException("aborted", "AbortError");
              send("assistant.delta", { delta: chunk });
              await new Promise((resolve) => setTimeout(resolve, 24));
            }
            send("assistant.completed", { content: text });
          } else {
            const target = await resolveAuthorizedRuntimeTarget(identity, "company");
            const response = await streamRuntimeChat({
              message: [
                `请对「${theme}」这个客户问题主题做只读分析。`,
                "步骤：1) Intercom 只看这个主题的工单概况；2) Sentry 只读工具查相关报错；3) GitHub 只读工具在 Stack-Inc/mobile 查已知 issue 或代码线索；4) 数据库只读查询（hawala-sql-read）查相关状态。",
                "输出分段：## Sentry / ## GitHub / code / ## Data / ## Suggested reply。",
                "全程只读，绝对不要发送消息或修改数据；输出不要出现客户邮箱、姓名，用脱敏描述。",
              ].join("\n"),
              sessionId: `support_${randomUUID().slice(0, 12)}`,
              sessionKey: "hub:company:support",
              signal: request.signal,
              target,
              title: `Support analysis · ${theme}`,
            });
            if (!response.ok || !response.body) throw new Error("Runtime analysis stream unavailable.");
            const reader = response.body.getReader();
            let ended = false;
            try {
              while (true) {
                const { done, value } = await reader.read();
                if (done) { ended = true; break; }
                if (request.signal.aborted) break;
                controller.enqueue(value);
              }
            } finally {
              if (!ended) await reader.cancel().catch(() => undefined);
              reader.releaseLock();
            }
          }
        } catch {
          if (!request.signal.aborted) {
            send("error", { message: "Analysis failed before it could finish. Please try again." });
          }
        } finally {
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
    return NextResponse.json({ error: "Analysis could not start." }, { status: 502 });
  }
}
