/**
 * Scale device session: frame level request/response on top of SerialLink.
 *
 * Two traffic modes:
 *   - "frames" (default): every received chunk goes through FrameParser, which
 *     emits MII frames; requests are matched to responses by command byte.
 *   - "raw": during the bootloader phase the very same byte stream is handed to
 *     a ByteQueue so the YMODEM sender can consume it byte by byte, exactly like
 *     the Java tool (which used the port's InputStream directly).
 */

import { ByteQueue } from './byte-queue.js';
import { FrameParser } from './frame-parser.js';
import {
  CMD_NAMES,
  parseGrossWeight,
  parseStatus,
  parseUid,
  parseVersion,
  parseVidPid,
  parseWeight,
  requestGrossWeight,
  requestUid,
  requestVersion,
  requestWeight,
  requestVidPid,
} from './protocol.js';

export class Device {
  /**
   * @param {import('./serial.js').SerialLink} link
   * @param {{onTx?: Function, onRx?: Function, onGarbage?: Function}} [hooks]
   */
  constructor(link, hooks = {}) {
    this.link = link;
    this.hooks = hooks;
    this.queue = new ByteQueue();
    this.rawMode = false;
    this.pending = new Map();
    this.parser = new FrameParser({
      onFrame: (frame) => this._handleFrame(frame),
      onGarbage: (bytes) => {
        if (bytes.length > 1 && this.hooks.onGarbage) this.hooks.onGarbage(bytes);
      },
    });
    link.setSink(this.parser);
  }

  /* --------------------------------------------------------------- plumbing */

  async write(bytes) {
    if (this.hooks.onTx) this.hooks.onTx(bytes);
    await this.link.write(bytes);
  }

  _handleFrame(frame) {
    if (this.hooks.onRx) this.hooks.onRx(frame);
    const list = this.pending.get(frame.cmd);
    if (list && list.length) {
      const waiter = list.shift();
      if (!list.length) this.pending.delete(frame.cmd);
      clearTimeout(waiter.timer);
      waiter.resolve(frame);
    }
  }

  _dropPending(cmd, waiter) {
    const list = this.pending.get(cmd);
    if (!list) return;
    const index = list.indexOf(waiter);
    if (index >= 0) list.splice(index, 1);
    if (!list.length) this.pending.delete(cmd);
  }

  resetPending(reason) {
    for (const [cmd, list] of this.pending) {
      for (const waiter of list) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(reason || `Запрос 0x${cmd.toString(16)} отменён`));
      }
    }
    this.pending.clear();
  }

  /* ------------------------------------------------------------------ modes */

  /** Switch to YMODEM raw mode; returns the byte queue to read from. */
  enterRaw() {
    if (this.rawMode) return this.queue;
    this.rawMode = true;
    const residual = this.parser.takeResidual();
    this.parser.reset();
    this.queue.clear();
    if (residual.length) this.queue.push(residual);
    this.link.setSink(this.queue);
    return this.queue;
  }

  /** Back to MII frames (drops whatever the bootloader left in the buffer). */
  exitRaw() {
    this.rawMode = false;
    this.queue.clear();
    this.parser.reset();
    this.link.setSink(this.parser);
  }

  /* --------------------------------------------------------------- requests */

  /**
   * Send a frame and wait for the response with the same command byte.
   * @returns {Promise<{cmd:number, data:Uint8Array, raw:Uint8Array, hex:string}>}
   */
  async request(frame, cmd, timeoutMs = 2000, label) {
    const name = label || CMD_NAMES[cmd] || `0x${cmd.toString(16)}`;
    let waiter;
    const promise = new Promise((resolve, reject) => {
      waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          this._dropPending(cmd, waiter);
          reject(new Error(`Нет ответа на ${name} (${timeoutMs} мс)`));
        }, timeoutMs),
      };
      const list = this.pending.get(cmd) || [];
      list.push(waiter);
      this.pending.set(cmd, list);
    });

    try {
      await this.write(frame);
    } catch (err) {
      this._dropPending(cmd, waiter);
      clearTimeout(waiter.timer);
      throw err;
    }
    return promise;
  }

  /* ----------------------------------------------------------- convenience */

  async readVersion(timeoutMs = 3000) {
    const res = await this.request(requestVersion(), 14, timeoutMs, 'VERSION');
    return parseVersion(res.data);
  }

  async readUid(timeoutMs = 2500) {
    const res = await this.request(requestUid(), 29, timeoutMs, 'UID');
    return parseUid(res.data);
  }

  async readWeight(timeoutMs = 2500) {
    const res = await this.request(requestWeight(), 32, timeoutMs, 'WEIGHT');
    return parseWeight(res.data);
  }

  async readGrossWeight(mode, timeoutMs = 2500) {
    const res = await this.request(requestGrossWeight(mode), 33, timeoutMs, mode ? 'NET WEIGHT' : 'GROSS WEIGHT');
    return parseGrossWeight(res.data);
  }

  async readVidPid(type, timeoutMs = 2500) {
    const res = await this.request(requestVidPid(type), 30, timeoutMs, type === 1 ? 'VID' : 'PID');
    return parseVidPid(res.data);
  }

  /** Generic "first payload byte is a status" command. */
  async readStatus(frame, cmd, timeoutMs = 3000, label) {
    const res = await this.request(frame, cmd, timeoutMs, label);
    return parseStatus(res.data);
  }
}
