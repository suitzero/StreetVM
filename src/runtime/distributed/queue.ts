/** The scheduler's ready queues: one per level of the grain tree. */
import type { Path } from './tree.js';

export interface QueueEntry { path: Path; ticket: number }

/**
 * A level's ready grains, oldest first. Grains are taken from the middle (a worker takes the first grain it
 * owns) without moving the rest: the slot is cleared, and the front moves past cleared and dead slots.
 * 2026-12-31: an array spliced in the middle made a queue of 20,000 grains cost seconds.
 */
export class ReadyQueue {
  private items: (QueueEntry | null)[] = [];
  private head = 0;

  push(e: QueueEntry): void {
    this.items.push(e);
  }

  /** At the front: a grain put back goes first. */
  unshift(e: QueueEntry): void {
    if (this.head > 0) this.items[--this.head] = e;
    else this.items.unshift(e);
  }

  /**
   * Among the first 256 live entries, the first that `mine` accepts; else, if `steal`, the first live one.
   * undefined if nothing is taken (the queue may still hold grains for other workers).
   */
  take(isLive: (e: QueueEntry | null) => e is QueueEntry, mine: (path: Path) => boolean, steal: boolean): Path | undefined {
    const items = this.items;
    while (this.head < items.length && !isLive(items[this.head])) items[this.head++] = null;
    if (this.head >= items.length) {
      this.items = [];
      this.head = 0;
      return undefined;
    }
    let seen = 0;
    for (let i = this.head; i < items.length && seen < 256; i++) {
      const e = items[i];
      if (!isLive(e)) { items[i] = null; continue; }
      seen++;
      if (mine(e.path)) {
        items[i] = null;
        this.compact();
        return e.path;
      }
    }
    if (!steal) return undefined;
    const e = items[this.head]!;
    items[this.head++] = null;
    this.compact();
    return e.path;
  }

  private compact(): void {
    if (this.head > 1024 && this.head * 2 > this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
  }
}
