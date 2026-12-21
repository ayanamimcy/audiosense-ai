/** Own resources until the live session takes over, including late permission responses. */
export class Startup {
  private cleanup: Array<() => void> = [];
  private cancelled = false;

  own<T>(value: T, release: (item: T) => void): T {
    if (this.cancelled) {
      release(value);
      throw new DOMException('Capture cancelled', 'AbortError');
    }
    this.cleanup.push(() => release(value));
    return value;
  }

  commit() {
    this.cleanup = [];
  }

  cancel() {
    this.cancelled = true;
    for (const release of this.cleanup.splice(0).reverse()) release();
  }
}
