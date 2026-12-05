import { randomUUID } from "node:crypto";
import { createApprovalStreamSync } from "@/lib/hermes/approval-stream";
import { syncWorkerApproval } from "@/lib/hermes/approval-sync";
import { NextResponse } from "next/server";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import {
  buildRuntimeChatMessage,
  InvalidChatAttachmentError,
  parseImageAttachments,
} from "@/lib/hermes/chat-multimodal";
import { CHAT_COMPANY_MODELS, CHAT_COMPANY_MODEL_IDS } from "@/lib/hermes/chat-model-options";
import { chatRecoveryPrincipal } from "@/lib/hermes/chat-recovery-principal";
import { resolveAgentChatInstructions } from "@/lib/hermes/agent-chat-context";
import { isValidModelId } from "@/lib/hermes/model-catalog";
import {
  acknowledgedCancellationHasNoObservedEffects,
  boundedGoalInstructions,
  chatCommandDigest,
  chatCommandRegistryKey,
  chatSessionDigest,
  chatTargetScopeDigest,
  isChatCommandId,
  parseChatCommandClaim,
  type ChatCommandCompletion,
  type RuntimeChatCommandState,
  wrapTrackedRuntimeStream,
} from "@/lib/hermes/chat-command";
import { activeChatCommands } from "@/lib/hermes/chat-command-registry";
import {
  HermesRuntimeError,
  getRuntimeConversationMessages,
  runtimeRunControlId,
  runtimeSessionId,
  stopRuntimeChatRun,
  streamRuntimeChat,
} from "@/lib/hermes/runtime-client";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { crossOriginBlocked, rateLimit } from "@/lib/hermes/rate-limit";
import type { RuntimeWorkspaceMode } from "@/lib/hermes/runtime-queue";
import {
  resolveAuthorizedAgentTarget,
  resolveAuthorizedRuntime,
  RuntimeRoutingError,
} from "@/lib/hermes/runtime-target";

export const runtime = "nodejs";
// Match the runtime's configurable 30-minute ceiling. The 35-minute rolling
// command lease remains the safety buffer above this request lifetime.
export const maxDuration = 1800;

const CONVERSATION_ID = /^[a-zA-Z0-9_-]{1,80}$/;
const AGENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
// Only providers the Model Gateway can actually route (its
// PERSONAL_PROVIDER_UPSTREAMS set, OpenAI-wire) may carry a per-session
// model; google is stored-but-unrouted and would fail at the upstream.
// Keep in sync with model_routing_sync.py's NOT_YET_WIRED.
const WIRED_PROVIDERS = new Set(["deepseek", "openai", "anthropic", "openrouter"]);

async function resolveAllowedModel(input: {
  identity: Awaited<ReturnType<typeof requireDashboardIdentity>>;
  model: string;
  provider: string;
  workspaceMode: "company" | "personal";
}): Promise<{ ok: boolean; error?: string }> {
  // Company-paid models run in both workspaces: the Model Gateway routes
  // openai-codex/* from personal runtimes to the Company Codex upstream
  // (company-paid and audited), stripping the routing prefix before
  // forwarding. BYOK models stay personal-workspace-only — a personal key
  // must never power company traffic.
  if (CHAT_COMPANY_MODEL_IDS.has(input.model)) {
    return { ok: true };
  }
  if (input.workspaceMode !== "personal") {
    return { ok: false, error: "That model isn't available in the company workspace." };
  }
  if (!input.provider || !WIRED_PROVIDERS.has(input.provider)) {
    return { ok: false, error: "Bring-your-own-key routing isn't available for that provider yet." };
  }
  const supabase = await createClient();
  const { data } = await supabase
    .from("model_connections")
    .select("id")
    .eq("organization_id", input.identity.organizationId)
    .eq("user_id", input.identity.userId)
    .eq("provider", input.provider)
    .eq("status", "connected")
    .limit(1)
    .maybeSingle();
  if (!data) return { ok: false, error: "Connect that provider in Connectors first." };
  return { ok: true };
}

