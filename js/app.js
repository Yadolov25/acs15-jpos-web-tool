/**
 * ACS-15 JPOS Web Tool - UI controller.
 *
 * Functional equivalent of StartJPosTools 2.2.1 (ScalePanel / MethodPanel /
 * VidPidPanel / GravityVelocityPanel / FirmwareUpgradePanel / UploadTask),
 * rebuilt on top of the Chrome Web Serial API.
 */

import { BAUD_RATES, SerialLink } from './serial.js';
import { Device } from './device.js';
import { DemoLink } from './demo.js';
import { flashFirmware, verifyFirmwarePassword } from './flash.js';
import * as P from './protocol.js';
import { formatFileSize, toHex } from './hex.js';

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const UID_STORAGE_KEY = 'acs15.uidJournal.v1';
const MAX_LOG_LINES = 900;

const state = {
  link: null,
  device: null,
  ports: [],
  connected: false,
  flashing: false,
  actionBusy: false,
  pollBusy: false,
  pollTimer: null,
  demo: false,
  file: null,
  version: null,
  hexLog: false,
  uidJournal: [],
  logText: [],
  weight: null,
  activeTab: 'tool',
  docs: { loaded: false, loading: false, items: [] },
};

const UI = {};
let modalState = null;

const METHOD_LABELS = {
  zero: 'Zero',
  tare: 'Tare',
  getTare: 'Get Tare',
  gross: 'Gross Weight',
  net: 'Net Weight',
};

