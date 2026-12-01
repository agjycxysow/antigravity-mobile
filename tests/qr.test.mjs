import test from 'node:test';
import assert from 'node:assert/strict';
import { encodeQrMatrix, renderTerminalQr } from '../src/qr.js';

test('byte capacities and three finder patterns for all ten versions', () => {
  for (const [i, capacity] of [17,32,53,78,106,134,154,192,230,271].entries()) {
    const matrix = encodeQrMatrix('x'.repeat(capacity));
    const size = 21 + i * 4;
    assert.equal(matrix.length, size);
    assert.ok(matrix.every(row => row.length === size && row.every(b => typeof b === 'boolean')));
    for (const [x,y] of [[0,0],[0,size-7],[size-7,0]]) {
      assert.deepEqual(matrix.slice(y,y+7).map(row => row.slice(x,x+7).map(Number).join('')), [
        '1111111','1000001','1011101','1011101','1011101','1000001','1111111',
      ]);
    }
  }
  assert.throws(() => encodeQrMatrix('x'.repeat(272)), RangeError);
  assert.equal(encodeQrMatrix('汉'.repeat(6)).length, 25);
});

test('terminal half-blocks include four modules of quiet zone around pairing URL', () => {
  const url = 'http://192.168.10.245:18421/pair?code=' + 'x'.repeat(32);
  const qr = encodeQrMatrix(url), lines = renderTerminalQr(url).split('\n');
  assert.equal(lines.length, Math.ceil((qr.length + 8) / 2));
  assert.equal(lines[0], '█'.repeat(qr.length + 8));
  assert.match(lines.join(''), /[▀▄]/);
  for (let y=0;y<qr.length;y++) for (let x=0;x<qr.length;x++) {
    const c = lines[Math.floor((y+4)/2)][x+4];
    assert.equal(qr[y][x], y%2 ? !'▄█'.includes(c) : !'▀█'.includes(c));
  }
});
