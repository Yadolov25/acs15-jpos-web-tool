/**
 * Лендинг DKP ACS-15: модальные окна настройки весов и документации.
 *
 * Пароль настройки — только клиентская защита от случайного открытия:
 * страница настройки сама по себе не содержит секретов.
 */

const SETTINGS_PASSWORD = '8264';
const SETTINGS_PAGE = 'settings.html';
const DRIVE_FOLDER_ID = '1vLiJOqKaBISrVerQ0PVYCpb6b7ZCoXY5';
const DRIVE_FOLDER_URL = `https://drive.google.com/drive/folders/${DRIVE_FOLDER_ID}?usp=sharing`;
const DRIVE_MANIFEST = 'DOC/drive-docs.json';
const DRIVE_CONFIG = 'DOC/drive-config.json';

const $ = (id) => document.getElementById(id);

/* ------------------------------------------------------------------ helpers */

const isChromium = () => {
  const ua = navigator.userAgent;
  return /Chrome\/\d+/.test(ua) || /Edg\/\d+/.test(ua) || /Chromium\//.test(ua);
};

function openModal(modal) {
  if (!modal) return;
  modal.hidden = false;
  document.body.style.overflow = 'hidden';
  modal.dispatchEvent(new Event('modal:open'));
  const focusable = modal.querySelector('input, button');
  if (focusable) setTimeout(() => focusable.focus(), 40);
}

function closeModal(modal) {
  if (!modal) return;
  modal.hidden = true;
  if (!document.querySelector('.modal:not([hidden])')) {
    document.body.style.overflow = '';
  }
}

function wireModal(modal) {
  if (!modal) return;
  modal.addEventListener('click', (event) => {
    if (event.target === modal) closeModal(modal);
  });
  for (const button of modal.querySelectorAll('[data-close]')) {
    button.addEventListener('click', () => closeModal(modal));
  }
}

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  for (const modal of document.querySelectorAll('.modal:not([hidden])')) closeModal(modal);
});

/* --------------------------------------------------------------- settings */

function setupSettings() {
  const modal = $('settingsModal');
  const form = $('settingsForm');
  const input = $('settingsPassword');
  const error = $('settingsError');
  const hint = $('browserHint');
  const urlField = $('settingsUrl');
  const copyButton = $('btnCopyUrl');
  const link = $('settingsLink');
  if (!modal || !form) return;

  const absoluteSettingsUrl = new URL(SETTINGS_PAGE, location.href).href;
  if (urlField) urlField.value = absoluteSettingsUrl;
  if (link) link.href = SETTINGS_PAGE;

  const showError = (message) => {
    if (!error) return;
    error.textContent = message;
    error.hidden = false;
    input.value = '';
    input.focus();
  };

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const value = input.value.trim();

    if (value !== SETTINGS_PASSWORD) {
      showError('Неверный пароль. Попробуйте ещё раз.');
      return;
    }

    error.hidden = true;

    if (isChromium()) {
      // Пароль верный и браузер подходит — открываем страницу настройки.
      location.href = SETTINGS_PAGE;
      return;
    }

    if (hint) hint.hidden = false;
  });

  if (copyButton && urlField) {
    copyButton.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(urlField.value);
        copyButton.textContent = 'Скопировано';
        setTimeout(() => {
          copyButton.textContent = 'Скопировать';
        }, 1600);
      } catch {
        urlField.select();
      }
    });
  }

  modal.addEventListener('modal:open', () => {
    if (hint) hint.hidden = true;
    if (error) error.hidden = true;
    input.value = '';
  });

  return modal;
}

/* -------------------------------------------------------------------- docs */

function fileKind(name) {
  const extension = name.split('.').pop().toLowerCase();
  const kinds = {
    zip: 'Архив ZIP',
    rar: 'Архив RAR',
    '7z': 'Архив 7-Zip',
    pdf: 'Документ PDF',
    doc: 'Документ Word',
    docx: 'Документ Word',
    xls: 'Таблица Excel',
    xlsx: 'Таблица Excel',
    ppt: 'Презентация',
    pptx: 'Презентация',
    png: 'Изображение',
    jpg: 'Изображение',
    jpeg: 'Изображение',
    txt: 'Текстовый файл',
    bin: 'Файл прошивки',
  };
  return kinds[extension] || extension.toUpperCase();
}

function fileIcon(name) {
  const extension = name.split('.').pop().toLowerCase();
  if (['zip', 'rar', '7z'].includes(extension)) {
    return '<svg viewBox="0 0 24 24"><path d="M21 8v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8"/><path d="M2 8h20l-1.5-4.5A2 2 0 0 0 18.6 2H5.4a2 2 0 0 0-1.9 1.5Z"/><path d="M10 12h4"/></svg>';
  }
  if (extension === 'pdf') {
    return '<svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/><path d="M8 13h8"/><path d="M8 17h5"/></svg>';
  }
  return '<svg viewBox="0 0 24 24"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8Z"/><path d="M14 2v6h6"/></svg>';
}

function renderDocs(container, files) {
  container.innerHTML = '';
  for (const file of files) {
    const item = document.createElement('a');
    item.className = 'doc-item';
    item.href = file.url;
    item.target = '_blank';
    item.rel = 'noopener';

    const icon = document.createElement('span');
    icon.className = 'doc-icon';
    icon.innerHTML = fileIcon(file.name);

    const text = document.createElement('span');
    const name = document.createElement('span');
    name.className = 'doc-name';
    name.textContent = file.name;
    const kind = document.createElement('span');
    kind.className = 'doc-kind';
    kind.textContent = fileKind(file.name);
    text.append(name, kind);

    item.append(icon, text);
    container.append(item);
  }
}

