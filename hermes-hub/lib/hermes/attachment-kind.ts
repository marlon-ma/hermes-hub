/**
 * What a kanban attachment is, decided from its file name.
 *
 * Attachments are files an agent wrote under `kanban/attachments/<task>/` in
 * its own container. The worker lists them as name/size/mtime only, so the
 * Hub decides how to serve and render each one here: one table drives the
 * API route's Content-Type, the drawer's viewer choice, the card's badge and
 * the download's MIME. Unknown extensions fall through to a plain download —
 * never to "open in a new tab as octet-stream".
 */

export type AttachmentViewer =
  | "markdown" | "text" | "code" | "table" | "json" | "html" | "image" | "pdf" | "office" | "download";

export type AttachmentKind = {
  /** Short badge for the card ("MD", "CSV", "PNG"). */
  label: string;
  /** How the drawer renders it. */
  viewer: AttachmentViewer;
  /** What the API serves it as. */
  mime: string;
  /** True when the body is text the Hub fetches and shows in-app. */
  textual: boolean;
  /** Fenced-block language for the code viewer. */
  language?: string;
};

const TEXT = (label: string, viewer: AttachmentViewer, mime: string, language?: string): AttachmentKind => ({
  label, viewer, mime, textual: true, ...(language ? { language } : {}),
});
const BINARY = (label: string, viewer: AttachmentViewer, mime: string): AttachmentKind => ({
  label, viewer, mime, textual: false,
});

