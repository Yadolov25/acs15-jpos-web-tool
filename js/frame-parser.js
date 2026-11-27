/**
 * Incremental parser for MII frames: AA | LEN | CMD | DATA | CHK | 2F
 *
 * The original Java implementation (SerialportServiceImpl.unpackHandle) is quite
 * forgiving: it drops garbage, resynchronises on the last 0xAA and validates the
 * checksum. This parser does the same but with strict length/checksum validation
 * and a hard resync on the first 0xAA of the stream.
 */

import { checksum8, FRAME_BEGIN, FRAME_END } from './protocol.js';
import { toHex } from './hex.js';

export class FrameParser {
  constructor({ onFrame, onGarbage } = {}) {
    this.buffer = new Uint8Array(0);
    this.onFrame = onFrame || (() => {});
    this.onGarbage = onGarbage || (() => {});
    this.frameCount = 0;
    this.errorCount = 0;
  }

  reset() {
    this.buffer = new Uint8Array(0);
  }

  /** Bytes that were not consumed (used when switching to raw YMODEM mode). */
  takeResidual() {
    const rest = this.buffer;
    this.buffer = new Uint8Array(0);
    return rest;
  }

  push(chunk) {
    if (!chunk || !chunk.length) return;
    const merged = new Uint8Array(this.buffer.length + chunk.length);
    merged.set(this.buffer, 0);
    merged.set(chunk, this.buffer.length);
    this.buffer = merged;
    this._parse();
  }

  _parse() {
    for (;;) {
      if (this.buffer.length === 0) return;

      const start = this.buffer.indexOf(FRAME_BEGIN);
      if (start < 0) {
        // Nothing but noise - keep the tail in case a frame header straddles chunks.
        if (this.buffer.length > 1) this.buffer = new Uint8Array(0);
        return;
      }
      if (start > 0) {
        this.onGarbage(this.buffer.slice(0, start));
        this.buffer = this.buffer.slice(start);
      }
      if (this.buffer.length < 2) return;

      const length = this.buffer[1];
      if (length < 1) {
        this.buffer = this.buffer.slice(1);
        continue;
      }
      const total = length + 4;
      if (this.buffer.length < total) return;

      const frame = this.buffer.slice(0, total);
      const okEnd = frame[total - 1] === FRAME_END;
      const okSum = checksum8(frame.subarray(0, total - 2)) === frame[total - 2];
      if (!okEnd || !okSum) {
        this.errorCount++;
        this.onGarbage(frame.slice(0, 1));
        this.buffer = this.buffer.slice(1);
        continue;
      }

      this.buffer = this.buffer.slice(total);
      this.frameCount++;
      this.onFrame({
        cmd: frame[2],
        data: frame.slice(3, total - 2),
        raw: frame,
        hex: toHex(frame),
      });
    }
  }
}
