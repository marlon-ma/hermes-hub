import { ArrowUp, Cloud, Paperclip } from "lucide-react";

/** The placeholder a transcript loads into. Shared so a conversation opens the
 *  same way in the My Saad sidebar and on the agent surfaces.
 *
 *  Renders the FULL frame — status line, skeleton transcript, and a disabled
 *  real composer — so nothing jumps when the content lands: the loaded view
 *  replaces each placeholder in place instead of appearing under it. */
export function ChatHistorySkeleton({ placeholder = "Message Saad" }: { placeholder?: string }) {
  return (
    <div className="hermes-chat hermes-chat-full chat-skeleton-frame" aria-live="polite" aria-busy="true">
      <div className="runtime-line">
        <Cloud aria-hidden="true" size={14} />
        <span>Loading conversation…</span>
      </div>
      <div className="chat-transcript-shell">
        <div className="chat-transcript chat-transcript-full chat-skeleton" aria-hidden="true">
          <div className="skeleton-bubble skeleton-assistant" />
          <div className="skeleton-bubble skeleton-user" />
          <div className="skeleton-bubble skeleton-assistant" />
        </div>
      </div>
      <form aria-hidden="true" className="composer composer-rich">
        <div className="composer-input-row">
          <div className="composer-tools-left">
            <button className="composer-tool" disabled tabIndex={-1} type="button">
              <Paperclip aria-hidden="true" size={19} />
            </button>
          </div>
          <textarea disabled placeholder={placeholder} readOnly rows={1} tabIndex={-1} value="" />
          <div className="composer-tools-right">
            <button className="composer-send" disabled tabIndex={-1} type="button">
              <ArrowUp aria-hidden="true" size={18} />
            </button>
          </div>
        </div>
      </form>
      <p className="composer-disclaimer">Saad can make mistakes. Check important things.</p>
      <span className="sr-only">Loading conversation…</span>
    </div>
  );
}
