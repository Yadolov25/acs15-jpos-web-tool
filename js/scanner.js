/**
 * ACS-15 — проверка стационарного сканера Mindeo MD8600 (режим HID-JPOS).
 *
 * Повторяет логику OPOS-теста из пакета Mindeo (MDScannerOPOSTest.exe):
 *   1. Open        — открыть устройство
 *   2. Claim       — захватить его
 *   3. Device Enable — начать принимать данные
 * и показывает то же, что окна утилиты: сырые данные, декодированную строку,
 * тип штрих-кода, счётчик и флажок Decode Data.
 *
 * В браузере доступны два пути:
 *   - WebHID   — прямое чтение HID-отчётов сканера (Chrome, localhost/https);
 *   - клавиатура — перехват ввода, если сканер эмулирует клавиатуру.
 */

const $ = (id) => document.getElementById(id);

/* ------------------------------------------------------------------- helpers */

function toHex(bytes) {
  if (!bytes || !bytes.length) return '';
  const out = [];
  for (const byte of bytes) out.push(byte.toString(16).toUpperCase().padStart(2, '0'));
  return out.join(' ');
}

function asciiBytes(text) {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) out[i] = text.charCodeAt(i) & 0xff;
  return out;
}

function bytesToAscii(bytes) {
  let out = '';
  for (const byte of bytes) {
    if (byte === 0) break;
    if (byte >= 0x20 && byte < 0x7f) out += String.fromCharCode(byte);
  }
  return out;
}

function timeString(date = new Date()) {
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/* ---------------------------------------------------------- расшифровка кадров */

/** Контрольная сумма EAN/UPC (13, 12 или 8 цифр). */
function checkEanChecksum(digits) {
  let sum = 0;
  let weight = 3;
  for (let index = digits.length - 2; index >= 0; index -= 1) {
    sum += Number(digits[index]) * weight;
    weight = weight === 3 ? 1 : 3;
  }
  return (10 - (sum % 10)) % 10 === Number(digits[digits.length - 1]);
}

/** Тип штрих-кода по содержимому (когда сканер не сообщил символологию). */
function guessSymbology(text) {
  if (!text) return { name: 'неизвестно', invalid: false };
  if (/^\d{13}$/.test(text)) return { name: checkEanChecksum(text) ? 'EAN-13' : 'EAN-13 (ошибка КС)', invalid: !checkEanChecksum(text) };
  if (/^\d{12}$/.test(text)) return { name: checkEanChecksum(text) ? 'UPC-A' : 'UPC-A (ошибка КС)', invalid: !checkEanChecksum(text) };
  if (/^\d{8}$/.test(text)) return { name: checkEanChecksum(text) ? 'EAN-8' : 'EAN-8 (ошибка КС)', invalid: !checkEanChecksum(text) };
  if (/^[0-9A-Z\-. $/+%]{4,}$/.test(text)) return { name: 'Code 39', invalid: false };
  if (text.length > 20) return { name: '2D-код / QR', invalid: false };
  return { name: 'Code 128 / прочее', invalid: false };
}

/** Коды символологий HID POS (IBM Handheld / OPOS ScanDataType). */
const HID_SYMBOLOGIES = {
  1: 'Code 39',
  2: 'MSI',
  3: 'Code 2 of 5',
  4: 'Code 11',
  5: 'Code 128',
  6: 'UPC/EAN',
  7: 'Code 93',
  8: 'Codabar',
  9: 'EAN-8',
  10: 'EAN-13',
  11: 'UPC-A',
  12: 'UPC-E',
  13: 'Interleaved 2 of 5',
  14: 'PDF417',
  15: 'Code 16K',
  16: 'QR',
  17: 'DataMatrix',
  18: 'Aztec',
  19: 'MaxiCode',
  20: 'RSS',
};

/**
 * Разбор HID-отчёта сканера. Порядок попыток:
 *   1) кадр MII/JPOS (AA len cmd … 2F);
 *   2) отчёт HID POS: [символология][длина][данные];
 *   3) просто печатные символы.
 */
function decodeReport(reportId, payload) {
  const bytes = payload instanceof Uint8Array ? payload : new Uint8Array(payload);

  // 1. MII/JPOS кадр
  if (bytes.length >= 5 && bytes[0] === 0xaa && bytes[bytes.length - 1] === 0x2f) {
    const cmd = bytes[2];
    const data = bytes.slice(3, bytes.length - 2);
    const text = bytesToAscii(data);
    if (text && text.length >= 3) {
      return { text, symbology: null, format: `JPOS 0x${cmd.toString(16).toUpperCase().padStart(2, '0')}`, raw: bytes };
    }
  }

  // 2. HID POS: первый байт — символология, второй — длина данных
  if (bytes.length >= 3) {
    const symbology = bytes[0];
    const length = bytes[1];
    if (symbology >= 1 && symbology <= 32 && length > 0 && length <= bytes.length - 2) {
      const data = bytes.slice(2, 2 + length);
      const text = bytesToAscii(data);
      if (text.length >= 2) {
        return { text, symbology: HID_SYMBOLOGIES[symbology] || `ID ${symbology}`, format: 'HID POS', raw: bytes };
      }
    }
  }

  // 3. Просто текст
  const text = bytesToAscii(bytes).trim();
  return { text, symbology: null, format: reportId ? `report ${reportId}` : 'raw', raw: bytes };
}

/* --------------------------------------------------------------------- state */

const state = {
  mode: 'none', // none | hid | keyboard
  device: null,
  opened: false,
  claimed: false,
  enabled: false,
  decode: true,
  count: 0,
  last: null,
  log: [],
  buffer: '',
  bufferStart: 0,
  bufferTimer: null,
  mscanLog: [],
};

const UI = {};

/* ------------------------------------------------------------------ сервис */

function toast(message, kind = 'info') {
  UI.toast.textContent = message;
  UI.toast.className = `toast ${kind}`;
  UI.toast.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    UI.toast.hidden = true;
  }, 4000);
}

