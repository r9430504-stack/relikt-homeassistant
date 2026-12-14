// «Мозг» программы для компьютера. Им пользуются и приложение в трее (desktop/),
// и консольная версия (agent/index.js).
//
// Что делает:
//  • подключает компьютер к облаку по коду (как вход на телевизоре);
//  • держит постоянную связь с сервером и по его команде принимает, отдаёт и удаляет файлы;
//  • следит за дисками и флэшками: вставили — можно добавить, вынули — облако узнаёт об этом.
//
// Где лежат файлы: на каждом выбранном диске/флэшке папка «Relikt», в ней файлы под номерами.
// В этой же папке лежит метка .drawer-drive.json — по ней флэшка узнаётся, даже если
// поменялась её буква (Windows) или имя.
import { EventEmitter } from 'node:events';
import os from 'node:os';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { execFileSync, execFile } from 'node:child_process';
import { listVolumes } from './drives.js';
import { encryptor, decryptRange, inspect, hideDir, lock, unlock, HDR } from './vault.js';

// Понятное имя компьютера: «MacBook Pro (Radik)», а не «mac.lan»
export function computerName() {
  try {
    if (process.platform === 'darwin') return execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8' }).trim();
    if (process.platform === 'win32' && process.env.COMPUTERNAME) return process.env.COMPUTERNAME;
  } catch {}
  return os.hostname().replace(/\.(local|lan|home|localdomain)$/i, '');
}

const ID_RE = /^[\w-]{8,64}$/;
const DATA_DIR = 'Relikt';
// Раньше приложение называлось «Ящик» — флэшки со старой папкой продолжают работать
const OLD_DATA_DIRS = ['Облако', 'Ящик'];
const MARKER = '.drawer-drive.json';
const FAKE = !!process.env.DRAWER_FAKE_DRIVES;
const GB = 1024 ** 3;
// Обычные папки компьютера, которые можно смотреть удалённо (только чтение)
const HOME_FOLDERS = process.platform === 'darwin'
  ? [['Desktop', 'Рабочий стол'], ['Documents', 'Документы'], ['Downloads', 'Загрузки'], ['Pictures', 'Изображения'], ['Movies', 'Фильмы'], ['Music', 'Музыка']]
  : [['Desktop', 'Рабочий стол'], ['Documents', 'Документы'], ['Downloads', 'Загрузки'], ['Pictures', 'Изображения'], ['Videos', 'Видео'], ['Music', 'Музыка']];
function defaultShares() {
  const base = process.env.DRAWER_SHARE_HOME || os.homedir();
  return HOME_FOLDERS.map(([dir, label]) => ({ id: dir.toLowerCase(), label, path: path.join(base, dir) })).filter((x) => fs.existsSync(x.path));
}
const LIST_MAX = 3000;

// Виртуальные флэшки (только Mac): файл-образ, который система подключает как обычную флэшку
export const CAN_VIRTUAL = process.platform === 'darwin';
const VDIR = () => process.env.DRAWER_VDRIVE_DIR || path.join(os.homedir(), 'Relikt-флэшки');
const hdiutil = (args) => new Promise((resolve, reject) =>
  execFile('hdiutil', args, { encoding: 'utf8', timeout: 60000 }, (e, out, err) => (e ? reject(new Error((err || e.message).trim())) : resolve(out))));
// сколько можно отдать под виртуальную флэшку, не трогая запас для самого компьютера
async function hostRoom() {
  const s = await fsp.statfs(os.homedir());
  return Math.max(0, s.bavail * s.bsize - systemReserve(s.blocks * s.bsize));
}
// Сколько объектов в папке (без скрытых) — как «12 объектов» в Finder. Вес папки не считаем: это долго.
const countItems = (dir) => fsp.readdir(dir).then((l) => l.filter((n) => !n.startsWith('.') && !/^(Thumbs\.db|desktop\.ini)$/i.test(n)).length).catch(() => null);

const PLATFORM = process.env.DRAWER_PLATFORM || { darwin: 'macOS', win32: 'Windows', linux: 'Linux' }[process.platform] || process.platform;

// На системном диске оставляем запас, чтобы компьютер не остался без места
const systemReserve = (total) => Math.min(30 * GB, Math.max(5 * GB, total * 0.1));

const DONE_PAGE = `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Relikt</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#121318;color:#ecedf3;font:16px -apple-system,Segoe UI,Roboto,sans-serif;text-align:center}
.c{width:72px;height:72px;border-radius:50%;background:#133525;color:#17a364;display:grid;place-items:center;font-size:40px;margin:0 auto 12px}p{color:#a6a8b8}</style></head>
<body><div><div class="c">✓</div><h1>Готово!</h1><p>Компьютер подключён к вашему Relikt.<br>Вернитесь в приложение — оно уже открылось.</p><p><small>Эту вкладку можно закрыть.</small></p></div>
<script>setTimeout(function(){window.close()},1500)</script></body></html>`;

// На месте папки «Relikt» иногда оказывается файл с тем же именем (например, флэшку вынули во время записи
// или отформатировали) — тогда папку не создать. Пустой файл убираем, непустой — переименовываем, ничего не теряя.
async function clearFileInTheWay(dir) {
  const st = await fsp.lstat(dir).catch(() => null);
  if (!st || st.isDirectory()) return;
  if (st.size === 0) { await unlock(dir).catch(() => {}); await fsp.rm(dir, { force: true }); return; }
  let k = 1;
  while (fs.existsSync(`${dir} (файл ${k})`)) k++;
  await fsp.rename(dir, `${dir} (файл ${k})`);
}