async function resolveDefaultChatModel(
  identity: Awaited<ReturnType<typeof requireDashboardIdentity>>,
  workspaceMode: "company" | "personal",
): Promise<{ model: string; provider?: string }> {
  // Auto must never leave the model to the runtime's own default: fresh
  // runtimes can carry a stale/broken default (e.g. a DeepSeek id on a
  // company-paid route) that 400s at the Codex upstream. Resolve the
  // workspace default here and send it explicitly on every turn.
  if (workspaceMode === "company") {
    return { model: CHAT_COMPANY_MODELS[0].id };
  }
  const supabase = await createClient();
  const { data: preference } = await supabase
    .from("workspace_model_preferences")
    .select("model_source,personal_model_connection_id")
    .eq("organization_id", identity.organizationId)
    .eq("user_id", identity.userId)
    .eq("workspace_mode", "personal")
    .maybeSingle();
  if (
    preference &&
    preference.model_source === "personal" &&
    typeof preference.personal_model_connection_id === "string"
  ) {
    const { data: connection } = await supabase
      .from("model_connections")
      .select("provider,default_model")
      .eq("id", preference.personal_model_connection_id)
      .eq("organization_id", identity.organizationId)
      .eq("user_id", identity.userId)
      .eq("status", "connected")
      .maybeSingle();
    if (
      connection &&
      typeof connection.default_model === "string" &&
      connection.default_model.trim() &&
      typeof connection.provider === "string" &&
      WIRED_PROVIDERS.has(connection.provider)
    ) {
      return { model: connection.default_model.trim(), provider: connection.provider };
    }
  }
  return { model: CHAT_COMPANY_MODELS[0].id };
}

