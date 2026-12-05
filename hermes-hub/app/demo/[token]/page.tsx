import { timingSafeEqual } from "node:crypto";
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { connection } from "next/server";
import { BadgeCheck, Bot, MessagesSquare, ShieldCheck } from "lucide-react";
import { SaadMascot } from "@/components/saad-mascot";
import {
  DEMO_AGENTS,
  DEMO_APPROVAL,
  DEMO_CONVERSATION,
  DEMO_EMPLOYEE,
  DEMO_SHARED_PROJECT,
} from "@/lib/hermes/demo-walkthrough";

export const metadata: Metadata = {
  title: "Saad · demo",
  description: "A read-only walkthrough with sample data. Nothing here is real.",
};

// Shareable read-only walkthrough ("Demo mode as a sales tool", minimal honest
// slice). Reached only through a share token (DEMO_SHARE_TOKEN env; unset =
// route disabled). There is deliberately NO auth bypass of real data here:
// every pixel comes from lib/hermes/demo-walkthrough.ts, which is fabricated
// and labeled. No fetches, no mutations, no Supabase — a static story page.
//
// proxy.ts must exempt /demo/ or unauthenticated visitors 307 to /login
// (wiring note to the notify cluster, which owns proxy.ts).

function tokenMatches(candidate: string): boolean {
  const expected = process.env.DEMO_SHARE_TOKEN?.trim() ?? "";
  if (expected.length < 16 || candidate.length > 200) return false;
  const expectedBuffer = Buffer.from(expected);
  const candidateBuffer = Buffer.from(candidate);
  if (expectedBuffer.length !== candidateBuffer.length) return false;
  return timingSafeEqual(expectedBuffer, candidateBuffer);
}

export default async function DemoWalkthroughPage({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  await connection();
  const { token } = await params;
  if (!tokenMatches(decodeURIComponent(token))) notFound();

  return (
    <main className="demo-shell">
      <div className="demo-banner" role="status">
        <ShieldCheck aria-hidden="true" size={14} />
        Demo with sample data · Nothing here is real
      </div>

      <header className="demo-hero">
        <SaadMascot state="welcome" size="compact" priority />
        <h1>Every employee gets a Saad.</h1>
        <p>
          A private AI coworker in its own container — its memory is theirs alone,
          it works through the day, and a human approves anything that leaves.
          This is {DEMO_EMPLOYEE.name}&apos;s ({DEMO_EMPLOYEE.role}) morning, replayed
          with invented data.
        </p>
      </header>

      <section className="demo-section">
        <h2>1 · Ask anything, privately</h2>
        <p className="demo-section-sub">
          {DEMO_EMPLOYEE.name}&apos;s conversation lives in her own runtime. Nobody else —
          including the company — can read it.
        </p>
        <div className="demo-transcript">
          {DEMO_CONVERSATION.map((turn, index) => (
            <div className="demo-turn" data-role={turn.role} key={index}>
              <span>{turn.role === "assistant" ? "Saad" : DEMO_EMPLOYEE.name}</span>
              <p>{turn.content}</p>
            </div>
          ))}
        </div>
      </section>

      <section className="demo-section">
        <h2>2 · Delegate the recurring work</h2>
        <p className="demo-section-sub">Agents run in the same private runtime and report back.</p>
        <div className="demo-grid">
          {DEMO_AGENTS.map((agent) => (
            <article className="demo-tile" key={agent.name}>
              <strong><Bot aria-hidden="true" size={14} /> {agent.name}</strong>
              <small>{agent.detail}</small>
              <span className="demo-tile-meta">{agent.lastRun}</span>
            </article>
          ))}
        </div>
      </section>

      <section className="demo-section">
        <h2>3 · Humans stay in charge</h2>
        <p className="demo-section-sub">Anything that touches the outside world waits for a person.</p>
        <div className="demo-grid">
          <article className="demo-tile">
            <strong><BadgeCheck aria-hidden="true" size={14} /> {DEMO_APPROVAL.title}</strong>
            <small>{DEMO_APPROVAL.detail}</small>
            <span className="demo-tile-meta">{DEMO_APPROVAL.note}</span>
          </article>
        </div>
      </section>

      <section className="demo-section">
        <h2>4 · Share what&apos;s worth sharing</h2>
        <p className="demo-section-sub">
          A conversation becomes a project a teammate can read — a copy, with
          secrets scanned first. Private by default, shared by choice.
        </p>
        <div className="demo-grid">
          <article className="demo-tile">
            <strong><MessagesSquare aria-hidden="true" size={14} /> {DEMO_SHARED_PROJECT.title}</strong>
            <small>Shared by {DEMO_SHARED_PROJECT.owner}</small>
            <span className="demo-tile-meta">{DEMO_SHARED_PROJECT.detail}</span>
          </article>
        </div>
      </section>

      <p className="demo-foot">
        This walkthrough is a static page with fabricated sample data — it is not
        connected to any workspace. The real Hub requires a Stack sign-in.
      </p>
    </main>
  );
}
