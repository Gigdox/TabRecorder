/**
 * Логика всплывающего окна управления записью.
 */
import {
  QUALITY_PRESETS,
  estimateHourlySize,
  formatDuration,
  resolveCaptureProfile,
  saveSettings
} from './shared/config.js';

const els = {
  versionBadge: document.getElementById('versionBadge'),
  openOptionsBtn: document.getElementById('openOptionsBtn'),
  openFolderBtn: document.getElementById('openFolderBtn'),
  footerOptionsLink: document.getElementById('footerOptionsLink'),
  footerWatchStatus: document.getElementById('footerWatchStatus'),
  activeTabPreview: document.getElementById('activeTabPreview'),
  errorBanner: document.getElementById('errorBanner'),
  recoveryBox: document.getElementById('recoveryBox'),
  recoveryMeta: document.getElementById('recoveryMeta'),
  recoverBtn: document.getElementById('recoverBtn'),
  discardRecoveryBtn: document.getElementById('discardRecoveryBtn'),

  idleView: document.getElementById('idleView'),
  recordingView: document.getElementById('recordingView'),

  srcTabBtn: document.getElementById('srcTabBtn'),
  srcDesktopBtn: document.getElementById('srcDesktopBtn'),
  presetSelect: document.getElementById('presetSelect'),
  formatPill: document.getElementById('formatPill'),
  presetHint: document.getElementById('presetHint'),
  tabAudioCheck: document.getElementById('tabAudioCheck'),
  micCheck: document.getElementById('micCheck'),
  startBtn: document.getElementById('startBtn'),
  startBtnText: document.getElementById('startBtnText'),

  liveDot: document.getElementById('liveDot'),
  liveStateLabel: document.getElementById('liveStateLabel'),
  liveSize: document.getElementById('liveSize'),
  liveTimer: document.getElementById('liveTimer'),
  liveTitle: document.getElementById('liveTitle'),
  tabMeterBar: document.getElementById('tabMeterBar'),
  micMeterBar: document.getElementById('micMeterBar'),
  liveTabVol: document.getElementById('liveTabVol'),
  liveMicVol: document.getElementById('liveMicVol'),
  pauseBtn: document.getElementById('pauseBtn'),
  bookmarkBtn: document.getElementById('bookmarkBtn'),
  bookmarkCount: document.getElementById('bookmarkCount'),
  stopBtn: document.getElementById('stopBtn')
};

let selectedSource = 'tab';
let currentSettings = null;
let pollTimer = null;

function initPresetSelect() {
  els.presetSelect.innerHTML = '';
  for (const preset of Object.values(QUALITY_PRESETS)) {
    const opt = document.createElement('option');
    opt.value = preset.id;
    opt.textContent = preset.name;
    els.presetSelect.appendChild(opt);
  }
}

function showError(msg) {
  if (!msg) {
    els.errorBanner.classList.add('hidden');
    els.errorBanner.textContent = '';
    return;
  }
  els.errorBanner.textContent = msg;
  els.errorBanner.classList.remove('hidden');
}

function updatePresetSummary(settings) {
  const profile = resolveCaptureProfile(settings);
  const est = estimateHourlySize(settings);
  const fmt = profile.mode === 'audio_slides' ? 'OPUS + JPG' : (settings.containerFormat || 'mp4').toUpperCase();
  els.formatPill.textContent = fmt;
  if (profile.mode === 'audio_slides') {
    els.presetHint.textContent = `Чистый звук + автоскриншоты слайдов · ${est}`;
  } else {
    els.presetHint.textContent = `${profile.height}p · ${profile.fps} к/с · ${est}`;
  }
}

function renderState(state) {
  currentSettings = state.settings;
  els.versionBadge.textContent = state.justUpdated
    ? `v${state.version} · обновлено`
    : `v${state.version}`;
  els.presetSelect.value = currentSettings.preset;
  els.tabAudioCheck.checked = Boolean(currentSettings.recordTabAudio);
  els.micCheck.checked = Boolean(currentSettings.recordMic);
  els.liveTabVol.value = String(currentSettings.tabVolume ?? 1.0);
  els.liveMicVol.value = String(currentSettings.micVolume ?? 1.15);
  updatePresetSummary(currentSettings);

  const enabledSites = (currentSettings.meetingSites || []).filter((s) => s.enabled).length;
  els.footerWatchStatus.textContent = currentSettings.meetingWatchEnabled
    ? `Автоконтроль встреч: ${enabledSites} сайтов`
    : 'Автоконтроль встреч: выкл';

  if (els.activeTabPreview) {
    els.activeTabPreview.textContent = state.activeTabTitle
      ? `Вкладка: ${state.activeTabTitle}`
      : '';
    els.activeTabPreview.classList.toggle('hidden', selectedSource !== 'tab' || !state.activeTabTitle);
  }
  if (els.openFolderBtn) {
    els.openFolderBtn.textContent = state.lastDownload ? 'Последний файл' : 'Папка';
  }

  if (state.recovery?.hasRecovery && !state.recording?.active) {
    const mb = (state.recovery.byteSize / (1024 * 1024)).toFixed(1);
    els.recoveryMeta.textContent = `${state.recovery.filename} (${mb} МБ)`;
    els.recoveryBox.classList.remove('hidden');
  } else {
    els.recoveryBox.classList.add('hidden');
  }

  if (state.recording?.active) {
    els.idleView.classList.add('hidden');
    els.recordingView.classList.remove('hidden');
    renderLive(state.recording, state.live);
    startLivePolling();
  } else {
    els.recordingView.classList.add('hidden');
    els.idleView.classList.remove('hidden');
    stopLivePolling();
  }
}

