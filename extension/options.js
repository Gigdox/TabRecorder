/**
 * Логика страницы настроек расширения «Запись вкладок».
 */
import {
  EXTENSION_VERSION,
  QUALITY_PRESETS,
  STORAGE_KEY_UPDATE_STATE,
  buildSafeFilename,
  estimateHourlySize,
  loadSettings,
  resolveCaptureProfile,
  saveSettings
} from './shared/config.js';

let settings = null;
let saveBadgeTimer = null;

const el = (id) => document.getElementById(id);

function showSaved() {
  const badge = el('saveBadge');
  badge.classList.add('visible');
  clearTimeout(saveBadgeTimer);
  saveBadgeTimer = setTimeout(() => badge.classList.remove('visible'), 1600);
}

async function patchSettings(patch) {
  settings = await saveSettings(patch);
  updateDerivedUI();
  chrome.runtime.sendMessage({ type: 'SETTINGS_UPDATED' }).catch(() => {});
  showSaved();
}

function updateDerivedUI() {
  el('sizeEstimatePill').textContent = estimateHourlySize(settings);
  const isCustom = settings.preset === 'custom';
  el('customQualityBox').classList.toggle('disabled', !isCustom);

  const profile = resolveCaptureProfile(settings);
  if (!isCustom) {
    el('customResolution').value = `${profile.width}x${profile.height}`;
    el('customFps').value = String(profile.fps);
    el('customVideoKbps').value = String(Math.round(profile.videoBitsPerSecond / 1000));
    el('customAudioKbps').value = String(Math.round(profile.audioBitsPerSecond / 1000));
  }

  el('tabVolLabel').textContent = `${Math.round((settings.tabVolume ?? 1) * 100)}%`;
  el('micVolLabel').textContent = `${Math.round((settings.micVolume ?? 1.15) * 100)}%`;

  const ext = profile.mode === 'audio_slides' ? 'webm' : settings.containerFormat || 'mp4';
  const sample = buildSafeFilename({
    template: settings.filenameTemplate,
    title: 'Командный созвон Jitsi Meet',
    extension: ext
  });
  el('filenamePreview').textContent = `Пример пути: Загрузки\\${settings.saveSubfolder || 'TabRecorder'}\\${sample}`;
}

function renderSites() {
  const container = el('sitesList');
  container.innerHTML = '';
  const sites = settings.meetingSites || [];
  if (!sites.length) {
    container.innerHTML = '<div class="preview-line">Список пуст - добавьте домен Jitsi, Zoom или другого сервиса ниже.</div>';
    return;
  }

  for (const site of sites) {
    const row = document.createElement('div');
    row.className = 'site-item';

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = Boolean(site.enabled);
    cb.addEventListener('change', () => {
      const next = settings.meetingSites.map((s) => (s.id === site.id ? { ...s, enabled: cb.checked } : s));
      patchSettings({ meetingSites: next });
    });

    const info = document.createElement('div');
    info.className = 'site-info';
    info.innerHTML = `<div class="site-pattern">${escapeHtml(site.pattern)}</div><div class="site-label">${escapeHtml(site.label || site.pattern)}</div>`;

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'site-del';
    del.textContent = 'Удалить';
    del.addEventListener('click', async () => {
      const next = settings.meetingSites.filter((s) => s.id !== site.id);
      await patchSettings({ meetingSites: next });
      renderSites();
    });

    row.append(cb, info, del);
    container.appendChild(row);
  }
}

async function refreshMicrophones(requestPermission = false) {
  const select = el('micDeviceId');
  try {
    if (requestPermission) {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      for (const t of stream.getTracks()) t.stop();
    }
    const devices = await navigator.mediaDevices.enumerateDevices();
    const mics = devices.filter((d) => d.kind === 'audioinput');
    select.innerHTML = '<option value="default">По умолчанию в системе</option>';
    for (const m of mics) {
      if (!m.deviceId || m.deviceId === 'default') continue;
      const opt = document.createElement('option');
      opt.value = m.deviceId;
      opt.textContent = m.label || `Микрофон (${m.deviceId.slice(0, 8)})`;
      select.appendChild(opt);
    }
    select.value = settings.micDeviceId || 'default';
    if (select.selectedIndex < 0) select.value = 'default';
  } catch (err) {
    if (requestPermission) {
      el('updateLog').textContent = `Не удалось открыть микрофон: ${err.message}`;
    }
  }
}

