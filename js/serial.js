/**
 * Thin wrapper around the Web Serial API (Chrome / Edge).
 *
 * Mirrors the behaviour the Java tool got from jSerialComm:
 *   8 data bits, 1 stop bit, no parity, no flow control, raw binary traffic.
 *
 * A single read pump pushes every received chunk into the current sink
 * (a FrameParser in command mode, a ByteQueue in YMODEM mode), so both
 * protocols share one reader - exactly like the original app, which used the
 * same SerialPort input stream for frames and for the YMODEM upload.
 */

export const BAUD_RATES = [9600, 115200, 19200, 38400, 57600, 230400];

export class SerialLink {
  constructor() {
    this.port = null;
    this.reader = null;
    this.writer = null;
    this.sink = null;
    this.closing = false;
    this.rxBytes = 0;
    this.txBytes = 0;
    this.onError = null;
    this.onClose = null;
    this.pumpTask = null;
  }

  static get supported() {
    return typeof navigator !== 'undefined' && !!navigator.serial;
  }

  static async grantedPorts() {
    if (!SerialLink.supported) return [];
    return navigator.serial.getPorts();
  }

  static async requestPort() {
    return navigator.serial.requestPort();
  }

  static describePort(port) {
    const info = port.getInfo ? port.getInfo() : {};
    const vid = info.usbVendorId != null ? `VID ${info.usbVendorId.toString(16).padStart(4, '0').toUpperCase()}` : '';
    const pid = info.usbProductId != null ? `PID ${info.usbProductId.toString(16).padStart(4, '0').toUpperCase()}` : '';
    return [vid, pid].filter(Boolean).join(' · ') || 'USB serial';
  }

  get isOpen() {
    return !!this.port;
  }

  setSink(sink) {
    this.sink = sink;
  }

  async open(port, baudRate) {
    if (this.port) throw new Error('Порт уже открыт');
    await port.open({
      baudRate,
      dataBits: 8,
      stopBits: 1,
      parity: 'none',
      flowControl: 'none',
      bufferSize: 64 * 1024,
    });
    this.port = port;
    this.closing = false;
    this.rxBytes = 0;
    this.txBytes = 0;
    this.writer = port.writable.getWriter();
    this.pumpTask = this._pump();
  }

  async _pump() {
    const port = this.port;
    while (port && port.readable && !this.closing) {
      let reader;
      try {
        reader = port.readable.getReader();
      } catch {
        break;
      }
      this.reader = reader;
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          if (value && value.length) {
            this.rxBytes += value.length;
            if (this.sink) this.sink.push(value);
          }
        }
      } catch (err) {
        if (!this.closing && this.onError) this.onError(err);
      } finally {
        try {
          reader.releaseLock();
        } catch {
          /* already released */
        }
        this.reader = null;
      }
      if (!port.readable) break;
    }
    if (!this.closing && this.onClose) this.onClose();
  }

  async write(bytes) {
    if (!this.port || !this.writer) throw new Error('Порт не открыт');
    this.txBytes += bytes.length;
    await this.writer.write(bytes);
  }

  async close() {
    if (!this.port) return;
    this.closing = true;
    try {
      if (this.reader) await this.reader.cancel();
    } catch {
      /* ignore */
    }
    try {
      if (this.writer) {
        await this.writer.close();
        this.writer.releaseLock();
      }
    } catch {
      try {
        this.writer && this.writer.releaseLock();
      } catch {
        /* ignore */
      }
    }
    this.writer = null;
    const port = this.port;
    this.port = null;
    try {
      await port.close();
    } catch (err) {
      if (this.onError) this.onError(err);
    }
    this.sink = null;
    this.closing = false;
    if (this.onClose) this.onClose();
  }
}
