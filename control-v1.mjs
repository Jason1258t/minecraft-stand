/** Приватный сокет worker. Авторизация и аудит внешнего запроса принадлежат шлюзу. */
import { digest } from './passport.mjs';
import { MAX_ARTIFACT_BYTES, readArtifact, readBounded } from './artifact-v1.mjs';

async function frames({ job, store, root }) {
  if (job.state !== 'done' || !job.runId) return [];
  const base = `jobs/${job.id}/results/${job.runId}`;
  const result = JSON.parse(await readBounded(root, base + '/result.json', MAX_ARTIFACT_BYTES));
  if (result.runId !== job.runId || result.job.sha256 !== job.ref.sha256) return [];
  const files = [];
  for (const { step, outputs } of result.steps) {
    if (!job.steps.some((s) => s.id === step && s.kind === 'client')) continue;
    for (const group of ['frames', 'screenshots']) {
      if (!outputs?.[group]) continue;
      for (const { path: name, size, sha256 } of (await store.tree(outputs[group])).files) {
        if (!/^[a-zA-Z0-9_-][a-zA-Z0-9_. -]{0,180}\.png$/i.test(name) || size < 8 || size > MAX_ARTIFACT_BYTES)
          continue;
        const id = digest({ job: job.id, run: job.runId, step, group, name, size, sha256 });
        files.push({ id, name, step, size, sha256, relative: `${base}/${step}/${group}/${name}` });
      }
    }
  }
  return files;
}

export async function handleArtifacts({ job, method, url, reply, store, root }) {
  reply.setHeader('Cache-Control', 'no-store');
  reply.setHeader('X-Content-Type-Options', 'nosniff');
  const route = `/jobs/${job.id}/artifacts`;
  const id = url.pathname.slice(route.length + 1);
  try {
    if (
      method === 'GET' &&
      !url.search &&
      (url.pathname === route || (url.pathname === route + '/' + id && /^[a-f0-9]{64}$/.test(id)))
    ) {
      const files = await frames({ job, store, root });
      if (!id) {
        reply.setHeader('Content-Type', 'application/json; charset=utf-8');
        reply.end(JSON.stringify({ files: files.map(({ relative, ...file }) => file) }));
        return;
      }
      const matches = files.filter((f) => f.id === id);
      if (matches.length === 1) {
        const [file] = matches;
        const bytes = await readArtifact(root, file.relative, file);
        if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') {
          reply.setHeader('Content-Type', 'application/octet-stream');
          reply.setHeader('Content-Disposition', 'attachment; filename="frame.png"');
          reply.setHeader('Content-Length', bytes.length);
          reply.end(bytes);
          return;
        }
      }
    }
  } catch {
    // Одинаковый ответ при отсутствии, повреждении или недоступности, без путей хоста.
  }
  reply.statusCode = 404;
  reply.end(JSON.stringify({ error: 'Артефакт недоступен' }));
}
