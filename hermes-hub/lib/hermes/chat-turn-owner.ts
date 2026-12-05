/**
 * Synchronous, render-independent ownership for one browser chat turn.
 *
 * React state is intentionally not used as the lock: two click handlers can run
 * in the same tick before `setIsRunning(true)` is rendered.  A monotonically
 * increasing token also lets an old async `finally` prove it no longer owns the
 * shared controller/UI refs before clearing them.
 */
export class ChatTurnOwner {
  private activeToken: number | null = null;
  private nextToken = 1;

  acquire(): number | null {
    if (this.activeToken !== null) return null;
    const token = this.nextToken;
    this.nextToken += 1;
    this.activeToken = token;
    return token;
  }

  owns(token: number): boolean {
    return this.activeToken === token;
  }

  release(token: number): boolean {
    if (!this.owns(token)) return false;
    this.activeToken = null;
    return true;
  }
}
