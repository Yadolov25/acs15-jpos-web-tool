/**
 * Virtual ACS-15 + virtual serial link.
 *
 * Purpose: exercise the whole application (frames, weight polling, password,
 * YMODEM flashing) without hardware, and let the UI be demonstrated or tested on
 * a machine that has no scale connected. Enable with the "Демо" button or ?demo=1.
 *
 * The emulator understands:
 *   - every MII command the tool sends (version, UID, weight, tare, zero,
 *     VID/PID, password, gravity, update request)
 *   - the ASCII bootloader entry commands "update" / "menu"
 *   - a complete YMODEM receiver (header block, 1K/128B blocks, CRC16, EOT,
 *     final empty block) that stores the received image and "reflashes" itself
 */

import { FrameParser } from './frame-parser.js';
import { buildFrame, CMD } from './protocol.js';
import { asciiBytes } from './hex.js';
import { crc16 } from './ymodem.js';

const ACK = 0x06;
const NAK = 0x15;
const EOT = 0x04;
const CAN = 0x18;
const REQUEST_CRC16 = 0x43;

function bytesToText(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += String.fromCharCode(bytes[i]);
  return out;
}

function concat(list) {
  let length = 0;
  for (const item of list) length += item.length;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const item of list) {
    out.set(item, offset);
    offset += item.length;
  }
  return out;
}

export class DemoScale {
  constructor(emit) {
    this.emit = emit;
    this.mode = 'app';
    this.parser = new FrameParser({ onFrame: (frame) => this.handleFrame(frame) });
    this.textTail = '';
    this.version = [3, 11, 6];
    this.uid = [0x00, 0x32, 0x00, 0x0e, 0x34, 0x38, 0x33, 0x31, 0x37, 0x34, 0x31, 0x33];
    this.vid = 'mode=0 vid=1A86';
    this.pid = 'sern=DEMO0001';
    this.password = 'Tst12345';
    this.weightGrams = 1234;
    this.tareGrams = 0;
    this.unitCode = 129; // kg, positive
    this.decimals = 3;
    this.timer = null;

    this.rx = new Uint8Array(0);
    this.header = null;
    this.declaredSize = 0;
    this.blocks = [];
    this.expected = 1;
    this.received = null;
    this.finished = false;
  }

  start() {
    this.mode = 'app';
    this.parser.reset();
    this.rx = new Uint8Array(0);
    this.stopTick();
    this.timer = setInterval(() => {
      this.weightGrams = Math.max(0, this.weightGrams + Math.round((Math.random() - 0.5) * 4));
    }, 400);
  }

  stop() {
    this.stopTick();
  }

  stopTick() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  receive(bytes) {
    if (this.mode === 'bootloader') {
      this.feedYmodem(bytes);
      return;
    }
    const text = bytesToText(bytes);
    // Only ASCII chunks may be bootloader entry commands ("update" / "menu").
    if (/^[\x20-\x7e\r\n]*$/.test(text)) {
      this.textTail = (this.textTail + text).slice(-40);
      if (/Gmode/i.test(this.textTail)) {
        this.textTail = '';
        this.emit(asciiBytes('X5VID=1A86;MODE=0\r\n'));
        return;
      }
      if (/update|menu/.test(this.textTail)) {
        this.enterBootloader();
        return;
      }
    }
    this.parser.push(bytes);
  }

  /* --------------------------------------------------------- application mode */

  send(cmd, data = []) {
    const payload = new Uint8Array(1 + data.length);
    payload[0] = cmd;
    payload.set(data, 1);
    this.emit(buildFrame(payload));
  }

