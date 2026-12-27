import test from 'node:test';
import assert from 'node:assert/strict';
import { createWebOps } from '../src/web/ops.mjs';

test('missing coordinates must not be interpreted as a zero on the map', () => {
  const ops = createWebOps({ id: 'demo' });
  for (const value of [null, '', '  ', false, [], NaN, Infinity]) {
    assert.throws(() => ops.sendLocation({ latitude: value, longitude: 58 }), /INVALID_COORDINATES/);
    assert.throws(() => ops.sendLocation({ latitude: 23, longitude: value }), /INVALID_COORDINATES/);
  }
});

test('valid zero and boundary coordinates still reach the browser permission check', async () => {
  const ops = createWebOps({ id: 'demo' });
  for (const [latitude, longitude] of [[0, 0], ['-90', '180'], [90, -180]]) {
    await assert.rejects(ops.sendLocation({ latitude, longitude }), /BROWSER_DISABLED|NOT_SUPPORTED/);
  }
});
