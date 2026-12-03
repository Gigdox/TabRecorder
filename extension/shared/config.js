/**
 * Общие пресеты, настройки по умолчанию и утилиты расширения «Запись вкладок».
 */

export const EXTENSION_VERSION = '1.0.0';
export const NATIVE_HOST_NAME = 'ru.aleksey.tabrecorder';
export const STORAGE_KEY_SETTINGS = 'tabRecorderSettings';
export const STORAGE_KEY_UPDATE_STATE = 'tabRecorderUpdateState';

/**
 * Пресеты качества записи: баланс чёткости текста, нагрузки на процессор и веса файла.
 */
export const QUALITY_PRESETS = {
  meeting_slides: {
    id: 'meeting_slides',
    name: 'Созвон и слайды',
    description: 'Чёткий текст 1080p, минимум веса и нагрузки (в 4-5 раз легче Win+G)',
    mode: 'video',
    width: 1920,
    height: 1080,
    fps: 12,
    videoBitsPerSecond: 850_000,
    audioBitsPerSecond: 64_000,
    estMbPerHour: '180-280 МБ/ч'
  },
  smooth_video: {
    id: 'smooth_video',
    name: 'Плавное видео (как Win+G)',
    description: '1080p 25 к/с для динамики и демонстраций, но в 2 раза легче Win+G',
    mode: 'video',
    width: 1920,
    height: 1080,
    fps: 25,
    videoBitsPerSecond: 1_800_000,
    audioBitsPerSecond: 96_000,
    estMbPerHour: '450-650 МБ/ч'
  },
  economy: {
    id: 'economy',
    name: 'Эконом (длинные звонки)',
    description: '720p 8 к/с для многочасовых встреч и экономии батареи',
    mode: 'video',
    width: 1280,
    height: 720,
    fps: 8,
    videoBitsPerSecond: 420_000,
    audioBitsPerSecond: 48_000,
    estMbPerHour: '90-140 МБ/ч'
  },
  audio_slides: {
    id: 'audio_slides',
    name: 'Только звук + слайды',
    description: 'Чистая речь и автоскриншоты при смене экрана (1-2% CPU)',
    mode: 'audio_slides',
    width: 1920,
    height: 1080,
    fps: 1,
    videoBitsPerSecond: 0,
    audioBitsPerSecond: 64_000,
    estMbPerHour: '25-35 МБ/ч'
  },
  custom: {
    id: 'custom',
    name: 'Свои настройки',
    description: 'Ручной выбор разрешения, кадров в секунду и битрейта',
    mode: 'video',
    width: 1920,
    height: 1080,
    fps: 15,
    videoBitsPerSecond: 1_000_000,
    audioBitsPerSecond: 64_000,
    estMbPerHour: 'по настройкам'
  }
};

/**
 * Шаблоны сайтов встреч по умолчанию для быстрого обнаружения начала и конца звонка.
 */
export const DEFAULT_MEETING_SITES = [
  { id: 'jitsi-global', label: 'Jitsi Meet (любой сервер с jitsi/meet)', pattern: 'jitsi', enabled: true },
  { id: 'jitsi-jit-si', label: 'meet.jit.si', pattern: 'meet.jit.si', enabled: true },
  { id: 'zoom', label: 'Zoom Web', pattern: 'zoom.us', enabled: true },
  { id: 'telemost', label: 'Яндекс Телемост', pattern: 'telemost.yandex.ru', enabled: true },
  { id: 'dion', label: 'DION', pattern: 'dion.vc', enabled: true },
  { id: 'kontur-talk', label: 'Контур.Толк', pattern: 'ktalk.ru', enabled: true }
];

/**
 * Настройки расширения по умолчанию.
 */
export const DEFAULT_SETTINGS = {
  preset: 'meeting_slides',
  containerFormat: 'mp4', // 'mp4' | 'webm'
  customWidth: 1920,
  customHeight: 1080,
  customFps: 12,
  customVideoKbps: 900,
  customAudioKbps: 64,

  recordTabAudio: true,
  recordMic: true,
  micDeviceId: 'default',
  tabVolume: 1.0,
  micVolume: 1.15,
  splitStereoChannels: false, // Левый = микрофон, правый = собеседники (для WhisperX)
  echoCancellation: true,
  noiseSuppression: true,

  saveSubfolder: 'TabRecorder',
  filenameTemplate: '{date}_{time}_{title}',
  autoSlidesDiffThreshold: 0.045, // Порог изменения экрана (4.5%) для режима «Только звук + слайды»
  autoSlidesIntervalSec: 3,

  // Автообнаружение встреч и авто-стоп
  meetingWatchEnabled: true,
  meetingSites: DEFAULT_MEETING_SITES,
  showMeetingBanner: true,
  remindAgainAfterSec: 60,
  autoStopOnTabClose: true,
  autoStopOnMeetingEnd: true,
  autoStopOnDomainLeave: true,
  autoStopSilenceMin: 5, // 0 = выкл, иначе 3 / 5 / 10 минут полной тишины

  // Плюшки
  jitsiTrackerEnabled: true, // Сбор участников, лога говорящих и чата в Jitsi
  highlightClicks: false, // Подсветка кликов мыши при записи
  showRecordingPill: true, // Компактный индикатор записи (необязательный)

  // Автообновление с GitHub
  githubRepoUrl: 'https://github.com/Gigdox/TabRecorder.git',
  githubBranch: 'main',
  autoUpdateEnabled: true,
  autoUpdateIntervalHours: 6
};

