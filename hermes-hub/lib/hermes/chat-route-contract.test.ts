import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../../", import.meta.url);

async function source(path: string) {
  return readFile(new URL(path, root), "utf8");
}

test("chat route request lifetime covers the runtime timeout ceiling", async () => {
  const route = await source("app/api/hermes/chat/route.ts");
  const runtimeConfig = await source("lib/hermes/runtime-config.ts");
  assert.match(route, /export const maxDuration = 1800/);
  assert.match(runtimeConfig, /Math\.min\(timeout, 1_800_000\)/);
});

test("replay and status resolve the exact assistant message pointer", async () => {
  const post = await source("app/api/hermes/chat/route.ts");
  const status = await source("app/api/hermes/chat/[jobId]/route.ts");
  assert.match(post, /entry\.id === claim\.assistantMessageId/);
  assert.match(post, /persisted_message_id: claim\.assistantMessageId/);
  assert.match(post, /claim\.runtimeId === runtimeId/);
  assert.match(post, /claim\.runtimeProfile === runtimeProfile/);
  assert.match(post, /target_runtime_profile: runtimeProfile/);
  assert.match(status, /message\.id === command\.assistant_message_id/);
  assert.match(status, /matchesExecutionSnapshot\(command, resolved\)/);
  assert.doesNotMatch(post, /findLast\([^)]*assistant/);
  assert.doesNotMatch(status, /findLast\([^)]*assistant/);
});

test("agent-scoped admission requires a real direct execution profile", async () => {
  const post = await source("app/api/hermes/chat/route.ts");
  assert.match(post, /if \(agentId && \(!\("profile" in resolvedTarget\) \|\| !resolvedTarget\.profile\)\)/);
  assert.match(post, /does not have a direct execution profile/);
});

test("a Stop in the claim-to-registry window prevents runtime execution", async () => {
  const post = await source("app/api/hermes/chat/route.ts");
  const claim = post.indexOf('"claim_runtime_chat_command"');
  const register = post.indexOf("activeChatCommands.register", claim);
  const ownershipGate = post.indexOf('transition("running", { reason: "hub_owner_registered" })', register);
  const runtimePost = post.indexOf("response = await streamRuntimeChat", ownershipGate);
  assert.ok(claim >= 0 && register > claim && ownershipGate > register && runtimePost > ownershipGate);
  assert.match(post.slice(ownershipGate, runtimePost), /admission_ownership_lost/);
});

test("Goal instructions remain ephemeral and Stop requires runtime executor acknowledgement", async () => {
  const post = await source("app/api/hermes/chat/route.ts");
  const status = await source("app/api/hermes/chat/[jobId]/route.ts");
  assert.match(post, /instructions: \[agentInstructions, goalMode \? boundedGoalInstructions\(\) : undefined\]/);
  assert.match(post, /message: messageContent/);
  assert.match(post, /runtimeRunControlId\(response\)/);
  assert.match(status, /transition\("stopping", "user_stop_requested"\)/);
  assert.match(status, /stopResult = await liveCommand\.runtimeControl\.stop\(\)/);
  assert.match(status, /stopResult\.status === "cancelled"/);
  assert.match(status, /liveCommand\.controller\.abort\("runtime_stop_acknowledged"\)/);
  assert.doesNotMatch(status, /abort\("user_stop"\)/);
  assert.match(post, /executorStopped: runtimeCancellationProven/);
  assert.match(status, /runtimeStopAcknowledgment\(stopResult, completion\)/);
  assert.match(status, /runtimeStopAcknowledgment\(snapshot\)/);
});

test("browser success is gated by the authoritative command status", async () => {
  const composer = await source("components/hermes-composer.tsx");
  const terminalFrame = composer.indexOf("if (!replyTerminalRef.current)");
  const authoritativeGet = composer.indexOf("waitForCommandResolution(commandId", terminalFrame);
  const rendered = composer.indexOf("renderCommandResolution(assistantId, resolution)", authoritativeGet);
  assert.ok(terminalFrame >= 0 && authoritativeGet > terminalFrame && rendered > authoritativeGet);
  assert.match(composer, /kind: "admission_unknown"/);
  assert.match(composer, /retry admission with the same command id/i);
});

test("an early HTTP rejection never proves a prior same-id admission did not happen", async () => {
  const composer = await source("components/hermes-composer.tsx");
  const runTurn = composer.slice(
    composer.indexOf("async function runTurn("),
    composer.indexOf("async function send("),
  );
  assert.match(runTurn, /reconcileAfterInterruption\(commandId, controller\.signal\)/);
  assert.doesNotMatch(runTurn, /\[400, 401, 403, 422, 429\]|rejectedBeforeAdmission/);
  assert.match(composer, /retryAdmission[\s\S]*readPendingChatCommand\(message\.commandId, recoveryPrincipal\)/);
});

