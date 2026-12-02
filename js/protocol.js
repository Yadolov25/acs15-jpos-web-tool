/**
 * MII / JPOS wire protocol of the ACS-15 scale.
 *
 * Reverse engineered from StartJPosTools 2.2.1 (com.jc.modbus.* / com.jc.jpos.*).
 * Every builder below was validated byte-for-byte against the original Java
 * implementation (see _reverse/oracle/FrameOracle.java and tests/protocol.test.mjs).
 *
 * Frame layout (all values hex):
 *
 *   AA | LEN | CMD | DATA... | CHK | 2F
 *
 *   AA   - start of frame
 *   LEN  - payload length = 1 (cmd) + data.length
 *   CHK  - low byte of the sum of all preceding bytes (AA + LEN + CMD + DATA)
 *   2F   - end of frame
 *
 * Example: version request -> AA 01 0E B9 2F
 */

import { asciiBytes, u32be, u32beFrom, trimZeros } from './hex.js';

export const FRAME_BEGIN = 0xaa;
export const FRAME_END = 0x2f;

export const CMD = Object.freeze({
  UNIT: 7,
  VERSION: 14,
  UPDATE_FIRMWARE: 15,
  FIRMWARE_PASSWORD: 17,
  GRAVITY_ACCELERATION: 18,
  UID: 29,
  VID_PID: 30,
  WRITE_PID: 31,
  WEIGHT: 32,
  GROSS_WEIGHT: 33,
  QU_PI: 34,
  HUI_PI: 35,
  ZEROING: 36,
});

export const CMD_NAMES = Object.freeze({
  7: 'UNIT',
  14: 'VERSION',
  15: 'UPDATE_FIRMWARE',
  17: 'FIRMWARE_PASSWORD',
  18: 'GRAVITY',
  29: 'UID',
  30: 'VID_PID',
  31: 'WRITE_PID',
  32: 'WEIGHT',
  33: 'GROSS_WEIGHT',
  34: 'QU_PI (tare)',
  35: 'HUI_PI (get tare)',
  36: 'ZEROING',
});

export function checksum8(bytes) {
  let sum = 0;
  for (let i = 0; i < bytes.length; i++) sum = (sum + bytes[i]) & 0xff;
  return sum;
}

/** payload = [cmd, ...data] -> complete frame */
export function buildFrame(payload) {
  const frame = new Uint8Array(payload.length + 4);
  frame[0] = FRAME_BEGIN;
  frame[1] = payload.length;
  frame.set(payload, 2);
  frame[frame.length - 2] = checksum8(frame.subarray(0, frame.length - 2));
  frame[frame.length - 1] = FRAME_END;
  return frame;
}

function payload(cmd, data = []) {
  const out = new Uint8Array(1 + data.length);
  out[0] = cmd;
  out.set(data, 1);
  return out;
}

/* ------------------------------------------------------------------ requests */

export const requestVersion = () => buildFrame(payload(CMD.VERSION));
export const requestUid = () => buildFrame(payload(CMD.UID));
export const requestWeight = () => buildFrame(payload(CMD.WEIGHT));
export const requestTare = () => buildFrame(payload(CMD.QU_PI));
export const requestTareValue = () => buildFrame(payload(CMD.HUI_PI));
export const requestZero = () => buildFrame(payload(CMD.ZEROING));
export const requestFirmwareUpgrade = () => buildFrame(payload(CMD.UPDATE_FIRMWARE));

/** mode 0 = gross weight, 1 = net weight (original UI: Gross Weight / Net Weight buttons). */
export const requestGrossWeight = (mode) => buildFrame(payload(CMD.GROSS_WEIGHT, [mode & 0xff]));

/** type 1 = VID, 2 = PID. */
export const requestVidPid = (type) => buildFrame(payload(CMD.VID_PID, [type & 0xff]));

export const requestUnit = (mode) => buildFrame(payload(CMD.UNIT, [mode & 0xff]));

/**
 * Firmware password frame. NOTE: the original app passes a "mode" argument
 * (0 = verify, 1 = set) but the byte factory drops it, so both cases produce
 * exactly the same frame: 11 00 <8 password bytes>. Verified with the oracle.
 */
export function requestFirmwarePassword(password) {
  const bytes = asciiBytes(password);
  const data = new Uint8Array(1 + bytes.length);
  data[0] = 0x00;
  data.set(bytes, 1);
  return buildFrame(payload(CMD.FIRMWARE_PASSWORD, data));
}

