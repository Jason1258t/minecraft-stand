import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

// Отдельный приватный Unix-сокет каждого окна для пересылки по уже авторизованному SSH.
export function gameWindow(config, call, record) {
  let current = null;
  let checking = false,
    stopped = false;
  const close = () => {
    if (!current) return;
    const window = current;
    current = null;
    clearTimeout(window.timer);
    window.client?.destroy();
    window.peer?.destroy();
    window.server.close();
    record(window.id, 'закрыт доступ');
  };
  async function allowed() {
    const { lease, revision } = await call('/control');
    if (!lease?.openedAt || lease.closing || lease.until <= Date.now()) return null;
    const profile = config.profiles.find((p) => p.ref === lease.ref && p.stand === true);
    if (!Number.isInteger(profile?.window?.port) || profile.window.client !== lease.client) return null;
    const users = JSON.parse(await fs.readFile(config.users, 'utf8'));
    const owner = users.find(
      (user) =>
        user.name === lease.actor &&
        ['admin', 'operator'].includes(user.role) &&
        (!user.until || user.until > Date.now()),
    );
    if (!owner) return null;
    const { job } = await call('/jobs/' + lease.job);
    if (job.state !== 'running' || job.cancelRequested || job.ref.sha256 !== lease.ref || job.stage !== 'execute')
      return null;
    return { lease, revision, port: profile.window.port };
  }
  async function admit(window, client) {
    if (current !== window || window.client) return client.destroy();
    window.client = client;
    client.on('error', () => client.destroy());
    client.once('close', () => {
      window.peer?.destroy();
      window.client = null;
      window.peer = null;
    });
    try {
      const data = await allowed();
      if (
        !data ||
        data.lease.id !== window.id ||
        current !== window ||
        client.destroyed ||
        (data.lease.lastAttempt && !data.lease.rejoin)
      )
        return client.destroy();
      record(window.id, 'попытка входа');
      await call('/control', { action: 'connect', actor: data.lease.actor, lease: window.id, revision: data.revision });
      if (current !== window || client.destroyed || Date.now() >= data.lease.until) return client.destroy();
      window.peer = net.connect({ host: '127.0.0.1', port: data.port });
      window.peer.once('error', () => client.destroy());
      window.peer.once('close', () => client.destroy());
      window.peer.once('connect', () => {
        try {
          record(window.id, 'соединение установлено');
        } catch {
          client.destroy();
          return;
        }
        client.pipe(window.peer).pipe(client);
      });
    } catch {
      client.destroy();
    }
  }
  async function sync() {
    if (checking) return;
    checking = true;
    try {
      const data = await allowed();
      if (current && current.id !== data?.lease.id) close();
      if (!data || current || stopped) return;
      const { id, until } = data.lease;
      const socket = path.join(config.state, 'play-' + randomBytes(12).toString('hex') + '.sock');
      const window = { id, socket, server: net.createServer((client) => void admit(window, client)) };
      current = window;
      window.timer = setTimeout(close, Math.max(1, until - Date.now()));
      await new Promise((resolve, reject) => {
        window.server.once('error', reject);
        window.server.listen(socket, resolve);
      });
      await fs.chmod(socket, 0o600);
      record(id, 'открыт доступ');
    } catch {
      close();
    } finally {
      checking = false;
    }
  }
  const timer = setInterval(() => void sync(), 1000);
  return {
    sync,
    path: (id) => (current?.id === id ? current.socket : null),
    stop() {
      stopped = true;
      clearInterval(timer);
      close();
    },
  };
}