export async function POST(request: Request) {
  try {
    const identity = await requireDashboardIdentity();
    if (crossOriginBlocked(request)) {
      return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    }
    if (!rateLimit(`chat:${identity.userId}`, { limit: 30, windowSeconds: 60 })) {
      // Rendered honestly by the composer's error bubble.
      return NextResponse.json({ error: "Saad needs a breather — try again in a moment." }, { status: 429 });
    }
    const rawBody = await request.json();
    if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
      return NextResponse.json({ error: "Request body must be a JSON object." }, { status: 400 });
    }
    const body = rawBody as {
      agentId?: unknown;
      attachments?: unknown;
      commandId?: unknown;
      conversationId?: unknown;
      goalMode?: unknown;
      message?: unknown;
      model?: unknown;
      provider?: unknown;
      recoveryPrincipal?: unknown;
      title?: unknown;
      workspaceMode?: unknown;
    };
    if (body.recoveryPrincipal !== chatRecoveryPrincipal(identity)) {
      return NextResponse.json(
        { error: "Your signed-in account or organization changed. Reload before sending.", state: "identity_changed" },
        { status: 409 },
      );
    }
    const message = typeof body.message === "string" ? body.message.trim() : "";
    const commandId = body.commandId;
    const model = typeof body.model === "string" ? body.model.trim() : "";
    const provider = typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "";
    const attachments = parseImageAttachments(body.attachments);
    const messageContent = buildRuntimeChatMessage(message, attachments);
    const goalMode = body.goalMode === true;
    if (body.workspaceMode !== "company" && body.workspaceMode !== "personal") {
      return NextResponse.json({ error: "A valid workspace is required." }, { status: 400 });
    }
    const workspaceMode: RuntimeWorkspaceMode = body.workspaceMode;
    // Auto resolves to the workspace default here so the runtime never falls
    // back to its own (possibly stale) config default.
    const defaultModel = await resolveDefaultChatModel(identity, workspaceMode);
    const resolvedModel = model || defaultModel.model;
    const resolvedProvider = model ? provider : defaultModel.provider ?? "";
    if (body.conversationId !== undefined && (
      typeof body.conversationId !== "string" || !CONVERSATION_ID.test(body.conversationId)
    )) {
      return NextResponse.json({ error: "A valid conversation is required." }, { status: 400 });
    }
    const conversationId = typeof body.conversationId === "string" ? body.conversationId : randomUUID();

    if ((!message && attachments.length === 0) || message.length > 20_000) {
      return NextResponse.json(
        { error: "Message must contain between 1 and 20,000 characters." },
        { status: 400 },
      );
    }
    if (!isChatCommandId(commandId)) {
      return NextResponse.json({ error: "A valid chat command id is required." }, { status: 400 });
    }
    if (model) {
      if (!isValidModelId(model) || model.length > 128) {
        return NextResponse.json({ error: "Choose a valid model id." }, { status: 400 });
      }
      const allowed = await resolveAllowedModel({ identity, model, provider, workspaceMode });
      if (!allowed.ok) {
        return NextResponse.json({ error: allowed.error }, { status: 403 });
      }
    } else if (provider) {
      return NextResponse.json({ error: "Choose a model with that provider." }, { status: 400 });
    }

    // Supabase authorizes only the opaque runtime_id. The chat body never goes
    // there: it streams over loopback to the exact Docker target on this host.
    // A session is titled once, from its first turn. Surfaces that open a
    // conversation with an instruction to Hermes ("/create-agent") name it
    // themselves so their history reads as conversations rather than commands.
    const title = typeof body.title === "string" ? body.title.trim().slice(0, 72) : "";
    const resolvedTitle = title || message || "Image conversation";

    // With an agentId the turn goes to that agent's own profile — its session
    // store, memory, and SOUL — instead of the workspace default (My Saad).
    if (body.agentId !== undefined && (
      typeof body.agentId !== "string" || !AGENT_ID.test(body.agentId)
    )) {
      return NextResponse.json({ error: "A valid Agent is required." }, { status: 400 });
    }
    const agentId = typeof body.agentId === "string" ? body.agentId : null;
    const agentInstructions = await resolveAgentChatInstructions({
      agentId: agentId ?? undefined,
      conversationId,
      identity,
      workspaceMode,
    });
    const resolvedTarget = agentId
      ? await resolveAuthorizedAgentTarget(identity, agentId)
      : await resolveAuthorizedRuntime(identity, workspaceMode);
    if (agentId && (!("profile" in resolvedTarget) || !resolvedTarget.profile)) {
      return NextResponse.json(
        { error: "This Agent does not have a direct execution profile. Use its via-Saad conversation instead." },
        { status: 409 },
      );
    }
    const { runtimeId, target } = resolvedTarget;
    const runtimeProfile = target.profile ?? null;
    const sessionId = runtimeSessionId(identity, workspaceMode, conversationId);
    const targetScopeHash = chatTargetScopeDigest(
      agentId
        ? `agent:${agentId}`
        : `workspace:${workspaceMode}`,
    );
    const commandDigest = chatCommandDigest({
      attachments,
      message,
      // "Auto" is the command payload the person chose. Hashing a mutable
      // resolved default would make a lost-request SAME-ID retry conflict just
      // because an admin changed the workspace default in between.
      model: model || "auto",
      provider,
      sessionId,
      targetScopeHash,
      title: resolvedTitle,
      goalMode,
    });
    // Validate server-only transition authority before claiming. If this is
    // misconfigured, no accepted row is left behind to block the session.
    const commandAdmin = createAdminClient();
    const { data: claimData, error: claimError } = await commandAdmin.rpc(
      "claim_runtime_chat_command",
      {
        target_command_id: commandId,
        target_user_id: identity.userId,
        target_payload_hash: commandDigest,
        target_runtime_id: runtimeId,
        target_runtime_profile: runtimeProfile,
        target_scope_digest: targetScopeHash,
        target_session_hash: chatSessionDigest(sessionId),
        target_execution_mode: goalMode ? "goal" : "chat",
        target_workspace_mode: workspaceMode,
      },
    );
    if (claimError) {
      const conflict = ["55P03", "22023", "23505"].includes(claimError.code ?? "");
      const forbidden = claimError.code === "42501";
      return NextResponse.json(
        {
          error: forbidden
            ? "You no longer have access to this Saad workspace. Nothing was started."
            : conflict
            ? claimError.message
            : "Saad's command ledger is unavailable. Nothing was started; please retry.",
        },
        { status: forbidden ? 403 : conflict ? 409 : 503 },
      );
    }
    const claim = parseChatCommandClaim(claimData);

    async function transition(
      state: RuntimeChatCommandState,
      options: {
        actorType?: "system" | "user";
        assistantMessageId?: string | null;
        attempts?: number;
        reason?: string;
        runtimeRunId?: string | null;
      } = {},
    ) {
      const attempts = Math.max(1, Math.min(options.attempts ?? 1, 3));
      let lastCode = "unknown";
      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        const { error } = await commandAdmin.rpc("transition_runtime_chat_command", {
          target_actor_type: options.actorType ?? "system",
          target_assistant_message_id: options.assistantMessageId ?? null,
          target_command_id: commandId,
          target_reason: options.reason ?? null,
          target_runtime_run_id: options.runtimeRunId ?? null,
          target_state: state,
          target_user_id: identity.userId,
        });
        if (!error) return;
        lastCode = error.code ?? "unknown";
        if (attempt < attempts) {
          await new Promise((resolve) => setTimeout(resolve, attempt * 100));
        }
      }
      throw new Error(`chat_command_transition_failed:${lastCode}`);
    }

    if (claim.disposition === "blocked") {
      return NextResponse.json(
        {
          blockingCommandId: claim.blockingCommandId,
          error: "A previous command has an uncertain outcome. Inspect its external effects and acknowledge it before continuing.",
          state: "uncertain",
        },
        { status: 409, headers: { "X-Hermes-Command-Id": commandId } },
      );
    }

    if (claim.disposition === "reused") {
      if (
        claim.state === "succeeded" &&
        claim.assistantMessageId &&
        claim.runtimeId === runtimeId &&
        claim.runtimeProfile === runtimeProfile
      ) {
        try {
          const history = await getRuntimeConversationMessages({
            conversationId,
            identity,
            target,
            workspaceMode,
          });
          const answer = history.find((entry) =>
            entry.role === "assistant" && entry.id === claim.assistantMessageId
          )?.content;
          if (answer) {
            const replay = `event: assistant.completed\ndata: ${JSON.stringify({
              content: answer,
              persisted_message_id: claim.assistantMessageId,
            })}\n\n`;
            return new Response(replay, {
              headers: {
                "Cache-Control": "private, no-cache, no-store",
                "Content-Type": "text/event-stream; charset=utf-8",
                "X-Hermes-Command-Id": commandId,
                "X-Hermes-Command-Replayed": "true",
                "X-Hermes-Conversation-Id": conversationId,
              },
            });
          }
        } catch (error) {
          // The command ledger already proves this id executed. A missing or
          // reprovisioned transcript must never escape as HTTP 404, which the
          // browser would otherwise interpret as "not admitted" and retry.
          if (!(error instanceof HermesRuntimeError)) throw error;
        }
      }
      return NextResponse.json(
        {
          error: claim.state === "running" || claim.state === "accepted" || claim.state === "stopping"
            ? "Saad is already working on this exact request. Reopen the conversation to follow it."
            : "This request ended without a safely replayable result. Send a new message only after checking what changed.",
          state: claim.state,
        },
        { status: 409, headers: { "X-Hermes-Command-Id": commandId } },
      );
    }

    const runtimeController = new AbortController();
    let runtimeStopRequested = false;
    let runtimeStopAcknowledged = false;
    let runtimeStopToolActivity = false;
    let controlledRuntimeRunId: string | null = null;
    let resolveRuntimeCompletion!: (completion: ChatCommandCompletion) => void;
    let completionSettled = false;
    const runtimeFinished = new Promise<ChatCommandCompletion>((resolve) => {
      resolveRuntimeCompletion = resolve;
    });
    function completeRuntime(completion: ChatCommandCompletion) {
      if (completionSettled) return;
      completionSettled = true;
      resolveRuntimeCompletion(completion);
    }
    const unregisterRuntime = activeChatCommands.register(
      chatCommandRegistryKey(identity.userId, commandId),
      runtimeController,
      runtimeFinished,
    );
    // Close the DB-claim → process-registry race before any runtime request.
    // If Stop/detach already moved `accepted` to a terminal barrier, this CAS-
    // like state transition fails and the agent is never started.
    try {
      await transition("running", { reason: "hub_owner_registered" });
    } catch {
      completeRuntime({ outcome: "uncertain", persisted: false });
      runtimeController.abort("admission_ownership_lost");
      unregisterRuntime();
      throw new RuntimeRoutingError(
        "This command lost its admission ownership before execution. Check its status before retrying.",
        503,
      );
    }
    const heartbeat = setInterval(() => {
      void transition(runtimeStopRequested ? "stopping" : "running", { reason: "heartbeat" }).catch((error) => {
        console.error("chat_command_heartbeat_failed", {
          commandId,
          message: error instanceof Error ? error.message : "unknown",
        });
      });
    }, 60_000);
    let response: Response;
    try {
      response = await streamRuntimeChat({
        instructions: [agentInstructions, goalMode ? boundedGoalInstructions() : undefined].filter(Boolean).join("\n\n") || undefined,
        message: messageContent,
        sessionId,
        sessionKey: agentId
          ? `${identity.userId}:agent:${agentId}`
          : `${identity.userId}:${workspaceMode}`,
        signal: runtimeController.signal,
        target,
        title: resolvedTitle,
        model: resolvedModel,
        ...(resolvedProvider ? { provider: resolvedProvider } : {}),
      });
      if (!response.body) throw new Error("Runtime returned an empty chat stream.");
      controlledRuntimeRunId = runtimeRunControlId(response);
      await transition("running", {
        reason: controlledRuntimeRunId ? "runtime_run_registered" : "runtime_stream_started",
        runtimeRunId: controlledRuntimeRunId,
      });
      if (controlledRuntimeRunId) {
        const attached = activeChatCommands.attachRuntimeControl(
          chatCommandRegistryKey(identity.userId, commandId),
          runtimeController,
          {
            runId: controlledRuntimeRunId,
            stop: async () => {
              runtimeStopRequested = true;
              const result = await stopRuntimeChatRun({
                runId: controlledRuntimeRunId!,
                target,
              });
              runtimeStopToolActivity ||= result.toolActivity;
              if (result.status === "cancelled") runtimeStopAcknowledged = true;
              return result;
            },
          },
        );
        if (!attached) throw new Error("Runtime command ownership was lost before control registration.");
      }
    } catch (error) {
      clearInterval(heartbeat);
      // Ownership was already promoted to `running` before the first runtime
      // byte. Session creation or a lost response can have raced with an agent
      // start, so every subsequent startup failure is effect-ambiguous.
      const startupOutcome: RuntimeChatCommandState = "uncertain";
      let persisted = false;
      try {
        await transition(startupOutcome, {
          attempts: 3,
          reason: "startup_outcome_uncertain",
        });
        persisted = true;
      } catch (transitionError) {
        console.error("chat_command_terminal_transition_failed", {
          commandId,
          message: transitionError instanceof Error ? transitionError.message : "unknown",
          outcome: startupOutcome,
        });
      } finally {
        completeRuntime({ outcome: startupOutcome, persisted });
        runtimeController.abort("startup_failed");
        unregisterRuntime();
      }
      throw error;
    }

    const trackedBody = wrapTrackedRuntimeStream(response.body, async (outcome, metadata) => {
      const runtimeCancellationProven = Boolean(controlledRuntimeRunId) &&
        runtimeStopRequested &&
        (runtimeStopAcknowledged || metadata.runtimeCancellationEvent);
      const runtimeToolActivity = runtimeStopToolActivity || metadata.runtimeToolActivity;
      const cancellationWithoutObservedTools = acknowledgedCancellationHasNoObservedEffects({
        runtimeCancellationProven,
        runtimeToolActivity: runtimeStopToolActivity,
        streamToolActivity: metadata.runtimeToolActivity,
      });
      let terminalOutcome = outcome === "uncertain" && cancellationWithoutObservedTools
        ? "cancelled"
        : outcome;
      const assistantMessageId = metadata.persistedAssistantMessageId;
      if ((terminalOutcome === "succeeded" || terminalOutcome === "blocked") && !assistantMessageId) {
        terminalOutcome = "uncertain";
      }
      let persisted = false;
      try {
        await transition(terminalOutcome, {
          actorType: terminalOutcome === "cancelled" && runtimeCancellationProven
            ? "user"
            : "system",
          assistantMessageId,
          attempts: 3,
          reason: terminalOutcome === "cancelled"
            ? "user_stop"
            : runtimeCancellationProven && runtimeToolActivity
              ? "external_effects_possible_after_stop"
            : terminalOutcome === "uncertain" && outcome !== "uncertain"
              ? "assistant_pointer_unavailable"
              : terminalOutcome === "uncertain" ? "stream_ended_without_terminal_proof" : "runtime_terminal_event",
          runtimeRunId: controlledRuntimeRunId ?? metadata.runtimeRunId,
        });
        persisted = true;
      } finally {
        completeRuntime({ outcome: terminalOutcome, persisted, executorStopped: runtimeCancellationProven });
        clearInterval(heartbeat);
        unregisterRuntime();
      }
    }, { goalMode, beforeForward: createApprovalStreamSync(reference => syncWorkerApproval(runtimeId, reference)) });
    return new Response(trackedBody, {
      headers: {
        "Cache-Control": "private, no-cache, no-store",
        "Content-Type": "text/event-stream; charset=utf-8",
        "X-Accel-Buffering": "no",
        "X-Hermes-Command-Id": commandId,
        "X-Hermes-Conversation-Id": conversationId,
      },
      status: 200,
    });
  } catch (error) {
    if (
      error instanceof DashboardAuthError ||
      error instanceof RuntimeRoutingError ||
      error instanceof HermesRuntimeError ||
      error instanceof InvalidChatAttachmentError
    ) {
      return NextResponse.json(
        { error: error.message },
        { status: error instanceof InvalidChatAttachmentError ? 400 : error.status },
      );
    }
    if (error instanceof SyntaxError) {
      return NextResponse.json({ error: "Request body must be valid JSON." }, { status: 400 });
    }
    return NextResponse.json({ error: "Saad could not start this run." }, { status: 502 });
  }
}
