const $ = (selector) => document.querySelector(selector);
const main = $('main');
const modal = $('dialog');
const pages = { overview: 'Обзор', live: 'Сессия', history: 'Результаты' };
const paths = {
  overview: 'M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z',
  live: 'M2 12h5l3-9 4 18 3-9h5',
  history: 'M3 11a9 9 0 1 1 2 7M3 5v6h6M12 7v5l4 2',
  server: 'M3 4h18v6H3z M3 14h18v6H3z M6 7h1M6 17h1',
  client: 'M2 4h20v13H2zM12 17v4M8 21h8',
  right: 'm9 6 6 6-6 6',
  arrow: 'M3 12h17m-6-6 6 6-6 6',
  check: 'm5 12 4 4 10-10',
  clock: 'M12 7v5l3 2M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0',
  layers: 'M2 7l10-5 10 5-10 5zM2 12l10 5 10-5M2 17l10 5 10-5',
  chip: 'M5 5h14v14H5zM9 9h6v6H9zM9 2v3m6-3v3M9 19v3m6-3v3M2 9h3m-3 6h3m14-6h3m-3 6h3',
  disk: 'M2 14l4-9h12l4 9v5H2zM2 14h20M6 16.5h1',
  calendar: 'M3 5h18v16H3zM7 3v4m10-4v4M3 10h18',
  queue: 'M8 6h13M8 12h13M8 18h13M3 6h.5M3 12h.5M3 18h.5',
  copy: 'M9 9h12v12H9zM15 5V3H3v12h2',
  close: 'M5 5l14 14M19 5 5 19',
  compare: 'M3 7h17l-4-4M21 17H4l4 4',
  filter: 'M3 7h6m4 0h8M3 17h12m4 0h2M9 5h4v4H9zM15 15h4v4h-4z',
  terminal: 'm4 6 6 6-6 6m9 0h7',
  file: 'M5 2h10l4 4v16H5zM9 11h6M9 15h5',
};
function icon(name) {
  return `<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${paths[name]}"/></svg>`;
}
function short(value) {
  return value.startsWith('stand-') ? value.slice(0, 14) : value.slice(0, 10);
}
function code(value) {
  return `<button class="hash" data-action="hash" data-value="${escapeText(value)}" aria-label="Показать полностью и скопировать ${escapeText(short(value))}">${escapeText(short(value))} ${icon('copy')}</button>`;
}
function action(key, text, cls = '') {
  return `<button class="btn ${cls}" data-action="${key}">${text}</button>`;
}
function details(label, value) {
  return `<div class="detail"><span>${escapeText(label)}</span>${value}</div>`;
}
const account = $('#about');
const cache = new Map();
let user,
  snapshot,
  stream,
  stale = true,
  selected,
  comparison,
  previousPage,
  before,
  loading = false;
let currentLog = {};
let tab = 'overview';
let queueType = 'all',
  search = '',
  verdict = '',
  date = '',
  sort = 'new';
const terminal = (job) => ['done', 'error', 'cancelled'].includes(job.state);
const stateNames = {
  running: 'Выполняется',
  queued: 'В очереди',
  done: 'Завершено',
  error: 'Ошибка',
  cancelled: 'Отменено',
};
const verdictNames = {
  passed: 'Пройдено',
  failed: 'Провалено',
  unknown: 'Неизвестно',
  unsupported: 'Не поддерживается',
};
const stageNames = {
  validate: 'Входы',
  prepare: 'Подготовка',
  execute: 'Запуск',
  check: 'Проверки',
  archive: 'Архив',
  finished: 'Итог',
  'step-finished': 'Шаг завершён',
  skipped: 'Пропущен',
};
const fmt = new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const time = (value) => (value ? fmt.format(new Date(value)) : '—');
const day = (value) => new Date(value).toLocaleDateString('sv-SE');
const bytes = (size) =>
  size < 1024 ? size + ' Б' : size < 1048576 ? Math.ceil(size / 1024) + ' КиБ' : (size / 1048576).toFixed(1) + ' МиБ';
function escapeText(value) {
  const node = document.createElement('span');
  node.textContent = String(value ?? '');
  return node.innerHTML.replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}
