export type RuntimeSseEvent<TPayload = Record<string, unknown>> = {
  eventName: string;
  payload: TPayload;
};

/** Splits SSE lines without assuming HTTP chunks end at character or CRLF
 * boundaries. CR terminates a line immediately; a following LF is consumed
 * even when it arrives in a different chunk. JSON policy belongs to callers. */
export class RuntimeSseFrames {
  private readonly decoder = new TextDecoder();
  private line = "";
  private lines: string[] = [];
  private afterCr = false;

  push(chunk: Uint8Array | undefined, final = false): string[] {
    const frames: string[] = [];
    const finishLine = () => {
      if (this.line) this.lines.push(this.line);
      else if (this.lines.length) {
        frames.push(this.lines.join("\n"));
        this.lines = [];
      }
      this.line = "";
    };
    for (const character of this.decoder.decode(chunk, { stream: !final })) {
      if (this.afterCr && character === "\n") { this.afterCr = false; continue; }
      this.afterCr = character === "\r";
      if (character === "\r" || character === "\n") finishLine();
      else this.line += character;
    }
    if (final) {
      finishLine();
      if (this.lines.length) frames.push(this.lines.join("\n"));
      this.lines = [];
      this.afterCr = false;
    }
    return frames;
  }
}

/** JSON decoding errors remain visible to the consumer; the server outcome
 * tracker uses the same framing while retaining its conservative error policy. */
export class RuntimeSseDecoder<TPayload = Record<string, unknown>> {
  private readonly frames = new RuntimeSseFrames();

  push(chunk: Uint8Array | undefined, final = false): RuntimeSseEvent<TPayload>[] {
    return this.frames.push(chunk, final).flatMap((frame) => this.parseFrame(frame));
  }

  private parseFrame(frame: string): RuntimeSseEvent<TPayload>[] {
    let eventName = "message";
    const dataLines: string[] = [];
    for (const line of frame.split("\n")) {
      if (line.startsWith("event:")) eventName = line.slice(6).trim();
      if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
    }
    if (dataLines.length === 0) return [];
    return [{ eventName, payload: JSON.parse(dataLines.join("\n")) as TPayload }];
  }
}

export async function consumeRuntimeSse<TPayload>(
  response: Response,
  onEvent: (event: RuntimeSseEvent<TPayload>) => void,
): Promise<void> {
  if (!response.body) throw new Error("Saad returned an empty stream.");
  const reader = response.body.getReader();
  const decoder = new RuntimeSseDecoder<TPayload>();
  let completed = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      for (const event of decoder.push(value, done)) onEvent(event);
      if (done) {
        completed = true;
        return;
      }
    }
  } finally {
    // A handler failure (run.failed/cancelled) or a browser-side interruption
    // must release this attachment. The Hub's tracked stream treats cancel as
    // detach and continues draining the runtime until its terminal ledger write.
    if (!completed) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