function setConnState(kind, text) {
  UI.connPill.className = `pill${kind ? ` ${kind}` : ''}`;
  UI.connText.textContent = text;
}

function beep(ok) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = beep.ctx || (beep.ctx = new AudioCtx());
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'square';
    osc.frequency.value = ok ? 2200 : 400;
    gain.gain.value = 0.03;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + (ok ? 0.05 : 0.18));
  } catch {
    /* звук недоступен — не критично */
  }
}

/* ------------------------------------------------------------------- разметка */

function cacheElements() {
  const ids = [
    'connPill', 'connDot', 'connText', 'modeTag',
    'btnOpen', 'btnClaim', 'btnEnable', 'btnDisable', 'btnRelease', 'btnClose',
    'btnPickHid', 'btnKeyboard', 'devProduct', 'devVidPid', 'devVendor',
    'scanScreen', 'scanCode', 'scanType', 'scanLength', 'scanCount', 'scanTime', 'scanRaw',
    'chkDecode', 'btnCopyRaw', 'keyboardPanel', 'scanInput', 'scanHint',
    'scanLog', 'logCount', 'btnClearLog', 'btnSaveLog',
    'propDeviceDescription', 'propClaimed', 'propEnabled', 'propDataEvent', 'propDecode',
    'propScanData', 'propScanLabel', 'propScanType', 'propCount', 'propHealth',
    'btnCheckHealth', 'btnClearInput', 'toast',
    'configFile', 'templateFile', 'btnMscanTemplate', 'btnMscanExport', 'btnMscanReset', 'btnMscanCodes',
    'barcodeAll', 'barcodeGrid',
    'mscanStats', 'mscanSearch', 'chkOnlyDiff', 'mscanBody', 'barcodeBox', 'barcodeSvg',
    'barcodeCaption', 'mscanLog', 'mscanLogCount', 'btnMscanClearLog', 'btnMscanSaveLog',
    'catalogList', 'catalogSearch', 'catalogStats', 'btnCatalogExpand', 'btnCatalogCollapse',
    'cmdOverlay', 'cmdBarcode', 'cmdTitle', 'cmdSubtitle', 'cmdCaption', 'cmdClose',
  ];
  for (const id of ids) UI[id] = $(id);
}

function renderSteps() {
  const steps = [
    [UI.btnOpen, state.opened],
    [UI.btnClaim, state.claimed],
    [UI.btnEnable, state.enabled],
  ];
  for (const [button, done] of steps) {
    if (!button) continue;
    button.classList.toggle('done', !!done);
    button.disabled = !state.mode || state.mode === 'none';
  }
  UI.btnClaim.disabled = !state.opened;
  UI.btnEnable.disabled = !state.claimed;
  UI.btnDisable.disabled = !state.enabled;
  UI.btnRelease.disabled = !state.claimed;
  UI.btnClose.disabled = !state.opened;

  UI.modeTag.textContent =
    state.mode === 'hid' ? 'HID-устройство' : state.mode === 'keyboard' ? 'клавиатура' : 'режим не выбран';
  UI.modeTag.className = `tag${state.mode === 'none' ? '' : ' ok'}`;

  if (state.mode === 'none') setConnState('', 'Не подключено');
  else if (state.enabled) setConnState('online', state.mode === 'hid' ? 'HID · приём включён' : 'Клавиатура · приём включён');
  else setConnState('warn', 'Приём выключен');
}

function renderScan() {
  const last = state.last;
  UI.scanCode.textContent = last ? last.text || '(пусто)' : '—';
  UI.scanCode.classList.toggle('empty', !last);
  UI.scanCode.classList.toggle('error', !!(last && last.invalid));

  UI.scanType.textContent = last ? last.type : 'тип не определён';
  UI.scanType.className = `badge${last ? (last.invalid ? ' bad' : ' ok') : ''}`;
  UI.scanLength.textContent = last ? String(last.text.length) : '0';
  UI.scanCount.textContent = String(state.count);
  UI.scanTime.textContent = last ? last.time : '';
  UI.scanRaw.textContent = last && last.raw && last.raw.length ? toHex(last.raw) : '—';

  UI.propScanData.textContent = last && last.raw && last.raw.length ? toHex(last.raw) : '—';
  UI.propScanLabel.textContent = last ? last.text || '—' : '—';
  UI.propScanType.textContent = last ? last.type : '—';
  UI.propCount.textContent = String(state.count);
  UI.propDecode.textContent = state.decode ? 'Да' : 'Нет';
}

function renderProps() {
  const yes = (value) => (value ? 'Да' : 'Нет');
  UI.propClaimed.textContent = yes(state.claimed);
  UI.propClaimed.className = state.claimed ? 'ok' : '';
  UI.propEnabled.textContent = yes(state.enabled);
  UI.propEnabled.className = state.enabled ? 'ok' : '';
  UI.propDataEvent.textContent = yes(state.enabled);
  UI.propDataEvent.className = state.enabled ? 'ok' : '';
  if (state.device && state.device.productName) UI.propDeviceDescription.textContent = state.device.productName;
}

function renderLog() {
  UI.scanLog.innerHTML = '';
  if (!state.log.length) {
    const empty = document.createElement('div');
    empty.className = 'scan-log-empty muted';
    empty.textContent = 'Здесь появятся считанные штрих-коды.';
    UI.scanLog.appendChild(empty);
  } else {
    for (const entry of state.log) {
      const row = document.createElement('div');
      row.className = `scan-log-row${entry.invalid ? ' bad' : ''}`;

      const time = document.createElement('span');
      time.className = 't';
      time.textContent = entry.time;

      const type = document.createElement('span');
      type.className = 'type';
      type.textContent = entry.type;

      const code = document.createElement('span');
      code.className = 'code';
      code.textContent = entry.text;

      const len = document.createElement('span');
      len.className = 'len';
      len.textContent = `${entry.text.length} симв.`;

      row.append(time, type, code, len);
      UI.scanLog.appendChild(row);
    }
  }
  UI.logCount.textContent = `${state.log.length} ${state.log.length === 1 ? 'запись' : state.log.length < 5 ? 'записи' : 'записей'}`;
}

