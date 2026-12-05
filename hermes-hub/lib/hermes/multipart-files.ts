import "server-only";
import { createWriteStream, type WriteStream } from "node:fs";
import path from "node:path";

/**
 * Minimal streaming multipart/form-data receiver.
 *
 * `request.formData()` buffers every part in memory, which is a non-starter
 * for ~200MB export archives, and the repo carries no multipart dependency —
 * so file parts are streamed straight to disk with backpressure and only
 * small text fields are kept in memory.
 */

export class MultipartError extends Error {
  constructor(message: string, public readonly status = 400) {
    super(message);
    this.name = "MultipartError";
  }
}

export type SavedUpload = {
  /** Sanitized file name the part was saved under (unique within destDir). */
  fileName: string;
  /** Original client-supplied file name, for display only. */
  originalName: string;
  size: number;
};

export type MultipartResult = {
  fields: Record<string, string>;
  files: SavedUpload[];
  totalBytes: number;
};

const MAX_HEADER_BYTES = 16 * 1024;
const MAX_FIELD_BYTES = 4 * 1024;
const CRLFCRLF = Buffer.from("\r\n\r\n");

export function multipartBoundary(contentType: string | null): string | null {
  if (!contentType) return null;
  const [type, ...params] = contentType.split(";");
  if (type.trim().toLowerCase() !== "multipart/form-data") return null;
  for (const param of params) {
    const eq = param.indexOf("=");
    if (eq === -1) continue;
    if (param.slice(0, eq).trim().toLowerCase() !== "boundary") continue;
    let value = param.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    // RFC 2046 boundary charset; anything else is a malformed request.
    if (/^[0-9a-zA-Z'()+_,\-./:=? ]{1,70}$/.test(value) && !value.endsWith(" ")) return value;
    return null;
  }
  return null;
}

function sanitizeFileName(raw: string, taken: Set<string>): string {
  const base = path.basename(raw.replaceAll("\\", "/")).trim();
  let clean = base.replace(/[^0-9a-zA-Z._-]+/g, "_").replace(/^[._]+/, "").slice(0, 120);
  if (!clean) clean = "upload";
  let candidate = clean;
  for (let index = 1; taken.has(candidate.toLowerCase()); index += 1) {
    candidate = `${index}_${clean}`.slice(0, 127);
  }
  taken.add(candidate.toLowerCase());
  return candidate;
}

function partHeaders(block: string): { fileName: string | null; name: string } {
  let name = "";
  let fileName: string | null = null;
  for (const line of block.split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon === -1) continue;
    if (line.slice(0, colon).trim().toLowerCase() !== "content-disposition") continue;
    for (const piece of line.slice(colon + 1).split(";")) {
      const eq = piece.indexOf("=");
      if (eq === -1) continue;
      const key = piece.slice(0, eq).trim().toLowerCase();
      let value = piece.slice(eq + 1).trim();
      if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
      if (key === "name") name = value;
      if (key === "filename" && value) fileName = value;
    }
  }
  return { fileName, name };
}

function writeChunk(stream: WriteStream, chunk: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(chunk, (error) => (error ? reject(error) : resolve()));
  });
}

function closeStream(stream: WriteStream): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.once("error", reject);
    stream.end(() => resolve());
  });
}

/**
 * Streams every file part of `body` into `destDir` and collects non-file
 * fields. Throws MultipartError (400/413) on malformed input or size limits;
 * the caller owns cleanup of destDir on failure.
 */
export async function saveMultipartFiles(
  body: ReadableStream<Uint8Array>,
  boundary: string,
  destDir: string,
  limits: { maxFiles: number; maxTotalBytes: number },
): Promise<MultipartResult> {
  const delimiter = Buffer.from(`\r\n--${boundary}`);
  const fields: Record<string, string> = {};
  const files: SavedUpload[] = [];
  const taken = new Set<string>();
  let totalBytes = 0;

  // Virtual leading CRLF so the very first `--boundary` matches `delimiter`.
  let buffer = Buffer.from("\r\n");
  let state: "boundary" | "headers" | "body" | "done" = "boundary";
  let sink: WriteStream | null = null;
  let current: { fileName: string | null; name: string; originalName: string; size: number } | null = null;
  let fieldValue = "";

  const finishPart = async () => {
    if (sink) {
      await closeStream(sink);
      sink = null;
    }
    if (current) {
      if (current.fileName) {
        files.push({ fileName: current.fileName, originalName: current.originalName, size: current.size });
      } else if (current.name) {
        fields[current.name] = fieldValue;
      }
    }
    current = null;
    fieldValue = "";
  };

  const consumeBody = async (data: Buffer) => {
    if (!current) return;
    if (sink) {
      current.size += data.length;
      totalBytes += data.length;
      if (totalBytes > limits.maxTotalBytes) {
        throw new MultipartError("The upload is larger than the allowed size.", 413);
      }
      await writeChunk(sink, data);
      return;
    }
    fieldValue += data.toString("utf8");
    if (fieldValue.length > MAX_FIELD_BYTES) {
      throw new MultipartError("A form field is too large.");
    }
  };

  const step = async (final: boolean): Promise<boolean> => {
    if (state === "boundary") {
      if (buffer.length < 2) return false;
      const marker = buffer.subarray(0, 2).toString("latin1");
      if (marker === "--") {
        state = "done";
        return false;
      }
      if (marker !== "\r\n") throw new MultipartError("Malformed multipart payload.");
      buffer = buffer.subarray(2);
      state = "headers";
      return true;
    }
    if (state === "headers") {
      const end = buffer.indexOf(CRLFCRLF);
      if (end === -1) {
        if (buffer.length > MAX_HEADER_BYTES) throw new MultipartError("Multipart headers are too large.");
        if (final) throw new MultipartError("Malformed multipart payload.");
        return false;
      }
      const { fileName, name } = partHeaders(buffer.subarray(0, end).toString("utf8"));
      buffer = buffer.subarray(end + CRLFCRLF.length);
      current = { fileName: null, name, originalName: fileName ?? "", size: 0 };
      if (fileName !== null) {
        if (files.length >= limits.maxFiles) {
          throw new MultipartError(`Upload at most ${limits.maxFiles} files at a time.`);
        }
        current.fileName = sanitizeFileName(fileName, taken);
        sink = createWriteStream(path.join(destDir, current.fileName), { flags: "wx", mode: 0o600 });
      }
      state = "body";
      return true;
    }
    if (state === "body") {
      const at = buffer.indexOf(delimiter);
      if (at !== -1) {
        await consumeBody(buffer.subarray(0, at));
        buffer = buffer.subarray(at + delimiter.length);
        await finishPart();
        state = "boundary";
        return true;
      }
      if (final) throw new MultipartError("Malformed multipart payload.");
      // Flush everything that cannot still be a partial delimiter match.
      const keep = delimiter.length - 1;
      if (buffer.length > keep) {
        await consumeBody(buffer.subarray(0, buffer.length - keep));
        buffer = buffer.subarray(buffer.length - keep);
      }
      return false;
    }
    return false;
  };

  // `state` is reassigned inside step(); reading it through a closure keeps
  // the declared union type (TS otherwise narrows to the initializer).
  const finished = () => state === "done";
  try {
    for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      while (await step(false)) {
        /* advance until more input is needed */
      }
      if (finished()) break;
    }
    while (!finished() && (await step(true))) {
      /* drain what is already buffered */
    }
    if (!finished()) throw new MultipartError("Malformed multipart payload.");
    return { fields, files, totalBytes };
  } finally {
    if (sink !== null) {
      await closeStream(sink).catch(() => undefined);
    }
  }
}
