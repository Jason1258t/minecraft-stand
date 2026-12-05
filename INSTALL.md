# Установка стенда

Инструмент самодостаточен: Node.js ≥ 22 и системные `ssh`/`rsync` для удалённой доставки. Ни npm-зависимостей, ни
Firebase, ни git, ни сборки нет. Каталог пакета — и есть установка.

## Выпуск

Соберите воспроизводимый архив из каталога с кодом:

```sh
node cli.mjs archive --out ~/releases
# {"сообщение":"Архив выпуска записан","файл":"…/minecraft-stand-0.10.0.tar.gz","sha256":"…","файлов":41}
```

Один и тот же код даёт один и тот же SHA256 на любой машине: имена, права и время в заголовках архива фиксированы,
а gzip пишется без сжатия — сохранённые блоки deflate не зависят от сборки zlib конкретного Node.
Сверяйте этот SHA256 у себя и на worker — так видно, что запущена ровно та версия, которая проверялась.

Распаковать архив можно самим инструментом — системный `tar` на части Linux-хостов не работает (`openat2` → ENOSYS):

```sh
node cli.mjs unpack ~/releases/minecraft-stand-0.10.0.tar.gz --out /tmp/stand
```

## Worker

```sh
sudo mkdir -p /opt/minecraft-stand && sudo chown "$USER" /opt/minecraft-stand
node cli.mjs unpack minecraft-stand-0.10.0.tar.gz --out /opt/minecraft-stand
mv /opt/minecraft-stand/minecraft-stand-0.10.0 /opt/minecraft-stand/0.10.0
chmod -R a-w /opt/minecraft-stand/0.10.0      # каталог выпуска не меняется во время прогона
node /opt/minecraft-stand/0.10.0/cli.mjs identity
```

`identity` печатает версию и SHA256 установленного кода. Устанавливайте каждый выпуск в отдельный каталог: обновление
во время прогона не поддерживается, а старая версия нужна, пока живы её задания.

## Установка одной командой

`install` повторяет те же шаги по манифесту: сверяет архив, ставит выпуск в отдельный неизменяемый каталог,
регистрирует дистрибутивы, пишет конфигурацию worker, шаблон службы, профиль и sender target. Тот же манифест
с `--check` только читает состояние и ничего не пишет.

```sh
node /opt/minecraft-stand/0.10.0/cli.mjs install /etc/minecraft-stand/install.json
node /opt/minecraft-stand/0.10.0/cli.mjs install /etc/minecraft-stand/install.json --check
```

Манифест — обычный JSON; все пути абсолютные.

```json
{
  "schemaVersion": 1,
  "release": { "archive": "/srv/releases/minecraft-stand-0.10.0.tar.gz", "sha256": "<SHA256 архива>" },
  "installRoot": "/home/user/.local/lib/minecraft-stand",
  "worker": {
    "path": "/home/user/.local/lib/minecraft-stand/worker.json",
    "memoryMiB": 16384,
    "capabilities": ["java21", "display"]
  },
  "service": {
    "name": "minecraft-stand.service",
    "root": "/home/user/tfc-stand/queue",
    "socket": "/home/user/tfc-stand/queue/worker.sock",
    "unitPath": "/home/user/.config/systemd/user/minecraft-stand.service",
    "description": "Minecraft Stand",
    "env": { "JAVA_HOME": "/home/user/.local/opt/tfc-stand/java" },
    "activate": "restart",
    "dropIns": [{ "path": "/home/user/.config/systemd/user/minecraft-stand.service.d/network.conf" }]
  },
  "distributions": [{ "id": "java21", "path": "/home/user/.local/opt/tfc-stand/java" }],
  "store": "/home/user/tfc-stand/queue/store",
  "queues": [
    { "id": "sdk", "kind": "socket", "socket": "/home/user/tfc-stand/queue/worker.sock" },
    { "id": "legacy", "kind": "files", "root": "/home/user/tfc-stand/queue" }
  ],
  "profile": {
    "path": "/home/user/tfc-stand/profile.json",
    "values": { "storeRoot": "/home/user/tfc-stand/queue/store" },
    "runnerRoot": true,
    "identity": true
  },
  "target": {
    "path": "/home/user/.config/tfc/minecraft-stand-target.json",
    "values": {
      "kind": "local",
      "socket": "/home/user/tfc-stand/queue/worker.sock",
      "storeRoot": "/home/user/tfc-stand/queue/store"
    }
  }
}
```

