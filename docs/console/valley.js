// Пиксельный пейзаж для карточки прогона. Это иллюстрация, а не кадр испытания.
function drawValley(canvas) {
  const ctx = canvas.getContext('2d');
  const { width, height } = canvas;
  let seed = 1248;
  function random() {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  }
  function block(x, y, w, h, color) {
    ctx.fillStyle = color;
    ctx.fillRect(Math.floor(x), Math.floor(y), w, h);
  }
  function glow(x, y, r, color) {
    const light = ctx.createRadialGradient(x, y, 0, x, y, r);
    light.addColorStop(0, color);
    light.addColorStop(1, 'transparent');
    block(x - r, y - r, r * 2, r * 2, light);
  }
  const sky = ctx.createLinearGradient(0, 0, 0, 107);
  sky.addColorStop(0, '#131d40');
  sky.addColorStop(0.58, '#6269ae');
  sky.addColorStop(0.86, '#d798ab');
  sky.addColorStop(1, '#ffb998');
  block(0, 0, width, height, sky);
  for (let i = 0; i < 130; i++) block(random() * width, random() * 57, 1, 1, '#d1e4ff99');
  glow(294, 40, 47, '#b7d1ff80');
  block(286, 31, 16, 16, '#e3eeff');
  block(290, 35, 3, 3, '#cdddf9');
  block(297, 41, 4, 4, '#cdddf9');
  for (let i = 0; i < 19; i++) {
    const x = random() * width,
      y = 32 + random() * 44;
    for (let j = 0; j < 4; j++)
      block(x + j * 6, y + Math.round(random() * 3) * 2, 6 + Math.floor(random() * 22), 2, '#dfd0fc26');
  }
  function pine(x, y, size, shade, edge) {
    block(x - 1, y - Math.floor(size * 0.81), 2, Math.ceil(size * 0.81), shade);
    for (let n = 1; n < 5; n++) {
      const half = Math.floor(size * (n + 0.6) * 0.035) + 1;
      const base = y - Math.floor(size * (5 - n) * 0.17);
      for (let i = 0; i < half; i++) {
        block(x - half + i, base - i * 2, (half - i) * 2, 2, shade);
        if (edge) block(x - half + i, base - i * 2, 1, 2, edge);
      }
    }
  }
  const lake = 110;
  function ridge(points, shade, lit, trees) {
    let j = 0;
    for (let x = 0; x < width; x += 3) {
      while (points[j + 1][0] < x) j++;
      const [a, b] = points[j],
        [c, d] = points[j + 1];
      const y = 2 * Math.round((b + ((d - b) * (x - a)) / (c - a) + random() * 3 + 2 * Math.sin(x * 0.15)) / 2);
      block(x, y, 3, lake - y, shade);
      if (x < 294 === b > d) block(x, y, 3, Math.floor(random() * 5 + 2) * 2, lit);
      if (trees && random() < 0.7) pine(x, y + 3, Math.floor(trees * (random() + 0.5)), shade);
    }
  }
  ridge(
    [
      [0, 40],
      [129, 71],
      [197, 45],
      [241, 77],
      [257, 69],
      [292, 94],
      [353, 63],
      [390, 36],
      [450, 64],
    ],
    '#555c99',
    '#9d8fc2',
    0,
  );
  ridge(
    [
      [0, 60],
      [178, 56],
      [224, 85],
      [265, 96],
      [308, 102],
      [370, 72],
      [405, 63],
      [450, 57],
    ],
    '#374579',
    '#6868a5',
    6,
  );
  ridge(
    [
      [0, 56],
      [155, 70],
      [221, 93],
      [268, 106],
      [320, 109],
      [392, 83],
      [450, 73],
    ],
    '#243361',
    '#394c84',
    10,
  );
  ridge(
    [
      [0, 79],
      [205, 91],
      [250, 109],
      [336, 110],
      [390, 105],
      [450, 74],
    ],
    '#172548',
    '#2b3c70',
    14,
  );
  for (let y = lake; y < height; y++) {
    const depth = y - lake;
    ctx.drawImage(canvas, 0, lake - 1 - depth, width, 1, Math.floor(random() * 5) - 2, y, width, 1);
    block(0, y, width, 1, '#384b9270');
    for (let j = 0; j < 13; j++) block(random() * width, y, random() * 12, 1, '#899edd44');
    block(285 + random() * 18 - depth * 0.23, y, random() * (depth * 0.5 + 4), 1, '#ffc6b77a');
  }
  function cabin(x, y) {
    block(x - 2, y + 2, 43, 3, '#101931');
    block(x, y - 13, 35, 15, '#352640');
    block(x + 15, y - 13, 20, 15, '#513047');
    for (let i = 0; i < 8; i++) {
      block(x + i - 3, y - 13 - i * 2, 41 - i * 2, 2, '#182036');
      block(x + i - 3, y - 13 - i * 2, 21 - i * 2, 2, '#33416a');
      block(x + i, y - 12 - i * 2, 15 - i * 2, 2, '#493044');
    }
    block(x + 25, y - 31, 4, 8, '#202842');
    for (let i = 0; i < 6; i++) block(x + 25 + i * 2, y - 35 - i * 3, 4 + i, 3, '#cdd3e838');
    for (const dx of [5, 20, 28]) {
      glow(x + dx + 2, y - 6, 13, '#ff963888');
      block(x + dx, y - 9, 4, 6, '#ffd695');
      block(x + dx + 2, y - 9, 1, 6, '#9b5735');
      for (let j = 0; j < 11; j++) block(x + dx + random() * 4, y + 7 + j * 2, random() * 4, 1, '#ffad6377');
    }
  }
  block(325, 110, 125, 6, '#121b34');
  block(334, 109, 66, 2, '#626292');
  cabin(350, 108);
  for (const x of [324, 333, 341, 391, 405, 415]) pine(x, 111, 20 + Math.floor(random() * 36), '#111b36', '#344471');
  for (let x = 0; x < width; x += 6) {
    const y = Math.min(168, Math.floor(166 - Math.max(0, 218 - x) * 0.49 - Math.max(0, x - 350) * 0.4 + random() * 5));
    block(x, y, 6, height - y, '#0c152a');
    if (y < 162 && random() < 0.72) pine(x, y + 2, Math.floor(random() * 56 + 10), '#0c152a', '#192845');
  }
  pine(424, 140, 109, '#0a1328', '#1e2b4d');
  pine(190, 151, 87, '#0c152a', '#1c2a52');
}
