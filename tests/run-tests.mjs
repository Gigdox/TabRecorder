/**
 * Автотесты расширения «Запись вкладок»:
 * 1. Манифест, постоянный ID и существование всех ресурсов.
 * 2. Модульные тесты конфигурации, пресетов, сопоставления сайтов и имён файлов.
 * 3. Интеграционный тест Native Messaging Host (протокол Chrome 4-byte length + UTF-8 JSON).
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_MEETING_SITES,
  DEFAULT_SETTINGS,
  EXTENSION_VERSION,
  buildSafeFilename,
  estimateHourlySize,
  formatDuration,
  isNewerVersion,
  matchMeetingSite,
  resolveCaptureProfile
} from '../extension/shared/config.js';
import { remuxFmp4ToFastStart } from '../extension/shared/mp4-faststart.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const extDir = path.join(root, 'extension');

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`  OK: ${name}`);
}

console.log('1. Проверка манифеста и ресурсов');

test('manifest.json валиден и версия совпадает с config.js', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.version, EXTENSION_VERSION);
  assert.ok(manifest.key && manifest.key.length > 100);

  // Вычисляем Extension ID из RSA public key и сверяем с updater/extension-id.txt
  const der = Buffer.from(manifest.key, 'base64');
  const hash = crypto.createHash('sha256').update(der).digest();
  const alphabet = 'abcdefghijklmnop';
  let computedId = '';
  for (let i = 0; i < 16; i++) {
    computedId += alphabet[(hash[i] >> 4) & 0xf] + alphabet[hash[i] & 0xf];
  }
  const savedId = fs.readFileSync(path.join(root, 'updater/extension-id.txt'), 'utf8').trim();
  assert.equal(computedId, savedId);

  // Проверяем наличие всех объявленных файлов
  for (const rel of [
    manifest.background.service_worker,
    manifest.action.default_popup,
    manifest.options_page,
    ...Object.values(manifest.icons),
    'offscreen.html',
    'offscreen.js',
    'content-meeting.js',
    'permission.html',
    'permission.js'
  ]) {
    assert.ok(fs.existsSync(path.join(extDir, rel)), `Не найден файл ${rel}`);
  }
});

test('все .cmd батники сохранены строго с Windows CRLF переводами строк', () => {
  for (const rel of ['Установить.cmd', 'updater/host.cmd']) {
    const raw = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.ok(raw.includes('\r\n'), `${rel} должен содержать CRLF`);
    const loneLf = raw.replace(/\r\n/g, '').includes('\n');
    assert.equal(loneLf, false, `${rel} содержит одиночные LF, которые ломают cmd.exe`);
  }
});

console.log('2. Проверка логики настроек, пресетов и сопоставления сайтов');

test('пресет по умолчанию даёт 1080p 15 к/с с приоритетом резкости букв', () => {
  const p = resolveCaptureProfile(DEFAULT_SETTINGS);
  assert.equal(p.mode, 'video');
  assert.equal(p.contentHint, 'detail');
  assert.equal(p.width, 1920);
  assert.equal(p.height, 1080);
  assert.equal(p.fps, 15);
  const est = estimateHourlySize(DEFAULT_SETTINGS);
  assert.match(est, /около \d+ МБ\/ч/);
});

test('ручные настройки корректно ограничиваются и применяются', () => {
  const p = resolveCaptureProfile({
    preset: 'custom',
    customWidth: 1280,
    customHeight: 720,
    customFps: 15,
    customVideoKbps: 600,
    customAudioKbps: 64
  });
  assert.equal(p.width, 1280);
  assert.equal(p.fps, 15);
  assert.equal(p.videoBitsPerSecond, 600_000);
});

test('детектор сайтов встреч находит корпоративный Jitsi, Zoom и Телемост', () => {
  assert.ok(matchMeetingSite('https://jitsi.company.example/Standup', DEFAULT_MEETING_SITES));
  assert.ok(matchMeetingSite('https://meet.jit.si/standup', DEFAULT_MEETING_SITES));
  assert.ok(matchMeetingSite('https://us05web.zoom.us/wc/12345/join', DEFAULT_MEETING_SITES));
  assert.ok(matchMeetingSite('https://telemost.yandex.ru/j/999', DEFAULT_MEETING_SITES));
  assert.equal(matchMeetingSite('https://wiki.company.example/pages/viewpage.action', DEFAULT_MEETING_SITES), null);
  assert.equal(matchMeetingSite('chrome://extensions', DEFAULT_MEETING_SITES), null);
});

test('безопасное имя файла чистит запрещённые символы Windows', () => {
  const name = buildSafeFilename({
    template: '{date}_{time}_{title}',
    title: 'Команда: Jitsi / Встреча * 2026?',
    date: new Date(2026, 11, 3, 14, 5),
    extension: 'mp4'
  });
  assert.equal(name, '2026-12-03_14-05_Команда Jitsi Встреча 2026.mp4');
  assert.equal(formatDuration(3665), '01:01:05');
  assert.equal(formatDuration(75), '01:15');
  assert.equal(isNewerVersion('1.0.4', '1.0.3'), true);
  assert.equal(isNewerVersion('1.10.0', '1.2.9'), true);
  assert.equal(isNewerVersion('1.0.4', '1.0.4'), false);
  assert.equal(isNewerVersion('1.0.2', '1.0.4'), false);
});

console.log('3. Проверка Native Messaging Host (протокол Chrome)');

test('host.cmd отвечает на ping валидным Native Messaging JSON', () => {
  const reqText = JSON.stringify({ action: 'ping' });
  const reqBytes = Buffer.from(reqText, 'utf8');
  const header = Buffer.alloc(4);
  header.writeInt32LE(reqBytes.length, 0);
  const stdinBuf = Buffer.concat([header, reqBytes]);

  const res = spawnSync('cmd.exe', ['/c', path.join(root, 'updater/host.cmd')], {
    input: stdinBuf,
    timeout: 15000
  });
  assert.equal(res.status, 0, `Код выхода ${res.status}: ${res.stderr?.toString('utf8')}`);
  assert.ok(res.stdout.length > 4, 'Пустой ответ от host.cmd');
  const len = res.stdout.readInt32LE(0);
  const payload = JSON.parse(res.stdout.subarray(4, 4 + len).toString('utf8'));
  assert.equal(payload.ok, true);
  assert.equal(payload.alive, true);
  assert.equal(payload.version, EXTENSION_VERSION);
});

await (async () => {
  const chunks = [];
  const tinyBlob = new Blob([new Uint8Array(128)]);
  const res = await remuxFmp4ToFastStart(tinyBlob, async (c) => chunks.push(c));
  assert.equal(res.remuxed, false);
  passed++;
  console.log('  OK: mp4-faststart безопасно пропускает не-fMP4 файлы');
})();

console.log(`\nВсе тесты пройдены (${passed}/${passed}).`);
