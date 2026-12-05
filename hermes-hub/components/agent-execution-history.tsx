import Link from "next/link";
import type { ExecutionHistory } from "@/lib/hermes/execution-history";
import { ChatMarkdown } from "@/components/chat-markdown";

export function AgentExecutionHistory({ history }: { history: ExecutionHistory | null }) {
  return <section className="panel" aria-label="Execution history">
    <h2>Execution history</h2>
    <p>Runs in this Agent’s native profile and explicitly linked earlier routines. Each entry shows its actual executor. Saved routine files are listed separately below.</p>
    {!history ? <p role="status">Execution history could not be loaded. Refresh to try again.</p> : <>
      {history.unavailable.length > 0 ? <p role="status">Some execution sources are unavailable: {history.unavailable.join(", ")}. Saved output may still be available.</p> : null}
      {!history.runs.length ? <p>No recorded executions available.</p> : <ul className="tile-list">{history.runs.map(run => <li key={`${run.kind}:${run.runtimeId}:${run.profile}:${run.board}:${run.id}`}>
        <details><summary><strong>{run.title ?? `Routine ${run.jobId}`}</strong> · {run.status} · {run.profile}{run.startedAt ? <> · <time dateTime={run.startedAt}>{run.startedAt.replace("T"," ").replace(".000Z"," UTC")}</time></> : null}</summary>
          <p>{run.kind === "kanban" ? `Board: ${run.board}` : "Cron"} · Execution {run.id}</p>
          {run.summary ? <ChatMarkdown content={run.summary} /> : null}
          {run.error ? <p>{run.error}</p> : null}
          {run.taskId ? <Link href={`/tasks?includeArchived=1&board=${encodeURIComponent(run.board)}&task=${encodeURIComponent(run.taskId)}&runtime=${encodeURIComponent(run.runtimeId)}`}>Open task</Link> : null}
        </details>
      </li>)}</ul>}
    </>}
  </section>;
}
