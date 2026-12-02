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
  document.addEventListener('keydown', onKeyDown, true);
}

function init() {
  cacheElements();
  wireEvents();
  renderSteps();
  renderScan();
  renderLog();
  renderProps();
  UI.propHealth.textContent = 'не проверялось';

  if (!('hid' in navigator)) {
    UI.scanHint.textContent =
      'WebHID недоступен (нужен Chrome и адрес localhost или https). Можно проверить сканер в режиме клавиатуры.';
  }
}

// небольшой отладочный доступ: используется автотестами страницы
window.__scanner = { decodeReport, guessSymbology, handleScan, state, UI };

init();
