import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";

async function readChatCommandMigration() {
  const migrationRoot = new URL("../../supabase/migrations/", import.meta.url);
  const names = await readdir(migrationRoot);
  const name = names.find((candidate) => candidate.endsWith("_runtime_chat_command_protocol.sql"));
  assert.ok(name, "runtime chat command migration must exist");
  return readFile(new URL(name, migrationRoot), "utf8");
}

test("chat command migration stores metadata only and enforces owner RLS", async () => {
  const sql = await readChatCommandMigration();

  assert.match(sql, /create table public\.runtime_chat_commands/i);
  assert.match(sql, /enable row level security/i);
  assert.match(sql, /user_id = \(select auth\.uid\(\)\)/i);
  assert.match(sql, /unique \(user_id, command_id\)/i);
  assert.match(sql, /target_scope_hash\s+text\s+not null/i);
  assert.match(
    sql,
    /runtime_profile\s+text\s+check\s*\([\s\S]*?runtime_profile is null[\s\S]*?\{0,63\}/i,
  );
  assert.match(sql, /assistant_message_id\s+text\s+check/i);
  assert.match(sql, /interval '35 minutes'/i);
  assert.match(sql, /state in \([^)]*'stopping'[^)]*'uncertain'[^)]*'resolved'/i);
  assert.match(
    sql,
    /create unique index runtime_chat_commands_one_active_writer_idx[\s\S]*where state in \('accepted', 'running', 'stopping'\)/i,
  );
  assert.match(sql, /runtime_chat_commands_terminal_pointer_check/i);
  assert.match(sql, /reviewed_at\s+timestamptz/i);
  assert.match(sql, /insert into public\.audit_events/i);
  assert.match(sql, /runtime_chat_command\./i);
  assert.match(sql, /execution_mode\s+text\s+not null[\s\S]*'chat'[\s\S]*'goal'/i);
  assert.match(sql, /'blocked'/i);
  assert.match(sql, /'reason',\s*'lease_expired'/i);
  assert.doesNotMatch(sql, /\b(message|chat_body|attachments|tool_result)\s+(text|jsonb)/i);
});

test("chat command RPCs are service-only invoker wrappers over private definers", async () => {
  const sql = await readChatCommandMigration();

  assert.match(
    sql,
    /create or replace function private\.claim_runtime_chat_command[\s\S]*?language plpgsql\s+security definer\s+set search_path = ''/i,
  );
  assert.match(
    sql,
    /create or replace function private\.transition_runtime_chat_command[\s\S]*?language plpgsql\s+security definer\s+set search_path = ''/i,
  );
  assert.match(
    sql,
    /create or replace function private\.reconcile_runtime_chat_command[\s\S]*?language plpgsql\s+security definer\s+set search_path = ''/i,
  );
  assert.match(
    sql,
    /create or replace function private\.review_runtime_chat_command[\s\S]*?language plpgsql\s+security definer\s+set search_path = ''/i,
  );
  assert.match(
    sql,
    /create or replace function public\.claim_runtime_chat_command[\s\S]*?language sql\s+security invoker\s+set search_path = ''/i,
  );
  assert.match(
    sql,
    /create or replace function public\.transition_runtime_chat_command[\s\S]*?language sql\s+security invoker\s+set search_path = ''/i,
  );
  assert.match(
    sql,
    /create or replace function public\.reconcile_runtime_chat_command[\s\S]*?language sql\s+security invoker\s+set search_path = ''/i,
  );
  assert.match(
    sql,
    /create or replace function public\.review_runtime_chat_command[\s\S]*?language sql\s+security invoker\s+set search_path = ''/i,
  );
  assert.match(sql, /grant usage on schema private to service_role/i);
  assert.match(
    sql,
    /revoke all on function public\.claim_runtime_chat_command[\s\S]*?from public, anon, authenticated, service_role, supabase_auth_admin;[\s\S]*?grant execute on function public\.claim_runtime_chat_command[\s\S]*?to service_role;/i,
  );
  assert.match(
    sql,
    /revoke all on function public\.transition_runtime_chat_command[\s\S]*?from public, anon, authenticated, service_role, supabase_auth_admin;[\s\S]*?grant execute on function public\.transition_runtime_chat_command[\s\S]*?to service_role;/i,
  );
  assert.match(
    sql,
    /revoke all on function public\.reconcile_runtime_chat_command[\s\S]*?from public, anon, authenticated, service_role, supabase_auth_admin;[\s\S]*?grant execute on function public\.reconcile_runtime_chat_command[\s\S]*?to service_role;/i,
  );
  assert.match(
    sql,
    /revoke all on function public\.review_runtime_chat_command[\s\S]*?from public, anon, authenticated, service_role, supabase_auth_admin;[\s\S]*?grant execute on function public\.review_runtime_chat_command[\s\S]*?to service_role;/i,
  );
  assert.match(
    sql,
    /revoke all on public\.runtime_chat_commands from public, anon, authenticated, service_role, supabase_auth_admin/i,
  );
  assert.doesNotMatch(
    sql,
    /grant execute on function public\.(?:claim|transition|reconcile|review)_runtime_chat_command[\s\S]*?to authenticated/i,
  );
});

