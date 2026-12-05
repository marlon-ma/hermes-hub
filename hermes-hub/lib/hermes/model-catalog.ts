// The provider/model catalog behind "How Saad thinks" (/connections).
//
// Curated, not exhaustive: every id listed here is a real, stable API model id
// verified against the provider's own docs or observed running in this stack
// (gpt-5.4 is what the personal runtime is configured with today). Anything
// newer a person needs can be typed into the custom-id field — the catalog is
// a menu, never a gate. Shared by the picker UI and the API-side validation.

export type CatalogModel = {
  id: string;
  label: string;
  /** One short clause: what this model is for. */
  note: string;
};

export type CatalogProvider = {
  id: "deepseek" | "openai" | "anthropic" | "google" | "openrouter";
  label: string;
  /** Single glyph used for the provider mark chip. */
  mark: string;
  keyHint: string;
  models: CatalogModel[];
};

export const MODEL_CATALOG: CatalogProvider[] = [
  {
    id: "deepseek",
    label: "DeepSeek",
    mark: "D",
    keyHint: "API key from platform.deepseek.com",
    models: [
      { id: "deepseek-v4-flash", label: "DeepSeek V4 Flash", note: "Fast, low-cost tasks" },
      { id: "deepseek-v4-pro", label: "DeepSeek V4 Pro", note: "Codex integration arrives early August 2026 — use Flash until then" },
    ],
  },
  {
    id: "openai",
    label: "OpenAI",
    mark: "O",
    keyHint: "API key from platform.openai.com",
    models: [
      { id: "gpt-5.4", label: "GPT-5.4", note: "The model Saad runs on today" },
    ],
  },
  {
    id: "anthropic",
    label: "Anthropic",
    mark: "A",
    keyHint: "API key from console.anthropic.com",
    models: [
      { id: "claude-opus-5", label: "Claude Opus 5", note: "Deep reasoning and long agentic work" },
      { id: "claude-sonnet-5", label: "Claude Sonnet 5", note: "Fast, near-Opus quality" },
      { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", note: "Fastest, for simple tasks" },
    ],
  },
  {
    id: "google",
    label: "Google AI",
    mark: "G",
    keyHint: "API key from aistudio.google.com",
    models: [
      { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", note: "Strong reasoning, long context" },
      { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", note: "Fast and inexpensive" },
    ],
  },
  {
    id: "openrouter",
    label: "OpenRouter",
    mark: "R",
    keyHint: "API key from openrouter.ai — any hosted model",
    models: [
      { id: "deepseek/deepseek-chat", label: "DeepSeek Chat (routed)", note: "Via OpenRouter" },
      { id: "openai/gpt-5.4", label: "GPT-5.4 (routed)", note: "Via OpenRouter" },
    ],
  },
];

// Custom ids are allowed everywhere; this only rejects strings that could not
// possibly be a model id (spaces, control chars, absurd length).
export const MODEL_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._\/:-]{0,127}$/;

export function isValidModelId(value: string): boolean {
  return MODEL_ID_PATTERN.test(value);
}
