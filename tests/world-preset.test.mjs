import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gunzipSync } from 'node:zlib';
import { worldPreset } from '../adapters/world-preset.mjs';

/** Минимальный ZIP с одной несжатой записью version.json ванильного клиента. */
function versionJar(version) {
  const name = Buffer.from('version.json');
  const data = Buffer.from(JSON.stringify(version));
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  crc = (crc ^ 0xffffffff) >>> 0;
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(20, 4);
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12);
  end.writeUInt32LE(local.length + name.length + data.length, 16);
  return Buffer.concat([local, name, data, central, name, end]);
}

test('world-preset пишет level.dat в gzip-формате, который читает Minecraft', async (context) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'stand-world-preset-'));
  context.after(() => fs.rm(root, { recursive: true, force: true }));
  const version = 'fixture';
  const directory = path.join(root, 'versions', version);
  await fs.mkdir(directory, { recursive: true });
  await fs.writeFile(path.join(directory, `${version}.json`), JSON.stringify({ id: version }));
  await fs.writeFile(path.join(directory, `${version}.jar`), versionJar({ world_version: 3955, name: '1.21.1' }));
  const state = {};
  await worldPreset.prepare(
    { game: root, step: { kind: 'client', client: { quickPlay: true, version } }, state },
    { dimensions: { 'minecraft:overworld': { type: 'minecraft:overworld', generator: { type: 'minecraft:flat' } } } },
  );
  const bytes = await fs.readFile(path.join(root, 'saves', state.worldPreset.world, 'level.dat'));
  const nbt = gunzipSync(bytes);
  assert.deepEqual(nbt.subarray(0, 10), Buffer.from('0a00000a000444617461', 'hex'));
  assert.ok(nbt.includes(Buffer.from('DataVersion')));
  assert.ok(nbt.includes(Buffer.from('minecraft:flat')));
});