test("claim validates live membership and the complete runtime access tuple", async () => {
  const sql = await readChatCommandMigration();

  assert.match(sql, /runtime\.organization_id = access\.organization_id/i);
  assert.match(sql, /runtime\.workspace_mode = access\.workspace_mode/i);
  assert.match(
    sql,
    /access\.workspace_mode = 'company'\s+or runtime\.user_id = access\.user_id/i,
  );
  assert.match(sql, /membership\.organization_id = access\.organization_id/i);
  assert.match(sql, /membership\.user_id = access\.user_id/i);
  assert.match(sql, /membership\.status = 'active'/i);
  assert.match(sql, /access\.enabled\s+and runtime\.status = 'ready'/i);
  assert.match(
    sql,
    /target_runtime_profile is not null[\s\S]*?target_runtime_profile !~ '\^\[a-zA-Z0-9\]/i,
  );
  assert.match(sql, /pg_advisory_xact_lock/i);
  assert.match(sql, /target_scope_digest \|\| ':' \|\| target_session_hash/i);
  const writerIndex = sql.match(
    /create unique index runtime_chat_commands_one_active_writer_idx[\s\S]*?;/i,
  )?.[0] ?? "";
  assert.doesNotMatch(writerIndex, /runtime_id/i);
  assert.doesNotMatch(writerIndex, /runtime_profile/i);
});

test("every claim disposition returns the immutable runtime snapshot", async () => {
  const sql = await readChatCommandMigration();
  const claimStart = sql.indexOf("create or replace function private.claim_runtime_chat_command");
  const claimEnd = sql.indexOf("create or replace function public.claim_runtime_chat_command", claimStart);
  const claim = sql.slice(claimStart, claimEnd);
  const returns = [...claim.matchAll(/return jsonb_build_object\(([\s\S]*?)\n\s*\);/gi)];

  assert.equal(returns.length, 4, "claim must have four explicit disposition returns");
  for (const returned of returns) {
    assert.match(returned[1], /'runtime_id',\s*existing\.runtime_id/i);
    assert.match(returned[1], /'runtime_profile',\s*existing\.runtime_profile/i);
  }
});

test("expired or uncertain work is a reconciliation barrier, never an automatic takeover", async () => {
  const sql = await readChatCommandMigration();
  const firstBlocked = sql.indexOf("'disposition', 'blocked'");
  const newCommandInsert = sql.indexOf("insert into public.runtime_chat_commands (");

  assert.ok(firstBlocked >= 0, "claim must return an explicit blocked disposition");
  assert.ok(newCommandInsert > firstBlocked, "the uncertainty barrier must be evaluated before admission");
  assert.match(
    sql,
    /existing\.state in \('accepted', 'running', 'stopping'\)[\s\S]*lease_expires_at <= pg_catalog\.clock_timestamp\(\)[\s\S]*set state = 'uncertain'[\s\S]*'disposition', 'reused'/i,
  );
  assert.match(
    sql,
    /candidate\.state = 'uncertain'[\s\S]*?'disposition', 'blocked'[\s\S]*?candidate\.state in \('accepted', 'running', 'stopping'\)/i,
  );
  assert.match(
    sql,
    /existing\.lease_expires_at <= pg_catalog\.clock_timestamp\(\)[\s\S]*set state = 'uncertain'[\s\S]*?'disposition', 'blocked'[\s\S]*?end if;[\s\S]*?raise lock_not_available/i,
  );
  const uncertainBarrier = sql.slice(
    sql.indexOf("candidate.state = 'uncertain'"),
    sql.indexOf("insert into public.runtime_chat_commands ("),
  );
  assert.doesNotMatch(uncertainBarrier, /candidate\.runtime_id\s*=/i);
});