/* --------------------------------------------------------------- обработка */

/** Обработать одно сканирование (из HID или из клавиатуры). */
function handleScan({ text, raw, symbology, format, source }) {
  const clean = (text || '').trim();
  if (!clean) return;

  const guess = guessSymbology(clean);
  const type = symbology || guess.name;
  const invalid = !symbology && guess.invalid;

  state.count += 1;
  state.last = {
    text: state.decode ? clean : `(hex) ${toHex(raw)}`,
    raw: raw || new Uint8Array(),
    type,
    invalid,
    source,
    format,
    time: timeString(),
  };
  state.log.unshift({ ...state.last, at: new Date().toISOString() });
  if (state.log.length > 200) state.log.pop();

  renderScan();
  renderLog();
  beep(!invalid);
  toast(invalid ? 'Контрольная сумма не сходится' : `Считано: ${type}`, invalid ? 'warn' : 'success');
}

/* --------------------------------------------------------------- HID-режим */

async function pickHid() {
  if (!('hid' in navigator)) {
    toast('WebHID недоступен: нужен Chrome и адрес localhost или https', 'error');
    return;
  }
  try {
    const devices = await navigator.hid.requestDevice({ filters: [] });
    if (!devices || !devices.length) {
      toast('Устройство не выбрано', 'warn');
      return;
    }
    await closeHid();
    const device = devices[0];
    await device.open();
    state.device = device;
    state.mode = 'hid';
    state.opened = true;
    state.claimed = true;
    device.addEventListener('inputreport', onInputReport);
    device.addEventListener('disconnect', onHidDisconnect);
    state.enabled = true;

    UI.keyboardPanel.hidden = true;
    UI.btnKeyboard.classList.remove('primary');
    UI.btnPickHid.classList.add('primary');

    UI.devProduct.textContent = device.productName || 'HID-устройство';
    UI.devVendor.textContent = device.vendorName || '—';
    UI.devVidPid.textContent = `0x${(device.vendorId || 0).toString(16).toUpperCase().padStart(4, '0')} / 0x${(device.productId || 0).toString(16).toUpperCase().padStart(4, '0')}`;
    UI.devProduct.title = device.productName || '';

    renderSteps();
    renderProps();
    UI.scanHint.textContent = 'Приём включён. Просканируйте штрих-код — данные появятся в окне выше.';

    const vidHex = (device.vendorId || 0).toString(16).toUpperCase().padStart(4, '0');
    const pidHex = (device.productId || 0).toString(16).toUpperCase().padStart(4, '0');
    mlog('command: i - read info');
    mlog(` Device: ${vidHex}:${pidHex}`);
    mlog(` Product: ${device.productName || '—'}`);
    mlog(` USB Serial Number: ${device.serialNumber || '—'}`);
    mlog(' APP version: недоступно в браузере (нужен mscan или OPOS-драйвер)');
    toast(`HID-устройство открыто: ${device.productName || 'без имени'}`, 'success');
  } catch (err) {
    toast(`Не удалось открыть HID-устройство: ${err.message}`, 'error');
  }
}

function onInputReport(event) {
  if (!state.enabled) return;
  const payload = new Uint8Array(event.data.buffer, event.data.byteOffset, event.data.byteLength);
  const decoded = decodeReport(event.reportId, payload);
  const full = new Uint8Array(payload.length + 1);
  full[0] = event.reportId || 0;
  full.set(payload, 1);
  if (!decoded.text) {
    UI.scanRaw.textContent = toHex(full);
    return;
  }
  handleScan({ text: decoded.text, raw: full, symbology: decoded.symbology, format: decoded.format, source: 'hid' });
}

async function closeHid() {
  const device = state.device;
  state.device = null;
  if (!device) return;
  try {
    device.removeEventListener('inputreport', onInputReport);
    device.removeEventListener('disconnect', onHidDisconnect);
  } catch {
    /* ignore */
  }
  try {
    if (device.opened) await device.close();
  } catch {
    /* ignore */
  }
}

function onHidDisconnect(event) {
  if (state.device === event.device) {
    state.device = null;
    state.mode = 'none';
    state.opened = state.claimed = state.enabled = false;
    UI.devProduct.textContent = '—';
    UI.devVidPid.textContent = '—';
    UI.devVendor.textContent = '—';
    renderSteps();
    renderProps();
    toast('HID-устройство отключено', 'warn');
  }
}

/* ---------------------------------------------------------- режим клавиатуры */

function enableKeyboard() {
  state.mode = 'keyboard';
  state.opened = true;
  state.claimed = true;
  state.enabled = true;
  UI.keyboardPanel.hidden = false;
  UI.btnKeyboard.classList.add('primary');
  UI.btnPickHid.classList.remove('primary');
  UI.devProduct.textContent = 'Клавиатурный ввод (HID-клавиатура)';
  UI.devVendor.textContent = '—';
  UI.devVidPid.textContent = '—';
  renderSteps();
  renderProps();
  UI.scanHint.textContent = 'Сканер печатает код как клавиатура: поставьте курсор в поле и просканируйте.';
  UI.scanInput.focus();
  toast('Режим клавиатуры включён', 'success');
}

