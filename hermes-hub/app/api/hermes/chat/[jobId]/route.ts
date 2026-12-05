import { NextResponse } from "next/server";
import { activeChatCommands } from "@/lib/hermes/chat-command-registry";
import {
  chatCommandRegistryKey,
  chatSessionDigest,
  chatTargetScopeDigest,
  goalTerminalStatus,
  isChatCommandId,
  runtimeStopAcknowledgment,
  stripGoalTerminalStatus,
  type RuntimeChatCommandState,
} from "@/lib/hermes/chat-command";
import {
  DashboardAuthError,
  requireDashboardIdentity,
} from "@/lib/hermes/dashboard-identity";
import {
  getRuntimeChatRunStatus,
  getRuntimeConversationMessages,
  HermesRuntimeError,
  runtimeSessionId,
  steerRuntimeChatRun,
  stopRuntimeChatRun,
} from "@/lib/hermes/runtime-client";
import {
  resolveAuthorizedAgentTarget,
  resolveAuthorizedRuntime,
  RuntimeRoutingError,
} from "@/lib/hermes/runtime-target";
import { crossOriginBlocked } from "@/lib/hermes/rate-limit";
import { chatRecoveryPrincipal } from "@/lib/hermes/chat-recovery-principal";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";

const CONVERSATION_ID = /^[a-zA-Z0-9_-]{1,80}$/;
const AGENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STOP_CONFIRM_TIMEOUT_MS = 10_000;

type CommandRow = {
  assistant_message_id: string | null;
  completed_at: string | null;
  execution_mode: "chat" | "goal";
  lease_expires_at: string;
  runtime_id: string;
  runtime_profile: string | null;
  runtime_run_id: string | null;
  reviewed_at: string | null;
  state: RuntimeChatCommandState;
};

function matchesExecutionSnapshot(
  command: CommandRow,
  resolved: { runtimeId: string; target: { profile?: string } },
): boolean {
  return resolved.runtimeId === command.runtime_id &&
    (resolved.target.profile ?? null) === command.runtime_profile;
}

async function resolveCommandContext(request: Request, commandId: string) {
  const identity = await requireDashboardIdentity();
  const url = new URL(request.url);
  const conversationId = url.searchParams.get("conversation") ?? "";
  const requestedWorkspace = url.searchParams.get("workspace");
  const requestedPrincipal = url.searchParams.get("principal");
  const agentId = url.searchParams.get("agent");
  if (!CONVERSATION_ID.test(conversationId)) {
    throw new RuntimeRoutingError("A valid conversation is required.", 400);
  }
  if (requestedWorkspace !== "company" && requestedWorkspace !== "personal") {
    throw new RuntimeRoutingError("A valid workspace is required.", 400);
  }
  const workspaceMode: "company" | "personal" = requestedWorkspace;
  if (requestedPrincipal !== chatRecoveryPrincipal(identity)) {
    throw new RuntimeRoutingError("Your signed-in account or organization changed. Reload before continuing.", 409);
  }
  if (agentId && !AGENT_ID.test(agentId)) {
    throw new RuntimeRoutingError("A valid Agent is required.", 400);
  }
  const sessionId = runtimeSessionId(identity, workspaceMode, conversationId);
  const targetScopeHash = chatTargetScopeDigest(
    agentId
      ? `agent:${agentId}`
      : `workspace:${workspaceMode}`,
  );
  const commandAdmin = createAdminClient();
  const { error: reconcileError } = await commandAdmin.rpc("reconcile_runtime_chat_command", {
    target_command_id: commandId,
    target_user_id: identity.userId,
  });
  if (reconcileError && reconcileError.code !== "P0002") {
    throw new RuntimeRoutingError("Chat command reconciliation failed.", 503);
  }
  const supabase = await createClient();
  const { data, error } = await supabase
    .from("runtime_chat_commands")
    .select("state,runtime_id,runtime_profile,runtime_run_id,assistant_message_id,lease_expires_at,completed_at,execution_mode,reviewed_at")
    .eq("command_id", commandId)
    .eq("target_scope_hash", targetScopeHash)
    .eq("session_hash", chatSessionDigest(sessionId))
    .maybeSingle();
  if (error) throw new RuntimeRoutingError("Chat command status is unavailable.", 503);
  if (!data) throw new RuntimeRoutingError("Chat command was not found.", 404);
  return {
    agentId,
    command: { ...data } as CommandRow,
    conversationId,
    identity,
    workspaceMode,
  };
}