test("heartbeats extend leases without audit spam and terminal pointers stay immutable", async () => {
  const sql = await readChatCommandMigration();
  const heartbeatStart = sql.indexOf(
    "if command.state = target_state and target_state in ('running', 'stopping') then",
  );
  const heartbeatEnd = sql.indexOf("\n  update public.runtime_chat_commands\n  set state = target_state", heartbeatStart);
  assert.ok(heartbeatStart >= 0 && heartbeatEnd > heartbeatStart, "heartbeat branch must be explicit");
  const heartbeat = sql.slice(heartbeatStart, heartbeatEnd);

  assert.match(heartbeat, /lease_expires_at = pg_catalog\.clock_timestamp\(\) \+ interval '35 minutes'/i);
  assert.doesNotMatch(heartbeat, /insert into public\.audit_events/i);
  assert.doesNotMatch(heartbeat, /assistant_message_id\s*=/i);
  assert.match(sql, /Runtime run id is immutable\./i);
  assert.match(sql, /Assistant message id is immutable\./i);
  assert.match(sql, /An assistant terminal state requires a message id\./i);
  assert.match(sql, /command\.state = 'uncertain' and target_state = 'resolved'/i);
  assert.match(sql, /target_actor_type <> 'user'[\s\S]*external_effects_checked/i);
  assert.match(sql, /then coalesce\(completed_at, pg_catalog\.clock_timestamp\(\)\)/i);
});

test("lease reconciliation and unavailable-result review are atomic private operations", async () => {
  const sql = await readChatCommandMigration();
  const reconcileStart = sql.indexOf("create or replace function private.reconcile_runtime_chat_command");
  const reconcileEnd = sql.indexOf("create or replace function public.reconcile_runtime_chat_command", reconcileStart);
  const reconcile = sql.slice(reconcileStart, reconcileEnd);
  assert.match(reconcile, /for update/i);
  assert.match(reconcile, /state in \('accepted', 'running', 'stopping'\)/i);
  assert.match(reconcile, /lease_expires_at <= pg_catalog\.clock_timestamp\(\)/i);
  assert.match(reconcile, /set state = 'uncertain'/i);
  assert.match(reconcile, /'reason', 'lease_expired'/i);

  const reviewStart = sql.indexOf("create or replace function private.review_runtime_chat_command");
  const reviewEnd = sql.indexOf("create or replace function public.review_runtime_chat_command", reviewStart);
  const review = sql.slice(reviewStart, reviewEnd);
  assert.match(review, /target_reason is distinct from 'result_unavailable_checked'/i);
  assert.match(review, /for update/i);
  assert.match(review, /command\.state not in \('succeeded', 'blocked'\)/i);
  assert.match(review, /set reviewed_at = review_time/i);
  assert.match(review, /runtime_chat_command\.reviewed/i);
});

test("runtime reprovisioning cannot erase command evidence", async () => {
  const sql = await readChatCommandMigration();
  const tableStart = sql.indexOf("create table public.runtime_chat_commands");
  const tableEnd = sql.indexOf("\n);", tableStart);
  assert.ok(tableStart >= 0 && tableEnd > tableStart);
  const table = sql.slice(tableStart, tableEnd);

  assert.match(table, /runtime_id uuid not null/i);
  assert.doesNotMatch(table, /runtime_id[\s\S]*?references public\.runtime_instances/i);
  assert.doesNotMatch(table, /runtime_id[\s\S]*?on delete cascade/i);
});
