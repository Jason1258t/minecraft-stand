/** Совместимость NeoForge и сборки: профили конфигов, которые иначе правят руками перед каждым прогоном. */
import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Скаляр TOML: меняется первое объявление ключа (FML держит свои ключи в корне), остальной файл — комментарии,
 * таблицы и порядок ключей — сохраняется дословно. Нет ключа — он добавляется в корень до первой таблицы.
 */
export function setTomlScalar(source, key, value) {
  const pattern = new RegExp(`^([ \t]*(?:${key}|"${key}"|'${key}')[ \t]*=[ \t]*)([^\n#]*)`, 'm');
  if (pattern.test(source)) return source.replace(pattern, (_, lead) => `${lead}${value}`);
  const table = source.search(/^[ \t]*\[/m);
  const head = table < 0 ? source : source.slice(0, table);
  const tail = table < 0 ? '' : source.slice(table);
  const separator = head && !head.endsWith('\n') ? '\n' : '';
  return `${head}${separator}${key} = ${value}\n${tail}`;
}

async function readOr(file, empty) {
  return fs.readFile(file, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return empty;
    throw error;
  });
}

async function write(file, content) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

/** config/fml.toml: число потоков загрузчика и проверка версии (на слабом хосте стенда потоки убавляют). */
export const fml = {
  validate(step, options) {
    if (options.maxThreads !== undefined && (!Number.isSafeInteger(options.maxThreads) || options.maxThreads < 1))
      throw new Error('fml.maxThreads: положительное целое');
    if (options.disableVersionCheck !== undefined && typeof options.disableVersionCheck !== 'boolean')
      throw new Error('fml.disableVersionCheck: логическое значение');
  },
  async prepare({ game }, options) {
    const file = path.join(game, 'config', 'fml.toml');
    let source = await readOr(file, '');
    if (options.maxThreads !== undefined) source = setTomlScalar(source, 'maxThreads', String(options.maxThreads));
    if (options.disableVersionCheck !== undefined)
      source = setTomlScalar(source, 'disableVersionCheck', options.disableVersionCheck ? 'true' : 'false');
    if (source) await write(file, source);
  },
};

/** config/voxy-config.json: дальний ландшафт на программном рендере стоит минуты до первого кадра. */
export const voxy = {
  validate(step, options) {
    for (const key of ['enabled', 'rendering', 'ingest'])
      if (options[key] !== undefined && typeof options[key] !== 'boolean')
        throw new Error(`voxy.${key}: логическое значение`);
  },
  async prepare({ game }, options) {
    const file = path.join(game, 'config', 'voxy-config.json');
    const current = await readOr(file, null);
    const config = current === null ? {} : JSON.parse(current);
    await write(
      file,
      JSON.stringify(
        {
          ...config,
          enabled: options.enabled ?? false,
          enable_rendering: options.rendering ?? false,
          ingest_enabled: options.ingest ?? false,
        },
        null,
        2,
      ) + '\n',
    );
  },
};

/** config/fancymenu/options.txt: приветственный экран мода поверх меню. */
export const fancymenu = {
  validate(step, options) {
    if (options.welcome !== undefined && typeof options.welcome !== 'boolean')
      throw new Error('fancymenu.welcome: логическое значение');
  },
  async prepare({ game }, options) {
    const file = path.join(game, 'config', 'fancymenu', 'options.txt');
    const source = await readOr(file, '##[tutorial]\n');
    const line = `B:show_welcome_screen = '${options.welcome ?? false}';`;
    const next = /^B:show_welcome_screen\s*=/m.test(source)
      ? source.replace(/^B:show_welcome_screen\s*=.*$/m, line)
      : `${source.replace(/\n?$/, '\n')}${line}\n`;
    await write(file, next);
  },
};
