/** Узкий источник Scripts 0.2.2. Каталог назначает только владелец, из запроса пути не принимаются. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { readBounded } from '../artifact-v1.mjs';
import { digest } from '../passport.mjs';
import { historyPage } from '../history.mjs';

const legacyId = /^\d{8}-\d{6}-[a-f0-9]{4}$/;
const remoteId = /^stand-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const sha = /^[a-f0-9]{64}$/;
function requireAccess(ok) {
  if (!ok) throw new Error('История прежней очереди недоступна');
}
async function grant(file) {
  const stat = await fs.lstat(file);
  requireAccess(stat.isFile() && stat.uid === process.getuid() && !(stat.mode & 0o077));
  const data = JSON.parse(await readBounded(path.dirname(file), path.basename(file), 4096));
  requireAccess(
    Number.isSafeInteger(data.until) &&
      data.until > Date.now() &&
      path.isAbsolute(data.root) &&
      ['frontend', 'worker'].includes(data.kind) &&
      typeof data.nodeId === 'string' &&
      /^[a-zA-Z0-9_-]{1,48}$/.test(data.nodeId),
  );
  const root = await fs.lstat(data.root),
    jobs = await fs.lstat(path.join(data.root, 'jobs'));
  for (const dir of [root, jobs])
    requireAccess(dir.isDirectory() && dir.uid === process.getuid() && !(dir.mode & 0o022));
  return data;
}

async function entry({ root, nodeId, kind }, id) {
  const read = async (file) => {
    try {
      return JSON.parse(await readBounded(root, 'jobs/' + id + '/' + file, 2 ** 20));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return null;
    }
  };
  const job = await read('job.json');
  requireAccess(job?.id === id);
  if (kind === 'worker') {
    requireAccess(
      typeof job.key === 'string' && job.key.trim() && typeof job.ref?.sha256 === 'string' && sha.test(job.ref.sha256),
    );
    const { key, ref, name, state, createdAt, verdict, note } = job;
    return { id, key, ref, name, state, createdAt, verdict, note, binding: { nodeId }, submission: 'confirmed' };
  }
  requireAccess(['server', 'client'].includes(job.kind));
  const intent = await read('submission.json');
  const prepared = await read('standalone/prepared.json');
  const receipt = (await read('standalone/submitted.json'))?.job;
  const remote = receipt?.id ?? job.standaloneId;
  const frozen = prepared?.frozen?.ref;
  // Подготовка и даже локально записанный ключ ещё не доказывают приём на worker.
  const derived =
    frozen && typeof prepared.directory === 'string'
      ? digest({ directory: prepared.directory, ref: frozen })
      : undefined;
  const key = intent?.key ?? derived ?? receipt?.key;
  const ref = frozen?.sha256 ?? intent?.sha256 ?? receipt?.ref?.sha256;
  requireAccess(!intent || intent.id === id);
  requireAccess(remote == null || (typeof remote === 'string' && remoteId.test(remote)));
  requireAccess(ref === undefined || (typeof ref === 'string' && sha.test(ref)));
  const confirmed =
    remote &&
    receipt?.id === remote &&
    typeof key === 'string' &&
    key &&
    receipt.key === key &&
    (!derived || derived === key) &&
    (intent?.key || derived) &&
    ref &&
    receipt.ref?.sha256 === ref &&
    (!intent?.sha256 || intent.sha256 === ref) &&
    (!job.standaloneId || job.standaloneId === remote);
  const name = prepared?.frozen?.job?.id;
  return {
    id,
    key,
    ref: { sha256: ref },
    remoteId: remote,
    state: job.state,
    createdAt: job.createdAt,
    name: typeof name === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(name) ? name : job.kind,
    note: typeof job.note === 'string' ? job.note : '',
    binding: { nodeId },
    submission: confirmed ? 'confirmed' : 'outcome_unknown',
  };
}
export async function legacyHistory(file, q, offset, signal) {
  const policy = await grant(file);
  const pattern = policy.kind === 'worker' ? remoteId : legacyId;
  const ids = (await fs.readdir(path.join(policy.root, 'jobs'))).filter((id) => pattern.test(id));
  const records = [];
  let skipped = 0;
  for (let i = 0; i < ids.length; i += 8) {
    signal.throwIfAborted();
    requireAccess(Date.now() < policy.until);
    await Promise.all(
      ids.slice(i, i + 8).map(async (id) => {
        try {
          records.push(await entry(policy, id));
        } catch {
          skipped++;
        }
      }),
    );
  }
  signal.throwIfAborted();
  requireAccess(digest(await grant(file)) === digest(policy));
  return historyPage(q, offset, records, {
    legacy: true,
    expiresAt: policy.until,
    boot: digest(policy),
    nodeId: policy.nodeId,
    skipped,
    role: policy.kind,
    reason: 'Архив без гарантии полноты и без барьера постановки',
  });
}
