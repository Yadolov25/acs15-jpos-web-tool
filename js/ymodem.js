/**
 * YMODEM sender, byte-for-byte compatible with com.jc.ymodem.Modem#send /
 * com.jc.ymodem.YModem#send as used by StartJPosTools 2.2.1.
 *
 * Sequence replicated from the decompiled UploadTask:
 *
 *   1. wait for the receiver to ask for data ('C' = CRC16, NAK = 1 byte checksum)
 *   2. header block 0: "<file name>\0<size> <mtime in octal>", zero padded to 128
 *   3. wait for 'C' again (the ACK of block 0 is skipped, like the Java loop)
 *   4. data: whole 1024 byte reads are sent as 1K (STX) blocks, the last
 *      incomplete read is split into 128 byte (SOH) blocks padded with 0x1A
 *   5. EOT, wait for ACK (up to 10 times, 1 s each)
 *   6. wait for 'C', then a final empty block 0 (end of batch)
 */

export const YM = Object.freeze({
  SOH: 0x01,
  STX: 0x02,
  EOT: 0x04,
  ACK: 0x06,
  NAK: 0x15,
  CAN: 0x18,
  CPMEOF: 0x1a,
  REQUEST_CRC16: 0x43, // 'C'
});

/** CRC-16/XMODEM (poly 0x1021, init 0x0000) - identical to com.jc.ymodem.CRC16. */
export function crc16(bytes) {
  let crc = 0;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= (bytes[i] & 0xff) << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x8000) !== 0 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

/** 1 byte checksum used when the receiver answers NAK instead of 'C' (com.jc.ymodem.CRC8). */
export function checksum(bytes) {
  let sum = 0;
  for (let i = 0; i < bytes.length; i++) sum = (sum + bytes[i]) & 0xff;
  return sum;
}

function asciiBytes(str) {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
  return out;
}

/** Header block payload: name \0 size " " octal(mtime). Zero padded (never 0x1A). */
export function buildHeaderField(name, size, mtimeMs) {
  const mtime = Math.floor((mtimeMs || Date.now()) / 1000);
  const text = `${name}\u0000${size} ${mtime.toString(8)}`;
  const bytes = asciiBytes(text);
  const field = new Uint8Array(128);
  field.set(bytes.subarray(0, 128), 0);
  return field;
}

export class YModemAbort extends Error {}

export class YModemSender {
  /**
   * @param {object} opts
   * @param {import('./byte-queue.js').ByteQueue} opts.queue raw byte queue
   * @param {(bytes: Uint8Array) => Promise<void>} opts.write serial writer
   * @param {(msg: string, level?: string) => void} [opts.log]
   * @param {(sent: number, total: number) => void} [opts.onProgress]
   */
  constructor({ queue, write, log, onProgress, timeouts } = {}) {
    this.queue = queue;
    this.write = write;
    this.log = log || (() => {});
    this.onProgress = onProgress || (() => {});
    const t = timeouts || {};
    this.startTimeout = t.start ?? 60000;
    this.blockTimeout = t.block ?? 30000;
    this.eotTimeout = t.eot ?? 1000;
    this.crcMode = true;
    this.bytesSent = 0;
  }

  /**
   * @param {{name: string, size: number, mtimeMs: number, data: Uint8Array}} file
   */
  async send(file) {
    const { data } = file;
    this.bytesSent = 0;
    this.crcMode = await this._waitForReceiver(this.startTimeout);
    this.log(this.crcMode ? 'Загрузчик готов (CRC16)' : 'Загрузчик готов (контрольная сумма)', 'info');

    const header = buildHeaderField(file.name, data.length, file.mtimeMs);
    await this._sendPacket(this._buildPacket(0, header, 128));

    // The device ACKs the header and immediately sends 'C' again.
    await this._waitForReceiver(this.startTimeout);

    const CHUNK = 1024;
    let sequence = 1;
    let offset = 0;
    while (offset < data.length) {
      const chunk = data.subarray(offset, Math.min(offset + CHUNK, data.length));
      offset += chunk.length;

      if (chunk.length === CHUNK) {
        await this._sendPacket(this._buildPacket(sequence++, chunk, CHUNK));
      } else {
        for (let inner = 0; inner < chunk.length; inner += 128) {
          const part = chunk.subarray(inner, Math.min(inner + 128, chunk.length));
          await this._sendPacket(this._buildPacket(sequence++, part, 128));
        }
      }
      this.bytesSent = offset;
      this.onProgress(offset, data.length);
    }

    await this._sendEot();

    // YMODEM batch: the receiver asks for the next file, we answer with an empty block 0.
    await this._waitForReceiver(this.startTimeout);
    await this._sendPacket(this._buildPacket(0, new Uint8Array(128), 128));
    this.log('Передача файла завершена', 'success');
  }

  /** @returns {Promise<boolean>} true = CRC16 mode, false = checksum mode */
  async _waitForReceiver(timeoutMs) {
    const byte = await this.queue.readUntilAny([YM.REQUEST_CRC16, YM.NAK], timeoutMs);
    return byte === YM.REQUEST_CRC16;
  }

  _buildPacket(sequence, chunk, blockSize) {
    const crcLength = this.crcMode ? 2 : 1;
    const packet = new Uint8Array(3 + blockSize + crcLength);
    packet[0] = blockSize === 1024 ? YM.STX : YM.SOH;
    packet[1] = sequence & 0xff;
    packet[2] = ~sequence & 0xff;

    const block = new Uint8Array(blockSize).fill(YM.CPMEOF);
    block.set(chunk.subarray(0, blockSize), 0);
    packet.set(block, 3);

    if (this.crcMode) {
      const crc = crc16(block);
      packet[3 + blockSize] = (crc >> 8) & 0xff;
      packet[4 + blockSize] = crc & 0xff;
    } else {
      packet[3 + blockSize] = checksum(block);
    }
    return packet;
  }

  async _sendPacket(packet) {
    const label = `${packet[0] === YM.STX ? '1K' : '128B'} #${packet[1]}`;
    let errors = 0;
    while (errors < 10) {
      await this.write(packet);
      let answer;
      try {
        answer = await this.queue.readUntilAny([YM.ACK, YM.NAK, YM.CAN], this.blockTimeout);
      } catch (err) {
        if (err.name !== 'TimeoutError') throw err;
        errors++;
        this.log(`Тайм-аут ответа на блок ${label} (${errors}/10)`, 'warn');
        continue;
      }
      if (answer === YM.ACK) return;
      if (answer === YM.NAK) {
        errors++;
        this.log(`NAK на блок ${label}, повтор (${errors}/10)`, 'warn');
        continue;
      }
      if (answer === YM.CAN) throw new YModemAbort('Устройство прервало передачу (CAN)');
    }
    throw new Error(`Блок ${label} не принят после 10 попыток`);
  }

  async _sendEot() {
    for (let attempt = 0; attempt < 10; attempt++) {
      await this.write(Uint8Array.of(YM.EOT));
      try {
        const answer = await this.queue.readByte(this.eotTimeout);
        if (answer === YM.ACK) return;
        if (answer === YM.CAN) throw new YModemAbort('Устройство прервало передачу (CAN)');
      } catch (err) {
        if (err.name !== 'TimeoutError') throw err;
      }
    }
  }
}
