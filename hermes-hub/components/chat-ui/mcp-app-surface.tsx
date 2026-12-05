"use client";

import { AppWindow, Link2, LoaderCircle, TriangleAlert } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { AppBridge, PostMessageTransport } from "@modelcontextprotocol/ext-apps/app-bridge";
import type { CallToolResult, JSONRPCMessage, MessageExtraInfo } from "@modelcontextprotocol/sdk/types.js";
import type { Transport, TransportSendOptions } from "@modelcontextprotocol/sdk/shared/transport.js";
import { isRecord, type McpAppPart } from "@/lib/hermes/chat-ui-parts";
import type { ChatUiIntent } from "@/lib/hermes/chat-ui-intent";
import {
  MCP_APP_MAX_MESSAGE_BYTES,
  MCP_APP_METHOD_NOT_ALLOWED,
  MCP_APP_SANDBOX,
  buildMcpAppSrcDoc,
  clampMcpAppSize,
  isAllowedMcpAppMethod,
  safeMcpAppLink,
  validateMcpAppResource,
} from "@/lib/hermes/mcp-app-security";
import { Panel } from "@/components/ui";

type DisplayMode = "inline" | "fullscreen" | "pip";

class BoundedPostMessageTransport implements Transport {
  private readonly inner: PostMessageTransport;
  private messageHandler?: (message: JSONRPCMessage, extra?: MessageExtraInfo) => void;
  onclose?: () => void;
  ondenied?: (method: string) => void;
  onerror?: (error: Error) => void;
  sessionId?: string;
  setProtocolVersion?: (version: string) => void;

  constructor(target: Window) {
    this.inner = new PostMessageTransport(target, target);
    this.inner.onmessage = (message, extra) => {
      const method = "method" in message ? message.method : undefined;
      if (method !== undefined && !isAllowedMcpAppMethod(method)) {
        // Fail closed but visibly: a request gets a JSON-RPC error instead of
        // a promise that hangs forever, and the host shows what was refused.
        if ("id" in message && message.id !== undefined) {
          void this.inner.send({
            error: { code: MCP_APP_METHOD_NOT_ALLOWED, message: `Hermes does not allow ${method}.` },
            id: message.id,
            jsonrpc: "2.0",
          }).catch(() => {});
        }
        this.ondenied?.(method);
        return;
      }
      try {
        if (new TextEncoder().encode(JSON.stringify(message)).byteLength > MCP_APP_MAX_MESSAGE_BYTES) return;
      } catch {
        return;
      }
      this.messageHandler?.(message, extra);
    };
    this.inner.onerror = (error) => this.onerror?.(error);
    this.inner.onclose = () => this.onclose?.();
  }

  get onmessage() { return this.messageHandler; }
  set onmessage(handler: ((message: JSONRPCMessage, extra?: MessageExtraInfo) => void) | undefined) {
    this.messageHandler = handler;
  }
  start() { return this.inner.start(); }
  send(message: JSONRPCMessage, options?: TransportSendOptions) { return this.inner.send(message, options); }
  close() { return this.inner.close(); }
}