function pluralFiles(count) {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return 'файл';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'файла';
  return 'файлов';
}

function formatMoment(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

async function readDriveConfig() {
  try {
    const response = await fetch(`${DRIVE_CONFIG}?t=${Date.now()}`, { cache: 'no-store' });
    if (!response.ok) return {};
    return await response.json();
  } catch {
    return {};
  }
}

async function fetchDriveApiList(apiKey) {
  const query = encodeURIComponent(`'${DRIVE_FOLDER_ID}' in parents and trashed = false`);
  const fields = encodeURIComponent('nextPageToken,files(id,name,mimeType,modifiedTime,size)');
  const files = [];
  let pageToken = '';

  for (let page = 0; page < 5; page += 1) {
    const suffix = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
    const url = `https://www.googleapis.com/drive/v3/files?q=${query}&key=${apiKey}` +
      `&fields=${fields}&orderBy=name&pageSize=200${suffix}`;
    const response = await fetch(url, { cache: 'no-store' });
    if (!response.ok) throw new Error(`Drive API HTTP ${response.status}`);
    const payload = await response.json();

    for (const file of payload.files || []) {
      if (file.mimeType === 'application/vnd.google-apps.folder') continue;
      files.push({
        name: file.name,
        id: file.id,
        modified: file.modifiedTime || null,
        size: file.size ? Number(file.size) : null,
        url: `https://drive.google.com/file/d/${file.id}/view`,
      });
    }

    pageToken = payload.nextPageToken || '';
    if (!pageToken) break;
  }

  files.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
  return files;
}

async function loadDocs() {
  const list = $('docsList');
  const frame = $('docsFrame');
  const folderLink = $('driveFolderLink');
  const subtitle = $('docsSubtitle');
  if (!list) return;

  if (folderLink) folderLink.href = DRIVE_FOLDER_URL;

  // Список перечитывается при каждом открытии раздела. Если в DOC/drive-config.json
  // задан ключ Google API — читаем папку напрямую с Google; иначе берём манифест
  // DOC/drive-docs.json (его обновляет GitHub Actions или скрипт tools/update_drive_docs.py).
  try {
    const config = await readDriveConfig();
    let data = null;

    if (config.apiKey) {
      try {
        const liveFiles = await fetchDriveApiList(config.apiKey);
        data = {
          folder: { name: 'ACS-15', url: DRIVE_FOLDER_URL },
          generated: new Date().toISOString(),
          files: liveFiles,
          live: true,
        };
      } catch (error) {
        console.warn(
          'Drive API недоступен (проверьте, что Google Drive API включён для проекта ключа ' +
            'и ключ не ограничен другим API), используется DOC/drive-docs.json:',
          error,
        );
      }
    }

    if (!data) {
      const response = await fetch(`${DRIVE_MANIFEST}?t=${Date.now()}`, { cache: 'no-store' });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      data = await response.json();
    }

    const files = Array.isArray(data.files) ? data.files : [];

    if (data.folder && data.folder.url && folderLink) folderLink.href = data.folder.url;
    if (subtitle) {
      const stamp = formatMoment(data.generated);
      const parts = [
        `Папка «${(data.folder && data.folder.name) || 'ACS-15'}» на Google Drive`,
        `${files.length} ${pluralFiles(files.length)}`,
      ];
      if (stamp) parts.push(`обновлено ${stamp}`);
      subtitle.textContent = parts.join(' · ');
    }

    if (!files.length) {
      list.innerHTML = '<p class="docs-error">В папке пока нет файлов.</p>';
      return;
    }
    renderDocs(list, files);
  } catch (error) {
    // Манифест недоступен — показываем живую папку Google Drive в iframe.
    list.hidden = true;
    if (frame) {
      frame.hidden = false;
      const iframe = frame.querySelector('iframe');
      if (iframe && !iframe.src) {
        iframe.src = `https://drive.google.com/embeddedfolderview?id=${DRIVE_FOLDER_ID}#list`;
      }
    }
    if (subtitle) subtitle.textContent = 'Папка на Google Drive';
    console.warn('drive manifest failed:', error);
  }
}

/* -------------------------------------------------------------------- init */

const settingsModal = setupSettings();
const docsModal = $('docsModal');

wireModal(settingsModal);
wireModal(docsModal);

for (const button of [$('btnSettings'), $('btnSettingsHero')]) {
  if (button) button.addEventListener('click', () => openModal(settingsModal));
}

for (const button of [$('btnDocs'), $('btnDocsHero')]) {
  if (button) {
    button.addEventListener('click', () => {
      openModal(docsModal);
      loadDocs();
    });
  }
}

const liveButton = $('btnDriveLive');
if (liveButton) {
  liveButton.addEventListener('click', () => {
    const frame = $('docsFrame');
    const iframe = $('driveFrame');
    if (!frame || !iframe) return;
    const show = frame.hidden;
    frame.hidden = !show;
    if (show && !iframe.src) {
      iframe.src = `https://drive.google.com/embeddedfolderview?id=${DRIVE_FOLDER_ID}#list`;
    }
    liveButton.textContent = show ? 'Скрыть живую папку' : 'Живая папка';
  });
}
