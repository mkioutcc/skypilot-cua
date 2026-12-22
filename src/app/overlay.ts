import type { Point } from '../contract.js';
import { find } from './bridge.js';
import type { Drawn, ToOverlay } from './messages.js';

const layer = find('marks', HTMLElement);
const agent = find('agent', HTMLElement);
const svg = 'http://www.w3.org/2000/svg';

function node(name: string, attributes: Record<string, string | number>) {
  const element = document.createElementNS(svg, name);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
  return element;
}

type Box = { x: number; y: number; width: number; height: number };
const around = (points: Point[]): Box => {
  const xs = points.map(p => p[0]);
  const ys = points.map(p => p[1]);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
};

/** A smooth line through all points. */
function curve(points: Point[]) {
  const [first, ...rest] = points;
  if (!first) return '';
  let path = `M${first[0]} ${first[1]}`;
  rest.forEach((to, i) => {
    const from = points[i] ?? to;
    const before = points[i - 1] ?? from;
    const after = points[i + 2] ?? to;
    path += `C${from[0] + (to[0] - before[0]) / 6} ${from[1] + (to[1] - before[1]) / 6} ${to[0] - (after[0] - from[0]) / 6} ${to[1] - (after[1] - from[1]) / 6} ${to[0]} ${to[1]}`;
  });
  return path;
}

/** Slightly uneven, like a circle someone draws around a thing. */
function loop({ x, y, width, height }: Box) {
  const points: Point[] = [];
  for (let i = 0; i <= 26; i++) {
    const angle = -2.2 + i * (Math.PI * 2.12 / 26);
    const wobble = 1 + Math.sin(i * 1.7) * 0.012 + i * 0.0014;
    points.push([x + width / 2 + Math.cos(angle) * width / 2 * wobble, y + height / 2 + Math.sin(angle) * height / 2 * wobble]);
  }
  return curve(points);
}

function shape(mark: Drawn): { box: Box; path?: string } {
  switch (mark.kind) {
    case 'point': return { box: { x: mark.at[0], y: mark.at[1], width: 30, height: 30 } };
    case 'note': {
      const at = mark.at ?? [innerWidth / 2 - 150, innerHeight * 0.62];
      return { box: { x: at[0], y: at[1], width: 0, height: 0 } };
    }
    case 'sketch': {
      const box = around(mark.path);
      return { box, path: curve(mark.path.map(([x, y]) => [x - box.x, y - box.y])) };
    }
    case 'arrow': {
      const box = around([mark.from, mark.to]);
      const [x1, y1, x2, y2] = [mark.from[0] - box.x, mark.from[1] - box.y, mark.to[0] - box.x, mark.to[1] - box.y];
      const angle = Math.atan2(y2 - y1, x2 - x1);
      const head = (turn: number) => `${x2 - Math.cos(angle + turn) * 18} ${y2 - Math.sin(angle + turn) * 18}`;
      return { box, path: `M${x1} ${y1}L${x2} ${y2}M${head(0.5)}L${x2} ${y2}L${head(-0.5)}` };
    }
    case 'circle': {
      const tight = around([mark.from, mark.to]);
      const box = { x: tight.x - 9, y: tight.y - 9, width: tight.width + 18, height: tight.height + 18 };
      return { box, path: loop({ ...box, x: 0, y: 0 }) };
    }
    case 'box': {
      const tight = around([mark.from, mark.to]);
      const box = { x: tight.x - 5, y: tight.y - 5, width: tight.width + 10, height: tight.height + 10 };
      return { box, path: `M10 0H${box.width - 10}Q${box.width} 0 ${box.width} 10V${box.height - 10}Q${box.width} ${box.height} ${box.width - 10} ${box.height}H10Q0 ${box.height} 0 ${box.height - 10}V10Q0 0 10 0Z` };
    }
  }
}

