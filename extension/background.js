/**
 * Главный фоновый координатор расширения «Запись вкладок» (Manifest V3).
 * Управляет записью, горячими клавишами, детектором встреч, сохранением файлов и автообновлением с GitHub.
 */
import {
  DEFAULT_SETTINGS,
  EXTENSION_VERSION,
  NATIVE_HOST_NAME,
  STORAGE_KEY_SEEN_VERSION,
  STORAGE_KEY_UPDATE_STATE,
  formatDuration,
  isNewerVersion,
  loadSettings,
  matchMeetingSite,
  sanitizeFilePart
} from './shared/config.js';

const OFFSCREEN_URL = 'offscreen.html';
const UPDATE_ALARM_NAME = 'tabRecorderAutoUpdate';
const SESSION_KEY_RECORDING = 'tabRecorderActiveSession';
const STORAGE_KEY_LAST_DOWNLOAD = 'tabRecorderLastDownload';

let recordingState = {
  active: false,
  paused: false,
  sourceType: 'tab',
  tabId: null,
  tabUrl: '',
  tabOrigin: '',
  tabTitle: '',
  startedAtMs: 0,
  pausedAtMs: 0,
  totalPausedMs: 0,
  filename: '',
  bookmarks: [],
  autoSlidesCount: 0,
  saveSubfolder: 'TabRecorder'
};

let badgeTimer = null;
let pendingDownloads = new Map(); // downloadId -> { blobUrl, opfsFile, isPrimaryVideo }
let notificationDownloadMap = new Map(); // notificationId -> downloadId
let pendingReloadAfterRecording = false;
let pendingStartAfterMicPermission = null; // { tabId, sourceType }
let stateHydrated = false;
let lastLightUpdateCheckMs = 0;

async function persistRecordingState() {
  try {
    await chrome.storage.session.set({ [SESSION_KEY_RECORDING]: recordingState });
  } catch {}
}

async function hydrateRecordingState() {
  if (stateHydrated) return;
  stateHydrated = true;
  try {
    const saved = (await chrome.storage.session.get(SESSION_KEY_RECORDING))[SESSION_KEY_RECORDING];
    if (saved && saved.active) {
      const live = await sendToOffscreen({ type: 'OFFSCREEN_GET_LEVELS' }).catch(() => null);
      if (live?.ok && live.active) {
        recordingState = { ...recordingState, ...saved };
        startBadgeTimer();
      } else {
        await chrome.storage.session.remove(SESSION_KEY_RECORDING);
      }
    }
  } catch {}
}

hydrateRecordingState();

// --- Инициализация и расписание автообновления ---

chrome.runtime.onInstalled.addListener(async () => {
  const settings = await loadSettings();
  await scheduleUpdateAlarm(settings);
  await checkRecoveryOnIdle();
  checkDiskOrRemoteUpdate({ forceRemote: false }).catch(() => {});
});

chrome.runtime.onStartup.addListener(async () => {
  const settings = await loadSettings();
  await scheduleUpdateAlarm(settings);
  if (settings.autoUpdateEnabled) {
    checkDiskOrRemoteUpdate({ forceRemote: true }).catch(() => {});
  }
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === UPDATE_ALARM_NAME) {
    const settings = await loadSettings();
    if (settings.autoUpdateEnabled) {
      checkDiskOrRemoteUpdate({ forceRemote: true }).catch(() => {});
    }
  }
});

async function scheduleUpdateAlarm(settings) {
  await chrome.alarms.clear(UPDATE_ALARM_NAME);
  if (!settings.autoUpdateEnabled) return;
  // Лёгкая автопроверка каждые 20 минут (300 байт манифеста с GitHub + сверка локального диска)
  const mins = Math.max(15, Math.min(60, Number(settings.autoUpdateIntervalHours || 1) * 20));
  chrome.alarms.create(UPDATE_ALARM_NAME, { periodInMinutes: mins });
}