function onKeyDown(event) {
  if (state.mode !== 'keyboard' || !state.enabled) return;

  if (event.key === 'Enter' || event.key === 'Tab') {
    if (state.buffer) {
      finalizeBuffer(`суффикс ${event.key}`);
      event.preventDefault();
    }
    return;
  }
  if (event.key.length !== 1 || event.ctrlKey || event.metaKey || event.altKey) return;

  const active = document.activeElement;
  if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA') && active.id !== 'scanInput') return;

  if (!state.buffer) {
    state.buffer = '';
    state.bufferStart = performance.now();
  }
  state.buffer += event.key;
  event.preventDefault();
  scheduleFinalize();
}

function scheduleFinalize() {
  clearTimeout(state.bufferTimer);
  state.bufferTimer = setTimeout(() => finalizeBuffer('пауза'), 160);
}

function finalizeBuffer(reason) {
  clearTimeout(state.bufferTimer);
  const text = state.buffer.trim();
  const started = state.bufferStart;
  state.buffer = '';
  state.bufferStart = 0;
  if (!text) return;
  const elapsed = started ? Math.round(performance.now() - started) : 0;
  handleScan({
    text,
    raw: asciiBytes(text),
    symbology: null,
    format: `клавиатура · ${reason}${elapsed ? ` · ${elapsed} мс` : ''}`,
    source: 'keyboard',
  });
}

/* -------------------------------------------------------------- шаги OPOS */

async function stepOpen() {
  if (state.mode === 'none') {
    toast('Сначала выберите HID-устройство или режим клавиатуры', 'warn');
    return;
  }
  if (state.mode === 'hid') {
    if (!state.device) {
      toast('HID-устройство не открыто — выберите его заново', 'warn');
      return;
    }
    state.opened = true;
  } else {
    state.opened = true;
  }
  renderSteps();
}

async function stepClaim() {
  if (!state.opened) return;
  state.claimed = true;
  renderSteps();
  renderProps();
}

async function stepEnable() {
  if (!state.claimed) return;
  state.enabled = true;
  renderSteps();
  renderProps();
  if (state.mode === 'keyboard') UI.scanInput.focus();
}

function stepDisable() {
  state.enabled = false;
  renderSteps();
  renderProps();
}

function stepRelease() {
  state.enabled = false;
  state.claimed = false;
  renderSteps();
  renderProps();
}

async function stepClose() {
  state.enabled = false;
  state.claimed = false;
  state.opened = false;
  await closeHid();
  state.mode = 'none';
  UI.keyboardPanel.hidden = true;
  renderSteps();
  renderProps();
}

/* ------------------------------------------------------- настройка (mscan) */

const CODE128_PATTERNS = `212222 222122 222221 121223 121322 131222 122213 122312 132212 221213
221312 231212 112232 122132 122231 113222 123122 123221 223211 221132
221231 213212 223112 312131 311222 321122 321221 312212 322112 322211
212123 212321 232121 111323 131123 131321 112313 132113 132311 211313
231113 231311 112133 112331 132131 113123 113321 133121 313121 211331
231131 213113 213311 213131 311123 311321 331121 312113 312311 332111
314111 221411 431111 111224 111422 121124 121421 141122 141221 112214
112412 122114 122411 142112 142211 241211 221114 413111 241112 134111
111242 121142 121241 114212 124112 124211 411212 421112 421211 212141
214121 412121 111143 111341 131141 114113 114311 411113 411311 113141
114131 311141 411131 211412 211214 211232 233111`.split(/\s+/);

const mscan = { params: [], fileName: '', search: '', onlyDiff: false };

/** Справочник параметров из «MP8600 Image Platform User Manual». */
const PARAM_DICT = { data: {}, loaded: false };