export class Agent extends EventEmitter {
  // loginMode: 'browser' — вход через браузер (приложение для компьютера), 'code' — по коду (сервер без экрана)
  constructor({ home, server, name, autoAddDrives = false, defaultFolder = true, loginMode = 'code' }) {
    super();
    this.loginMode = loginMode;
    this.home = home;
    this.file = path.join(home, 'config.json');
    fs.mkdirSync(home, { recursive: true });
    this.config = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8')) : {};
    this.config.server = (server || this.config.server || '').replace(/\/+$/, '');
    this.config.name ??= name || computerName();
    this.config.roots ??= defaultFolder ? [{ id: 'folder-home', kind: 'folder', label: 'Этот компьютер', path: process.env.DRAWER_DEFAULT_FOLDER || path.join(os.homedir(), DATA_DIR), enabled: true }] : [];
    this.config.autoAddDrives ??= autoAddDrives;
    // «Мои файлы»: папки компьютера, которые можно листать и открывать с других устройств
    this.config.shareFiles ??= true;
    // не давать компьютеру засыпать сам по себе, пока Relikt работает (экран может гаснуть)
    this.config.keepAwake ??= true;
    // можно ли с других устройств сохранять изменения в обычных файлах компьютера (по умолчанию — только смотреть)
    this.config.shareEdit ??= process.env.DRAWER_SHARE_EDIT === '1';
    this.config.shares ??= defaultShares();
    this.save();

    this.live = new Map(); // id → { dir, total, free, online }
    this.candidates = []; // вставленные диски, которые ещё не в облаке
    this.indexFile = path.join(home, 'index.json');
    // fileId → { rootId, size }; сохраняется на диск, чтобы помнить файлы на вынутых флэшках
    this.index = new Map(fs.existsSync(this.indexFile) ? Object.entries(JSON.parse(fs.readFileSync(this.indexFile, 'utf8'))) : []);
    this.link = null; // { code, url } пока ждём подтверждения (вход по коду)
    this.loginUrl = null; // адрес входа через браузер
    this.loginServer = null;
    this.online = false;
    this.ws = null;
    this.retry = 1000;
    this.stopped = false;
  }

  save() {
    fs.writeFileSync(this.file, JSON.stringify(this.config, null, 2));
  }

  saveIndex() {
    clearTimeout(this.indexTimer);
    this.indexTimer = setTimeout(() => {
      fsp.writeFile(this.indexFile, JSON.stringify(Object.fromEntries(this.index))).catch(() => {});
    }, 1500);
  }

  get linked() {
    return !!this.config.deviceToken;
  }

  // ---------- запуск ----------

  async start() {
    await this.mountVirtual();
    await this.scanDrives();
    this.watchTimer = setInterval(() => this.scanDrives().catch(() => {}), 5000);
    this.statsTimer = setInterval(() => this.sendStats(), 30000);
    if (this.linked) this.connect();
    else if (this.loginMode === 'browser') this.login();
    else this.linkWithRetry();
  }

  // Если сервер недоступен (нет интернета) — повторяем каждые 5 секунд
  linkWithRetry() {
    this.startLink().catch((e) => {
      this.linkError = e.message;
      this.emitStatus();
      if (!this.stopped) this.pollTimer = setTimeout(() => this.linkWithRetry(), 5000);
    });
  }

  stop() {
    this.stopped = true;
    this.loginServer?.close();
    clearInterval(this.watchTimer);
    clearInterval(this.statsTimer);
    clearTimeout(this.pollTimer);
    this.ws?.close();
  }

  // ---------- подключение к облаку по коду ----------

