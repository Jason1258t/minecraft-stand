/** Описания версий Minecraft → команда запуска, как у официального лаунчера; без сети и без TFC. */
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { relativeFile } from './files.mjs';

const OS = { linux: 'linux', darwin: 'osx', win32: 'windows' };
const ARCH = { x64: 'x86_64', arm64: 'arm64', ia32: 'x86' };
const SEPARATOR = process.platform === 'win32' ? ';' : ':';
const VERSION_ID = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;

export function checkVersionId(id, label = 'version') {
  if (typeof id !== 'string' || !VERSION_ID.test(id)) throw new Error(`${label}: недопустимый id версии`);
  return id;
}

/** Офлайн UUID по алгоритму Minecraft: FTB Chunks не принимает нулевой профиль. */
export function offlineUuid(player) {
  const bytes = createHash('md5').update(`OfflinePlayer:${player}`).digest();
  bytes[6] = (bytes[6] & 15) | 48;
  bytes[8] = (bytes[8] & 63) | 128;
  return bytes.toString('hex');
}

/** Правила version.json для ОС worker; features — только объявленные стендом. */
export function allowed(rules, features = {}, platform = { os: OS[process.platform], arch: ARCH[process.arch] }) {
  if (!rules?.length) return true;
  let ok = false;
  for (const rule of rules) {
    if (rule.os?.name && rule.os.name !== platform.os) continue;
    if (rule.os?.arch && rule.os.arch !== platform.arch) continue;
    if (rule.features && !Object.entries(rule.features).every(([k, v]) => Boolean(features[k]) === v)) continue;
    ok = rule.action === 'allow';
  }
  return ok;
}

/** «group:name:version[:classifier][@ext]» → относительный путь в libraries/ */
export function mavenPath(name) {
  const [coords, ext = 'jar'] = name.split('@');
  const [group, artifact, version, classifier] = coords.split(':');
  if (!group || !artifact || !version) throw new Error(`Неверная библиотека ${name}`);
  return relativeFile(
    [...group.split('.'), artifact, version, `${artifact}-${version}${classifier ? `-${classifier}` : ''}.${ext}`].join(
      '/',
    ),
  );
}

async function readVersion(game, id) {
  checkVersionId(id);
  const file = path.join(game, 'versions', id, `${id}.json`);
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

/** Цепочка inheritsFrom от загрузчика к ванильной версии (не больше 8 уровней). */
export async function versionChain(game, id) {
  const chain = [];
  for (let current = id; current; current = chain.at(-1).inheritsFrom) {
    if (chain.length >= 8 || chain.some((v) => v.id === current)) throw new Error('Цикл inheritsFrom');
    chain.push({ ...(await readVersion(game, current)), id: current });
  }
  return chain;
}

/** Classpath: сначала библиотеки потомка, повторы group:artifact:classifier отбрасываются. */
export function classpath(chain, game, features = {}) {
  const seen = new Set();
  const files = [];
  for (const version of chain)
    for (const lib of version.libraries ?? []) {
      if (!allowed(lib.rules, features)) continue;
      // Старые natives-классификаторы распаковывает лаунчер; современные LWJGL — обычные библиотеки.
      if (lib.natives) continue;
      const [group, artifact, , classifier] = lib.name.split(':');
      const key = `${group}:${artifact}:${classifier ?? ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const rel = lib.downloads?.artifact?.path ? relativeFile(lib.downloads.artifact.path) : mavenPath(lib.name);
      files.push(path.join(game, 'libraries', rel));
    }
  return files;
}

/**
 * Ванильный клиент в classpath — копией `versions/<version>/<version>.jar`, как у официального лаунчера.
 * Имя обязательно совпадает с запускаемой версией: `-DignoreList` загрузчика исключает `${version_name}.jar`
 * из слоя модулей, иначе ванильные пакеты конфликтуют с модулем minecraft.
 */
async function versionJar(game, version, rootId) {
  const source = path.join(game, 'versions', rootId, `${rootId}.jar`);
  const target = path.join(game, 'versions', version, `${version}.jar`);
  if (version === rootId) return source;
  await fs.mkdir(path.dirname(target), { recursive: true });
  const have = await fs.stat(target).catch(() => null);
  const want = await fs.stat(source).catch(() => null);
  if (!want?.isFile()) return target;
  if (!have || have.size !== want.size) await fs.copyFile(source, target);
  return target;
}

/**
 * Полная команда клиента: { mainClass, jvm, game, missing }. Ванильный jar родительской версии — в конце classpath,
 * как у официального лаунчера (часть модов читает его version.json).
 */
export async function clientLaunch({ game, version, natives, player = 'StandTest', size = [1280, 720], extra = {} }) {
  const chain = await versionChain(game, version);
  const root = chain.at(-1);
  const features = { has_custom_resolution: true };
  const jar = await versionJar(game, version, root.id);
  const cp = [...classpath(chain, game, features), jar];
  const missing = [];
  for (const file of cp) await fs.access(file).catch(() => missing.push(path.relative(game, file)));
  const vars = {
    natives_directory: natives,
    launcher_name: 'minecraft-stand',
    launcher_version: '1',
    classpath: cp.join(SEPARATOR),
    classpath_separator: SEPARATOR,
    library_directory: path.join(game, 'libraries'),
    version_name: version,
    version_type: 'release',
    game_directory: game,
    assets_root: path.join(game, 'assets'),
    assets_index_name: chain.find((v) => v.assetIndex)?.assetIndex.id ?? root.assets,
    auth_player_name: player,
    // Офлайн-профиль: фиксированный UUID, никаких токенов и обращений к сервисам аутентификации.
    auth_uuid: offlineUuid(player),
    auth_access_token: '0',
    auth_xuid: '0',
    clientid: '0',
    user_type: 'legacy',
    resolution_width: String(size[0]),
    resolution_height: String(size[1]),
    ...extra,
  };
  const sub = (s) => s.replace(/\$\{(\w+)\}/g, (match, key) => vars[key] ?? match);
  const expand = (args) =>
    (args ?? []).flatMap((a) => {
      if (typeof a === 'string') return [sub(a)];
      if (!allowed(a.rules, features)) return [];
      return (Array.isArray(a.value) ? a.value : [a.value]).map(sub);
    });
  const mainClass = chain.find((v) => v.mainClass)?.mainClass;
  if (!mainClass) throw new Error('В описании версии нет mainClass');
  const ordered = [...chain].reverse();
  return {
    mainClass,
    jvm: ordered.flatMap((v) => expand(v.arguments?.jvm)),
    game: ordered.flatMap((v) => expand(v.arguments?.game)),
    missing,
  };
}