async function loadParamDictionary() {
  try {
    const response = await fetch(`DOC/scanner-params.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!response.ok) return;
    PARAM_DICT.data = await response.json();
    PARAM_DICT.loaded = true;
    if (mscan.params.length) renderMscan();
    if (CATALOG.data) renderCatalog();
    mlog(` справочник параметров: ${Object.keys(PARAM_DICT.data).length} записей (MP8600 User Manual)`);
  } catch {
    /* без справочника страница тоже работает */
  }
}

function paramInfo(id) {
  return PARAM_DICT.data[id] || null;
}

function splitValue(value) {
  const text = String(value || '').trim();
  if (!text) return { type: 'D', code: '' };
  const type = text[0].toUpperCase() === 'H' ? 'H' : 'D';
  return { type, code: text.slice(1).toUpperCase() };
}

function describeValue(id, value) {
  const info = paramInfo(id);
  const { type, code } = splitValue(value);
  const label = info && info.values ? info.values[code] || '' : '';
  return { type, code, label, name: info ? info.name : '', section: info ? info.section : '' };
}

function valueOptions(id) {
  const info = paramInfo(id);
  if (!info || !info.values) return [];
  const entries = Object.entries(info.values).filter(([code]) => /^[0-9A-F]{1,4}$/.test(code));
  return entries.length >= 2 ? entries : [];
}

/** Код 128B: последовательность полос/пробелов (1..4 модуля). */
function code128Elements(text) {
  const values = [104];
  for (const ch of text) {
    const code = ch.charCodeAt(0);
    if (code < 32 || code > 126) throw new Error('символ вне таблицы Code 128B');
    values.push(code - 32);
  }
  let sum = 104;
  for (let index = 1; index < values.length; index += 1) sum += values[index] * index;
  values.push(sum % 103, 106);

  const elements = [];
  values.forEach((value) => {
    const pattern = value === 106 ? '2331112' : CODE128_PATTERNS[value];
    for (let i = 0; i < pattern.length; i += 1) {
      elements.push({ bar: i % 2 === 0, width: Number(pattern[i]) });
    }
  });
  return elements;
}

function renderBarcode(container, text, maxWidth = 760, moduleSize = 2) {
  const elements = code128Elements(text);
  const module = moduleSize;
  const quiet = 12;
  const total = elements.reduce((sum, el) => sum + el.width, 0) + quiet * 2;
  const width = total * module;
  const height = 90;
  let x = quiet * module;
  const bars = [];
  for (const el of elements) {
    const w = el.width * module;
    if (el.bar) bars.push(`<rect x="${x}" y="0" width="${w}" height="${height}"/>`);
    x += w;
  }
  const shown = Math.min(width, maxWidth);
  container.innerHTML =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" ` +
    `width="${shown}" height="${Math.round((height * shown) / width)}" role="img" aria-label="${text}">` +
    `<rect width="${width}" height="${height}" fill="#ffffff"/>` +
    `<g fill="#111111">${bars.join('')}</g></svg>`;
}

function parseConfigXml(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.querySelector('parsererror')) throw new Error('не удалось разобрать XML');
  const params = [];
  for (const node of doc.querySelectorAll('Param')) {
    const id = (node.getAttribute('id') || '').trim();
    if (!id) continue;
    const def = node.getAttribute('def') ?? node.getAttribute('file') ?? node.getAttribute('scan') ?? '';
    const usr = node.getAttribute('usr') ?? node.getAttribute('scan') ?? node.getAttribute('file') ?? def;
    params.push({ id, def, usr });
  }
  if (!params.length) throw new Error('в файле нет элементов <Param>');
  return params;
}

function downloadText(name, text) {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = name;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function mlog(message, level = 'L00') {
  const now = new Date();
  const pad = (value, width = 2) => String(value).padStart(width, '0');
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}.${pad(now.getMilliseconds(), 3)}`;
  const text = `${time} [${level}] ${message}`;

  const line = document.createElement('div');
  line.className = `mscan-log-line${level === 'ERR' ? ' err' : level === 'WRN' ? ' warn' : ''}`;
  line.textContent = text;
  UI.mscanLog.appendChild(line);
  while (UI.mscanLog.childElementCount > 600) UI.mscanLog.firstElementChild.remove();
  UI.mscanLog.scrollTop = UI.mscanLog.scrollHeight;

  state.mscanLog.push(text);
  UI.mscanLogCount.textContent = `${state.mscanLog.length} строк`;
}

function updateMscanStats() {
  const changed = mscan.params.filter((param) => param.usr !== param.def).length;
  UI.mscanStats.textContent = mscan.params.length
    ? `${mscan.fileName} · параметров: ${mscan.params.length} · отличий: ${changed}`
    : 'файл не загружен';
}

function renderMscan() {
  const body = UI.mscanBody;
  body.innerHTML = '';

  const query = mscan.search.trim().toLowerCase();
  const rows = mscan.params.filter((param) => {
    if (query && !param.id.toLowerCase().includes(query) && !param.usr.toLowerCase().includes(query)) return false;
    if (mscan.onlyDiff && param.usr === param.def) return false;
    return true;
  });

  if (!rows.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 4;
    td.className = 'mscan-empty muted';
    td.textContent = mscan.params.length ? 'Ничего не найдено по фильтру.' : 'Загрузите XML с параметрами.';
    tr.appendChild(td);
    body.appendChild(tr);
    updateMscanStats();
    return;
  }

  for (const param of rows) {
    const tr = document.createElement('tr');
    tr.className = param.usr !== param.def ? 'changed' : '';

    const info = paramInfo(param.id);

    const idCell = document.createElement('td');
    idCell.className = 'id';
    idCell.textContent = param.id;

    const nameCell = document.createElement('td');
    nameCell.className = 'param';
    const nameLine = document.createElement('b');
    nameLine.textContent = info ? info.name : '—';
    nameCell.appendChild(nameLine);
    if (info && info.section) {
      const sectionLine = document.createElement('span');
      sectionLine.textContent = info.section;
      nameCell.appendChild(sectionLine);
    } else {
      const sectionLine = document.createElement('span');
      sectionLine.textContent = 'нет в справочнике';
      nameCell.appendChild(sectionLine);
    }

    const defCell = document.createElement('td');
    defCell.className = 'def';
    defCell.textContent = param.def || '—';

    const usrCell = document.createElement('td');
    const options = valueOptions(param.id);
    const { type, code } = splitValue(param.usr);

    if (options.length && type === 'D') {
      const select = document.createElement('select');
      select.setAttribute('aria-label', `usr ${param.id}`);
      for (const [value, label] of options) {
        const option = document.createElement('option');
        option.value = `D${value}`;
        option.textContent = `${value}${label ? ` — ${label}` : ''}${info.default === value ? ' *' : ''}`;
        select.appendChild(option);
      }
      if (!options.some(([value]) => value === code)) {
        const option = document.createElement('option');
        option.value = param.usr;
        option.textContent = `${param.usr} (нет в инструкции)`;
        select.appendChild(option);
        tr.classList.add('invalid');
      }
      select.value = param.usr;
      select.addEventListener('change', () => {
        param.usr = select.value;
        tr.classList.toggle('changed', param.usr !== param.def);
        tr.classList.remove('invalid');
        updateMscanStats();
      });
      usrCell.appendChild(select);
    } else {
      const input = document.createElement('input');
      input.type = 'text';
      input.value = param.usr;
      input.maxLength = 8;
      input.setAttribute('aria-label', `usr ${param.id}`);
      input.addEventListener('input', () => {
        param.usr = input.value.trim();
        tr.classList.toggle('changed', param.usr !== param.def);
        updateMscanStats();
      });
      usrCell.appendChild(input);
    }

    const codeCell = document.createElement('td');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn ghost code-btn';
    button.textContent = 'Код';
    button.addEventListener('click', () => showBarcode(param));
    codeCell.appendChild(button);

    tr.append(idCell, nameCell, defCell, usrCell, codeCell);
    body.appendChild(tr);
  }
  updateMscanStats();
}

function barcodeDescription(param) {
  const value = `%${param.id}${param.usr}%`;
  const info = describeValue(param.id, param.usr);
  const parts = [value];
  if (info.name) parts.push(`${param.id} «${info.name}»`);
  parts.push(`${info.type === 'H' ? 'hex' : 'dec'} ${info.code}${info.label ? ` — ${info.label}` : ''}`);
  return { value, text: parts.join(' · ') };
}

function showBarcode(param) {
  const { value, text } = barcodeDescription(param);
  renderBarcode(UI.barcodeSvg, value);
  UI.barcodeCaption.textContent = text;
  UI.barcodeBox.hidden = false;
  mlog(` штрих-код настройки: ${text}`);
}

/** Коды для всех изменённых параметров — применяются по одному. */
function renderAllBarcodeCodes() {
  const changed = mscan.params.filter((param) => param.usr !== param.def);
  const list = (changed.length ? changed : mscan.params).slice(0, 60);
  UI.barcodeGrid.innerHTML = '';

  for (const param of list) {
    const item = document.createElement('div');
    item.className = 'barcode-item';

    const holder = document.createElement('div');
    renderBarcode(holder, `%${param.id}${param.usr}%`, 320);

    const caption = document.createElement('div');
    caption.className = 'cap';
    caption.textContent = `%${param.id}${param.usr}%`;

    const name = document.createElement('div');
    name.className = 'name';
    const info = describeValue(param.id, param.usr);
    name.textContent = `${param.id} ${info.name}${info.label ? ` — ${info.label}` : ''}`.trim();

    item.append(holder, caption, name);
    UI.barcodeGrid.appendChild(item);
  }

  UI.barcodeAll.hidden = false;
  mlog(` коды для применения: ${list.length} параметров`);
  toast(`Готово кодов: ${list.length}`, 'success');
}

async function loadConfigFile(file) {
  try {
    const text = await file.text();
    mscan.params = parseConfigXml(text);
    mscan.fileName = file.name;
    mscan.search = '';
    mscan.onlyDiff = false;
    UI.mscanSearch.value = '';
    UI.chkOnlyDiff.checked = false;
    UI.mscanSearch.disabled = false;
    UI.chkOnlyDiff.disabled = false;
    UI.btnMscanTemplate.disabled = false;
    UI.btnMscanExport.disabled = false;
    UI.btnMscanReset.disabled = false;
    UI.btnMscanCodes.disabled = false;
    renderMscan();
    mlog('command: r - read config params');
    mlog(` Файл: ${file.name} · параметров: ${mscan.params.length}`);
    toast(`Загружено параметров: ${mscan.params.length}`, 'success');
  } catch (err) {
    mlog(`error open file: ${err.message}`, 'ERR');
    toast(`Не удалось открыть файл: ${err.message}`, 'error');
  }
}

async function compareWithTemplate(file) {
  try {
    const template = parseConfigXml(await file.text());
    const map = new Map(template.map((param) => [param.id, param]));
    const diffs = [];
    for (const param of mscan.params) {
      const target = map.get(param.id);
      if (!target) {
        diffs.push({ id: param.id, usr: param.usr, tpl: '—' });
      } else if (target.usr !== param.usr) {
        diffs.push({ id: param.id, usr: param.usr, tpl: target.usr });
      }
    }

    mlog('command: c - compare scanner params with params from file');
    if (!diffs.length) {
      mlog(`All parameters match to the file: ${file.name}`);
      toast('Все параметры совпадают с шаблоном', 'success');
    } else {
      mlog(` различий: ${diffs.length} из ${mscan.params.length}`);
      for (const item of diffs.slice(0, 25)) {
        const info = paramInfo(item.id);
        mlog(`  id ${item.id}${info ? ` «${info.name}»` : ''}: ${item.usr} ≠ ${item.tpl}`);
      }
      if (diffs.length > 25) mlog(`  … ещё ${diffs.length - 25}`);
      toast(`Различий: ${diffs.length}`, 'warn');
    }
  } catch (err) {
    mlog(`error open file: ${err.message}`, 'ERR');
    toast(`Не удалось сравнить: ${err.message}`, 'error');
  }
}

function exportConfig() {
  const lines = ['<SysConfig DeviceType="">'];
  for (const param of mscan.params) {
    lines.push(`    <Param id="${param.id}" def="${param.def}" usr="${param.usr}" />`);
  }
  lines.push('</SysConfig>');
  const base = mscan.fileName ? mscan.fileName.replace(/\.xml$/i, '') : 'params';
  const name = `${base}-edited.xml`;
  downloadText(name, `${lines.join('\n')}\n`);
  mlog('command: w - write config params');
  mlog(` файл для записи: ${name} → mscan w -f ${name}`);
  toast('Файл выгружен', 'success');
}

function resetToDef() {
  for (const param of mscan.params) param.usr = param.def;
  renderMscan();
  mlog(' сброс: usr = def для всех параметров');
  toast('Значения usr сброшены к def', 'info');
}

﻿/* --------------------------------------------- каталог команд руководства */

const CATALOG = { data: null };

async function loadCatalog() {
  try {
    const response = await fetch(`DOC/scanner-catalog.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    CATALOG.data = await response.json();
  } catch {
    CATALOG.data = buildCatalogFromParams();
  }
  renderCatalog();
  if (CATALOG.data) {
    mlog(` каталог руководства: ${CATALOG.data.sections.length} разделов, ` +
      `${CATALOG.data.sections.reduce((sum, section) => sum + section.params.length, 0)} команд`);
  }
}