function record(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function toolResult(value: unknown): CallToolResult {
  const row = record(value);
  if (row && Array.isArray(row.content)) return row as CallToolResult;
  return {
    content: [{ text: "Interactive tool result is available in this view.", type: "text" }],
    ...(row ? { structuredContent: row } : {}),
  };
}

export function McpAppSurface({
  onDisplayMode,
  onIntent,
  part,
}: {
  onDisplayMode?: (mode: DisplayMode) => DisplayMode;
  onIntent?: (input: ChatUiIntent) => void;
  part: McpAppPart;
}) {
  const frameRef = useRef<HTMLIFrameElement>(null);
  const intentRef = useRef(onIntent);
  const displayModeRef = useRef(onDisplayMode);
  const contextRef = useRef<unknown>(null);
  const [error, setError] = useState<string | null>(null);
  const [denied, setDenied] = useState<string | null>(null);
  const [size, setSize] = useState({ height: 360, width: 640 });
  const resource = validateMcpAppResource(part);

  useEffect(() => { intentRef.current = onIntent; }, [onIntent]);
  useEffect(() => { displayModeRef.current = onDisplayMode; }, [onDisplayMode]);

  useEffect(() => {
    if (!resource.ok || !part.html || !frameRef.current?.contentWindow) return;
    let active = true;
    const transport = new BoundedPostMessageTransport(frameRef.current.contentWindow);
    transport.ondenied = (method) => { if (active) setDenied(method); };
    const bridge = new AppBridge(
      null,
      { name: "Hermes", version: "1.0.0" },
      {
        message: { text: {} },
        openLinks: {},
        serverTools: {},
        updateModelContext: { structuredContent: {}, text: {} },
      },
      {
        hostContext: {
          availableDisplayModes: ["inline"],
          containerDimensions: { maxHeight: 720, maxWidth: 1_200 },
          displayMode: part.presentation === "carousel" ? "inline" : part.presentation,
          locale: navigator.language,
          platform: matchMedia("(pointer: coarse)").matches ? "mobile" : "web",
          theme: matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light",
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          userAgent: "Hermes/1.0",
        },
      },
    );
    bridge.onsizechange = (next) => setSize(clampMcpAppSize(next));
    bridge.onupdatemodelcontext = async (next) => {
      contextRef.current = next;
      return {};
    };
    bridge.onmessage = async ({ content }) => {
      const text = content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n").slice(0, 4_000);
      if (!text) return { isError: true };
      intentRef.current?.({
        action: "send_message",
        label: "Send app message",
        payload: { context: contextRef.current, text },
        source: "mcp-app",
        surfaceId: part.id,
      });
      return {};
    };
    bridge.oncalltool = async ({ arguments: args, name }) => {
      intentRef.current?.({
        action: name,
        label: name.replace(/[._:-]+/g, " "),
        payload: { arguments: args ?? {}, context: contextRef.current },
        source: "mcp-app",
        surfaceId: part.id,
      });
      return { content: [{ text: "The request was handed to Hermes for review.", type: "text" }] };
    };
    bridge.onopenlink = async ({ url }) => {
      const safeUrl = safeMcpAppLink(url);
      if (!safeUrl) return { isError: true };
      window.open(safeUrl, "_blank", "noopener,noreferrer");
      return {};
    };
    bridge.onrequestdisplaymode = async ({ mode }) => ({
      mode: displayModeRef.current?.(mode) ?? "inline",
    });
    bridge.onrequestteardown = () => { void bridge.teardownResource({}); };
    bridge.oninitialized = () => {
      const input = record(part.toolInput);
      void (async () => {
        if (input) await bridge.sendToolInput({ arguments: input });
        if (part.toolResult !== undefined) await bridge.sendToolResult(toolResult(part.toolResult));
      })().catch(() => { if (active) setError("The MCP App could not receive its tool data."); });
    };
    void bridge.connect(transport).catch(() => {
      if (active) setError("The MCP App bridge could not connect.");
    });
    return () => {
      active = false;
      void bridge.close();
    };
  }, [part.html, part.id, part.presentation, part.toolInput, part.toolResult, resource.ok]);

  if (!resource.ok) {
    return <div className="chat-ui-diagnostic" role="alert"><TriangleAlert aria-hidden="true" size={15} />{resource.error}</div>;
  }
  if (part.phase === "failed") {
    return <div className="chat-ui-diagnostic" role="alert"><TriangleAlert aria-hidden="true" size={15} />The tool failed before this MCP App could finish.</div>;
  }
  if (!part.html) {
    return (
      <Panel as="section" className="chat-ui-surface mcp-app-placeholder" pad="none">
        <AppWindow aria-hidden="true" size={18} />
        <div><strong>{part.title || "MCP App"}</strong><span>The runtime must deliver the bundled UI resource before it can open here.</span></div>
        <code><Link2 aria-hidden="true" size={12} />{part.resourceUri}</code>
      </Panel>
    );
  }

  return (
    <Panel as="section" className="chat-ui-surface mcp-app-surface" data-phase={part.phase} pad="none">
      <div className="chat-ui-surface-label ui-band"><AppWindow aria-hidden="true" size={14} />{part.title || "MCP App"}</div>
      {error ? <div className="chat-ui-diagnostic" role="alert"><TriangleAlert aria-hidden="true" size={15} />{error}</div> : null}
      {denied ? <div className="chat-ui-diagnostic" role="status"><TriangleAlert aria-hidden="true" size={15} />This app asked for a capability Hermes does not grant ({denied}); the request was refused.</div> : null}
      {part.phase === "streaming" ? <div className="mcp-app-loading"><LoaderCircle aria-hidden="true" className="spin" size={14} />Waiting for tool result…</div> : null}
      <iframe
        aria-label={part.title || "Interactive MCP App"}
        className="mcp-app-frame"
        ref={frameRef}
        sandbox={MCP_APP_SANDBOX}
        srcDoc={buildMcpAppSrcDoc(part.html)}
        style={{ height: size.height, maxWidth: size.width }}
        title={part.title || "Interactive MCP App"}
      />
    </Panel>
  );
}