// --- Слежение за вкладками (обнаружение встреч и авто-стоп) ---

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo, tab) => {
  await hydrateRecordingState();
  if (!tab || !tab.url) return;
  const settings = await loadSettings();

  // Авто-стоп при уходе со страницы/домена во время записи
  if (recordingState.active && recordingState.sourceType === 'tab' && recordingState.tabId === tabId) {
    if (changeInfo.url && settings.autoStopOnDomainLeave) {
      try {
        const nextOrigin = new URL(changeInfo.url).origin;
        if (recordingState.tabOrigin && nextOrigin !== recordingState.tabOrigin) {
          await stopRecordingFlow('domain_left');
          return;
        }
      } catch {}
    }
    if (changeInfo.status === 'complete') {
      await injectContentScript(tabId, settings, true, recordingState.startedAtMs);
    }
    return;
  }

  // Детектор входа на сайт встречи (работает и при обычной загрузке, и при SPA-переходах без перезагрузки)
  if ((changeInfo.status === 'complete' || changeInfo.url) && settings.meetingWatchEnabled) {
    const matched = matchMeetingSite(tab.url, settings.meetingSites);
    if (matched) {
      await injectContentScript(tabId, settings, false, 0);
    }
  }
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await hydrateRecordingState();
  if (!recordingState.active || recordingState.sourceType !== 'tab' || recordingState.tabId !== tabId) return;
  const settings = await loadSettings();
  if (settings.autoStopOnTabClose) {
    await stopRecordingFlow('tab_closed');
  }
});

async function injectContentScript(tabId, settings, isRecording, recordingStartMs = 0) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content-meeting.js']
    });
    await chrome.tabs.sendMessage(tabId, {
      type: 'CONTENT_INIT',
      showMeetingBanner: settings.showMeetingBanner,
      remindAgainAfterSec: settings.remindAgainAfterSec,
      jitsiTrackerEnabled: settings.jitsiTrackerEnabled,
      highlightClicks: settings.highlightClicks,
      isRecording,
      recordingStartMs
    });
  } catch {
    // Системные страницы chrome:// или закрытая вкладка
  }
}

// --- Горячие клавиши (Alt+R, Alt+P, Alt+M) ---

chrome.commands.onCommand.addListener(async (command) => {
  try {
    if (command === 'toggle-recording') {
      if (recordingState.active) {
        await stopRecordingFlow('hotkey');
      } else {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tab?.id) {
          await startTabRecordingFlow(tab);
        }
      }
      return;
    }

    if (command === 'toggle-pause' && recordingState.active) {
      await togglePauseFlow(!recordingState.paused);
      return;
    }

    if (command === 'add-bookmark' && recordingState.active) {
      await addBookmarkFlow('Важный момент');
    }
  } catch (err) {
    notifyUser('Запись вкладок', err.message || 'Не удалось выполнить команду.');
  }
});

// --- Сообщения от Popup, Options, Content и Offscreen ---

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.target === 'offscreen') return false;

  handleRuntimeMessage(message, sender)
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((err) => sendResponse({ ok: false, error: err.message || String(err), code: err.code || '' }));
  return true;
});

