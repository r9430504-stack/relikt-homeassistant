#!/usr/bin/env node
// Дополнение Relikt для Home Assistant: наш агент (agent/core.js) внутри контейнера.
// Сервер с Home Assistant становится ещё одним устройством-хранилищем в облаке Relikt.
//
// Настройки берутся из /data/options.json (их задают в интерфейсе Home Assistant).
// Два маленьких веб-сервера:
//   • 8099 — страница дополнения внутри Home Assistant (ingress, за входом в HA):
//     состояние, код подключения и кнопка «Подключить»;
//   • 8765 — состояние для интеграции Relikt (только чтение, без кодов и ссылок входа).
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Agent } from '../../../agent/core.js';

const VERSION = '0.1.0';
const OPTIONS = process.env.OPTIONS_FILE || '/data/options.json';
const DATA = process.env.ADDON_DATA || '/data';
const INGRESS_PORT = Number(process.env.INGRESS_PORT || 8099);
const STATE_PORT = Number(process.env.STATE_PORT || 8765);
const ALLOWED = /^\/(media|share)\/.+/;

const log = (...a) => console.log(new Date().toLocaleTimeString('ru'), ...a);
const fmt = (b) => (b >= 1024 ** 3 ? (b / 1024 ** 3).toFixed(1) + ' ГБ' : (b / 1024 ** 2).toFixed(0) + ' МБ');

function readOptions() {
  let o = {};
  try { o = JSON.parse(fs.readFileSync(OPTIONS, 'utf8')); } catch (e) { log('Не удалось прочитать настройки, беру стандартные:', e.message); }
  const folders = (Array.isArray(o.folders) ? o.folders : ['/media/relikt'])
    .map((f) => path.resolve(String(f)))
    .filter((f) => (process.env.ADDON_ANY_FOLDER === '1' || ALLOWED.test(f)) || (log(`Папка ${f} пропущена: можно только внутри /media или /share`), false));
  return {
    server: String(o.server || 'https://relikt.pro').replace(/\/+$/, ''),
    name: String(o.name || 'Home Assistant').slice(0, 60),
    folders: folders.length ? folders : ['/media/relikt'],
  };
}

const opts = readOptions();
// Подпись устройства «Home Assistant» задаётся в Dockerfile (DRAWER_PLATFORM): агент читает её при загрузке модуля

const agent = new Agent({
  home: path.join(DATA, 'agent'),
  server: opts.server,
  name: opts.name,
  autoAddDrives: false,
  defaultFolder: false,
});
// Папки самого Home Assistant (конфигурация, секреты) никому не показываем
agent.setOption('shareFiles', false);
agent.setOption('keepAwake', false);
agent.setOption('autoAddDrives', false);

// Папки из настроек: добавляем новые, убираем те, что из настроек удалили
const wanted = new Set();
for (const dir of opts.folders) {
  fs.mkdirSync(dir, { recursive: true });
  await agent.addFolder(dir);
  wanted.add(dir);
}
for (const r of [...agent.config.roots]) if (r.kind === 'folder' && !wanted.has(r.path)) agent.removeRoot(r.id);

agent.on('link', ({ code }) => log(`Подключите сервер к облаку: откройте вкладку Relikt в Home Assistant. Код: ${code}`));
agent.on('linked', (d) => log(`✓ Сервер «${d.name}» добавлен в облако`));
agent.on('online', () => {
  const st = agent.state();
  log(`✓ на связи с облаком, отдаю ${fmt(st.free)}`);
});
agent.on('offline', () => log('нет связи с сервером, переподключаюсь…'));
agent.on('stored', ({ size, root }) => log(`↓ сохранён файл ${fmt(size)} в «${root}»`));
agent.on('removed', () => log('Сервер убрали из облака — жду нового подключения'));
agent.on('elsewhere', () => { log('Это же устройство запущено в другом месте — выхожу.'); process.exit(0); });
agent.on('error', (e) => log('✗', e.message));

// Состояние без секретов: его видит любой в локальной сети
export function publicState(st) {
  const files = st.roots.reduce((s, r) => s + (r.files || 0), 0);
  return {
    name: st.name,
    version: VERSION,
    linked: !!st.linked,
    online: !!st.online,
    total: st.total,
    free: st.free,
    used: st.used,
    files,
    roots: st.roots.filter((r) => r.enabled).map((r) => ({ id: r.id, label: r.label, online: r.online, total: r.total, free: r.free, bytes: r.bytes, files: r.files })),
  };
}

function json(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

const stateServer = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url.split('?')[0] === '/api/state') return json(res, 200, publicState(agent.state()));
  json(res, 404, { error: 'not found' });
});

const PAGE = fs.readFileSync(new URL('./page.html', import.meta.url), 'utf8');
const ingress = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  // Ingress пускает только с адреса Supervisor; на всякий случай не отвечаем никому другому
  const from = req.socket.remoteAddress || '';
  if (process.env.ADDON_OPEN_INGRESS !== '1' && !/^(::ffff:)?172\.30\.32\.2$|^(::ffff:)?127\.0\.0\.1$|^::1$/.test(from)) return json(res, 403, { error: 'forbidden' });
  if (req.method === 'GET' && (url === '/' || url === '')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    return res.end(PAGE);
  }
  if (req.method === 'GET' && url === '/state') {
    const st = agent.state();
    return json(res, 200, { ...publicState(st), link: st.link, linkError: st.linkError, server: st.server });
  }
  json(res, 404, { error: 'not found' });
});

stateServer.listen(STATE_PORT, () => log(`Состояние для интеграции: порт ${STATE_PORT}`));
ingress.listen(INGRESS_PORT, () => log(`Страница дополнения: порт ${INGRESS_PORT}`));

const stop = () => { agent.stop(); stateServer.close(); ingress.close(); process.exit(0); };
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

log(`Relikt ${VERSION} для Home Assistant: сервер ${opts.server}, папки: ${opts.folders.join(', ')}`);
await agent.start();
