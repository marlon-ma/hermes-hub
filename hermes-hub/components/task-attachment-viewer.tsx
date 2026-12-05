"use client";

import { CircleCheck, Copy, Download, ExternalLink, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { BionicText } from "@/components/bionic-text";
import { ChatMarkdown } from "@/components/chat-markdown";
import { formatBytes } from "@/components/task-board-shared";
import { Pill } from "@/components/ui";
import {
  ATTACHMENT_TABLE_MAX_ROWS, parseDelimited, type AttachmentKind,
} from "@/lib/hermes/attachment-kind";

/** An attachment the drawer has opened: textual kinds carry their body,
 *  binary kinds (image, PDF) are shown straight from their URL. */
export type ViewingAttachment = {
  name: string;
  size: number;
  kind: AttachmentKind;
  /** Inline URL for the bytes; `&download=1` turns it into a download. */
  href: string;
  content: string | null;
};

/** Start a same-origin download without leaving the page. */
export function triggerDownload(href: string, name: string) {
  const anchor = document.createElement("a");
  anchor.href = href;
  anchor.download = name;
  anchor.rel = "noreferrer";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
}

function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function DelimitedTable({ text, delimiter }: { text: string; delimiter: "," | "\t" }) {
  const rows = useMemo(() => parseDelimited(text, delimiter), [text, delimiter]);
  if (rows.length === 0) return <p className="task-drawer-waiting">Empty table.</p>;
  const [head, ...body] = rows;
  const shown = body.slice(0, ATTACHMENT_TABLE_MAX_ROWS);
  return (
    <div className="task-attachment-table-wrap ui-table-wrap">
      <table className="task-attachment-table ui-table">
        <thead>
          <tr>{head.map((cell, index) => <th key={index}>{cell}</th>)}</tr>
        </thead>
        <tbody>
          {shown.map((row, rowIndex) => (
            <tr key={rowIndex}>
              {head.map((_, cellIndex) => <td key={cellIndex}>{row[cellIndex] ?? ""}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="faint small task-attachment-table-note">
        {body.length.toLocaleString()} row{body.length === 1 ? "" : "s"} · {head.length} column{head.length === 1 ? "" : "s"}
        {body.length > shown.length ? ` · showing the first ${shown.length.toLocaleString()}; download for the rest` : ""}
      </p>
    </div>
  );
}

/**
 * The reading pane beside the drawer. One component per attachment kind:
 * markdown renders, code and JSON highlight, CSV/TSV become a table, HTML
 * runs in a fully sandboxed frame, images and PDFs embed, everything else
 * already downloaded before this pane opened.
 */
export function TaskAttachmentViewer({ viewing, onClose }: {
  viewing: ViewingAttachment;
  onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [bionic, setBionic] = useState(true);
  const [fontSize, setFontSize] = useState(14);
  const [narrow, setNarrow] = useState(true);
  const { kind, content } = viewing;
  const readable = kind.viewer === "markdown" || kind.viewer === "text";
  const textual = content !== null;
  // Office files: ask the route for a PDF rendering; a 501 means the runtime
  // image has no LibreOffice and the pane offers the download instead.
  const [office, setOffice] = useState<{ state: "loading" | "ready" | "unavailable"; url?: string; note?: string }>({ state: "loading" });
  useEffect(() => {
    if (kind.viewer !== "office") return;
    let cancelled = false;
    let objectUrl: string | null = null;
    (async () => {
      try {
        const response = await fetch(`${viewing.href}&preview=pdf`);
        if (!response.ok) {
          const data = (await response.json().catch(() => ({}))) as { error?: string };
          if (!cancelled) setOffice({ state: "unavailable", note: data.error ?? "No preview for this file." });
          return;
        }
        objectUrl = URL.createObjectURL(await response.blob());
        if (!cancelled) setOffice({ state: "ready", url: objectUrl });
      } catch {
        if (!cancelled) setOffice({ state: "unavailable", note: "The preview could not be loaded." });
      }
    })();
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [kind.viewer, viewing.href]);

  const copy = async () => {
    if (content === null) return;
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard may be unavailable; the content is on screen.
    }
  };
  const download = () => {
    if (content !== null) {
      const blob = new Blob([content], { type: kind.mime });
      const url = URL.createObjectURL(blob);
      triggerDownload(url, viewing.name);
      URL.revokeObjectURL(url);
      return;
    }
    triggerDownload(`${viewing.href}&download=1`, viewing.name);
  };

  let body: React.ReactNode;
  if (kind.viewer === "markdown" && content !== null) {
    body = <ChatMarkdown bionic={bionic} content={content} />;
  } else if ((kind.viewer === "code" || kind.viewer === "json") && content !== null) {
    const text = kind.viewer === "json" ? prettyJson(content) : content;
    const fence = "```";
    body = <ChatMarkdown content={`${fence}${kind.language ?? ""}\n${text}\n${fence}`} />;
  } else if (kind.viewer === "table" && content !== null) {
    body = <DelimitedTable text={content} delimiter={kind.label === "TSV" ? "\t" : ","} />;
  } else if (kind.viewer === "html" && content !== null) {
    // No sandbox tokens at all: no scripts, no forms, no same-origin, no
    // top-navigation. The agent's HTML is a document to read, not an app.
    body = (
      <iframe
        className="task-attachment-frame"
        sandbox=""
        srcDoc={content}
        title={viewing.name}
      />
    );
  } else if (kind.viewer === "image") {
    // The bytes stream from a same-origin API route per request, not from a
    // static host, so next/image's loader has nothing to optimise here.
    // eslint-disable-next-line @next/next/no-img-element
    body = <img alt={viewing.name} className="task-attachment-image" src={viewing.href} />;
  } else if (kind.viewer === "pdf") {
    body = <iframe className="task-attachment-frame task-attachment-frame-tall" src={viewing.href} title={viewing.name} />;
  } else if (kind.viewer === "office") {
    body = office.state === "ready" && office.url
      ? <iframe className="task-attachment-frame task-attachment-frame-tall" src={office.url} title={`${viewing.name} (PDF preview)`} />
      : office.state === "loading"
        ? <p className="task-drawer-waiting">Rendering a PDF preview…</p>
        : (
          <div className="task-result-empty">
            <div>
              <strong>No in-app preview</strong>
              <span>{office.note} Download it to open in {kind.label === "PPTX" || kind.label === "PPT" || kind.label === "ODP" ? "Keynote or PowerPoint" : kind.label === "XLSX" || kind.label === "XLS" ? "Numbers or Excel" : "Pages or Word"}.</span>
            </div>
          </div>
        );
  } else if (content !== null && bionic) {
    body = <div className="bionic-body"><BionicText text={content} /></div>;
  } else if (content !== null) {
    body = <pre className="task-attachment-pane-pre">{content}</pre>;
  } else {
    body = <p className="task-drawer-waiting">This file type opens as a download.</p>;
  }

  return (
    <div className="task-attachment-pane" role="dialog" aria-label={viewing.name}>
      <div className="task-attachment-pane-head">
        <div className="task-attachment-pane-title-wrap">
          <span className="task-attachment-pane-title">
            <Pill className="task-attachment-badge" tone="accent">{kind.label}</Pill>
            {viewing.name}
          </span>
          <span className="faint small">{formatBytes(viewing.size)}</span>
        </div>
        <div className="task-attachment-pane-actions">
          {readable ? (
            <>
              <button className="chip" type="button" disabled={fontSize <= 12} onClick={() => setFontSize((size) => Math.max(12, size - 1))}>A−</button>
              <button className="chip" type="button" disabled={fontSize >= 19} onClick={() => setFontSize((size) => Math.min(19, size + 1))}>A+</button>
              <button aria-pressed={narrow} className="chip" data-active={narrow || undefined} type="button" onClick={() => setNarrow((current) => !current)}>
                {narrow ? "Narrow" : "Wide"}
              </button>
              <button aria-pressed={bionic} className="chip" data-active={bionic || undefined} type="button" onClick={() => setBionic((current) => !current)}>
                Bionic
              </button>
            </>
          ) : null}
          {textual ? (
            <button className="soft-button" type="button" onClick={() => void copy()}>
              {copied ? <CircleCheck size={13} /> : <Copy size={13} />}
              {copied ? "Copied" : "Copy"}
            </button>
          ) : null}
          {kind.viewer === "image" || kind.viewer === "pdf" || (kind.viewer === "office" && office.state === "ready") ? (
            <a className="soft-button" href={kind.viewer === "office" ? office.url : viewing.href} rel="noreferrer" target="_blank">
              <ExternalLink size={13} /> Open
            </a>
          ) : null}
          <button className="soft-button" type="button" onClick={download}>
            <Download size={13} /> Download
          </button>
          <button aria-label="Close attachment" className="icon-button" type="button" onClick={onClose}>
            <X size={17} />
          </button>
        </div>
      </div>
      <div
        className="task-attachment-pane-body"
        data-viewer={kind.viewer === "office" && office.state === "ready" ? "pdf" : kind.viewer}
        style={readable ? {
          fontSize: `${fontSize}px`,
          maxWidth: narrow ? "72ch" : undefined,
          margin: narrow ? "0 auto" : undefined,
        } : undefined}
      >
        {body}
      </div>
    </div>
  );
}