/* -------------------------------------------------------------------------- */
/* helpers                                                                    */
/* -------------------------------------------------------------------------- */

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function timeString(date = new Date()) {
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`;
}

function fileStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function download(filename, text) {
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function sha256Hex(bytes) {
  if (!globalThis.crypto || !crypto.subtle) return 'n/a';
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
}

/* -------------------------------------------------------------------------- */
/* log / toast / modal                                                        */
/* -------------------------------------------------------------------------- */

const LOG_TAGS = { info: 'INFO', success: 'OK', warn: 'WARN', error: 'ERR', tx: 'TX', rx: 'RX' };

function log(message, level = 'info') {
  const time = timeString();
  const tag = LOG_TAGS[level] || 'INFO';

  const line = document.createElement('div');
  line.className = `log-line ${level}`;
  const t = document.createElement('span');
  t.className = 't';
  t.textContent = time;
  const g = document.createElement('span');
  g.className = 'tag';
  g.textContent = tag;
  const m = document.createElement('span');
  m.className = 'msg';
  m.textContent = message;
  line.append(t, g, m);

  UI.log.appendChild(line);
  while (UI.log.childElementCount > MAX_LOG_LINES) UI.log.firstElementChild.remove();
  UI.log.scrollTop = UI.log.scrollHeight;

  state.logText.push(`[${time}] ${tag.padEnd(4)} ${message}`);
}

function logFrame(direction, bytes) {
  if (!state.hexLog) return;
  log(toHex(bytes), direction);
}

let toastTimer = null;

function toast(message, kind = 'info') {
  UI.toast.textContent = message;
  UI.toast.className = `toast ${kind}`;
  UI.toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    UI.toast.hidden = true;
  }, 4200);
}

function setConnState(kind, text) {
  UI.connPill.className = `pill${kind ? ' ' + kind : ''}`;
  UI.connText.textContent = text;
}

function showModal({ title, html, input, okText, cancelText, danger, hideCancel }) {
  UI.modalTitle.textContent = title;
  UI.modalText.innerHTML = html || '';
  const hasInput = !!input;
  UI.modalField.hidden = !hasInput;
  if (hasInput) {
    UI.modalInput.type = input.type || 'text';
    UI.modalInput.value = input.value || '';
    UI.modalInput.placeholder = input.placeholder || '';
    UI.modalInput.maxLength = input.maxLength || 64;
  }
  UI.modalOk.textContent = okText || 'ОК';
  UI.modalOk.className = `btn ${danger ? 'danger' : 'primary'}`;
  UI.modalCancel.textContent = cancelText || 'Отмена';
  UI.modalCancel.hidden = !!hideCancel;
  UI.modal.hidden = false;
  if (hasInput) {
    setTimeout(() => {
      UI.modalInput.focus();
      UI.modalInput.select();
    }, 30);
  } else {
    UI.modalOk.focus();
  }
  return new Promise((resolve) => {
    modalState = { resolve, hasInput };
  });
}

function closeModal(value) {
  if (!modalState) return;
  const { resolve } = modalState;
  modalState = null;
  UI.modal.hidden = true;
  resolve(value);
}

function askPassword(title, html) {
  return showModal({
    title,
    html,
    input: { type: 'password', maxLength: 8, placeholder: '8 символов' },
    okText: 'Подтвердить',
  });
}

/* -------------------------------------------------------------------------- */
/* UI state                                                                   */
/* -------------------------------------------------------------------------- */

function refreshButtons() {
  const active = state.connected && !state.flashing;
  const actionIds = [
    'btnReadWeight', 'btnReadVersion', 'btnReadUid', 'btnZero', 'btnTare', 'btnGetTare',
    'btnGross', 'btnNet', 'btnReadVid', 'btnReadPid', 'btnWritePid', 'btnGravity', 'btnSetPwd',
  ];
  for (const id of actionIds) if (UI[id]) UI[id].disabled = !active;

  UI.btnConnect.disabled = state.connected || state.flashing;
  UI.btnDisconnect.disabled = !state.connected || state.flashing;
  UI.btnPickPort.disabled = state.connected || state.flashing;
  UI.btnDemo.disabled = state.connected || state.flashing;
  UI.btnRefreshPorts.disabled = state.connected || state.flashing;
  UI.portSelect.disabled = state.connected || state.flashing;
  UI.baudSelect.disabled = state.connected || state.flashing;
  UI.btnFlash.disabled = !(active && state.file);
  UI.chkPoll.disabled = !active;
  UI.inputPid.disabled = !active;
  UI.inputSetPwd.disabled = !active;
  UI.inputFlashPwd.disabled = !state.connected || state.flashing;
  UI.chkBootloader.disabled = state.flashing;
}

function setProgress(percent, text) {
  const value = Math.max(0, Math.min(100, percent));
  UI.progressBar.style.width = `${value}%`;
  UI.progressText.textContent = text || `${Math.round(value)} %`;
}

function renderPorts() {
  UI.portSelect.innerHTML = '';
  if (!state.ports.length) {
    const option = document.createElement('option');
    option.textContent = SerialLink.supported ? '— нет выбранных портов —' : '— Web Serial недоступен —';
    option.value = '-1';
    UI.portSelect.appendChild(option);
    return;
  }
  state.ports.forEach((port, index) => {
    const option = document.createElement('option');
    option.value = String(index);
    const info = port.getInfo ? port.getInfo() : {};
    const vid = info.usbVendorId != null ? `VID ${info.usbVendorId.toString(16).toUpperCase().padStart(4, '0')}` : '';
    const pid = info.usbProductId != null ? `PID ${info.usbProductId.toString(16).toUpperCase().padStart(4, '0')}` : '';
    option.textContent = `Порт ${index + 1}${vid || pid ? ` · ${[vid, pid].filter(Boolean).join(' ')}` : ''}`;
    UI.portSelect.appendChild(option);
  });
}

async function refreshPorts(askForNew = false) {
  if (!SerialLink.supported) {
    state.ports = [];
    renderPorts();
    return;
  }
  try {
    if (askForNew) {
      const port = await SerialLink.requestPort();
      if (!port) return;
    }
    state.ports = await SerialLink.grantedPorts();
  } catch (err) {
    log(`Выбор порта отменён: ${err.message}`, 'warn');
    return;
  }
  renderPorts();
  UI.btnConnect.disabled = state.ports.length === 0;
}

/* -------------------------------------------------------------------------- */
/* connection                                                                 */
/* -------------------------------------------------------------------------- */

/** Leave the virtual device so a real port can be used again. */
async function exitDemoMode() {
  if (!state.demo) return;
  state.demo = false;
  if (state.link) {
    try {
      await state.link.close();
    } catch {
      /* ignore */
    }
  }
  state.link = null;
  state.ports = [];
  renderPorts();
  UI.portSelect.disabled = false;
  UI.btnPickPort.disabled = false;
  UI.btnRefreshPorts.disabled = false;
  log('Демо-режим выключен', 'info');
}

function createLink() {
  if (state.link) return state.link;
  const link = state.demo ? new DemoLink() : new SerialLink();
  link.onError = (err) => log(`Ошибка порта: ${err.message}`, 'error');
  link.onClose = () => {
    if (state.connected) handleUnexpectedClose();
  };
  state.link = link;
  return link;
}

function handleUnexpectedClose() {
  state.connected = false;
  stopPolling();
  state.device = null;
  setConnState('error', 'Нет связи');
  refreshButtons();
  if (state.flashing) {
    log('Устройство отключилось во время прошивки!', 'error');
  } else {
    log('Порт закрыт устройством или кабелем', 'warn');
  }
}

async function connect() {
  if (state.connected || state.flashing) return;
  let port = state.ports[Number(UI.portSelect.value)];
  if (state.demo) port = { demo: true };
  if (!port) {
    toast('Сначала выберите порт (кнопка «Выбрать порт…»)', 'error');
    return;
  }
  const baudRate = Number(UI.baudSelect.value);
  UI.btnConnect.disabled = true;

  try {
    const link = createLink();
    await link.open(port, baudRate);
    state.device = new Device(link, {
      onTx: (bytes) => logFrame('tx', bytes),
      onRx: (frame) => {
        logFrame('rx', frame.raw);
        if (frame.cmd === P.CMD.WEIGHT) {
          const weight = P.parseWeight(frame.data);
          if (weight) applyWeight(weight);
        }
      },
    });
    state.connected = true;
    setConnState('online', state.demo ? 'Демо-устройство' : `Подключено · ${baudRate} бод`);
    log(`Порт открыт: ${baudRate} бод, 8-N-1${state.demo ? ' (демо)' : ''}`, 'success');
    refreshButtons();

    await sleep(150);
    // USB-CDC devices sometimes need a moment before the first answer
    for (let attempt = 0; attempt < 3; attempt++) {
      const version = await readVersion(true);
      if (version) break;
      await sleep(400);
    }
    await readUid(true);
    // one silent weight read so the big display is never left empty
    try {
      const weight = await state.device.readWeight(1500);
      if (weight) applyWeight(weight);
    } catch {
      /* device may not answer until it has a stable reading */
    }
    if (UI.chkPoll.checked) startPolling();
  } catch (err) {
    log(`Не удалось открыть порт: ${err.message}`, 'error');
    toast('Не удалось открыть порт. Проверьте драйвер и что порт не занят.', 'error');
    setConnState('error', 'Ошибка');
    try {
      if (state.link) await state.link.close();
    } catch {
      /* ignore */
    }
    state.link = null;
    state.device = null;
    state.connected = false;
    refreshButtons();
  }
}

async function disconnect() {
  if (!state.connected && !state.link) return;
  stopPolling();
  state.connected = false;
  if (state.device) state.device.resetPending('Порт закрыт');
  state.device = null;
  const link = state.link;
  state.link = null;
  try {
    if (link) await link.close();
  } catch (err) {
    log(`Ошибка при закрытии порта: ${err.message}`, 'warn');
  }
  setConnState('', 'Не подключено');
  setProgress(0, '0 %');
  log('Порт закрыт', 'info');
  if (state.demo) {
    state.demo = false;
    state.ports = [];
    renderPorts();
    log('Демо-режим выключен', 'info');
  }
  refreshButtons();
}

function ensureConnected() {
  if (!state.connected || !state.device) {
    toast('Сначала подключитесь к весам', 'error');
    return false;
  }
  return true;
}

/* -------------------------------------------------------------------------- */
/* device reads                                                               */
/* -------------------------------------------------------------------------- */

async function readVersion(silent = false) {
  if (!ensureConnected()) return null;
  try {
    const version = await state.device.readVersion(3000);
    state.version = version;
    UI.valVersion.textContent = version;
    UI.valVersion.title = `Прошивка ${version}`;
    log(`Версия прошивки: ${version}`, 'success');
    return version;
  } catch (err) {
    UI.valVersion.textContent = '—';
    if (!silent) log(`Версия не прочитана: ${err.message}`, 'error');
    else log('Устройство не ответило на запрос версии (возможно, оно в загрузчике)', 'warn');
    return null;
  }
}

function recordUid(uid) {
  const exists = state.uidJournal.some((entry) => entry.uid === uid);
  if (!exists) {
    state.uidJournal.push({ uid, at: new Date().toISOString() });
    try {
      localStorage.setItem(UID_STORAGE_KEY, JSON.stringify(state.uidJournal));
    } catch {
      /* storage disabled */
    }
  }
}

async function readUid(silent = false) {
  if (!ensureConnected()) return null;
  try {
    const uid = await state.device.readUid(2500);
    if (!uid) throw new Error('пустой ответ');
    recordUid(uid);
    UI.valUid.textContent = P.groupUid(uid);
    UI.valUid.title = uid;
    log(`UID: ${uid}`, 'success');
    return uid;
  } catch (err) {
    if (!silent) log(`UID не прочитан: ${err.message}`, 'error');
    return null;
  }
}

function applyWeight(weight) {
  state.weight = weight;
  UI.valWeight.textContent = weight.netText;
  UI.valUnit.textContent = weight.unit;
  UI.valTare.textContent = `${weight.tareText} ${weight.unit}`;
  UI.valSteady.textContent = weight.steady ? 'Стабильно' : 'Нестабильно';
  UI.valSteady.className = `badge ${weight.steady ? 'steady' : 'unstable'}`;
  UI.valWeight.classList.toggle('steady', weight.steady);
  UI.valWeightRaw.textContent = `status ${weight.status} · scale ${weight.scale}`;
}

async function readWeightOnce() {
  if (!ensureConnected()) return;
  try {
    const weight = await state.device.readWeight(2500);
    if (weight) applyWeight(weight);
    log(`Вес: ${weight ? `${weight.netText} ${weight.unit}` : 'нет данных'}`, 'info');
  } catch (err) {
    log(`Вес не прочитан: ${err.message}`, 'error');
  }
}

function startPolling() {
  stopPolling();
  state.pollTimer = setInterval(async () => {
    if (!state.connected || state.flashing || state.actionBusy || state.pollBusy) return;
    state.pollBusy = true;
    try {
      await state.device.readWeight(1200);
    } catch {
      /* silent - polling must not spam the log */
    } finally {
      state.pollBusy = false;
    }
  }, 500);
  log('Автоопрос веса включён (2 Гц)', 'info');
}

function stopPolling() {
  if (state.pollTimer) {
    clearInterval(state.pollTimer);
    state.pollTimer = null;
  }
}

function addResponse(kind, text, ok) {
  const li = document.createElement('li');
  li.className = ok ? 'ok' : 'fail';
  const time = document.createElement('span');
  time.className = 'rt';
  time.textContent = timeString().slice(0, 8);
  const body = document.createElement('span');
  body.textContent = `${METHOD_LABELS[kind] || kind}: ${text}`;
  li.append(time, body);
  UI.methodResponses.prepend(li);
  while (UI.methodResponses.childElementCount > 6) UI.methodResponses.lastElementChild.remove();
}

async function doMethod(kind) {
  if (!ensureConnected() || state.actionBusy) return;
  state.actionBusy = true;
  try {
    let text = '';
    let ok = true;
    switch (kind) {
      case 'zero': {
        const status = await state.device.readStatus(P.requestZero(), P.CMD.ZEROING, 4000, 'ZEROING');
        ok = status === 0;
        text = ok ? 'Zero Success' : `Zero Error (status ${status})`;
        break;
      }
      case 'tare': {
        const status = await state.device.readStatus(P.requestTare(), P.CMD.QU_PI, 4000, 'QU_PI');
        ok = status === 0;
        text = ok ? 'Tare Success' : `Tare Fail (status ${status})`;
        break;
      }
      case 'getTare': {
        const response = await state.device.request(P.requestTareValue(), P.CMD.HUI_PI, 3000, 'HUI_PI');
        const weight = P.parseGrossWeight(response.data);
        ok = !!weight;
        text = weight ? `${weight.text} ${weight.unit}` : 'нет данных';
        break;
      }
      case 'gross':
      case 'net': {
        const weight = await state.device.readGrossWeight(kind === 'net' ? 1 : 0);
        ok = !!weight;
        text = weight ? `${weight.text} ${weight.unit}` : 'нет данных';
        break;
      }
      default:
        return;
    }
    addResponse(kind, text, ok);
    log(`${METHOD_LABELS[kind]}: ${text}`, ok ? 'success' : 'warn');
  } catch (err) {
    addResponse(kind, err.message, false);
    log(`${METHOD_LABELS[kind]}: ${err.message}`, 'error');
  } finally {
    state.actionBusy = false;
  }
}

async function readVidPid(type) {
  if (!ensureConnected() || state.actionBusy) return;
  state.actionBusy = true;
  try {
    const text = await state.device.readVidPid(type);
    const label = type === 1 ? 'VID' : 'PID';
    log(`${label}: ${text || '—'}`, text ? 'success' : 'warn');
    if (text) {
      UI.valVidPid.textContent = text;
      UI.valVidPid.title = text;
      if (type === 2) {
        const match = text.match(/sern=(.*)$/);
        if (match) UI.inputPid.value = match[1].trim();
      }
    }
  } catch (err) {
    log(`${type === 1 ? 'VID' : 'PID'} не прочитан: ${err.message}`, 'error');
  } finally {
    state.actionBusy = false;
  }
}

async function writePid() {
  if (!ensureConnected() || state.actionBusy) return;
  const pid = UI.inputPid.value.trim();
  if (!pid) {
    toast('Введите PID', 'error');
    return;
  }
  if (pid.length > 16) {
    toast('PID не длиннее 16 символов', 'error');
    return;
  }
  state.actionBusy = true;
  try {
    const padded = P.leftPadSpaces(`sern=${pid}`, 21);
    const response = await state.device.request(P.requestWritePid(padded), P.CMD.WRITE_PID, 3000, 'WRITE_PID');
    const status = P.parseStatus(response.data);
    if (status === 0) {
      log(`PID записан: ${pid}`, 'success');
      toast('PID записан', 'success');
    } else {
      log(`Запись PID отклонена (status ${status})`, 'warn');
      toast('Устройство отклонило запись PID', 'error');
    }
  } catch (err) {
    log(`Запись PID не выполнена: ${err.message}`, 'error');
  } finally {
    state.actionBusy = false;
  }
}

async function applyGravity() {
  if (!ensureConnected() || state.actionBusy) return;
  const password = await askPassword('Пароль прошивки', 'Запись калибровки гравитации защищена паролем прошивки (8 символов).');
  if (password == null) return;
  if (password.length !== 8) {
    toast('Пароль должен содержать 8 символов', 'error');
    return;
  }
  state.actionBusy = true;
  try {
    const verified = await verifyFirmwarePassword(state.device, password);
    if (!verified) {
      log('Пароль не принят устройством', 'error');
      toast('Пароль не принят', 'error');
      return;
    }
    const cityId = Number(UI.selectCity.value);
    const cityName = UI.selectCity.options[UI.selectCity.selectedIndex].textContent;
    const status = await state.device.readStatus(P.requestGravity(cityId), P.CMD.GRAVITY_ACCELERATION, 4000, 'GRAVITY');
    if (status === 0) {
      log(`Гравитация записана: ${cityName}`, 'success');
      toast('Калибровка записана', 'success');
    } else {
      log(`Запись гравитации отклонена (status ${status})`, 'warn');
      toast('Устройство отклонило калибровку', 'error');
    }
  } catch (err) {
    log(`Калибровка не выполнена: ${err.message}`, 'error');
  } finally {
    state.actionBusy = false;
  }
}

async function applyFirmwarePassword() {
  if (!ensureConnected() || state.actionBusy) return;
  const password = UI.inputSetPwd.value.trim();
  if (password.length !== 8) {
    toast('Пароль должен содержать 8 символов', 'error');
    return;
  }
  state.actionBusy = true;
  try {
    const verified = await verifyFirmwarePassword(state.device, password);
    if (verified) {
      log('Пароль прошивки подтверждён', 'success');
      toast('Пароль подтверждён', 'success');
    } else {
      log('Пароль прошивки не принят (повторите ввод)', 'warn');
      toast('Пароль не принят', 'error');
    }
  } catch (err) {
    log(`Проверка пароля не выполнена: ${err.message}`, 'error');
  } finally {
    state.actionBusy = false;
  }
}

/* -------------------------------------------------------------------------- */
/* firmware file                                                              */
/* -------------------------------------------------------------------------- */

async function pickFile(file) {
  if (!file || state.flashing) return;
  try {
    const buffer = new Uint8Array(await file.arrayBuffer());
    if (!buffer.length) throw new Error('файл пуст');
    const sha = await sha256Hex(buffer);
    state.file = {
      name: file.name,
      size: buffer.length,
      mtimeMs: file.lastModified || Date.now(),
      data: buffer,
      sha,
    };
    UI.fileInfo.hidden = false;
    UI.fileInfo.innerHTML = `<div>${escapeHtml(file.name)}</div><div class="sha">${formatFileSize(buffer.length)} · SHA-256 ${sha.slice(0, 16)}…</div>`;
    UI.dropZone.classList.add('has-file');
    log(`Выбран файл прошивки: ${file.name} · ${formatFileSize(buffer.length)} · SHA-256 ${sha}`, 'info');
    if (!/\.bin$/i.test(file.name)) log('Расширение файла не .bin — убедитесь, что это образ прошивки', 'warn');
    if (buffer.length > 1024 * 1024) log('Файл больше 1 МБ — проверьте, что выбран правильный образ', 'warn');
    refreshButtons();
  } catch (err) {
    log(`Не удалось прочитать файл: ${err.message}`, 'error');
    toast('Не удалось прочитать файл', 'error');
  }
}

async function startFlash() {
  if (!state.file || !state.connected || state.flashing) return;
  const bootloaderMode = UI.chkBootloader.checked;
  const password = UI.inputFlashPwd.value.trim();

  if (!bootloaderMode && password.length !== 8) {
    toast('Пароль прошивки должен содержать 8 символов', 'error');
    UI.inputFlashPwd.focus();
    return;
  }

  const confirmed = await showModal({
    title: 'Записать прошивку в весы?',
    html: `<p><b>${escapeHtml(state.file.name)}</b><br>
      Размер: ${formatFileSize(state.file.size)}<br>
      SHA-256: <code>${state.file.sha}</code></p>
      <p>Версия сейчас: <b>${state.version || 'неизвестна'}</b><br>
      Режим: <b>${bootloaderMode ? 'загрузчик (menu)' : 'рабочая прошивка (пароль + 0F)'}</b><br>
      Порт: ${escapeHtml(UI.connText.textContent)}</p>
      <p class="muted small">Прерывание записи может вывести весы из строя. Не отключайте кабель и не закрывайте вкладку до сообщения об успехе.</p>`,
    okText: 'Прошить',
    danger: true,
  });
  if (!confirmed) return;

  state.flashing = true;
  stopPolling();
  refreshButtons();
  setProgress(0, '0 %');
  setConnState('busy', 'Прошивка…');
  const startedAt = Date.now();
  let failure = null;
  log(`=== Начало прошивки: ${state.file.name} (${formatFileSize(state.file.size)}) ===`, 'info');

  try {
    const result = await flashFirmware({
      device: state.device,
      link: state.link,
      file: state.file,
      password,
      bootloaderMode,
      onLog: (message, level) => log(message, level || 'info'),
      onProgress: (percent) => setProgress(percent),
    });

    const seconds = ((Date.now() - startedAt) / 1000).toFixed(1);
    if (result.version) {
      state.version = result.version;
      UI.valVersion.textContent = result.version;
      log(`Прошивка завершена за ${seconds} с. Версия после записи: ${result.version}`, 'success');
      toast(`Прошивка записана: ${result.version}`, 'success');
    } else {
      log(`Файл передан за ${seconds} с, но версия не прочитана — переподключите весы и проверьте версию`, 'warn');
      toast('Файл передан. Проверьте версию после переподключения', 'warn');
    }
    await readUid(true);
  } catch (err) {
    failure = err;
    log(`Прошивка не выполнена: ${err.message}`, 'error');
    toast('Прошивка не выполнена', 'error');
  } finally {
    if (state.device && state.device.rawMode) state.device.exitRaw();
    state.flashing = false;
    setConnState(state.connected ? 'online' : 'error', state.connected ? `Подключено · ${UI.baudSelect.value} бод` : 'Нет связи');
    refreshButtons();
  }

  if (failure) {
    await showModal({
      title: 'Прошивка не выполнена',
      html: `<p><code>${escapeHtml(failure.message)}</code></p>
        <p class="muted">Что проверить:</p>
        <ul class="muted small">
          <li>кабель и питание весов, порт не занят другой программой;</li>
          <li>скорость порта 9600 (заводская) и правильный пароль прошивки;</li>
          <li>если весы уже не отвечают на запрос версии — включите режим «Устройство уже в загрузчике» и повторите;</li>
          <li>после неудачной попытки отключите и подключите порт заново.</li>
        </ul>`,
      okText: 'Понятно',
      hideCancel: true,
    });
  }
}

/* -------------------------------------------------------------------------- */
/* log export                                                                 */
/* -------------------------------------------------------------------------- */

function saveLog() {
  if (!state.logText.length) {
    toast('Журнал пуст', 'warn');
    return;
  }
  const header = [
    'ACS-15 JPOS Web Tool - журнал сеанса',
    `Дата: ${new Date().toLocaleString()}`,
    `Порт: ${UI.connText.textContent}`,
    `Версия прошивки: ${state.version || 'неизвестна'}`,
    '',
  ];
  download(`acs15-log-${fileStamp()}.txt`, [...header, ...state.logText].join('\r\n') + '\r\n');
  log('Журнал сохранён в файл', 'info');
}

function saveUidJournal() {
  if (!state.uidJournal.length) {
    toast('UID-журнал пуст', 'warn');
    return;
  }
  const pad = (n) => String(n).padStart(2, '0');
  const lines = ['获取设备UID'];
  for (const entry of state.uidJournal) {
    const date = new Date(entry.at);
    const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
    lines.push(`uid  ${entry.uid}  ${stamp}`);
  }
  download('jpos.txt', lines.join('\r\n') + '\r\n');
  log(`UID-журнал сохранён (${state.uidJournal.length} записей)`, 'info');
}

/* -------------------------------------------------------------------------- */
/* init                                                                       */
/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/* tabs                                                                      */
/* -------------------------------------------------------------------------- */

const TAB_VIEWS = { tool: 'viewTool', docs: 'viewDocs' };

function setTab(name, { updateHash = true } = {}) {
  const tab = TAB_VIEWS[name] ? name : 'tool';
  state.activeTab = tab;
  for (const key of Object.keys(TAB_VIEWS)) {
    const button = UI[key === 'tool' ? 'tabBtnTool' : 'tabBtnDocs'];
    const view = UI[TAB_VIEWS[key]];
    const active = key === tab;
    if (button) {
      button.classList.toggle('is-active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    if (view) view.hidden = !active;
  }
  if (UI.tabsInfo) {
    UI.tabsInfo.textContent = tab === 'docs' && state.docs.loaded ? `DOC · ${state.docs.items.length} файл(ов)` : '';
  }
  if (updateHash) {
    const hash = tab === 'docs' ? '#docs' : '';
    history.replaceState(null, '', `${location.pathname}${location.search}${hash}`);
  }
  if (tab === 'docs') loadDocs();
}

/* -------------------------------------------------------------------------- */
/* documentation (folder DOC on the server)                                  */
/* -------------------------------------------------------------------------- */

async function fetchDocsFromApi() {
  try {
    const response = await fetch('api/docs', { cache: 'no-store' });
    if (!response.ok) return null;
    const payload = await response.json();
    return Array.isArray(payload.docs) ? payload.docs : null;
  } catch {
    return null;
  }
}

async function fetchDocsManifest() {
  try {
    const response = await fetch('DOC/docs.json', { cache: 'no-store' });
    if (!response.ok) return null;
    const payload = await response.json();
    return Array.isArray(payload.docs) ? payload.docs : null;
  } catch {
    return null;
  }
}

async function fetchDocsFromListing() {
  let response;
  try {
    response = await fetch('DOC/', { cache: 'no-store' });
  } catch {
    return null;
  }
  if (!response.ok) return null;

  const listing = new DOMParser().parseFromString(await response.text(), 'text/html');
  const names = new Set();
  for (const link of listing.querySelectorAll('a[href]')) {
    const href = link.getAttribute('href') || '';
    if (!/\.html?$/i.test(href)) continue;
    if (/^([a-z]+:|\/|\.\.)/i.test(href)) continue;
    names.add(decodeURIComponent(href.split('?')[0]));
  }
  if (!names.size) return null;

  const docs = [];
  for (const name of names) {
    const item = { name, url: `DOC/${encodeURIComponent(name)}`, title: name, description: '', size: 0, modified: null };
    try {
      const head = await (await fetch(item.url, { cache: 'no-store' })).text();
      const parsed = new DOMParser().parseFromString(head, 'text/html');
      if (parsed.title) item.title = parsed.title;
      const meta = parsed.querySelector('meta[name="description"]');
      if (meta && meta.content) item.description = meta.content;
      item.size = new Blob([head]).size;
    } catch {
      /* keep the file name as the title */
    }
    docs.push(item);
  }
  docs.sort((a, b) => a.title.localeCompare(b.title, 'ru'));
  return docs;
}

function docCard(item) {
  const card = document.createElement('a');
  card.className = 'doc-card';
  card.href = item.url;
  card.target = '_blank';
  card.rel = 'noopener';

  const icon = document.createElement('div');
  icon.className = 'doc-icon';
  icon.textContent = 'HTML';

  const body = document.createElement('div');
  body.className = 'doc-body-text';

  const title = document.createElement('span');
  title.className = 'doc-title-link';
  title.textContent = item.title || item.name;

  const description = document.createElement('span');
  description.className = 'doc-desc';
  description.textContent = item.description || 'Описание не задано';

  const meta = document.createElement('span');
  meta.className = 'doc-meta';
  const parts = [];
  if (item.size) parts.push(formatFileSize(item.size));
  if (item.modified) {
    const date = new Date(item.modified);
    if (!Number.isNaN(date.getTime())) parts.push(date.toLocaleDateString('ru-RU'));
  }
  parts.push(item.name);
  meta.textContent = parts.join(' · ');

  body.append(title, description, meta);
  card.append(icon, body);
  return card;
}

function renderDocs() {
  const query = (UI.docsSearch.value || '').trim().toLowerCase();
  const items = state.docs.items.filter((item) => {
    if (!query) return true;
    return `${item.title} ${item.description} ${item.name}`.toLowerCase().includes(query);
  });

  UI.docList.innerHTML = '';
  const fragment = document.createDocumentFragment();
  for (const item of items) fragment.appendChild(docCard(item));
  UI.docList.appendChild(fragment);

  if (items.length) {
    UI.docsEmpty.hidden = true;
  } else {
    UI.docsEmpty.hidden = false;
    UI.docsEmpty.textContent = state.docs.items.length
      ? 'По запросу ничего не найдено.'
      : 'В папке DOC нет HTML-документов.';
  }
  UI.docsCount.textContent = `${items.length} из ${state.docs.items.length}`;
  if (state.activeTab === 'docs') UI.tabsInfo.textContent = `DOC · ${state.docs.items.length} файл(ов)`;
}

async function loadDocs(force = false) {
  if (state.docs.loading) return;
  if (state.docs.loaded && !force) {
    renderDocs();
    return;
  }
  state.docs.loading = true;
  UI.docsEmpty.hidden = true;
  UI.docList.innerHTML = '<div class="docs-loading muted">Чтение папки DOC…</div>';
  UI.docsCount.textContent = 'загрузка…';

  try {
    const serverKind = document.querySelector('meta[name="acs15-server"]');
    const useApi = serverKind && serverKind.getAttribute('content') === 'node';
    // Static hosts (GitHub Pages, custom domains) provide neither the API nor
    // directory listings: there the folder is indexed by DOC/docs.json
    // (rebuild it after adding files). Listings are only tried on localhost.
    const isLocalHost = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(location.hostname);
    let docs = useApi ? await fetchDocsFromApi() : null;
    if (!docs && isLocalHost) docs = await fetchDocsFromListing();
    if (!docs) docs = await fetchDocsManifest();
    if (!docs) throw new Error('список файлов недоступен');
    state.docs.items = docs;
    state.docs.loaded = true;
    renderDocs();
  } catch (error) {
    state.docs.loaded = false;
    UI.docList.innerHTML = '';
    UI.docsCount.textContent = 'нет данных';
    UI.docsEmpty.hidden = false;
    UI.docsEmpty.innerHTML =
      `Не удалось прочитать папку <code>DOC</code>: ${escapeHtml(error.message)}.<br>` +
      'Убедитесь, что папка DOC лежит рядом с index.html, а сервер запущен из каталога web.';
    if (state.activeTab === 'docs') UI.tabsInfo.textContent = '';
  } finally {
    state.docs.loading = false;
  }
}

function cacheElements() {
  const ids = [
    'connPill', 'connDot', 'connText', 'serialSupport', 'portSelect', 'baudSelect', 'btnRefreshPorts',
    'btnConnect', 'btnDisconnect', 'btnPickPort', 'btnDemo', 'devTag', 'valVersion', 'valUid', 'valVidPid',
    'valWeight', 'valUnit', 'valSteady', 'valTare', 'valWeightRaw', 'btnReadWeight', 'chkPoll',
    'btnReadVersion', 'btnReadUid', 'btnZero', 'btnTare', 'btnGetTare', 'btnGross', 'btnNet',
    'methodResponses', 'btnReadVid', 'btnReadPid', 'inputPid', 'btnWritePid', 'selectCity', 'btnGravity',
    'inputSetPwd', 'btnSetPwd', 'flashTag', 'dropZone', 'fileInput', 'fileInfo', 'inputFlashPwd',
    'chkBootloader', 'btnFlash', 'progressBar', 'progressText', 'flashHint', 'counters', 'chkHexLog',
    'btnUidLog', 'btnClearLog', 'btnSaveLog', 'log', 'modal', 'modalTitle', 'modalText', 'modalField',
    'modalInput', 'modalCancel', 'modalOk', 'toast', 'tab-btn-tool', 'tab-btn-docs', 'viewTool',
    'viewDocs', 'docsCount', 'docList', 'docsEmpty', 'docsSearch', 'btnDocsRefresh', 'tabsInfo',
  ];
  for (const id of ids) UI[id] = $(id);
  UI.tabBtnTool = UI['tab-btn-tool'];
  UI.tabBtnDocs = UI['tab-btn-docs'];
}

function wireEvents() {
  UI.btnConnect.addEventListener('click', connect);
  UI.btnDisconnect.addEventListener('click', disconnect);
  UI.btnPickPort.addEventListener('click', async () => {
    await exitDemoMode();
    await refreshPorts(true);
  });
  UI.btnRefreshPorts.addEventListener('click', async () => {
    await exitDemoMode();
    await refreshPorts(false);
  });
  UI.btnDemo.addEventListener('click', async () => {
    if (state.connected || state.flashing) return;
    if (state.link) {
      try {
        await state.link.close();
      } catch {
        /* ignore */
      }
      state.link = null;
    }
    state.demo = true;
    state.ports = [];
    renderPorts();
    UI.portSelect.innerHTML = '<option>Демо-устройство (виртуальные весы)</option>';
    UI.portSelect.disabled = true;
    UI.btnPickPort.disabled = true;
    UI.btnRefreshPorts.disabled = true;
    log('Включён демо-режим: подключение к виртуальным весам', 'warn');
    await connect();
  });

  UI.btnReadVersion.addEventListener('click', () => readVersion(false));
  UI.btnReadUid.addEventListener('click', () => readUid(false));
  UI.btnReadWeight.addEventListener('click', readWeightOnce);
  UI.chkPoll.addEventListener('change', () => {
    if (UI.chkPoll.checked) {
      if (state.connected) startPolling();
    } else {
      stopPolling();
      log('Автоопрос веса выключен', 'info');
    }
  });

  UI.btnZero.addEventListener('click', () => doMethod('zero'));
  UI.btnTare.addEventListener('click', () => doMethod('tare'));
  UI.btnGetTare.addEventListener('click', () => doMethod('getTare'));
  UI.btnGross.addEventListener('click', () => doMethod('gross'));
  UI.btnNet.addEventListener('click', () => doMethod('net'));

  UI.btnReadVid.addEventListener('click', () => readVidPid(1));
  UI.btnReadPid.addEventListener('click', () => readVidPid(2));
  UI.btnWritePid.addEventListener('click', writePid);
  UI.inputPid.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') writePid();
  });

  UI.btnGravity.addEventListener('click', applyGravity);
  UI.btnSetPwd.addEventListener('click', applyFirmwarePassword);
  UI.inputSetPwd.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') applyFirmwarePassword();
  });

  UI.dropZone.addEventListener('click', () => {
    if (!state.flashing) UI.fileInput.click();
  });
  UI.dropZone.addEventListener('keydown', (event) => {
    if ((event.key === 'Enter' || event.key === ' ') && !state.flashing) {
      event.preventDefault();
      UI.fileInput.click();
    }
  });
  UI.fileInput.addEventListener('change', () => {
    const file = UI.fileInput.files && UI.fileInput.files[0];
    if (file) pickFile(file);
    UI.fileInput.value = '';
  });
  for (const type of ['dragenter', 'dragover']) {
    UI.dropZone.addEventListener(type, (event) => {
      event.preventDefault();
      if (!state.flashing) UI.dropZone.classList.add('drag');
    });
  }
  for (const type of ['dragleave', 'drop']) {
    UI.dropZone.addEventListener(type, (event) => {
      event.preventDefault();
      UI.dropZone.classList.remove('drag');
    });
  }
  UI.dropZone.addEventListener('drop', (event) => {
    const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
    if (file && !state.flashing) pickFile(file);
  });

  UI.btnFlash.addEventListener('click', startFlash);

  UI.chkHexLog.addEventListener('change', () => {
    state.hexLog = UI.chkHexLog.checked;
    log(state.hexLog ? 'Показ кадров в HEX включён' : 'Показ кадров в HEX выключен', 'info');
  });
  UI.btnClearLog.addEventListener('click', () => {
    UI.log.innerHTML = '';
    state.logText = [];
  });
  UI.btnSaveLog.addEventListener('click', saveLog);
  UI.btnUidLog.addEventListener('click', saveUidJournal);

  UI.modalOk.addEventListener('click', () => closeModal(modalState && modalState.hasInput ? UI.modalInput.value : true));
  UI.modalCancel.addEventListener('click', () => closeModal(null));
  UI.modal.addEventListener('click', (event) => {
    if (event.target === UI.modal) closeModal(null);
  });
  document.addEventListener('keydown', (event) => {
    if (!UI.modal.hidden) {
      if (event.key === 'Enter' && modalState && modalState.hasInput) {
        event.preventDefault();
        closeModal(UI.modalInput.value);
      } else if (event.key === 'Escape') {
        closeModal(null);
      }
      return;
    }
    if (event.key === 'Escape' && state.connected && !state.flashing) disconnect();
  });

  UI.tabBtnTool.addEventListener('click', () => setTab('tool'));
  UI.tabBtnDocs.addEventListener('click', () => setTab('docs'));
  window.addEventListener('hashchange', () => setTab(location.hash === '#docs' ? 'docs' : 'tool', { updateHash: false }));
  UI.docsSearch.addEventListener('input', renderDocs);
  UI.btnDocsRefresh.addEventListener('click', () => loadDocs(true));

  if (navigator.serial) {
    navigator.serial.addEventListener('disconnect', () => {
      if (state.connected) handleUnexpectedClose();
      refreshPorts(false);
    });
    navigator.serial.addEventListener('connect', () => refreshPorts(false));
  }

  setInterval(() => {
    const link = state.link;
    if (!link) {
      UI.counters.textContent = 'RX 0 · TX 0';
      return;
    }
    UI.counters.textContent = `RX ${link.rxBytes} · TX ${link.txBytes}`;
  }, 300);
}

async function init() {
  cacheElements();

  for (const rate of BAUD_RATES) {
    const option = document.createElement('option');
    option.value = String(rate);
    option.textContent = `${rate} бод`;
    UI.baudSelect.appendChild(option);
  }
  UI.baudSelect.value = '9600';

  try {
    state.uidJournal = JSON.parse(localStorage.getItem(UID_STORAGE_KEY) || '[]');
  } catch {
    state.uidJournal = [];
  }

  wireEvents();
  refreshButtons();
  setConnState('', 'Не подключено');
  setTab(location.hash === '#docs' ? 'docs' : 'tool', { updateHash: false });

  const demo = new URLSearchParams(location.search).get('demo');
  if (!SerialLink.supported) {
    UI.serialSupport.textContent = 'Web Serial недоступен';
    UI.serialSupport.className = 'tag warn';
    log('Браузер не поддерживает Web Serial API. Откройте страницу в Chrome или Edge (http://localhost).', 'error');
    UI.btnConnect.disabled = true;
    UI.btnPickPort.disabled = true;
    UI.btnRefreshPorts.disabled = true;
  } else {
    log('Готов к работе. Выберите порт и нажмите «Подключить».', 'info');
    await refreshPorts(false);
  }
  if (demo) {
    state.demo = true;
    log('Демо-режим включён через ?demo=1', 'warn');
    UI.portSelect.innerHTML = '<option>Демо-устройство (виртуальные весы)</option>';
    UI.portSelect.disabled = true;
    await connect();
  }
  refreshButtons();
}

init();