/**
 * PID write. The original UI prefixes the value with "sern=", left pads it with
 * spaces to 21 characters, encodes it as ASCII and sends it inside the frame;
 * the caller passes the already padded ASCII string.
 */
export function requestWritePid(paddedAscii) {
  return buildFrame(payload(CMD.WRITE_PID, asciiBytes(paddedAscii)));
}

/** cityId 1 = GuangZhou, 2 = Moscow (per ActionCommand.COUNTRY_MAP). */
export const requestGravity = (cityId) => buildFrame(payload(CMD.GRAVITY_ACCELERATION, u32be(cityId)));

/**
 * Произвольная константа g: значение передаётся 4 байтами big-endian
 * в единицах 1/10000 (9.8156 -> 98156 -> 00 01 7F 8C).
 */
export const requestGravityValue = (g) => buildFrame(payload(CMD.GRAVITY_ACCELERATION, u32be(Math.round(Number(g) * 10000))));

/* ----------------------------------------------------------- response parsers */

const UNIT_NAMES = {
  1: { name: 'кг', negative: true },
  2: { name: 'г', negative: true },
  3: { name: '斤', negative: true },
  129: { name: 'кг', negative: false },
  130: { name: 'г', negative: false },
  131: { name: '斤', negative: false },
};

function scaleOf(raw) {
  const scale = raw & 0xff;
  return scale > 6 ? 6 : scale;
}

function weightValue(weightInt, scale) {
  return scale === 0 ? weightInt : weightInt / Math.pow(10, scale);
}

function formatWeight(value, scale) {
  return trimZeros(value.toFixed(Math.min(scale, 6)));
}

/** 0x0E: v1.v2.v3 */
export function parseVersion(data) {
  if (data.length < 3) return null;
  return `${data[0]}.${data[1]}.${data[2]}`;
}

/** 0x1D: 12 byte UID, uppercase hex (original app groups it 8 chars per block). */
export function parseUid(data) {
  let out = '';
  for (const b of data) out += (b & 0xff).toString(16).padStart(2, '0').toUpperCase();
  return out;
}

export function groupUid(uid) {
  return uid.replace(/(.{8})/g, '$1 ').trim();
}

/**
 * 0x20 net weight:
 *   [0]      unit  (1/2/3 negative kg/g/jin, 129/130/131 positive)
 *   [1]      scale (decimal places)
 *   [2..5]   net weight, 4 byte big endian
 *   [6]      status, 10 = steady
 *   [7..9]   tare weight, 3 byte big endian
 */
export function parseWeight(data) {
  if (data.length < 10) return null;
  const unit = UNIT_NAMES[data[0]] || { name: '?', negative: false };
  const scale = scaleOf(data[1]);
  let net = weightValue(u32beFrom(data, 2), scale);
  let tare = weightValue(((data[7] & 0xff) << 16) | ((data[8] & 0xff) << 8) | (data[9] & 0xff), scale);
  if (unit.negative) {
    net = -net;
    tare = -tare;
  }
  const status = data[6] & 0xff;
  return {
    unit: unit.name,
    scale,
    net,
    tare,
    netText: formatWeight(net, scale),
    tareText: formatWeight(tare, scale),
    status,
    steady: status === 10,
  };
}

/** 0x21 gross / net request response: same header, 4 byte weight. */
export function parseGrossWeight(data) {
  if (data.length < 6) return null;
  const unit = UNIT_NAMES[data[0]] || { name: '?', negative: false };
  const scale = scaleOf(data[1]);
  let value = weightValue(u32beFrom(data, 2), scale);
  if (unit.negative) value = -value;
  return { unit: unit.name, scale, value, text: formatWeight(value, scale) };
}

/** 0x11 / 0x12 / 0x22 / 0x23 / 0x24 / 0x0F / 0x07 status responses: first data byte. */
export function parseStatus(data) {
  return data.length ? data[0] & 0xff : 0xff;
}

/** 0x1E: ASCII text, e.g. "sern=..." or "mode=..." */
export function parseVidPid(data) {
  let out = '';
  for (const b of data) {
    if (b === 0) break;
    if (b >= 0x20 && b < 0x7f) out += String.fromCharCode(b);
  }
  return out.replace(/[\u0000-\u001f]/g, '').trim();
}

/** Left pad with spaces to `total` characters (StringUtils.stringHighZero). */
export function leftPadSpaces(str, total) {
  return str.length >= total ? str : ' '.repeat(total - str.length) + str;
}
