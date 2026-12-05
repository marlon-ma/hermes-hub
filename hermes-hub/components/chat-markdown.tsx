"use client";

import { Check, Copy } from "lucide-react";
import Markdown, { defaultUrlTransform, type Components } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import {
  cloneElement, createElement, isValidElement, memo, useDeferredValue, useEffect, useMemo, useRef, useState,
  type HTMLAttributes, type ReactElement, type ReactNode,
} from "react";
import { BionicText } from "@/components/bionic-text";

const REMARK_PLUGINS = [remarkGfm];
// Unlabelled fences are auto-detected. Without `subset`, lowlight tries all
// 37 "common" grammars on every streaming re-render; the languages agents
// actually emit are a short list, and anything else still renders as plain.
const HIGHLIGHT_SUBSET = [
  "bash", "css", "diff", "go", "javascript", "json", "markdown", "python",
  "rust", "sql", "typescript", "xml", "yaml",
];
const REHYPE_PLUGINS: NonNullable<Parameters<typeof Markdown>[0]["rehypePlugins"]> = [
  [rehypeHighlight, { detect: true, subset: HIGHLIGHT_SUBSET }],
];

/** Whether a markdown image src may be rendered.
 *
 * The runtime streams image artifacts back to the Hub as `data:image/*` URLs
 * (api_server resolves media to data URLs before `assistant.completed`), and
 * react-markdown's defaultUrlTransform only allows http/https/mailto/etc — a
 * data: URL is silently turned into an empty src, so every model-produced
 * image rendered as a broken box. We keep an explicit allowlist here: data
 * URLs must be `data:image/*` (never text/html or other payloads) and remote
 * images must be http(s). Anything else is dropped rather than rendered. */
function safeImageSrc(src: unknown): string | null {
  if (typeof src !== "string" || src.length === 0) return null;
  if (src.startsWith("data:image/")) return src;
  if (/^https?:\/\//i.test(src)) return src;
  return null;
}

/** Allow the runtime's image artifacts through the markdown pipeline.
 *
 * react-markdown applies its urlTransform to every URL *before* components
 * see it, and defaultUrlTransform drops data: URLs entirely — so an img
 * override alone still receives an empty src. This transform passes only
 * `data:image/*` src URLs through unchanged (the img component then re-checks
 * with safeImageSrc); every other URL keeps react-markdown's default policy. */
function markdownUrlTransform(url: string, key: string, node: unknown): string | null {
  if (key === "src" && typeof node === "object" && node !== null && "tagName" in node
    && node.tagName === "img" && url.startsWith("data:image/")) {
    return url;
  }
  return defaultUrlTransform(url);
}

function CodeCopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timeoutRef.current), []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      clearTimeout(timeoutRef.current);
      timeoutRef.current = setTimeout(() => setCopied(false), 1800);
    } catch {
      // Clipboard access denied — silently ignore, the button just won't confirm.
    }
  }

  return (
    <button aria-label={copied ? "Copied" : "Copy code"} className="code-block-copy" onClick={copy} type="button">
      {copied ? <Check aria-hidden="true" size={13} /> : <Copy aria-hidden="true" size={13} />}
      {copied ? "Copied" : "Copy"}
    </button>
  );
}

function extractText(node: unknown): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (isValidElement(node)) {
    const props = node.props as { children?: unknown };
    return extractText(props.children);
  }
  return "";
}

/** Block/leaf containers that the component map has already rendered (or that
 * must stay visually untouched). Recursing into these would either apply
 * Bionic Reading twice to nested text or muddy code/table presentation.
 * Only inline elements (strong, em, a, del, …) are walked. */
const BIONIC_SKIP_TAGS = new Set([
  "blockquote", "code", "div", "h1", "h2", "h3", "h4", "h5", "h6",
  "hr", "img", "li", "ol", "p", "pre", "table", "tbody", "td", "th",
  "thead", "tr", "ul",
]);

function BionicNode({ node }: { node: ReactNode }) {
  if (typeof node === "string" || typeof node === "number") {
    return <BionicText text={String(node)} />;
  }
  if (Array.isArray(node)) {
    return (
      <>
        {node.map((child, index) => (
          <BionicNode key={index} node={child} />
        ))}
      </>
    );
  }
  if (isValidElement(node)) {
    const element = node as ReactElement<{ children?: ReactNode }>;
    const tag = typeof element.type === "string" ? element.type : "";
    if (BIONIC_SKIP_TAGS.has(tag)) return element;
    const { children } = element.props;
    if (children !== undefined && children !== null) {
      return cloneElement(element, { children: <Bionicify>{children}</Bionicify> });
    }
    return element;
  }
  return <>{node}</>;
}

