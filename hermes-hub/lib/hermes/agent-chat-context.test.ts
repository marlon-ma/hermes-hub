import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as crypto from "node:crypto";
import ts from "typescript";
import * as chatCommand from "./chat-command.ts";
import { createApprovalStreamSync } from "./approval-stream.ts";
import * as agentChatSurfaces from "../agent-chat-surfaces.ts";

async function moduleAt(path: string, dependencies: Record<string, unknown>) {
  const source = await readFile(new URL(path, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } }).outputText;
  const exports: Record<string, unknown> = {};
  new Function("require", "exports", compiled)((name: string) => {
    assert.ok(name in dependencies, `Unexpected dependency: ${name}`);
    return dependencies[name];
  }, exports);
  return exports;
}

class RoutingError extends Error {
  status: number;
  constructor(message: string, status = 503) { super(message); this.status = status; }
}

const agentId = "10000000-0000-4000-8000-000000000001";
const conversationId = `agent-${agentId}-10000000-0000-4000-8000-000000000002`;

test("both existing agent chat surfaces omit an opening prompt in direct and via-Saad modes", async () => {
  type Element = { type: unknown; props: Record<string, unknown> };
  const jsx = (type: unknown, props: Record<string, unknown>) => ({ type, props });
  function find(node: unknown, type: string): Element | undefined {
    if (Array.isArray(node)) return node.flatMap((child) => find(child, type) ?? []).at(0);
    if (!node || typeof node !== "object" || !("type" in node)) return;
    const element = node as Element;
    return element.type === type ? element : find(element.props.children, type);
  }
  const common = {
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "fragment" },
    "@/lib/agent-chat-surfaces": agentChatSurfaces,
    "lucide-react": {},
  };
  const { AgentDetailView } = await moduleAt("../../components/agent-detail-view.tsx", {
    ...common,
    "next/link": { default: "a" },
    "@/components/chat-hub": { ChatHub: "ChatHub" },
    "@/components/agent-page-nav": {},
    "@/components/agent-browser-button": {},
    "@/components/agent-lifecycle-controls": {},
    "@/components/agent-description-editor": { AgentDescriptionEditor: "AgentDescriptionEditor" },
    "@/components/ui": {},
    "@/lib/office-agent-id": { officeAgentIdForDisplayName: () => null },
    "@/lib/office-chat-target": {},
  });
  const { AgentConversation } = await moduleAt("../../components/agent-conversation.tsx", {
    ...common,
    "react": { useCallback: (value: unknown) => value },
    "next/navigation": { useRouter: () => ({ refresh() {} }) },
    "@/components/workspace-page": {},
    "./workspace-experience.module.css": { default: {} },
    "@/components/agent-chat-history": {},
    "@/components/chat-history-skeleton": {},
    "@/components/hermes-composer": { HermesComposer: "HermesComposer" },
    "@/components/use-agent-chat-session": { useAgentChatSession: () => ({ conversationId, history: [], messages: [] }) },
  });
  for (const directProfile of [null, "researcher"]) {
    const detail = (AgentDetailView as (props: object) => Element)({ agentId, displayName: "Researcher", conversation: { conversationId, history: [], messages: [] }, directProfile, suggestions: [], modelOptions: [], recoveryPrincipal: "principal" });
    const detailChat = find(detail, "ChatHub");
    assert.ok(detailChat);
    assert.equal(detailChat.props.initialPrompt, undefined, "opening an existing Agent must not send a synthetic message");
    assert.equal(detailChat.props.agentId, directProfile ? agentId : undefined);
    assert.equal(detailChat.props.refreshOnAssistantTurnEnd, true, "a completed edit refreshes the server-rendered agent description");
    const conversation = (AgentConversation as (props: object) => Element)({ agentId, agentName: "Researcher", conversationId, directProfile, history: [], initialMessages: [], recoveryPrincipal: "principal" });
    const composer = find(conversation, "HermesComposer");
    assert.ok(composer);
    assert.equal(composer.props.initialPrompt, undefined, "New Conversation must remain idle when its composer remounts");
    assert.equal(composer.props.agentId, directProfile ? agentId : undefined);
  }
});