  sendWeight(cmd) {
    const grams = this.weightGrams;
    const scaled = grams * Math.pow(10, this.decimals - 3);
    const value = Math.round(scaled);
    const net = [(value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];
    const tare = [
      (this.tareGrams >>> 16) & 0xff,
      (this.tareGrams >>> 8) & 0xff,
      this.tareGrams & 0xff,
    ];
    if (cmd === CMD.WEIGHT) {
      this.send(cmd, [this.unitCode, this.decimals, ...net, 10, ...tare]);
    } else {
      this.send(cmd, [this.unitCode, this.decimals, ...net]);
    }
  }

  handleFrame(frame) {
    const { cmd, data } = frame;
    switch (cmd) {
      case CMD.VERSION:
        this.send(cmd, this.version);
        break;
      case CMD.UID:
        this.send(cmd, this.uid);
        break;
      case CMD.WEIGHT:
        this.sendWeight(cmd);
        break;
      case CMD.GROSS_WEIGHT:
        this.sendWeight(CMD.GROSS_WEIGHT);
        break;
      case CMD.QU_PI:
        this.send(cmd, [0]);
        break;
      case CMD.HUI_PI:
        this.sendWeight(CMD.HUI_PI);
        break;
      case CMD.ZEROING:
        this.send(cmd, [0]);
        break;
      case CMD.UNIT:
        this.send(cmd, [0]);
        break;
      case CMD.VID_PID: {
        const text = data[0] === 1 ? this.vid : this.pid;
        this.send(cmd, asciiBytes(text));
        break;
      }
      case CMD.WRITE_PID: {
        let text = '';
        for (const b of data) if (b >= 0x20 && b < 0x7f) text += String.fromCharCode(b);
        this.pid = text.trim();
        this.send(cmd, [0]);
        break;
      }
      case CMD.FIRMWARE_PASSWORD: {
        let text = '';
        for (let i = 1; i < data.length; i++) text += String.fromCharCode(data[i]);
        this.send(cmd, [text === this.password ? 0 : 1]);
        break;
      }
      case CMD.GRAVITY_ACCELERATION:
        this.send(cmd, [0]);
        break;
      case CMD.UPDATE_FIRMWARE:
        this.send(cmd, [0]);
        break;
      default:
        break;
    }
  }

  /* ------------------------------------------------------------- bootloader */

  enterBootloader() {
    this.textTail = '';
    this.mode = 'bootloader';
    this.parser.reset();
    this.header = null;
    this.blocks = [];
    this.expected = 1;
    this.declaredSize = 0;
    this.received = null;
    this.finished = false;
    this.rx = new Uint8Array(0);
    this.stopTick();
    // The bootloader asks for a file: 'C' every 300 ms until the first block.
    const request = () => {
      if (this.mode === 'bootloader' && !this.header) this.emit(Uint8Array.of(REQUEST_CRC16));
    };
    request();
    this.timer = setInterval(request, 300);
  }

  feedYmodem(bytes) {
    const merged = new Uint8Array(this.rx.length + bytes.length);
    merged.set(this.rx, 0);
    merged.set(bytes, this.rx.length);
    this.rx = merged;

    for (;;) {
      if (!this.rx.length) return;
      const start = this.rx[0];

      if (start === EOT) {
        this.rx = this.rx.slice(1);
        this.emit(Uint8Array.of(ACK, REQUEST_CRC16));
        continue;
      }
      if (start === CAN) {
        this.rx = new Uint8Array(0);
        return;
      }
      const blockSize = start === 0x02 ? 1024 : start === 0x01 ? 128 : 0;
      if (!blockSize) {
        this.rx = this.rx.slice(1);
        continue;
      }
      const total = 3 + blockSize + 2;
      if (this.rx.length < total) return;

      const packet = this.rx.slice(0, total);
      this.rx = this.rx.slice(total);
      this.handlePacket(packet, blockSize);
    }
  }

  handlePacket(packet, blockSize) {
    const sequence = packet[1];
    const inverse = packet[2];
    const block = packet.slice(3, 3 + blockSize);
    const crc = crc16(block);
    const valid = inverse === (~sequence & 0xff) && packet[3 + blockSize] === ((crc >> 8) & 0xff) && packet[4 + blockSize] === (crc & 0xff);
    if (!valid) {
      this.emit(Uint8Array.of(NAK));
      return;
    }

    if (sequence === 0) {
      const empty = block.every((b) => b === 0);
      if (empty) {
        // Final block of the batch: transfer finished.
        this.complete();
        this.emit(Uint8Array.of(ACK));
        return;
      }
      if (block[0] === 0x1a) {
        this.emit(Uint8Array.of(ACK, REQUEST_CRC16));
        return;
      }
      this.header = block;
      let end = block.indexOf(0);
      if (end < 0) end = block.length;
      const name = bytesToText(block.slice(0, end));
      const rest = bytesToText(block.slice(end + 1)).split('\u0000')[0];
      const sizePart = rest.split(' ')[0];
      this.declaredSize = Number.parseInt(sizePart, 10) || 0;
      this.fileName = name;
      this.emit(Uint8Array.of(ACK, REQUEST_CRC16));
      return;
    }

    if (sequence !== this.expected) {
      this.emit(Uint8Array.of(NAK));
      return;
    }
    this.expected++;
    this.blocks.push(block);
    this.emit(Uint8Array.of(ACK));
  }

  /** Test hook: answer the last packet with NAK (simulates a corrupted block). */
  emitNak() {
    this.emit(Uint8Array.of(NAK));
  }

  complete() {
    this.textTail = '';
    const payload = concat(this.blocks);
    this.received = this.declaredSize > 0 ? payload.slice(0, this.declaredSize) : payload;
    this.finished = true;
    this.mode = 'app';
    this.stopTick();
    this.parser.reset();
    this.version = [3, 11, 6];
    this.timer = setInterval(() => {
      this.weightGrams = Math.max(0, this.weightGrams + Math.round((Math.random() - 0.5) * 4));
    }, 400);
  }
}

/** Drop-in replacement for SerialLink backed by the emulator. */
export class DemoLink {
  constructor() {
    this.port = null;
    this.sink = null;
    this.rxBytes = 0;
    this.txBytes = 0;
    this.onError = null;
    this.onClose = null;
    this.scale = new DemoScale((bytes) => this._emit(bytes));
  }

  static get supported() {
    return true;
  }

  get isOpen() {
    return !!this.port;
  }

  setSink(sink) {
    this.sink = sink;
  }

  async open() {
    this.port = { demo: true };
    this.scale.start();
  }

  async write(bytes) {
    this.txBytes += bytes.length;
    this.scale.receive(bytes);
  }

  async close() {
    this.scale.stop();
    this.port = null;
    if (this.onClose) this.onClose();
  }

  _emit(bytes) {
    this.rxBytes += bytes.length;
    if (this.sink) this.sink.push(bytes);
  }
}
