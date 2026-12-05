"use client";

import { useRouter } from "next/navigation";
import {
  BarChart3,
  BookOpen,
  Bot,
  BriefcaseBusiness,
  Headphones,
  Megaphone,
  Plus,
  Search,
  Workflow,
} from "lucide-react";
import { Tile, Well } from "@/components/ui";
import { templateCapabilities, type AgentTemplate } from "@/lib/agent-templates";

const templateIcons = {
  analyst: BarChart3,
  communications: Megaphone,
  "customer-support": Headphones,
  "executive-assistant": BriefcaseBusiness,
  librarian: BookOpen,
  operations: Workflow,
  researcher: Search,
} as const;

/** Can / Won't lines, rendered in the tile's meta slot (phrasing content only). */
function CapabilityLines({ can, wont }: { can: string | null; wont: string | null }) {
  if (!can && !wont) return null;
  return (
    <>
      {can ? <span><b>Can</b><span>{can}</span></span> : null}
      {wont ? <span><b>Won&apos;t</b><span>{wont}</span></span> : null}
    </>
  );
}

/** First step of /agents/new: pick a starting point. Choosing one moves to the
 *  builder chat (the agent-builder skill takes it from there). Raised tiles in
 *  a well; the list markup is semantic, the bullets are not. */
export function AgentTemplatePicker({ templates }: { templates: AgentTemplate[] }) {
  const router = useRouter();
  return (
    <Well pad="sm" className="agent-template-well">
      <ul className="agent-template-grid">
        <li>
          <Tile
            className="agent-template-tile"
            raised
            align="start"
            index={0}
            leading={<Plus size={16} />}
            leadingTone="accent"
            title="Start from blank"
            description="Describe the job yourself — Hermes picks the tools."
            meta={<CapabilityLines can="Whatever the job needs, chosen with you in the chat" wont="Nothing external without your approval" />}
            onClick={() => router.push("/agents/new?template=blank")}
          />
        </li>
        {templates.map((template, index) => {
          const Icon = templateIcons[template.id as keyof typeof templateIcons] ?? Bot;
          const capabilities = templateCapabilities(template.brief);
          return (
            <li key={template.id}>
              <Tile
                className="agent-template-tile"
                raised
                align="start"
                index={index + 1}
                leading={<Icon size={16} />}
                title={template.name}
                description={template.description}
                meta={<CapabilityLines can={capabilities.can} wont={capabilities.wont} />}
                onClick={() => router.push(`/agents/new?template=${template.id}`)}
              />
            </li>
          );
        })}
      </ul>
    </Well>
  );
}
