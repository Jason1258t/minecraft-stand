/** Свой виртуальный экран шага: Xvfb на свободном номере, собственный Xauthority, снимки закреплённой Java. */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const displays = new WeakMap();
export const CAPTURE_SOURCE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'capture', 'Capture.java');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Xauthority: FamilyLocal + hostname + номер экрана + MIT-MAGIC-COOKIE-1 (формат libXau). */
export function xauthority(display, cookie, host = os.hostname()) {
  const field = (value) => {
    const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value, 'utf8');
    const length = Buffer.alloc(2);
    length.writeUInt16BE(bytes.length);
    return Buffer.concat([length, bytes]);
  };
  const family = Buffer.alloc(2);
  family.writeUInt16BE(256);
  return Buffer.concat([family, field(host), field(String(display)), field('MIT-MAGIC-COOKIE-1'), field(cookie)]);
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/**
 * Запуск Xvfb. Номер ищется атомарно по lock-файлу, который Xvfb создаёт сам: занятый номер даёт отказ и
 * следующий кандидат. → { display, env, stop() }
 */
export async function startDisplay({ xvfb, dir, size = [1280, 720], signal, first = 90, attempts = 40 }) {
  if (typeof xvfb !== 'string' || !path.isAbsolute(xvfb)) throw new Error('worker.display.xvfb: нужен абсолютный путь');
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  const auth = path.join(dir, 'Xauthority');
  const cookie = randomBytes(16);
  for (let n = first; n < first + attempts; n++) {
    signal?.throwIfAborted();
    const lock = `/tmp/.X${n}-lock`;
    if (fs.existsSync(lock) || fs.existsSync(`/tmp/.X11-unix/X${n}`)) continue;
    await fsp.writeFile(auth, xauthority(n, cookie), { mode: 0o600 });
    const log = fs.openSync(path.join(dir, `xvfb-${n}.log`), 'w');
    const child = spawn(
      xvfb,
      [`:${n}`, '-screen', '0', `${size[0]}x${size[1]}x24`, '-nolisten', 'tcp', '-auth', auth, '-noreset'],
      { stdio: ['ignore', log, log], detached: true },
    );
    fs.closeSync(log);
    let exited = false;
    child.once('exit', () => (exited = true));
    child.once('error', () => (exited = true));
    const socket = `/tmp/.X11-unix/X${n}`;
    for (let i = 0; i < 100 && !exited && !fs.existsSync(socket); i++) await sleep(100);
    if (exited || !fs.existsSync(socket)) {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch {
        /* Уже вышел: номер занят другим экраном. */
      }
      continue;
    }
    const stop = async () => {
      if (exited) return;
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        return;
      }
      for (let i = 0; i < 50 && !exited && alive(child.pid); i++) await sleep(100);
      if (!exited)
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* Завершился между проверками. */
        }
    };
    const display = { display: `:${n}`, env: { DISPLAY: `:${n}`, XAUTHORITY: auth }, stop };
    displays.set(display, { env: { ...display.env }, alive: () => !exited && !child.killed });
    return display;
  }
  throw new Error('Не удалось поднять Xvfb: нет свободного номера экрана');
}

/** Снимок экрана: java Capture.java out.png → { colors } или ошибка. Только закреплённая Java шага. */
export function captureFrame({ java, env, file, signal, timeoutMs = 120_000 }) {
  return new Promise((resolve, reject) => {
    const child = spawn(java, ['-Djava.awt.headless=false', CAPTURE_SOURCE, file], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      signal,
    });
    let out = '';
    child.stdout.on('data', (d) => (out = (out + d).slice(-4096)));
    child.stderr.on('data', (d) => (out = (out + d).slice(-4096)));
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      const colors = Number(/colors=(\d+)/.exec(out)?.[1]);
      if (code === 0 && Number.isInteger(colors)) resolve({ colors });
      else reject(new Error(`Снимок экрана не получен: ${out.trim() || `код ${code}`}`));
    });
  });
}

/** Работает только с живым объектом собственного Xvfb. Хост подтверждает единственное окно игры. */
export async function gameDisplayAction(display, java, input, verify) {
  const held = displays.get(display);
  if (process.platform !== 'linux' || !held?.alive() || !path.isAbsolute(java) || path.basename(java) !== 'java')
    throw new Error('unsupported: нет отдельного дисплея игры');
  const args =
    input.type === 'release'
      ? ['release']
      : input.type === 'frame'
        ? ['frame']
        : input.type === 'tap'
          ? ['tap', input.key, input.ms]
          : input.type === 'mouse'
            ? ['mouse', input.button, input.x, input.y]
            : [];
  if (
    !args.length ||
    args.some((v) => !['number', 'string'].includes(typeof v) || !/^[a-zA-Z0-9]{1,10}$/.test(String(v)))
  )
    throw new Error('Неизвестный ввод игры');
  verify();
  const helper = spawn(java, ['-Djava.awt.headless=false', path.join(path.dirname(CAPTURE_SOURCE), 'GameInput.java')], {
    env: { ...held.env, LANG: 'C' },
    stdio: ['pipe', 'pipe', 'ignore'],
  });
  const result = new Promise((resolve, reject) => {
    let ready = false,
      total = 0,
      expired = false;
    const chunks = [];
    const timer = setTimeout(() => {
      expired = true;
      helper.stdin.end();
      reject(new Error('Истёк срок операции дисплея'));
    }, 10000);
    helper.once('error', reject);
    helper.stdin.on('error', reject);
    helper.stdout.on('data', (chunk) => {
      if (!ready) {
        try {
          if (expired || chunk[0] !== 1 || !held.alive()) throw new Error('Дисплей недоступен');
          verify();
          ready = true;
          helper.stdin.end(args.join(' ') + '\n');
          chunk = chunk.subarray(1);
        } catch (error) {
          helper.stdin.end();
          reject(error);
          return;
        }
      }
      total += chunk.length;
      if (total <= 2097152) chunks.push(chunk);
    });
    helper.once('close', (code) => {
      clearTimeout(timer);
      if (code !== 0 || !ready || total > 2097152) reject(new Error('Операция дисплея не подтверждена'));
      else resolve(Buffer.concat(chunks));
    });
  });
  return result;
}

export function hasGameDisplay(display, client) {
  const held = displays.get(display);
  if (process.platform !== 'linux' || !held?.alive() || !client?.current()) return false;
  const env = fs.readFileSync('/proc/' + client.identity.pid + '/environ', 'utf8').split('\0');
  return Object.entries(held.env).every(([key, value]) => env.includes(key + '=' + value)) && client.current();
}
