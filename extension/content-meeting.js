/**
 * Лёгкий скрипт страницы: отслеживает вход и выход из встречи (Jitsi, Zoom, Телемост, DION),
 * показывает напоминание о записи, собирает участников/говорящих/чат в Jitsi и подсвечивает клики.
 * Загружается только на сайтах из списка встреч или на записываемой вкладке.
 */
(() => {
  if (window.__tabRecorderContentLoaded) return;
  window.__tabRecorderContentLoaded = true;

  const state = {
    isRecording: false,
    recordingStartMs: 0,
    highlightClicks: false,
    jitsiTrackerEnabled: true,
    showMeetingBanner: true,
    remindAgainAfterSec: 60,
    dismissedForSession: false,
    wasInMeeting: false,
    initialMeetingPath: '',
    meetingEndedSent: false,
    platform: 'generic',
    participants: new Set(),
    speakerLog: [],
    lastSpeaker: '',
    chatMessages: new Map(),
    pollTimer: null,
    remindTimer: null,
    shadowHost: null,
    shadowRoot: null,
    clickListenerAttached: false
  };

  /**
   * Определяет платформу ВКС по адресу и элементам страницы.
   */
  function detectPlatform() {
    const href = location.href.toLowerCase();
    if (
      href.includes('jitsi') ||
      href.includes('jit.si') ||
      document.querySelector('#largeVideoContainer, #new-toolbox, .jitsi-icon, [class*="jitsi"]')
    ) {
      return 'jitsi';
    }
    if (href.includes('zoom.us')) return 'zoom';
    if (href.includes('telemost.yandex')) return 'telemost';
    if (href.includes('dion.vc')) return 'dion';
    if (href.includes('ktalk.ru')) return 'kontur';
    return 'generic';
  }

  const ENDED_SCREEN_HINTS = [
    'вы покинули конференцию',
    'вы вышли из встречи',
    'вы покинули встречу',
    'встреча завершена',
    'конференция завершена',
    'звонок завершён',
    'звонок завершен',
    'оцените качество звонка',
    'you have left the meeting',
    'this meeting has been ended',
    'thank you for using',
    'you have been disconnected'
  ];

  const SCREEN_SHARE_STOP_WORDS = [
    'трансляц',
    'демонстрац',
    'показ',
    'экран',
    'презентац',
    'screen',
    'share',
    'sharing',
    'present',
    'fullscreen',
    'full screen',
    'tile',
    'feedback',
    'чат',
    'chat'
  ];

  function hasEndedScreenText() {
    const bodyText = (document.body?.innerText || '').slice(0, 2500).toLowerCase();
    return ENDED_SCREEN_HINTS.some((hint) => bodyText.includes(hint));
  }

  /**
   * Проверяет, находится ли пользователь внутри комнаты звонка (для показа напоминания при входе).
   * Не зависит от того, включены ли камеры или демонстрация экрана.
   */
  function isInActiveMeeting(platform) {
    if (hasEndedScreenText()) return false;

    if (platform === 'jitsi') {
      return Boolean(
        document.querySelector('#new-toolbox, .toolbox-content, #largeVideoContainer, .filmstrip, .hangup-button, [aria-label*="Покинуть"], [aria-label*="Leave the call"]')
      );
    }
    if (platform === 'zoom') {
      return Boolean(
        document.querySelector('.meeting-client, #wc-container-left, button[aria-label*="Leave"], button[aria-label*="Выйти"]')
      );
    }
    if (platform === 'telemost') {
      return Boolean(
        document.querySelector('[data-testid="hangup-button"], button[aria-label*="Завершить звонок"], button[aria-label*="Покинуть"]')
      );
    }
    if (platform === 'dion' || platform === 'kontur') {
      // На DION и Контур.Толк достаточно находиться внутри пути комнаты (даже без камер и презентации)
      return location.pathname.length > 1;
    }

    const hasCallControls = Boolean(
      document.querySelector(
        'button[aria-label*="Покинуть"], button[aria-label*="Завершить"], button[aria-label*="Leave"], button[aria-label*="Hang up"], button[aria-label*="Микрофон"], button[aria-label*="Microphone"], button[aria-label*="Mute"]'
      )
    );
    const hasMedia = document.querySelectorAll('video, audio').length > 0;
    return hasCallControls || (location.pathname.length > 1 && hasMedia);
  }

  /**
   * Строгая проверка того, что встреча ТОЧНО закончилась (для авто-стопа записи).
   * Выключение презентации или камер НИКОГДА не считается концом встречи!
   */
  function isMeetingDefinitelyEnded(platform) {
    if (hasEndedScreenText()) return true;

    // Если пользователь вышел из адреса комнаты обратно на главную страницу сервиса
    if (state.initialMeetingPath && state.initialMeetingPath.length > 1 && location.pathname === '/') {
      return true;
    }

    // В Jitsi и Zoom полное исчезновение контейнера клиента означает выход из комнаты
    if (platform === 'jitsi') {
      return !document.querySelector('#new-toolbox, .toolbox-content, #largeVideoContainer, .filmstrip');
    }
    if (platform === 'zoom') {
      return !document.querySelector('.meeting-client, #wc-container-left');
    }

    return false;
  }

  /**
   * Слушает клик именно по кнопке выхода из звонка (игнорируя «Остановить трансляцию/демонстрацию»).
   */
  function attachHangupDetector() {
    document.addEventListener(
      'click',
      (event) => {
        if (!state.isRecording) return;
        const btn = event.target?.closest?.('button, [role="button"]');
        if (!btn) return;
        const label = [
          btn.getAttribute('aria-label'),
          btn.getAttribute('title'),
          btn.getAttribute('data-testid'),
          btn.className,
          btn.textContent
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();

        // Никогда не останавливаем запись при нажатии «Остановить трансляцию / демонстрацию экрана»!
        if (SCREEN_SHARE_STOP_WORDS.some((word) => label.includes(word))) {
          return;
        }

        const isHangup =
          label.includes('hangup') ||
          label.includes('end-call') ||
          label.includes('end_call') ||
          label.includes('leave the call') ||
          label.includes('leave the meeting') ||
          label.includes('leave meeting') ||
          label.includes('end meeting') ||
          label.includes('покинуть встречу') ||
          label.includes('покинуть конференцию') ||
          label.includes('покинуть звонок') ||
          label.includes('завершить звонок') ||
          label.includes('завершить встречу') ||
          label.includes('выйти из встречи') ||
          label.includes('выйти из звонка');

        if (isHangup && !state.meetingEndedSent) {
          state.meetingEndedSent = true;
          setTimeout(() => {
            chrome.runtime.sendMessage({ type: 'MEETING_ENDED', reason: 'hangup_click' }).catch(() => {});
          }, 1200);
        }
      },
      true
    );
  }

  /**
   * Собирает участников, активного говорящего и чат в Jitsi, DION и Яндекс Телемосте.
   */
  function pollJitsiData() {
    if (!state.isRecording || !state.jitsiTrackerEnabled) return;

    if (state.platform === 'jitsi') {
      const nameSelectors = [
        '.displayname',
        '[id*="participant_"] .displayname',
        '[data-testid*="participant"] .displayname',
        '.videocontainer .displayname'
      ];
      for (const el of document.querySelectorAll(nameSelectors.join(','))) {
        const name = cleanName(el.textContent);
        if (name) state.participants.add(name);
      }

      const activeContainer =
        document.querySelector('.videocontainer.dominant-speaker, .videocontainer.active-speaker, [class*="dominantSpeaker"]') ||
        document.querySelector('#dominantSpeaker');
      if (activeContainer) {
        const nameEl = activeContainer.querySelector('.displayname, #dominantSpeakerAvatarContainer + div, [class*="displayName"]');
        recordSpeakerChange(cleanName(nameEl?.textContent || activeContainer.getAttribute('aria-label')));
      }

      const chatNodes = document.querySelectorAll('.chatmessage, [data-testid="chat-message"], .messagecontainer');
      for (const node of chatNodes) {
        const author = cleanName(node.querySelector('.display-name, [class*="displayName"]')?.textContent) || 'Участник';
        const text = (node.querySelector('.usermessage, [class*="messageContent"], .message')?.textContent || '').trim();
        const ts = (node.querySelector('.timestamp, [class*="timestamp"]')?.textContent || '').trim();
        if (!text) continue;
        const key = `${ts}|${author}|${text}`;
        if (!state.chatMessages.has(key)) {
          state.chatMessages.set(key, { time: ts, author, text });
        }
      }
      return;
    }

    if (state.platform === 'dion' || state.platform === 'telemost') {
      const tileSelectors = [
        '[class*="participant" i] [class*="name" i]',
        '[data-testid*="participant" i] [class*="name" i]',
        '[class*="videoTile" i] [class*="name" i]',
        '[class*="peer" i] [class*="name" i]',
        '[class*="userName" i]',
        '[class*="displayName" i]'
      ];
      for (const el of document.querySelectorAll(tileSelectors.join(','))) {
        const name = cleanName(el.textContent);
        if (name && name.length >= 2) state.participants.add(name);
      }

      const speakingTile = document.querySelector(
        '[class*="speaking" i], [class*="activeSpeaker" i], [data-speaking="true"]'
      );
      if (speakingTile) {
        const nameEl = speakingTile.querySelector('[class*="name" i]') || speakingTile;
        recordSpeakerChange(cleanName(nameEl.textContent));
      }
    }
  }

  function recordSpeakerChange(speaker) {
    if (!speaker || speaker === state.lastSpeaker) return;
    state.lastSpeaker = speaker;
    state.participants.add(speaker);
    const sec = Math.max(0, Math.floor((Date.now() - state.recordingStartMs) / 1000));
    state.speakerLog.push({ sec, timecode: formatSec(sec), speaker });
  }

  /**
   * Рисует компактную плашку напоминания о начале записи (изолированный Shadow DOM).
   */
  function ensureShadowHost() {
    if (state.shadowHost && document.contains(state.shadowHost)) return state.shadowRoot;
    const host = document.createElement('div');
    host.id = 'tab-recorder-overlay-host';
    host.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = `
      .banner {
        position: fixed;
        top: 16px;
        right: 16px;
        pointer-events: auto;
        width: 310px;
        background: rgba(15, 23, 42, 0.96);
        color: #f8fafc;
        border: 1px solid rgba(239, 68, 68, 0.55);
        border-radius: 14px;
        padding: 14px 16px;
        font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
        box-shadow: 0 12px 32px rgba(0, 0, 0, 0.38);
        animation: trSlideIn 0.2s ease;
      }
      @keyframes trSlideIn {
        from { opacity: 0; transform: translateY(-8px); }
        to { opacity: 1; transform: translateY(0); }
      }
      .top { display: flex; align-items: center; gap: 8px; margin-bottom: 6px; }
      .dot {
        width: 10px; height: 10px; border-radius: 50%; background: #ef4444;
        box-shadow: 0 0 0 4px rgba(239, 68, 68, 0.25);
        animation: trPulse 1.5s infinite;
      }
      @keyframes trPulse {
        0%, 100% { transform: scale(1); opacity: 1; }
        50% { transform: scale(1.18); opacity: 0.7; }
      }
      .title { font-size: 14px; font-weight: 600; flex: 1; }
      .desc { font-size: 12.5px; line-height: 1.45; color: #cbd5e1; margin-bottom: 10px; }
      .kbd {
        display: inline-block;
        padding: 1px 6px;
        border-radius: 5px;
        background: #334155;
        color: #fff;
        font-weight: 600;
        font-size: 12px;
      }
      .actions { display: flex; gap: 8px; }
      .btn {
        flex: 1;
        padding: 7px 10px;
        border-radius: 8px;
        border: 1px solid #334155;
        background: #1e293b;
        color: #e2e8f0;
        font-size: 12px;
        cursor: pointer;
      }
      .btn:hover { background: #334155; }
      .btn-rec {
        background: #ef4444;
        border-color: #ef4444;
        color: #fff;
        font-weight: 600;
      }
      .btn-rec:hover { background: #dc2626; }
      .toast {
        position: fixed;
        bottom: 20px;
        right: 20px;
        background: rgba(15, 23, 42, 0.92);
        color: #f8fafc;
        border: 1px solid #334155;
        border-radius: 10px;
        padding: 9px 14px;
        font-family: "Segoe UI", system-ui, sans-serif;
        font-size: 13px;
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3);
      }
      .click-ring {
        position: fixed;
        width: 34px;
        height: 34px;
        margin-left: -17px;
        margin-top: -17px;
        border-radius: 50%;
        border: 3px solid rgba(239, 68, 68, 0.9);
        background: rgba(239, 68, 68, 0.18);
        pointer-events: none;
        animation: trClick 0.45s ease-out forwards;
      }
      @keyframes trClick {
        from { transform: scale(0.4); opacity: 1; }
        to { transform: scale(1.6); opacity: 0; }
      }
    `;
    root.appendChild(style);
    document.documentElement.appendChild(host);
    state.shadowHost = host;
    state.shadowRoot = root;
    return root;
  }

  function showMeetingBanner() {
    if (state.isRecording || state.dismissedForSession || !state.showMeetingBanner) return;
    const root = ensureShadowHost();
    if (root.querySelector('.banner')) return;

    const box = document.createElement('div');
    box.className = 'banner';
    box.innerHTML = `
      <div class="top">
        <span class="dot"></span>
        <span class="title">Обнаружена встреча</span>
      </div>
      <div class="desc">
        Нажмите <span class="kbd">Alt+R</span> для мгновенной записи вкладки или кнопку ниже для выбора окна/вкладки. По окончании встречи запись остановится сама.
      </div>
      <div class="actions">
        <button class="btn btn-rec" data-act="start" type="button">Записать</button>
        <button class="btn" data-act="snooze" type="button">Позже</button>
        <button class="btn" data-act="dismiss" type="button">Скрыть</button>
      </div>
    `;
    box.querySelector('[data-act="start"]').addEventListener('click', () => {
      box.remove();
      chrome.runtime.sendMessage({ type: 'START_FROM_MEETING_BANNER' }).catch(() => {});
    });
    box.querySelector('[data-act="snooze"]').addEventListener('click', () => {
      box.remove();
      if (state.remindTimer) clearTimeout(state.remindTimer);
      const delayMs = Math.max(15, state.remindAgainAfterSec || 60) * 1000;
      state.remindTimer = setTimeout(() => {
        if (!state.isRecording && !state.dismissedForSession && isInActiveMeeting(state.platform)) {
          showMeetingBanner();
        }
      }, delayMs);
    });
    box.querySelector('[data-act="dismiss"]').addEventListener('click', () => {
      state.dismissedForSession = true;
      box.remove();
    });
    root.appendChild(box);
  }

  function removeMeetingBanner() {
    state.shadowRoot?.querySelector('.banner')?.remove();
  }

  function showToast(text) {
    const root = ensureShadowHost();
    root.querySelector('.toast')?.remove();
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = text;
    root.appendChild(el);
    setTimeout(() => el.remove(), 2200);
  }

  /**
   * Подсветка кликов мыши (для записи стендов и инструкций).
   */
  function attachClickHighlighter() {
    if (state.clickListenerAttached) return;
    state.clickListenerAttached = true;
    document.addEventListener(
      'mousedown',
      (e) => {
        if (!state.isRecording || !state.highlightClicks) return;
        const root = ensureShadowHost();
        const ring = document.createElement('div');
        ring.className = 'click-ring';
        ring.style.left = `${e.clientX}px`;
        ring.style.top = `${e.clientY}px`;
        root.appendChild(ring);
        setTimeout(() => ring.remove(), 460);
      },
      true
    );
  }

  function startWatcherLoop() {
    if (state.pollTimer) return;
    state.platform = detectPlatform();
    let endedChecks = 0;

    state.pollTimer = setInterval(() => {
      state.platform = detectPlatform();
      const inMeeting = isInActiveMeeting(state.platform);

      if (inMeeting && !state.wasInMeeting) {
        state.wasInMeeting = true;
        state.initialMeetingPath = location.pathname;
        state.meetingEndedSent = false;
        endedChecks = 0;
        chrome.runtime.sendMessage({ type: 'MEETING_DETECTED', platform: state.platform }).catch(() => {});
        if (!state.isRecording) showMeetingBanner();
      }

      if (state.isRecording) {
        pollJitsiData();
        // Во время записи проверяем ТОЛЬКО стопроцентные признаки завершения встречи
        if (isMeetingDefinitelyEnded(state.platform)) {
          endedChecks++;
          if (endedChecks >= 2 && !state.meetingEndedSent) {
            state.wasInMeeting = false;
            state.meetingEndedSent = true;
            chrome.runtime.sendMessage({ type: 'MEETING_ENDED', reason: 'meeting_ui_closed' }).catch(() => {});
          }
        } else {
          endedChecks = 0;
        }
      } else if (!inMeeting && state.wasInMeeting) {
        state.wasInMeeting = false;
        removeMeetingBanner();
      }
    }, 2000);
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message) return false;

    if (message.type === 'CONTENT_INIT') {
      state.showMeetingBanner = Boolean(message.showMeetingBanner);
      state.remindAgainAfterSec = Number(message.remindAgainAfterSec || 60);
      state.jitsiTrackerEnabled = Boolean(message.jitsiTrackerEnabled);
      state.highlightClicks = Boolean(message.highlightClicks);
      state.isRecording = Boolean(message.isRecording);
      if (message.recordingStartMs) {
        state.recordingStartMs = Number(message.recordingStartMs);
      }
      if (state.isRecording) {
        removeMeetingBanner();
      } else if (isInActiveMeeting(detectPlatform())) {
        state.wasInMeeting = true;
        showMeetingBanner();
      }
      sendResponse({ ok: true, platform: detectPlatform() });
      return true;
    }

    if (message.type === 'CONTENT_RECORDING_STARTED') {
      state.isRecording = true;
      state.recordingStartMs = Date.now();
      state.initialMeetingPath = location.pathname;
      state.meetingEndedSent = false;
      state.highlightClicks = Boolean(message.highlightClicks);
      state.jitsiTrackerEnabled = Boolean(message.jitsiTrackerEnabled);
      state.participants.clear();
      state.speakerLog = [];
      state.lastSpeaker = '';
      state.chatMessages.clear();
      removeMeetingBanner();
      sendResponse({ ok: true });
      return true;
    }

    if (message.type === 'CONTENT_RECORDING_STOPPED') {
      state.isRecording = false;
      const summary = {
        platform: state.platform,
        participants: Array.from(state.participants),
        speakerLog: state.speakerLog.slice(),
        chatMessages: Array.from(state.chatMessages.values())
      };
      sendResponse({ ok: true, summary });
      return true;
    }

    if (message.type === 'CONTENT_SHOW_TOAST') {
      showToast(message.text || '');
      sendResponse({ ok: true });
      return true;
    }

    return false;
  });

  function cleanName(raw) {
    const text = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!text || text.length > 80) return '';
    if (/^(вы|me|fellow jitster)$/i.test(text)) return text;
    return text;
  }

  function formatSec(total) {
    const m = Math.floor(total / 60);
    const s = total % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  }

  attachHangupDetector();
  attachClickHighlighter();
  startWatcherLoop();
})();