/** Запасной каталог: группируем параметры по разделу из справочника. */
function buildCatalogFromParams() {
  const groups = new Map();
  for (const [id, info] of Object.entries(PARAM_DICT.data)) {
    const match = /^(\d+-\d+)\s*(.*)$/.exec(info.section || '');
    const key = match ? match[1] : 'прочее';
    if (!groups.has(key)) groups.set(key, { num: key, title: match ? match[2] : 'Прочее', desc: '', params: [] });
    groups.get(key).params.push(id);
  }
  if (!groups.size) return null;
  const order = (key) => key.split('-').map((part) => Number.parseInt(part, 10) || 99);
  const sections = [...groups.values()].sort((a, b) => {
    const [a1, a2] = order(a.num);
    const [b1, b2] = order(b.num);
    return a1 - b1 || a2 - b2;
  });
  return { source: 'params', sections };
}

function renderCatalog() {
  if (!CATALOG.data || !UI.catalogList) return;
  const query = (UI.catalogSearch.value || '').trim().toLowerCase();
  UI.catalogList.innerHTML = '';
  let shown = 0;

  let sectionIndex = 0;
  for (const section of CATALOG.data.sections) {
    const params = section.params.filter(Boolean);
    const titleHit = !!query && section.title.toLowerCase().includes(query);
    const matched = params.filter((id) => {
      if (!query) return true;
      if (titleHit) return true;
      const info = paramInfo(id);
      return id.includes(query) || ((info && info.name) || '').toLowerCase().includes(query);
    });
    if (query && !matched.length) continue;
    shown += matched.length;

    const details = document.createElement('details');
    details.className = 'cat-section';
    // при пустом поиске показываем дерево разделов, первые два — раскрыты
    details.open = query ? true : sectionIndex < 2;
    sectionIndex += 1;

    const summary = document.createElement('summary');
    const number = document.createElement('span');
    number.className = 'cat-num';
    number.textContent = section.num;
    const title = document.createElement('span');
    title.textContent = section.title;
    const count = document.createElement('span');
    count.className = 'cat-count';
    count.textContent = `${matched.length} команд`;
    summary.append(number, title, count);

    const body = document.createElement('div');
    body.className = 'cat-body';

    if (section.desc) {
      const desc = document.createElement('p');
      desc.className = 'cat-desc';
      desc.textContent = section.desc;
      body.appendChild(desc);
    }

    for (const id of matched) body.appendChild(catalogParam(id));
    details.append(summary, body);
    UI.catalogList.appendChild(details);
  }

  if (!shown) {
    const empty = document.createElement('p');
    empty.className = 'muted small';
    empty.textContent = 'Ничего не найдено по запросу.';
    UI.catalogList.appendChild(empty);
  }
  UI.catalogStats.textContent = `${shown} команд · ${CATALOG.data.sections.length} разделов`;
}