/** Puts the text next to the mark, and always fully on the screen. */
function placeLabel(label: HTMLElement, box: Box, kind: Drawn['kind']) {
  const gap = kind === 'note' ? 0 : 12;
  const { offsetWidth: width, offsetHeight: height } = label;
  const below = box.y + box.height + gap;
  const top = kind === 'note' ? box.y : below + height < innerHeight - 8 ? below : box.y - gap - height;
  const left = kind === 'point' ? box.x + 20 : kind === 'note' ? box.x : box.x + (box.width - width) / 2;
  label.style.left = `${Math.max(8, Math.min(innerWidth - width - 8, left)) - box.x}px`;
  label.style.top = `${Math.max(8, Math.min(innerHeight - height - 8, top)) - box.y}px`;
}

function draw(id: number, mark: Drawn) {
  const { box, path } = shape(mark);
  const element = document.createElement('div');
  element.className = 'mark';
  element.dataset.id = String(id);
  Object.assign(element.style, { left: `${box.x}px`, top: `${box.y}px`, width: `${box.width}px`, height: `${box.height}px` });
  if (path) {
    const picture = node('svg', { width: box.width, height: box.height });
    picture.append(node('path', { d: path, pathLength: 1, class: 'draw' }));
    element.append(picture);
  } else if (mark.kind === 'point') {
    const ring = document.createElement('div');
    ring.className = 'ring';
    const pointer = node('svg', { viewBox: '0 0 30 30', class: 'pointer' });
    pointer.append(node('path', { d: 'M1 1l7.6 23.4 4.9-9.7 9.9-4.7z' }));
    element.append(ring, pointer);
  }
  layer.append(element);
  if (mark.label) {
    const label = document.createElement('div');
    label.className = 'label';
    label.textContent = mark.label;
    element.append(label);
    placeLabel(label, box, mark.kind);
  }
  const close = document.createElement('button');
  close.className = 'close';
  close.textContent = '×';
  const area = extent(element);
  close.style.left = `${Math.max(4, area.left - 14) - box.x}px`;
  close.style.top = `${Math.max(4, area.top - 14) - box.y}px`;
  close.addEventListener('click', () => sky.send({ type: 'erase', id }));
  element.append(close);
}

/** Drawing plus label, since either may be larger. */
function extent(element: HTMLElement) {
  const boxes = [element, ...element.querySelectorAll('.label')].map(e => e.getBoundingClientRect()).filter(r => r.width || r.height);
  return {
    left: Math.min(...boxes.map(r => r.left)), top: Math.min(...boxes.map(r => r.top)),
    right: Math.max(...boxes.map(r => r.right)), bottom: Math.max(...boxes.map(r => r.bottom)),
  };
}

function erase(id?: number) {
  for (const element of layer.querySelectorAll<HTMLElement>(id === undefined ? '.mark' : `.mark[data-id="${id}"]`)) {
    element.classList.add('gone');
    setTimeout(() => element.remove(), 200);
  }
  touch(false);
}

let touching = false;
function touch(on: boolean) {
  if (on === touching) return;
  touching = on;
  sky.send({ type: 'touch', on });
}

addEventListener('mousemove', ({ clientX: x, clientY: y }) => {
  let over = false;
  for (const element of layer.querySelectorAll<HTMLElement>('.mark:not(.gone)')) {
    const { left, top, right, bottom } = extent(element);
    const near = x > left - 22 && x < right + 10 && y > top - 22 && y < bottom + 10;
    element.classList.toggle('near', near);
    const close = near && element.querySelector('.close')?.getBoundingClientRect();
    if (close && x > close.left - 3 && x < close.right + 3 && y > close.top - 3 && y < close.bottom + 3) over = true;
  }
  touch(over);
});

let resting: ReturnType<typeof setTimeout> | undefined;
sky.on((message: ToOverlay) => {
  switch (message.type) {
    case 'draw': return draw(message.id, message.mark);
    case 'erase': return erase(message.id);
    case 'look':
      document.documentElement.style.setProperty('--note', message.look.background);
      document.documentElement.style.setProperty('--note-text', message.look.text);
      return;
    case 'agent':
      clearTimeout(resting);
      if (!message.at) return agent.classList.remove('on');
      agent.classList.add('on');
      agent.style.transform = `translate(${message.at[0]}px, ${message.at[1]}px)`;
      resting = setTimeout(() => agent.classList.remove('on'), 1500);
  }
});