async function reconcileCommandFromRuntime(input: {
  agentId: string | null;
  command: CommandRow;
  commandId: string;
  identity: Awaited<ReturnType<typeof requireDashboardIdentity>>;
  workspaceMode: "company" | "personal";
}): Promise<CommandRow> {
  const active = input.command.state === "accepted" ||
    input.command.state === "running" ||
    input.command.state === "stopping";
  if (!active || !input.command.runtime_run_id) return input.command;

  try {
    const resolved = input.agentId
      ? await resolveAuthorizedAgentTarget(input.identity, input.agentId)
      : await resolveAuthorizedRuntime(input.identity, input.workspaceMode);
    // runtime_id is an immutable execution snapshot. A replacement runtime may
    // reuse both a run id and a numeric SessionDB message id, so current
    // logical routing must never be used to reconcile an older command.
    if (!matchesExecutionSnapshot(input.command, resolved)) return input.command;
    const snapshot = await getRuntimeChatRunStatus({
      runId: input.command.runtime_run_id,
      target: resolved.target,
    });

    let nextState: RuntimeChatCommandState | null = null;
    let assistantMessageId: string | null = null;
    let reason = `runtime_status_${snapshot.status}`;
    if (snapshot.status === "queued") {
      return input.command;
    }
    if (
      snapshot.status === "running" ||
      snapshot.status === "waiting_for_approval" ||
      snapshot.status === "finalizing"
    ) {
      nextState = input.command.state === "stopping" ? "stopping" : "running";
      reason = snapshot.status === "finalizing"
        ? "runtime_status_finalizing"
        : "runtime_status_heartbeat";
    } else if (snapshot.status === "stopping") {
      nextState = "stopping";
      reason = "runtime_stop_reconciled";
    } else if (snapshot.status === "completed") {
      assistantMessageId = snapshot.persistedMessageId;
      if (!assistantMessageId || !snapshot.output) {
        nextState = "uncertain";
        assistantMessageId = null;
        reason = "runtime_terminal_pointer_unavailable";
      } else if (input.command.execution_mode === "goal") {
        const goalStatus = goalTerminalStatus(snapshot.output);
        nextState = goalStatus === "complete"
          ? "succeeded"
          : goalStatus === "blocked" ? "blocked" : "uncertain";
        if (nextState === "uncertain") {
          assistantMessageId = null;
          reason = "runtime_goal_status_unavailable";
        }
      } else {
        nextState = "succeeded";
      }
    } else if (snapshot.status === "cancelled") {
      nextState = snapshot.toolActivity ? "uncertain" : "cancelled";
      reason = snapshot.toolActivity
        ? "external_effects_possible_after_stop"
        : "runtime_cancelled_without_observed_tools";
    } else if (snapshot.status === "failed") {
      nextState = "uncertain";
      reason = "runtime_failed_after_start";
    }
    if (!nextState) return input.command;

    const { error } = await createAdminClient().rpc("transition_runtime_chat_command", {
      target_actor_type: "system",
      target_assistant_message_id: assistantMessageId,
      target_command_id: input.commandId,
      target_reason: reason,
      target_runtime_run_id: input.command.runtime_run_id,
      target_state: nextState,
      target_user_id: input.identity.userId,
    });
    if (error) {
      console.error("chat_command_runtime_reconcile_failed", {
        commandId: input.commandId,
        code: error.code ?? "unknown",
        runtimeState: snapshot.status,
      });
      return input.command;
    }
    return {
      ...input.command,
      assistant_message_id: assistantMessageId,
      state: nextState,
    };
  } catch (error) {
    // Runtime status is an acceleration path after a Hub restart. The DB lease
    // remains the fail-closed fallback when the runtime is unreachable.
    if (!(error instanceof HermesRuntimeError) && !(error instanceof RuntimeRoutingError)) {
      console.error("chat_command_runtime_reconcile_failed", {
        commandId: input.commandId,
        message: error instanceof Error ? error.message : "unknown",
      });
    }
    return input.command;
  }
}

