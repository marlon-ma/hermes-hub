import { A2uiMessageSchema, type A2uiMessage } from "@a2ui/web_core/v0_9";
import { isRecord, type A2UiPart } from "./chat-ui-parts.ts";

export const HERMES_A2UI_CATALOG_ID = "https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json";
const ACTION_NAME = /^[A-Za-z][A-Za-z0-9._:-]{0,79}$/;
const SUPPORTED_COMPONENTS = new Set([
  "AudioPlayer", "Button", "Card", "CheckBox", "ChoicePicker", "Column",
  "DateTimeInput", "Divider", "Icon", "Image", "List", "Modal", "Row",
  "Slider", "Tabs", "Text", "TextField", "Video",
]);

export type ValidatedA2UiSurface =
  | { messages: A2uiMessage[]; ok: true }
  | { error: string; ok: false };

function record(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

function messageSurfaceId(message: Record<string, unknown>): string | null {
  for (const key of ["createSurface", "updateComponents", "updateDataModel", "deleteSurface"]) {
    const body = record(message[key]);
    if (body && typeof body.surfaceId === "string") return body.surfaceId;
  }
  return null;
}

function actionNamesAreSafe(value: unknown, depth = 0): boolean {
  if (depth > 12 || value === null || typeof value !== "object") return depth <= 12;
  if (Array.isArray(value)) return value.every((item) => actionNamesAreSafe(item, depth + 1));
  const row = value as Record<string, unknown>;
  const event = record(row.event);
  if (event?.name !== undefined && (
    typeof event.name !== "string" || !ACTION_NAME.test(event.name)
  )) return false;
  return Object.values(row).every((item) => actionNamesAreSafe(item, depth + 1));
}

export function validateA2UiSurface(part: A2UiPart): ValidatedA2UiSurface {
  let sawCreate = false;
  let componentCount = 0;
  const messages: A2uiMessage[] = [];
  for (const rawMessage of part.messages) {
    const parsed = A2uiMessageSchema.safeParse(rawMessage);
    if (!parsed.success) return { error: "The A2UI message does not match protocol v0.9.", ok: false };
    const row = parsed.data as unknown as Record<string, unknown>;
    if (messageSurfaceId(row) !== part.surfaceId) {
      return { error: "The A2UI message tried to update a different surface.", ok: false };
    }
    const create = record(row.createSurface);
    if (create) {
      if (create.catalogId !== HERMES_A2UI_CATALOG_ID || sawCreate) {
        return { error: "The A2UI catalog is not supported.", ok: false };
      }
      sawCreate = true;
    }
    const update = record(row.updateComponents);
    if (update && Array.isArray(update.components)) {
      componentCount += update.components.length;
      if (componentCount > 500) return { error: "The A2UI surface has too many components.", ok: false };
      for (const component of update.components) {
        const definition = record(component);
        if (!definition || typeof definition.component !== "string" || !SUPPORTED_COMPONENTS.has(definition.component)) {
          return { error: "The A2UI surface uses an unsupported component.", ok: false };
        }
      }
    }
    if (!actionNamesAreSafe(row)) return { error: "The A2UI surface contains an invalid action.", ok: false };
    messages.push(parsed.data);
  }
  return sawCreate
    ? { messages, ok: true }
    : { error: "The A2UI surface is missing createSurface.", ok: false };
}
