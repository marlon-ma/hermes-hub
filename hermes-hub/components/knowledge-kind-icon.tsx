import { BookOpenCheck, FlaskConical, GitBranch, ShieldCheck } from "lucide-react";

/** Shared by the client library and server-rendered item detail. */
export function KnowledgeKindIcon({ kind, size = 15 }: { kind: string; size?: number }) {
  if (kind === "instruction") return <ShieldCheck aria-hidden="true" size={size} />;
  if (kind === "workflow") return <GitBranch aria-hidden="true" size={size} />;
  if (kind === "example") return <FlaskConical aria-hidden="true" size={size} />;
  return <BookOpenCheck aria-hidden="true" size={size} />;
}