async function checkUpdaterStatus() {
  const pill = el('updaterStatusPill');
  const res = await chrome.runtime.sendMessage({ type: 'PING_UPDATER' }).catch(() => null);
  if (res?.ok && res.alive) {
    pill.className = 'pill pill-ok';
    pill.textContent = 'Обновлятор подключён';
  } else {
    pill.className = 'pill pill-warn';
    pill.textContent = 'Запустите Установить.cmd';
  }

  const stored = await chrome.storage.local.get(STORAGE_KEY_UPDATE_STATE);
  const st = stored[STORAGE_KEY_UPDATE_STATE];
  if (st?.checkedAt) {
    const dt = new Date(st.checkedAt).toLocaleString('ru-RU');
    el('updateLog').textContent = `Последняя проверка (${dt}): ${st.message || ''}`;
  }
}

async function init() {
  el('versionLabel').textContent = EXTENSION_VERSION;
  settings = await loadSettings();

  // Заполняем список пресетов
  const presetSelect = el('preset');
  presetSelect.innerHTML = '';
  for (const p of Object.values(QUALITY_PRESETS)) {
    const opt = document.createElement('option');
    opt.value = p.id;
    opt.textContent = `${p.name} - ${p.estMbPerHour}`;
    presetSelect.appendChild(opt);
  }

  // Проставляем значения в форму
  el('preset').value = settings.preset;
  el('containerFormat').value = settings.containerFormat;
  el('customResolution').value = `${settings.customWidth}x${settings.customHeight}`;
  el('customFps').value = String(settings.customFps);
  el('customVideoKbps').value = String(settings.customVideoKbps);
  el('customAudioKbps').value = String(settings.customAudioKbps);

  el('tabVolume').value = String(settings.tabVolume);
  el('micVolume').value = String(settings.micVolume);
  el('splitStereoChannels').checked = Boolean(settings.splitStereoChannels);
  el('noiseSuppression').checked = Boolean(settings.noiseSuppression);
  el('echoCancellation').checked = Boolean(settings.echoCancellation);

  el('meetingWatchEnabled').checked = Boolean(settings.meetingWatchEnabled);
  el('autoStopOnMeetingEnd').checked = Boolean(settings.autoStopOnMeetingEnd);
  el('autoStopOnTabClose').checked = Boolean(settings.autoStopOnTabClose);
  el('autoStopOnDomainLeave').checked = Boolean(settings.autoStopOnDomainLeave);
  el('autoStopSilenceMin').value = String(settings.autoStopSilenceMin);
  el('remindAgainAfterSec').value = String(settings.remindAgainAfterSec);

  el('saveSubfolder').value = settings.saveSubfolder;
  el('filenameTemplate').value = settings.filenameTemplate;
  el('jitsiTrackerEnabled').checked = Boolean(settings.jitsiTrackerEnabled);
  el('highlightClicks').checked = Boolean(settings.highlightClicks);

  el('githubRepoUrl').value = settings.githubRepoUrl || '';
  el('githubBranch').value = settings.githubBranch || 'main';
  el('autoUpdateEnabled').checked = Boolean(settings.autoUpdateEnabled);
  el('autoUpdateIntervalHours').value = String(settings.autoUpdateIntervalHours || 6);

  renderSites();
  updateDerivedUI();
  refreshMicrophones(false);
  checkUpdaterStatus();
  bindEvents();
}

