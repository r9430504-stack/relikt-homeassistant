// Поиск подключённых дисков и проверка их здоровья (macOS, Linux, Windows)
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

const run = promisify(execFile);

// Режим для разработки и демо: каждая подпапка = отдельный «диск».
// Папки, начинающиеся с "_", считаются отключёнными.
const FAKE = process.env.DRAWER_FAKE_DRIVES ? path.resolve(process.env.DRAWER_FAKE_DRIVES) : null;

export const META_DIR = '.drawer';
export const DATA_DIR = 'Ящик';

const MAC_SYSTEM_NAMES = new Set(['Recovery', 'Preboot', 'VM', 'Update', 'xART', 'Hardware', 'iSCPreboot']);
const UUID_RE = /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;

// Быстрый список точек монтирования, где может быть диск (без медленных проверок).
export async function listMountPoints() {
  if (FAKE) {
    const ents = await fs.readdir(FAKE, { withFileTypes: true }).catch(() => []);
    return ents
      .filter((e) => e.isDirectory() && !e.name.startsWith('_') && !e.name.startsWith('.'))
      .map((e) => path.join(FAKE, e.name));
  }
  if (process.platform === 'darwin') {
    const names = await fs.readdir('/Volumes').catch(() => []);
    const out = [];
    for (const n of names) {
      const p = path.join('/Volumes', n);
      // «Macintosh HD» — это ссылка на системный диск
      if ((await fs.realpath(p).catch(() => '/')) === '/') continue;
      out.push(p);
    }
    return out;
  }
  if (process.platform === 'win32') {
    const sys = (process.env.SystemDrive || 'C:').toUpperCase()[0];
    const out = [];
    for (const l of 'DEFGHIJKLMNOPQRSTUVWXYZ') {
      if (l === sys) continue;
      try {
        await fs.access(l + ':\\');
        out.push(l + ':\\');
      } catch {}
    }
    return out;
  }
  const txt = await fs.readFile('/proc/mounts', 'utf8').catch(() => '');
  return txt
    .split('\n')
    .map((l) => l.split(' '))
    .filter((p) => p[0]?.startsWith('/dev/') && /^\/(media|mnt|run\/media)\//.test(p[1] || ''))
    .map((p) => p[1].replace(/\\040/g, ' '));
}

async function space(mount) {
  if (FAKE) return fakeSpace(mount);
  try {
    const s = await fs.statfs(mount);
    return { totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize };
  } catch {
    return { totalBytes: 0, freeBytes: 0 };
  }
}

// В демо-режиме размер «диска» задаётся файлом .fake-capacity (в мегабайтах)
async function fakeSpace(mount) {
  const mb = Number((await fs.readFile(path.join(mount, '.fake-capacity'), 'utf8').catch(() => '')).trim());
  if (!mb) {
    const s = await fs.statfs(mount);
    return { totalBytes: s.blocks * s.bsize, freeBytes: s.bavail * s.bsize };
  }
  const total = mb * 1024 * 1024;
  const used = await dirSize(mount);
  return { totalBytes: total, freeBytes: Math.max(0, total - used) };
}

async function dirSize(dir) {
  let sum = 0;
  const ents = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) sum += await dirSize(p);
    else sum += (await fs.stat(p).catch(() => ({ size: 0 }))).size;
  }
  return sum;
}

async function readMarker(mount) {
  try {
    return JSON.parse(await fs.readFile(path.join(mount, META_DIR, 'drive.json'), 'utf8'));
  } catch {
    return null;
  }
}

// Быстрая проверка: где сейчас подключены диски нашего облака
export async function findPoolDrives(poolId) {
  const found = new Map();
  for (const mount of await listMountPoints()) {
    const m = await readMarker(mount);
    if (m && m.poolId === poolId) found.set(m.driveId, { mount, marker: m, ...(await space(mount)) });
  }
  return found;
}

// Подробный список дисков для экрана настройки
export async function listVolumes() {
  const out = [];
  for (const mount of await listMountPoints()) {
    const v = await probe(mount).catch(() => null);
    if (v && !v.hidden) out.push(v);
  }
  return out;
}

async function probe(mount) {
  const base = {
    mount,
    name: path.basename(mount) || mount,
    kind: 'unknown',
    fs: '',
    model: '',
    readOnly: false,
    smart: 'unknown',
    marker: await readMarker(mount),
    ...(await space(mount)),
  };
  if (FAKE) {
    return { ...base, kind: 'usb', fs: 'demo', model: 'Демо-диск', id: 'fake:' + base.name };
  }
  if (process.platform === 'darwin') return { ...base, ...(await probeMac(mount)) };
  if (process.platform === 'linux') return { ...base, ...(await probeLinux(mount)) };
  if (process.platform === 'win32') return { ...base, ...(await probeWindows(mount)) };
  return base;
}

