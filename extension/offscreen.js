/**
 * Потоковый движок записи в Offscreen Document.
 * Захватывает видео/звук вкладки или окна, микширует микрофон, сбрасывает запись кусками
 * прямо на диск в OPFS (минимум RAM и защита от краша) и снимает скриншоты слайдов.
 */
import { buildSafeFilename, formatDuration, resolveCaptureProfile } from './shared/config.js';
import { remuxFmp4ToFastStart } from './shared/mp4-faststart.js';

const OPFS_META_FILE = 'active-recording-meta.json';

let activeSession = null;

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== 'offscreen') return false;

  handleMessage(message)
    .then((result) => sendResponse({ ok: true, ...result }))
    .catch((err) => {
      sendResponse({
        ok: false,
        code: err.code || err.name || 'ERROR',
        error: err.message || String(err)
      });
    });
  return true;
});

async function handleMessage(message) {
  switch (message.type) {
    case 'OFFSCREEN_START':
      return startRecording(message.payload);
    case 'OFFSCREEN_STOP':
      return stopRecording(message.reason || 'manual');
    case 'OFFSCREEN_PAUSE':
      return togglePause(true);
    case 'OFFSCREEN_RESUME':
      return togglePause(false);
    case 'OFFSCREEN_CAPTURE_FRAME':
      return captureManualFrame(message.label || 'Закладка');
    case 'OFFSCREEN_UPDATE_GAIN':
      return updateLiveGain(message.tabVolume, message.micVolume);
    case 'OFFSCREEN_GET_LEVELS':
      return getLiveLevels();
    case 'OFFSCREEN_CLEANUP_BLOB':
      return cleanupAfterDownload(message.blobUrl, message.opfsFile);
    case 'OFFSCREEN_CHECK_RECOVERY':
      return checkUnfinishedRecording();
    case 'OFFSCREEN_RECOVER_FILE':
      return recoverUnfinishedRecording();
    case 'OFFSCREEN_DISCARD_RECOVERY':
      return discardUnfinishedRecording();
    default:
      throw new Error(`Неизвестная команда offscreen: ${message.type}`);
  }
}

/**
 * Выбирает оптимальный MIME-тип и расширение, поддерживаемые текущим Chrome.
 */
function pickMimeAndExtension(profile, preferredContainer) {
  if (profile.mode === 'audio_slides') {
    const audioCandidates = [
      { mime: 'audio/webm;codecs=opus', ext: 'webm' },
      { mime: 'audio/webm', ext: 'webm' },
      { mime: 'audio/mp4', ext: 'm4a' }
    ];
    for (const c of audioCandidates) {
      if (MediaRecorder.isTypeSupported(c.mime)) return c;
    }
    return { mime: '', ext: 'webm' };
  }

  const mp4Candidates = [
    // High Profile Level 4.2 (CABAC + 8x8) даёт максимальную резкость мелкого текста на слайдах
    { mime: 'video/mp4;codecs=avc1.64002A,mp4a.40.2', ext: 'mp4' },
    { mime: 'video/mp4;codecs=avc1.4D402A,mp4a.40.2', ext: 'mp4' },
    { mime: 'video/mp4;codecs=avc1,mp4a.40.2', ext: 'mp4' },
    { mime: 'video/mp4;codecs=avc1.64002A,opus', ext: 'mp4' },
    { mime: 'video/mp4;codecs=avc1,opus', ext: 'mp4' },
    { mime: 'video/mp4', ext: 'mp4' }
  ];
  const webmCandidates = [
    { mime: 'video/webm;codecs=vp9,opus', ext: 'webm' },
    { mime: 'video/webm;codecs=vp8,opus', ext: 'webm' },
    { mime: 'video/webm', ext: 'webm' }
  ];

  const ordered = preferredContainer === 'webm'
    ? [...webmCandidates, ...mp4Candidates]
    : [...mp4Candidates, ...webmCandidates];

  for (const c of ordered) {
    if (MediaRecorder.isTypeSupported(c.mime)) return c;
  }
  return { mime: '', ext: 'webm' };
}

