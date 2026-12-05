import { approvalReferenceFromResult } from "./approvals.ts";
import { RuntimeSseFrames } from "./runtime-sse.ts";

/** Register the exact tool-result reference before its SSE frame is delivered.
 * The lookup only reads a durable proposal; it never authorizes execution. */
export function createApprovalStreamSync(sync: (reference: string) => Promise<unknown>) {
  const frames = new RuntimeSseFrames();
  const seen = new Set<string>();
  return async (chunk: Uint8Array | undefined, final = false) => {
    for (const frame of frames.push(chunk, final)) {
      let event = "message";
      const data: string[] = [];
      for (const line of frame.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
      }
      try {
        const payload = JSON.parse(data.join("\n"));
        if (!payload || typeof payload !== "object" || Array.isArray(payload)) continue;
        if (event === "message") event = payload.type;
        if (!["tool.completed", "tool.failed", "TOOL_CALL_RESULT"].includes(event)) continue;
        const reference = approvalReferenceFromResult(payload)?.toLowerCase();
        if (!reference || seen.has(reference)) continue;
        seen.add(reference);
        await sync(reference);
      } catch {
        // Preserve the original stream and command outcome on malformed data
        // or a worker outage. Authenticated card reads and the guardian recover.
      }
    }
  };
}
