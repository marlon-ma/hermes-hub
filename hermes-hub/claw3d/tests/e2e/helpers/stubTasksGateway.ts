import { WebSocketServer } from "ws";

import { handleMethod } from "../../../server/demo-gateway-adapter";

/**
 * In-process stub gateway for e2e: the demo gateway adapter's method handlers
 * plus a scripted tasks.* surface, advertised via `features.caps: ["tasks"]`
 * in the hello frame the way the hub office adapter does. The dev server's
 * gateway proxy dials it when launched with CLAW3D_GATEWAY_URL pointing here
 * (see playwright.golden.config.ts), so the office runs the runtime-kanban
 * code path without a real gateway.
 */

export type RecordedGatewayCall = {
  method: string;
  params: Record<string, unknown>;
};

export type StubTasksGateway = {
  port: number;
  calls: RecordedGatewayCall[];
  callsFor: (method: string) => RecordedGatewayCall[];
  close: () => Promise<void>;
};

type StubTaskRecord = {
  id: string;
  title: string;
  description: string | null;
  status: string;
  source: string;
  assignedAgentId: string | null;
  createdAt: string;
  updatedAt: string;
};

const resOk = (id: string, payload: unknown) => ({
  type: "res",
  id,
  ok: true,
  payload: payload ?? {},
});

const resErr = (id: string, code: string, message: string) => ({
  type: "res",
  id,
  ok: false,
  error: { code, message },
});

const buildHelloFrame = (id: string) => ({
  type: "res",
  id,
  ok: true,
  payload: {
    type: "hello-ok",
    protocol: 3,
    adapterType: "demo",
    features: {
      methods: [
        "agents.list",
        "sessions.list",
        "sessions.preview",
        "sessions.patch",
        "sessions.reset",
        "chat.send",
        "chat.abort",
        "chat.history",
        "agent.wait",
        "status",
        "config.get",
        "config.set",
        "config.patch",
        "agents.files.get",
        "agents.files.set",
        "exec.approvals.get",
        "exec.approvals.set",
        "exec.approval.resolve",
        "wake",
        "skills.status",
        "models.list",
        "cron.list",
        "tasks.list",
        "tasks.create",
        "tasks.update",
        "tasks.delete",
      ],
      // The claw3d client keys the runtime-kanban path off this capability
      // (supportsCapability("tasks")), mirroring the hub office adapter.
      caps: ["tasks"],
      events: ["chat", "presence", "heartbeat", "tasks"],
    },
    snapshot: {
      health: {
        agents: [{ agentId: "demo-orchestrator", name: "Avery", isDefault: true }],
        defaultAgentId: "demo-orchestrator",
      },
      sessionDefaults: { mainKey: "main" },
    },
    auth: { role: "operator", scopes: ["operator.admin"] },
    policy: { tickIntervalMs: 30000 },
  },
});

export const startStubTasksGateway = async (port: number): Promise<StubTasksGateway> => {
  const tasks = new Map<string, StubTaskRecord>();
  const calls: RecordedGatewayCall[] = [];
  let nextTaskNumber = 1;

  const handleTasksMethod = (
    method: string,
    params: unknown,
    id: string
  ): Record<string, unknown> | null => {
    const p = (params && typeof params === "object" ? params : {}) as Record<string, unknown>;
    switch (method) {
      case "tasks.list":
        return resOk(id, { tasks: [...tasks.values()] });

      case "tasks.create": {
        calls.push({ method, params: p });
        const title = typeof p.title === "string" ? p.title.trim() : "";
        if (!title) return resErr(id, "invalid_params", "title is required");
        const now = new Date().toISOString();
        const task: StubTaskRecord = {
          id: `stub-task-${nextTaskNumber++}`,
          title,
          description: typeof p.description === "string" ? p.description : null,
          status: typeof p.status === "string" ? p.status : "todo",
          source: "claw3d_manual",
          assignedAgentId: typeof p.assignedAgentId === "string" ? p.assignedAgentId : null,
          createdAt: now,
          updatedAt: now,
        };
        tasks.set(task.id, task);
        return resOk(id, task);
      }

      case "tasks.update": {
        calls.push({ method, params: p });
        const taskId = typeof p.id === "string" ? p.id : "";
        const existing = tasks.get(taskId);
        if (!existing) return resErr(id, "not_found", `task ${taskId} not found`);
        const next: StubTaskRecord = {
          ...existing,
          ...(typeof p.title === "string" ? { title: p.title } : {}),
          ...(typeof p.description === "string" ? { description: p.description } : {}),
          ...(typeof p.status === "string" ? { status: p.status } : {}),
          ...(p.assignedAgentId !== undefined
            ? { assignedAgentId: typeof p.assignedAgentId === "string" ? p.assignedAgentId : null }
            : {}),
          updatedAt: new Date().toISOString(),
        };
        tasks.set(next.id, next);
        return resOk(id, next);
      }

      case "tasks.delete": {
        calls.push({ method, params: p });
        const taskId = typeof p.id === "string" ? p.id : "";
        const removed = tasks.delete(taskId);
        return resOk(id, { ok: true, removed });
      }

      default:
        return null;
    }
  };

  // Bind all local interfaces: the office normalizes loopback gateway URLs to
  // "localhost", which the proxy may resolve to ::1, not just 127.0.0.1.
  const wss = new WebSocketServer({ port });
  await new Promise<void>((resolve, reject) => {
    wss.once("listening", () => resolve());
    wss.once("error", (err) => reject(err));
  });

  wss.on("connection", (ws) => {
    let globalSeq = 0;

    const send = (frame: unknown) => {
      if (ws.readyState !== ws.OPEN) return;
      ws.send(JSON.stringify(frame));
    };

    const sendEvent = (frame: { type?: string; seq?: number }) => {
      if (frame.type === "event" && typeof frame.seq !== "number") {
        frame.seq = globalSeq++;
      }
      send(frame);
    };

    ws.on("message", async (raw) => {
      let frame: { type?: unknown; id?: unknown; method?: unknown; params?: unknown };
      try {
        frame = JSON.parse(String(raw));
      } catch {
        return;
      }
      if (!frame || frame.type !== "req") return;
      const { id, method, params } = frame;
      if (typeof id !== "string" || typeof method !== "string") return;

      if (method === "connect") {
        send(buildHelloFrame(id));
        return;
      }

      const tasksResponse = handleTasksMethod(method, params, id);
      if (tasksResponse) {
        send(tasksResponse);
        return;
      }

      try {
        send(await handleMethod(method, params, id, sendEvent));
      } catch (error) {
        send(
          resErr(id, "internal_error", error instanceof Error ? error.message : "Internal error")
        );
      }
    });
  });

  return {
    port,
    calls,
    callsFor: (method: string) => calls.filter((call) => call.method === method),
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of wss.clients) {
          client.terminate();
        }
        wss.close(() => resolve());
      }),
  };
};