for (const direct of [false, true]) test(`${direct ? "direct" : "via-Saad"} admission scopes the actual user message with ephemeral agent instructions`, async () => {
  const events: string[] = [];
  const runtimeCalls: Array<Record<string, unknown>> = [];
  const query = { select() { return query; }, eq() { return query; }, maybeSingle: async () => ({ data: null }) };
  const scopeInstructions = "This conversation is about the installed Researcher agent.";
  const { POST } = await moduleAt("../../app/api/hermes/chat/route.ts", {
    "node:crypto": crypto,
    "next/server": { NextResponse: { json: (body: unknown, options?: { status: number }) => Response.json(body, options) } },
    "@/lib/hermes/dashboard-identity": {
      DashboardAuthError: class extends Error {},
      requireDashboardIdentity: async () => ({ organizationId: "org", userId: "owner" }),
    },
    "@/lib/hermes/chat-multimodal": {
      InvalidChatAttachmentError: class extends Error {},
      parseImageAttachments: () => [], buildRuntimeChatMessage: (message: string) => message,
    },
    "@/lib/hermes/chat-model-options": { CHAT_COMPANY_MODELS: [{ id: "test-model" }], CHAT_COMPANY_MODEL_IDS: new Set(["test-model"]) },
    "@/lib/hermes/chat-recovery-principal": { chatRecoveryPrincipal: () => "principal" },
    "@/lib/hermes/model-catalog": { isValidModelId: () => true },
    "@/lib/hermes/chat-command": { ...chatCommand, parseChatCommandClaim: () => ({ disposition: "new" }) },
    "@/lib/hermes/approval-stream": { createApprovalStreamSync },
    "@/lib/hermes/approval-sync": { syncWorkerApproval: async () => true },
    "@/lib/hermes/chat-command-registry": { activeChatCommands: { register: () => () => {} } },
    "@/lib/hermes/runtime-client": {
      HermesRuntimeError: class extends Error {}, runtimeRunControlId: () => null, runtimeSessionId: () => "session",
      streamRuntimeChat: async (input: Record<string, unknown>) => {
        events.push("runtime"); runtimeCalls.push(input);
        return new Response('event: assistant.completed\ndata: {"content":"Ready","persisted_message_id":"answer"}\n\n');
      },
    },
    "@/lib/supabase/server": { createClient: async () => ({ from: () => query }) },
    "@/lib/supabase/admin": { createAdminClient: () => ({ rpc: async (name: string) => { events.push(name); return { data: {}, error: null }; } }) },
    "@/lib/hermes/rate-limit": { crossOriginBlocked: () => false, rateLimit: () => true },
    "@/lib/hermes/runtime-target": {
      RuntimeRoutingError: RoutingError,
      resolveAuthorizedRuntime: async () => ({ runtimeId: "personal", target: {} }),
      resolveAuthorizedAgentTarget: async () => ({ runtimeId: "personal", profile: "researcher", target: { profile: "researcher" } }),
    },
    "@/lib/hermes/agent-chat-context": {
      resolveAgentChatInstructions: async (input: { agentId?: string; conversationId: string }) => {
        assert.equal(input.agentId, direct ? agentId : undefined);
        assert.equal(input.conversationId, conversationId);
        events.push("authorize-agent"); return scopeInstructions;
      },
    },
  });
  const response = await (POST as (request: Request) => Promise<Response>)(new Request("http://localhost/api/hermes/chat", {
    method: "POST",
    body: JSON.stringify({ ...(direct ? { agentId } : {}), commandId: crypto.randomUUID(), conversationId, goalMode: true, message: "Change your description", recoveryPrincipal: "principal", workspaceMode: "personal" }),
  }));
  await response.text();
  assert.equal(response.status, 200);
  assert.equal(runtimeCalls.length, 1);
  assert.equal(runtimeCalls[0].message, "Change your description");
  assert.ok(String(runtimeCalls[0].instructions).includes(scopeInstructions), "agent scope must reach ephemeral runtime instructions");
  assert.ok(String(runtimeCalls[0].instructions).includes(chatCommand.boundedGoalInstructions()), "goal instructions are retained");
  assert.ok(events.indexOf("authorize-agent") < events.indexOf("claim_runtime_chat_command"), "agent access is authorized before admission");
});

