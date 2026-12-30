/**
 * Игровые backend client/server поверх общего процесса и lifecycle runner. Конкретная сборка (TFC и др.) задаёт
 * только входы и параметры шага; загрузчик и моды приходят закреплёнными деревьями.
 */
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { relativeFile } from './files.mjs';
import { runProcess } from './process.mjs';
import { clientLaunch, checkVersionId, offlineUuid } from './minecraft.mjs';
import { startDisplay, captureFrame } from './display.mjs';

const invalid = (message) => {
  throw new Error(`Шаг Minecraft: ${message}`);
};
const strings = (values, label) => {
  if (!Array.isArray(values) || values.some((v) => typeof v !== 'string' || v.includes('\0')))
    invalid(`${label}: нужен массив строк`);
};
const seconds = (value, label) => {
  if (value !== undefined && (!Number.isFinite(value) || value < 0 || value > 86400))
    invalid(`${label}: нужно число секунд 0…86400`);
};
const PROPERTY = /^[a-z0-9][a-z0-9.-]{0,63}$/;
const OPTION = /^[A-Za-z0-9_.]{1,64}$/;
const NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;
/** Мир клиента лежит в saves/<имя>; имя фиксировано, чтобы мир передавался между шагами одинаково. */
export const CLIENT_WORLD = 'stand';

function checkScalars(map, pattern, label) {
  if (map === undefined) return;
  if (!map || typeof map !== 'object' || Array.isArray(map)) invalid(`${label}: нужен объект`);
  for (const [key, value] of Object.entries(map)) {
    if (!pattern.test(key)) invalid(`${label}: недопустимый ключ ${key}`);
    if (!['string', 'number', 'boolean'].includes(typeof value) || /[\r\n\0]/.test(String(value)))
      invalid(`${label}.${key}: нужна строка, число или логическое значение без перевода строки`);
  }
}
function checkScenario(scenario, { needsReady }) {
  if (!scenario) {
    if (needsReady) invalid('нужен сценарий с readyText');
    return;
  }
  if (scenario.readyPattern !== undefined) {
    if (typeof scenario.readyPattern !== 'string' || !scenario.readyPattern || scenario.readyPattern.length > 65536)
      invalid('scenario.readyPattern: непустое выражение');
    new RegExp(scenario.readyPattern);
  } else if (typeof scenario.readyText !== 'string' || !scenario.readyText || scenario.readyText.length > 65536)
    invalid('scenario.readyText: нужна непустая строка');
  if (scenario.watch !== undefined) {
    if (!Array.isArray(scenario.watch) || scenario.watch.length > 16) invalid('scenario.watch: до 16 ожиданий');
    for (const watch of scenario.watch) {
      for (const key of ['after', 'until'])
        if (typeof watch?.[key] !== 'string' || !watch[key]) invalid('scenario.watch: строки after/until');
      seconds(watch.timeoutSeconds, 'scenario.watch.timeoutSeconds');
      if (!watch.timeoutSeconds) invalid('scenario.watch.timeoutSeconds: положительное число');
    }
  }
  strings(scenario.commands ?? [], 'scenario.commands');
  if ((scenario.commands ?? []).some((c) => /[\r\n]/.test(c))) invalid('scenario.commands: без перевода строки');
  seconds(scenario.holdSeconds, 'scenario.holdSeconds');
  seconds(scenario.stopGraceSeconds, 'scenario.stopGraceSeconds');
  if (scenario.frames !== undefined) {
    if (!Array.isArray(scenario.frames) || scenario.frames.length > 32) invalid('scenario.frames: до 32 кадров');
    const names = new Set();
    for (const frame of scenario.frames) {
      if (!NAME.test(frame?.name ?? '') || names.has(frame.name)) invalid('scenario.frames: уникальные имена a-z0-9');
      names.add(frame.name);
      seconds(frame.afterReadySeconds, `кадр ${frame.name}`);
      if (frame.minColors !== undefined && (!Number.isSafeInteger(frame.minColors) || frame.minColors < 1))
        invalid(`кадр ${frame.name}: minColors`);
    }
  }
}
function jvmArgs(step, context) {
  const values = { game: context.game, java: context.java, memoryMiB: String(context.resources.memoryMiB) };
  return (step.launch?.jvmArgs ?? []).map((value) =>
    value.replace(/\$\{([^}]+)\}/g, (match, name) => {
      if (!Object.hasOwn(values, name)) throw new Error(`Неизвестная подстановка ${match}`);
      return values[name];
    }),
  );
}
function checkLaunch(step) {
  strings(step.launch?.jvmArgs ?? [], 'launch.jvmArgs');
  if ((step.launch?.jvmArgs ?? []).some((arg) => /^-Xm[xs]/.test(arg)))
    invalid('размер heap задаётся resources.memoryMiB, не флагами launch');
  if (step.launch?.java) relativeFile(step.launch.java);
}
async function javaExecutable(context) {
  const file = path.join(context.java, relativeFile(context.step.launch?.java ?? 'bin/java'));
  if (!(await fs.lstat(file)).isFile()) throw new Error('Нет закреплённого исполняемого файла Java');
  return file;
}
/** Чистое окружение процесса: никаких ключей и адресов установленной службы. */
const baseEnv = (context) => ({
  HOME: path.join(context.game, '.home'),
  JAVA_HOME: context.java,
  PATH: path.join(context.java, 'bin'),
  LANG: 'C.UTF-8',
});
/**
 * Окружение шага (`env` декларации) и добавки адаптеров (`state.env`, например файл кандидата tfc-client).
 * Объявление шага сильнее адаптера: расхождение проверяет сам адаптер, а порядок здесь фиксирован.
 */
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
export function stepEnvironment(context) {
  const values = {};
  for (const [source, map] of [
    ['адаптера', context.state?.env],
    ['шага', context.step.env],
  ]) {
    if (map === undefined || map === null) continue;
    if (!map || typeof map !== 'object' || Array.isArray(map)) invalid(`Окружение ${source}: нужен объект`);
    for (const [key, value] of Object.entries(map)) {
      if (!ENV_NAME.test(key)) invalid(`Окружение ${source}: недопустимое имя ${key}`);
      if (typeof value !== 'string' || /[\r\n\0]/.test(value))
        invalid(`Окружение ${source}.${key}: нужна строка без перевода строки`);
      values[key] = value;
    }
  }
  return values;
}
async function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}
async function readKeyValue(file, separator) {
  const text = await fs.readFile(file, 'utf8').catch((error) => {
    if (error.code !== 'ENOENT') throw error;
    return '';
  });
  const map = new Map();
  for (const line of text.split(/\r?\n/)) {
    if (!line || line.startsWith('#')) continue;
    const at = line.indexOf(separator);
    if (at > 0) map.set(line.slice(0, at), line.slice(at + 1));
  }
  return map;
}
async function writeKeyValue(file, map, separator) {
  await fs.writeFile(file, [...map].map(([k, v]) => `${k}${separator}${v}`).join('\n') + '\n');
}