export async function GET(
  request: Request,
  context: { params: Promise<{ jobId: string }> },
) {
  try {
    const { jobId } = await context.params;
    if (!isChatCommandId(jobId)) {
      return NextResponse.json({ error: "Invalid chat command id." }, { status: 400 });
    }
    const { agentId, command: storedCommand, conversationId, identity, workspaceMode } =
      await resolveCommandContext(request, jobId);
    const command = await reconcileCommandFromRuntime({
      agentId,
      command: storedCommand,
      commandId: jobId,
      identity,
      workspaceMode,
    });
    let answer: string | undefined;
    if (
      (command.state === "succeeded" || command.state === "blocked") &&
      command.assistant_message_id
    ) {
      try {
        const resolved = agentId
          ? await resolveAuthorizedAgentTarget(identity, agentId)
          : await resolveAuthorizedRuntime(identity, workspaceMode);
        if (matchesExecutionSnapshot(command, resolved)) {
          const messages = await getRuntimeConversationMessages({
            conversationId,
            identity,
            target: resolved.target,
            workspaceMode,
          });
          answer = messages.find((message) =>
            message.role === "assistant" && message.id === command.assistant_message_id
          )?.content;
          if (answer) answer = stripGoalTerminalStatus(answer);
        }
      } catch (error) {
        // The immutable ledger is authoritative even if the runtime/session was
        // reprovisioned or its transcript is temporarily unavailable. Never
        // turn a known executed command into a 404 "not admitted" signal.
        if (!(error instanceof HermesRuntimeError) && !(error instanceof RuntimeRoutingError)) throw error;
      }
    }
    return NextResponse.json(
      {
        answer,
        ...(command.assistant_message_id ? { assistantMessageId: command.assistant_message_id } : {}),
        commandId: jobId,
        reviewed: Boolean(command.reviewed_at),
        state: command.state,
      },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (error) {
    if (
      error instanceof DashboardAuthError ||
      error instanceof RuntimeRoutingError ||
      error instanceof HermesRuntimeError
    ) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Chat command status is unavailable." }, { status: 502 });
  }
}

export async function DELETE(
  request: Request,
  context: { params: Promise<{ jobId: string }> },
) {
  try {
    const { jobId } = await context.params;
    if (!isChatCommandId(jobId)) {
      return NextResponse.json({ error: "Invalid chat command id." }, { status: 400 });
    }
    if (crossOriginBlocked(request)) {
      return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    }
    const { agentId, command, identity, workspaceMode } = await resolveCommandContext(request, jobId);
    const registryKey = chatCommandRegistryKey(identity.userId, jobId);
    const liveCommand = activeChatCommands.get(registryKey);
    const isActiveState = command.state === "accepted" ||
      command.state === "running" ||
      command.state === "stopping";
    const hasDetachedRuntimeControl = typeof command.runtime_run_id === "string" &&
      (isActiveState || command.state === "uncertain");
    if (!isActiveState && !(command.state === "uncertain" && (liveCommand || hasDetachedRuntimeControl))) {
      return NextResponse.json(
        { error: "This chat command is no longer running.", state: command.state },
        { status: 409 },
      );
    }
    const commandAdmin = createAdminClient();
    async function transition(state: RuntimeChatCommandState, reason: string) {
      return commandAdmin.rpc("transition_runtime_chat_command", {
        target_actor_type: "system",
        target_assistant_message_id: null,
        target_command_id: jobId,
        target_reason: reason,
        target_runtime_run_id: liveCommand?.runtimeControl?.runId ?? command.runtime_run_id,
        target_state: state,
        target_user_id: identity.userId,
      });
    }
    if (!liveCommand?.finished && command.runtime_run_id) {
      const alreadyUncertain = command.state === "uncertain";
      if (!alreadyUncertain && command.state !== "stopping") {
        const { error: stoppingError } = await transition("stopping", "user_stop_requested_after_hub_restart");
        if (stoppingError) {
          return NextResponse.json(
            { error: "Stop was not sent because the command barrier could not be reserved." },
            { status: 503 },
          );
        }
      }
      try {
        const resolved = agentId
          ? await resolveAuthorizedAgentTarget(identity, agentId)
          : await resolveAuthorizedRuntime(identity, workspaceMode);
        if (!matchesExecutionSnapshot(command, resolved)) {
          throw new Error("The command's execution runtime has been replaced.");
        }
        const stopped = await stopRuntimeChatRun({
          runId: command.runtime_run_id,
          target: resolved.target,
        });
        if (stopped.status === "stopping") {
          return NextResponse.json(
            alreadyUncertain
              ? { error: "The uncertain run is still stopping.", state: "uncertain" }
              : { error: "Stop was accepted and the runtime is still unwinding.", state: "stopping" },
            { status: alreadyUncertain ? 409 : 202 },
          );
        }
        const snapshot = await getRuntimeChatRunStatus({
          runId: command.runtime_run_id,
          target: resolved.target,
        });
        if (alreadyUncertain) {
          return NextResponse.json(
            { error: "The detached run's earlier effects still require review.", state: "uncertain", ...runtimeStopAcknowledgment(snapshot) },
            { status: 409 },
          );
        }
        if (snapshot.status === "cancelled") {
          const outcome: RuntimeChatCommandState = snapshot.toolActivity ? "uncertain" : "cancelled";
          const { error } = await transition(
            outcome,
            snapshot.toolActivity
              ? "external_effects_possible_after_stop"
              : "runtime_stop_confirmed_after_hub_restart",
          );
          if (error) {
            return NextResponse.json(
              { error: "The runtime stopped, but its ledger state could not be confirmed.", ...runtimeStopAcknowledgment(snapshot) },
              { status: 502 },
            );
          }
          return NextResponse.json(
            outcome === "cancelled"
              ? { commandId: jobId, state: outcome, ...runtimeStopAcknowledgment(snapshot) }
              : { error: "The run stopped after tool activity. Check its effects before continuing.", state: outcome, ...runtimeStopAcknowledgment(snapshot) },
            { status: outcome === "cancelled" ? 200 : 409 },
          );
        }
        const reconciled = await reconcileCommandFromRuntime({
          agentId,
          command: { ...command, state: "stopping" },
          commandId: jobId,
          identity,
          workspaceMode,
        });
        return NextResponse.json(
          { error: "This command reached a terminal state before Stop was confirmed.", state: reconciled.state },
          { status: reconciled.state === "stopping" ? 202 : 409 },
        );
      } catch {
        if (!alreadyUncertain) {
          const { error } = await transition("uncertain", "runtime_stop_ack_unavailable_after_hub_restart");
          if (!error) {
            return NextResponse.json(
              { error: "The runtime Stop acknowledgment was unavailable. The outcome remains uncertain.", state: "uncertain" },
              { status: 409 },
            );
          }
        }
        return NextResponse.json(
          { error: "The detached runtime Stop acknowledgment was unavailable." },
          { status: 502 },
        );
      }
    }
    if (!liveCommand?.finished) {
      const { error: transitionError } = await transition("uncertain", "hub_process_detached");
      if (transitionError) {
        return NextResponse.json(
          { error: "The live run is detached and its ledger could not be reconciled." },
          { status: 503 },
        );
      }
      return NextResponse.json(
        {
          error: "The live run is no longer attached to this Hub process. Its outcome is uncertain.",
          state: "uncertain",
        },
        { status: 409 },
      );
    }
    if (!liveCommand.runtimeControl) {
      const { error: transitionError } = await transition("uncertain", "runtime_stop_control_unavailable");
      liveCommand.controller.abort("stop_unconfirmed");
      if (transitionError) {
        return NextResponse.json(
          { error: "This runtime cannot prove Stop and the safety barrier could not be persisted." },
          { status: 503 },
        );
      }
      return NextResponse.json(
        {
          error: "This runtime cannot acknowledge a hard Stop. The outcome remains uncertain.",
          state: "uncertain",
        },
        { status: 409 },
      );
    }

    const alreadyUncertain = command.state === "uncertain";
    if (!alreadyUncertain && command.state !== "stopping") {
      const { error: stoppingError } = await transition("stopping", "user_stop_requested");
      if (stoppingError) {
        return NextResponse.json(
          { error: "Stop was not sent because the command barrier could not be reserved." },
          { status: 503 },
        );
      }
    }

    let stopResult: Awaited<ReturnType<typeof liveCommand.runtimeControl.stop>>;
    try {
      stopResult = await liveCommand.runtimeControl.stop();
    } catch {
      if (!alreadyUncertain) {
        const { error: uncertainError } = await transition("uncertain", "runtime_stop_ack_unavailable");
        liveCommand.controller.abort("stop_unconfirmed");
        if (!uncertainError) {
          return NextResponse.json(
            { error: "The runtime Stop acknowledgment was lost. The outcome remains uncertain.", state: "uncertain" },
            { status: 409 },
          );
        }
      }
      return NextResponse.json(
        { error: "The runtime Stop acknowledgment was unavailable." },
        { status: 502 },
      );
    }

    if (stopResult.status === "stopping") {
      return NextResponse.json(
        alreadyUncertain
          ? { error: "The uncertain run is still stopping.", state: "uncertain" }
          : { error: "Stop was accepted and the runtime is still unwinding.", state: "stopping" },
        { status: alreadyUncertain ? 409 : 202 },
      );
    }
    if (stopResult.status === "cancelled") {
      // The runtime status becomes cancelled only after its executor exits. It
      // is now safe to detach a stuck transport and let the ledger finalizer
      // commit cancelled from this acknowledged fact.
      liveCommand.controller.abort("runtime_stop_acknowledged");
    }
    const completion = await Promise.race([
      liveCommand.finished,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), STOP_CONFIRM_TIMEOUT_MS)),
    ]);
    const stopAcknowledgment = runtimeStopAcknowledgment(stopResult, completion);
    if (alreadyUncertain) {
      return NextResponse.json(
        { error: "The live run's earlier effects still require review.", state: "uncertain", ...stopAcknowledgment },
        { status: 409 },
      );
    }
    if (!completion) {
      return NextResponse.json(
        { error: "Stop is still being reconciled.", state: "stopping", ...stopAcknowledgment },
        { status: 202 },
      );
    }
    if (!completion.persisted) {
      return NextResponse.json(
        { error: "Stop reached the runtime, but its final ledger state was not confirmed.", ...stopAcknowledgment },
        { status: 502 },
      );
    }
    if (completion.outcome !== "cancelled") {
      return NextResponse.json(
        { error: "The command's final outcome still requires review.", state: completion.outcome, ...stopAcknowledgment },
        { status: 409 },
      );
    }
    return NextResponse.json({ commandId: jobId, state: completion.outcome, ...stopAcknowledgment });
  } catch (error) {
    if (error instanceof DashboardAuthError || error instanceof RuntimeRoutingError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "Saad could not stop this command." }, { status: 502 });
  }
}