async function contextFixture(options: { definition?: object | null; installation?: object | null; error?: object | null } = {}) {
  const queries: Array<{ table: string; filters: Record<string, unknown> }> = [];
  const { resolveAgentChatInstructions } = await moduleAt("./agent-chat-context.ts", {
    "server-only": {},
    "@/lib/hermes/runtime-target": { RuntimeRoutingError: RoutingError },
    "@/lib/supabase/server": {
      createClient: async () => ({
        from(table: string) {
          const filters: Record<string, unknown> = {};
          queries.push({ table, filters });
          const query = {
            select() { return query; },
            eq(key: string, value: unknown) { filters[key] = value; return query; },
            async maybeSingle() {
              return {
                error: options.error ?? null,
                data: table === "agent_definitions"
                  ? ("definition" in options ? options.definition : { id: agentId, name: "Researcher" })
                  : ("installation" in options ? options.installation : { id: "installation", status: "active", display_name: "My Researcher" }),
              };
            },
          };
          return query;
        },
      }),
    },
  });
  return {
    queries,
    resolve: (id = conversationId, workspaceMode = "personal", directAgentId?: string) => (resolveAgentChatInstructions as (input: object) => Promise<string | undefined>)({ agentId: directAgentId, conversationId: id, workspaceMode, identity: { organizationId: "org", userId: "owner" } }),
  };
}

test("agent context uses the installed name and authorizes definition plus owner installation", async () => {
  const fixture = await contextFixture();
  const instructions = await fixture.resolve();
  assert.match(instructions ?? "", /My Researcher/);
  assert.ok(instructions?.includes(agentId));
  assert.match(instructions ?? "", /does not request a run or a configuration change/);
  assert.deepEqual(fixture.queries, [
    { table: "agent_definitions", filters: { id: agentId, organization_id: "org" } },
    { table: "agent_installations", filters: { agent_definition_id: agentId, organization_id: "org", owner_user_id: "owner" } },
  ]);
});

test("hidden definitions, grantee-only access, archived installations and failed reads cannot scope a turn", async () => {
  for (const [options, status] of [
    [{ definition: null }, 403],
    [{ installation: null }, 403],
    [{ installation: { status: "archived" } }, 409],
    [{ error: { message: "unavailable" } }, 503],
  ] as const) {
    const fixture = await contextFixture(options);
    await assert.rejects(fixture.resolve(), (error: unknown) => error instanceof RoutingError && error.status === status);
  }
});

test("ordinary chats and explicit agent setup remain unscoped; agent pages cannot cross workspaces", async () => {
  const fixture = await contextFixture();
  for (const id of [crypto.randomUUID(), `agent-setup-${crypto.randomUUID()}`, "agent-not-a-definition"]) {
    assert.equal(await fixture.resolve(id), undefined);
  }
  assert.equal(fixture.queries.length, 0);
  await assert.rejects(fixture.resolve(conversationId, "company"), (error: unknown) => error instanceof RoutingError && error.status === 400);
  assert.equal(fixture.queries.length, 0);
});

test("direct profiles receive their exact metadata tool identity and reject conflicting conversation IDs", async () => {
  const fixture = await contextFixture();
  const instructions = await fixture.resolve(crypto.randomUUID(), "company", agentId);
  assert.match(instructions ?? "", /^You are their installed agent/);
  assert.match(instructions ?? "", /update_agent_description/);
  assert.ok(instructions?.includes(`agent_id=${JSON.stringify(agentId)}`));
  await assert.rejects(fixture.resolve(conversationId, "personal", "10000000-0000-4000-8000-000000000099"), (error: unknown) => error instanceof RoutingError && error.status === 400);
});