function bindEvents() {
  el('preset').addEventListener('change', () => patchSettings({ preset: el('preset').value }));
  el('containerFormat').addEventListener('change', () => patchSettings({ containerFormat: el('containerFormat').value }));

  el('customResolution').addEventListener('change', () => {
    const [w, h] = el('customResolution').value.split('x').map(Number);
    patchSettings({ customWidth: w, customHeight: h });
  });
  el('customFps').addEventListener('change', () => patchSettings({ customFps: Number(el('customFps').value) }));
  el('customVideoKbps').addEventListener('change', () => patchSettings({ customVideoKbps: Number(el('customVideoKbps').value) }));
  el('customAudioKbps').addEventListener('change', () => patchSettings({ customAudioKbps: Number(el('customAudioKbps').value) }));

  el('micDeviceId').addEventListener('change', () => patchSettings({ micDeviceId: el('micDeviceId').value }));
  el('refreshMicsBtn').addEventListener('click', () => refreshMicrophones(true));
  el('tabVolume').addEventListener('input', () => patchSettings({ tabVolume: Number(el('tabVolume').value) }));
  el('micVolume').addEventListener('input', () => patchSettings({ micVolume: Number(el('micVolume').value) }));

  for (const id of [
    'splitStereoChannels',
    'noiseSuppression',
    'echoCancellation',
    'meetingWatchEnabled',
    'autoStopOnMeetingEnd',
    'autoStopOnTabClose',
    'autoStopOnDomainLeave',
    'jitsiTrackerEnabled',
    'highlightClicks',
    'autoUpdateEnabled'
  ]) {
    el(id).addEventListener('change', () => patchSettings({ [id]: el(id).checked }));
  }

  el('autoStopSilenceMin').addEventListener('change', () => patchSettings({ autoStopSilenceMin: Number(el('autoStopSilenceMin').value) }));
  el('remindAgainAfterSec').addEventListener('change', () => patchSettings({ remindAgainAfterSec: Number(el('remindAgainAfterSec').value) }));
  el('saveSubfolder').addEventListener('input', () => patchSettings({ saveSubfolder: el('saveSubfolder').value.trim() || 'TabRecorder' }));
  el('filenameTemplate').addEventListener('input', () => patchSettings({ filenameTemplate: el('filenameTemplate').value.trim() || '{date}_{time}_{title}' }));
  el('githubRepoUrl').addEventListener('change', () => patchSettings({ githubRepoUrl: el('githubRepoUrl').value.trim() }));
  el('githubBranch').addEventListener('change', () => patchSettings({ githubBranch: el('githubBranch').value.trim() || 'main' }));
  el('autoUpdateIntervalHours').addEventListener('change', () => patchSettings({ autoUpdateIntervalHours: Number(el('autoUpdateIntervalHours').value) || 6 }));

  el('addSiteBtn').addEventListener('click', async () => {
    const rawPattern = el('newSitePattern').value.trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    if (!rawPattern) return;
    const label = el('newSiteLabel').value.trim() || rawPattern;
    const next = [
      ...(settings.meetingSites || []),
      { id: `site-${Date.now()}`, label, pattern: rawPattern, enabled: true }
    ];
    el('newSitePattern').value = '';
    el('newSiteLabel').value = '';
    await patchSettings({ meetingSites: next });
    renderSites();
  });

  el('shortcutsBtn').addEventListener('click', () => {
    chrome.tabs.create({ url: 'chrome://extensions/shortcuts' });
  });

  el('checkUpdateBtn').addEventListener('click', async () => {
    const btn = el('checkUpdateBtn');
    btn.disabled = true;
    el('updateLog').textContent = 'Проверяем обновления на GitHub...';
    const res = await chrome.runtime.sendMessage({
      type: 'CHECK_UPDATES_NOW',
      repoUrl: el('githubRepoUrl').value.trim(),
      branch: el('githubBranch').value.trim() || 'main'
    }).catch((err) => ({ ok: false, message: err.message }));
    btn.disabled = false;
    el('updateLog').textContent = res?.message || res?.error || 'Проверка завершена.';
    checkUpdaterStatus();
  });
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

init();