async function handleRuntimeMessage(message, sender) {
  await hydrateRecordingState();
  switch (message.type) {
    case 'GET_STATE': {
      const settings = await loadSettings();
      // Тихо сверяем версию на диске и раз в 5 минут проверяем GitHub в фоне
      if (!recordingState.active && settings.autoUpdateEnabled) {
        checkDiskOrRemoteUpdate({ forceRemote: false }).catch(() => {});
      }
      const stored = await chrome.storage.local.get([
        STORAGE_KEY_UPDATE_STATE,
        STORAGE_KEY_LAST_DOWNLOAD,
        STORAGE_KEY_SEEN_VERSION
      ]);
      const updateState = stored[STORAGE_KEY_UPDATE_STATE] || {};
      const lastDownload = stored[STORAGE_KEY_LAST_DOWNLOAD] || null;
      const seenVersion = stored[STORAGE_KEY_SEEN_VERSION] || '';
      const justUpdated = Boolean(seenVersion && seenVersion !== EXTENSION_VERSION);
      if (seenVersion !== EXTENSION_VERSION) {
        chrome.storage.local.set({ [STORAGE_KEY_SEEN_VERSION]: EXTENSION_VERSION }).catch(() => {});
      }
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      let live = null;
      if (recordingState.active) {
        live = await sendToOffscreen({ type: 'OFFSCREEN_GET_LEVELS' }).catch(() => null);
      }
      const recovery = !recordingState.active ? await checkRecoveryOnIdle() : { hasRecovery: false };
      return {
        version: EXTENSION_VERSION,
        justUpdated,
        recording: recordingState,
        live,
        settings,
        updateState,
        recovery,
        lastDownload,
        activeTabTitle: activeTab?.title || '',
        activeTabUrl: activeTab?.url || ''
      };
    }

    case 'OPEN_LAST_FILE': {
      const stored = await chrome.storage.local.get(STORAGE_KEY_LAST_DOWNLOAD);
      const last = stored[STORAGE_KEY_LAST_DOWNLOAD];
      if (last?.id) {
        try {
          chrome.downloads.show(last.id);
          return { opened: true };
        } catch {}
      }
      chrome.downloads.showDefaultFolder();
      return { opened: true };
    }

    case 'START_TAB_RECORDING': {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) throw new Error('Не найдена активная вкладка.');
      return startTabRecordingFlow(tab);
    }

    case 'START_DESKTOP_RECORDING': {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) throw new Error('Не найдена активная вкладка.');
      return startDesktopRecordingFlow(tab);
    }

    case 'STOP_RECORDING':
      return stopRecordingFlow('manual');

    case 'TOGGLE_PAUSE':
      return togglePauseFlow(!recordingState.paused);

    case 'ADD_BOOKMARK':
      return addBookmarkFlow(message.label || 'Закладка');

    case 'UPDATE_LIVE_GAIN':
      if (recordingState.active) {
        await sendToOffscreen({
          type: 'OFFSCREEN_UPDATE_GAIN',
          tabVolume: message.tabVolume,
          micVolume: message.micVolume
        });
      }
      return {};

    case 'SETTINGS_UPDATED': {
      const settings = await loadSettings();
      await scheduleUpdateAlarm(settings);
      return {};
    }

    case 'MEETING_DETECTED': {
      if (!recordingState.active && sender.tab?.id) {
        chrome.action.setBadgeText({ tabId: sender.tab.id, text: '!' });
        chrome.action.setBadgeBackgroundColor({ tabId: sender.tab.id, color: '#ef4444' });
        checkDiskOrRemoteUpdate({ forceRemote: false }).catch(() => {});
      }
      return {};
    }

    case 'START_FROM_MEETING_BANNER': {
      if (recordingState.active) return { alreadyActive: true };
      const tab = sender.tab;
      if (!tab?.id) throw new Error('Не найдена вкладка встречи.');
      return startDesktopRecordingFlow(tab, ['tab', 'window', 'screen', 'audio']);
    }

    case 'OFFSCREEN_MIC_MUTED_WARNING': {
      notifyUser(
        'Проверьте микрофон',
        'Собеседников слышно, но с вашего микрофона за 45 секунд нет звука (возможно, выключен на гарнитуре).'
      );
      return {};
    }

    case 'MEETING_ENDED': {
      const settings = await loadSettings();
      if (
        recordingState.active &&
        settings.autoStopOnMeetingEnd &&
        sender.tab?.id === recordingState.tabId
      ) {
        await stopRecordingFlow('meeting_ended');
      }
      return {};
    }

    case 'MIC_PERMISSION_GRANTED': {
      const pending = pendingStartAfterMicPermission;
      pendingStartAfterMicPermission = null;
      if (pending?.tabId) {
        await chrome.tabs.update(pending.tabId, { active: true }).catch(() => {});
      }
      notifyUser('Микрофон разрешён', 'Теперь нажмите Alt+R или кнопку записи - микрофон будет писаться в фоне.');
      return {};
    }

    case 'OFFSCREEN_HEARTBEAT':
      return { alive: true };

    case 'OFFSCREEN_AUTO_SLIDE': {
      if (recordingState.active && message.slide?.dataUrl) {
        recordingState.autoSlidesCount++;
        const baseFolder = getAssetsSubfolder();
        const name = `${baseFolder}/slide_${String(message.slide.index).padStart(2, '0')}_${message.slide.timecode.replace(/:/g, '-')}.jpg`;
        chrome.downloads.download({ url: message.slide.dataUrl, filename: name, saveAs: false }).catch(() => {});
      }
      return {};
    }

    case 'OFFSCREEN_TRACK_ENDED': {
      if (recordingState.active) {
        await stopRecordingFlow('stream_ended');
      }
      return {};
    }

    case 'OFFSCREEN_SILENCE_TIMEOUT': {
      if (recordingState.active) {
        await stopRecordingFlow(`silence_${message.minutes || 5}m`);
      }
      return {};
    }

    case 'OFFSCREEN_ERROR': {
      notifyUser('Ошибка записи', message.error || 'Неизвестный сбой кодировщика.');
      if (recordingState.active) {
        await stopRecordingFlow('error');
      }
      return {};
    }

    case 'RECOVER_RECORDING':
      return recoverRecordingFlow();

    case 'DISCARD_RECOVERY':
      return discardRecoveryFlow();

    case 'CHECK_UPDATES_NOW':
      return runGitHubUpdate({ silent: false, repoUrl: message.repoUrl, branch: message.branch });

    case 'PING_UPDATER':
      return pingNativeUpdater();

    default:
      throw new Error(`Неизвестное сообщение: ${message.type}`);
  }
}