export const minecraftServerBackend = {
  kinds: ['server'],
  artifacts: { logs: 'logs', world: 'world', crashes: 'crash-reports', game: '.' },
  validate(step) {
    checkLaunch(step);
    strings(step.launch?.args, 'launch.args');
    if (step.server?.acceptEula !== true)
      invalid('server.acceptEula: true — явное согласие с EULA Minecraft (https://aka.ms/MinecraftEULA)');
    checkScalars(step.server.properties, PROPERTY, 'server.properties');
  },
  async prepare(context) {
    const { game, step } = context;
    await fs.mkdir(path.join(game, '.home'), { recursive: true });
    await fs.writeFile(path.join(game, 'eula.txt'), 'eula=true\n');
    const file = path.join(game, 'server.properties');
    const properties = await readKeyValue(file, '=');
    const defaults = { 'online-mode': 'false', 'enable-rcon': 'false', motd: 'minecraft-stand', 'server-ip': '' };
    for (const [key, value] of Object.entries(defaults)) if (!properties.has(key)) properties.set(key, value);
    for (const [key, value] of Object.entries(step.server.properties ?? {})) properties.set(key, String(value));
    if (!step.server.properties?.['server-port']) properties.set('server-port', String(await freePort()));
    await writeKeyValue(file, properties, '=');
  },
  async run(context) {
    checkScenario(context.scenario, { needsReady: false });
    const scenario = context.scenario ?? {};
    return runProcess({
      slot: context.worker?.slot,
      executable: await javaExecutable(context),
      args: [
        `-Xmx${context.resources.memoryMiB}M`,
        ...jvmArgs(context.step, context),
        ...(context.launchExtra ?? []),
        ...context.step.launch.args.map((a) => a.replaceAll('${game}', context.game)),
      ],
      cwd: context.game,
      env: { ...baseEnv(context), ...stepEnvironment(context) },
      signal: context.signal,
      output: context.output,
      // Сервер останавливается собственной командой и сохраняет мир сам.
      scenario: { stopCommand: 'stop', stopGraceSeconds: 120, ...scenario },
      // Адаптеры шага (например, команды по RCON) выполняются после готовности, затем обычная остановка.
      onReady: context.onReady
        ? async (hooks) => {
            await context.onReady(hooks);
            hooks.stop();
          }
        : null,
    });
  },
};

