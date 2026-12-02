/**
 * Распаковка RAR-архивов с прошивкой прямо в браузере.
 *
 * Используется WASM-порт официального unrar (node-unrar-js, MIT), собранный в
 * js/vendor/unrar. Поддерживаются RAR4/RAR5, в том числе с паролем.
 */

import { createExtractorFromData } from './vendor/unrar/index.esm.js';

let wasmPromise = null;

function loadWasm() {
  if (!wasmPromise) {
    wasmPromise = fetch(new URL('./vendor/unrar/js/unrar.wasm', import.meta.url)).then((response) => {
      if (!response.ok) throw new Error(`не удалось загрузить unrar.wasm (HTTP ${response.status})`);
      return response.arrayBuffer();
    });
  }
  return wasmPromise;
}

async function openArchive(file, password) {
  const data = new Uint8Array(await file.arrayBuffer());
  const extractor = await createExtractorFromData({
    data,
    password: password || '',
    wasmBinary: await loadWasm(),
  });
  const headers = [...extractor.getFileList().fileHeaders];
  return { extractor, headers };
}

/** Список файлов в архиве (без папок). */
export async function listRarEntries(file, password = '') {
  const { headers } = await openArchive(file, password);
  return headers
    .filter((header) => !(header.flags && header.flags.directory))
    .map((header) => ({ name: header.name, size: header.unpSize }));
}

/**
 * Достать прошивку (.bin) из архива.
 * @returns {Promise<{name: string, bytes: Uint8Array}>}
 */
export async function extractFirmwareFromRar(file, password) {
  const { extractor, headers } = await openArchive(file, password);

  const bins = headers.filter(
    (header) => /\.bin$/i.test(header.name) && !(header.flags && header.flags.directory),
  );
  if (!bins.length) {
    const names = headers.map((header) => header.name).join(', ') || 'пусто';
    throw new Error(`в архиве нет файла .bin (внутри: ${names})`);
  }

  const result = extractor.extract({ files: bins.map((header) => header.name) });
  for (const item of result.files) {
    const name = item.fileHeader.name;
    if (item.extraction && /\.bin$/i.test(name)) {
      return { name: name.split('/').pop(), bytes: item.extraction };
    }
  }
  throw new Error('не удалось извлечь прошивку — вероятно, неверный пароль');
}
