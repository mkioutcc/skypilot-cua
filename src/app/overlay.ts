import type { Point } from '../contract.js';
import { find } from './bridge.js';
import { renderMarkdown } from './markdown.js';
import type { Drawn, ToOverlay } from './messages.js';
import { texts } from './text.js';

const layer = find('marks', HTMLElement);
const dismissAll = find('clear-all', HTMLButtonElement);
const agent = find('agent', HTMLElement);
const svg = 'http://www.w3.org/2000/svg';
let text = texts(navigator.language);
let markCount = 0;
type Anchor = NonNullable<Extract<ToOverlay, { type: 'draw' }>['anchor']>;

function updateDismissAll(count: number, bottom?: number) {
  markCount = count;
  if (bottom !== undefined) dismissAll.style.bottom = `${bottom}px`;
  dismissAll.hidden = count < 2;
  if (count >= 2) dismissAll.textContent = `× ${text.clearAll} (${count})`;
}
dismissAll.addEventListener('click', () => sky.send({ type: 'erase' }));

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

function shape(mark: Exclude<Drawn, { kind: 'note' }>): { box: Box; path?: string } {
  switch (mark.kind) {
    case 'point': return { box: { x: mark.at[0], y: mark.at[1], width: 30, height: 30 } };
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

function placeLabel(label: HTMLElement, box: Box, kind: Drawn['kind']) {
  const { offsetWidth: width, offsetHeight: height } = label;
  const below = box.y + box.height + 12;
  const top = below + height < innerHeight - 8 ? below : box.y - 12 - height;
  const left = kind === 'point' ? box.x + 20 : box.x + (box.width - width) / 2;
  label.style.left = `${clamp(left, innerWidth - width) - box.x}px`;
  label.style.top = `${clamp(top, innerHeight - height) - box.y}px`;
}

const clamp = (value: number, free: number) => Math.max(8, Math.min(free - 8, value));

/** Layout position, which an entry animation does not move. */
const spot = (label: HTMLElement): Box => {
  const mark = label.offsetParent instanceof HTMLElement ? label.offsetParent : label;
  return { x: mark.offsetLeft + label.offsetLeft, y: mark.offsetTop + label.offsetTop, width: label.offsetWidth, height: label.offsetHeight };
};

function placeNote(element: HTMLElement, label: HTMLElement, at: Point | undefined, anchor: Anchor) {
  const { offsetWidth: width, offsetHeight: height } = label;
  const left = clamp(at ? at[0] : innerWidth - width - 20, innerWidth - width);
  const start = clamp(at ? at[1] : anchor.top, innerHeight - height);
  const others = [
    ...[...layer.querySelectorAll<HTMLElement>('.mark:not(.gone) .label')].filter(other => other !== label).map(spot),
    ...(anchor.avoid ? [anchor.avoid] : []),
  ].filter(other => left < other.x + other.width && left + width > other.x);
  const blocked = (top: number) => others.find(other => top < other.y + other.height && top + height > other.y);
  const slide = (next: (other: Box) => number) => {
    let top = start;
    for (let other = blocked(top); other; other = blocked(top)) top = next(other);
    return top >= 8 && top + height <= innerHeight - 8 ? top : undefined;
  };
  const top = slide(other => other.y + other.height + 12) ?? slide(other => other.y - height - 12) ?? start;
  Object.assign(element.style, { left: `${left}px`, top: `${top}px` });
}

const icon = (name: string, ...shapes: string[]) => {
  const picture = node('svg', { viewBox: '0 0 24 24', class: name, 'aria-hidden': 'true' });
  for (const d of shapes) picture.append(node('path', { d }));
  return picture;
};

function closer(id: number) {
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'card-btn close';
  close.textContent = '×';
  close.setAttribute('aria-label', text.close);
  close.addEventListener('click', () => sky.send({ type: 'erase', id }));
  return close;
}

/** Copying goes through the main process: this window never has the focus Chromium wants for the clipboard. */
function copier(words: string) {
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'card-btn copy-btn';
  copy.setAttribute('aria-label', text.copy);
  copy.append(icon('copy-icon', 'M9 9h11v11H9z', 'M5 15H4V4h11v1'), icon('check-icon', 'm5 12.5 4.5 4.5L19 7.5'));
  const tip = document.createElement('span');
  tip.className = 'copy-tip';
  tip.setAttribute('role', 'status');
  let timer: ReturnType<typeof setTimeout> | undefined;
  copy.addEventListener('click', () => {
    sky.send({ type: 'copy', text: words });
    clearTimeout(timer);
    copy.dataset.copied = '';
    tip.textContent = text.copied;
    timer = setTimeout(() => {
      delete copy.dataset.copied;
      tip.textContent = '';
    }, 1800);
  });
  return [copy, tip];
}

function card(id: number, mark: Drawn) {
  const label = document.createElement('div');
  label.className = 'label';
  if (mark.kind === 'note') {
    label.classList.add('standalone');
    label.dataset.tone = mark.tone ?? 'note';
  }
  const body = document.createElement('div');
  body.className = 'card-body';
  body.append(renderMarkdown(mark.label));
  const actions = document.createElement('div');
  actions.className = 'card-actions';
  actions.append(...copier(mark.label), closer(id));
  label.append(body, actions);
  return label;
}

function draw(id: number, mark: Drawn, anchor: Anchor) {
  const element = document.createElement('div');
  element.className = 'mark';
  element.dataset.id = String(id);
  if (mark.kind === 'note') {
    layer.append(element);
    if (!mark.label) return;
    const label = card(id, mark);
    element.append(label);
    const body = label.firstElementChild!;
    label.classList.toggle('scrolls', body.scrollHeight > body.clientHeight);
    placeNote(element, label, mark.at, anchor);
    find('announcer', HTMLElement).textContent = mark.label;
    return;
  }
  const { box, path } = shape(mark);
  Object.assign(element.style, { left: `${box.x}px`, top: `${box.y}px`, width: `${box.width}px`, height: `${box.height}px` });
  if (path) {
    const picture = node('svg', { width: box.width, height: box.height, class: 'drawing' });
    picture.append(node('path', { d: path, pathLength: 1, class: 'draw' }));
    element.append(picture);
  } else if (mark.kind === 'point') {
    const ring = document.createElement('div');
    ring.className = 'ring';
    const pointer = node('svg', { viewBox: '0 0 30 30', class: 'drawing pointer' });
    pointer.append(node('path', { d: 'M1 1l7.6 23.4 4.9-9.7 9.9-4.7z' }));
    element.append(ring, pointer);
  }
  layer.append(element);
  if (mark.label) {
    const label = card(id, mark);
    element.append(label);
    const body = label.firstElementChild!;
    label.classList.toggle('scrolls', body.scrollHeight > body.clientHeight);
    placeLabel(label, box, mark.kind);
    find('announcer', HTMLElement).textContent = mark.label;
    return;
  }
  const close = closer(id);
  close.style.left = `${Math.max(4, box.x - 14) - box.x}px`;
  close.style.top = `${Math.max(4, box.y - 14) - box.y}px`;
  element.append(close);
}

function erase(id?: number) {
  for (const element of layer.querySelectorAll<HTMLElement>(id === undefined ? '.mark' : `.mark[data-id="${id}"]`)) {
    element.classList.add('gone');
    setTimeout(() => element.remove(), 200);
  }
  holdingPointer = false;
  touch(false);
}

let touching = false;
function touch(on: boolean) {
  if (on === touching) return;
  touching = on;
  sky.send({ type: 'touch', on });
}

const inside = ({ left, top, right, bottom }: DOMRect, { clientX: x, clientY: y }: MouseEvent, margin: number) =>
  x > left - margin && x < right + margin && y > top - margin && y < bottom + margin;

function hover(event: MouseEvent) {
  let over = !dismissAll.hidden && inside(dismissAll.getBoundingClientRect(), event, 6);
  for (const element of layer.querySelectorAll<HTMLElement>('.mark:not(.gone)')) {
    const label = element.querySelector('.label');
    const on = label ? inside(label.getBoundingClientRect(), event, 8) : inside(element.querySelector('.close')!.getBoundingClientRect(), event, 3);
    element.classList.toggle('near', on || (!label && inside(element.getBoundingClientRect(), event, 22)));
    over ||= on;
  }
  return over;
}

let holdingPointer = false;
addEventListener('mousemove', event => touch(hover(event) || holdingPointer));
addEventListener('mousedown', () => { holdingPointer = true; });
addEventListener('mouseup', event => {
  holdingPointer = false;
  touch(hover(event));
});
addEventListener('blur', () => { holdingPointer = false; });

let resting: ReturnType<typeof setTimeout> | undefined;
sky.on((message: ToOverlay) => {
  switch (message.type) {
    case 'draw': return draw(message.id, message.mark, message.anchor);
    case 'erase': return erase(message.id);
    case 'count': return updateDismissAll(message.count, message.bottom);
    case 'release':
      holdingPointer = false;
      touching = false;
      for (const element of layer.querySelectorAll<HTMLElement>('.mark.near')) element.classList.remove('near');
      return;
    case 'look':
      text = texts(message.locale);
      document.documentElement.lang = message.locale;
      document.documentElement.style.setProperty('--note', message.look.background);
      document.documentElement.style.setProperty('--note-text', message.look.text);
      updateDismissAll(markCount);
      return;
    case 'agent':
      clearTimeout(resting);
      if (!message.at) return agent.classList.remove('on');
      agent.classList.add('on');
      agent.style.transform = `translate(${message.at[0]}px, ${message.at[1]}px)`;
      resting = setTimeout(() => agent.classList.remove('on'), 1500);
  }
});
