export type ChatSelection = { conversationId: string; revision: number };

/** Session-local history cache and selection ownership, independent of React renders. */
export class ChatNavigation<T> {
  currentId: string;
  private selectionRevision = 0;
  private cache = new Map<string, T>();
  private versions = new Map<string, number>();
  private pending = new Map<string, Promise<T>>();
  private observers = new Map<string, Set<string>>();

  constructor(initialId: string) { this.currentId = initialId; }

  select(conversationId: string): ChatSelection {
    this.currentId = conversationId;
    this.selectionRevision += 1;
    return { conversationId, revision: this.selectionRevision };
  }

  isCurrent(selection: ChatSelection): boolean {
    return selection.conversationId === this.currentId && selection.revision === this.selectionRevision;
  }

  setRunning(conversationId: string, observer: string, running: boolean): boolean {
    const active = this.observers.get(conversationId) ?? new Set<string>();
    if (running) active.add(observer);
    else active.delete(observer);
    if (active.size) this.observers.set(conversationId, active);
    else this.observers.delete(conversationId);
    return active.size > 0;
  }

  peek(conversationId: string): T | undefined { return this.cache.get(conversationId); }

  record(conversationId: string, value: T): void {
    if (this.cache.get(conversationId) === value) return;
    this.invalidate(conversationId);
    this.cache.set(conversationId, value);
  }

  invalidate(conversationId: string): void {
    this.versions.set(conversationId, (this.versions.get(conversationId) ?? 0) + 1);
    this.cache.delete(conversationId);
    this.pending.delete(conversationId);
  }

  load(conversationId: string, fetchHistory: () => Promise<T>): Promise<T> {
    const existing = this.pending.get(conversationId);
    if (existing) return existing;
    const version = this.versions.get(conversationId) ?? 0;
    const request = fetchHistory().then((value) => {
      // A local send/snapshot or deletion after this GET started takes precedence.
      if ((this.versions.get(conversationId) ?? 0) === version) {
        this.cache.set(conversationId, value);
      }
      return this.cache.get(conversationId) ?? value;
    }).finally(() => {
      if (this.pending.get(conversationId) === request) this.pending.delete(conversationId);
    });
    this.pending.set(conversationId, request);
    return request;
  }
}