function Bionicify({ children }: { children: ReactNode }) {
  return <BionicNode node={children} />;
}

type BionicBlockTag = "p" | "li" | "h1" | "h2" | "h3" | "h4" | "h5" | "h6";

type BionicBlockProps = {
  as: BionicBlockTag;
  children?: ReactNode;
  node?: unknown;
} & Record<string, unknown>;

function BionicBlock({ as, children, node, ...props }: BionicBlockProps) {
  void node;
  return createElement(as, props as HTMLAttributes<HTMLElement>, <Bionicify>{children}</Bionicify>);
}

function makeComponents(bionic: boolean): Components {
  return {
  img(props) {
    const { alt, node, src, title, ...rest } = props;
    void node; // react-markdown injects the hast node; never render it.
    const safeSrc = safeImageSrc(src);
    if (safeSrc === null) return null;
    // Plain <img>, not next/image: the runtime streams data:image/* artifacts
    // that Next's optimizer cannot serve, and the renderer must work for
    // arbitrary transient URLs. Sizes are CSS-bounded (see .md-image).
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img
        {...rest}
        alt={alt || title || ""}
        className="md-image"
        decoding="async"
        loading="lazy"
        src={safeSrc}
        title={title}
      />
    );
  },
  a({ children, href, ...props }) {
    const isExternal = typeof href === "string" && /^https?:\/\//.test(href);
    return (
      <a
        {...props}
        className="md-link"
        href={href}
        rel={isExternal ? "noopener noreferrer" : undefined}
        target={isExternal ? "_blank" : undefined}
      >
        {children}
      </a>
    );
  },
  blockquote({ children, ...props }) {
    return (
      <blockquote {...props} className="md-blockquote">
        {children}
      </blockquote>
    );
  },
  code({ children, className, ...props }) {
    const isBlock = typeof className === "string" && /\bhljs\b|language-/.test(className);
    if (!isBlock) {
      return (
        <code {...props} className="md-inline-code">
          {children}
        </code>
      );
    }
    return (
      <code {...props} className={className}>
        {children}
      </code>
    );
  },
  pre({ children, ...props }) {
    const codeElement = Array.isArray(children) ? children[0] : children;
    const codeClassName =
      isValidElement(codeElement) ? (codeElement.props as { className?: string }).className ?? "" : "";
    const language = /language-(\w+)/.exec(codeClassName)?.[1];
    const codeText = extractText(codeElement).replace(/\n$/, "");
    return (
      <div className="code-block">
        <div className="code-block-head">
          <span className="code-block-lang">{language || "text"}</span>
          <CodeCopyButton text={codeText} />
        </div>
        <pre {...props}>{children}</pre>
      </div>
    );
  },
  table({ children, ...props }) {
    return (
      <div className="md-table-wrap">
        <table {...props} className="ui-table">{children}</table>
      </div>
    );
  },
    ...(bionic
      ? {
          p: (props) => <BionicBlock as="p" {...props} />,
          li: (props) => <BionicBlock as="li" {...props} />,
          h1: (props) => <BionicBlock as="h1" {...props} />,
          h2: (props) => <BionicBlock as="h2" {...props} />,
          h3: (props) => <BionicBlock as="h3" {...props} />,
          h4: (props) => <BionicBlock as="h4" {...props} />,
          h5: (props) => <BionicBlock as="h5" {...props} />,
          h6: (props) => <BionicBlock as="h6" {...props} />,
        }
      : {}),
  };
}

export const ChatMarkdown = memo(function ChatMarkdown({ content, bionic = false }: { content: string; bionic?: boolean }) {
  const components = useMemo(() => makeComponents(bionic), [bionic]);
  // While a reply streams, each delta re-runs remark + rehype over the whole
  // bubble. Deferring the parse keeps the caret, scroll, and Stop button on
  // the urgent lane; the rendered text catches up within a frame or two.
  const deferredContent = useDeferredValue(content);
  return (
    <div className="chat-markdown" data-bionic={bionic || undefined}>
      <Markdown
        components={components}
        rehypePlugins={REHYPE_PLUGINS}
        remarkPlugins={REMARK_PLUGINS}
        urlTransform={markdownUrlTransform}
      >
        {deferredContent}
      </Markdown>
    </div>
  );
});