// --- Логика старта, паузы, закладок и остановки записи ---

async function startTabRecordingFlow(tab) {
  if (recordingState.active) throw new Error('Запись уже идёт.');
  if (!tab.url || /^(chrome|edge|about|chrome-extension):/i.test(tab.url)) {
    throw new Error('Системную страницу браузера записать нельзя. Откройте обычную вкладку или выберите «Окно или экран».');
  }

  const settings = await loadSettings();
  const streamId = await new Promise((resolve, reject) => {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id }, (id) => {
      if (chrome.runtime.lastError || !id) {
        reject(new Error(chrome.runtime.lastError?.message || 'Не удалось получить доступ к вкладке.'));
        return;
      }
      resolve(id);
    });
  });

  return launchOffscreenCapture({ tab, streamId, sourceType: 'tab', settings });
}

async function startDesktopRecordingFlow(tab, sources = ['window', 'screen', 'tab', 'audio']) {
  if (recordingState.active) throw new Error('Запись уже идёт.');
  const settings = await loadSettings();
  const streamId = await new Promise((resolve, reject) => {
    chrome.desktopCapture.chooseDesktopMedia(sources, tab, (id) => {
      if (!id) {
        reject(new Error('Выбор окна или экрана отменён.'));
        return;
      }
      resolve(id);
    });
  });

  return launchOffscreenCapture({ tab, streamId, sourceType: 'desktop', settings });
}

async function launchOffscreenCapture({ tab, streamId, sourceType, settings }) {
  await ensureOffscreenDocument();
  const response = await sendToOffscreen({
    type: 'OFFSCREEN_START',
    payload: {
      streamId,
      sourceType,
      tabTitle: sourceType === 'desktop' ? 'Экран' : tab.title || 'Вкладка',
      settings
    }
  });

  if (!response.ok) {
    if (response.code === 'MIC_PERMISSION_REQUIRED') {
      pendingStartAfterMicPermission = { tabId: tab.id, sourceType };
      await chrome.tabs.create({ url: chrome.runtime.getURL('permission.html?auto=1'), active: true });
      throw new Error('Откроется вкладка для одноразового разрешения микрофона.');
    }
    await closeOffscreenIfIdle();
    throw new Error(response.error || 'Не удалось начать запись.');
  }

  let origin = '';
  try { origin = new URL(tab.url).origin; } catch {}

  recordingState = {
    active: true,
    paused: false,
    sourceType,
    tabId: tab.id,
    tabUrl: tab.url || '',
    tabOrigin: origin,
    tabTitle: tab.title || 'Вкладка',
    startedAtMs: Date.now(),
    pausedAtMs: 0,
    totalPausedMs: 0,
    filename: response.filename,
    bookmarks: [],
    autoSlidesCount: 0,
    saveSubfolder: sanitizeFilePart(settings.saveSubfolder || 'TabRecorder', 40) || 'TabRecorder'
  };

  if (sourceType === 'tab') {
    await injectContentScript(tab.id, settings, true, recordingState.startedAtMs);
    chrome.tabs.sendMessage(tab.id, {
      type: 'CONTENT_RECORDING_STARTED',
      highlightClicks: settings.highlightClicks,
      jitsiTrackerEnabled: settings.jitsiTrackerEnabled
    }).catch(() => {});
  }

  await persistRecordingState();
  startBadgeTimer();
  if (response.micWarning) {
    notifyUser('Запись началась без микрофона', response.micWarning);
  }
  return { recording: recordingState, mime: response.mime, micWarning: response.micWarning || '' };
}