export const minecraftClientBackend = {
  kinds: ['client'],
  capabilities: ['display'],
  artifacts: {
    game: '.',
    logs: 'logs',
    world: `saves/${CLIENT_WORLD}`,
    frames: '.stand-frames',
    screenshots: 'screenshots',
    crashes: 'crash-reports',
  },
  validate(step) {
    checkLaunch(step);
    checkVersionId(step.client?.version, 'client.version');
    strings(step.client.args ?? [], 'client.args');
    checkScalars(step.client.options, OPTION, 'client.options');
    const size = step.client.size ?? [1280, 720];
    if (!Array.isArray(size) || size.length !== 2 || size.some((v) => !Number.isSafeInteger(v) || v < 320 || v > 4096))
      invalid('client.size: [ширина, высота] 320…4096');
    if (step.client.quickPlay !== undefined && typeof step.client.quickPlay !== 'boolean')
      invalid('client.quickPlay: логическое значение');
  },
  async prepare(context) {
    const { game, step, worker } = context;
    if (!worker?.display?.xvfb) throw new Error('Worker не объявил display.xvfb для клиентского шага');
    const profile = await context.prepareClient?.();
    context.signal?.throwIfAborted();
    if (
      context.prepareClient &&
      (!/^[a-zA-Z0-9_]{1,16}$/.test(profile?.player ?? '') ||
        typeof profile.player !== 'string' ||
        profile.uuid !== offlineUuid(profile.player) ||
        step.client.args?.length)
    )
      invalid('Не подтверждён частный офлайн-профиль клиента');
    await fs.mkdir(path.join(game, '.home'), { recursive: true });
    const file = path.join(game, 'options.txt');
    const options = await readKeyValue(file, ':');
    // Первый запуск без экранов-знакомств; overlay сборки или шага может задать свои значения.
    const defaults = { onboardAccessibility: 'false', tutorialStep: 'none', pauseOnLostFocus: 'false', narrator: '0' };
    for (const [key, value] of Object.entries(defaults)) if (!options.has(key)) options.set(key, value);
    for (const [key, value] of Object.entries(step.client.options ?? {})) options.set(key, String(value));
    if (profile?.shortcut !== undefined) {
      if (typeof profile.shortcut !== 'string' || !/^key[.][a-z0-9_.-]{1,80}$/.test(profile.shortcut))
        invalid('Неверное имя клавиши');
      for (const [k, v] of options)
        if (k.startsWith('key_') && v.split(':')[0] === 'key.keyboard.f9' && k !== 'key_' + profile.shortcut)
          invalid('Клавиша F9 занята');
      options.set('key_' + profile.shortcut, 'key.keyboard.f9');
    }
    await writeKeyValue(file, options, ':');
    if (step.client.quickPlay) {
      const level = await fs.lstat(path.join(game, 'saves', CLIENT_WORLD, 'level.dat')).catch(() => null);
      if (!level?.isFile()) throw new Error('quickPlay требует входной мир шага (world.input или world.fromStep)');
    }
    const natives = path.join(path.dirname(game), 'natives');
    await fs.mkdir(natives, { recursive: true });
    const size = step.client.size ?? [1280, 720];
    const launch = await clientLaunch({ game, version: step.client.version, natives, size, player: profile?.player });
    if (profile) {
      for (const [flag, expected] of [
        ['--username', profile.player],
        ['--uuid', profile.uuid],
      ]) {
        const matches = launch.game.filter((v) => v === flag || v.startsWith(flag + '='));
        const i = launch.game.indexOf(flag);
        if (matches.length !== 1 || i < 0 || launch.game[i + 1] !== expected)
          invalid('Аргументы клиента не совпадают с профилем');
      }
    }
    if (profile?.loopbackPort !== undefined) {
      const port = profile.loopbackPort;
      if (
        !Number.isInteger(port) ||
        port < 1024 ||
        port > 65535 ||
        step.client.quickPlay ||
        launch.game.some((v) => /^--(quickPlay|server|port)/i.test(v))
      )
        invalid('Нужен единственный закреплённый локальный сервер');
      launch.game.push('--quickPlayMultiplayer', '127.0.0.1:' + port);
    }
    if (launch.missing.length)
      throw new Error(`В закреплённых деревьях нет библиотек: ${launch.missing.slice(0, 5).join(', ')}`);
    context.state.launch = launch;
    context.state.display = await startDisplay({
      xvfb: worker.display.xvfb,
      dir: path.join(path.dirname(game), 'display'),
      size,
      signal: context.signal,
    });
  },
  async run(context) {
    checkScenario(context.scenario, { needsReady: true });
    const { step, state, scenario } = context;
    const java = await javaExecutable(context);
    // Профиль графики хоста (например, программный Mesa) объявляет worker, а не задание.
    const hostEnv = context.worker.display.env ?? {};
    if (Object.entries(hostEnv).some(([k, v]) => !/^[A-Z_][A-Z0-9_]*$/.test(k) || typeof v !== 'string'))
      throw new Error('worker.display.env: переменные A-Z_ со строковыми значениями');
    const env = { ...baseEnv(context), ...stepEnvironment(context), ...hostEnv, ...state.display.env };
    let finishWindow;
    const frames = [];
    const framesDir = path.join(context.game, '.stand-frames');
    await fs.mkdir(framesDir, { recursive: true });
    const result = await runProcess({
      executable: java,
      args: [
        `-Xmx${context.resources.memoryMiB}M`,
        '-Dstdout.encoding=UTF-8',
        '-Dstderr.encoding=UTF-8',
        ...state.launch.jvm,
        ...(context.launchExtra ?? []),
        ...jvmArgs(step, context),
        state.launch.mainClass,
        ...state.launch.game,
        ...(step.client.quickPlay ? ['--quickPlaySingleplayer', CLIENT_WORLD] : []),
        ...(step.client.args ?? []).map((a) => a.replaceAll('${game}', context.game)),
      ],
      cwd: context.game,
      env,
      signal: context.signal,
      output: context.output,
      // Клиент не читает консоль: остановка — SIGTERM группе, штатный выход через shutdown hook.
      scenario: { stopGraceSeconds: 60, ...scenario, commands: [], stopCommand: undefined },
      async onReady({ stop, exited, signal }, child) {
        let elapsed = 0;
        for (const frame of scenario.frames ?? []) {
          const wait = (frame.afterReadySeconds ?? 0) - elapsed;
          if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait * 1000));
          elapsed = Math.max(elapsed, frame.afterReadySeconds ?? 0);
          if (exited() || signal?.aborted) break;
          const file = path.join(framesDir, `${frame.name}.png`);
          try {
            const { colors } = await captureFrame({ java, env, file, signal });
            frames.push({ name: frame.name, colors, minColors: frame.minColors ?? 16 });
          } catch (error) {
            frames.push({ name: frame.name, error: error.message });
          }
        }
        if (scenario.holdSeconds) await new Promise((resolve) => setTimeout(resolve, scenario.holdSeconds * 1000));
        if (context.onReady && !exited() && !signal?.aborted) await context.onReady({ stop, exited, signal });
        if (context.onClientReady && !exited() && !signal?.aborted)
          finishWindow = await context.onClientReady({
            child,
            display: state.display,
            java,
            game: context.game,
            stop,
            exited,
            signal,
          });
        stop();
      },
    });
    if (finishWindow) await finishWindow();
    // Кадр не снят или однотонный (чёрный экран, пустой Xvfb) — провал приёмки.
    for (const frame of scenario.frames ?? []) {
      const shot = frames.find((f) => f.name === frame.name);
      result.checks.push({
        name: shot?.error
          ? `Кадр ${frame.name}: ${shot.error}`
          : shot
            ? `Кадр ${frame.name}: цветов ${shot.colors}`
            : `Кадр ${frame.name}: не снят`,
        status: shot && !shot.error && shot.colors >= shot.minColors ? 'passed' : 'failed',
      });
    }
    return result;
  },
  async release(context) {
    await context.state.display?.stop();
  },
};