/**
 * Запускает захват вкладки/окна и микрофона с потоковой записью в OPFS.
 */
async function startRecording(payload) {
  if (activeSession) {
    throw new Error('Запись уже идёт.');
  }

  const { streamId, sourceType, tabTitle, settings } = payload;
  const profile = resolveCaptureProfile(settings);
  const wantVideoTrack = true; // Для audio_slides видео нужно на 1 к/с для автоскриншотов слайдов

  const mediaSource = sourceType === 'desktop' ? 'desktop' : 'tab';
  const captureFps = profile.mode === 'audio_slides' ? 2 : profile.fps;

  const displayConstraints = {
    audio: settings.recordTabAudio
      ? {
          mandatory: {
            chromeMediaSource: mediaSource,
            chromeMediaSourceId: streamId
          }
        }
      : false,
    video: wantVideoTrack
      ? {
          mandatory: {
            chromeMediaSource: mediaSource,
            chromeMediaSourceId: streamId,
            minWidth: Math.min(1280, profile.width),
            minHeight: Math.min(720, profile.height),
            maxWidth: profile.width,
            maxHeight: profile.height,
            maxFrameRate: captureFps
          }
        }
      : false
  };

  let tabStream;
  try {
    tabStream = await navigator.mediaDevices.getUserMedia(displayConstraints);
  } catch (err) {
    // Если для desktopCapture не выбрана системная дорожка звука, пробуем без звука источника
    if (mediaSource === 'desktop' && settings.recordTabAudio) {
      displayConstraints.audio = false;
      tabStream = await navigator.mediaDevices.getUserMedia(displayConstraints);
    } else {
      throw err;
    }
  }

  // Захватываем микрофон, если включён
  let micStream = null;
  let micWarning = '';
  if (settings.recordMic) {
    try {
      const micConstraints = {
        audio: {
          deviceId: settings.micDeviceId && settings.micDeviceId !== 'default'
            ? { ideal: settings.micDeviceId }
            : undefined,
          echoCancellation: Boolean(settings.echoCancellation),
          noiseSuppression: Boolean(settings.noiseSuppression),
          autoGainControl: true
        }
      };
      micStream = await navigator.mediaDevices.getUserMedia(micConstraints);
    } catch (err) {
      if (err.name === 'NotAllowedError' || err.name === 'PermissionDeniedError') {
        for (const t of tabStream.getTracks()) t.stop();
        const permErr = new Error('Нужно один раз разрешить доступ к микрофону.');
        permErr.code = 'MIC_PERMISSION_REQUIRED';
        throw permErr;
      }
      // Одноразовый streamId не перезахватываем: продолжаем запись с уже полученным tabStream
      micWarning = `Микрофон недоступен (${err.name}), запись идёт без него.`;
    }
  }

  // Собираем аудиограф: в наушники идёт исходный звук вкладки (100%), а на запись - через мягкий лимитер без перегруза 0 dB
  const audioCtx = new AudioContext();
  const dest = audioCtx.createMediaStreamDestination();
  const limiter = audioCtx.createDynamicsCompressor();
  limiter.threshold.value = -5;
  limiter.knee.value = 6;
  limiter.ratio.value = 10;
  limiter.attack.value = 0.003;
  limiter.release.value = 0.15;
  limiter.connect(dest);

  const tabAnalyser = audioCtx.createAnalyser();
  tabAnalyser.fftSize = 512;
  const micAnalyser = audioCtx.createAnalyser();
  micAnalyser.fftSize = 512;

  let tabGain = null;
  let micGain = null;
  const hasTabAudio = tabStream.getAudioTracks().length > 0;
  const hasMicAudio = Boolean(micStream && micStream.getAudioTracks().length > 0);

  if (settings.splitStereoChannels && hasTabAudio && hasMicAudio) {
    // Левый канал = ваш микрофон, правый канал = собеседники из вкладки (идеально для WhisperX)
    const merger = audioCtx.createChannelMerger(2);
    const micSrc = audioCtx.createMediaStreamSource(micStream);
    micGain = audioCtx.createGain();
    micGain.gain.value = Number(settings.micVolume ?? 1.4);
    micSrc.connect(micGain);
    micGain.connect(micAnalyser);
    micGain.connect(merger, 0, 0);

    const tabSrc = audioCtx.createMediaStreamSource(tabStream);
    if (mediaSource === 'tab') {
      tabSrc.connect(audioCtx.destination);
    }
    tabGain = audioCtx.createGain();
    tabGain.gain.value = Number(settings.tabVolume ?? 0.9);
    tabSrc.connect(tabGain);
    tabGain.connect(tabAnalyser);
    tabGain.connect(merger, 0, 1);
    merger.connect(limiter);
  } else {
    if (hasTabAudio) {
      const tabSrc = audioCtx.createMediaStreamSource(tabStream);
      if (mediaSource === 'tab') {
        tabSrc.connect(audioCtx.destination);
      }
      tabGain = audioCtx.createGain();
      tabGain.gain.value = Number(settings.tabVolume ?? 0.9);
      tabSrc.connect(tabGain);
      tabGain.connect(tabAnalyser);
      tabGain.connect(limiter);
    }
    if (hasMicAudio) {
      const micSrc = audioCtx.createMediaStreamSource(micStream);
      micGain = audioCtx.createGain();
      micGain.gain.value = Number(settings.micVolume ?? 1.4);
      micSrc.connect(micGain);
      micGain.connect(micAnalyser);
      micGain.connect(limiter);
    }
  }

  // Переключаем видеокодировщик Chrome в режим чёткости мелкого текста ('detail') для слайдов и таблиц
  const recordTracks = [];
  if (profile.mode !== 'audio_slides') {
    for (const vTrack of tabStream.getVideoTracks()) {
      if (profile.contentHint && 'contentHint' in vTrack) {
        try { vTrack.contentHint = profile.contentHint; } catch {}
      }
      recordTracks.push(vTrack);
    }
  }
  if (hasTabAudio || hasMicAudio) {
    for (const aTrack of dest.stream.getAudioTracks()) {
      recordTracks.push(aTrack);
    }
  }
  if (recordTracks.length === 0) {
    for (const t of tabStream.getTracks()) t.stop();
    if (micStream) for (const t of micStream.getTracks()) t.stop();
    await audioCtx.close().catch(() => {});
    throw new Error('В режиме «Только звук + слайды» нужно включить хотя бы один источник звука (вкладку или микрофон).');
  }
  const combinedStream = new MediaStream(recordTracks);

  const { mime, ext } = pickMimeAndExtension(profile, settings.containerFormat);
  const startedAt = new Date();
  const filename = buildSafeFilename({
    template: settings.filenameTemplate,
    title: tabTitle,
    date: startedAt,
    extension: ext
  });

  // Открываем потоковый файл в OPFS (пишем прямо на диск, память не растёт)
  const opfsRoot = await navigator.storage.getDirectory();
  const opfsFileName = `rec_${Date.now()}.${ext}`;
  const opfsHandle = await opfsRoot.getFileHandle(opfsFileName, { create: true });
  const writable = await opfsHandle.createWritable();

  // Сохраняем метаданные активной сессии для аварийного восстановления
  await writeOpfsJson(opfsRoot, OPFS_META_FILE, {
    opfsFileName,
    filename,
    startedAt: startedAt.toISOString(),
    mime,
    saveSubfolder: settings.saveSubfolder || 'TabRecorder'
  });

  const recorderOptions = {};
  if (mime) recorderOptions.mimeType = mime;
  if (profile.mode !== 'audio_slides' && profile.videoBitsPerSecond > 0) {
    recorderOptions.videoBitsPerSecond = profile.videoBitsPerSecond;
    // Опорный кадр каждые 2 секунды для мгновенной и точной перемотки в любом плеере
    recorderOptions.videoKeyFrameIntervalDuration = 2000;
  }
  if (profile.audioBitsPerSecond > 0) {
    recorderOptions.audioBitsPerSecond = profile.audioBitsPerSecond;
  }

  let recorder;
  try {
    recorder = new MediaRecorder(combinedStream, recorderOptions);
  } catch {
    delete recorderOptions.videoKeyFrameIntervalDuration;
    recorder = new MediaRecorder(combinedStream, recorderOptions);
  }

  // ImageCapture не декодирует видео вхолостую (0% лишнего CPU/GPU), кадр берётся только по требованию
  const primaryVideoTrack = tabStream.getVideoTracks()[0] || null;
  const imageCapture = primaryVideoTrack && typeof ImageCapture !== 'undefined'
    ? new ImageCapture(primaryVideoTrack)
    : null;

  const session = {
    recorder,
    tabStream,
    micStream,
    audioCtx,
    tabGain,
    micGain,
    tabAnalyser,
    micAnalyser,
    hasTabAudio,
    hasMicAudio,
    imageCapture,
    opfsRoot,
    opfsHandle,
    opfsFileName,
    writable,
    writeQueue: Promise.resolve(),
    bytesWritten: 0,
    startedAtMs: startedAt.getTime(),
    pausedAtMs: 0,
    totalPausedMs: 0,
    filename,
    mime: recorder.mimeType || mime,
    ext,
    settings,
    profile,
    slides: [],
    lastSlideSample: null,
    slideTimer: null,
    silenceTimer: null,
    heartbeatTimer: null,
    lastSoundMs: Date.now(),
    everHadMicSound: false,
    everHadTabSound: false,
    micWarnSent: false,
    stopping: false
  };

  recorder.ondataavailable = (event) => {
    if (!event.data || event.data.size === 0) return;
    session.bytesWritten += event.data.size;
    session.writeQueue = session.writeQueue
      .then(() => session.writable.write(event.data))
      .catch((err) => console.error('Ошибка потоковой записи OPFS:', err));
  };

  recorder.onerror = (event) => {
    console.error('Ошибка MediaRecorder:', event.error);
    chrome.runtime.sendMessage({
      type: 'OFFSCREEN_ERROR',
      error: event.error ? event.error.message : 'Сбой кодировщика видео'
    }).catch(() => {});
  };

  // Если пользователь нажал «Закрыть доступ» в системной плашке Chrome
  if (primaryVideoTrack) {
    primaryVideoTrack.onended = () => {
      if (activeSession === session && !session.stopping) {
        chrome.runtime.sendMessage({
          type: 'OFFSCREEN_TRACK_ENDED'
        }).catch(() => {});
      }
    };
  }

  // Запускаем запись с шагом сброса на диск раз в 2 секунды
  recorder.start(2000);
  activeSession = session;

  // Лёгкий heartbeat раз в 20 сек, чтобы Chrome не усыплял service worker во время долгого звонка
  session.heartbeatTimer = setInterval(() => {
    if (activeSession === session) {
      chrome.runtime.sendMessage({ type: 'OFFSCREEN_HEARTBEAT' }).catch(() => {});
    }
  }, 20000);

  // Запускаем автоскриншоты слайдов в режиме «Только звук + слайды»
  if (profile.mode === 'audio_slides') {
    const intervalMs = Math.max(1500, (settings.autoSlidesIntervalSec || 3) * 1000);
    session.slideTimer = setInterval(() => {
      if (activeSession === session && session.recorder.state === 'recording') {
        checkAndCaptureAutoSlide(session).catch(() => {});
      }
    }, intervalMs);
  }

  // Контроль тишины для авто-стопа + разовая подсказка, если микрофон случайно выключен на гарнитуре
  const silenceMin = Number(settings.autoStopSilenceMin || 0);
  if (hasTabAudio || hasMicAudio) {
    session.silenceTimer = setInterval(() => {
      if (activeSession !== session || session.recorder.state !== 'recording') return;
      const levels = computeLevels(session);
      if (levels.mic > 0.012) session.everHadMicSound = true;
      if (levels.tab > 0.015) session.everHadTabSound = true;

      if (
        hasMicAudio &&
        !session.micWarnSent &&
        !session.everHadMicSound &&
        session.everHadTabSound &&
        getElapsedSec(session) >= 45
      ) {
        session.micWarnSent = true;
        chrome.runtime.sendMessage({ type: 'OFFSCREEN_MIC_MUTED_WARNING' }).catch(() => {});
      }

      if (silenceMin <= 0) return;
      if (levels.tab > 0.015 || levels.mic > 0.015) {
        session.lastSoundMs = Date.now();
        return;
      }
      const silentMs = Date.now() - session.lastSoundMs;
      if (silentMs >= silenceMin * 60_000) {
        chrome.runtime.sendMessage({
          type: 'OFFSCREEN_SILENCE_TIMEOUT',
          minutes: silenceMin
        }).catch(() => {});
      }
    }, 2000);
  }

  return {
    filename,
    mime: session.mime,
    ext,
    micWarning,
    hasTabAudio,
    hasMicAudio
  };
}

