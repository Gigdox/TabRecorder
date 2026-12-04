/**
 * Общие пресеты, настройки по умолчанию и утилиты расширения «Запись вкладок».
 */

export const EXTENSION_VERSION = '1.1.0';
export const NATIVE_HOST_NAME = 'org.tabrecorder.updater';
export const STORAGE_KEY_SETTINGS = 'tabRecorderSettings';
export const STORAGE_KEY_UPDATE_STATE = 'tabRecorderUpdateState';
export const STORAGE_KEY_SEEN_VERSION = 'tabRecorderSeenVersion';
const SETTINGS_SCHEMA_VERSION = 2;

/**
 * Пресеты качества записи: баланс чёткости текста, нагрузки на процессор и веса файла.
 */
export const QUALITY_PRESETS = {
  meeting_slides: {
    id: 'meeting_slides',
    name: 'Созвон и слайды',
    description: 'Резкий мелкий текст 1080p, минимум веса и нагрузки (в 7-12 раз легче Win+G)',
    mode: 'video',
    contentHint: 'detail',
    width: 1920,
    height: 1080,
    fps: 15,
    videoBitsPerSecond: 2_500_000,
    audioBitsPerSecond: 96_000,
    estMbPerHour: '90-180 МБ/ч'
  },
  smooth_video: {
    id: 'smooth_video',
    name: 'Плавное видео (как Win+G)',
    description: '1080p 30 к/с для динамики и видеороликов, но в 2-3 раза легче Win+G',
    mode: 'video',
    contentHint: 'motion',
    width: 1920,
    height: 1080,
    fps: 30,
    videoBitsPerSecond: 4_200_000,
    audioBitsPerSecond: 128_000,
    estMbPerHour: '350-550 МБ/ч'
  },
  economy: {
    id: 'economy',
    name: 'Эконом (длинные звонки)',
    description: '720p 10 к/с с приоритетом чёткости букв для многочасовых встреч',
    mode: 'video',
    contentHint: 'detail',
    width: 1280,
    height: 720,
    fps: 10,
    videoBitsPerSecond: 1_100_000,
    audioBitsPerSecond: 64_000,
    estMbPerHour: '60-110 МБ/ч'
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
  tabVolume: 0.9,
  micVolume: 1.4,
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

  // Автообновление через стабильные GitHub Releases
  githubRepoUrl: 'https://github.com/Gigdox/TabRecorder.git',
  githubBranch: 'main',
  updateChannel: 'release', // 'release' (стабильные релизы для всех) | 'main' (ветка разработки)
  autoUpdateEnabled: true,
  autoUpdateIntervalHours: 1,
  settingsSchemaVersion: SETTINGS_SCHEMA_VERSION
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
      contentHint: 'detail',
      width: clampInt(merged.customWidth, 640, 3840, 1920),
      height: clampInt(merged.customHeight, 360, 2160, 1080),
      fps: clampInt(merged.customFps, 1, 60, 15),
      videoBitsPerSecond: clampInt(merged.customVideoKbps, 150, 10000, 2500) * 1000,
      audioBitsPerSecond: clampInt(merged.customAudioKbps, 24, 256, 96) * 1000
    };
  }
  return {
    mode: preset.mode,
    contentHint: preset.contentHint || 'detail',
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
  // На статичных слайдах с переменным FPS реальный расход составляет ~25-40% от потолка битрейта
  const ratio = profile.contentHint === 'motion' ? 0.55 : 0.32;
  const totalBps = profile.videoBitsPerSecond * ratio + profile.audioBitsPerSecond;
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
  const merged = {
    ...DEFAULT_SETTINGS,
    ...raw,
    meetingSites: Array.isArray(raw.meetingSites) ? raw.meetingSites : DEFAULT_MEETING_SITES
  };

  // Одноразовая миграция старых дефолтов громкости и интервала автообновления
  if (!raw.settingsSchemaVersion || raw.settingsSchemaVersion < SETTINGS_SCHEMA_VERSION) {
    if (raw.tabVolume === 1) merged.tabVolume = DEFAULT_SETTINGS.tabVolume;
    if (raw.micVolume === 1.15) merged.micVolume = DEFAULT_SETTINGS.micVolume;
    if (raw.autoUpdateIntervalHours === 6) merged.autoUpdateIntervalHours = 1;
    merged.settingsSchemaVersion = SETTINGS_SCHEMA_VERSION;
    await chrome.storage.local.set({ [STORAGE_KEY_SETTINGS]: merged }).catch(() => {});
  }

  return merged;
}

/**
 * Сравнивает две semver-версии: возвращает true, если candidate строго новее current.
 */
export function isNewerVersion(candidate, current) {
  const parse = (v) => String(v || '').trim().replace(/^v/i, '').split('.').map((n) => Number.parseInt(n, 10) || 0);
  const a = parse(candidate);
  const b = parse(current);
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a[i] || 0;
    const y = b[i] || 0;
    if (x > y) return true;
    if (x < y) return false;
  }
  return false;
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