async function togglePauseFlow(pause) {
  if (!recordingState.active) return {};
  const res = await sendToOffscreen({ type: pause ? 'OFFSCREEN_PAUSE' : 'OFFSCREEN_RESUME' });
  if (!res.ok) throw new Error(res.error || 'Не удалось переключить паузу.');
  recordingState.paused = Boolean(res.paused);
  if (recordingState.paused) {
    recordingState.pausedAtMs = Date.now();
  } else if (recordingState.pausedAtMs) {
    recordingState.totalPausedMs += Date.now() - recordingState.pausedAtMs;
    recordingState.pausedAtMs = 0;
  }
  updateBadgeNow();
  return { paused: recordingState.paused };
}

async function addBookmarkFlow(label) {
  if (!recordingState.active) throw new Error('Запись не запущена.');
  const res = await sendToOffscreen({ type: 'OFFSCREEN_CAPTURE_FRAME', label });
  if (!res.ok) throw new Error(res.error || 'Не удалось сделать закладку.');
  const slide = res.slide;
  recordingState.bookmarks.push({
    index: slide.index,
    timecode: slide.timecode,
    label: slide.label
  });

  if (slide.dataUrl) {
    const folder = getAssetsSubfolder();
    const imgPath = `${folder}/mark_${String(slide.index).padStart(2, '0')}_${slide.timecode.replace(/:/g, '-')}.png`;
    chrome.downloads.download({ url: slide.dataUrl, filename: imgPath, saveAs: false }).catch(() => {});
  }

  if (recordingState.tabId) {
    chrome.tabs.sendMessage(recordingState.tabId, {
      type: 'CONTENT_SHOW_TOAST',
      text: `Закладка ${slide.timecode} сохранена со скриншотом`
    }).catch(() => {});
  }
  return { bookmark: slide };
}

async function stopRecordingFlow(reason) {
  if (!recordingState.active) return { alreadyStopped: true };
  const current = { ...recordingState };
  recordingState.active = false;
  recordingState.paused = false;
  await persistRecordingState();
  stopBadgeTimer();

  // Сначала забираем участников/говорящих/чат со страницы (если вкладка ещё жива)
  let jitsiSummary = null;
  if (current.sourceType === 'tab' && current.tabId) {
    const contentRes = await chrome.tabs
      .sendMessage(current.tabId, { type: 'CONTENT_RECORDING_STOPPED' })
      .catch(() => null);
    if (contentRes?.ok && contentRes.summary) {
      jitsiSummary = contentRes.summary;
    }
  }

  const res = await sendToOffscreen({ type: 'OFFSCREEN_STOP', reason }).catch((err) => ({
    ok: false,
    error: err.message
  }));

  if (!res.ok || res.alreadyStopped) {
    await closeOffscreenIfIdle();
    return { stopped: true, reason };
  }

  // Сохраняем основной файл видео/аудио в Загрузки/<saveSubfolder>/
  const downloadPath = `${current.saveSubfolder}/${res.filename}`;
  const downloadId = await chrome.downloads.download({
    url: res.blobUrl,
    filename: downloadPath,
    saveAs: false,
    conflictAction: 'uniquify'
  });
  pendingDownloads.set(downloadId, {
    blobUrl: res.blobUrl,
    opfsFile: res.opfsFile,
    isPrimaryVideo: true
  });
  await chrome.storage.local.set({
    [STORAGE_KEY_LAST_DOWNLOAD]: { id: downloadId, filename: res.filename, savedAt: Date.now() }
  });

  // Сохраняем заметки (закладки + участники/говорящие/чат Jitsi), если есть хоть какие-то данные
  const hasNotes =
    current.bookmarks.length > 0 ||
    (jitsiSummary &&
      (jitsiSummary.participants.length > 0 ||
        jitsiSummary.speakerLog.length > 0 ||
        jitsiSummary.chatMessages.length > 0));

  if (hasNotes) {
    const md = buildNotesMarkdown(current, res, jitsiSummary);
    const mdFilename = `${current.saveSubfolder}/${stripExt(res.filename)}_заметки.md`;
    const dataUrl = `data:text/markdown;charset=utf-8,${encodeURIComponent(md)}`;
    chrome.downloads.download({ url: dataUrl, filename: mdFilename, saveAs: false, conflictAction: 'uniquify' }).catch(() => {});
  }

  const sizeMb = (res.byteSize / (1024 * 1024)).toFixed(1);
  const reasonLabel = formatStopReason(reason);
  notifyUser(
    'Запись сохранена (кликните, чтобы открыть папку)',
    `${res.filename} (${formatDuration(res.durationSec)}, ${sizeMb} МБ). ${reasonLabel}`,
    downloadId
  );

  return {
    stopped: true,
    reason,
    filename: res.filename,
    byteSize: res.byteSize,
    durationSec: res.durationSec
  };
}

