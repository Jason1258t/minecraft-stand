import os from 'node:os';
import fs from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { processAlive } from './process-identity.mjs';

const exec = promisify(execFile);
const MiB = 1048576;
export const order = ['home-server', 'windows', 'mac'];
export const fresh = (time) => Number.isSafeInteger(time) && Math.abs(Date.now() - time) < 10000;
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const percent = (n) => Number.isFinite(n) && n >= 0 && n <= 100;

// Планировщик и сам слот проверяют один контракт. При неизвестных значениях выдача закрыта.
export function requirements(job, ref) {
  return {
    ref: ref.sha256,
    profile: job.resources.profile ?? 'light',
    platform: job.resources.platform,
    arch: job.resources.arch,
    java: job.environment.java.version,
    memoryMiB: job.resources.memoryMiB,
    capabilities: job.resources.capabilities,
    headless: job.steps.every(
      (s) =>
        s.kind === 'server' &&
        ['jvm', 'minecraft-server'].includes(s.backend) &&
        (s.backend !== 'minecraft-server' || s.server?.properties?.['server-ip'] === '127.0.0.1') &&
        !Object.keys(s.env ?? {}).length &&
        !(s.launch?.jvmArgs ?? []).some((a) => /^-Djava.awt.headless=|^-XX:ActiveProcessorCount=/.test(a)),
    ),
  };
}
export function reason(slot, need) {
  if (!slot || !fresh(slot.observedAt)) return 'Нет свежего сигнала';
  if (slot.paused) return 'Пауза узла';
  if (slot.busy) return 'Слот занят';
  if (
    ![slot.memoryMiB, slot.limitMiB, slot.reserveMiB, slot.maxCPU, slot.diskReserveMiB, slot.cpuQuota].every(
      positive,
    ) ||
    ![slot.java, slot.profiles, slot.capabilities, slot.refs].every(Array.isArray) ||
    !['cgroup-v2', 'watchdog'].includes(slot.limits)
  )
    return 'Нет данных о лимитах';
  if (!percent(slot.cpu) || !positive(slot.freeMiB) || !positive(slot.freeDiskMiB) || !slot.limits)
    return 'Нет данных о лимитах';
  if (slot.cpu >= slot.maxCPU) return 'Нагрузка CPU';
  if (slot.freeDiskMiB < slot.diskReserveMiB) return 'Мало места';
  if (
    slot.nodeId === 'windows' &&
    (!positive(slot.vmPeakMiB) || slot.vmPeakMiB < slot.limitMiB + 1024 || slot.reserveMiB < 8192)
  )
    return 'Нет бюджета виртуальной машины';
  if (slot.freeMiB < slot.reserveMiB + (slot.nodeId === 'windows' ? slot.vmPeakMiB : slot.limitMiB))
    return 'Резерв памяти';
  if (!need) return null;
  if (need.owner && (need.owner.nodeId !== slot.nodeId || need.owner.slotId !== slot.slotId))
    return 'Мир закреплён за другим слотом';
  if (!need.headless) return 'Нужен изолированный серверный профиль';
  if ((need.platform && need.platform !== slot.platform) || (need.arch && need.arch !== slot.arch))
    return 'Другая платформа';
  if (need.memoryMiB > slot.memoryMiB) return 'Лимит JVM';
  if (!slot.java.includes(need.java)) return 'Другая Java';
  if (!slot.profiles.includes(need.profile)) return 'Нет профиля';
  if (need.capabilities.some((c) => !slot.capabilities.includes(c))) return 'Нет возможности';
  if (!slot.refs.includes(need.ref)) return 'Декларация не разрешена';
  return null;
}
// Между заданиями переносить авторитетный мир через отправителя нельзя.
export function worldOwner(declaration, jobs, peer) {
  let owner = null;
  for (const { world } of declaration.steps) {
    if (!world?.input && !world?.fromJob) continue;
    const parent = jobs.get(world.fromJob);
    if (
      !parent?.binding ||
      (parent.peer ?? null) !== (peer ?? null) ||
      parent.state !== 'done' ||
      parent.verdict !== 'passed' ||
      !world.input ||
      !parent.worlds?.some((w) => w.step === world.sourceStep && w.sha256 === world.input.sha256)
    )
      throw new Error('Нет подтверждения исходного мира на слоте');
    const { nodeId, slotId } = parent.binding;
    if (owner && (owner.slotId !== slotId || owner.nodeId !== nodeId))
      throw new Error('Миры принадлежат разным слотам');
    owner = { nodeId, slotId };
  }
  return owner;
}
function cpuTimes() {
  let total = 0,
    idle = 0;
  for (const { times } of os.cpus()) {
    idle += times.idle;
    total += Object.values(times).reduce((a, b) => a + b, 0);
  }
  return { total, idle };
}
async function linuxLimits(cfg) {
  const group = (await fs.readFile('/proc/self/cgroup', 'utf8')).trim().match(/^0::(\/.*)$/)?.[1];
  if (!group || group.includes('..')) return false;
  const read = (name) => fs.readFile('/sys/fs/cgroup' + group + '/' + name, 'utf8');
  const [quota, period] = (await read('cpu.max')).trim().split(' ').map(Number);
  const memory = Number(await read('memory.max'));
  return (
    quota > 0 && period > 0 && (quota / period) * 100 <= cfg.cpuQuota && memory > 0 && memory <= cfg.limitMiB * MiB
  );
}
async function available() {
  if (process.platform === 'linux')
    return Math.floor(Number((await fs.readFile('/proc/meminfo', 'utf8')).match(/MemAvailable:\s+(\d+)/)?.[1]) / 1024);
  const { stdout } = await exec('/usr/bin/vm_stat', [], { timeout: 1500 });
  const pages = Number(stdout.match(/Pages free:\s+(\d+)/)?.[1]) + Number(stdout.match(/Pages inactive:\s+(\d+)/)?.[1]);
  return Math.floor((pages * Number(stdout.match(/page size of (\d+)/)?.[1])) / MiB);
}
export function windowsRefs(cfg, jobs, slotId, identity) {
  const confirmed = jobs.get(cfg.confirmedJob);
  if (!cfg.confirmedJob) return [cfg.canaryRef];
  if (
    !confirmed ||
    confirmed.binding?.slotId !== slotId ||
    confirmed.binding?.nodeId !== 'windows' ||
    confirmed.binding.identity?.sha256 !== identity.sha256 ||
    confirmed.ref.sha256 !== cfg.canaryRef ||
    confirmed.state !== 'done' ||
    confirmed.verdict !== 'passed'
  )
    throw new Error('Не подтверждена проверка слота Windows');
  return cfg.refs;
}
export async function makeSlot(root, worker, jobs) {
  const cfg = worker.slot;
  const {
    nodeId,
    reserveMiB = nodeId === 'windows' ? 8192 : 512,
    diskReserveMiB = 2048,
    limitMiB,
    retentionDays = 30,
    cpuQuota,
    maxCPU = 75,
    profiles,
    java,
    refs,
  } = cfg;
  const { memoryMiB, capabilities } = worker;
  const mac = nodeId === 'mac',
    wsl = /microsoft.*wsl2/i.test(os.release());
  if (
    !order.includes(nodeId) ||
    process.platform !== (mac ? 'darwin' : 'linux') ||
    wsl !== (nodeId === 'windows') ||
    ![reserveMiB, diskReserveMiB, limitMiB, cpuQuota, maxCPU].every(positive) ||
    !positive(retentionDays) ||
    retentionDays > 3650 ||
    maxCPU > 100 ||
    memoryMiB + 128 > limitMiB ||
    ![profiles, java, refs].every((a) => Array.isArray(a) && a.length && a.every((v) => typeof v === 'string' && v)) ||
    refs.some((v) => !/^[a-f0-9]{64}$/.test(v)) ||
    (wsl &&
      (!cfg.hostSample ||
        memoryMiB > 6144 ||
        cpuQuota > 400 ||
        reserveMiB < 8192 ||
        !positive(cfg.vmPeakMiB) ||
        cfg.vmPeakMiB < limitMiB + 1024 ||
        !refs.includes(cfg.canaryRef))) ||
    (mac && (profiles.some((p) => p !== 'light') || memoryMiB > 1024 || limitMiB > 1536 || cpuQuota > 100))
  )
    throw new Error('Проверьте ОС, профили и лимиты слота');
  os.setPriority(0, Math.max(os.getPriority(), 10));
  const machine = mac
    ? (await exec('/usr/sbin/ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { timeout: 2000 })).stdout.match(
        /"IOPlatformUUID" = "([^"]+)"/,
      )?.[1]
    : (await fs.readFile('/etc/machine-id', 'utf8')).trim();
  if (!machine) throw new Error('Не удалось определить хост');
  const fingerprint = (id) =>
    createHash('sha256')
      .update(id + ':' + machine)
      .digest('hex');
  const slotId = randomUUID();
  const file = root + '/slot.json';
  try {
    await fs.writeFile(file, JSON.stringify({ nodeId, slotId, host: fingerprint(slotId) }), {
      mode: 0o600,
      flag: 'wx',
    });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  const stored = JSON.parse(await fs.readFile(file, 'utf8'));
  if (stored.nodeId !== nodeId || !stored.slotId || stored.host !== fingerprint(stored.slotId))
    throw new Error('Изменилась принадлежность слота');
  let last = cpuTimes(),
    sampleAt = Date.now(),
    cpu = null;
  return async (busy, paused) => {
    const now = Date.now();
    if (now - sampleAt >= 500) {
      const current = cpuTimes();
      cpu =
        now - sampleAt < 10000 && current.total > last.total
          ? Math.round(100 * (1 - (current.idle - last.idle) / (current.total - last.total)))
          : null;
      last = current;
      sampleAt = now;
    }
    const disk = await fs.statfs(root);
    let freeMiB = await available(),
      load = cpu;
    if (wsl) {
      const host = JSON.parse(await fs.readFile(cfg.hostSample, 'utf8'));
      if (!fresh(host.observedAt) || !positive(host.freeMiB) || !percent(host.cpu))
        throw new Error('Нет свежего сигнала Windows');
      freeMiB = freeMiB >= limitMiB + 256 ? host.freeMiB : 0;
      load = cpu === null ? null : Math.max(cpu, host.cpu);
    }
    return {
      nodeId,
      slotId: stored.slotId,
      retentionDays,
      platform: process.platform,
      arch: process.arch,
      observedAt: now,
      freeMiB,
      cpu: load,
      freeDiskMiB: Math.floor((disk.bavail * disk.bsize) / MiB),
      memoryMiB,
      capabilities,
      profiles,
      java,
      refs: wsl ? windowsRefs(cfg, jobs, stored.slotId, worker.identity) : refs,
      ...(wsl ? { vmPeakMiB: cfg.vmPeakMiB } : {}),
      limitMiB,
      cpuQuota,
      reserveMiB,
      diskReserveMiB,
      maxCPU,
      busy,
      paused,
      limits: mac ? 'watchdog' : (await linuxLimits(cfg)) ? 'cgroup-v2' : null,
    };
  };
}

// На macOS нет cgroup. Контролируем только собственную группу JVM, без остановки пользовательских программ.
export function watchMac(owner, slot, stop) {
  let pending = false,
    closed = false,
    excess = 0;
  const timer = setInterval(async () => {
    if (pending || closed) return;
    pending = true;
    try {
      const { stdout } = await exec('/bin/ps', ['-axo', 'pgid=,rss=,%cpu='], { timeout: 1500, env: { LC_ALL: 'C' } });
      if (closed || !processAlive(owner)) return;
      let cpu = 0,
        kib = 0;
      for (const line of stdout.trim().split('\n')) {
        const [group, rss, load] = line.trim().split(/\s+/).map(Number);
        if (group === owner.pid) {
          cpu += load;
          kib += rss;
        }
      }
      if (!Number.isFinite(cpu + kib) || !kib) throw new Error();
      excess = cpu > slot.cpuQuota ? excess + 1 : 0;
      if (kib > slot.limitMiB * 1024 || excess >= 4) stop('Превышен лимит ресурсов слота');
    } catch {
      if (!closed) stop('Потерян контроль ресурсов слота');
    } finally {
      pending = false;
    }
  }, 500);
  return () => {
    closed = true;
    clearInterval(timer);
  };
}
