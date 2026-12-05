"use client";

import { ChevronLeft, ChevronRight } from "lucide-react";
import Markdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { useEffect, useState } from "react";
import { MermaidBlock } from "@/components/mermaid-block";
import { EmptyState, Panel, SectionHeader } from "@/components/ui";

export type DocSection = {
  id: string;
  title: string;
  body: string;
};

/**
 * Browsable architecture doc: sticky sidebar of subsystem chapters on the
 * left (a tile list in a well), the full markdown on the right in one raised
 * panel, scroll-spy highlighting, and previous/next paging at the bottom of
 * every chapter. Chapters separate by whitespace and a section header, never
 * by a rule — the only <hr> left is whatever the markdown itself contains.
 */
export function ArchitectureDocViewer({ sections }: { sections: DocSection[] }) {
  const [activeId, setActiveId] = useState<string>(sections[0]?.id ?? "");

  useEffect(() => {
    let frame: number | null = null;
    const onScroll = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        let current = sections[0]?.id ?? "";
        for (const section of sections) {
          const node = document.getElementById(section.id);
          if (!node) continue;
          if (node.getBoundingClientRect().top <= 120) current = section.id;
        }
        setActiveId(current);
      });
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    onScroll();
    return () => {
      window.removeEventListener("scroll", onScroll);
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [sections]);

  if (sections.length === 0) return <EmptyState title="No architecture chapters" description="The architecture reference is not available in this build." />;

  return (
    <div className="arch-doc" id="arch-doc-scroll">
      <nav className="arch-doc-toc ui-well" aria-label="Architecture subsystems">
        <span className="arch-doc-toc-label ui-eyebrow" data-tone="muted">Subsystems</span>
        <div className="ui-tile-list">
          {sections.map((section, index) => (
            <a
              aria-current={section.id === activeId ? "true" : undefined}
              className="ui-tile ui-rise"
              data-active={section.id === activeId || undefined}
              data-leading="false"
              data-size="sm"
              data-trailing="false"
              href={`#${section.id}`}
              key={section.id}
              style={{ "--i": Math.min(index, 12) } as React.CSSProperties}
            >
              <span className="ui-tile-body"><span className="ui-tile-title">{section.title}</span></span>
            </a>
          ))}
        </div>
      </nav>

      <Panel as="div" pad="lg" className="arch-doc-body">
        {sections.map((section, index) => {
          const previous = sections[index - 1];
          const next = sections[index + 1];
          return (
          <section className="arch-doc-section" id={section.id} key={section.id}>
            <SectionHeader size="lg" eyebrow={`${String(index + 1).padStart(2, "0")} · ${sections.length}`} title={section.title} className="arch-doc-section-head" />
            <div className="arch-doc-markdown">
              <Markdown
                rehypePlugins={[[rehypeHighlight, { detect: false }]]}
                remarkPlugins={[remarkGfm]}
                components={{
                  table({ children, ...props }) {
                    return <div className="arch-doc-table-scroll ui-table-wrap" role="region" aria-label="Architecture reference table" tabIndex={0}><table className="ui-table" {...props}>{children}</table></div>;
                  },
                  code({ className, children, ...props }) {
                    const language = /language-([\w-]+)/.exec(className ?? "")?.[1];
                    if (language === "mermaid") {
                      return <MermaidBlock code={String(children).replace(/\n$/, "")} />;
                    }
                    return <code className={className} {...props}>{children}</code>;
                  },
                }}
              >
                {section.body}
              </Markdown>
            </div>
            <div className="arch-doc-pager">
              {previous ? (
                <a className="arch-doc-pager-link" href={`#${previous.id}`}>
                  <ChevronLeft size={14} />
                  <span>
                    <span className="faint small">Previous</span>
                    {previous.title}
                  </span>
                </a>
              ) : <span />}
              {next ? (
                <a className="arch-doc-pager-link" href={`#${next.id}`}>
                  <span>
                    <span className="faint small">Next</span>
                    {next.title}
                  </span>
                  <ChevronRight size={14} />
                </a>
              ) : <span />}
            </div>
          </section>
          );
        })}
      </Panel>
    </div>
  );
}
