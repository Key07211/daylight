import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SUN_BRIGHTNESS, normalizeSunBrightness } from '../src/sun-brightness.js';

test('an existing profile with no solar preference starts a little dimmer', () => {
  assert.equal(DEFAULT_SUN_BRIGHTNESS, 88);
  for (const bad of [null, undefined, '', '   ', 'on', '25%', 'NaN', 'Infinity', Infinity, NaN, true, false, {}, []]) {
    assert.equal(normalizeSunBrightness(bad), 88);
  }
});

test('every integer setting, including hidden and full sun, survives a storage round trip', () => {
  for (let value = 0; value <= 100; value++) {
    assert.equal(normalizeSunBrightness(value), value);
    assert.equal(normalizeSunBrightness(String(value)), value);
  }
});

test('stored brightness is rounded and bounded', () => {
  for (const [value, expected] of [[-1, 0], ['-32', 0], [1000, 100], ['120', 100], [4.2, 4], ['54.6', 55]]) {
    assert.equal(normalizeSunBrightness(value), expected);
  }
});