/**
 * Ставит запись на паузу или возобновляет её.
 */
async function togglePause(pause) {
  if (!activeSession) throw new Error('Нет активной записи.');
  if (pause && activeSession.recorder.state === 'recording') {
    activeSession.recorder.pause();
    activeSession.pausedAtMs = Date.now();
    return { paused: true };
  }
  if (!pause && activeSession.recorder.state === 'paused') {
    activeSession.recorder.resume();
    if (activeSession.pausedAtMs) {
      activeSession.totalPausedMs += Date.now() - activeSession.pausedAtMs;
      activeSession.pausedAtMs = 0;
    }
    activeSession.lastSoundMs = Date.now();
    return { paused: false };
  }
  return { paused: activeSession.recorder.state === 'paused' };
}

/**
 * Изменяет громкость вкладки и микрофона на лету.
 */
async function updateLiveGain(tabVolume, micVolume) {
  if (!activeSession) return {};
  if (activeSession.tabGain && typeof tabVolume === 'number') {
    activeSession.tabGain.gain.value = Math.max(0, Math.min(2, tabVolume));
  }
  if (activeSession.micGain && typeof micVolume === 'number') {
    activeSession.micGain.gain.value = Math.max(0, Math.min(2, micVolume));
  }
  return {};
}

/**
 * Возвращает текущие уровни звука и объём записанных данных.
 */
