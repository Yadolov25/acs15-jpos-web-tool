/**
 * Buffered byte queue with promise based readers.
 * Used as the raw "sink" while the scale bootloader (YMODEM) is talking.
 */

export class TimeoutError extends Error {
  constructor(message = 'timeout') {
    super(message);
    this.name = 'TimeoutError';
  }
}

export class ByteQueue {
  constructor() {
    this.buffer = new Uint8Array(0);
    this.wakeups = [];
  }

  get length() {
    return this.buffer.length;
  }

  push(chunk) {
    if (!chunk || !chunk.length) return;
    const merged = new Uint8Array(this.buffer.length + chunk.length);
    merged.set(this.buffer, 0);
    merged.set(chunk, this.buffer.length);
    this.buffer = merged;
    this._wake();
  }

  clear() {
    this.buffer = new Uint8Array(0);
  }

  /** Take everything buffered so far (and clear it). */
  take() {
    const out = this.buffer;
    this.buffer = new Uint8Array(0);
    return out;
  }

  _wake() {
    const pending = this.wakeups;
    this.wakeups = [];
    for (const fn of pending) fn();
  }

  _wait(timeoutMs) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        this.wakeups = this.wakeups.filter((fn) => fn !== onData);
        reject(new TimeoutError());
      }, Math.max(0, timeoutMs));
      const onData = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      this.wakeups.push(onData);
    });
  }

  /** Wait until at least n bytes are buffered, then consume them. */
  async read(n, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (this.buffer.length < n) {
      const left = deadline - Date.now();
      if (left <= 0) throw new TimeoutError();
      await this._wait(left);
    }
    const out = this.buffer.slice(0, n);
    this.buffer = this.buffer.slice(n);
    return out;
  }

  /** Consume one byte. */
  async readByte(timeoutMs) {
    const bytes = await this.read(1, timeoutMs);
    return bytes[0];
  }

  /**
   * Discard bytes until one of `codes` is seen, return it.
   * This mirrors Modem.waitReceiverRequest(), which skips every byte that is
   * not 'C' (0x43) or NAK (0x15).
   */
  async readUntilAny(codes, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    const wanted = new Set(codes);
    for (;;) {
      while (this.buffer.length === 0) {
        const left = deadline - Date.now();
        if (left <= 0) throw new TimeoutError();
        await this._wait(left);
      }
      const byte = this.buffer[0];
      this.buffer = this.buffer.slice(1);
      if (wanted.has(byte)) return byte;
    }
  }
}
