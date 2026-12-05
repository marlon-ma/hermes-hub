/**
 * Browser speech helpers — Web Speech API only, no external services.
 *
 * Dictation uses SpeechRecognition (webkit-prefixed in Chrome/Safari) and
 * spoken replies use speechSynthesis. Both are strictly capability-detected:
 * where the browser lacks them the affordances simply don't render, and no
 * audio ever leaves the page except through the browser's own engine.
 */

/* TypeScript's DOM lib does not ship SpeechRecognition types — declare the
 * minimal surface this code touches. */
export type MinimalSpeechRecognitionAlternative = { transcript: string };
export type MinimalSpeechRecognitionResult = {
  0: MinimalSpeechRecognitionAlternative;
  isFinal: boolean;
  length: number;
};
export type MinimalSpeechRecognitionEvent = {
  resultIndex: number;
  results: {
    [index: number]: MinimalSpeechRecognitionResult;
    length: number;
  };
};
export type MinimalSpeechRecognition = {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onend: (() => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onresult: ((event: MinimalSpeechRecognitionEvent) => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};

type SpeechRecognitionConstructor = new () => MinimalSpeechRecognition;

/** The dictation constructor, or null where the browser has none. */
export function getSpeechRecognition(): SpeechRecognitionConstructor | null {
  if (typeof window === "undefined") return null;
  const candidate = (window as unknown as {
    SpeechRecognition?: SpeechRecognitionConstructor;
    webkitSpeechRecognition?: SpeechRecognitionConstructor;
  });
  return candidate.SpeechRecognition ?? candidate.webkitSpeechRecognition ?? null;
}

export function canSpeakReplies(): boolean {
  return typeof window !== "undefined" && "speechSynthesis" in window;
}

/**
 * Roughly reduce Markdown to speakable prose: code blocks become a short
 * notice instead of being read character by character, links collapse to
 * their text, and formatting tokens drop away. Pure function.
 */
export function speechTextFromMarkdown(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " Code omitted. ")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/\|/g, " ")
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, "$1")
    .replace(/^[-=]{3,}\s*$/gm, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Sentence-sized chunks: Chrome's synthesis engine silently stalls on very
 *  long utterances, so one utterance per sentence group keeps it reliable. */
export function speechChunks(text: string, maxLength = 220): string[] {
  const sentences = text.match(/[^.!?\n]+[.!?]?\s*/g) ?? [];
  const chunks: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    if (current && current.length + sentence.length > maxLength) {
      chunks.push(current.trim());
      current = "";
    }
    current += sentence;
  }
  if (current.trim()) chunks.push(current.trim());
  return chunks;
}

/** Speak Markdown content aloud. Cancels anything already speaking. */
export function speakMarkdown(markdown: string): void {
  if (!canSpeakReplies()) return;
  const text = speechTextFromMarkdown(markdown);
  if (!text) return;
  window.speechSynthesis.cancel();
  for (const chunk of speechChunks(text)) {
    window.speechSynthesis.speak(new SpeechSynthesisUtterance(chunk));
  }
}

export function stopSpeaking(): void {
  if (canSpeakReplies()) window.speechSynthesis.cancel();
}