async function getLiveLevels() {
  if (!activeSession) return { active: false };
  const levels = computeLevels(activeSession);
  return {
    active: true,
    paused: activeSession.recorder.state === 'paused',
    durationSec: getElapsedSec(activeSession),
    bytesWritten: activeSession.bytesWritten,
    slidesCount: activeSession.slides.length,
    tabLevel: levels.tab,
    micLevel: levels.mic
  };
}

/**
 * Снимает полноразмерный кадр текущей вкладки (для горячей закладки Alt+M).
 */
async function captureManualFrame(label) {
  if (!activeSession) throw new Error('Запись не запущена.');
  const sec = getElapsedSec(activeSession);
  const bitmap = await grabFrameSafe(activeSession);
  let dataUrl = null;
  if (bitmap) {
    dataUrl = bitmapToDataUrl(bitmap, 'image/png');
    bitmap.close();
  }
  const slide = {
    index: activeSession.slides.length + 1,
    sec,
    timecode: formatDuration(sec),
    label,
    manual: true,
    dataUrl
  };
  activeSession.slides.push({
    index: slide.index,
    sec: slide.sec,
    timecode: slide.timecode,
    label: slide.label,
    manual: true
  });
  return { slide };
}

/**
 * В режиме «Только звук + слайды» сохраняет кадр, только если экран изменился сильнее порога.
 */