function catalogParam(paramId) {
  const info = paramInfo(paramId) || { name: `параметр ${paramId}`, section: '', values: {} };
  const wrap = document.createElement('div');
  wrap.className = 'cat-param';

  const head = document.createElement('div');
  head.className = 'cat-param-head';
  const name = document.createElement('span');
  name.className = 'cat-param-name';
  name.textContent = info.name;
  const idBadge = document.createElement('span');
  idBadge.className = 'cat-param-id';
  idBadge.textContent = paramId;
  head.append(name, idBadge);

  if (info.default) {
    const def = document.createElement('span');
    def.className = 'cat-param-def';
    const defLabel = info.values && info.values[info.default];
    def.textContent = `по умолчанию ${info.default}${defLabel ? ` — ${defLabel}` : ''}`;
    head.appendChild(def);
  }
  wrap.appendChild(head);

  const values = Object.entries(info.values || {});
  const options = document.createElement('div');
  options.className = 'cat-options';

  for (const [code, label] of values) {
    const chip = document.createElement('span');
    chip.className = 'cmd-option';

    const codeEl = document.createElement('span');
    codeEl.className = 'cmd-code';
    codeEl.textContent = code;

    const labelEl = document.createElement('span');
    labelEl.className = 'cmd-label';
    labelEl.textContent = label || '—';
    if (info.default === code) {
      const star = document.createElement('span');
      star.className = 'cmd-default';
      star.textContent = '*';
      labelEl.appendChild(star);
    }

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn primary';
    button.textContent = 'В сканер';
    button.addEventListener('click', () => sendCatalogCommand(paramId, `D${code}`, label));

    chip.append(codeEl, labelEl, button);
    options.appendChild(chip);
  }

  if (!values.length) {
    const custom = document.createElement('div');
    custom.className = 'cmd-custom';
    const input = document.createElement('input');
    input.value = info.default ? `D${info.default}` : 'D00';
    input.maxLength = 8;
    input.setAttribute('aria-label', `значение ${paramId}`);
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'btn primary';
    button.textContent = 'В сканер';
    button.addEventListener('click', () => sendCatalogCustom(paramId, input));
    custom.append(input, button);
    options.appendChild(custom);
  }

  wrap.appendChild(options);
  return wrap;
}

function sendCatalogCommand(paramId, value, label) {
  const payload = `%${paramId}${value}%`;
  const info = paramInfo(paramId);
  const { type, code } = splitValue(value);
  const text = `${payload} · ${paramId} «${info ? info.name : ''}» · ${type === 'H' ? 'hex' : 'dec'} ${code}` +
    (label ? ` — ${label}` : '');

  renderBarcode(UI.cmdBarcode, payload, 820, 3);
  UI.cmdTitle.textContent = `${paramId} · ${info ? info.name : 'команда'}`;
  UI.cmdSubtitle.textContent = info ? info.section : '';
  UI.cmdCaption.textContent = payload + (label ? ` · ${label}` : '');
  UI.cmdOverlay.hidden = false;

  mlog(` команда: ${text}`);
}

function sendCatalogCustom(paramId, input) {
  const value = input.value.trim();
  if (!/^[DH][0-9A-F]{1,6}$/i.test(value)) {
    toast('Значение в формате Dxx (десятичное) или Hxx (hex)', 'error');
    return;
  }
  sendCatalogCommand(paramId, value.toUpperCase(), '');
}

function closeCommandOverlay() {
  UI.cmdOverlay.hidden = true;
}

