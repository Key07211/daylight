import { useLayoutEffect, useState } from 'react';

// Text and controls that sit straight on the sky. Glass cards already have their own backing.
const OPEN_TEXT = '.breadcrumb > *, .topbar-actions > *, .page-eyebrow, .weather-badge, .page-heading h1, .page-heading > .primary';
const FRAMES = '.breadcrumb, .topbar-actions, .weather-heading';
const MARGIN = 8;
const SUN_EDGE = 52;
// Distance from the sun's centre to the closest text: untouched from the first, thinnest at the second.
const SUN_CLEAR = 60;
const SUN_BEHIND = 24;
const SUN_THIN = .4;
const MOON_RADIUS = 65 / 240;
const MOON_SCALES = [1, .9, .8, .7];
const REACH = 480;
const THREAD_REACH = 96;
const THREAD_MINIMUM = 24;

const distance = (x, y, [left, top, right, bottom]) =>
  Math.hypot(Math.max(left - x, 0, x - right), Math.max(top - y, 0, y - bottom));
const isClear = (x, y, radius, blocks) => blocks.every(block => distance(x, y, block) >= radius + MARGIN);

function readLayout(sky) {
  const main = document.querySelector('.main-content');
  if (!sky || !main) return null;
  const box = node => {
    const rect = node.getBoundingClientRect();
    return [rect.left, rect.top + window.scrollY, rect.right, rect.bottom + window.scrollY].map(Math.round);
  };
  const column = box(main);
  const below = main.querySelector('.weather-heading')?.nextElementSibling;
  const moon = sky.querySelector('.sky-moon-position');
  const floor = below ? box(below)[1] : column[3];
  return {
    width: sky.clientWidth, height: sky.clientHeight, left: column[0], right: column[2],
    surface: [column[0], floor, column[2], floor + REACH],
    texts: [...document.querySelectorAll(OPEN_TEXT)].map(box).filter(([left, , right]) => right - left > 2),
    moon: moon ? [moon.offsetLeft, moon.offsetTop, moon.offsetWidth * MOON_RADIUS] : null,
  };
}

/** Header geometry for the sky. Measured when a size, page or language changes, never on a data refresh. */
export function useSkyLayout(ref, layoutKey) {
  const [layout, setLayout] = useState(null);
  useLayoutEffect(() => {
    const measure = () => {
      const next = readLayout(ref.current);
      setLayout(previous => JSON.stringify(previous) === JSON.stringify(next) ? previous : next);
    };
    measure();
    if (!ref.current) return;
    // The page entrance moves the header by a few pixels; it was already measured at rest above.
    const observer = new ResizeObserver(() => {
      if (!document.querySelector('.main-content[data-panel-motion]')) measure();
    });
    observer.observe(ref.current);
    for (const node of document.querySelectorAll(`${FRAMES}, ${OPEN_TEXT}`)) observer.observe(node);
    return () => observer.disconnect();
  }, [ref, layoutKey]);
  return layout;
}

// Nearest position whose whole disc is clear, so the shift stays as small as possible.
function nearest(x, y, radius, blocks, [left, top, right, bottom]) {
  for (let reach = 0; reach <= REACH; reach += 4) {
    for (let turn = 0; turn < (reach ? 36 : 1); turn++) {
      const angle = turn * Math.PI / 18;
      const nextX = x + Math.cos(angle) * reach, nextY = y + Math.sin(angle) * reach;
      if (nextX - radius < left || nextX + radius > right || nextY < top || nextY > bottom) continue;
      if (isClear(nextX, nextY, radius, blocks)) return { dx: Math.round(nextX - x), dy: Math.round(nextY - y) };
    }
  }
  return null;
}

/** The sun never leaves its solar path. It thins out by distance while it passes behind header text. */
export function veilSun(layout, sunX, sunY) {
  if (!layout) return 1;
  const x = Math.min(layout.width - SUN_EDGE, Math.max(SUN_EDGE, layout.width * sunX / 100));
  const y = layout.height * sunY / 100;
  const gap = Math.min(SUN_CLEAR, ...layout.texts.map(block => distance(x, y, block)));
  const open = Math.max(0, (gap - SUN_BEHIND) / (SUN_CLEAR - SUN_BEHIND));
  return SUN_THIN + (1 - SUN_THIN) * open * open * (3 - 2 * open);
}

/** The moon also stays above the first card, so the crescent is never cut off. */
export function placeMoon(layout) {
  if (!layout?.moon) return { dx: 0, dy: 0, scale: 1 };
  const [x, y, radius] = layout.moon;
  const blocks = [...layout.texts, layout.surface];
  for (const scale of MOON_SCALES) {
    const size = radius * scale;
    const spot = nearest(x, y, size, blocks, [layout.left, Math.min(y, size + 56), layout.right, layout.height]);
    if (spot) return { ...spot, scale };
  }
  return { dx: 0, dy: 0, scale: 1, faint: true };
}

/** A hanging star slides to the closest gap; without one, its thread is shortened to end above the text. */
export function placeHangingStar(layout, moon, left, length, size) {
  if (!layout) return { dx: 0, length };
  const blocks = [...layout.texts, layout.surface];
  if (layout.moon) {
    const [x, y, radius] = layout.moon, reach = radius * moon.scale;
    blocks.push([x + moon.dx - reach, y + moon.dy - reach, x + moon.dx + reach, y + moon.dy + reach]);
  }
  const origin = layout.width * left / 100;
  const lengthAt = x => {
    let free = length;
    for (const [blockLeft, blockTop, blockRight, blockBottom] of [...blocks].sort((a, b) => b[1] - a[1])) {
      const onThread = x > blockLeft - 4 && x < blockRight + 4 && free > blockTop;
      const onStar = x > blockLeft - size && x < blockRight + size && free + size + 4 > blockTop && free - 4 < blockBottom;
      if (onThread || onStar) free = blockTop - size - MARGIN;
    }
    return free;
  };
  let best = { dx: 0, length: -1 };
  for (let reach = 0; reach <= THREAD_REACH; reach += 4) {
    for (const dx of reach ? [-reach, reach] : [0]) {
      const x = origin + dx + size / 2;
      if (x < size || x > layout.width - size) continue;
      const free = lengthAt(x);
      if (free > best.length) best = { dx, length: free };
      if (free === length) return best;
    }
  }
  return { ...best, hidden: best.length < THREAD_MINIMUM };
}

export function coversText(layout, left, top) {
  return !!layout && layout.texts.some(block => distance(layout.width * left / 100, layout.height * top / 100, block) < 5);
}