// Завершение скачивания: чистим OPFS и закрываем offscreen (0% RAM в простое)
chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta.state || !pendingDownloads.has(delta.id)) return;
  if (delta.state.current === 'complete' || delta.state.current === 'interrupted') {
    const item = pendingDownloads.get(delta.id);
    pendingDownloads.delete(delta.id);
    await sendToOffscreen({
      type: 'OFFSCREEN_CLEANUP_BLOB',
      blobUrl: item.blobUrl,
      opfsFile: delta.state.current === 'complete' ? item.opfsFile : null
    }).catch(() => {});
    await closeOffscreenIfIdle();

    if (pendingReloadAfterRecording && !recordingState.active && pendingDownloads.size === 0) {
      pendingReloadAfterRecording = false;
      chrome.runtime.reload();
    }
  }
});

// --- Восстановление после аварийного закрытия браузера ---

async function checkRecoveryOnIdle() {
  if (recordingState.active) return { hasRecovery: false };
  try {
    await ensureOffscreenDocument();
    const res = await sendToOffscreen({ type: 'OFFSCREEN_CHECK_RECOVERY' });
    await closeOffscreenIfIdle();
    return res.ok ? res : { hasRecovery: false };
  } catch {
    return { hasRecovery: false };
  }
}

async function recoverRecordingFlow() {
  await ensureOffscreenDocument();
  const res = await sendToOffscreen({ type: 'OFFSCREEN_RECOVER_FILE' });
  if (!res.ok) {
    await closeOffscreenIfIdle();
    throw new Error(res.error || 'Не удалось восстановить файл.');
  }
  const downloadPath = `${res.saveSubfolder || 'TabRecorder'}/восстановлено_${res.filename}`;
  const downloadId = await chrome.downloads.download({
    url: res.blobUrl,
    filename: downloadPath,
    saveAs: false,
    conflictAction: 'uniquify'
  });
  pendingDownloads.set(downloadId, { blobUrl: res.blobUrl, opfsFile: res.opfsFile, isPrimaryVideo: true });
  return { filename: downloadPath };
}

async function discardRecoveryFlow() {
  await ensureOffscreenDocument();
  await sendToOffscreen({ type: 'OFFSCREEN_DISCARD_RECOVERY' }).catch(() => {});
  await closeOffscreenIfIdle();
  return {};
}

// --- Автообновление через GitHub (Native Messaging Host) ---

async function pingNativeUpdater() {
  return sendNativeMessage({ action: 'ping' });
}

/**
 * Автоматическая двухуровневая проверка без кликов:
 * 1) Если файлы на диске уже обновились (через git/планировщик/батник) - сразу перезапускает расширение.
 * 2) Раз в 5+ минут проверяет manifest.json на GitHub (300 байт) и при появлении новой версии сам скачивает её.
 */