/* --------------------------------------------------------------- действия */

function checkHealth() {
  let text = 'Нет подключения';
  if (state.mode === 'hid' && state.device) text = state.device.opened ? 'OK — HID-устройство открыто' : 'HID-устройство закрыто';
  else if (state.mode === 'keyboard') text = 'OK — режим клавиатуры активен';
  if (state.enabled) text += ' · приём включён';
  UI.propHealth.textContent = text;
  UI.propHealth.className = state.mode !== 'none' ? 'ok' : 'bad';
  toast(text, state.mode !== 'none' ? 'success' : 'warn');
}

function clearInput() {
  state.buffer = '';
  state.last = null;
  UI.scanInput.value = '';
  renderScan();
  toast('Входной буфер очищен', 'info');
}

function copyRaw() {
  const text = UI.scanRaw.textContent || '';
  if (!text || text === '—') return;
  navigator.clipboard?.writeText(text).then(
    () => toast('HEX скопирован', 'success'),
    () => toast('Не удалось скопировать', 'error'),
  );
}

function saveLog() {
  const lines = state.log
    .slice()
    .reverse()
    .map((entry) => `[${entry.at}] ${entry.type} | ${entry.text} | ${entry.text.length} симв. | ${toHex(entry.raw)}`);
  const blob = new Blob([`Журнал сканирований\n\n${lines.join('\n')}\n`], { type: 'text/plain;charset=utf-8' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = 'scanner-log.txt';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

/* -------------------------------------------------------------------- init */

function wireEvents() {
  UI.btnOpen.addEventListener('click', stepOpen);
  UI.btnClaim.addEventListener('click', stepClaim);
  UI.btnEnable.addEventListener('click', stepEnable);
  UI.btnDisable.addEventListener('click', stepDisable);
  UI.btnRelease.addEventListener('click', stepRelease);
  UI.btnClose.addEventListener('click', stepClose);
  UI.btnPickHid.addEventListener('click', pickHid);
  UI.btnKeyboard.addEventListener('click', enableKeyboard);
  UI.chkDecode.addEventListener('change', () => {
    state.decode = UI.chkDecode.checked;
    renderScan();
  });
  UI.btnCopyRaw.addEventListener('click', copyRaw);
  UI.btnClearLog.addEventListener('click', () => {
    state.log = [];
    renderLog();
  });
  UI.btnSaveLog.addEventListener('click', saveLog);
  UI.btnCheckHealth.addEventListener('click', checkHealth);
  UI.btnClearInput.addEventListener('click', clearInput);

  UI.configFile.addEventListener('change', () => {
    const file = UI.configFile.files && UI.configFile.files[0];
    if (file) loadConfigFile(file);
    UI.configFile.value = '';
  });
  UI.btnMscanTemplate.addEventListener('click', () => UI.templateFile.click());
  UI.templateFile.addEventListener('change', () => {
    const file = UI.templateFile.files && UI.templateFile.files[0];
    if (file) compareWithTemplate(file);
    UI.templateFile.value = '';
  });
  UI.btnMscanExport.addEventListener('click', exportConfig);
  UI.btnMscanReset.addEventListener('click', resetToDef);
  UI.btnMscanCodes.addEventListener('click', renderAllBarcodeCodes);

  UI.catalogSearch.addEventListener('input', renderCatalog);
  UI.btnCatalogExpand.addEventListener('click', () => {
    for (const details of UI.catalogList.querySelectorAll('details')) details.open = true;
  });
  UI.btnCatalogCollapse.addEventListener('click', () => {
    for (const details of UI.catalogList.querySelectorAll('details')) details.open = false;
  });
  UI.cmdClose.addEventListener('click', closeCommandOverlay);
  UI.cmdOverlay.addEventListener('click', (event) => {
    if (event.target === UI.cmdOverlay) closeCommandOverlay();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !UI.cmdOverlay.hidden) closeCommandOverlay();
  });
  UI.mscanSearch.addEventListener('input', () => {
    mscan.search = UI.mscanSearch.value;
    renderMscan();
  });
  UI.chkOnlyDiff.addEventListener('change', () => {
    mscan.onlyDiff = UI.chkOnlyDiff.checked;
    renderMscan();
  });
  UI.btnMscanClearLog.addEventListener('click', () => {
    state.mscanLog = [];
    UI.mscanLog.innerHTML = '';
    UI.mscanLogCount.textContent = '0 строк';
  });
  UI.btnMscanSaveLog.addEventListener('click', () => {
    downloadText('mscan-log.txt', `${state.mscanLog.join('\n')}\n`);
  });

  document.addEventListener('keydown', onKeyDown, true);
}

function init() {
  cacheElements();
  wireEvents();

  if (UI.catalogList) {
    UI.catalogList.innerHTML = '<p class="muted small">Загрузка разделов руководства…</p>';
  }
  renderSteps();
  renderScan();
  renderLog();
  renderProps();
  UI.propHealth.textContent = 'не проверялось';

  loadParamDictionary();
  loadCatalog();
  mlog('Mindeo scanner utility (web) · журнал в формате mscan V3.09');
  mlog(' command: i - read info (при подключении устройства)');
  mlog(' Готово. Загрузите params.xml, полученный командой r.');

  if (!('hid' in navigator)) {
    UI.scanHint.textContent =
      'WebHID недоступен (нужен Chrome и адрес localhost или https). Можно проверить сканер в режиме клавиатуры.';
  }
}

// небольшой отладочный доступ: используется автотестами страницы
window.__scanner = { decodeReport, guessSymbology, handleScan, state, UI, mscan, parseConfigXml, code128Elements, loadConfigFile, compareWithTemplate, showBarcode, exportConfig, resetToDef, mlog, PARAM_DICT, describeValue, renderAllBarcodeCodes, CATALOG, sendCatalogCommand, renderCatalog };

init();
