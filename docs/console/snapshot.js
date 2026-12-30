const snapshot = {
  history: [
    {
      id: 'stand-05ac9b67-49de-4991-9246-fd23f38937a1',
      name: 'world-check',
      ref: 'a9aadd25f790199427fc9b36533ab90a73cba071f865843534ff9dc990dc68b5',
      candidate: '06d46e3e0884ea1edccbc0b55020fb340486b7a1ff25cea2212eafc3ead95647',
      pack: '2ec30c45d5acaf2b894caf7bb00b7dbcc8b6d2602673c120911aabe03deb3ba1',
      verdict: 'passed',
      files: [
        { name: 'result.json', size: 2819, sha256: 'e0ac0fe6cc54020ea7cd61c37ca38521e69c7234fdba8e261ff1ea6bd6f5e0d0' },
        {
          name: 'passport.json',
          size: 1287,
          sha256: '0a30c17790fdd8e159526b9825ffa58a6e2156e63115c60a69aac863c013d963',
        },
        {
          name: 'events.jsonl',
          size: 1804,
          sha256: '0738212897372016a3cd3909db85e699daa29d27fa85787fb5795588f09950e2',
        },
        {
          name: 'restart/result.json',
          size: 765,
          sha256: 'b383f1a7b6086d43732d8f790496086c1364126108cb6b9ee2f1e77569ea6cea',
        },
        {
          name: 'restart/process.json',
          size: 79,
          sha256: '24f64257f422f3f974d5734e910cd40c855f1372bc1351390016cd179e5d118b',
        },
        {
          name: 'restart/logs/latest.log',
          size: 439,
          sha256: 'c6f61e7cf747f159196caba33b9ed209b1b701075a714b7efe2288b5788b53cb',
        },
        {
          name: 'start/result.json',
          size: 763,
          sha256: '5ae122328ab1fe27ac9e35ad0ada5473b951b4d379d54e2540bd4fdc56e05248',
        },
        {
          name: 'start/process.json',
          size: 79,
          sha256: 'e919df59705ab7bcbe5c218f45286762ca5de94b14868888e3deb7f65652a237',
        },
        {
          name: 'start/logs/latest.log',
          size: 439,
          sha256: 'c6f61e7cf747f159196caba33b9ed209b1b701075a714b7efe2288b5788b53cb',
        },
        {
          name: 'declaration.json',
          size: 2107,
          sha256: 'f239c5e4a89f1e8e860a7f8221e5a97d7e78f4486a3d991671b7a345b99d4565',
        },
      ],
      time: '2026-12-30T17:59:46.295Z',
      checks: [
        {
          step: 'start',
          checks: [
            { name: 'exit', status: 'passed' },
            { name: 'journal', status: 'passed' },
          ],
        },
        {
          step: 'restart',
          checks: [
            { name: 'exit', status: 'passed' },
            { name: 'journal', status: 'passed' },
          ],
        },
      ],
      runId: 'world-check-6280323f-760a-408f-ab32-199af8e1faf8',
    },
    {
      id: 'stand-0f92e572-c76e-4986-b3bc-475cb2c90b0b',
      name: 'world-check',
      ref: 'b427c79ac219c4b72dc42dadb43312ea3a40c1f3e38b050d9d30665b315e35ae',
      candidate: '7eaaa8405d31b7c87d4e19cfc5cd58bc7c0ffce38e26c003b5644402fb7c43ec',
      pack: '2ec30c45d5acaf2b894caf7bb00b7dbcc8b6d2602673c120911aabe03deb3ba1',
      verdict: 'failed',
      files: [
        { name: 'result.json', size: 2197, sha256: '487c5e87c94e12e59d72dacab146ad9ee53bf599b690360e85046ddaddf5b75c' },
        {
          name: 'passport.json',
          size: 1287,
          sha256: 'ae01824276d068b073a9931c73858a5d97951f75c8d02371065735820ed9442f',
        },
        {
          name: 'events.jsonl',
          size: 1225,
          sha256: 'f8bb51c9b044bdb975201c18fdfcaa95b0f52348c615783b363ffd8bc3a776a8',
        },
        {
          name: 'restart/result.json',
          size: 426,
          sha256: '1ea89af98a8b4bfa372819ed534d8a8ff82f54681145de456477734dac03d61b',
        },
        {
          name: 'start/result.json',
          size: 763,
          sha256: 'cca5ed29284814e51478453c02bfdb56bf57c7b8eb8cf20b650cbe023569763f',
        },
        {
          name: 'start/process.json',
          size: 79,
          sha256: '446a90b8b426f675efb94475cfaf5f8d3d065b4ac595b2d36e848b2638ba56f9',
        },
        {
          name: 'start/logs/latest.log',
          size: 439,
          sha256: 'c6f61e7cf747f159196caba33b9ed209b1b701075a714b7efe2288b5788b53cb',
        },
        {
          name: 'declaration.json',
          size: 2099,
          sha256: '8329a39792dff5fcf285abf2b00a06eac527f5afef197205f7e54af48e0a1b68',
        },
      ],
      time: '2026-12-30T17:59:45.429Z',
      checks: [
        {
          step: 'start',
          checks: [
            { name: 'exit', status: 'passed' },
            { name: 'journal', status: 'failed' },
          ],
        },
        { step: 'restart', checks: [] },
      ],
      runId: 'world-check-324bbf77-74b0-43e4-af15-ae0cd0f1f6fe',
    },
    {
      id: 'stand-c3583e2f-d9d0-419b-b92e-7c877e975522',
      name: 'first-boot',
      ref: '03f9909f261437bc6cf50aad0296a2e3c971ac9ea1804315954803bbbf057a16',
      candidate: 'eaa32bfb5d34dcfff6d478ccb71256353961c1c02327271dff4857506813d885',
      pack: '2ec30c45d5acaf2b894caf7bb00b7dbcc8b6d2602673c120911aabe03deb3ba1',
      verdict: 'passed',
      files: [
        { name: 'result.json', size: 2816, sha256: 'ee0a40712e54da5487dc3444dade86d67ecc4577f92c9eef0e496d0bae050389' },
        {
          name: 'passport.json',
          size: 1286,
          sha256: '3830f4affa69bff40793041651d96ae10cfa9b65dd2504e690346b43504fcc93',
        },
        {
          name: 'events.jsonl',
          size: 1791,
          sha256: 'a096f8782d0cfabcc0be1856289a5dd4a65a4a0d211f549586de877895429674',
        },
        {
          name: 'restart/result.json',
          size: 764,
          sha256: 'a2fead3b7ab827e12aad80b460a2ac39fb1772dcc50170a1854d8ca2954d8fb9',
        },
        {
          name: 'restart/process.json',
          size: 79,
          sha256: 'df7c336fe293c991c08d8ee0719ff8b4bb326122d2a648e72135039135a6bb9f',
        },
        {
          name: 'restart/logs/latest.log',
          size: 439,
          sha256: 'c6f61e7cf747f159196caba33b9ed209b1b701075a714b7efe2288b5788b53cb',
        },
        {
          name: 'start/result.json',
          size: 762,
          sha256: '62864e7fcf41306c313ee979cfd5c395d3b99e02d3da1cd8a030ec580ad80bbe',
        },
        {
          name: 'start/process.json',
          size: 79,
          sha256: '81f12b43b8f8e73da5d45719451da0a3ad2ee48a3fd3114cddb8b0b41ae3cbf7',
        },
        {
          name: 'start/logs/latest.log',
          size: 439,
          sha256: 'c6f61e7cf747f159196caba33b9ed209b1b701075a714b7efe2288b5788b53cb',
        },
        {
          name: 'declaration.json',
          size: 2106,
          sha256: 'eb30c9194fe1ad70c839703d9473b342ded68f07e8fe296bf3c9f09f65991d1f',
        },
      ],
      time: '2026-12-30T17:59:44.887Z',
      checks: [
        {
          step: 'start',
          checks: [
            { name: 'exit', status: 'passed' },
            { name: 'journal', status: 'passed' },
          ],
        },
        {
          step: 'restart',
          checks: [
            { name: 'exit', status: 'passed' },
            { name: 'journal', status: 'passed' },
          ],
        },
      ],
      runId: 'first-boot-708d5d62-28bc-4128-ad84-b3c8d829fc05',
    },
  ],
  queue: [
    {
      id: 'stand-124d447e-d959-41bd-b811-32314ce3e5bd',
      name: 'world-restart',
      ref: '4a0e3fb815c75bd68b93386fb9741db9f3bd20eb6b4077a6d32d147767e891c5',
      candidate: '2bc638c6503ea64d9d6c72afbf53a8924c85ac6332f71bb06c3534c6cb9a6e4c',
      pack: '2ec30c45d5acaf2b894caf7bb00b7dbcc8b6d2602673c120911aabe03deb3ba1',
    },
    {
      id: 'stand-ed50dc79-699f-45d4-982e-d5140ba974e2',
      name: 'menu-check',
      ref: '0f951213c4096abac3dc58dd6cd0a8820282bb5122bab92d26ea115e166ed561',
      candidate: 'e41006a0e52f68a80c359d766bf0c004bac56561db4e2badbcacf6804c2f25bc',
      pack: '2ec30c45d5acaf2b894caf7bb00b7dbcc8b6d2602673c120911aabe03deb3ba1',
    },
    {
      id: 'stand-03e0605a-bd1b-43a7-bc04-b23b8cb573e8',
      name: 'save-check',
      ref: '9937ad13166dce40c34935bac3f308510f619358b1741242b22060e4df301ced',
      candidate: '5b454dfccaf46e38c51b588954cae148fd4a2e3cba167778bfd3300976d59c29',
      pack: '2ec30c45d5acaf2b894caf7bb00b7dbcc8b6d2602673c120911aabe03deb3ba1',
    },
  ],
  samples: [
    33, 13, 21, 17, 10, 12, 15, 17, 10, 14, 12, 16, 11, 15, 16, 24, 18, 14, 12, 16, 12, 13, 8, 18, 56, 24, 14, 14, 27,
    16, 14, 20, 31, 33, 23, 10,
  ],
  identity: { version: '0.13.1', sha256: '04051d5b408e4fad9c8c396af001bbc5d81172706f77b10e810c5f856ae2d0ca' },
  log: [
    '[INFO] Инициализация тестовой среды',
    '[INFO] Профиль server • JVM fixture',
    '[INFO] Снимок входов доступен',
    '[INFO] Проверка каталога мира',
    '[INFO] Сценарий загрузки начат',
    '[WARN] Графический клиент отключён',
    '[INFO] Проверка контрольной точки',
    '[INFO] Ожидание завершения сценария',
  ],
  events: [
    {
      runId: 'world-restart-718945ac-b704-4931-9b40-ec269f1ff07e',
      seq: 1,
      time: '2026-12-30T17:59:46.589Z',
      stage: 'validate',
    },
    {
      runId: 'world-restart-718945ac-b704-4931-9b40-ec269f1ff07e',
      seq: 2,
      time: '2026-12-30T17:59:46.591Z',
      stage: 'prepare',
      step: 'start',
    },
    {
      runId: 'world-restart-718945ac-b704-4931-9b40-ec269f1ff07e',
      seq: 3,
      time: '2026-12-30T17:59:46.595Z',
      stage: 'execute',
      step: 'start',
    },
    {
      runId: 'world-restart-718945ac-b704-4931-9b40-ec269f1ff07e',
      seq: 4,
      time: '2026-12-30T17:59:46.808Z',
      stage: 'check',
      step: 'start',
    },
    {
      runId: 'world-restart-718945ac-b704-4931-9b40-ec269f1ff07e',
      seq: 5,
      time: '2026-12-30T17:59:46.809Z',
      stage: 'archive',
      step: 'start',
    },
    {
      runId: 'world-restart-718945ac-b704-4931-9b40-ec269f1ff07e',
      seq: 6,
      time: '2026-12-30T17:59:46.818Z',
      stage: 'step-finished',
      step: 'start',
      verdict: 'passed',
    },
    {
      runId: 'world-restart-718945ac-b704-4931-9b40-ec269f1ff07e',
      seq: 7,
      time: '2026-12-30T17:59:46.820Z',
      stage: 'prepare',
      step: 'restart',
    },
    {
      runId: 'world-restart-718945ac-b704-4931-9b40-ec269f1ff07e',
      seq: 8,
      time: '2026-12-30T17:59:46.823Z',
      stage: 'execute',
      step: 'restart',
    },
  ],
  date: '2026-12-30T17:59:49.421Z',
};