const e = escapeText;
function show(title, body) {
  $('#modal-heading').textContent = title;
  $('#body').innerHTML = body;
  if (!modal.open) modal.showModal();
}
function failure(error) {
  if (error.status === 401) {
    login();
    return;
  }
  show('Запрос не выполнен', `<p>${e(error.message)}</p>${error.requestId ? code(error.requestId) : ''}`);
}
async function request(path, body, key) {
  const response = await fetch('/api/v1/' + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      'X-Stand': '1',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(key ? { 'Idempotency-Key': key } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(15000),
  });
  if (response.ok && response.headers.has('X-Checksum-SHA256')) return response;
  const data = await response.json();
  if (!response.ok) throw Object.assign(new Error(data.error), { status: response.status, requestId: data.requestId });
  return data;
}
function login() {
  stream?.close();
  pending = null;
  cache.clear();
  snapshot = null;
  user = null;
  selected = null;
  comparison = null;
  currentLog = {};
  before = null;
  modal.close();
  $('nav').replaceChildren();
  account.textContent = 'Войти';
  main.innerHTML = `<section class="login pad"><h1>Вход в консоль</h1>
 <form><label>Ключ доступа<input type="password" name="key" autocomplete="current-password" required></label>
 <button class="btn primary">Войти ${icon('arrow')}</button><p role="alert"></p></form></section>`;
  $('form').onsubmit = async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    try {
      await request('login', { key: form.elements.key.value.trim() });
      form.reset();
      await connect();
    } catch (error) {
      form.querySelector('[role=alert]').textContent = error.message;
    }
  };
}
async function connect() {
  const answer = await request('overview');
  user = answer.user;
  account.textContent = user.name;
  recover();
  update(answer.data);
  stream?.close();
  stream = new EventSource('/api/v1/events');
  stream.onmessage = (event) => update(JSON.parse(event.data));
  stream.onerror = () => {
    update(null);
    if (stream.readyState === EventSource.CLOSED) request('overview').then(connect).catch(failure);
  };
}
function update(data) {
  if (!user) return;
  stale = !data;
  if (data) {
    snapshot = data;
    for (const job of data.jobs) {
      const old = cache.get(job.id);
      cache.set(job.id, old && terminal(old) && old.checks ? { ...job, ...old } : job);
    }
    if (before === undefined || (before === null && cache.size <= 100)) before = data.nextBefore;
  }
  if (!snapshot) return;
  if (!stale && main.contains(document.activeElement) && document.activeElement.matches('select,input')) {
    if (!loading) void refreshDetails();
    return;
  }
  render();
}
function status(job) {
  const ended = terminal(job);
  const label =
    job.cancelRequested && !ended
      ? 'Останавливается'
      : job.state === 'done'
        ? (verdictNames[job.verdict] ?? 'Без итога')
        : stateNames[job.state];
  const passed = job.verdict === 'passed',
    failed = job.state === 'error' || (job.state === 'done' && job.verdict === 'failed');
  const color = stale && !ended ? 'warn' : passed || job.state === 'running' ? 'good' : failed ? 'bad' : 'muted';
  return `<span class="status ${color}">${stale && !ended ? '⚠ Данные устарели' : (job.state === 'running' ? '<i class="pulse"></i>' : icon(passed ? 'check' : failed ? 'close' : 'clock')) + ' ' + e(label)}</span>`;
}
function heading(title) {
  return `<div class="row heading"><h1>${title}</h1>
 <button class="connection" data-action="refresh">${icon('server')} <strong>${e(snapshot.host)}</strong>
 <span class="${stale ? 'warn' : 'good'}">${stale ? '⚠ Нет связи' : '● На связи'}</span><span class="stamp">Снимок ${time(snapshot.observedAt)}</span></button></div>
 ${stale ? '<aside role="alert">Связь потеряна. Показан последний снимок. Управление приостановлено.</aside>' : ''}`;
}
function metrics() {
  const values = snapshot.cpu;
  const points = values.map((v, i) => [i * 3, 42 - v * 0.4].join(',')).join(' ');
  function resource(title, kind, stats) {
    const used = Math.round(100 * (1 - stats.free / stats.total));
    return `<div><span>${icon(kind)}${title}</span><strong>${used} %</strong><small>из ${Math.round(stats.total / 2 ** 30)} ГиБ</small><meter aria-label="${title}" value="${used}" max="100"></meter></div>`;
  }
  return `<section class="metrics" aria-label="Ресурсы хоста"><div><span>${icon('server')}Исполнитель</span><strong>${e(snapshot.identity.version)}</strong><small>${snapshot.current ? 'Слот занят' : snapshot.control?.paused ? 'Пауза' : 'Свободен'}</small></div>
 <div><span>${icon('chip')}Процессор</span><strong>${values.at(-1) ?? '—'} %</strong><svg class="chart" viewBox="0 0 105 44" aria-hidden="true"><polyline points="${points}" stroke="currentColor" fill="none" stroke-width="1.5"/></svg></div>
 ${resource('Память', 'layers', snapshot.memory)}${resource('Диск', 'disk', snapshot.disk)}</section>`;
}
function activeStep(job) {
  return job.events?.findLast((event) => event.step)?.step ?? job.steps[0]?.id;
}
function runSummary(job) {
  if (!job)
    return `<section class="pad row"><h2>${snapshot.control?.paused ? 'Выдача приостановлена' : 'Нет активного испытания'}</h2>${user.role !== 'viewer' ? action('create', 'Новое испытание', 'primary') : ''}</section>`;
  const step = activeStep(job);
  const position = job.steps.findIndex((s) => s.id === step);
  const stages = ['validate', 'prepare', 'execute', 'check', 'archive', 'finished'];
  const stage = job.stage === 'step-finished' ? 'archive' : job.stage;
  const index = stages.indexOf(stage);
  return `<section class="summary"><div class="line"><h2>${e(job.name)}</h2>${status(job)}</div>
 ${job.waiting ? '<p>' + e(job.waiting) + '</p>' : ''}<div class="line secondary">${job.nodeId ? '<b>' + e(job.nodeId) + '</b>' : ''}${code(job.id)}<span>${job.steps[position]?.kind === 'client' ? 'Клиент' : 'Сервер'}</span><span>Шаг ${position + 1} из ${job.steps.length}</span><span>Начало ${time(job.startedAt)}</span></div>
 <ol class="stages">${stages.map((name, i) => `<li ${i === index ? 'aria-current="step"' : ''}>${i < index ? icon('check') : '<b></b>'}${stageNames[name]}</li>`).join('')}</ol>
 ${tab === 'overview' ? `<a class="btn primary" href="#live">Открыть сессию ${icon('arrow')}</a>` : action('manage-' + job.id, 'Управление', 'primary')}</section>`;
}
function item(job) {
  const done = terminal(job);
  const kind = job.steps[0]?.kind;
  const priority = snapshot.control?.priority[job.id] ?? 0;
  return `<button class="item" data-action="${done ? 'result' : 'manage'}-${job.id}" ${selected === job.id && tab === 'history' ? 'aria-current="true"' : ''}>
 ${done ? '' : `<span class="tile">${icon(kind === 'client' ? 'client' : 'server')}</span>`}
 <span class="name">${e(job.name)}<small>${done ? day(job.createdAt) + ' ' + time(job.finishedAt) : '№ ' + job.number + ' · ' + (kind === 'client' ? 'Клиент' : 'Сервер')} · ${e(short(job.id))}${job.dev ? ' · #' + job.dev : ''}${job.nodeId ? ' · ' + e(job.nodeId) : ''}</small>${job.waiting ? '<small class="waiting">' + e(job.waiting) + '</small>' : ''}</span>
 ${done ? status(job) : `<span class="muted">${priority === 0 ? 'Ожидает' : priority > 0 ? 'Высокий' : 'Низкий'}</span>`}${icon('right')}</button>`;
}
const recent = () => [...cache.values()].filter(terminal).sort((a, b) => b.number - a.number);
function rows(jobs, empty) {
  return jobs.length ? jobs.map(item).join('') : `<p class="empty">${empty}</p>`;
}
let liveId;
function currentId() {
  return snapshot?.pool?.nodes.some((n) => n.current && n.current === liveId) ? liveId : snapshot?.current;
}
function poolPanel() {
  if (!snapshot.pool) return '';
  return `<section class="pool" aria-label="Пул исполнителей">${snapshot.pool.nodes
    .map((node, i) => {
      const label = ['home-server', 'Windows', 'Mac'][i];
      const available = node.online && !node.reason;
      return `<article><div class="row"><h2>${i + 1} · ${label}</h2><small>${node.online ? time(node.observedAt) : node.configured === false ? 'Отключён' : 'Нет связи'}</small></div>
   <strong class="${available ? 'ready' : ''}">${e(node.configured === false && node.nodeId === 'windows' ? 'Для подключения нужны WSL2, systemd, лимиты и проверка слота' : (node.reason ?? 'Свободен'))}</strong>
   <small>${node.online ? e(`CPU ${node.cpu ?? '—'}% · доступно ${node.freeMiB} МиБ · резерв ${node.reserveMiB} МиБ`) : 'Нет свежих данных о ресурсах'}</small>
   <small>${node.online ? e(`JVM до ${node.memoryMiB} МиБ · CPU до ${node.cpuQuota}% · ${node.profiles.join(', ')}`) : 'Выдача недоступна'}</small>
   ${node.online ? '<small>' + e(node.platform + ' / ' + node.arch + ' · Java ' + node.java.join(', ') + ' · диск ' + Math.floor(node.freeDiskMiB / 1024) + ' ГиБ') + '</small>' : ''}
   <div class="tools">${node.current ? action('session-' + node.current, e(short(node.current)) + ' ' + icon('arrow')) : ''}
   ${node.configured !== false && user.role === 'admin' ? action('node-' + node.nodeId, node.paused ? 'Возобновить' : 'Пауза', 'quiet') : ''}</div></article>`;
    })
    .join('')}</section>`;
}
function overview() {
  const control = snapshot.control;
  const priority = (id) => control?.priority[id] ?? 0;
  const jobs = [...cache.values()]
    .filter((j) => j.state === 'queued' && (queueType === 'all' || j.steps.some((s) => s.kind === queueType)))
    .sort(
      (a, b) =>
        Number(b.id === control?.lease?.job) - Number(a.id === control?.lease?.job) ||
        priority(b.id) - priority(a.id) ||
        a.number - b.number,
    );
  const lease = control?.lease;
  return (
    heading('Обзор стенда') +
    runSummary(cache.get(currentId())) +
    (snapshot.pool ? poolPanel() : metrics()) +
    `
 <div class="columns"><section><div class="row panel-title"><h2>${icon('queue')}Очередь <small>${jobs.length}</small></h2>${action('filter', icon('filter') + ' Фильтр', 'quiet')}</div>
 ${rows(jobs, queueType === 'all' ? 'Нет ожидающих испытаний' : 'Нет совпадений')}
 <div class="foot">${control?.paused ? 'Пауза выдачи' : 'По приоритету и времени'}${action('dispatch', 'Управление', 'quiet')}</div></section>
 <section><div class="row panel-title"><h2>${icon('history')}Последние результаты</h2><a href="#history">Все ${icon('right')}</a></div>
 ${rows(recent().slice(0, 3), 'Завершённых испытаний пока нет')}</section></div>
 ${snapshot.pool ? '' : `<button class="window" data-action="lease">${icon('calendar')}Окна приёмки <span>${lease ? e(lease.actor) + ' до ' + time(lease.until) : control ? 'Нет резерва' : 'Недоступно'}</span>${icon('right')}</button>`}`
  );
}
function passport(job) {
  return (
    details('Задание', code(job.id)) +
    (job.nodeId ? details('Узел', e(job.nodeId)) : '') +
    details('Декларация', code(job.ref)) +
    (job.pack
      ? details('Снимок', code(job.pack)) +
        details('Кандидат', code(job.candidate)) +
        details('Версии игры, загрузчика и Java', e(job.versions.join(' / '))) +
        details('Runner', e(job.runner.version) + code(job.runner.sha256)) +
        details('Лимиты', job.memoryMiB + ' МиБ · ' + job.seconds + ' с')
      : '') +
    details('Исполнитель', e(job.worker ?? '—')) +
    details('Отправитель', e(job.by || '—')) +
    (job.retryOf ? details('Повтор', code(job.retryOf)) : '') +
    job.steps
      .map(
        (step) =>
          details(
            step.id,
            `<span>${e(step.kind)} ${step.after?.length ? 'после ' + e(step.after.join(', ')) : ''}</span>`,
          ) + (step.parent ? details('Мир-родитель', code(step.parent)) : ''),
      )
      .join('')
  );
}
function live() {
  const job = cache.get(currentId());
  if (!job)
    return (
      heading('Живая сессия') +
      runSummary(null) +
      `<p><a href="#history">Перейти к результатам ${icon('arrow')}</a></p>`
    );
  if (currentLog.id !== job.id) currentLog = { id: job.id, stream: 'latest', query: '', lines: [] };
  const step = currentLog.step ?? activeStep(job);
  return (
    heading('Живая сессия') +
    runSummary(job) +
    `<div class="columns wide"><section>
 <div class="row panel-title"><h2>${icon('terminal')}Журнал</h2>
 <select id="step" aria-label="Шаг">${job.steps.map((s) => option(s.id, s.id, step)).join('')}</select>
 <select id="source" aria-label="Источник журнала">${['latest', 'events', 'stdout', 'stderr'].map((s) => option(s, s === 'events' ? 'События' : s === 'latest' ? 'latest.log' : s, currentLog.stream)).join('')}</select></div>
 <div class="tools"><input type="search" id="query" aria-label="Поиск по журналу" placeholder="Поиск по журналу" value="${e(currentLog.query)}">
 <button class="btn" data-action="warn" aria-pressed="${Boolean(currentLog.warn)}">Предупреждения</button></div>
 <div class="log" tabindex="0" role="region" aria-label="Записи журнала"></div><div class="foot"><span id="count"></span>Событие № ${job.seq}</div></section>
 <section class="pad"><h2>${icon('layers')}Входы прогона</h2>${passport(job)}</section></div>`
  );
}
function option(value, label, current) {
  return `<option value="${e(value)}" ${value === current ? 'selected' : ''}>${e(label)}</option>`;
}
function displayLog() {
  const area = $('.log');
  if (!area) return;
  const lines = currentLog.lines.filter(
    (line) =>
      (!currentLog.warn || /WARN|ERROR|FATAL/i.test(line)) &&
      line.toLowerCase().includes(currentLog.query.toLowerCase()),
  );
  area.textContent =
    lines.join('\n') ||
    (currentLog.available === false ? 'Журнал недоступен' : currentLog.cursor ? 'Совпадений нет' : 'Чтение журнала…');
  $('#count').textContent = 'Строк показано ' + lines.length + ' из ' + currentLog.lines.length;
  area.scrollTop = currentLog.scroll ?? area.scrollHeight;
  area.onscroll = () => {
    currentLog.scroll = area.scrollTop + area.clientHeight >= area.scrollHeight - 4 ? null : area.scrollTop;
  };
}
async function loadLog(job) {
  const state = currentLog;
  const params = new URLSearchParams({
    step: state.step ?? activeStep(job),
    stream: state.stream,
    cursor: state.cursor ?? '',
  });
  const { data } = await request('jobs/' + job.id + '/log?' + params);
  if (state !== currentLog) return;
  Object.assign(state, { ...data, lines: data.lines ?? state.lines });
  displayLog();
}
function checks(job) {
  return (job.checks ?? [])
    .map(
      (step) => `<h3>${e(step.step)} · ${e(step.process)} ${step.duration ? step.duration + ' мс' : ''}</h3>
 ${step.checks.map((check) => details(check.name, `<span class="${check.status === 'passed' ? 'good' : check.status === 'failed' ? 'bad' : 'warn'}">${e({ passed: '✓ PASS', failed: '× FAIL', unknown: '? Неизвестно', unsupported: '— Не поддерживается' }[check.status] ?? check.status)}</span>`)).join('')}
 ${step.error ? `<p class="bad">${e(step.error)}</p>` : ''}`,
    )
    .join('');
}
function exportLink(job, world) {
  if (!user.download || user.role !== 'admin' || !job.receipt) return '';
  const suffix = world ? '/' + world.sha256 : '';
  return `<a class="btn" download href="/api/v1/jobs/${job.id}/archive${suffix}">${world ? 'Скачать мир · ' + bytes(world.size) : 'Скачать отчёт'}</a>`;
}
function resultPanel(job) {
  if (!job) return '<p>Выберите завершённое испытание</p>';
  const other = cache.get(comparison);
  return `<div class="row"><h2>${e(job.name)}</h2>${status(job)}</div>
 <div class="tools"><select class="compare-picker" id="compare" aria-label="Сравнить с прогоном">
 <option value="">${other ? 'Скрыть сравнение' : 'Сравнить с прогоном'}</option>
 ${recent()
   .filter((j) => j.id !== job.id)
   .map((j) => option(j.id, j.name + ' · ' + short(j.id), comparison))
   .join('')}</select>
 ${action('files', icon('file') + ' Файлы · ' + (job.files?.length ?? 0))}
 ${action('manage-' + job.id, 'Действия')}</div>
 ${
   other
     ? `<div class="pair">${[job, other].map((j) => `<div>${status(j)}${checks(j)}${passport(j)}</div>`).join('')}</div>`
     : `${job.error ? `<p class="bad">${e(job.error)}</p>` : ''}
 ${job.direct ? '<p>Квитанция прочитана у исполнителя. Записи в каталоге отчётов нет.</p>' : ''}
 ${job.missingReport ? '<p role="status">Отчёт ещё формируется или недоступен.</p>' : ''}
 ${job.missingReceipt ? '<p>Квитанция результата отсутствует.</p>' : ''}
 ${job.receipt ? details('SHA результата', code(job.receipt.sha256)) + details('SHA паспорта', code(job.receipt.passport)) : ''}
 ${checks(job)}<h3>Паспорт прогона</h3>${passport(job)}
 <h3>Сохранённые миры</h3>${job.worlds?.map((world) => details(world.step, code(world.sha256) + (world.size ? exportLink(job, world) : ''))).join('') || '<p>Нет сохранённых миров</p>'}`
 }`;
}
function filtered() {
  const jobs = recent().filter(
    (j) =>
      (verdict === '' || j.verdict === verdict || j.state === verdict) &&
      (!date || day(j.createdAt) === date) &&
      [j.name, j.id, j.by, j.profile, j.ref, j.dev && '#' + j.dev]
        .join(' ')
        .toLowerCase()
        .includes(search.toLowerCase()),
  );
  return sort === 'new' ? jobs : jobs.reverse();
}
function historySearch() {
  show(
    'Поиск по всем очередям',
    `
 <form id="history-search" autocomplete="off">
 <label>Точный ключ постановки<input name="key" maxlength="200" placeholder="Не вводите ключ доступа"></label>
 <label class="tools"><input type="checkbox" name="consoleKey">Мой ключ операции этой консоли · только текущая очередь</label>
 <div class="filters">
 <label>ID задания<input name="id"></label><label>Dev<input name="dev" placeholder="1205.3"></label>
 <label>Название<input name="name"></label><label>Узел<input name="nodeId" placeholder="mac"></label>
 <label>С начала дня<input type="date" name="from"></label><label>До начала дня<input type="date" name="to"></label>
 <label>Статус<select name="status"><option value="">Любой</option>${Object.entries({ ...stateNames, ...verdictNames })
   .map(([k, v]) => option(k, v, ''))
   .join('')}</select></label>
 <label>Порядок<select name="sort"><option value="desc">Сначала новые</option><option value="asc">Сначала старые</option></select></label>
 </div>
 <label>SHA256 декларации<input name="ref" maxlength="64" pattern="[a-f0-9]{64}"></label>
 <label>Источники через запятую<input name="sources" placeholder="Все зарегистрированные"></label>
 <button class="btn primary">Найти</button></form>
 <div id="matches" role="status"></div>`,
  );
  const form = $('#history-search'),
    out = $('#matches');
  let generation = 0;
  async function find(query) {
    const current = ++generation;
    out.textContent = 'Поиск…';
    try {
      const { data } = await request('history', query);
      if (current !== generation || !out.isConnected) return;
      const title =
        data.outcome === 'found'
          ? 'Найдено · ' + data.total
          : data.outcome === 'not_found_verified'
            ? 'Совпадений нет в проверенной области'
            : 'Исход неизвестен';
      out.innerHTML = `<h3>${e(title)}</h3>
 ${data.conflict ? '<p class="warn">Несколько совпадений. Сверьте ID и источник.</p>' : ''}
 <p>${data.coverage === 'complete' ? 'Проверены выбранные источники' : 'Охват неполный'}. Поиск не разрешает повторную выдачу.</p>
 ${data.reason ? '<p>' + e(data.reason) + '</p>' : ''}
 ${data.scopes
   .map(
     (s) => `<details><summary>${e(s.source)} · ${e(s.total ?? '—')} · ${e(s.reason ?? 'Полная история')}</summary>
 <p>${e(s.nodeId ?? s.role)} · ${e(s.epoch ?? 'Эпоха не подтверждена')} · ${time(s.observedAt)}</p>
 <p class="full">${e(s.identity?.version)} ${e(s.identity?.sha256)}</p></details>`,
   )
   .join('')}
 ${data.jobs
   .map(
     (j) => `<article><h3>${e(j.source)} · ${e(j.name)} ${status(j)}</h3>
 <p>${day(j.createdAt)} ${time(j.createdAt)} · ${e(j.nodeId ?? 'Без узла')} ${e(j.dev.map((d) => '#' + d).join(' '))}</p>
 <p class="full">${e(j.id)}${j.remoteId ? ' → ' + e(j.remoteId) : ''}</p>
 <p class="full">${e(j.ref)}</p>
 ${j.uncertain || j.submission === 'outcome_unknown' ? '<p class="warn">Исход выдачи неизвестен</p>' : ''}
 ${j.source === 'pool' ? action('history-open-' + j.id, 'Открыть карточку', 'quiet') : ''}</article>`,
   )
   .join('')}
 ${data.cursor ? '<button class="btn">Следующая страница</button>' : ''}`;
      if (data.cursor) out.lastElementChild.onclick = () => find({ ...query, cursor: data.cursor });
      out.scrollIntoView({ block: 'start' });
    } catch (error) {
      if (error.status === 401) return login();
      if (current === generation) out.textContent = 'Исход неизвестен. Проверьте поля и доступность источника.';
    }
  }
  form.oninput = () => {
    generation++;
    out.replaceChildren();
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    const q = Object.fromEntries([...new FormData(form)].filter(([, v]) => v));
    if (q.consoleKey) q.consoleKey = true;
    if (q.sources) q.sources = q.sources.split(',').map((s) => s.trim());
    for (const key of ['from', 'to']) if (q[key]) q[key] = new Date(q[key] + 'T00:00:00').toISOString();
    void find(q);
  };
  modal.addEventListener(
    'close',
    () => {
      form.remove();
      out.remove();
    },
    { once: true },
  );
}
function historyPage() {
  return (
    heading('История и результаты') +
    `<div class="columns history"><section>
 <div class="pad">${action('history-search', icon('history') + ' Поиск по всем очередям', 'primary')}</div>
 <div class="pad filters"><input type="search" aria-label="Поиск испытаний" id="search" placeholder="Среди загруженных · задание, профиль, Dev, SHA" value="${e(search)}">
 <select id="verdict" aria-label="Итог">${Object.entries({ '': 'Все итоги', ...verdictNames, cancelled: 'Отменено' })
   .map(([v, n]) => option(v, n, verdict))
   .join('')}</select>
 <input id="date" type="date" aria-label="Дата постановки" value="${e(date)}">
 <select id="sort" aria-label="Порядок">${option('new', 'Сначала новые', sort)}${option('old', 'Сначала старые', sort)}</select></div>
 <div id="rows">${rows(filtered(), 'Совпадений нет')}</div>
 <div class="foot">${action('retention', 'Хранение', 'quiet')}${before ? action('older', 'Загрузить ещё', 'quiet') : ''}</div></section>
 <section class="pad" id="result">${resultPanel(cache.get(selected))}</section></div>`
  );
}
function navigate() {
  const next = location.hash.slice(1);
  tab = Object.hasOwn(pages, next) ? next : 'overview';
  if (tab !== previousPage) {
    previousPage = tab;
    $('nav').innerHTML = Object.entries(pages)
      .map(([key, title]) => `<a href="#${key}" ${key === tab ? 'aria-current="page"' : ''}>${icon(key)}${title}</a>`)
      .join('');
    document.title = pages[tab] + ' · Minecraft Stand';
    window.scrollTo(0, 0);
  }
}
async function load(id) {
  if (!id) return;
  const { data } = await request('jobs/' + id);
  if (user) cache.set(id, data);
  return data;
}
function render() {
  if (!snapshot) return;
  navigate();
  if (tab === 'history' && !selected) selected = recent()[0]?.id;
  const focus = document.activeElement;
  const inside = main.contains(focus);
  const caret = focus?.selectionStart;
  const focusedAction = focus?.dataset.action;
  const view = { overview, live, history: historyPage }[tab]();
  main.innerHTML =
    view + `<footer>Снимок ${time(snapshot.observedAt)}${action('refresh', 'Обновить', 'quiet')}</footer>`;
  if (inside) {
    const next = focus.id
      ? document.getElementById(focus.id)
      : [...main.querySelectorAll('button')].find((btn) => focusedAction && btn.dataset.action === focusedAction);
    next?.focus({ preventScroll: true });
    if (caret != null) next?.setSelectionRange(caret, caret);
  }
  if (tab === 'live') displayLog();
  if (!loading && !stale) void refreshDetails();
}
async function refreshDetails() {
  loading = true;
  try {
    const ids = tab === 'history' ? [selected, comparison] : [currentId()];
    for (const id of ids) {
      if (!id) continue;
      const job = cache.get(id);
      if (!job?.checks || !terminal(job) || (job.missingReport && Date.now() - Date.parse(job.finishedAt) < 30000))
        await load(id);
    }
    if (tab === 'live' && snapshot?.current && cache.get(currentId())) await loadLog(cache.get(currentId()));
    if (!modal.open && !main.contains(document.activeElement)) render();
    else if (tab === 'history' && $('#result') && !$('#result').contains(document.activeElement))
      $('#result').innerHTML = resultPanel(cache.get(selected));
  } catch (error) {
    if (error.status === 401) login();
    else if (snapshot) {
      stale = true;
      render();
    }
  } finally {
    loading = false;
  }
}
function selectJob(id) {
  selected = id;
  comparison = null;
  if (tab === 'history') render();
  else location.hash = 'history';
}
function controls(job) {
  const enabled = user.role !== 'viewer' && !stale;
  const reserve =
    !snapshot.pool &&
    snapshot.control &&
    !snapshot.control.lease &&
    snapshot.profiles.some((p) => p.ref === job.ref && p.window);
  return `${passport(job)}<div class="tools">
 ${enabled && !terminal(job) ? action('cancel', job.state === 'running' ? 'Остановить испытание' : 'Отменить', 'danger') : ''}
 ${enabled && terminal(job) && job.profile && (job.state === 'cancelled' || job.state === 'error' || job.verdict === 'failed') ? action('retry', 'Повторить с новым ID') : ''}
 ${enabled && reserve && !terminal(job) ? action('reserve', 'Зарезервировать окно') : ''}
 ${job.state === 'queued' && snapshot.control && user.role === 'admin' ? action('priority', 'Изменить приоритет') : ''}
 </div>`;
}
let managedId = null;
let pending;
const unresolved = () => 'stand.request.' + user.name;
function recover() {
  const saved = sessionStorage.getItem(unresolved());
  if (!saved) return false;
  pending = { ...JSON.parse(saved), checkOnly: true };
  show(
    'Ответ не получен',
    `<p>Проверьте прежний ключ операции до нового запуска.</p>${code(pending.key)}${action('approve', 'Проверить квитанцию')}`,
  );
  return true;
}
function confirmAction(body, title, message) {
  if (stale) throw new Error('Восстановите соединение перед управлением');
  if (['submit', 'retry'].includes(body.action) && recover()) return;
  pending = { body, key: crypto.randomUUID() };
  show(title, `<p>${e(message)}</p>${action('approve', 'Подтвердить', 'primary')}`);
}
function leasePanel() {
  const { control } = snapshot;
  if (!control) return '<p>Эта версия worker не поддерживает резервирование.</p>';
  const lease = control.lease;
  if (!lease)
    return `<p>Для резервирования откройте задание с разрешённым профилем приёмки.</p>
 ${control.lastLease ? details('Последнее освобождение', time(control.lastLease.releasedAt)) : ''}`;
  const owner = user.name === lease.actor;
  return (
    details('Оператор', e(lease.actor)) +
    details('Клиент', e(lease.client)) +
    details('Задание', code(lease.job)) +
    details('Декларация', code(lease.ref)) +
    details('Срок', time(lease.until)) +
    details('Открытие', time(lease.openedAt)) +
    details('Первая попытка', time(lease.firstAttempt)) +
    details('Последняя попытка', time(lease.lastAttempt)) +
    details('Контрольная точка', time(lease.checkpoint)) +
    details('Повторный вход', lease.rejoin ? 'Ожидается' : 'Не запрошен') +
    `<div class="tools">${
      lease.closing
        ? 'Ожидается освобождение слота'
        : (owner
            ? lease.openedAt
              ? action('access', 'Подключение') +
                action('checkpoint', 'Отметить сохранение') +
                action('rejoin', 'Вернусь')
              : action('open', 'Подтвердить открытие')
            : '') + (owner || user.role === 'admin' ? action('release', 'Закрыть и остановить', 'danger') : '')
    }</div>`
  );
}
function dispatchPanel() {
  const c = snapshot.control;
  return `<p>${c ? (c.paused ? 'Выдача приостановлена' : 'Выдача включена') : 'Версия worker не поддерживает паузу выдачи и приоритеты.'}</p>
 <div class="tools">${user.role !== 'viewer' ? action('create', 'Новое испытание', 'primary') : ''}
 ${user.role === 'admin' && c ? action(c.paused ? 'resume' : 'pause', c.paused ? 'Возобновить' : 'Приостановить выдачу') : ''}</div>`;
}
async function download(id, file) {
  const response = await request('jobs/' + id + '/files/' + file.id);
  const bytes = await response.arrayBuffer();
  const sha = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), (b) =>
    b.toString(16).padStart(2, '0'),
  ).join('');
  if (sha !== response.headers.get('X-Checksum-SHA256')) throw new Error('Сумма файла не совпала');
  const url = URL.createObjectURL(new Blob([bytes], { type: response.headers.get('Content-Type') }));
  const a = document.createElement('a');
  a.href = url;
  a.download = file.name.split('/').pop();
  if (file.frame) {
    show('Кадр испытания', '<img alt="Кадр клиента"><p></p>');
    $('#body img').src = url;
    a.textContent = 'Сохранить кадр';
    $('#body p').append(a);
    modal.addEventListener('close', () => URL.revokeObjectURL(url), { once: true });
  } else {
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
}
async function click(button) {
  const key = button.dataset.action;
  const control = snapshot?.control;
  const revision = control?.revision;
  if (key === 'close') return modal.close();
  if (key === 'account') {
    if (!user) return login();
    return show(
      user.name,
      `<p>${{ viewer: 'Просмотр', operator: 'Оператор', admin: 'Администратор' }[user.role]}</p><div class="tools">${user.role === 'admin' ? action('audit', 'Журнал действий') : ''}${action('logout', 'Выйти')}</div>`,
    );
  }
  if (key === 'logout') {
    await request('logout', {});
    return login();
  }
  if (key === 'history-search') return historySearch();
  if (key.startsWith('history-open-')) {
    modal.close();
    return selectJob(key.slice('history-open-'.length));
  }
  if (key === 'refresh') return connect();
  if (key === 'audit') {
    const { data } = await request('audit');
    return show(
      'Журнал действий',
      data
        .map((row) =>
          details(time(row.time) + ' · ' + row.actor, e(row.operation + ' · ' + row.outcome) + code(row.request)),
        )
        .join(''),
    );
  }
  if (key === 'hash')
    return show('Полное значение', `<p class="full">${e(button.dataset.value)}</p>${action('copy', 'Копировать')}`);
  if (key === 'copy') {
    await navigator.clipboard.writeText($('.full').textContent);
    button.textContent = 'Скопировано';
    return;
  }
  if (key.startsWith('session-')) {
    liveId = key.slice(8);
    location.hash = 'live';
    return render();
  }
  if (key.startsWith('node-')) {
    const node = snapshot.pool.nodes.find((n) => n.nodeId === key.slice(5));
    return confirmAction(
      { action: node.paused ? 'resumeNode' : 'pauseNode', nodeId: node.nodeId, revision },
      button.textContent + ' · ' + node.nodeId,
      'Меняется только выдача новых заданий. Текущая сессия продолжится.',
    );
  }
  if (key === 'dispatch') return show('Управление очередью', dispatchPanel());
  if (key === 'filter')
    return show(
      'Тип испытания',
      `<div class="tools">${[
        ['all', 'Все'],
        ['server', 'Сервер'],
        ['client', 'Клиент'],
      ]
        .map(([value, label]) => action('filter-' + value, label, queueType === value ? 'primary' : ''))
        .join('')}</div>`,
    );
  if (key.startsWith('filter-')) {
    queueType = key.slice(7);
    modal.close();
    return render();
  }
  if (key.startsWith('result-')) return selectJob(key.slice(7));
  if (key.startsWith('manage-')) {
    managedId = key.slice(7);
    const job = await load(managedId);
    return show(job.name, controls(job));
  }
  if (key === 'older') {
    const { data } = await request('overview?before=' + before);
    before = data.nextBefore;
    for (const job of data.jobs) {
      const old = cache.get(job.id);
      cache.set(job.id, old && terminal(old) && old.checks ? { ...job, ...old } : job);
    }
    return render();
  }
  if (key === 'warn') {
    currentLog.warn = !currentLog.warn;
    button.setAttribute('aria-pressed', String(currentLog.warn));
    return displayLog();
  }
  if (key === 'files') {
    const job = cache.get(selected);
    return show(
      'Файлы отчёта',
      `<p>Загрузка по одному файлу. Секреты в текстовых журналах скрываются.</p>
   ${(job.files ?? []).map((f) => details(f.name, code(f.sha256) + bytes(f.size) + (user.download ? action('file-' + f.id, f.frame ? 'Открыть кадр' : 'Скачать') : ''))).join('') || 'Доступных файлов нет'}
   ${exportLink(job)}${user.download ? '' : '<p>Нет права на скачивание.</p>'}`,
    );
  }
  if (key.startsWith('file-'))
    return download(
      selected,
      cache.get(selected).files.find((file) => file.id === key.slice(5)),
    );
  if (key === 'retention') {
    if (snapshot.pool)
      return show(
        'Хранение',
        '<p>План хранения применяется только на самом узле. Уникальные миры и квитанции сохраняются.</p>' +
          snapshot.pool.nodes
            .map((n) => details(n.nodeId, n.retentionDays ? n.retentionDays + ' дн.' : 'нет данных'))
            .join(''),
      );
    let body =
      '<p>Уникальные миры, исходные результаты и квитанции сохраняются. После сверки SHA одинаковые копии журналов можно объединить.</p>';
    if (control && user.role === 'admin') {
      const { data } = await request('actions', { action: 'retention' }, crypto.randomUUID());
      body += details('Срок хранения копий', data.days + ' дн.') + details('Можно освободить', bytes(data.bytes));
      if (data.files.length) {
        body += data.files.map((f) => details(f.name, code(f.id) + bytes(f.size))).join('');
        body += action('dedup', 'Объединить копии');
        pending = { body: { action: 'retention', before: data.before, confirm: data.plan }, key: crypto.randomUUID() };
      }
    } else body += '<p>Предпросмотр требует доступа администратора и поддержки worker.</p>';
    return show('Политика хранения', body);
  }
  if (key === 'dedup')
    return confirmAction(pending.body, 'Объединить копии', 'Проверить и применить показанный план хранения?');
  if (key === 'create') {
    if (user.role === 'viewer') throw new Error('Требуется роль оператора');
    return show(
      'Новое испытание',
      snapshot.profiles.length
        ? `<label>Профиль и закреплённая декларация<select id="profile">${snapshot.profiles.map((p) => option(p.ref, p.name + ' · ' + short(p.ref))).join('')}</select></label>
    <div class="tools">${action('validate', 'Проверить входы', 'primary')}</div>`
        : '<p>Владелец ещё не подключил разрешённые декларации для этой версии worker.</p>',
    );
  }
  if (key === 'validate') {
    const { data } = await request('validate?ref=' + $('#profile').value);
    confirmAction({ action: 'submit', ref: data.ref }, data.name, 'Поставить проверенную декларацию в очередь?');
    $('#body').insertAdjacentHTML(
      'afterbegin',
      passport({ ...data, id: data.name, worker: snapshot.identity.version }),
    );
    return;
  }
  if (key === 'priority')
    return show(
      'Приоритет',
      `<div class="tools">${['Низкий', 'Обычный', 'Высокий'].map((label, i) => action('level' + i, label)).join('')}</div>`,
    );
  if (key.startsWith('level'))
    return confirmAction(
      { action: 'priority', id: managedId, priority: Number(key.slice(5)) - 1, revision },
      'Приоритет',
      button.textContent + ' · ' + managedId,
    );
  if (key === 'access') {
    const { data } = await request('window');
    return show(
      'Приватное подключение',
      data.socket
        ? '<p>Сокет только для этого окна</p>' + code(data.socket)
        : '<p>Канал пока недоступен. Проверьте готовность и настройки профиля.</p>',
    );
  }
  if (key === 'lease') return show('Окно приёмки', leasePanel());
  if (key === 'reserve') {
    const profile = snapshot.profiles.find((p) => p.ref === cache.get(managedId).ref);
    return show(
      'Резерв слота',
      `<p>${e(profile.name)} · ${e(profile.window.port ?? 'Резерв без порта')}</p><label>Клиент<input id="client" maxlength="64" value="${e(profile.window.client)}" ${profile.window.client ? 'readonly' : ''}></label><label>Минуты<input id="minutes" type="number" min="1" max="240" value="30"></label>
 <p>В конце срока worker остановит испытание и освободит слот.</p>${action('book', 'Проверить')}`,
    );
  }
  if (key === 'book')
    return confirmAction(
      { action: 'reserve', id: managedId, revision, client: $('#client').value, minutes: Number($('#minutes').value) },
      'Резерв слота',
      managedId,
    );
  if (['open', 'release', 'checkpoint', 'rejoin'].includes(key)) {
    return confirmAction({ action: key, lease: control.lease.id, revision }, button.textContent, control.lease.job);
  }
  if (['pause', 'resume'].includes(key))
    return confirmAction({ action: key, revision }, button.textContent, 'Изменится выдача следующих заданий.');
  if (['cancel', 'retry'].includes(key))
    return confirmAction({ action: key, id: managedId }, button.textContent, managedId);
  if (key === 'approve') {
    if (stale || !pending) throw new Error('Сначала обновите состояние');
    const intent = pending;
    button.disabled = true;
    const launch = ['submit', 'retry'].includes(intent.body.action);
    const storage = unresolved();
    if (launch) sessionStorage.setItem(storage, JSON.stringify(intent));
    const { data, requestId } = await request(
      intent.checkOnly ? 'reconcile' : 'actions',
      intent.body,
      intent.key,
    ).catch((error) => {
      if (launch && error.status < 500 && error.status !== 401) sessionStorage.removeItem(storage);
      if (launch) intent.checkOnly = true;
      throw error;
    });
    if (launch) sessionStorage.removeItem(storage);
    pending = null;
    show(
      'Ответ исполнителя',
      details('Квитанция', code(requestId)) +
        (data.id ? details('Задание', code(data.id)) : '') +
        (data.state ? details('Состояние', e(stateNames[data.state])) : '') +
        (data.applied ? details('Объединено', bytes(data.bytes)) : ''),
    );
    update((await request('overview')).data);
  }
}
document.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-action]');
  if (button)
    click(button).catch((error) => {
      if (button.dataset.action === 'approve' && pending && (!error.status || error.status >= 500)) {
        show(
          'Ответ не получен',
          `<p>Состояние неизвестно. Проверьте прежний ключ операции.</p>${action('approve', 'Проверить квитанцию')}`,
        );
      } else failure(error);
    });
});
main.addEventListener('input', (event) => {
  const { id, value } = event.target;
  if (id === 'query') {
    currentLog.query = value;
    displayLog();
  }
  if (id === 'search') {
    search = value;
    $('#rows').innerHTML = rows(filtered(), 'Совпадений нет');
  }
});
main.addEventListener('change', (event) => {
  const { id, value } = event.target;
  if (id === 'step' || id === 'source') {
    currentLog = { ...currentLog, [id === 'step' ? 'step' : 'stream']: value, cursor: null, lines: [], scroll: null };
  } else if (id === 'compare') comparison = value;
  else if (id === 'date') date = value;
  else if (id === 'verdict') verdict = value;
  else if (id === 'sort') sort = value;
  else return;
  render();
});
window.addEventListener('hashchange', () => {
  modal.close();
  render();
  main.focus();
});
setInterval(() => {
  if (snapshot && !stale && Date.now() - snapshot.observedAt > 12000) update(null);
}, 3000);
connect().catch(failure);