- `release.sha256` обязателен: несовпадение останавливает установку до распаковки. `release.identity` (необязательно)
  сверяет версию и код выпуска.
- Каталог выпуска: `<installRoot>/<версия>-<первые 8 символов identity>`, права только на чтение. Повторный запуск
  ничего не меняет: тот же выпуск и тот же зарегистрированный дистрибутив.
- `distributions` регистрируются в `store` один раз: тот же байт — тот же SHA256. Состояние регистраций — `<installRoot>/install-state.json`.
- `queues` описывают очереди, которые должны быть свободны перед переключением: `socket` — состояние из control API worker,
  `files` — состояния заданий и `current.json` в каталоге очереди.
- `service.activate`: `"restart"` — перезапустить службу на новом выпуске, `"enable"` — включить и запустить, отсутствует —
  только записать unit. Переключение отказывает, если занята любая объявленная очередь; если worker не поднялся, прежние
  unit, drop-in, профиль и target возвращаются.
- `service.cli` — имя файла запуска внутри каталога выпуска (по умолчанию `cli.mjs`).
- `profile` и `target` пишутся атомарно (временный файл и переименование). В профиль подставляются `runnerRoot` и
  `identity` установленного выпуска — профиль не может указывать на другой код.
- `install --check` ничего не пишет и сообщает о проблемах: занятые очереди, незаписанный профиль, недоступные пути
  исторических результатов, команда запуска, указывающая на другой выпуск.

### Drop-in'ы systemd

Drop-in в каталоге `<unit>.d/` перекрывает `ExecStart` unit-файла: пока он там лежит, служба запускает не тот код, который
записан в unit. Установка учитывает объявленные в манифесте drop-in'ы (`service.dropIns`):

- Без `command` меняется только каталог выпуска в готовом файле: путь `<installRoot>/<версия>-<8 hex>` заменяется на
  каталог нового выпуска. Обёртка, путь к доказательствам, переменные окружения и любые другие строки остаются как есть —
  сетевая изоляция сохраняется при обновлении.
- С `command` ядро само пишет `ExecStart=` и `ExecStart=<команда>` в файл, сохраняя остальные строки. В команде
  `{cli}` — путь к `cli.mjs` установленного выпуска:

  ```json
  {
    "path": "/home/user/.config/systemd/user/minecraft-stand.service.d/network.conf",
    "command": [
      "/usr/bin/node",
      "/home/user/.local/lib/tfc-stand-netns/stand-netns.mjs",
      "worker",
      "--proof",
      "/home/user/tfc-stand/proof/netns-proof.txt",
      "--",
      "/usr/bin/node",
      "{cli}",
      "serve",
      "--root",
      "/home/user/tfc-stand/queue"
    ]
  }
  ```

- Эффективная команда запуска — это unit и **все** drop-in'ы из каталога `<unit>.d/` по правилам systemd (пустое
  `ExecStart=` сбрасывает прежний список). Установка сверяет её с новым выпуском и отказывается переключать службу, если
  запускается другой код: чужой drop-in, о котором манифест не знает, — тоже причина отказа.
- Прежнее содержимое unit, drop-in, профиля и target сохраняется и возвращается при неудачном переключении: занятая
  очередь, чужой код в команде запуска, несовпадение identity или неготовый worker.

Для автономных проверок ядро принимает необязательный параметр `system` — подмена `systemctl`, проверки активности службы
и ожидания готовности worker. Обычная установка от него не зависит.

### Границы