async function checkAndCaptureAutoSlide(session) {
  const bitmap = await grabFrameSafe(session);
  if (!bitmap) return;

  try {
    const sampleCanvas = new OffscreenCanvas(160, 90);
    const ctx = sampleCanvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0, 160, 90);
    const frameData = ctx.getImageData(0, 0, 160, 90).data;

    let diffRatio = 1;
    if (session.lastSlideSample) {
      let changed = 0;
      const totalPixels = 160 * 90;
      for (let i = 0; i < frameData.length; i += 4) {
        const dr = Math.abs(frameData[i] - session.lastSlideSample[i]);
        const dg = Math.abs(frameData[i + 1] - session.lastSlideSample[i + 1]);
        const db = Math.abs(frameData[i + 2] - session.lastSlideSample[i + 2]);
        if (dr + dg + db > 42) changed++;
      }
      diffRatio = changed / totalPixels;
    }

    const threshold = Number(session.settings.autoSlidesDiffThreshold ?? 0.045);
    if (diffRatio < threshold) return;

    session.lastSlideSample = new Uint8ClampedArray(frameData);
    const sec = getElapsedSec(session);
    const dataUrl = bitmapToDataUrl(bitmap, 'image/jpeg', 0.88);
    const index = session.slides.length + 1;
    session.slides.push({
      index,
      sec,
      timecode: formatDuration(sec),
      label: `Слайд ${index}`,
      manual: false
    });

    chrome.runtime.sendMessage({
      type: 'OFFSCREEN_AUTO_SLIDE',
      slide: {
        index,
        sec,
        timecode: formatDuration(sec),
        dataUrl
      }
    }).catch(() => {});
  } finally {
    bitmap.close();
  }
}

