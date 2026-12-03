/**
 * Одноразовая страница запроса разрешения на микрофон (требование Chrome MV3 для offscreen).
 */
const grantBtn = document.getElementById('grantBtn');
const statusEl = document.getElementById('status');

async function requestMicAccess() {
  grantBtn.disabled = true;
  statusEl.className = 'status';
  statusEl.textContent = 'Ждём подтверждения в окне Chrome...';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    for (const track of stream.getTracks()) track.stop();
    statusEl.className = 'status ok';
    statusEl.textContent = 'Готово! Доступ выдан, возвращаемся к записи.';
    chrome.runtime.sendMessage({ type: 'MIC_PERMISSION_GRANTED' }).catch(() => {});
    setTimeout(() => window.close(), 900);
  } catch (err) {
    grantBtn.disabled = false;
    statusEl.className = 'status err';
    statusEl.textContent = `Не удалось получить доступ: ${err.message || err.name}. Проверьте значок микрофона в адресной строке.`;
  }
}

grantBtn.addEventListener('click', requestMicAccess);

// Пробуем сразу, если открыто напрямую из сценария старта записи
const params = new URLSearchParams(location.search);
if (params.get('auto') === '1') {
  requestMicAccess();
}