const BY_EXTENSION: Record<string, AttachmentKind> = {
  md: TEXT("MD", "markdown", "text/markdown; charset=utf-8"),
  markdown: TEXT("MD", "markdown", "text/markdown; charset=utf-8"),
  mdx: TEXT("MDX", "markdown", "text/markdown; charset=utf-8"),
  txt: TEXT("TXT", "text", "text/plain; charset=utf-8"),
  log: TEXT("LOG", "text", "text/plain; charset=utf-8"),
  csv: TEXT("CSV", "table", "text/csv; charset=utf-8"),
  tsv: TEXT("TSV", "table", "text/tab-separated-values; charset=utf-8"),
  json: TEXT("JSON", "json", "application/json; charset=utf-8", "json"),
  jsonl: TEXT("JSONL", "code", "application/x-ndjson; charset=utf-8", "json"),
  yaml: TEXT("YAML", "code", "application/yaml; charset=utf-8", "yaml"),
  yml: TEXT("YAML", "code", "application/yaml; charset=utf-8", "yaml"),
  toml: TEXT("TOML", "code", "application/toml; charset=utf-8", "toml"),
  xml: TEXT("XML", "code", "application/xml; charset=utf-8", "xml"),
  // HTML and SVG are rendered inside a sandboxed frame / <img>; the route
  // serves them as attachments so a direct navigation never runs them on
  // the Hub's origin.
  html: TEXT("HTML", "html", "text/html; charset=utf-8"),
  htm: TEXT("HTML", "html", "text/html; charset=utf-8"),
  svg: BINARY("SVG", "image", "image/svg+xml"),
  py: TEXT("PY", "code", "text/x-python; charset=utf-8", "python"),
  ts: TEXT("TS", "code", "text/typescript; charset=utf-8", "typescript"),
  tsx: TEXT("TSX", "code", "text/typescript; charset=utf-8", "typescript"),
  js: TEXT("JS", "code", "text/javascript; charset=utf-8", "javascript"),
  jsx: TEXT("JSX", "code", "text/javascript; charset=utf-8", "javascript"),
  mjs: TEXT("JS", "code", "text/javascript; charset=utf-8", "javascript"),
  sql: TEXT("SQL", "code", "application/sql; charset=utf-8", "sql"),
  sh: TEXT("SH", "code", "text/x-shellscript; charset=utf-8", "bash"),
  bash: TEXT("SH", "code", "text/x-shellscript; charset=utf-8", "bash"),
  go: TEXT("GO", "code", "text/x-go; charset=utf-8", "go"),
  rs: TEXT("RS", "code", "text/x-rust; charset=utf-8", "rust"),
  css: TEXT("CSS", "code", "text/css; charset=utf-8", "css"),
  diff: TEXT("DIFF", "code", "text/x-diff; charset=utf-8", "diff"),
  patch: TEXT("PATCH", "code", "text/x-diff; charset=utf-8", "diff"),
  png: BINARY("PNG", "image", "image/png"),
  jpg: BINARY("JPG", "image", "image/jpeg"),
  jpeg: BINARY("JPG", "image", "image/jpeg"),
  gif: BINARY("GIF", "image", "image/gif"),
  webp: BINARY("WEBP", "image", "image/webp"),
  pdf: BINARY("PDF", "pdf", "application/pdf"),
  // Office files preview as PDF when the runtime image has LibreOffice
  // (`?preview=pdf` on the attachment route); otherwise they download.
  docx: BINARY("DOCX", "office", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"),
  xlsx: BINARY("XLSX", "office", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"),
  pptx: BINARY("PPTX", "office", "application/vnd.openxmlformats-officedocument.presentationml.presentation"),
  doc: BINARY("DOC", "office", "application/msword"),
  ppt: BINARY("PPT", "office", "application/vnd.ms-powerpoint"),
  xls: BINARY("XLS", "office", "application/vnd.ms-excel"),
  odt: BINARY("ODT", "office", "application/vnd.oasis.opendocument.text"),
  odp: BINARY("ODP", "office", "application/vnd.oasis.opendocument.presentation"),
  zip: BINARY("ZIP", "download", "application/zip"),
  tar: BINARY("TAR", "download", "application/x-tar"),
  gz: BINARY("GZ", "download", "application/gzip"),
  mp3: BINARY("MP3", "download", "audio/mpeg"),
  mp4: BINARY("MP4", "download", "video/mp4"),
  wav: BINARY("WAV", "download", "audio/wav"),
};

const UNKNOWN: AttachmentKind = BINARY("FILE", "download", "application/octet-stream");

/** The extension after the last dot, lower-cased; "" when there is none. */
export function attachmentExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

export function attachmentKind(name: string): AttachmentKind {
  return BY_EXTENSION[attachmentExtension(name)] ?? UNKNOWN;
}

/** Kinds whose bytes may be executed by a browser if navigated to directly. */
export function attachmentIsActiveContent(kind: AttachmentKind): boolean {
  return kind.viewer === "html" || kind.mime === "image/svg+xml";
}

/** Largest attachment the Hub will stream (the upstream kanban's own cap). */
export const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;

/** Largest textual attachment the drawer will render in-app. Bigger ones
 *  still download; the viewer just refuses to build a 20 MB DOM. */
export const ATTACHMENT_MAX_INLINE_BYTES = 4 * 1024 * 1024;

/** Cap on rows the table viewer renders — enough to skim, not enough to
 *  freeze the tab on a million-line export. */
export const ATTACHMENT_TABLE_MAX_ROWS = 1000;

/**
 * Minimal RFC 4180 parser for the table viewer: quoted fields, doubled
 * quotes, CRLF. Returns rows of cells; a trailing empty line is dropped.
 */
export function parseDelimited(text: string, delimiter: "," | "\t"): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (char === '"') {
        if (text[index + 1] === '"') { cell += '"'; index += 1; }
        else quoted = false;
      } else {
        cell += char;
      }
      continue;
    }
    if (char === '"') { quoted = true; continue; }
    if (char === delimiter) { row.push(cell); cell = ""; continue; }
    if (char === "\r") continue;
    if (char === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; continue; }
    cell += char;
  }
  if (cell.length > 0 || row.length > 0) { row.push(cell); rows.push(row); }
  return rows.filter((entry, index) => !(index === rows.length - 1 && entry.length === 1 && entry[0] === ""));
}