/**
 * Корректно завершает запись, закрывает файл на диске и возвращает ссылку для скачивания.
 */
async function stopRecording(reason) {
  const session = activeSession;
  if (!session) return { alreadyStopped: true };
  if (session.stopping) return { alreadyStopped: true };
  session.stopping = true;

  if (session.slideTimer) clearInterval(session.slideTimer);
  if (session.silenceTimer) clearInterval(session.silenceTimer);
  if (session.heartbeatTimer) clearInterval(session.heartbeatTimer);

  const durationSec = getElapsedSec(session);

  if (session.recorder.state !== 'inactive') {
    await new Promise((resolve) => {
      session.recorder.addEventListener('stop', resolve, { once: true });
      try {
        session.recorder.requestData();
      } catch {}
      session.recorder.stop();
    });
  }

  // Ждём дозаписи всех чанков на диск и закрываем поток
  await session.writeQueue;
  await session.writable.close();

  // Освобождаем медиапотоки и аудиограф
  for (const t of session.tabStream.getTracks()) t.stop();
  if (session.micStream) {
    for (const t of session.micStream.getTracks()) t.stop();
  }
  await session.audioCtx.close().catch(() => {});

  const finalized = await finalizeSeekableMp4IfNeeded(
    session.opfsRoot,
    session.opfsHandle,
    session.opfsFileName,
    session.ext
  );

  const blobUrl = URL.createObjectURL(finalized.file);
  const result = {
    reason,
    blobUrl,
    opfsFile: finalized.opfsFileName,
    filename: session.filename,
    byteSize: finalized.file.size,
    durationSec,
    mime: session.mime,
    slidesCount: session.slides.length
  };

  activeSession = null;
  return result;
}

/**
 * Превращает фрагментированный fMP4 от MediaRecorder в классический FastStart MP4 с таблицами перемотки.
 */
async function finalizeSeekableMp4IfNeeded(opfsRoot, rawHandle, rawFileName, ext) {
  const rawFile = await rawHandle.getFile();
  if (ext !== 'mp4' || rawFile.size < 1024) {
    return { file: rawFile, opfsFileName: rawFileName };
  }

  const seekFileName = `seek_${Date.now()}.mp4`;
  try {
    const seekHandle = await opfsRoot.getFileHandle(seekFileName, { create: true });
    const seekWritable = await seekHandle.createWritable();
    const res = await remuxFmp4ToFastStart(rawFile, (chunk) => seekWritable.write(chunk));
    await seekWritable.close();

    if (res.remuxed && res.totalBytes > 0) {
      await opfsRoot.removeEntry(rawFileName).catch(() => {});
      const finalFile = await seekHandle.getFile();
      return { file: finalFile, opfsFileName: seekFileName };
    }
    await opfsRoot.removeEntry(seekFileName).catch(() => {});
  } catch (err) {
    console.warn('Не удалось перепаковать MP4 для быстрой перемотки, сохраняем исходный поток:', err);
    await opfsRoot.removeEntry(seekFileName).catch(() => {});
  }
  return { file: rawFile, opfsFileName: rawFileName };
}

