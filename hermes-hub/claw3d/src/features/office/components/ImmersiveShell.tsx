"use client";

import {
  useCallback,
  useEffect,
  useRef,
  type MouseEvent,
  type ReactNode,
} from "react";
import { X } from "lucide-react";

const DEFAULT_CONTAINER_CLASS = "fixed inset-0 z-50";
const DEFAULT_CLOSE_BUTTON_CLASS =
  "absolute right-5 top-5 z-10 flex h-10 w-10 items-center justify-center rounded-full border border-white/15 bg-black/60 text-white/70 backdrop-blur-sm transition-colors hover:border-white/30 hover:text-white";
const DEFAULT_BADGE_CLASS = "pointer-events-none absolute right-6 top-6 z-10";
// Titles carry the product's brand face (--font-display = Nexa) so every
// takeover heading reads as the same app; titleClassName adds layout/palette
// on top rather than replacing the face.
const TITLE_BASE_CLASS = "font-[family-name:var(--font-display)]";

export type ImmersiveShellProps = {
  /** Accessible name for the takeover. Also seeds the default close-button label. */
  label: string;
  children?: ReactNode;
  /**
   * Enables the shared close chrome: Escape-to-close, the X button, and
   * backdrop clicks. Omit it for screens whose close chrome lives in a parent
   * overlay (e.g. the office CRT frames).
   */
  onClose?: () => void;
  /** Aria-label for the close button. Defaults to "Close {label}". */
  closeLabel?: string;
  /** Takeover container / backdrop classes. Defaults to a fixed full-screen layer. */
  className?: string;
  /**
   * Focus-frame classes. When set (or when focus is trapped) children render
   * inside a frame div that owns focus and anchors the close button, badge,
   * and title slots; otherwise those anchor to the takeover container itself.
   */
  contentClassName?: string;
  /** Palette / position classes for the close X button. */
  closeButtonClassName?: string;
  /** Optional heading slot rendered before the content. */
  title?: ReactNode;
  titleClassName?: string;
  /** Floating badge slot (e.g. a demo pill), pinned to the top-right by default. */
  badge?: ReactNode;
  badgeClassName?: string;
  /** Close when the backdrop itself is clicked. Defaults to true when onClose is set. */
  closeOnBackdropClick?: boolean;
  /** Contain focus within the shell while mounted. Defaults to true when onClose is set. */
  trapFocus?: boolean;
};

export function ImmersiveShell({
  label,
  children,
  onClose,
  closeLabel,
  className = DEFAULT_CONTAINER_CLASS,
  contentClassName,
  closeButtonClassName = DEFAULT_CLOSE_BUTTON_CLASS,
  title,
  titleClassName,
  badge,
  badgeClassName = DEFAULT_BADGE_CLASS,
  closeOnBackdropClick,
  trapFocus,
}: ImmersiveShellProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);

  const shouldTrapFocus = trapFocus ?? Boolean(onClose);
  const shouldCloseOnBackdrop = onClose
    ? (closeOnBackdropClick ?? true)
    : false;
  const hasFrame = contentClassName !== undefined || shouldTrapFocus;

  const handleKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (event.key === "Escape" && onClose) {
        event.stopPropagation();
        onClose();
      }
    },
    [onClose]
  );

  useEffect(() => {
    if (!onClose) return;
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [handleKeyDown, onClose]);

  useEffect(() => {
    if (!shouldTrapFocus) return;
    const frame = frameRef.current ?? rootRef.current;
    if (!frame) return;

    const previouslyFocused = document.activeElement as HTMLElement | null;
    frame.focus();

    const trap = (event: FocusEvent) => {
      if (!frame.contains(event.target as Node)) {
        event.stopPropagation();
        frame.focus();
      }
    };

    document.addEventListener("focusin", trap);
    return () => {
      document.removeEventListener("focusin", trap);
      previouslyFocused?.focus?.();
    };
  }, [shouldTrapFocus]);

  const handleBackdropClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!onClose || !shouldCloseOnBackdrop) return;
    if (event.target === event.currentTarget) onClose();
  };

  const chrome = (
    <>
      {title != null ? (
        <div
          className={
            titleClassName ? `${TITLE_BASE_CLASS} ${titleClassName}` : TITLE_BASE_CLASS
          }
        >
          {title}
        </div>
      ) : null}
      {children}
      {badge != null ? <div className={badgeClassName}>{badge}</div> : null}
      {onClose ? (
        <button
          type="button"
          onClick={onClose}
          aria-label={closeLabel ?? `Close ${label}`}
          className={closeButtonClassName}
        >
          <X className="h-4 w-4" />
        </button>
      ) : null}
    </>
  );

  return (
    <div
      ref={rootRef}
      role="dialog"
      aria-modal={onClose ? "true" : undefined}
      aria-label={label}
      className={className}
      onClick={handleBackdropClick}
    >
      {hasFrame ? (
        <div
          ref={frameRef}
          tabIndex={shouldTrapFocus ? -1 : undefined}
          className={contentClassName}
        >
          {chrome}
        </div>
      ) : (
        chrome
      )}
    </div>
  );
}
