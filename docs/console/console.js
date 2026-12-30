const $ = (selector) => document.querySelector(selector);
const main = $('main');
const modal = $('dialog');
const { history: results, queue, identity, log, events } = snapshot;
const active = queue[0];
const titles = {
  'world-restart': 'Перезапуск мира',
  'menu-check': 'Проверка меню',
  'save-check': 'Сохранение мира',
  'world-check': 'Проверка мира',
  'first-boot': 'Первый запуск',
};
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
function time(value) {
  return new Date(value).toLocaleTimeString('ru-RU', { timeZone: 'Europe/Moscow' });
}
function short(value) {
  return value.startsWith('stand-') ? value.slice(0, 14) : value.slice(0, 10);
}
function code(value) {
  return `<button class="hash" data-action="hash" data-value="${value}" aria-label="Показать полностью и скопировать ${short(value)}">${short(value)} ${icon('copy')}</button>`;
}
function action(key, text, cls = '') {
  return `<button class="btn ${cls}" data-action="${key}">${text}</button>`;
}
function details(label, value) {
  return `<div class="detail"><span>${label}</span>${value}</div>`;
}
function passport(job) {
  return (
    details('Задание', code(job.id)) +
    details('Декларация', code(job.ref)) +
    details('Снимок', code(job.pack)) +
    details('Кандидат', code(job.candidate)) +
    details('Исполнитель', identity.version) +
    details('SHA инструмента', code(identity.sha256))
  );
}
let stale = false;
let selected = 0;
let comparing = false;
let filter = 'all';
let page;
function status(job) {
  const passed = job.verdict === 'passed';
  return `<span class="status ${passed ? 'good' : 'bad'}">${icon(passed ? 'check' : 'close')} ${passed ? 'Пройдено' : 'Провалено'}</span>`;
}
function liveStatus() {
  return stale ? '⚠ Данные устарели' : '<i class="pulse"></i> Выполняется';
}
function heading(title) {
  return `<div class="row heading"><h1>${title}</h1>
 <button class="connection" data-action="connect">${icon('server')} <strong>local-01</strong><span class="${stale ? 'warn' : 'good'}">${stale ? '⚠ Нет связи' : '● На связи'}</span> <span class="stamp">Снимок ${time(snapshot.date)}</span></button></div>
 ${stale ? `<aside role="alert">Связь потеряна. Последний снимок в ${time(snapshot.date)} МСК. Управление недоступно. ${action('restore', 'Восстановить')}</aside>` : ''}`;
}
function metrics() {
  const values = snapshot.samples;
  const line = values.map((v, i) => [i * 3, 40 - v * 0.65].join(',')).join(' ');
  return `<section class="metrics" aria-label="Ресурсы локальной машины">
 <div><span>${icon('server')}Исполнитель</span><strong>${identity.version}</strong><small>Слот занят</small></div>
 <div><span>${icon('chip')}Процессор</span><strong>${values.at(-1)} %</strong>
 <svg class="chart" viewBox="0 0 105 44" aria-hidden="true"><polyline points="${line}" fill="none" stroke="currentColor" stroke-width="1.6"/></svg></div>
 <div><span>${icon('layers')}Память</span><strong>99 %</strong><small>из 8 ГиБ</small><meter aria-label="Занято памяти" value="99" max="100"></meter></div>
 <div><span>${icon('disk')}Диск</span><strong>79 %</strong><small>из 460 ГиБ</small><meter aria-label="Занято на диске" value="79" max="100"></meter></div></section>`;
}
function stages() {
  return `<ol class="stages"><li>${icon('check')} Входы</li><li>${icon('check')} Запуск</li><li aria-current="step"><b></b>Перезапуск</li><li><b></b>Итог</li></ol>`;
}
function overview() {
  return (
    heading('Обзор стенда') +
    `<section class="hero">
 <canvas width="450" height="166" aria-hidden="true"></canvas>
 <div class="content">
 <div class="line"><span class="status ${stale ? 'warn' : 'good'}">${liveStatus()}</span> ${code(active.id)}</div>
 <h2>${titles[active.name]}</h2>
 <div class="line secondary">${icon('server')} Сервер <em>·</em> Шаг 2 из 2 <em>·</em> JVM fixture</div>
 ${stages()}
 <a class="btn primary" href="#live">Открыть сессию ${icon('arrow')}</a>
 </div></section>
 ${metrics()}
 <div class="columns">
 <section><div class="row panel-title"><h2>${icon('queue')}Очередь <small>2</small></h2>
 ${action('filter', icon('filter') + ' Фильтр', 'quiet')}</div>
 <div id="queue"></div></section>
 <section><div class="row panel-title"><h2>${icon('history')}Последние результаты</h2><a href="#history">Все ${icon('right')}</a></div>
 ${results.map((job, index) => resultRow(job, index)).join('')}</section>
 </div>
 <button class="window" data-action="lease">${icon('calendar')}Окна приёмки <span>Нет данных о резерве</span>${icon('right')}</button>`
  );
}
function kind(job) {
  return job.name === 'menu-check' ? 'client' : 'server';
}
function queueRows() {
  const waiting = queue
    .slice(1)
    .map((job, i) => ({ job, i }))
    .filter(({ job }) => filter === 'all' || kind(job) === filter);
  $('#queue').innerHTML =
    waiting
      .map(
        ({ job, i }) =>
          `<button class="item" data-action="queued-${i + 1}"><span class="tile">${icon(kind(job))}</span><span class="name">${titles[job.name]}<small>${kind(job) === 'client' ? 'Клиент' : 'Сервер'} · ${short(job.id)}</small></span><span class="muted">${i + 1}-й в очереди</span>${icon('right')}</button>`,
      )
      .join('') + `<div class="foot">Порядок выдачи · FIFO ${action('dispatch', 'Управление', 'quiet')}</div>`;
}
function resultRow(job, index) {
  return `<button class="item result" data-action="result-${index}" ${page === 'history' && index === selected ? 'aria-current="true"' : ''}><span class="name">${titles[job.name]}<small>${time(job.time)} · ${short(job.id)}</small></span>${status(job)}${icon('right')}</button>`;
}
function live() {
  return (
    heading('Живая сессия') +
    `<section class="summary">
 <div class="row"><h2>${titles[active.name]}</h2><span class="status ${stale ? 'warn' : 'good'}">${liveStatus()}</span></div>
 ${stages()}</section>
 <div class="columns wide"><section>
 <div class="row panel-title"><h2>${icon('terminal')}Журнал сервера</h2><select aria-label="Источник журнала" id="source"><option>latest.log</option><option>События</option></select></div>
 <div class="tools"><input type="search" aria-label="Поиск по журналу" placeholder="Поиск по журналу"><button class="btn" data-action="warn" aria-pressed="false">Предупреждения</button></div>
 <div class="log" tabindex="0" role="region" aria-label="Записи журнала"></div>
 <div class="foot"><span id="count"></span><span>Снимок · шаг restart</span></div>
 </section><section class="pad"><h2>${icon('layers')}Входы прогона</h2>${passport(active)}
 ${details('Лимит памяти', '256 МиБ')}
 <div class="foot">${action('stop', 'Остановить испытание', 'danger')}</div>
 </section></div>`
  );
}
function updateLog() {
  const eventMode = $('#source').selectedIndex === 1;
  const warning = $('[data-action="warn"]');
  warning.disabled = eventMode;
  const lines = eventMode
    ? events.map((e) => time(e.time) + '  ' + e.stage + '  ' + (e.step || '') + '  ' + (e.verdict || ''))
    : log;
  const query = $('input').value.toLowerCase();
  const area = $('.log');
  area.replaceChildren();
  lines.forEach((text, i) => {
    if (
      !text.toLowerCase().includes(query) ||
      (!eventMode && warning.getAttribute('aria-pressed') === 'true' && !text.includes('[WARN]'))
    )
      return;
    const line = document.createElement('div');
    line.className = text.includes('[WARN]') ? 'warn' : '';
    line.textContent = String(i + 1).padStart(2, '0') + '   ' + text;
    area.append(line);
  });
  $('#count').textContent = 'Строк показано ' + area.childElementCount + ' из ' + lines.length;
  if (!area.childElementCount) area.textContent = 'Совпадений нет. Измените фильтр.';
}
function checkRows(job) {
  return job.checks
    .map(({ step, checks }) =>
      details(
        step === 'start' ? 'Запуск' : 'Перезапуск',
        checks.length
          ? checks
              .map(
                (check) =>
                  `<span class="${check.status === 'passed' ? 'good' : 'bad'}">${check.name} ${check.status === 'passed' ? 'PASS' : 'FAIL'}</span>`,
              )
              .join(' ')
          : 'Пропущен',
      ),
    )
    .join('');
}
function compare(job) {
  const other = results[selected === 0 ? 1 : 0];
  return `<h3>Сравнение с ${short(other.id)}</h3>
 <div class="compare">${[job, other].map((j) => `<div>${code(j.id)}${status(j)}<span>Кандидат</span>${code(j.candidate)}<span>Снимок</span>${code(j.pack)}<span>Версия ${identity.version}</span>${checkRows(j)}</div>`).join('')}</div>
 <p>Один снимок, разные кандидаты. Родительский мир не задан.</p>`;
}
function historyPage() {
  const job = results[selected];
  return (
    heading('История и результаты') +
    `<div class="columns history">
 <section><div class="panel-title"><h2>${icon('history')}30 декабря 2026</h2></div>
 ${results.map(resultRow).join('')}
 <div class="foot">${action('retention', 'Политика хранения', 'quiet')}</div></section>
 <section class="pad">
 <div class="row"><h2>${titles[job.name]}</h2>${status(job)}</div>
 <div class="tools">${action('compare', icon('compare') + (comparing ? 'Скрыть сравнение' : 'Сравнить с ' + short(results[selected === 0 ? 1 : 0].id)))}${action('files', icon('file') + ' Файлы · ' + job.files.length)}</div>
 ${comparing ? compare(job) : `<h3>Проверки</h3>${checkRows(job)}<h3>Паспорт прогона</h3>${passport(job)}${details('Мир', 'Без родителя')}`}
 </section></div>`
  );
}
function show(title, html) {
  $('#modal-heading').textContent = title;
  $('#body').innerHTML = html;
  if (!modal.open) modal.showModal();
}
function render() {
  page = location.hash.slice(1);
  if (!Object.hasOwn(pages, page)) page = 'overview';
  $('nav').innerHTML = Object.entries(pages)
    .map(([key, title]) => `<a href="#${key}" ${key === page ? 'aria-current="page"' : ''}>${icon(key)}${title}</a>`)
    .join('');
  document.title = pages[page] + ' · Minecraft Stand · Прототип';
  main.innerHTML =
    { overview, live, history: historyPage }[page]() +
    `<footer>Синтетический прогон · 30.12.2026 · МСК <button data-action="about">Источник данных</button></footer>`;
  if (page === 'overview') {
    drawValley($('canvas'));
    queueRows();
  }
  if (page === 'live') {
    updateLog();
    $('input').oninput = updateLog;
    $('#source').onchange = updateLog;
  }
}
function refresh(actionName) {
  render();
  document.querySelectorAll('[data-action]').forEach((button) => {
    if (button.dataset.action === actionName) button.focus({ preventScroll: true });
  });
}
document.addEventListener('click', async (event) => {
  const button = event.target.closest('button[data-action]');
  if (!button) return;
  const { action: key, value } = button.dataset;
  if (key === 'close') modal.close();
  if (key === 'about')
    show(
      'О прототипе',
      `<p>Запись локального worker 0.13.1 за 30 декабря, ${time(snapshot.date)} МСК. Входы и процессы синтетические. Имена сценариев описывают макет. Minecraft не запускался.</p><p>Занятость CPU, памяти и диска измерена на локальной машине во время записи. В память включён системный кеш. Состояние связи переключается вручную.</p><p>Пейзаж — иллюстрация. Прототип работает без сети.</p>${action('connect', 'Состояние соединения')}`,
    );
  if (key === 'connect')
    show(
      'Соединение',
      `<p>Последний снимок в ${time(snapshot.date)} МСК. Проверьте отображение потери связи в прототипе.</p>` +
        action('restore', stale ? 'Восстановить связь' : 'Имитировать обрыв'),
    );
  if (key === 'restore') {
    modal.close();
    stale = !stale;
    refresh('connect');
  }
  if (key === 'filter')
    show(
      'Тип испытания',
      `<div class="tools">${[
        ['all', 'Все'],
        ['server', 'Сервер'],
        ['client', 'Клиент'],
      ]
        .map(([id, label]) => action('filter-' + id, label, id === filter ? 'primary' : ''))
        .join('')}</div>`,
    );
  if (key.startsWith('filter-')) {
    filter = key.split('-')[1];
    modal.close();
    queueRows();
  }
  if (key.startsWith('queued-')) {
    const job = queue[Number(key.split('-')[1])];
    show(titles[job.name], passport(job) + '<p>Ожидает освобождения единственного слота.</p>');
  }
  if (key.startsWith('result-')) {
    selected = Number(key.split('-')[1]);
    comparing = false;
    if (page !== 'history') location.hash = 'history';
    else {
      refresh(key);
      if (matchMedia('(max-width: 760px)').matches) $('.pad').scrollIntoView();
    }
  }
  if (key === 'compare') {
    comparing = !comparing;
    refresh('compare');
  }
  if (key === 'hash')
    show(
      'Полное значение',
      `<p class="full">${value}</p>${action('copy', icon('copy') + ' Копировать')}<p role="status"></p>`,
    );
  if (key === 'copy') {
    try {
      await navigator.clipboard.writeText($('.full').textContent);
      $('#body [role=status]').textContent = 'Скопировано';
    } catch {
      const range = document.createRange();
      range.selectNodeContents($('.full'));
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      $('#body [role=status]').textContent = 'Значение выделено. Используйте команду копирования.';
    }
  }
  if (key === 'warn') {
    button.setAttribute('aria-pressed', String(button.getAttribute('aria-pressed') !== 'true'));
    updateLog();
  }
  if (key === 'files')
    show(
      'Файлы отчёта',
      `<p>Только метаданные. Загрузка файлов в прототипе отключена.</p>${results[selected].files.map((file) => details(file.name, file.size + ' Б')).join('')}`,
    );
  if (key === 'retention')
    show(
      'Политика хранения',
      '<p>Предложение для предварительного просмотра</p>' +
        details('Временные копии', '1 сутки') +
        details('Проверенные дубликаты', '30 дней') +
        details('Уникальные миры', 'Хранить') +
        details('Квитанции и доказательства', 'Хранить') +
        '<p>Перед очисткой нужно проверить архив и восстановление мира.</p>',
    );
  if (key === 'lease')
    show(
      'Окна приёмки',
      '<p>Worker 0.13.1 не сообщает о резервах. Для открытия окна нужны свободный слот, назначенный оператор, подтверждение профиля и времени доступа.</p>',
    );
  if (key === 'stop' || key === 'dispatch')
    show(
      'Управление испытаниями',
      `<p>${stale ? 'Сначала восстановите соединение.' : 'Операции записи отключены в прототипе.'}</p><p>Worker 0.13.1 поддерживает отмену задания и остановку через cancel. Пауза выдачи и приоритеты пока недоступны.</p>`,
    );
});
window.addEventListener('hashchange', () => {
  modal.close();
  render();
  main.focus();
  window.scrollTo(0, 0);
});
render();
