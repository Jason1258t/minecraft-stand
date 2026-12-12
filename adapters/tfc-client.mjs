/** Явный профиль TFC-клиента: проверенные обходы и подтверждение видимого меню, только в копии стенда. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { applyKubejsWebServer } from './kubejs-web.mjs';

const exec = promisify(execFile);
const sources = fileURLToPath(new URL('./tfc/', import.meta.url));
const exportsArgs = [
  '--add-exports=java.base/jdk.internal.org.objectweb.asm=ALL-UNNAMED',
  '--add-exports=java.base/jdk.internal.org.objectweb.asm.tree=ALL-UNNAMED',
];
const APPLIED = 'TFC REGISTRATE GUARD APPLIED synchronizedTable assignments=1';
const OPTICORE = 'Opticores-1.0.9 - Neoforge-1.21.1.jar';
const SODIUM = 'sodium-neoforge-0.8.13-beta.1+mc1.21.1.jar';
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

/**
 * Окружение сцены из кандидата: `env.json` в корне копии шага. Это второй маршрут того же `env`
 * (первый — объявление шага): старый отправитель мог положить только файл. Файл убирается из копии,
 * чтобы не попадать в артефакты игры.
 */
export async function candidateEnv(game) {
  const file = path.join(game, 'env.json');
  const text = await fs.readFile(file, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (text === null) return null;
  await fs.unlink(file);
  let map;
  try {
    map = JSON.parse(text);
  } catch {
    throw new Error('tfc-client: env.json кандидата — не JSON');
  }
  if (!map || typeof map !== 'object' || Array.isArray(map)) throw new Error('tfc-client: env.json кандидата — объект');
  const values = {};
  for (const [key, value] of Object.entries(map)) {
    if (!ENV_NAME.test(key)) throw new Error(`tfc-client: env.json — недопустимое имя ${key}`);
    if (typeof value !== 'string' || /[\r\n\0]/.test(value))
      throw new Error(`tfc-client: env.json.${key} — строка без перевода строки`);
    values[key] = value;
  }
  return values;
}

export const tfcClient = {
  validate(step, options) {
    if (step.kind !== 'client') throw new Error('tfc-client: только клиентский шаг');
    for (const key of ['menu', 'world', 'webServer'])
      if (options[key] !== undefined && typeof options[key] !== 'boolean')
        throw new Error(`tfc-client.${key}: логическое значение`);
  },
  async prepare({ game, java, output, state, step, signal }, options) {
    // Euphoria Patcher открывает DirectoryStream без создания каталога: пустые папки не входят в CAS-дерево.
    await fs.mkdir(path.join(game, 'shaderpacks'), { recursive: true });
    // Окружение сцены: объявление шага и файл кандидата должны совпадать, иначе применяемое значение неоднозначно.
    const fileEnv = await candidateEnv(game);
    const declared = step?.env && Object.keys(step.env).length ? step.env : null;
    if (fileEnv && declared) {
      const names = Object.keys(fileEnv).sort();
      if (names.length !== Object.keys(declared).length || names.some((name) => declared[name] !== fileEnv[name]))
        throw new Error('tfc-client: env шага и env.json кандидата расходятся');
    }
    const env = declared ?? fileEnv;
    if (env && Object.keys(env).length) state.env = { ...(state.env ?? {}), ...env };
    const jars = await fs.readdir(path.join(game, 'mods'));
    const removed = jars.includes(OPTICORE) && jars.includes(SODIUM) ? [OPTICORE] : [];
    for (const jar of removed) await fs.unlink(path.join(game, 'mods', jar));
    // Веб-сервер KubeJS на стенде не нужен: в покое он занимает ядро busy-spin'ом.
    const webServer = await applyKubejsWebServer(game, { enabled: options.webServer === true });
    const dir = path.join(output, 'registrate-guard');
    const classes = path.join(dir, 'classes');
    await fs.mkdir(classes, { recursive: true });
    const names = ['RegistrateGuard.java', 'MenuProbe.java'];
    for (const name of names) await fs.copyFile(path.join(sources, name), path.join(dir, name));
    const invoke = async (tool, args) => exec(path.join(java, 'bin', tool), args, { signal, timeout: 60_000 });
    await invoke('javac', [
      ...exportsArgs,
      '-source',
      '21',
      '-target',
      '21',
      '-d',
      classes,
      ...names.map((n) => path.join(dir, n)),
    ]);
    const manifest = path.join(dir, 'MANIFEST.MF');
    await fs.writeFile(manifest, 'Manifest-Version: 1.0\nPremain-Class: tfc.stand.RegistrateGuard\n\n');
    const jar = path.join(dir, 'registrate-guard.jar');
    const probe = path.join(dir, 'menu-probe.jar');
    await invoke('jar', ['--create', '--file', jar, '--manifest', manifest, '-C', classes, '.']);
    await invoke('jar', ['--create', '--file', probe, '-C', classes, 'tfc/stand/probe']);
    const hashes = {};
    for (const name of [...names, 'registrate-guard.jar', 'menu-probe.jar'])
      hashes[name] = createHash('sha256')
        .update(await fs.readFile(path.join(dir, name)))
        .digest('hex');
    await fs.writeFile(
      path.join(dir, 'guard.json'),
      JSON.stringify(
        {
          hashes,
          removed,
          menu: options.menu ?? true,
          world: options.world ?? false,
          webServer,
          env: env ? Object.keys(env).sort() : [],
        },
        null,
        2,
      ) + '\n',
    );
    state.tfcClient = { jar, probe, webServer };
  },
  launchArgs({ state }) {
    return [...exportsArgs, `-javaagent:${state.tfcClient.jar}=${state.tfcClient.probe}`];
  },
  async afterRun({ output, state }, options) {
    const stdout = await fs.readFile(path.join(output, 'stdout.log'), 'utf8');
    const stderr = await fs.readFile(path.join(output, 'stderr.log'), 'utf8');
    const text = stdout + '\n' + stderr;
    const frames = [...stdout.matchAll(/TFC MENU (FRAME|BLOCKED) (\d+)/g)].slice(-2);
    const worldFrames = [...stdout.matchAll(/TFC WORLD (FRAME|BLOCKED) (\d+)/g)].slice(-2);
    const webServer = state?.tfcClient?.webServer ?? null;
    return [
      { name: 'Защита Registrate применена', status: text.includes(APPLIED) ? 'passed' : 'failed' },
      {
        name: 'Ошибки защиты и наблюдателя меню отсутствуют',
        status: /TFC (?:REGISTRATE GUARD|MENU PROBE) FAIL/.test(text) ? 'failed' : 'passed',
      },
      ...(options.webServer === true
        ? []
        : [
            {
              name: 'Веб-сервер KubeJS выключен',
              status: webServer?.enabled === false ? 'passed' : 'failed',
            },
          ]),
      ...(options.world
        ? [
            {
              name: 'Наблюдатель отрисовки мира применён',
              status: text.includes('TFC WORLD PROBE APPLIED renderLevel-return') ? 'passed' : 'failed',
            },
            {
              name: 'Мир отрисован без экрана загрузки и overlay',
              status:
                worldFrames.length === 2 &&
                worldFrames.every((frame) => frame[1] === 'FRAME') &&
                Number(worldFrames[1][2]) > Number(worldFrames[0][2])
                  ? 'passed'
                  : 'failed',
            },
          ]
        : []),
      ...(options.menu === false
        ? []
        : [
            {
              name: 'Два кадра видимого меню',
              status:
                text.includes('TFC MENU PROBE APPLIED render-return') &&
                frames.length === 2 &&
                frames.every((frame) => frame[1] === 'FRAME') &&
                Number(frames[1][2]) - Number(frames[0][2]) >= 1000
                  ? 'passed'
                  : 'failed',
            },
          ]),
    ];
  },
};
