// ISO QR Model 2, level L. Each tuple contains total data words, parity words
// per block, number of blocks, and alignment pattern centres.
const layouts = [
  [19, 7, 1, []], [34, 10, 1, [6, 18]], [55, 15, 1, [6, 22]],
  [80, 20, 1, [6, 26]], [108, 26, 1, [6, 30]], [136, 18, 2, [6, 34]],
  [156, 20, 2, [6, 22, 38]], [194, 24, 2, [6, 24, 42]],
  [232, 30, 2, [6, 26, 46]], [274, 18, 4, [6, 28, 50]], [324, 20, 4, [6, 30, 54]],
];

function multiply(x, y) {
  let product = 0;
  while (y) {
    if (y & 1) product ^= x;
    x = (x << 1) ^ (x & 128 ? 0x11d : 0);
    y >>>= 1;
  }
  return product;
}

function parity(bytes, degree) {
  let polynomial = [1];
  let root = 1;
  for (let i = 0; i < degree; i++) {
    const next = [...polynomial, 0];
    polynomial.forEach((v, j) => { next[j + 1] ^= multiply(v, root); });
    polynomial = next;
    root = multiply(root, 2);
  }
  const dividend = [...bytes, ...Array(degree).fill(0)];
  for (let i = 0; i < bytes.length; i++) {
    const factor = dividend[i];
    polynomial.forEach((v, j) => { dividend[i + j] ^= multiply(factor, v); });
  }
  return dividend.slice(-degree);
}

function codewords(bytes, version) {
  const [capacity, ecc, count] = layouts[version - 1];
  const bits = [];
  const append = (value, width) => {
    for (let i = width - 1; i >= 0; i--) bits.push(value >>> i & 1);
  };
  append(4, 4);
  append(bytes.length, version < 10 ? 8 : 16);
  bytes.forEach(byte => append(byte, 8));
  append(0, Math.min(4, capacity * 8 - bits.length));
  while (bits.length % 8) bits.push(0);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) {
    data.push(bits.slice(i, i + 8).reduce((v, bit) => v * 2 + bit, 0));
  }
  for (let i = 0; data.length < capacity; i++) data.push(i % 2 ? 0x11 : 0xec);
  const blocks = [], checks = [];
  for (let i = 0, offset = 0; i < count; i++) {
    const len = Math.floor(capacity / count) + Number(i >= count - capacity % count);
    const block = data.slice(offset, offset + len);
    blocks.push(block);
    checks.push(parity(block, ecc));
    offset += len;
  }
  const result = [];
  for (const group of [blocks, checks]) {
    for (let j = 0; j < group.at(-1).length; j++) {
      for (const block of group) if (j < block.length) result.push(block[j]);
    }
  }
  return result;
}

export function encodeQrMatrix(text, maxVersion = 10) {
  const bytes = Buffer.from(text, 'utf8');
  const version = layouts.findIndex(([cap], i) => bytes.length * 8 + (i < 9 ? 12 : 20) <= cap * 8) + 1;
  if (!version || version > maxVersion) throw new RangeError('QR payload exceeds version ' + maxVersion + '-L');
  const size = 17 + 4 * version;
  const grid = Array.from({ length: size }, () => Array(size).fill(null));
  const set = (x, y, bit) => { if (grid[y] && x >= 0 && x < size) grid[y][x] = Boolean(bit); };
  for (let i = 0; i < size; i++) {
    set(i, 6, !(i % 2));
    set(6, i, !(i % 2));
  }
  for (const [x, y] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      set(x + dx, y + dy, d !== 2 && d !== 4);
    }
  }
  const centres = layouts[version - 1][3];
  for (const x of centres) for (const y of centres) {
    if ((x === 6 && (y === 6 || y === centres.at(-1))) || (y === 6 && x === centres.at(-1))) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      set(x + dx, y + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }
  }
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const value = version << 12 | rem;
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + i % 3, b = Math.floor(i / 3);
      set(a, b, value >>> i & 1);
      set(b, a, value >>> i & 1);
    }
  }
  // Format string for level L, mask 0, including BCH protection and XOR mask.
  const flag = i => 0x77c4 >>> i & 1;
  for (let i = 0; i < 6; i++) set(8, i, flag(i));
  set(8, 7, flag(6)); set(8, 8, flag(7)); set(7, 8, flag(8));
  for (let i = 9; i < 15; i++) set(14 - i, 8, flag(i));
  for (let i = 0; i < 8; i++) set(size - 1 - i, 8, flag(i));
  for (let i = 8; i < 15; i++) set(8, size - 15 + i, flag(i));
  set(8, size - 8, true);
  const words = codewords(bytes, version);
  let index = 0, up = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right--;
    for (let row = 0; row < size; row++) for (let j = 0; j < 2; j++) {
      const y = up ? size - 1 - row : row, x = right - j;
      if (grid[y][x] !== null) continue;
      const bit = (words[index >>> 3] || 0) >>> (7 - (index % 8)) & 1;
      set(x, y, bit ^ Number((x + y) % 2 === 0));
      index++;
    }
    up = !up;
  }
  return grid;
}

export function renderTerminalQr(text) {
  const matrix = encodeQrMatrix(text, layouts.length);
  const size = matrix.length + 8;
  // White modules on the quiet zone and background, black modules as spaces.
  const light = (x, y) => !matrix[y - 4]?.[x - 4];
  const lines = [];
  for (let y = 0; y < size; y += 2) {
    let line = '';
    for (let x = 0; x < size; x++) line += [' ', '▀', '▄', '█'][Number(light(x, y)) + 2 * Number(light(x, y + 1))];
    lines.push(line);
  }
  return lines.join('\n');
}
