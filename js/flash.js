/**
 * Firmware update sequence, lifted 1:1 from StartJPosTools 2.2.1
 * (MainFrame.handleUpdateFirmwareDataEvent + UploadTask.perFormTask/send).
 *
 * Normal path (device runs the application firmware):
 *   1. verify the 8 character firmware password          frame 11 00 <pwd>
 *   2. request update mode                               frame 0F, status must be 0
 *   3. wait 3 s (UPDATE_FIRMWARE_SLEEP_TIME)
 *   4. send ASCII "update\r\n"  -> bootloader takes over the port
 *   5. YMODEM upload
 *
 * Bootloader path (device already sits in the bootloader, version label 0.0.0):
 *   1. send ASCII "menu\r\n"
 *   2. wait 2 s (SEND_MENU_SLEEP_TIME)
 *   3. YMODEM upload (no password, no 0F frame)
 */

import { asciiBytes } from './hex.js';
import { CMD, parseStatus, requestFirmwarePassword, requestFirmwareUpgrade } from './protocol.js';
import { YModemSender } from './ymodem.js';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class FirmwareError extends Error {}

/**
 * Verify (and, on the device side, register) the firmware password.
 * @returns {Promise<boolean>}
 */
export async function verifyFirmwarePassword(device, password, timeoutMs = 3000) {
  const frame = requestFirmwarePassword(password);
  const response = await device.request(frame, CMD.FIRMWARE_PASSWORD, timeoutMs, 'FIRMWARE_PASSWORD');
  return parseStatus(response.data) === 0;
}

/**
 * @param {object} options
 * @param {import('./device.js').Device} options.device
 * @param {import('./serial.js').SerialLink} options.link
 * @param {{name:string,size:number,mtimeMs:number,data:Uint8Array}} options.file
 * @param {string} [options.password]
 * @param {boolean} [options.bootloaderMode]
 * @param {(msg:string, level?:string)=>void} [options.onLog]
 * @param {(percent:number)=>void} [options.onProgress]
 * @returns {Promise<{version: string|null}>}
 */
export async function flashFirmware({
  device,
  link,
  file,
  password,
  bootloaderMode = false,
  onLog = () => {},
  onProgress = () => {},
}) {
  if (!file || !file.data || !file.data.length) throw new FirmwareError('Файл прошивки не выбран');

  if (bootloaderMode) {
    onLog('Устройство уже в загрузчике: отправка "menu"', 'info');
    device.enterRaw();
    await link.write(asciiBytes('menu\r\n'));
    await sleep(2000);
  } else {
    if (!password || password.length !== 8) throw new FirmwareError('Пароль прошивки должен содержать 8 символов');

    onLog('Проверка пароля прошивки', 'info');
    const verified = await verifyFirmwarePassword(device, password);
    if (!verified) throw new FirmwareError('Устройство отклонило пароль прошивки');
    onLog('Пароль принят', 'success');

    onLog('Запрос режима обновления (0F)', 'info');
    const response = await device.request(requestFirmwareUpgrade(), CMD.UPDATE_FIRMWARE, 6000, 'UPDATE_FIRMWARE');
    const status = parseStatus(response.data);
    if (status !== 0) {
      throw new FirmwareError(`Устройство не готово к обновлению (status ${status})`);
    }
    onLog('Устройство готово, пауза 3 с перед передачей', 'success');
    await sleep(3000);

    device.enterRaw();
    await link.write(asciiBytes('update\r\n'));
  }

  const sender = new YModemSender({
    queue: device.queue,
    write: (bytes) => link.write(bytes),
    log: (message, level) => onLog(message, level || 'info'),
    onProgress: (sent, total) => onProgress((sent / total) * 100),
  });

  await sender.send({ name: file.name, size: file.data.length, mtimeMs: file.mtimeMs, data: file.data });
  onProgress(100);
  onLog('Файл прошивки передан полностью', 'success');

  device.exitRaw();

  // The scale reboots after a successful transfer; give it time and try to
  // read the new firmware version back (the original tool did not verify).
  await sleep(2500);
  let version = null;
  for (let attempt = 0; attempt < 6 && !version; attempt++) {
    if (!link.isOpen) break; // the scale re-enumerated its USB port
    try {
      version = await device.readVersion(1500);
    } catch {
      await sleep(700);
    }
  }
  return { version };
}
