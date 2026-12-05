import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { PGlite } from "@electric-sql/pglite";

test("queued native operations keep board scope; legacy writes mean default; rejected profiles do not queue", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const user = "11111111-1111-4111-8111-111111111111";
  const runtime = "22222222-2222-4222-8222-222222222222";
  await db.exec(`
    create role authenticated; create role anon; create schema auth; create schema private;
    create function auth.uid() returns uuid language sql as $$ select '${user}'::uuid $$;
    create table runtime_workspace_access(runtime_id uuid, user_id uuid, organization_id uuid, enabled boolean, runtime_profile text);
    insert into runtime_workspace_access values ('${runtime}','${user}','${user}',true,'ambient-profile');
    create table runtime_agent_task_ops(id uuid default gen_random_uuid() primary key, organization_id uuid, runtime_id uuid, requested_by uuid, op text,
      title text, body text, assignee text, priority int, parent_task_id text, target_task_id text, note text, workspace text, skills text, target_status text,
      status text default 'queued', constraint runtime_agent_task_ops_op_check check(op in ('create')));
    create function private.can_control_runtime_profile_routines(runtime uuid, profile text) returns boolean language sql as $$ select profile in ('default','researcher') $$;
  `);
  const migration = await readFile(new URL("../../supabase/migrations/20260909009000_scoped_task_ops.sql", import.meta.url), "utf8");
  await db.exec(migration);
  await db.query("select enqueue_scoped_agent_task_op($1,'create',target_title=>'Named',target_assignee=>'researcher',target_board=>'research')", [runtime]);
  await db.query("select enqueue_agent_task_op($1,'create',target_title=>'Legacy')", [runtime]);
  await db.query("select enqueue_scoped_agent_task_op($1,'request-review',target_task_id=>'same',target_assignee=>'researcher',target_board=>'research')", [runtime]);
  const rows = (await db.query<{ title: string; board: string; assignee: string; op: string }>("select title,board,assignee,op from runtime_agent_task_ops order by title nulls last")).rows;
  assert.deepEqual(rows.map(row => [row.title, row.board, row.assignee]), [["Legacy", "default", "default"], ["Named", "research", "researcher"], [null, "research", "researcher"]]);
  for (const profile of ['archived', 'job-hunt', 'unregistered']) {
    await assert.rejects(db.query("select enqueue_scoped_agent_task_op($1,'create',target_title=>'Denied',target_assignee=>$2)", [runtime, profile]), (e: unknown) => (e as {code:string}).code === '42501');
  }
  await assert.rejects(db.query("select enqueue_scoped_agent_task_op($1,'create',target_title=>'Unsafe',target_board=>'../default')", [runtime]));
  assert.equal((await db.query<{count:number}>("select count(*)::int as count from runtime_agent_task_ops")).rows[0].count, 3);
});
