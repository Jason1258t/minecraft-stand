/**
 * Творческий мир для входа в клиент по пресету сборки: ровно тот путь, которым TFC делает свой мир по умолчанию.
 * Пресет ищется в kubejs/data сборки, затем в jar модов и, наконец, в клиенте Minecraft; версия данных берётся
 * из version.json этого клиента, иначе DataFixer примет мир за древний и начнёт его переделывать.
 */
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { gzipSync, inflateRawSync } from 'node:zlib';
import { relativeFile } from '../files.mjs';
import { CLIENT_WORLD } from '../minecraft-backends.mjs';

/** Один файл из zip по смещениям: хвост → центральный каталог → запись. */
export function zipEntry(file, name) {
  let handle;
  try {
    handle = openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const read = (position, length) => {
      const buffer = Buffer.alloc(length);
      readSync(handle, buffer, 0, length, position);
      return buffer;
    };
    const size = fstatSync(handle).size;
    const tail = read(Math.max(0, size - 65_557), Math.min(size, 65_557));
    let eocd = tail.length - 22;
    while (eocd >= 0 && tail.readUInt32LE(eocd) !== 0x06054b50) eocd--;
    if (eocd < 0) return null;
    const directory = read(tail.readUInt32LE(eocd + 16), tail.readUInt32LE(eocd + 12));
    for (let p = 0; p + 46 <= directory.length;) {
      const length = directory.readUInt16LE(p + 28);
      if (directory.toString('utf8', p + 46, p + 46 + length) === name) {
        const head = read(directory.readUInt32LE(p + 42), 30);
        const data = read(
          directory.readUInt32LE(p + 42) + 30 + head.readUInt16LE(26) + head.readUInt16LE(28),
          directory.readUInt32LE(p + 20),
        );
        return directory.readUInt16LE(p + 10) === 8 ? inflateRawSync(data) : data;
      }
      p += 46 + length + directory.readUInt16LE(p + 30) + directory.readUInt16LE(p + 32);
    }
    return null;
  } finally {
    closeSync(handle);
  }
}

/** NBT из помеченных значений: [тип, значение(, тип элементов списка)] */
const tag = {
  byte: (v) => [1, v],
  int: (v) => [3, v],
  long: (v) => [4, BigInt(v)],
  double: (v) => [6, v],
  str: (v) => [8, v],
  list: (type, items) => [9, items, type],
  comp: (object) => [10, object],
};

/** JSON датапака → NBT: кодек Minecraft читает числа через NbtOps без оглядки на точный тип. */
export function jsonTag(value) {
  if (typeof value === 'boolean') return tag.byte(value ? 1 : 0);
  if (typeof value === 'string') return tag.str(value);
  if (typeof value === 'number')
    return Number.isInteger(value) ? (Math.abs(value) < 2 ** 31 ? tag.int(value) : tag.long(value)) : tag.double(value);
  if (Array.isArray(value)) {
    const fractional = value.some((x) => typeof x === 'number' && !Number.isInteger(x));
    const items = value.map((x) => (fractional && typeof x === 'number' ? tag.double(x) : jsonTag(x)));
    return tag.list(items[0]?.[0] ?? 0, items);
  }
  return tag.comp(Object.fromEntries(Object.entries(value).map(([k, x]) => [k, jsonTag(x)])));
}

/** Полный NBT-файл (несжатый поток) из дерева тегов. */
export function nbtFile(root) {
  const parts = [];
  const num = (size, write) => {
    const buffer = Buffer.alloc(size);
    write(buffer);
    parts.push(buffer);
  };
  const str = (value) => {
    const bytes = Buffer.from(value, 'utf8');
    num(2, (head) => head.writeUInt16BE(bytes.length));
    parts.push(bytes);
  };
  const payload = ([type, value, element]) => {
    if (type === 1) num(1, (b) => b.writeInt8(value));
    else if (type === 3) num(4, (b) => b.writeInt32BE(value));
    else if (type === 4) num(8, (b) => b.writeBigInt64BE(value));
    else if (type === 6) num(8, (b) => b.writeDoubleBE(value));
    else if (type === 8) str(value);
    else if (type === 9) {
      num(1, (b) => b.writeUInt8(value.length ? element : 0));
      num(4, (b) => b.writeInt32BE(value.length));
      value.forEach(payload);
    } else {
      for (const [key, item] of Object.entries(value)) {
        num(1, (b) => b.writeUInt8(item[0]));
        str(key);
        payload(item);
      }
      num(1, (b) => b.writeUInt8(0));
    }
  };
  num(1, (b) => b.writeUInt8(10));
  str('');
  payload(tag.comp(root));
  return Buffer.concat(parts);
}