async function checkDiskOrRemoteUpdate({ forceRemote = false } = {}) {
  // Шаг 1: сверка локального manifest.json на диске с версией в памяти
  try {
    const res = await fetch(chrome.runtime.getURL(`manifest.json?t=${Date.now()}`), { cache: 'no-store' });
    if (res.ok) {
      const diskManifest = await res.json();
      if (diskManifest?.version && isNewerVersion(diskManifest.version, EXTENSION_VERSION)) {
        triggerSafeReload(diskManifest.version);
        return;
      }
    }
  } catch {}

  // Шаг 2: быстрая проверка последнего стабильного релиза на GitHub (или ветки main в режиме разработки)
  const now = Date.now();
  if (!forceRemote && now - lastLightUpdateCheckMs < 5 * 60_000) return;
  lastLightUpdateCheckMs = now;

  const settings = await loadSettings();
  if (!settings.autoUpdateEnabled) return;
  const repoUrl = (settings.githubRepoUrl || '').trim();
  const branch = (settings.githubBranch || 'main').trim();
  const m = repoUrl.match(/github\.com[:/]([^/]+)\/([^/.]+)/i);
  if (!m) return;

  try {
    let remoteVersion = '';
    if ((settings.updateChannel || 'release') === 'release') {
      const apiUrl = `https://api.github.com/repos/${m[1]}/${m[2]}/releases/latest`;
      const res = await fetch(apiUrl, { cache: 'no-store' });
      if (res.ok) {
        const rel = await res.json();
        remoteVersion = String(rel?.tag_name || '').replace(/^v/i, '');
      }
    }
    if (!remoteVersion) {
      const rawUrl = `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${branch}/extension/manifest.json?t=${now}`;
      const res = await fetch(rawUrl, { cache: 'no-store' });
      if (res.ok) {
        const remoteManifest = await res.json();
        remoteVersion = String(remoteManifest?.version || '');
      }
    }
    if (remoteVersion && isNewerVersion(remoteVersion, EXTENSION_VERSION)) {
      await runGitHubUpdate({ silent: true, repoUrl, branch });
    }
  } catch {}
}

function triggerSafeReload(newVersion) {
  if (recordingState.active || pendingDownloads.size > 0) {
    pendingReloadAfterRecording = true;
    return;
  }
  notifyUser('Запись вкладок обновлена', `Автоматически включена свежая версия ${newVersion}.`);
  setTimeout(() => chrome.runtime.reload(), 400);
}

async function runGitHubUpdate({ silent = true, repoUrl = '', branch = '' } = {}) {
  const settings = await loadSettings();
  const targetRepo = (repoUrl || settings.githubRepoUrl || '').trim();
  const targetBranch = (branch || settings.githubBranch || 'main').trim();

  let reply;
  try {
    reply = await sendNativeMessage({
      action: 'update',
      repoUrl: targetRepo,
      branch: targetBranch,
      currentVersion: EXTENSION_VERSION
    });
  } catch (err) {
    const state = {
      checkedAt: new Date().toISOString(),
      ok: false,
      hostInstalled: false,
      message: 'Обновлятор ещё не подключён на этом компьютере. Запустите один раз Установить.cmd.'
    };
    await chrome.storage.local.set({ [STORAGE_KEY_UPDATE_STATE]: state });
    return state;
  }

  const state = {
    checkedAt: new Date().toISOString(),
    ok: Boolean(reply.ok),
    hostInstalled: true,
    updated: Boolean(reply.updated),
    version: reply.newVersion || EXTENSION_VERSION,
    message: reply.message || (reply.updated ? 'Обновление загружено' : 'Установлена последняя версия')
  };
  await chrome.storage.local.set({ [STORAGE_KEY_UPDATE_STATE]: state });

  if (reply.ok && reply.updated) {
    if (recordingState.active || pendingDownloads.size > 0) {
      pendingReloadAfterRecording = true;
      notifyUser('Доступно обновление', `Версия ${reply.newVersion} применится сразу после сохранения записи.`);
    } else {
      notifyUser('Запись вкладок обновлена', `Новая версия ${reply.newVersion} установлена с GitHub.`);
      setTimeout(() => chrome.runtime.reload(), 600);
    }
  } else if (!silent && !reply.ok) {
    notifyUser('Проверка обновлений', reply.message || 'Не удалось обновить расширение.');
  }

  return state;
}

function sendNativeMessage(payload) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendNativeMessage(NATIVE_HOST_NAME, payload, (response) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(response || { ok: false, message: 'Пустой ответ обновлятора.' });
    });
  });
}

// --- Вспомогательные функции Offscreen, бейджа и заметок ---

async function ensureOffscreenDocument() {
  const existing = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)]
  });
  if (existing.length > 0) return;

  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    reasons: ['USER_MEDIA', 'DISPLAY_MEDIA', 'AUDIO_PLAYBACK'],
    justification: 'Запись вкладки или окна со звуком и потоковое сохранение на диск.'
  });
}

async function closeOffscreenIfIdle() {
  if (recordingState.active || pendingDownloads.size > 0) return;
  const existing = await chrome.runtime.getContexts({
    contextTypes: ['OFFSCREEN_DOCUMENT'],
    documentUrls: [chrome.runtime.getURL(OFFSCREEN_URL)]
  });
  if (existing.length > 0) {
    await chrome.offscreen.closeDocument().catch(() => {});
  }
}