- Linux worker с systemd user service; macOS sender — только `target` и `profile` без службы. Нативный Windows не принят.
- Инструмент не управляет чужими службами, cron, frontend и учётными данными: переключение frontend и его откат —
  дело владельца установки.
- Старые выпуски не удаляются: их паспорта и результаты ссылаются на прежний каталог. Удаление — вручную, после
  `chmod -R u+w <каталог>`.
- Профиль и sender target — обычные JSON-файлы: их формат задаёт владелец установки, ядро лишь записывает их атомарно.

Конфигурация worker (`worker.json`):

```json
{
  "memoryMiB": 8192,
  "capabilities": ["java21", "display"],
  "display": { "xvfb": "/usr/bin/Xvfb", "env": { "LIBGL_ALWAYS_SOFTWARE": "1" } }
}
```

`memoryMiB` — сколько памяти служба разрешает заданию; `capabilities` — что предоставляет хост (`display` нужен
клиентскому шагу, `javaXX` — если он объявлен в задании). `display.xvfb` — абсолютный путь к Xvfb, `display.env` —
профиль графики хоста (программный Mesa и так далее), а не параметр задания.

```sh
node /opt/minecraft-stand/0.10.0/cli.mjs serve --root /var/lib/minecraft-stand --worker /etc/minecraft-stand-worker.json
```

Служба держит Unix socket (`--socket`, если путь в `root` длинный), права 0600, открытого порта нет. Один worker на
очередь. После неконтролируемого завершения: `recover --root <dir>` и только затем снова `serve`.

## Мост отправителя

Мост нужен, когда отправитель работает от другого пользователя, чем worker: у него нет прав на socket worker (0600),
на CAS и на результаты. Мост — служба владельца очереди: свой socket, путь по токену и только собственные задания
отправителя. Очередь, runner и конфигурацию worker мост не меняет.

### 1. Каталог и токены

```sh
mkdir -p ~/.local/lib/minecraft-stand-bridge
mkdir -p /run/minecraft-stand && chmod 0755 /run/minecraft-stand   # каталог socket доступен отправителю
TOKEN=$(node /opt/minecraft-stand/0.10.0/cli.mjs bridge token | node -e 'let s="";process.stdin.on("data",(d)=>(s+=d)).on("end",()=>console.log(JSON.parse(s).токен))')
printf '{"ocworker":{"token":"%s"}}' "$TOKEN" > ~/.local/lib/minecraft-stand-bridge/peers.json
chmod 0600 ~/.local/lib/minecraft-stand-bridge/peers.json
```

Файл отправителей: по одному отправителю на запись, `{"имя": {"token": "<токен>"}}`. Токен — печатные ASCII-символы
без пробелов, длиннее 16 знаков. Каждому отправителю — свой токен: мост по нему знает, чьи задания кому принадлежат.

### 2. Служба моста

```ini
# ~/.config/systemd/user/minecraft-stand-bridge.service
[Unit]
Description=Minecraft Stand: мост отправителя
After=minecraft-stand.service

[Service]
ExecStart=/opt/minecraft-stand/0.10.0/cli.mjs bridge serve \
  --root %h/.local/lib/minecraft-stand-bridge \
  --socket /run/minecraft-stand/bridge.sock \
  --worker-socket %h/tfc-stand/queue/worker.sock \
  --peers %h/.local/lib/minecraft-stand-bridge/peers.json
Restart=on-failure

[Install]
WantedBy=default.target
```

```sh
systemctl --user daemon-reload
systemctl --user enable --now minecraft-stand-bridge.service
```

Права socket моста по умолчанию 0660: отправителю нужен доступ к каталогу socket и к самому socket. Общая группа
(например, `stand-senders`) добавляется владельцем установки; права master и чужих служб мост не меняет.

### 3. Target отправителя

Отправителю передаётся target без прав на каталоги worker:

```json
{
  "kind": "bridge",
  "socket": "/run/minecraft-stand/bridge.sock",
  "token": "<токен>"
}
```

