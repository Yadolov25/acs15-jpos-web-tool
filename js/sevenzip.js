/**
 * Распаковка 7z-архивов с прошивкой в браузере (7-Zip 24.09, WASM).
 *
 * Полноценный 7-Zip в WASM: понимает 7z/ZIP/RAR/TAR и шифрование 7zAES
 * (пароль передаётся ключом -p). Модуль одноразовый: после callMain()
 * экземпляр «завершается», поэтому на каждую попытку создаётся новый.
 */

import SevenZip from './vendor/7zwasm/7zz.es6.js';

const ARCHIVE = '/work/firmware.7z';
const OUT_DIR = '/work/out';

function readBin(fs, dir) {
  let entries;
  try {
    entries = fs.readdir(dir);
  } catch {
    return null;
  }
  for (const name of entries) {
    if (name === '.' || name === '..') continue;
    const path = `${dir}/${name}`;
    let stat;
    try {
      stat = fs.stat(path);
    } catch {
      continue;
    }
    if (fs.isDir(stat.mode)) {
      const nested = readBin(fs, path);
      if (nested) return nested;
      continue;
    }
    if (/\.bin$/i.test(name)) {
      return { name, bytes: fs.readFile(path) };
    }
  }
  return null;
}

async function runExtract(data, password) {
  const sevenZip = await SevenZip();
  const { FS } = sevenZip;

  try {
    FS.mkdir('/work');
  } catch {
    /* уже есть */
  }
  try {
    FS.mkdir(OUT_DIR);
  } catch {
    /* уже есть */
  }

  FS.writeFile(ARCHIVE, new Uint8Array(data));

  // -p всегда: с пустым значением 7-Zip не спрашивает пароль в stdin (иначе страница зависает)
  const args = ['x', ARCHIVE, '-y', '-bd', `-o${OUT_DIR}`, `-p${password || ''}`];

  let code = 0;
  try {
    code = sevenZip.callMain(args);
  } catch (err) {
    code = typeof err === 'number' ? err : 1;
  }

  const bin = readBin(FS, OUT_DIR);
  return { code, bin };
}

/**
 * Достать прошивку (.bin) из 7z-архива.
 * @param {File} file
 * @param {string} [password]
 * @returns {Promise<{name: string, bytes: Uint8Array}>}
 */
export async function extractFirmwareFrom7z(file, password = '') {
  const data = new Uint8Array(await file.arrayBuffer());

  const attempt = await runExtract(data, password);
  if (attempt.bin) {
    return { name: attempt.bin.name, bytes: attempt.bin.bytes };
  }

  if (!password) {
    const error = new Error('ENCRYPTED');
    error.code = 'ENCRYPTED';
    throw error;
  }

  throw new Error(attempt.code ? 'не удалось извлечь прошивку — вероятно, неверный пароль' : 'в архиве нет файла .bin');
}
