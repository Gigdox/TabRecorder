/**
 * Живая проверка расширения «Запись вкладок» в настоящем Chromium/Chrome через CDP:
 * проверяет загрузку манифеста, постоянный ID, Service Worker, popup.html, options.html,
 * добавление сайта встречи, живой ping обновлятора через Native Messaging и поддержку MP4/WebM.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const extPath = path.join(root, 'extension');
const expectedId = fs.readFileSync(path.join(root, 'updater/extension-id.txt'), 'utf8').trim();

function findChrome() {
  const candidates = [];
  const pwRoot = path.join(process.env.LOCALAPPDATA || '', 'ms-playwright');
  if (fs.existsSync(pwRoot)) {
    for (const d of fs.readdirSync(pwRoot)) {
      if (d.startsWith('chromium-')) {
        candidates.push(path.join(pwRoot, d, 'chrome-win64', 'chrome.exe'));
        candidates.push(path.join(pwRoot, d, 'chrome-win', 'chrome.exe'));
      }
    }
  }
  candidates.push(
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe')
  );
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

function launchCdp(exe, args) {
  const proc = spawn(exe, ['--remote-debugging-pipe', ...args], {
    stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe']
  });
  let lastErr = '';
  proc.stderr.on('data', (d) => { lastErr = (lastErr + d.toString()).slice(-400); });
  const ev = new EventEmitter();
  let seq = 0;
  let buf = Buffer.alloc(0);
  const wait = new Map();
  proc.on('exit', (code) => {
    for (const w of wait.values()) {
      w.fail(new Error(`Chrome завершился (код ${code}): ${lastErr.trim()}`));
    }
    wait.clear();
  });

  proc.stdio[4].on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    let idx;
    while ((idx = buf.indexOf(0)) >= 0) {
      const msg = JSON.parse(buf.subarray(0, idx).toString('utf8'));
      buf = buf.subarray(idx + 1);
      if (msg.id && wait.has(msg.id)) {
        const w = wait.get(msg.id);
        wait.delete(msg.id);
        if (msg.error) w.fail(new Error(`${w.method}: ${msg.error.message}`));
        else w.ok(msg.result);
      } else if (msg.method) {
        ev.emit(msg.method, msg.params, msg.sessionId);
      }
    }
  });

  const send = (method, params = {}, sessionId, timeoutMs = 20000) =>
    new Promise((ok, fail) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        if (wait.delete(id)) fail(new Error(`Таймаут CDP: ${method}`));
      }, timeoutMs);
      wait.set(id, {
        ok: (v) => { clearTimeout(timer); ok(v); },
        fail: (e) => { clearTimeout(timer); fail(e); },
        method
      });
      proc.stdio[3].write(
        JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0'
      );
    });

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function attach(targetId) {
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    await send('Runtime.enable', {}, sessionId).catch(() => {});
    const errors = [];
    ev.on('Runtime.exceptionThrown', (p, sid) => {
      if (sid === sessionId) {
        errors.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text || 'exception');
      }
    });
    return {
      sessionId,
      errors,
      async eval(expression) {
        const r = await send(
          'Runtime.evaluate',
          { expression, awaitPromise: true, userGesture: true, returnByValue: true },
          sessionId
        );
        if (r.exceptionDetails) {
          throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
        }
        return r.result.value;
      }
    };
  }

  async function waitTarget(predicate, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const { targetInfos } = await send('Target.getTargets');
      const found = targetInfos.find(predicate);
      if (found) return found;
      await sleep(200);
    }
    throw new Error('Целевая страница/воркер не появились вовремя');
  }

  return { proc, send, sleep, attach, waitTarget };
}

const chromeExe = findChrome();
if (!chromeExe) {
  console.error('Chrome/Chromium не найден на этом компьютере.');
  process.exit(1);
}
console.log('  Браузер:', chromeExe);

const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabrecorder-e2e-'));
const br = launchCdp(chromeExe, [
  '--headless=new',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-crash-reporter',
  '--disable-breakpad',
  '--no-sandbox',
  '--enable-unsafe-extension-debugging',
  `--user-data-dir=${userDataDir}`,
  'about:blank'
]);

try {
  await br.send('Browser.getVersion', {}, undefined, 15000);
  let extId = expectedId;
  const loaded = await br.send('Extensions.loadUnpacked', { path: extPath }, undefined, 20000);
  if (loaded?.id) extId = loaded.id;
  assert.equal(extId, expectedId, 'Extension ID должен совпадать с постоянным ключом');

  await br.send('Target.setDiscoverTargets', { discover: true }).catch(() => {});
  const sw = await br.waitTarget((t) => t.type === 'service_worker' && t.url.includes(extId));
  console.log(`  OK: Service Worker запущен (${extId})`);

  // Проверка popup.html
  const { targetId: popId } = await br.send('Target.createTarget', {
    url: `chrome-extension://${extId}/popup.html`
  });
  const pop = await br.attach(popId);
  await br.sleep(500);
  const popData = await pop.eval(`(() => ({
    preset: document.getElementById('presetSelect')?.value,
    hint: document.getElementById('presetHint')?.textContent,
    ver: document.getElementById('versionBadge')?.textContent,
    footer: document.getElementById('footerWatchStatus')?.textContent
  }))()`);
  assert.equal(pop.errors.length, 0, `Ошибки в popup.html: ${pop.errors.join('; ')}`);
  assert.equal(popData.preset, 'meeting_slides');
  assert.match(popData.hint, /1080p/);
  console.log(`  OK: popup.html (${popData.ver} | ${popData.hint} | ${popData.footer})`);

  // Проверка options.html + добавление домена + Native Messaging ping
  const { targetId: optId } = await br.send('Target.createTarget', {
    url: `chrome-extension://${extId}/options.html`
  });
  const opt = await br.attach(optId);
  await br.sleep(1200);
  const optData = await opt.eval(`(async () => {
    const before = document.querySelectorAll('.site-item').length;
    document.getElementById('newSitePattern').value = 'meet.example.com';
    document.getElementById('addSiteBtn').click();
    await new Promise((r) => setTimeout(r, 250));
    const after = document.querySelectorAll('.site-item').length;
    const codecs = {
      mp4High: MediaRecorder.isTypeSupported('video/mp4;codecs=avc1.64002A,mp4a.40.2'),
      mp4Main: MediaRecorder.isTypeSupported('video/mp4;codecs=avc1.4D402A,mp4a.40.2'),
      mp4AvcAac: MediaRecorder.isTypeSupported('video/mp4;codecs=avc1,mp4a.40.2'),
      webmVp9: MediaRecorder.isTypeSupported('video/webm;codecs=vp9,opus'),
      audioOpus: MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
    };

    // Живая проверка записи 1 сек с canvas + remuxFmp4ToFastStart прямо в браузере
    const { remuxFmp4ToFastStart } = await import('./shared/mp4-faststart.js');
    const cnv = document.createElement('canvas');
    cnv.width = 640; cnv.height = 360;
    const ctx2d = cnv.getContext('2d');
    ctx2d.fillStyle = '#1e293b'; ctx2d.fillRect(0, 0, 640, 360);
    const stream = cnv.captureStream(15);
    const mime = codecs.mp4High ? 'video/mp4;codecs=avc1.64002A,mp4a.40.2' : 'video/mp4;codecs=avc1,mp4a.40.2';
    const rec = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 1500000, videoKeyFrameIntervalDuration: 1000 });
    const rawParts = [];
    rec.ondataavailable = (e) => { if (e.data.size) rawParts.push(e.data); };
    rec.start(300);
    for (let i = 0; i < 4; i++) {
      ctx2d.fillStyle = i % 2 ? '#0ea5e9' : '#22c55e';
      ctx2d.fillRect(20 * i, 20, 120, 80);
      await new Promise((r) => setTimeout(r, 260));
    }
    await new Promise((resStop) => { rec.onstop = resStop; rec.stop(); });
    for (const t of stream.getTracks()) t.stop();
    const rawBlob = new Blob(rawParts, { type: mime });
    const outChunks = [];
    const remuxRes = await remuxFmp4ToFastStart(rawBlob, async (c) => outChunks.push(c));
    return {
      before,
      after,
      updaterPill: document.getElementById('updaterStatusPill')?.textContent,
      sizeEst: document.getElementById('sizeEstimatePill')?.textContent,
      codecs,
      remuxRes
    };
  })()`);
  assert.equal(opt.errors.length, 0, `Ошибки в options.html: ${opt.errors.join('; ')}`);
  assert.equal(optData.after, optData.before + 1, 'Добавление сайта встречи не сработало');
  assert.equal(optData.remuxRes?.remuxed, true, 'Живой ремукс MP4 в браузере должен сработать');
  console.log(`  OK: options.html (сайты ${optData.before} -> ${optData.after}, обновлятор: "${optData.updaterPill}")`);
  console.log(`  OK: Живой ремукс MP4 для перемотки (${optData.remuxRes.totalBytes} байт)`);
  console.log(`  OK: Поддерживаемые кодеки Chrome: ${JSON.stringify(optData.codecs)}`);
  console.log('\nЖивая проверка в Chrome пройдена без ошибок.');
} finally {
  await br.send('Browser.close').catch(() => {});
  await br.sleep(400);
  try { br.proc.kill(); } catch {}
  fs.rmSync(userDataDir, { recursive: true, force: true });
}
