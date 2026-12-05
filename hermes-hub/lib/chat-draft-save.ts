/** Debounce typing, but flush synchronously when its conversation leaves the screen. */
export class ChatDraftSave {
  private save: (value: string) => void;
  private pending: string | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(save: (value: string) => void) { this.save = save; }

  schedule(value: string): void {
    clearTimeout(this.timer);
    this.pending = value;
    this.timer = setTimeout(() => this.flush(), 400);
  }

  flush(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.pending === undefined) return;
    const value = this.pending;
    this.pending = undefined;
    this.save(value);
  }

  clear(): void {
    this.pending = "";
    this.flush();
  }
}