/**
 * Возвращает эффективные параметры видео/аудио для выбранного пресета.
 * @param {object} settings
 */
export function resolveCaptureProfile(settings) {
  const merged = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  const preset = QUALITY_PRESETS[merged.preset] || QUALITY_PRESETS.meeting_slides;
  if (merged.preset === 'custom') {
    return {
      mode: 'video',
      width: clampInt(merged.customWidth, 640, 3840, 1920),
      height: clampInt(merged.customHeight, 360, 2160, 1080),
      fps: clampInt(merged.customFps, 1, 60, 12),
      videoBitsPerSecond: clampInt(merged.customVideoKbps, 150, 8000, 900) * 1000,
      audioBitsPerSecond: clampInt(merged.customAudioKbps, 24, 256, 64) * 1000
    };
  }
  return {
    mode: preset.mode,
    width: preset.width,
    height: preset.height,
    fps: preset.fps,
    videoBitsPerSecond: preset.videoBitsPerSecond,
    audioBitsPerSecond: preset.audioBitsPerSecond
  };
}

/**
 * Оценивает примерный размер часовой записи в МБ по текущим настройкам.
 * @param {object} settings
 * @returns {string}
 */
export function estimateHourlySize(settings) {
  const profile = resolveCaptureProfile(settings);
  if (profile.mode === 'audio_slides') {
    const mb = Math.round(((profile.audioBitsPerSecond / 8) * 3600) / (1024 * 1024)) + 8;
    return `около ${mb} МБ/ч`;
  }
  // На созвонах переменный битрейт в среднем использует ~55-75% от пикового лимита
  const totalBps = profile.videoBitsPerSecond * 0.65 + profile.audioBitsPerSecond;
  const mb = Math.round(((totalBps / 8) * 3600) / (1024 * 1024));
  return `около ${mb} МБ/ч`;
}

/**
 * Проверяет, подходит ли URL вкладки под включённые правила сайтов встреч.
 * @param {string} url
 * @param {Array<{pattern:string, enabled:boolean}>} sites
 * @returns {object|null}
 */
export function matchMeetingSite(url, sites) {
  if (!url || !/^https?:\/\//i.test(url)) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const haystack = `${parsed.hostname}${parsed.pathname}`.toLowerCase();
  for (const site of sites || []) {
    if (!site || !site.enabled || !site.pattern) continue;
    const pat = String(site.pattern).trim().toLowerCase();
    if (!pat) continue;
    if (haystack.includes(pat)) return site;
  }
  return null;
}

/**
 * Формирует безопасное имя файла для Windows из шаблона, даты и заголовка вкладки.
 * @param {object} opts
 * @returns {string}
 */
export function buildSafeFilename({ template, title, date = new Date(), extension = 'mp4' }) {
  const pad = (n) => String(n).padStart(2, '0');
  const d = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const t = `${pad(date.getHours())}-${pad(date.getMinutes())}`;
  const cleanTitle = sanitizeFilePart(title || 'Запись', 48);
  const raw = (template || '{date}_{time}_{title}')
    .replace(/\{date\}/g, d)
    .replace(/\{time\}/g, t)
    .replace(/\{title\}/g, cleanTitle);
  const safeBase = sanitizeFilePart(raw, 90) || `${d}_${t}_Запись`;
  return `${safeBase}.${extension.replace(/^\./, '')}`;
}

/**
 * Очищает сегмент пути от запрещённых в Windows символов.
 * @param {string} value
 * @param {number} maxLen
 * @returns {string}
 */
export function sanitizeFilePart(value, maxLen = 64) {
  return String(value || '')
    .replace(/[<>:"/\\|?*\x00-\x1F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
    .slice(0, maxLen)
    .trim();
}

/**
 * Форматирует секунды в MM:SS или HH:MM:SS.
 * @param {number} totalSeconds
 * @returns {string}
 */
export function formatDuration(totalSeconds) {
  const sec = Math.max(0, Math.floor(totalSeconds || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (n) => String(n).padStart(2, '0');
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/**
 * Загружает настройки из chrome.storage.local с подстановкой значений по умолчанию.
 * @returns {Promise<object>}
 */
export async function loadSettings() {
  const stored = await chrome.storage.local.get(STORAGE_KEY_SETTINGS);
  const raw = stored[STORAGE_KEY_SETTINGS] || {};
  return {
    ...DEFAULT_SETTINGS,
    ...raw,
    meetingSites: Array.isArray(raw.meetingSites) ? raw.meetingSites : DEFAULT_MEETING_SITES
  };
}

/**
 * Сохраняет частичное обновление настроек в chrome.storage.local.
 * @param {object} patch
 * @returns {Promise<object>}
 */
export async function saveSettings(patch) {
  const current = await loadSettings();
  const next = { ...current, ...patch };
  await chrome.storage.local.set({ [STORAGE_KEY_SETTINGS]: next });
  return next;
}

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}