function renderLive(rec, live) {
  const paused = Boolean(live ? live.paused : rec.paused);
  els.liveDot.classList.toggle('paused', paused);
  els.liveStateLabel.classList.toggle('paused', paused);
  els.liveStateLabel.textContent = paused ? 'На паузе' : 'Идёт запись';
  els.pauseBtn.textContent = paused ? 'Продолжить' : 'Пауза';
  els.liveTitle.textContent = rec.tabTitle || rec.filename;
  els.bookmarkCount.textContent = String((rec.bookmarks || []).length);

  if (live && live.active) {
    els.liveTimer.textContent = formatDuration(live.durationSec);
    els.liveSize.textContent = `${(live.bytesWritten / (1024 * 1024)).toFixed(1)} МБ`;
    els.tabMeterBar.style.width = `${Math.round(Math.min(1, live.tabLevel || 0) * 100)}%`;
    els.micMeterBar.style.width = `${Math.round(Math.min(1, live.micLevel || 0) * 100)}%`;
  }
}

async function refreshState() {
  const res = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
  if (res?.ok) renderState(res);
}

function startLivePolling() {
  if (pollTimer) return;
  pollTimer = setInterval(async () => {
    const res = await chrome.runtime.sendMessage({ type: 'GET_STATE' }).catch(() => null);
    if (!res?.ok) return;
    if (!res.recording?.active) {
      renderState(res);
      return;
    }
    renderLive(res.recording, res.live);
  }, 350);
}

function stopLivePolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = null;
}

// --- Обработчики событий ---

els.srcTabBtn.addEventListener('click', () => {
  selectedSource = 'tab';
  els.srcTabBtn.classList.add('active');
  els.srcDesktopBtn.classList.remove('active');
  els.startBtnText.textContent = 'Начать запись вкладки';
  els.activeTabPreview?.classList.toggle('hidden', !els.activeTabPreview.textContent);
});

els.srcDesktopBtn.addEventListener('click', () => {
  selectedSource = 'desktop';
  els.srcDesktopBtn.classList.add('active');
  els.srcTabBtn.classList.remove('active');
  els.startBtnText.textContent = 'Выбрать окно или экран';
  els.activeTabPreview?.classList.add('hidden');
});

els.presetSelect.addEventListener('change', async () => {
  currentSettings = await saveSettings({ preset: els.presetSelect.value });
  updatePresetSummary(currentSettings);
});

els.tabAudioCheck.addEventListener('change', async () => {
  currentSettings = await saveSettings({ recordTabAudio: els.tabAudioCheck.checked });
});

els.micCheck.addEventListener('change', async () => {
  currentSettings = await saveSettings({ recordMic: els.micCheck.checked });
});

els.startBtn.addEventListener('click', async () => {
  showError('');
  els.startBtn.disabled = true;
  try {
    if (currentSettings?.recordMic && navigator.permissions?.query) {
      const perm = await navigator.permissions.query({ name: 'microphone' }).catch(() => null);
      if (perm && perm.state === 'prompt') {
        await chrome.tabs.create({ url: chrome.runtime.getURL('permission.html?auto=1'), active: true });
        return;
      }
    }
    const type = selectedSource === 'desktop' ? 'START_DESKTOP_RECORDING' : 'START_TAB_RECORDING';
    const res = await chrome.runtime.sendMessage({ type });
    if (!res?.ok) {
      showError(res?.error || 'Не удалось начать запись.');
      return;
    }
    await refreshState();
  } catch (err) {
    showError(err.message || 'Ошибка запуска записи.');
  } finally {
    els.startBtn.disabled = false;
  }
});

els.pauseBtn.addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({ type: 'TOGGLE_PAUSE' });
  if (!res?.ok) showError(res?.error || 'Не удалось переключить паузу.');
  await refreshState();
});

els.bookmarkBtn.addEventListener('click', async () => {
  els.bookmarkBtn.disabled = true;
  const res = await chrome.runtime.sendMessage({ type: 'ADD_BOOKMARK', label: 'Закладка' });
  els.bookmarkBtn.disabled = false;
  if (!res?.ok) {
    showError(res?.error || 'Не удалось сохранить закладку.');
    return;
  }
  await refreshState();
});

els.stopBtn.addEventListener('click', async () => {
  els.stopBtn.disabled = true;
  const res = await chrome.runtime.sendMessage({ type: 'STOP_RECORDING' });
  els.stopBtn.disabled = false;
  if (!res?.ok) showError(res?.error || 'Не удалось остановить запись.');
  await refreshState();
});

els.liveTabVol.addEventListener('input', async () => {
  const tabVolume = Number(els.liveTabVol.value);
  await saveSettings({ tabVolume });
  chrome.runtime.sendMessage({ type: 'UPDATE_LIVE_GAIN', tabVolume }).catch(() => {});
});

els.liveMicVol.addEventListener('input', async () => {
  const micVolume = Number(els.liveMicVol.value);
  await saveSettings({ micVolume });
  chrome.runtime.sendMessage({ type: 'UPDATE_LIVE_GAIN', micVolume }).catch(() => {});
});

els.recoverBtn.addEventListener('click', async () => {
  els.recoverBtn.disabled = true;
  const res = await chrome.runtime.sendMessage({ type: 'RECOVER_RECORDING' });
  els.recoverBtn.disabled = false;
  if (!res?.ok) showError(res?.error || 'Не удалось восстановить запись.');
  await refreshState();
});

els.discardRecoveryBtn.addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'DISCARD_RECOVERY' });
  await refreshState();
});

const openOptions = () => chrome.runtime.openOptionsPage();
els.openOptionsBtn.addEventListener('click', openOptions);
els.footerOptionsLink.addEventListener('click', openOptions);
els.openFolderBtn?.addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'OPEN_LAST_FILE' }).catch(() => {});
});

initPresetSelect();
refreshState();