async function probeMac(mount) {
  const { stdout } = await run('sh', ['-c', 'diskutil info -plist "$1" | plutil -convert json -o - -', 'sh', mount]);
  const d = JSON.parse(stdout);
  const name = d.VolumeName || path.basename(mount);
  const hidden =
    d.MountPoint === '/' ||
    d.WritableVolume === false ||
    UUID_RE.test(path.basename(mount)) ||
    (d.Internal && d.FilesystemName === 'APFS' && MAC_SYSTEM_NAMES.has(name));
  const bus = d.BusProtocol || '';
  return {
    hidden,
    name,
    id: d.VolumeUUID || d.DeviceIdentifier || mount,
    fs: d.FilesystemUserVisibleName || d.FilesystemName || '',
    model: [d.MediaName, d.IORegistryEntryName].find((m) => m && m !== name && !/^Untitled/i.test(m)) || '',
    kind: bus === 'USB' ? 'usb' : bus === 'Disk Image' ? 'image' : /SD|Secure Digital/i.test(bus) ? 'sd' : d.Internal ? 'internal' : 'external',
    readOnly: d.WritableVolume === false,
    smart: d.SMARTStatus === 'Verified' ? 'ok' : d.SMARTStatus === 'Failing' ? 'failing' : 'unknown',
  };
}

async function probeLinux(mount) {
  try {
    const { stdout } = await run('findmnt', ['-n', '-o', 'SOURCE', '--target', mount]);
    const dev = stdout.trim();
    const { stdout: js } = await run('lsblk', ['-J', '-d', '-o', 'NAME,MODEL,TRAN,RM,RO,FSTYPE,LABEL,UUID', dev]);
    const d = JSON.parse(js).blockdevices[0] || {};
    return {
      name: d.label || path.basename(mount),
      id: d.uuid || dev,
      fs: d.fstype || '',
      model: (d.model || '').trim(),
      kind: d.tran === 'usb' ? 'usb' : d.tran === 'mmc' ? 'sd' : d.rm ? 'external' : 'internal',
      readOnly: !!d.ro,
    };
  } catch {
    return { id: mount };
  }
}

async function probeWindows(mount) {
  try {
    const letter = mount[0];
    const ps = `Get-Volume -DriveLetter ${letter} | Select-Object FileSystemLabel,FileSystem,DriveType,HealthStatus,UniqueId | ConvertTo-Json`;
    const { stdout } = await run('powershell', ['-NoProfile', '-Command', ps]);
    const d = JSON.parse(stdout);
    return {
      name: d.FileSystemLabel || `Диск ${letter}:`,
      id: d.UniqueId || mount,
      fs: d.FileSystem || '',
      kind: d.DriveType === 'Removable' ? 'usb' : 'internal',
      smart: d.HealthStatus === 'Healthy' ? 'ok' : d.HealthStatus ? 'failing' : 'unknown',
    };
  } catch {
    return { id: mount };
  }
}

// Тест скорости и целостности: пишем 16 МБ, читаем обратно, сверяем содержимое.
// Ловит медленные, «битые» и подделанные флэшки.
export async function speedTest(mount, sizeMb = 16) {
  const file = path.join(mount, `.drawer-speedtest-${crypto.randomBytes(4).toString('hex')}`);
  const chunk = crypto.randomBytes(1024 * 1024);
  const hashW = crypto.createHash('sha256');
  try {
    const t0 = performance.now();
    const fh = await fs.open(file, 'w');
    for (let i = 0; i < sizeMb; i++) {
      chunk[0] = i; // каждый мегабайт разный
      await fh.write(chunk);
      hashW.update(chunk);
    }
    await fh.sync();
    await fh.close();
    const t1 = performance.now();
    const hashR = crypto.createHash('sha256');
    const rh = await fs.open(file, 'r');
    const buf = Buffer.alloc(1024 * 1024);
    let n;
    while ((n = (await rh.read(buf, 0, buf.length, null)).bytesRead) > 0) hashR.update(buf.subarray(0, n));
    await rh.close();
    const t2 = performance.now();
    const ok = hashR.digest('hex') === hashW.digest('hex');
    return {
      ok,
      writeMBs: +(sizeMb / ((t1 - t0) / 1000)).toFixed(1),
      readMBs: +(sizeMb / ((t2 - t1) / 1000)).toFixed(1),
      error: ok ? null : 'Записанные данные не совпали с прочитанными — диск повреждён',
    };
  } catch (e) {
    return { ok: false, error: e.code === 'ENOSPC' ? 'На диске нет места для теста' : 'Не удалось записать на диск: ' + e.message };
  } finally {
    await fs.rm(file, { force: true });
  }
}
