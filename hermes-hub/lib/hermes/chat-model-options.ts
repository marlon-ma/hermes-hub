// The model menu behind the chat header switcher (both workspaces).
//
// Governance boundary: the company workspace may only run models the company
// pays for (the "company" catalog below). A member's own bring-your-own-key
// models live in My Saad only and are never offered in Ask Stack — company
// traffic must never spend a personal key. The catalog here is the v1 set the
// Company Brain settings already certifies; the manager-configured catalog
// (step 2) will replace the constant with the org's enabled list.
export type ChatModelOption = {
  id: string;
  label: string;
  note?: string;
  /** Provider slug for personal BYOK options; absent for company-paid models. */
  provider?: string;
  source: "company" | "personal";
};

export const CHAT_COMPANY_MODELS: ChatModelOption[] = [
  {
    id: "openai-codex/gpt-5.6-terra",
    label: "Terra",
    note: "Everyday default",
    source: "company",
  },
  {
    id: "openai-codex/gpt-5.6-sol",
    label: "Sol",
    note: "Deep technical work",
    source: "company",
  },
  {
    id: "openai-codex/gpt-5.6-luna",
    label: "Luna",
    note: "Fast, light tasks",
    source: "company",
  },
];

export const CHAT_COMPANY_MODEL_IDS = new Set(CHAT_COMPANY_MODELS.map((option) => option.id));
