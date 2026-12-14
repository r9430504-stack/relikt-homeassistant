// Защита папки «Облако» на компьютере и флэшках:
//  • шифрование — файл на диске хранится зашифрованным (AES-256-CTR), открыть его можно только через Облако;
//    ключ приходит с сервера и хранится только в памяти программы, на диске его нет;
//  • скрытая папка — её не видно в Finder и Проводнике;
//  • «заблокированные» файлы — система не даст случайно удалить или изменить их.
//
// Формат файла: «CLD1» (4 байта) + случайный nonce (16 байт) + зашифрованное содержимое.
// Режим CTR позволяет расшифровать любой кусок файла без чтения начала — видео можно перематывать.
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { Transform } from 'node:stream';
import { execFile } from 'node:child_process';

export const MAGIC = Buffer.from('CLD1');
export const HDR = 20; // MAGIC + nonce
const BLOCK = 16n;

// nonce + номер блока (128-битный счётчик, как его считает AES-CTR)
function ivAt(nonce, block) {
  let n = (BigInt('0x' + nonce.toString('hex')) + BigInt(block)) % (1n << 128n);
  const out = Buffer.alloc(16);
  for (let i = 15; i >= 0; i--) { out[i] = Number(n & 0xffn); n >>= 8n; }
  return out;
}

// Поток, который шифрует всё, что через него идёт, и в начале пишет заголовок
export function encryptor(key) {
  const nonce = crypto.randomBytes(16);
  const c = crypto.createCipheriv('aes-256-ctr', key, nonce);
  let plain = 0;
  let headerSent = false;
  const t = new Transform({
    transform(chunk, _enc, cb) {
      plain += chunk.length;
      const out = c.update(chunk);
      if (!headerSent) { headerSent = true; this.push(Buffer.concat([MAGIC, nonce])); }
      cb(null, out);
    },
    flush(cb) {
      if (!headerSent) this.push(Buffer.concat([MAGIC, nonce])); // пустой файл — только заголовок
      const rest = c.final();
      cb(null, rest.length ? rest : undefined);
    },
  });
  t.plainBytes = () => plain;
  return t;
}

// Расшифрованный кусок [start, end] (включительно) зашифрованного файла
export async function* decryptRange(key, file, start, end) {
  const fh = await fsp.open(file, 'r');
  try {
    const head = Buffer.alloc(HDR);
    await fh.read(head, 0, HDR, 0);
    if (!head.subarray(0, 4).equals(MAGIC)) throw new Error('Файл повреждён');
    const nonce = head.subarray(4, HDR);
    const block = BigInt(start) / BLOCK;
    const skip = start % 16;
    const d = crypto.createDecipheriv('aes-256-ctr', key, ivAt(nonce, block));
    let pos = HDR + Number(block * BLOCK);
    let left = end - start + 1 + skip;
    let first = true;
    const buf = Buffer.alloc(256 * 1024);
    while (left > 0) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(buf.length, left), pos);
      if (!bytesRead) break;
      pos += bytesRead;
      left -= bytesRead;
      let out = d.update(buf.subarray(0, bytesRead));
      if (first) { out = out.subarray(skip); first = false; }
      if (out.length) yield Buffer.from(out);
    }
  } finally {
    await fh.close();
  }
}

// Зашифрован ли файл (по заголовку) и сколько в нём полезных байтов
export async function inspect(file) {
  const fh = await fsp.open(file, 'r');
  try {
    const st = await fh.stat();
    const head = Buffer.alloc(4);
    const { bytesRead } = await fh.read(head, 0, 4, 0);
    const enc = bytesRead === 4 && head.equals(MAGIC) && st.size >= HDR;
    return { enc, size: enc ? st.size - HDR : st.size };
  } finally {
    await fh.close();
  }
}

// ---------- скрыть папку и заблокировать файлы ----------

const run = (cmd, args) => new Promise((resolve) => execFile(cmd, args, { timeout: 15000 }, (e) => resolve(!e)));

export async function hideDir(dir) {
  if (process.platform === 'darwin') return run('chflags', ['hidden', dir]);
  if (process.platform === 'win32') return run('attrib', ['+h', '+s', dir]);
  return false; // в Linux скрытыми бывают только папки с точкой в начале имени — оставляем как есть
}

// «Заблокировать» файл: Mac — флаг «защищено», Windows — «только чтение». Ошибки не важны (например, ExFAT).
export async function lock(file) {
  if (process.platform === 'darwin') return run('chflags', ['uchg', file]);
  return fsp.chmod(file, 0o444).then(() => true, () => false);
}

export async function unlock(file) {
  if (!fs.existsSync(file)) return true;
  if (process.platform === 'darwin') return run('chflags', ['nouchg', file]);
  return fsp.chmod(file, 0o644).then(() => true, () => false);
}