/** Пресет мира сборки: из конфига, иначе minecraft:normal; по слоям — kubejs/data, jar модов, клиент Minecraft. */
export async function packPreset(game, mcJar, requested = null) {
  let id = requested;
  if (!id) {
    const config = await fs.readFile(path.join(game, 'config', 'tfc-common.toml'), 'utf8').catch(() => '');
    id = /^\s*defaultWorldPreset\s*=\s*"([^"]+)"/m.exec(config)?.[1];
  }
  id ??= 'minecraft:normal';
  const [namespace, name] = id.includes(':') ? id.split(':') : ['minecraft', id];
  const relative = relativeFile(`data/${namespace}/worldgen/world_preset/${name}.json`);
  const inPack = path.join(game, 'kubejs', relative);
  const fromPack = await fs.readdir(path.join(game, 'kubejs')).catch(() => null);
  if (fromPack) {
    const text = await fs.readFile(inPack, 'utf8').catch(() => null);
    if (text) return { id, json: JSON.parse(text) };
  }
  const modsDir = path.join(game, 'mods');
  const jars = await fs
    .readdir(path.join(game, 'mods'))
    .then((names) => names.filter((n) => n.endsWith('.jar')).map((n) => path.join(modsDir, n)))
    .catch(() => []);
  for (const jar of [...jars.sort(), mcJar]) {
    const bytes = zipEntry(jar, relative);
    if (bytes) return { id, json: JSON.parse(bytes.toString('utf8')) };
  }
  throw new Error(`нет пресета мира ${id} (${relative}) ни в kubejs/data, ни в jar модов, ни в Minecraft`);
}

/**
 * Подключение творческого мира к клиентскому шагу. Мир создаётся новым: только level.dat, остальное игра создаёт
 * сама; initialized=0 — точку появления ищет игра (у TFC — своим поиском по климату). Имя мира одно для всех
 * шагов (`saves/stand`), чтобы сохранённый мир переходил дальше артефактом `world`.
 * options: { preset?: 'tfc:overworld', gameType?: 0|1|2|3 }
 */
export const worldPreset = {
  worlds: ['client'],
  validate(step, options) {
    if (step.kind !== 'client') throw new Error('world-preset: только клиентский шаг');
    if (options.preset !== undefined && (typeof options.preset !== 'string' || !options.preset))
      throw new Error('world-preset.preset: id пресета');
    if (
      options.dimensions !== undefined &&
      (!options.dimensions || typeof options.dimensions !== 'object' || Array.isArray(options.dimensions))
    )
      throw new Error('world-preset.dimensions: объект измерений');
    if (options.gameType !== undefined && !Number.isInteger(options.gameType))
      throw new Error('world-preset.gameType: целое');
  },
  async prepare({ game, step, state }, options) {
    if (step.client?.quickPlay !== true) throw new Error('world-preset требует client.quickPlay: true');
    const world = CLIENT_WORLD;
    // Ванильный клиент — та версия, от которой наследуется запускаемая: у неё есть version.json с world_version.
    const minecraftRoot = path.join(game, 'versions');
    const readJson = async (file) => JSON.parse(await fs.readFile(file, 'utf8').catch(() => 'null'));
    let mcId = step.client.version;
    for (let depth = 0; depth < 8 && mcId; depth++) {
      const json = await readJson(path.join(minecraftRoot, mcId, `${mcId}.json`));
      if (!json?.inheritsFrom) break;
      mcId = json.inheritsFrom;
    }
    const mcJar = path.join(minecraftRoot, mcId, `${mcId}.jar`);
    if (!(await fs.lstat(mcJar).catch(() => null))?.isFile())
      throw new Error(`world-preset: нет ${path.relative(game, mcJar)} — нужен ванильный клиент версии ${mcId}`);
    const version = JSON.parse(zipEntry(mcJar, 'version.json')?.toString('utf8') ?? 'null');
    if (!version?.world_version) throw new Error(`world-preset: в ${mcJar} нет version.json с world_version`);
    const preset = options.dimensions
      ? { id: 'declaration', json: { dimensions: options.dimensions } }
      : await packPreset(game, mcJar, options.preset ?? null);
    const data = {
      DataVersion: tag.int(version.world_version),
      Version: tag.comp({
        Id: tag.int(version.world_version),
        Name: tag.str(version.name ?? version.id),
        Series: tag.str(version.series_id ?? 'main'),
        Snapshot: tag.byte(version.stable === false ? 1 : 0),
      }),
      // Формат хранения Anvil: без него LevelStorageSource.makeLevelSummary — «Unknown data version: 0»
      version: tag.int(19133),
      LevelName: tag.str(world),
      GameType: tag.int(options.gameType ?? 1),
      Difficulty: tag.byte(0),
      allowCommands: tag.byte(1),
      hardcore: tag.byte(0),
      initialized: tag.byte(0),
      confirmedExperimentalSettings: tag.byte(1),
      Time: tag.long(0),
      DayTime: tag.long(6000),
      LastPlayed: tag.long(Date.now()),
      GameRules: tag.comp({
        doDaylightCycle: tag.str('false'),
        doWeatherCycle: tag.str('false'),
        doMobSpawning: tag.str('false'),
      }),
      WorldGenSettings: tag.comp({
        seed: tag.long(randomBytes(6).readUIntBE(0, 6)),
        generate_features: tag.byte(1),
        bonus_chest: tag.byte(0),
        dimensions: jsonTag(preset.json.dimensions),
      }),
    };
    const dir = path.join(game, 'saves', world);
    await fs.mkdir(dir, { recursive: true });
    // LevelStorageSource читает level.dat через NbtIo.readCompressed: несжатый NBT открывает экран восстановления.
    await fs.writeFile(path.join(dir, 'level.dat'), gzipSync(nbtFile({ Data: tag.comp(data) })));
    state.worldPreset = { world, preset: preset.id };
  },
};