/**
 * Steer: hand the running agent a note it reads at its next step, without
 * stopping it. Upstream queues the text and appends it to the next tool result
 * at an iteration boundary, so an in-flight tool is never cut. Steer needs no
 * barrier: nothing external happens because of it, and a miss (the run
 * finished first) is a 409 the user can simply retry as a new turn. It rides
 * the same durable run id Stop uses, so it works whether or not this Hub
 * process still holds the live stream.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ jobId: string }> },
) {
  try {
    const { jobId } = await context.params;
    if (!isChatCommandId(jobId)) {
      return NextResponse.json({ error: "Invalid chat command id." }, { status: 400 });
    }
    if (crossOriginBlocked(request)) {
      return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    }
    const body = await request.json().catch(() => null) as { text?: unknown } | null;
    const text = typeof body?.text === "string" ? body.text.trim() : "";
    if (!text) {
      return NextResponse.json({ error: "Steer text is required." }, { status: 400 });
    }
    if (text.length > 4_000) {
      return NextResponse.json({ error: "Steer notes can be at most 4,000 characters." }, { status: 400 });
    }
    const { agentId, command, identity, workspaceMode } = await resolveCommandContext(request, jobId);
    if (command.state !== "running" || !command.runtime_run_id) {
      return NextResponse.json(
        { error: "This turn is not running, so there is nothing to steer.", state: command.state },
        { status: 409 },
      );
    }
    const resolved = agentId
      ? await resolveAuthorizedAgentTarget(identity, agentId)
      : await resolveAuthorizedRuntime(identity, workspaceMode);
    if (!matchesExecutionSnapshot(command, resolved)) {
      return NextResponse.json(
        { error: "The command's execution runtime has been replaced.", state: command.state },
        { status: 409 },
      );
    }
    const steered = await steerRuntimeChatRun({
      runId: command.runtime_run_id,
      target: resolved.target,
      text,
    });
    if (!steered.accepted) {
      return NextResponse.json(
        { error: "Saad is between steps and did not take the note. Wait for the reply, then send it as a message.", state: command.state },
        { status: 409 },
      );
    }
    return NextResponse.json({ commandId: jobId, state: command.state, steered: true });
  } catch (error) {
    if (
      error instanceof DashboardAuthError ||
      error instanceof RuntimeRoutingError ||
      error instanceof HermesRuntimeError
    ) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "The steer could not be delivered." }, { status: 502 });
  }
}

export async function PATCH(
  request: Request,
  context: { params: Promise<{ jobId: string }> },
) {
  try {
    const { jobId } = await context.params;
    if (!isChatCommandId(jobId)) {
      return NextResponse.json({ error: "Invalid chat command id." }, { status: 400 });
    }
    if (crossOriginBlocked(request)) {
      return NextResponse.json({ error: "Cross-origin request rejected." }, { status: 403 });
    }
    const body = await request.json().catch(() => null) as { action?: unknown } | null;
    const action = body?.action;
    if (action !== "acknowledge_uncertain" && action !== "acknowledge_result_unavailable") {
      return NextResponse.json({ error: "Unsupported reconciliation action." }, { status: 400 });
    }
    const { agentId, command, identity, workspaceMode } = await resolveCommandContext(request, jobId);
    if (action === "acknowledge_result_unavailable") {
      if (command.state !== "succeeded" && command.state !== "blocked") {
        return NextResponse.json(
          { error: "Only a completed command with an unavailable result can be reviewed.", state: command.state },
          { status: 409 },
        );
      }
      const { error } = await createAdminClient().rpc("review_runtime_chat_command", {
        target_command_id: jobId,
        target_reason: "result_unavailable_checked",
        target_user_id: identity.userId,
      });
      if (error) {
        return NextResponse.json({ error: "This unavailable result could not be reviewed." }, { status: 503 });
      }
      return NextResponse.json({ commandId: jobId, reviewed: true, state: command.state });
    }

    if (command.state === "resolved") {
      return NextResponse.json(
        { error: "This uncertain command was already acknowledged.", state: "resolved" },
        { status: 409 },
      );
    }
    if (command.state !== "uncertain") {
      return NextResponse.json(
        { error: "Only an uncertain command can be acknowledged.", state: command.state },
        { status: 409 },
      );
    }
    // A stale lease can conservatively become uncertain while the same Hub
    // process still owns the executor. Never let a user acknowledgment release
    // the writer barrier until that live owner has actually gone away.
    const liveCommand = activeChatCommands.get(chatCommandRegistryKey(identity.userId, jobId));
    if (liveCommand) {
      return NextResponse.json(
        { error: "This command is still active. Stop it and wait for a terminal runtime state before acknowledging effects.", state: "uncertain" },
        { status: 409 },
      );
    }
    const completedAtMs = typeof command.completed_at === "string"
      ? Date.parse(command.completed_at)
      : Number.NaN;
    const fallbackSafeAt = Number.isFinite(completedAtMs)
      ? completedAtMs + 35 * 60_000
      : Number.POSITIVE_INFINITY;
    if (typeof command.runtime_run_id === "string") {
      try {
        const resolved = agentId
          ? await resolveAuthorizedAgentTarget(identity, agentId)
          : await resolveAuthorizedRuntime(identity, workspaceMode);
        if (!matchesExecutionSnapshot(command, resolved)) {
          if (Date.now() < fallbackSafeAt) {
            return NextResponse.json(
              { error: "The original runtime was replaced and cannot yet be proven idle. Wait before acknowledging effects.", state: "uncertain" },
              { status: 503 },
            );
          }
        } else {
        const runtimeSnapshot = await getRuntimeChatRunStatus({
          runId: command.runtime_run_id,
          target: resolved.target,
        });
        if (
          runtimeSnapshot.status === "queued" ||
          runtimeSnapshot.status === "running" ||
          runtimeSnapshot.status === "waiting_for_approval" ||
          runtimeSnapshot.status === "stopping" ||
          runtimeSnapshot.status === "finalizing"
        ) {
          return NextResponse.json(
            { error: "The runtime is still executing or unwinding this command. Wait before acknowledging effects.", state: "uncertain" },
            { status: 409 },
          );
        }
        }
      } catch (error) {
        const definitivelyAbsent = error instanceof HermesRuntimeError && error.status === 404;
        if (!definitivelyAbsent && Date.now() < fallbackSafeAt) {
          return NextResponse.json(
            { error: "The runtime's terminal state cannot yet be verified. Wait before acknowledging effects.", state: "uncertain" },
            { status: 503 },
          );
        }
      }
    } else if (Date.now() < fallbackSafeAt) {
      // Old/mixed-fleet runtimes have no per-run control record. A disconnected
      // HTTP stream is not proof their executor stopped, so retain the barrier
      // for the full negotiated runtime ceiling plus lease buffer.
      return NextResponse.json(
        { error: "This runtime cannot prove that the executor is idle yet. Wait before acknowledging effects.", state: "uncertain" },
        { status: 503 },
      );
    }
    const { error } = await createAdminClient().rpc("transition_runtime_chat_command", {
      target_actor_type: "user",
      target_assistant_message_id: null,
      target_command_id: jobId,
      target_reason: "external_effects_checked",
      target_runtime_run_id: null,
      target_state: "resolved",
      target_user_id: identity.userId,
    });
    if (error) {
      return NextResponse.json({ error: "This command could not be acknowledged." }, { status: 503 });
    }
    return NextResponse.json({ commandId: jobId, state: "resolved" });
  } catch (error) {
    if (error instanceof DashboardAuthError || error instanceof RuntimeRoutingError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: "This command could not be reconciled." }, { status: 502 });
  }
}