test("stale mounted tabs cannot send or control commands after identity changes", async () => {
  const composer = await source("components/hermes-composer.tsx");
  const post = await source("app/api/hermes/chat/route.ts");
  const status = await source("app/api/hermes/chat/[jobId]/route.ts");
  assert.match(post, /body\.recoveryPrincipal !== chatRecoveryPrincipal\(identity\)/);
  assert.match(status, /requestedPrincipal !== chatRecoveryPrincipal\(identity\)/);
  assert.match(composer, /principal: input\.recoveryPrincipal/);
  assert.match(composer, /responseState === "identity_changed"/);
});

test("runtime stream ids are separated from durable replay pointers", async () => {
  const post = await source("app/api/hermes/chat/route.ts");
  const protocol = await source("lib/hermes/chat-command.ts");
  assert.match(protocol, /persisted_message_id/);
  assert.match(protocol, /streamMessageId/);
  assert.match(post, /metadata\.persistedAssistantMessageId/);
  assert.doesNotMatch(post, /selectPersistedAssistantMessageId/);
});

test("Hub restart recovery polls the durable runtime run before releasing a barrier", async () => {
  const status = await source("app/api/hermes/chat/[jobId]/route.ts");
  const runtime = await source("lib/hermes/runtime-client.ts");
  const runStatus = await source("lib/hermes/runtime-run-status.ts");
  assert.match(status, /reconcileCommandFromRuntime/);
  assert.match(status, /getRuntimeChatRunStatus/);
  assert.match(status, /snapshot\.toolActivity \? "uncertain" : "cancelled"/);
  assert.match(status, /stopRuntimeChatRun/);
  assert.match(runStatus, /persisted_message_id/);
  assert.match(runStatus, /typeof body\.tool_activity !== "boolean"/);
  assert.match(runStatus, /"finalizing"/);
  assert.match(runtime, /toolActivity \|\|= snapshot\.toolActivity/);
});

test("unavailable terminal results have an auditable review action", async () => {
  const composer = await source("components/hermes-composer.tsx");
  const status = await source("app/api/hermes/chat/[jobId]/route.ts");
  assert.match(composer, /acknowledge_result_unavailable/);
  assert.match(status, /review_runtime_chat_command/);
  assert.match(status, /result_unavailable_checked/);
});

test("Steer rides the durable run id and never bypasses the running-state gate", async () => {
  const status = await source("app/api/hermes/chat/[jobId]/route.ts");
  const client = await source("lib/hermes/runtime-client.ts");
  const composer = await source("components/hermes-composer.tsx");
  assert.match(status, /export async function POST/);
  assert.match(status, /command\.state !== "running" \|\| !command\.runtime_run_id/);
  assert.match(status, /matchesExecutionSnapshot\(command, resolved\)/);
  assert.match(status, /steerRuntimeChatRun\(\{/);
  assert.match(client, /\/v1\/runs\/\$\{encodeURIComponent\(input\.runId\)\}\/steer/);
  assert.match(client, /response\.status === 409\) return \{ accepted: false/);
  // While a turn is live the composer steers; it never starts a second turn.
  assert.match(composer, /if \(isRunning\) \{\s*void steer\(input\.trim\(\)\);\s*return;\s*\}/);
});

test("multi-agent surfaces ride the runtime patch's REST mirrors, not new transports", async () => {
  const client = await source("lib/hermes/runtime-client.ts");
  const subagent = await source("app/api/hermes/chat/[jobId]/subagents/[subagentId]/route.ts");
  const rooms = await source("lib/hermes/agent-rooms.ts");
  const checker = await source("runtime-worker/check-upstream-contract.py");
  assert.match(client, /\/v1\/groups\/\$\{encodeURIComponent\(input\.method\)\}/);
  assert.match(client, /\/v1\/delegation\/status/);
  assert.match(client, /\/subagents\/\$\{encodeURIComponent\(input\.subagentId\)\}\/steer/);
  // Subagent steering is gated on the command's durable run id, like Stop and Steer.
  assert.match(subagent, /command\.state !== "running" \|\| typeof command\.runtime_run_id !== "string"/);
  assert.match(subagent, /steerRuntimeSubagent\(\{/);
  // Rooms keep upstream's roster contract: 2–6 members, each with member_id/profile/handle.
  assert.match(rooms, /input\.members\.length < 2 \|\| input\.members\.length > 6/);
  assert.match(rooms, /member_id: entry\.profile/);
  // The contract checker pins every surface the Hub depends on.
  for (const needle of ['"hosted_rooms_rest": True', '"subagent_steer": True', '"session_chat_subagent_events": True', "async def _handle_groups_rpc"]) {
    assert.ok(checker.includes(needle), `checker pins ${needle}`);
  }
});

test("the Hub signs /p/<profile> requests with the derived profile key, never the runtime key", async () => {
  const client = await source("lib/hermes/runtime-client.ts");
  assert.match(client, /Bearer \$\{runtimeBearer\(target\)\}/);
  // "default" is a prefix, not a named profile: it keeps the runtime key (2026-09-04 smoke regression).
  assert.match(client, /target\.profile && target\.profile !== "default"\s*\? profileScopedApiKey/);
  const sweep = await source("runtime-worker/profile_multiplex_sync.py");
  assert.match(sweep, /hashlib\.sha256\(f"\{runtime_api_key\}:\{profile\}"/);
});