  async startLink() {
    clearTimeout(this.pollTimer);
    const r = await fetch(this.config.server + '/api/link/start', {
      method: 'POST',
      headers: { 'X-Drawer': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: this.config.name, kind: 'computer', platform: PLATFORM }),
    });
    if (!r.ok) throw new Error('Сервер не отвечает (' + r.status + ')');
    const { code, pollToken } = await r.json();
    this.link = { code, url: `${this.config.server}/link?code=${code}` };
    this.linkError = null;
    this.emit('link', this.link);
    this.emitStatus();
    const poll = async () => {
      if (this.stopped) return;
      try {
        const p = await fetch(`${this.config.server}/api/link/poll?t=${pollToken}`);
        if (p.status === 410) return this.linkWithRetry(); // код устарел — берём новый
        const d = await p.json();
        if (d.status === 'approved') {
          this.config.deviceToken = d.deviceToken;
          this.config.deviceId = d.deviceId;
          this.config.name = d.name;
          this.save();
          this.link = null;
          this.emit('linked', d);
          this.connect();
          return;
        }
      } catch {}
      this.pollTimer = setTimeout(poll, 2000);
    };
    this.pollTimer = setTimeout(poll, 2000);
  }

  unlink() {
    delete this.config.deviceToken;
    delete this.config.deviceId;
    this.save();
    this.ws?.close();
    this.online = false;
    if (this.loginMode === 'browser') this.login();
    else this.linkWithRetry();
  }

  // ---------- вход через браузер (без кодов) ----------
  // Программа ждёт на своём компьютере (127.0.0.1) и открывает в браузере страницу входа.
  // После входа через Google сайт сам отправляет браузер обратно в программу — с ключом устройства.
  // Ключ попадает только на этот же компьютер, поэтому подтверждать кодом не нужно.
  async login() {
    this.loginServer?.close();
    const state = crypto.randomBytes(16).toString('hex');
    const srv = http.createServer((req, res) => {
      const u = new URL(req.url, 'http://127.0.0.1');
      const token = u.searchParams.get('token');
      const id = u.searchParams.get('id');
      if (u.pathname !== '/done' || u.searchParams.get('state') !== state || !token || !id) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Not found');
      }
      this.config.deviceToken = token;
      this.config.deviceId = id;
      if (u.searchParams.get('name')) this.config.name = u.searchParams.get('name');
      this.save();
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(DONE_PAGE);
      srv.close();
      this.loginServer = null;
      this.loginUrl = null;
      this.emit('linked', { name: this.config.name, deviceId: id });
      this.connect();
      this.emitStatus();
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    this.loginServer = srv;
    const q = new URLSearchParams({ port: String(srv.address().port), state, name: this.config.name, kind: 'computer', platform: PLATFORM });
    this.loginUrl = `${this.config.server}/app-login?${q}`;
    this.emit('login-url', this.loginUrl);
    this.emitStatus();
    return this.loginUrl;
  }

  // ---------- диски и флэшки ----------

  async readMarker(dir) {
    try {
      return JSON.parse(await fsp.readFile(path.join(dir, MARKER), 'utf8'));
    } catch {
      return null;
    }
  }

  async space(root, dir) {
    if (FAKE && root.kind === 'drive') {
      const mb = Number((await fsp.readFile(path.join(path.dirname(dir), '.fake-capacity'), 'utf8').catch(() => '')).trim());
      if (mb) {
        let used = 0;
        for (const f of this.index.values()) if (f.rootId === root.id) used += f.size;
        return { total: mb * 1048576, free: Math.max(0, mb * 1048576 - used) };
      }
    }
    const s = await fsp.statfs(dir);
    const total = s.blocks * s.bsize;
    const diskFree = s.bavail * s.bsize; // сколько на диске свободно на самом деле
    let free = diskFree;
    if (root.kind === 'folder') free = Math.max(0, free - systemReserve(total));
    // виртуальная флэшка растёт за счёт диска компьютера — не обещаем облаку больше, чем там есть
    if (root.virtual) {
      const room = await hostRoom().catch(() => 0);
      return { total, free: Math.min(free, room), diskFree: Math.min(diskFree, room) };
    }
    return { total, free, diskFree };
  }

  // Пересчитываем, какие диски сейчас подключены (раз в 5 секунд)
  async scanDrives() {
    // Образы дисков: установщики (.dmg) открываются только для чтения — их отсеиваем. Записываемый образ —
    // это «виртуальная флэшка», которую человек сделал сам: её можно добавить. Резервные копии Time Machine — нет.
    const vols = (await listVolumes().catch(() => [])).filter((v) => !v.readOnly && (FAKE || v.kind !== 'image' || !/time machine|^backups of|\.timemachine/i.test(`${v.name} ${v.mount}`)));
    const byId = new Map();
    const fresh = [];
    for (const v of vols) {
      let found = null;
      for (const name of [DATA_DIR, ...OLD_DATA_DIRS]) {
        const dir = path.join(v.mount, name);
        const m = await this.readMarker(dir);
        if (m?.id) { found = { m, dir }; break; }
      }
      if (found) byId.set(found.m.id, { v, dir: found.dir });
      else fresh.push(v);
    }
    let changed = false;

    for (const root of this.config.roots) {
      const prev = this.live.get(root.id);
      let dir = null;
      if (root.kind === 'folder') dir = root.path;
      else if (byId.has(root.id)) {
        dir = byId.get(root.id).dir;
        root.mount = byId.get(root.id).v.mount;
      }
      const online = !!dir && root.enabled && (root.kind === 'drive' || (await fsp.mkdir(dir, { recursive: true }).then(() => true, () => false)));
      if (online && !prev?.online) {
        await this.indexRoot(root, dir);
        changed = true;
        if (prev && root.kind === 'drive') this.emit('drive-back', root);
      }
      if (!online && prev?.online) {
        changed = true;
        if (root.kind === 'drive' && root.enabled) this.emit('drive-gone', root);
      }
      const sp = online ? await this.space(root, dir).catch(() => null) : null;
      this.live.set(root.id, { dir: online ? dir : null, online: online && !!sp, total: sp?.total ?? 0, free: sp?.free ?? 0, diskFree: sp?.diskFree ?? sp?.free ?? 0 });
    }

    // Новые флэшки: диск с меткой от другого облака тоже считаем новым
    const known = new Set(this.config.roots.map((r) => r.id));
    for (const [id, { v }] of byId) if (!known.has(id)) fresh.push({ ...v, markerId: id });
    const prevCand = new Map(this.candidates.map((c) => [c.mount, c]));
    this.candidates = fresh.map((v) => ({ mount: v.mount, label: v.name, kind: v.kind, total: v.totalBytes, free: v.freeBytes, fs: v.fs, markerId: v.markerId || null, foreign: prevCand.get(v.mount)?.foreign || false }));
    for (const c of this.candidates) {
      if (prevCand.has(c.mount) || this.quietMount?.has(c.label)) continue;
      changed = true;
      // на флэшке уже есть метка Relikt — спросим сервер: если она ваша, подключим сами, без вопросов
      if (c.markerId && this.online) { this.send({ type: 'drive-known', id: c.markerId }); continue; }
      // флэшку нельзя записать (защита, нет прав) — сообщаем и спокойно продолжаем проверять остальные диски
      if (this.config.autoAddDrives) await this.addDrive(c.mount).catch((e) => { this.emit('drive-error', { label: c.label, error: e.message }); this.emit('new-drive', c); });
      else this.emit('new-drive', c);
    }
    if (prevCand.size !== this.candidates.length) changed = true;
    if (changed) {
      this.save();
      this.sendStats();
    }
    this.emitStatus();
  }

  async indexRoot(root, dir) {
    for (const [id, f] of this.index) if (f.rootId === root.id) this.index.delete(id);
    await fsp.rm(path.join(dir, '.tmp'), { recursive: true, force: true }).catch(() => {});
    for (const name of await fsp.readdir(dir).catch(() => [])) {
      if (!ID_RE.test(name)) continue;
      const info = await inspect(path.join(dir, name)).catch(() => null);
      if (info) this.index.set(name, { rootId: root.id, size: info.size, enc: info.enc });
    }
    this.saveIndex();
    this.send({ type: 'resync' }); // попросим сервер повторить удаления, которые копились без этого диска
    hideDir(dir); // папку «Relikt» не видно в Finder и Проводнике
    this.reportDrive(root);
    this.encryptAll();
  }

  // ---------- флэшки за аккаунтом: вставили в любой свой компьютер — работает ----------

  // Сообщаем серверу, какие файлы облака лежат на этой флэшке: теперь их отдаёт этот компьютер
  reportDrive(root) {
    if (root.kind !== 'drive' || !this.online) return;
    const ids = [...this.index].filter(([, f]) => f.rootId === root.id).map(([id]) => id);
    this.send({ type: 'drive-register', id: root.id, label: root.label });
    for (let i = 0; i < ids.length || i === 0; i += 2000) this.send({ type: 'drive-files', drive: root.id, ids: ids.slice(i, i + 2000) });
  }

  async onDriveKnown(m) {
    const c = this.candidates.find((x) => x.markerId === m.id);
    if (!c) return;
    if (m.owner === 'me') {
      await this.addDrive(c.mount).catch((e) => this.emit('error', e));
      this.emit('drive-joined', { label: c.label });
    } else if (m.owner === 'other') {
      c.foreign = true; // привязана к другому аккаунту — не предлагаем
      this.emit('drive-foreign', c);
      this.emitStatus();
    } else if (this.config.autoAddDrives) await this.addDrive(c.mount).catch((e) => this.emit('drive-error', { label: c.label, error: e.message }));
    else this.emit('new-drive', c);
  }

  // Сервер говорит: эта флэшка уже принадлежит другому аккаунту
  onDriveDenied(m) {
    const r = this.config.roots.find((x) => x.id === m.id);
    if (!r) return;
    this.emit('drive-foreign', { label: r.label });
    this.removeRoot(r.id);
  }

  // ---------- защита папки: шифрование, скрытие, блокировка ----------

  async removeBlob(file) {
    await unlock(file);
    await fsp.rm(file, { force: true }).catch(() => {});
  }

  onKey(m) {
    const key = Buffer.from(String(m.key || ''), 'base64');
    if (key.length !== 32) return;
    this.key = key; // только в памяти — на диске ключа нет
    this.encryptAll();
  }

  // Файлы, которые лежали до включения шифрования, тихо шифруем по одному
  async encryptAll() {
    if (!this.key || this.encrypting) return;
    this.encrypting = true;
    try {
      for (const [id, f] of [...this.index]) {
        if (f.enc || this.stopped) continue;
        const live = this.live.get(f.rootId);
        if (!live?.online) continue;
        const file = path.join(live.dir, id);
        const tmp = path.join(live.dir, '.tmp', id + '.enc');
        try {
          await fsp.mkdir(path.dirname(tmp), { recursive: true });
          const enc = encryptor(this.key);
          await pipeline(fs.createReadStream(file), enc, fs.createWriteStream(tmp, { flush: true }));
          if (enc.plainBytes() !== f.size || !this.index.has(id)) throw new Error('файл изменился');
          await unlock(file);
          await fsp.rename(tmp, file);
          await lock(file);
          this.index.set(id, { ...f, enc: true });
          this.saveIndex();
        } catch {
          await fsp.rm(tmp, { force: true }).catch(() => {});
        }
      }
    } finally {
      this.encrypting = false;
    }
  }

  async addDrive(mount) {
    // если на флэшке уже есть папка от старой версии — продолжаем пользоваться ею
    let dir = path.join(mount, DATA_DIR);
    for (const name of OLD_DATA_DIRS) {
      if (await this.readMarker(path.join(mount, name))) dir = path.join(mount, name);
    }
    await clearFileInTheWay(dir);
    await fsp.mkdir(dir, { recursive: true });
    let m = await this.readMarker(dir);
    if (!m?.id || this.config.roots.some((r) => r.id === m.id && r.kind !== 'drive')) {
      m = { id: 'drive-' + crypto.randomBytes(6).toString('hex'), created: new Date().toISOString() };
    }
    m.label = path.basename(mount) || mount;
    await fsp.writeFile(path.join(dir, MARKER), JSON.stringify(m, null, 2));
    await fsp.writeFile(path.join(dir, 'ПРОЧТИ МЕНЯ.txt'), 'Здесь лежат файлы вашего Relikt. Они зашифрованы — открыть их можно только через приложение\nили сайт «Relikt». Не удаляйте и не переименовывайте их вручную.\n').catch(() => {});
    const existing = this.config.roots.find((r) => r.id === m.id);
    if (existing) existing.enabled = true;
    else this.config.roots.push({ id: m.id, kind: 'drive', label: m.label, mount, enabled: true });
    this.save();
    this.live.delete(m.id);
    // флэшка регистрируется за аккаунтом один раз — дальше её узнает любой ваш компьютер
    this.send({ type: 'drive-register', id: m.id, label: m.label });
    await this.scanDrives();
    return m.id;
  }

  async addFolder(dir) {
    const id = 'folder-' + crypto.createHash('sha1').update(dir).digest('hex').slice(0, 10);
    if (!this.config.roots.some((r) => r.id === id)) {
      this.config.roots.push({ id, kind: 'folder', label: path.basename(dir) || dir, path: dir, enabled: true });
    }
    this.save();
    await this.scanDrives();
  }

  // Создать виртуальную флэшку одной кнопкой: образ → подключить → добавить в облако
  async createVirtualDrive(gb) {
    if (!CAN_VIRTUAL) throw new Error('Виртуальные флэшки пока есть только на Mac');
    gb = Math.max(1, Math.min(64, Math.floor(Number(gb) || 0)));
    const room = await hostRoom();
    if (gb * GB > room) throw new Error(`На диске компьютера мало места: можно сделать флэшку не больше ${Math.floor(room / GB)} ГБ (Relikt оставляет запас для самого компьютера).`);
    await fsp.mkdir(VDIR(), { recursive: true });
    // имя флэшки в ExFAT — не длиннее 11 букв, поэтому в Finder она «Флэшка-1», а в Relikt — «Виртуальная флэшка 1»
    let n = 1;
    const vol = (k) => `Флэшка-${k}`;
    while (fs.existsSync(path.join(VDIR(), vol(n) + '.sparseimage')) || fs.existsSync(path.join('/Volumes', vol(n)))) n++;
    const name = `Виртуальная флэшка ${n}`;
    const file = path.join(VDIR(), vol(n) + '.sparseimage');
    (this.quietMount ??= new Set()).add(vol(n)); // не спрашивать «добавить?» — мы и так добавим
    try {
      await hdiutil(['create', '-size', gb + 'g', '-fs', 'ExFAT', '-volname', vol(n), '-type', 'SPARSE', path.join(VDIR(), vol(n))]);
      const mount = await this.attachImage(file);
      const id = await this.addDrive(mount);
      const root = this.config.roots.find((r) => r.id === id);
      if (root) { root.virtual = file; root.label = name; }
      this.save();
      await this.scanDrives();
      return name;
    } finally {
      setTimeout(() => this.quietMount?.delete(vol(n)), 15000);
    }
  }

  async attachImage(file) {
    const out = await hdiutil(['attach', file]);
    const mount = /\t(\/Volumes\/[^\n]+)$/m.exec(out)?.[1]?.trim();
    if (!mount) throw new Error('Не удалось подключить виртуальную флэшку');
    return mount;
  }

  // После перезагрузки Mac образы отключены — подключаем свои обратно
  async mountVirtual() {
    if (!CAN_VIRTUAL) return;
    for (const r of this.config.roots) {
      if (!r.virtual || !r.enabled || !fs.existsSync(r.virtual)) continue;
      (this.quietMount ??= new Set()).add(path.basename(r.virtual, '.sparseimage'));
      await this.attachImage(r.virtual).catch((e) => this.emit('error', e));
    }
  }

  // Убрали виртуальную флэшку из облака — отключаем и кладём файл-образ в Корзину (можно вернуть)
  async dropVirtual(r) {
    if (r.mount) await hdiutil(['detach', r.mount, '-force']).catch(() => {});
    if (!fs.existsSync(r.virtual)) return;
    const trash = path.join(os.homedir(), '.Trash');
    let dest = path.join(trash, path.basename(r.virtual));
    for (let k = 2; fs.existsSync(dest); k++) dest = path.join(trash, path.basename(r.virtual, '.sparseimage') + ` ${k}.sparseimage`);
    await fsp.rename(r.virtual, dest).catch((e) => this.emit('error', e));
  }

  setEnabled(id, enabled) {
    const r = this.config.roots.find((x) => x.id === id);
    if (!r) return;
    r.enabled = !!enabled;
    this.save();
    this.live.delete(id);
    return this.scanDrives();
  }

  // Убрать из списка (файлы остаются на диске — их можно вернуть, добавив его снова)
  removeRoot(id) {
    const gone = this.config.roots.find((r) => r.id === id);
    if (gone?.virtual) { (this.quietMount ??= new Set()).add(path.basename(gone.virtual, '.sparseimage')); this.dropVirtual(gone); }
    this.config.roots = this.config.roots.filter((r) => r.id !== id);
    for (const [fid, f] of this.index) if (f.rootId === id) this.index.delete(fid);
    this.saveIndex();
    this.live.delete(id);
    this.save();
    return this.scanDrives();
  }

  setOption(key, value) {
    if (!['autoAddDrives', 'shareFiles', 'keepAwake', 'shareEdit'].includes(key)) return;
    this.config[key] = !!value;
    this.save();
    this.sendStats();
    this.emitStatus();
  }

  // ---------- «Мои файлы»: удалённый просмотр обычных папок компьютера ----------

  addShare(dir) {
    const id = 'f' + crypto.createHash('sha1').update(dir).digest('hex').slice(0, 10);
    if (!this.config.shares.some((x) => x.path === dir)) this.config.shares.push({ id, label: path.basename(dir) || dir, path: dir });
    this.save();
    this.sendStats();
    this.emitStatus();
  }

  removeShare(id) {
    this.config.shares = this.config.shares.filter((x) => x.id !== id);
    this.save();
    this.sendStats();
    this.emitStatus();
  }

  // Заглядываем в каждую папку при запуске: macOS спросит разрешение, пока человек у компьютера,
  // а не в тот момент, когда он смотрит файлы с телефона
  async probeShares() {
    if (!this.config.shareFiles) return;
    for (const sh of this.config.shares) await fsp.readdir(sh.path).catch(() => {});
  }

  // «documents/Отчёты/2024» → настоящий путь; выйти за пределы общей папки нельзя
  async resolveShared(rel) {
    if (!this.config.shareFiles) throw Object.assign(new Error('Доступ к файлам этого компьютера выключен в настройках приложения'), { status: 403 });
    const parts = String(rel || '').split('/').filter(Boolean);
    const sh = this.config.shares.find((x) => x.id === parts[0]);
    if (!sh) throw Object.assign(new Error('Папка не найдена'), { status: 404 });
    if (parts.slice(1).some((x) => x === '..' || x === '.' || x.startsWith('.') || x.includes('\\'))) throw Object.assign(new Error('Неверный путь'), { status: 400 });
    let base, real;
    try {
      base = await fsp.realpath(sh.path);
      real = await fsp.realpath(path.join(sh.path, ...parts.slice(1)));
    } catch {
      throw Object.assign(new Error('Файл не найден на компьютере'), { status: 404 });
    }
    if (real !== base && !real.startsWith(base + path.sep)) throw Object.assign(new Error('Нет доступа'), { status: 403 });
    return { share: sh, real };
  }

  async onBrowse(m) {
    try {
      if (!m.path) {
        if (!this.config.shareFiles) throw new Error('Доступ к файлам этого компьютера выключен в настройках приложения');
        const items = [];
        for (const x of this.config.shares) {
          const st = await fsp.stat(x.path).catch(() => null);
          items.push({ name: x.label, id: x.id, dir: true, share: true, missing: !st, mtime: st ? Math.round(st.mtimeMs) : null, count: st ? await countItems(x.path) : null });
        }
        return this.send({ type: 'listed', reqId: m.reqId, ok: true, items });
      }
      const { real } = await this.resolveShared(m.path);
      const ents = (await fsp.readdir(real, { withFileTypes: true })).filter((e) => !e.name.startsWith('.') && !/^(Thumbs\.db|desktop\.ini|\$RECYCLE\.BIN)$/i.test(e.name));
      const items = [];
      for (const e of ents.slice(0, LIST_MAX)) {
        try {
          const st = await fsp.stat(path.join(real, e.name));
          if (!st.isFile() && !st.isDirectory()) continue;
          items.push({ name: e.name, dir: st.isDirectory(), size: st.isFile() ? st.size : 0, mtime: Math.round(st.mtimeMs), count: st.isDirectory() ? await countItems(path.join(real, e.name)) : undefined });
        } catch {}
      }
      this.send({ type: 'listed', reqId: m.reqId, ok: true, items, more: ents.length > LIST_MAX });
    } catch (e) {
      this.send({ type: 'listed', reqId: m.reqId, ok: false, status: e.status || 500, error: e.code === 'EPERM' || e.code === 'EACCES' ? 'Компьютер не разрешил доступ к этой папке' : e.message });
    }
  }

  // Сохранить изменённый файл компьютера (только если это разрешено в настройках)
  async onPutLocal(m) {
    let tmp;
    try {
      if (!this.config.shareEdit) throw new Error('На этом компьютере изменять файлы с других устройств не разрешено — включите это в приложении');
      const { real } = await this.resolveShared(m.path);
      const st = await fsp.stat(real);
      if (!st.isFile()) throw new Error('Это не файл');
      const res = await fetch(this.relay(m.transferId), { headers: { 'x-device-token': this.config.deviceToken } });
      if (!res.ok) throw new Error('Не удалось получить файл: ' + res.status);
      tmp = path.join(path.dirname(real), `.${path.basename(real)}.cloud-${process.pid}.tmp`);
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp, { flush: true }));
      if ((await fsp.stat(tmp)).size !== m.size) throw new Error('Файл пришёл не целиком');
      await fsp.rename(tmp, real);
      tmp = null;
      this.send({ type: 'done', transferId: m.transferId, ok: true });
    } catch (e) {
      this.send({ type: 'done', transferId: m.transferId, ok: false, error: e.code === 'EACCES' || e.code === 'EPERM' ? 'Компьютер не разрешил записать этот файл' : e.message });
    } finally {
      if (tmp) await fsp.rm(tmp, { force: true }).catch(() => {});
    }
  }

  async onGetLocal(m) {
    try {
      const { real } = await this.resolveShared(m.path);
      const st = await fsp.stat(real);
      if (!st.isFile()) throw Object.assign(new Error('Это не файл'), { status: 404 });
      await this.sendFile(m, real, st.size);
    } catch (e) {
      const status = e.status === 404 ? '404' : '503';
      await fetch(this.relay(m.transferId), { method: 'POST', headers: { 'x-device-token': this.config.deviceToken, 'x-status': status, 'x-error': encodeURIComponent(e.message) } }).catch(() => {});
    }
  }

  // ---------- состояние (для окна настроек и меню в трее) ----------

  filesOn(rootId) {
    let n = 0;
    let bytes = 0;
    // превью фото («th-…») и копия списка файлов («ix-…») — служебное: место занимают, но файлами не считаются
    for (const [id, f] of this.index) if (f.rootId === rootId) { if (!/^(th|ix)-/.test(id)) n++; bytes += f.size; }
    return { files: n, bytes };
  }

  state() {
    const roots = this.config.roots.map((r) => {
      const l = this.live.get(r.id) || {};
      return { id: r.id, kind: r.kind, label: r.label, virtual: !!r.virtual, dir: l.dir || null, path: r.kind === 'folder' ? r.path : l.dir ? r.mount : r.mount || '', enabled: r.enabled, online: !!l.online, total: l.total || 0, free: l.free || 0, ...this.filesOn(r.id) };
    });
    const on = roots.filter((r) => r.online);
    return {
      server: this.config.server,
      name: this.config.name,
      linked: this.linked,
      link: this.link,
      needsLogin: !this.linked,
      loginUrl: this.loginUrl,
      linkError: !this.linked && !this.link ? this.linkError || 'connecting' : null,
      online: this.online,
      autoAddDrives: this.config.autoAddDrives,
      shareFiles: this.config.shareFiles,
      canVirtual: CAN_VIRTUAL,
      deviceId: this.config.deviceId || null,
      keepAwake: this.config.keepAwake,
      shareEdit: this.config.shareEdit,
      shares: this.config.shares.map((x) => ({ id: x.id, label: x.label, path: x.path })),
      roots,
      candidates: this.candidates,
      total: on.reduce((s, r) => s + r.total, 0),
      free: on.reduce((s, r) => s + r.free, 0),
      used: roots.reduce((s, r) => s + r.bytes, 0),
    };
  }

  emitStatus() {
    this.emit('status', this.state());
  }

  // ---------- связь с сервером ----------

  connect() {
    if (this.stopped || !this.linked) return;
    const url = this.config.server.replace(/^http/, 'ws') + '/ws?token=' + encodeURIComponent(this.config.deviceToken);
    const ws = (this.ws = new WebSocket(url));
    let opened = false;
    ws.onopen = () => {
      opened = true;
      this.retry = 1000;
      this.online = true;
      this.emit('online');
      if (!this.probed) { this.probed = true; this.probeShares(); }
      this.sendStats();
      for (const r of this.config.roots) if (r.kind === 'drive' && this.live.get(r.id)?.online) this.reportDrive(r);
      // флэшки с меткой, вставленные, пока не было связи
      for (const c of this.candidates) if (c.markerId && !c.foreign) this.send({ type: 'drive-known', id: c.markerId });
      this.emitStatus();
    };
    ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (m.type === 'put') this.onPut(m);
      else if (m.type === 'get') this.onGet(m);
      else if (m.type === 'delete') this.onDelete(m);
      else if (m.type === 'browse') this.onBrowse(m);
      else if (m.type === 'getlocal') this.onGetLocal(m);
      else if (m.type === 'putlocal') this.onPutLocal(m);
      else if (m.type === 'key') this.onKey(m);
      else if (m.type === 'drive-known') this.onDriveKnown(m);
      else if (m.type === 'drive-denied') this.onDriveDenied(m);
      // вопрос нейросети на этом компьютере с другого устройства (обрабатывает приложение)
      else if (m.type === 'ai' || m.type === 'ai-cancel') this.emit(m.type, m);
    };
    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      const was = this.online;
      this.online = false;
      this.emitStatus();
      if (this.stopped) return;
      if (ev.code === 4001) {
        this.emit('removed');
        this.unlink();
        return;
      }
      if (ev.code === 4000) {
        this.emit('elsewhere');
        return;
      }
      if (was) this.emit('offline');
      // Не получилось даже подключиться — может, сервер больше не знает это устройство
      // (его удалили из аккаунта или стёрли данные). Тогда сбрасываем вход и просим войти заново.
      if (!opened) {
        this.deviceKnown().then((known) => {
          if (known === false && !this.stopped && this.ws === ws) {
            this.emit('removed');
            this.unlink();
          }
        });
      }
      setTimeout(() => { if (this.ws === ws && this.linked) this.connect(); }, this.retry);
      this.retry = Math.min(this.retry * 2, 30000);
    };
    ws.onerror = () => {};
  }

  // true — сервер знает устройство, false — не знает, null — сервер недоступен
  async deviceKnown() {
    try {
      const r = await fetch(this.config.server + '/api/auth/device', { method: 'POST', headers: { 'X-Drawer': '1', 'x-device-token': this.config.deviceToken || '' } });
      if (r.status === 401) return false;
      return r.ok ? true : null;
    } catch {
      return null;
    }
  }

  send(m) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(m));
  }

  // что приложение сообщает облаку о своей нейросети: модели и принимает ли вопросы
  setAiInfo(info) {
    if (JSON.stringify(info) === JSON.stringify(this.aiInfo)) return;
    this.aiInfo = info;
    this.sendStats();
  }

  sendStats() {
    if (!this.online) return;
    const st = this.state();
    this.send({
      type: 'stats',
      total: st.total,
      free: st.free,
      used: st.used,
      platform: PLATFORM,
      // по отдельности — чтобы в «Устройствах» были видны флэшки
      // какие папки компьютера можно смотреть удалённо (null — доступ выключен)
      shares: this.config.shareFiles ? this.config.shares.map((x) => ({ id: x.id, label: x.label })) : null,
      shareEdit: !!(this.config.shareFiles && this.config.shareEdit),
      ai: this.aiInfo || null,
      parts: st.roots.filter((r) => r.enabled).map((r) => ({ id: r.id, label: r.label, kind: r.kind, online: r.online, total: r.total, free: r.free, diskFree: this.live.get(r.id)?.diskFree ?? r.free, used: r.bytes, files: r.files })),
    });
  }

  relay(tid) {
    return `${this.config.server}/relay/${tid}`;
  }

  // Самый свободный подключённый диск
  pickRoot(size) {
    let best = null;
    for (const r of this.config.roots) {
      const l = this.live.get(r.id);
      if (l?.online && l.free > size && (!best || l.free > best.l.free)) best = { r, l };
    }
    return best;
  }

  async onPut(m) {
    let tmp;
    try {
      if (!ID_RE.test(m.fileId)) throw new Error('Неверный id файла');
      // перезапись (файл отредактировали): по возможности кладём туда же, где лежала старая версия
      const prev = this.index.get(m.fileId);
      const prevLive = prev && this.live.get(prev.rootId);
      const prevRoot = prev && this.config.roots.find((r) => r.id === prev.rootId);
      // человек сам выбрал флэшку (при загрузке или «Перенести на другой накопитель») — кладём туда
      const wantRoot = m.root && this.config.roots.find((r) => r.id === m.root && r.enabled);
      const wantLive = wantRoot && this.live.get(wantRoot.id);
      const best = wantLive?.online && wantLive.free + (prev?.rootId === wantRoot.id ? prev.size : 0) >= m.size ? { r: wantRoot, l: wantLive }
        : prevLive?.online && prevRoot && prevLive.free + prev.size > m.size ? { r: prevRoot, l: prevLive } : this.pickRoot(m.size);
      if (!best) throw new Error('На дисках этого компьютера не хватает места');
      const res = await fetch(this.relay(m.transferId), { headers: { 'x-device-token': this.config.deviceToken } });
      if (!res.ok) throw new Error('Не удалось получить файл: ' + res.status);
      await fsp.mkdir(path.join(best.l.dir, '.tmp'), { recursive: true });
      tmp = path.join(best.l.dir, '.tmp', m.fileId);
      // ключ уже пришёл с сервера — файл ложится на диск сразу зашифрованным
      const enc = this.key ? encryptor(this.key) : null;
      if (enc) await pipeline(Readable.fromWeb(res.body), enc, fs.createWriteStream(tmp, { flush: true }));
      else await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp, { flush: true }));
      const got = enc ? enc.plainBytes() : (await fsp.stat(tmp)).size;
      if (got !== m.size) throw new Error(`Получено ${got} байт вместо ${m.size}`);
      const final = path.join(best.l.dir, m.fileId);
      await unlock(final); // перезапись: старая версия была «заблокирована»
      await fsp.rename(tmp, final);
      tmp = null;
      await lock(final);
      if (prev && prev.rootId !== best.r.id && prevLive?.online) await this.removeBlob(path.join(prevLive.dir, m.fileId));
      if (prev && prev.rootId === best.r.id) best.l.free += prev.size;
      this.index.set(m.fileId, { rootId: best.r.id, size: m.size, enc: !!enc });
      this.saveIndex();
      best.l.free -= m.size;
      this.send({ type: 'done', transferId: m.transferId, ok: true, drive: best.r.kind === 'drive' ? best.r.id : null });
      this.emit('stored', { size: m.size, root: best.r.label });
    } catch (e) {
      this.send({ type: 'done', transferId: m.transferId, ok: false, error: e.message });
      this.emit('error', e);
    } finally {
      if (tmp) await fsp.rm(tmp, { force: true }).catch(() => {});
    }
    this.sendStats();
    this.emitStatus();
  }

  async onGet(m) {
    const headers = { 'x-device-token': this.config.deviceToken };
    const f = this.index.get(m.fileId);
    const root = f && this.config.roots.find((r) => r.id === f.rootId);
    const live = root && this.live.get(root.id);
    if (!f || !root) {
      await fetch(this.relay(m.transferId), { method: 'POST', headers: { ...headers, 'x-status': '404' } }).catch(() => {});
      return;
    }
    if (!live?.online) {
      // файл на флэшке, которую вынули
      const msg = root.kind === 'drive'
        ? `Файл на флэшке «${root.label}» — вставьте её в компьютер «${this.config.name}»`
        : `Папка «${root.label}» на компьютере «${this.config.name}» отключена`;
      await fetch(this.relay(m.transferId), { method: 'POST', headers: { ...headers, 'x-status': '503', 'x-error': encodeURIComponent(msg) } }).catch(() => {});
      return;
    }
    const file = path.join(live.dir, m.fileId);
    if (f.enc && !this.key) {
      await fetch(this.relay(m.transferId), { method: 'POST', headers: { ...headers, 'x-status': '503', 'x-error': encodeURIComponent('Компьютер ещё не получил ключ — попробуйте через несколько секунд') } }).catch(() => {});
      return;
    }
    await this.sendFile(m, file, f.size, f.enc ? this.key : null);
  }

  // Отдаёт файл (или его часть, если просили диапазон) через сервер
  async sendFile(m, file, size, key = null) {
    const headers = { 'x-device-token': this.config.deviceToken };
    const f = { size };
    let start = 0;
    let end = f.size - 1;
    let status = 200;
    const range = /^bytes=(\d*)-(\d*)$/.exec(m.range || '');
    if (range && f.size > 0) {
      if (range[1] === '') start = Math.max(0, f.size - Number(range[2]));
      else {
        start = Number(range[1]);
        if (range[2] !== '') end = Math.min(end, Number(range[2]));
      }
      if (start <= end && start < f.size) {
        status = 206;
        headers['x-content-range'] = `bytes ${start}-${end}/${f.size}`;
      } else {
        start = 0;
        end = f.size - 1;
      }
    }
    const length = f.size ? end - start + 1 : 0;
    headers['x-status'] = String(status);
    headers['x-length'] = String(length);
    // кусок файла; после отправки чтение закрываем всегда — даже если сервер оборвал передачу (иначе файл остаётся открытым)
    const send = async (h, a, b) => {
      const src = key ? Readable.from(decryptRange(key, file, a, b)) : fs.createReadStream(file, { start: a, end: b });
      try { return await fetch(this.relay(m.transferId), { method: 'POST', headers: h, body: Readable.toWeb(src), duplex: 'half' }); }
      finally { src.destroy(); }
    };
    // большой файл — частями (сервер за Cloudflare принимает не больше 100 МБ за раз); старый сервер частей не просит
    const chunk = Number(m.chunk) || 0;
    if (chunk > 0 && length > chunk) {
      for (let part = 0, a = start; a <= end; part++, a += chunk) {
        const b = Math.min(end, a + chunk - 1);
        const h = part === 0 ? { ...headers } : { 'x-device-token': this.config.deviceToken };
        h['x-part'] = String(part);
        h['x-last'] = b >= end ? '1' : '0';
        const r = await send(h, a, b).catch((e) => { this.emit('error', e); return null; });
        if (!r?.ok) return; // браузер закрыл файл или связь оборвалась — дальше не шлём
      }
      return;
    }
    if (!length) await fetch(this.relay(m.transferId), { method: 'POST', headers }).catch((e) => this.emit('error', e));
    else await send(headers, start, end).catch((e) => this.emit('error', e));
  }

  async onDelete(m) {
    const f = this.index.get(m.fileId);
    const live = f && this.live.get(f.rootId);
    if (f && !live?.online) return; // флэшка вынута — удалим, когда вставят (сервер повторит)
    if (f) await this.removeBlob(path.join(live.dir, m.fileId));
    this.index.delete(m.fileId);
    this.saveIndex();
    this.send({ type: 'deleted', fileId: m.fileId });
    this.sendStats();
    this.emitStatus();
  }
}
