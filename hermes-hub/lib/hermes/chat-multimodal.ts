const IMAGE_DATA_URL = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/;
const MAX_IMAGE_BYTES = 3_000_000;
const MAX_TOTAL_IMAGE_BYTES = 4_000_000;

export type RuntimeChatMessage = string | Array<
  | { type: "text"; text: string }
  | { type: "image_url"; image_url: { url: string; detail: "auto" } }
>;

export class InvalidChatAttachmentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidChatAttachmentError";
  }
}

type ImageAttachmentInput = {
  dataUrl?: unknown;
  mimeType?: unknown;
  name?: unknown;
};

function imageMagicMatches(mimeType: string, bytes: Buffer) {
  if (mimeType === "image/png") return bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
  if (mimeType === "image/jpeg") return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  if (mimeType === "image/gif") return bytes.subarray(0, 6).toString("ascii") === "GIF87a" || bytes.subarray(0, 6).toString("ascii") === "GIF89a";
  if (mimeType === "image/webp") return bytes.subarray(0, 4).toString("ascii") === "RIFF" && bytes.subarray(8, 12).toString("ascii") === "WEBP";
  return false;
}

export function parseImageAttachments(value: unknown) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 3) throw new InvalidChatAttachmentError("Attach up to 3 images.");
  let totalBytes = 0;
  return value.map((item) => {
    const attachment = item as ImageAttachmentInput;
    if (!attachment || typeof attachment !== "object" || typeof attachment.dataUrl !== "string") {
      throw new InvalidChatAttachmentError("An attached image is invalid.");
    }
    const match = IMAGE_DATA_URL.exec(attachment.dataUrl);
    if (!match || attachment.mimeType !== match[1]) {
      throw new InvalidChatAttachmentError("Images must be PNG, JPEG, WebP, or GIF.");
    }
    const bytes = Buffer.from(match[2], "base64");
    totalBytes += bytes.length;
    if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES || totalBytes > MAX_TOTAL_IMAGE_BYTES || !imageMagicMatches(match[1], bytes)) {
      throw new InvalidChatAttachmentError("Attached images are too large or invalid.");
    }
    return { dataUrl: attachment.dataUrl, mimeType: match[1] };
  });
}

export function buildRuntimeChatMessage(message: string, attachments: ReturnType<typeof parseImageAttachments>): RuntimeChatMessage {
  if (attachments.length === 0) return message;
  return [
    { type: "text", text: message || "Please review the attached image." },
    ...attachments.map((attachment) => ({
      type: "image_url" as const,
      image_url: { url: attachment.dataUrl, detail: "auto" as const },
    })),
  ];
}