или `tokenFile` — отдельный файл с токеном (0600). Проверка:

```sh
node cli.mjs bridge check --target ./target.json
# {"protocolVersion":1,"peer":"ocworker","ready":true,…,"задания":[]}
```

`submit`, `wait` и `request` работают с этим target так же, как с прямым: `submit <sha256> --store <dir> --target
./target.json --key <ключ>`, `wait <id> --target ./target.json --timeout 900 --out ./results`.

### Границы

- Мост не даёт отправителю прав на файлы worker: байты входов он отдаёт мосту, мост сверяет SHA256 и сам кладёт их в
  CAS; результаты мост отдаёт списком файлов с SHA256 каждого файла, отправитель сверяет скачанные байты.
- Задание одного отправителя другому недоступно: чтение, отмена, повтор и список заданий показывают только свои.
- Дерево `world` в результатах по умолчанию не отдаётся; список файлов принимает `includeWorld=true`.
- Мост не ограничивает число заданий отправителя (по умолчанию 20 незавершённых) и не заменяет права ОС: доступ к
  socket задаёт владелец установки.
- Пересозданный socket worker мост переживает сам: адрес worker он читает при каждом обращении.

## Однократная регистрация дистрибутивов

Большие деревья (JDK, установленный загрузчик, клиент и ассеты) регистрируются в хранилище worker один раз:

```sh
node cli.mjs capture /opt/jdk21 --store /var/lib/minecraft-stand/store
# {"sha256":"1196556…","size":67221}   ← ссылка на это дерево в задании
```

Задание ссылается на полученный SHA256; доставка не пересылает уже зарегистрированные гигабайты, а worker проверяет
полноту входов при постановке. Кеш — только проверенный источник файлов: материализация каждый раз сверяет SHA256 и
создаёт независимую копию для шага.

## Клиент машины

`target.json` — куда ставить задания:

```json
{ "kind": "local", "socket": "/var/lib/minecraft-stand/worker.sock", "storeRoot": "/var/lib/minecraft-stand/store" }
```

Для удалённого worker: `"kind": "ssh"`, `host`, абсолютные `node` и `cli`, абсолютные `socket` и `storeRoot`;
`sshOptions` — дополнительные аргументы SSH. Проверка ключа хоста включена.

```sh
node cli.mjs freeze spec.json --store ./sender      # закрепить локальные входы (SHA256)
node cli.mjs submit <SHA256> --store ./sender --target ./target.json --key <ключ>
node cli.mjs wait <id> --target ./target.json --timeout 900 --out ./results
```

## Место на диске

Ориентир на один прогон цепочки «сервер → клиент» TFC: клиент с ассетами ~300 МБ, JDK ~340 МБ, библиотеки
загрузчика ~180 МБ (регистрируются один раз), плюс копия деревьев на каждый шаг в рабочем каталоге. Держите `work`
на быстром диске и не менее 10 ГБ свободного места на параллельность 1.

Отчёты заданий лежат рядом с очередью: `<root>/reports/<id>/` — файлы, `<root>/reports.db` — индекс. Один отчёт
ограничен 256 МБ и 500 файлами, каталог — 5 ГБ; при нехватке места worker не собирает отчёт и пишет причину в
свой журнал (задание при этом не меняется).

## Что не является контейнером

Инструмент изолирует каталоги и проверяет входы, но не ограничивает сеть и права процесса: недоверенный код в
задании запускать нельзя. JVM не получает переменных окружения службы; HOME шага — внутри каталога шага.

## Обновление

1. Соберите архив, сверьте SHA256 с проверенным.
2. Разверните в новый каталог `/opt/minecraft-stand/<версия>`, `chmod -R a-w`.
3. Дождитесь, пока очередь пуста (задания работают на своей версии).
4. Остановите службу (`SIGTERM` — контролируемая остановка), запустите новую версию на тот же `root`.
5. `identity` новой версии должен совпасть с ожидаемым; новые задания фиксируют её в паспорте сами.