/**
 * Очищает Blob URL и временный файл OPFS после того, как Chrome завершил сохранение в Загрузки.
 */
async function cleanupAfterDownload(blobUrl, opfsFile) {
  if (blobUrl) {
    try { URL.revokeObjectURL(blobUrl); } catch {}
  }
  try {
    const root = await navigator.storage.getDirectory();
    if (opfsFile) {
      await root.removeEntry(opfsFile).catch(() => {});
    }
    await root.removeEntry(OPFS_META_FILE).catch(() => {});
  } catch {}
  return {};
}

/**
 * Проверяет, остался ли недосохранённый файл после аварийного закрытия браузера.
 */
async function checkUnfinishedRecording() {
  if (activeSession) return { hasRecovery: false };
  try {
    const root = await navigator.storage.getDirectory();
    const meta = await readOpfsJson(root, OPFS_META_FILE);
    if (!meta || !meta.opfsFileName) return { hasRecovery: false };
    const handle = await root.getFileHandle(meta.opfsFileName);
    const file = await handle.getFile();
    if (!file.size) {
      await cleanupAfterDownload(null, meta.opfsFileName);
      return { hasRecovery: false };
    }
    return {
      hasRecovery: true,
      filename: meta.filename,
      startedAt: meta.startedAt,
      byteSize: file.size,
      opfsFile: meta.opfsFileName,
      saveSubfolder: meta.saveSubfolder || 'TabRecorder'
    };
  } catch {
    return { hasRecovery: false };
  }
}

async function recoverUnfinishedRecording() {
  const info = await checkUnfinishedRecording();
  if (!info.hasRecovery) throw new Error('Нет незавершённой записи для восстановления.');
  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle(info.opfsFile);
  const ext = String(info.filename || '').endsWith('.mp4') ? 'mp4' : 'webm';
  const finalized = await finalizeSeekableMp4IfNeeded(root, handle, info.opfsFile, ext);
  const blobUrl = URL.createObjectURL(finalized.file);
  return {
    blobUrl,
    opfsFile: finalized.opfsFileName,
    filename: info.filename,
    saveSubfolder: info.saveSubfolder,
    byteSize: finalized.file.size
  };
}

async function discardUnfinishedRecording() {
  const info = await checkUnfinishedRecording();
  await cleanupAfterDownload(null, info.opfsFile || null);
  return {};
}

function getElapsedSec(session) {
  const now = session.pausedAtMs || Date.now();
  return Math.max(0, Math.floor((now - session.startedAtMs - session.totalPausedMs) / 1000));
}

function computeLevels(session) {
  const readRms = (analyser) => {
    const arr = new Uint8Array(analyser.fftSize);
    analyser.getByteTimeDomainData(arr);
    let sum = 0;
    for (let i = 0; i < arr.length; i++) {
      const v = (arr[i] - 128) / 128;
      sum += v * v;
    }
    return Math.min(1, Math.sqrt(sum / arr.length) * 2.5);
  };
  return {
    tab: session.hasTabAudio ? readRms(session.tabAnalyser) : 0,
    mic: session.hasMicAudio ? readRms(session.micAnalyser) : 0
  };
}

async function grabFrameSafe(session) {
  if (!session.imageCapture) return null;
  try {
    return await session.imageCapture.grabFrame();
  } catch {
    return null;
  }
}

function bitmapToDataUrl(bitmap, mime = 'image/png', quality = 0.92) {
  if (!bitmap.width || !bitmap.height) return null;
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0);
  return canvas.toDataURL(mime, quality);
}

async function writeOpfsJson(root, name, data) {
  const h = await root.getFileHandle(name, { create: true });
  const w = await h.createWritable();
  await w.write(JSON.stringify(data));
  await w.close();
}

async function readOpfsJson(root, name) {
  const h = await root.getFileHandle(name);
  const f = await h.getFile();
  return JSON.parse(await f.text());
}
