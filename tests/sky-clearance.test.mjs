import assert from 'node:assert/strict';
import test from 'node:test';
import { coversText, placeHangingStar, placeMoon, veilSun } from '../src/sky-clearance.js';

const layout = {
  width: 1440, height: 960, left: 272, right: 1156,
  surface: [272, 241, 1156, 721],
  texts: [[306, 115, 410, 134], [306, 162, 370, 205], [972, 164, 1116, 205]],
  moon: [835, 162, 65],
};

test('the glass stays bright in open sky and softens gradually where the sun passes text', () => {
  const sample = x => veilSun(layout, x * 100 / layout.width, 125 * 100 / layout.height);
  assert.equal(veilSun(null, 50, 12), 1);
  assert.equal(sample(700), 1);
  assert.ok(sample(350) > 0 && sample(350) < .5);
  let last = sample(350);
  for (let x = 351; x <= 550; x++) {
    const current = sample(x);
    assert.ok(current >= last && current <= 1);
    assert.ok(current - last < .04, 'A pixel of movement must not cause a flash');
    last = current;
  }
  assert.equal(last, 1);
});

test('an unobstructed moon and hanging stars keep their original positions', () => {
  const moon = placeMoon(layout);
  assert.deepEqual(moon, { dx: 0, dy: 0, scale: 1 });
  assert.deepEqual(placeHangingStar(layout, moon, 37, 90, 11), { dx: 0, length: 90 });
  assert.equal(coversText(layout, 50, 50), false);
  assert.equal(coversText(layout, 23, 13), true);
});

test('compact night sky keeps the moon out of the title, date and primary action', () => {
  const narrow = {
    width: 360, height: 720, left: 0, right: 360,
    moon: [205, 148, 52], surface: [0, 223, 360, 703],
    texts: [[18, 97, 177, 117], [199, 92, 342, 119], [18, 150, 97, 182], [239, 146, 342, 185]],
  };
  const moon = placeMoon(narrow);
  const [x, y, size] = narrow.moon;
  assert.ok(!moon.faint);
  for (const [l, t, r, b] of [...narrow.texts, narrow.surface]) {
    const cx = x + moon.dx, cy = y + moon.dy;
    const gap = Math.hypot(Math.max(l - cx, 0, cx - r), Math.max(t - cy, 0, cy - b));
    assert.ok(gap >= moon.scale * size);
  }
  const star = placeHangingStar(narrow, moon, 41, 136, 13);
  assert.ok(star.hidden || star.length + 13 < 97);
});