async function sendToOffscreen(message) {
  return chrome.runtime.sendMessage({ ...message, target: 'offscreen' });
}

function startBadgeTimer() {
  stopBadgeTimer();
  updateBadgeNow();
  badgeTimer = setInterval(updateBadgeNow, 1000);
}

function stopBadgeTimer() {
  if (badgeTimer) clearInterval(badgeTimer);
  badgeTimer = null;
  chrome.action.setBadgeText({ text: '' }).catch(() => {});
}

function updateBadgeNow() {
  if (!recordingState.active) return;
  if (recordingState.paused) {
    chrome.action.setBadgeText({ text: 'PAU' }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ color: '#f59e0b' }).catch(() => {});
    return;
  }
  const now = recordingState.pausedAtMs || Date.now();
  const sec = Math.max(0, Math.floor((now - recordingState.startedAtMs - recordingState.totalPausedMs) / 1000));
  const mins = Math.floor(sec / 60);
  const label = mins < 100 ? `${mins}:${String(sec % 60).padStart(2, '0')}` : `${mins}m`;
  chrome.action.setBadgeText({ text: label }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: '#ef4444' }).catch(() => {});
}

function getAssetsSubfolder() {
  const base = stripExt(recordingState.filename || 'Запись');
  return `${recordingState.saveSubfolder}/${base}_кадры`;
}

function stripExt(name) {
  return String(name || '').replace(/\.[^.]+$/, '');
}

function buildNotesMarkdown(session, res, jitsiSummary) {
  const lines = [
    `# Заметки к записи: ${session.tabTitle}`,
    '',
    `- Дата: ${new Date(session.startedAtMs).toLocaleString('ru-RU')}`,
    `- Файл: \`${res.filename}\``,
    `- Длительность: ${formatDuration(res.durationSec)}`,
    session.tabUrl ? `- Адрес: ${session.tabUrl}` : '',
    ''
  ].filter((l) => l !== null);

  if (jitsiSummary?.participants?.length) {
    lines.push('## Участники', '');
    for (const p of jitsiSummary.participants) lines.push(`- ${p}`);
    lines.push('');
  }

  if (session.bookmarks.length) {
    lines.push('## Закладки и скриншоты', '');
    for (const b of session.bookmarks) {
      lines.push(`- **${b.timecode}** - ${b.label}`);
    }
    lines.push('');
  }

  if (jitsiSummary?.speakerLog?.length) {
    lines.push('## Кто когда говорил (подсказка для расшифровки)', '');
    for (const item of jitsiSummary.speakerLog) {
      lines.push(`- ${item.timecode} - ${item.speaker}`);
    }
    lines.push('');
  }

  if (jitsiSummary?.chatMessages?.length) {
    lines.push('## Чат встречи', '');
    for (const msg of jitsiSummary.chatMessages) {
      const prefix = msg.time ? `[${msg.time}] ` : '';
      lines.push(`- ${prefix}**${msg.author}:** ${msg.text}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

function formatStopReason(reason) {
  const map = {
    manual: 'Остановлено вручную.',
    hotkey: 'Остановлено горячей клавишей.',
    tab_closed: 'Остановлено автоматически при закрытии вкладки.',
    meeting_ended: 'Остановлено автоматически при завершении встречи.',
    domain_left: 'Остановлено автоматически при переходе на другой сайт.',
    stream_ended: 'Доступ к экрану закрыт.'
  };
  if (String(reason).startsWith('silence_')) {
    return 'Остановлено автоматически из-за долгой тишины.';
  }
  return map[reason] || '';
}

chrome.notifications.onClicked.addListener((notificationId) => {
  const downloadId = notificationDownloadMap.get(notificationId);
  if (downloadId) {
    notificationDownloadMap.delete(notificationId);
    try { chrome.downloads.show(downloadId); } catch {}
  }
});

function notifyUser(title, message, downloadId = null) {
  try {
    chrome.notifications.create(
      {
        type: 'basic',
        iconUrl: 'icons/icon-128.png',
        title,
        message
      },
      (id) => {
        void chrome.runtime.lastError;
        if (id && downloadId) {
          notificationDownloadMap.set(id, downloadId);
        }
      }
    );
  } catch {}
}
