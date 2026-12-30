import { find } from './bridge.js';
import type { Look, Microphone, Mood, ToBar } from './messages.js';
import type { CapturePacket } from './worklet.js';
import { fill, texts } from './text.js';

const card = find('card', HTMLElement);
const form = find('form', HTMLFormElement);
const capsule = find('capsule', HTMLElement);
const input = find('input', HTMLInputElement);
const orb = find('orb', HTMLButtonElement);
const micButton = find('mic', HTMLButtonElement);
const go = find('go', HTMLButtonElement);
const mode = find('mode', HTMLButtonElement);
const target = find('target', HTMLElement);
const orbMenu = find('orb-menu', HTMLElement);
const newChat = find('new-chat', HTMLButtonElement);
const clock = find('model-elapsed', HTMLElement);
const pin = find('pin', HTMLButtonElement);
const panel = find('activity-panel', HTMLElement);
const steps = find('steps', HTMLElement);
const review = find('review', HTMLElement);
const hold = find('hold', HTMLElement);
const holdGo = find('hold-go', HTMLButtonElement);
const clear = find('clear', HTMLButtonElement);
let text = texts(navigator.language);
let busy = false;
let mood: Mood = 'idle';
let microphone = '';
let pushToTalk = '';
let openMic = false;
let sound: Awaited<ReturnType<typeof listen>>;
let opening: ReturnType<typeof listen> | undefined;
/** Shown in the empty field while the microphone gets ready. */
let micNote = '';
let generation = 0;
let autoHide = true;
let defaultForeground = false;
let nextForeground: boolean | undefined;
let activeForeground = false;
let caller = '';
let idle: ReturnType<typeof setTimeout> | undefined;
let modelTimer: ReturnType<typeof setTimeout> | undefined;

const open = (id: string, on: boolean) => find(id, HTMLElement).classList.toggle('open', on);
const menuOpen = () => orbMenu.matches(':popover-open');

function record({ name, ms, returned }: Extract<ToBar, { type: 'activity' }>) {
  const follow = steps.scrollHeight - steps.scrollTop - steps.clientHeight < 8;
  const row = steps.querySelector<HTMLElement>('[data-state="pending"]') ?? document.createElement('div');
  const state = returned === undefined ? 'pending' : returned ? 'returned' : 'uncertain';
  row.dataset.state = state;
  row.setAttribute('role', 'listitem');
  const duration = ms === undefined ? '' : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
  const title = document.createElement('code');
  title.textContent = title.title = name;
  const time = document.createElement('span');
  time.textContent = duration;
  row.replaceChildren(title, text[state], time);
  if (!row.isConnected) steps.append(row);
  if (steps.childElementCount > 50) steps.firstElementChild?.remove();
  if (follow) steps.scrollTop = steps.scrollHeight;
}

function showActivity(on: boolean) {
  open('activity-panel', on);
  if (on) steps.scrollTop = steps.scrollHeight;
}

function activity() {
  clearTimeout(idle);
  card.classList.remove('departing');
  if (!generation || !autoHide || busy || input.value || grip || menuOpen() || (micState !== 'off' && micState !== 'failed')) return;
  idle = setTimeout(() => {
    card.classList.add('departing');
    idle = setTimeout(() => sky.send({ type: 'standby', generation }), 190);
  }, 10000);
}

function label(button: HTMLButtonElement, name: string) {
  button.title = name;
  button.setAttribute('aria-label', name);
}

function showMode() {
  const foreground = busy ? activeForeground : nextForeground ?? defaultForeground;
  card.dataset.mode = foreground ? 'foreground' : 'background';
  mode.setAttribute('aria-pressed', String(foreground));
  mode.disabled = busy;
  find('mode-name', HTMLElement).textContent = foreground ? text.front : busy ? text.back : text.auto;
  const use = mood === 'typing' ? text.usingKeyboard : foreground ? text.usingMouse : text.keepMouse;
  label(mode, busy ? use : foreground ? text.toBack : text.toFront);
}

// Leave short waits alone. The clock sits outside the live region so a screen
// reader does not announce each second.
function modelWait(waiting: boolean) {
  if (!waiting) {
    clearTimeout(modelTimer);
    modelTimer = undefined;
    clock.hidden = true;
    return;
  }
  if (modelTimer !== undefined) return;
  const started = performance.now();
  const tick = () => {
    const elapsed = performance.now() - started;
    clock.textContent = Math.round(elapsed / 1000) + 's';
    clock.hidden = false;
    modelTimer = setTimeout(tick, 1000);
  };
  modelTimer = setTimeout(tick, 6000);
}

function pttStatus() {
  return card.dataset.mic === 'ptt' ? text.pttListening : micState === 'flushing' ? text.pttFlushing : '';
}

function showMood() {
  card.dataset.mood = mood === 'idle' && sound ? 'listening' : mood;
  card.dataset.busy = String(busy);
  const origin = caller ? `${fill(text.from, { name: caller })} · ` : '';
  const status = find('mood', HTMLElement);
  const message = pttStatus() || micNote || (busy ? `${origin}${text[mood]}` : sound ? text.listening : '');
  if (status.textContent !== message) status.textContent = message;
  // The field has space for a few words only.
  const working = (caller && caller.length <= 8 ? caller + ' · ' : '') + (text[mood].split(/[，.]/)[0] ?? '');
  input.placeholder = pttStatus() || micNote || (busy ? working : sound ? text.listening : text.idle);
  showMode();
  arm();
  activity();
}

function arm() {
  const written = Boolean(input.value.trim());
  go.classList.toggle('armed', written);
  go.disabled = !written && !busy;
  label(go, !written && busy ? text.stop : text.send);
}

function paint(look: Look) {
  document.documentElement.style.setProperty('--note', look.background === '#17181c' ? 'transparent' : look.background);
  document.documentElement.style.setProperty('--note-text', look.text);
}

function hello(message: Extract<ToBar, { type: 'hello' }>) {
  text = texts(message.locale);
  document.documentElement.lang = message.locale;
  microphone = message.microphone;
  pushToTalk = message.pushToTalk;
  paint(message.look);
  find('input-label', HTMLElement).textContent = text.placeholder;
  autoHide = message.autoHide;
  defaultForeground = !message.background;
  pin.setAttribute('aria-checked', String(!autoHide));
  label(orb, text.menu);
  for (const [id, words] of [['new-chat-label', text.newChat], ['pin-label', text.pin], ['activity-toggle-label', text.activity], ['clear-label', text.clear],
    ['settings-label', text.settings], ['activity-label', text.activity]] as const) find(id, HTMLElement).textContent = words;
  panel.title = text.activityHint;
  steps.dataset.empty = text.noActivity;
  label(find('activity-close', HTMLButtonElement), text.close);
  find('review-title', HTMLElement).textContent = text.reviewing;
  find('review-cancel', HTMLElement).textContent = text.cancel;
  find('review-go', HTMLElement).textContent = text.goNow;
  labelMic();
  showMood();
}

function labelMic() {
  micButton.setAttribute('aria-pressed', String(micState === 'on'));
  const hint = pushToTalk ? ' · ' + fill(text.pttHint, { shortcut: pushToTalk }) : '';
  label(micButton, openMic ? text.mute : text.mic + hint);
}

async function listen() {
  let stream: MediaStream | undefined;
  try {
    const wanted = { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    stream = await navigator.mediaDevices.getUserMedia({ audio: { ...wanted, ...(microphone ? { deviceId: { ideal: microphone } } : {}) } });
    const context = new AudioContext({ sampleRate: 16000 });
    await context.audioWorklet.addModule(new URL('worklet.js', import.meta.url));
    const collector = new AudioWorkletNode(context, 'collector', { numberOfOutputs: 0 });
    const flushes = new Map<number, () => void>();
    collector.port.onmessage = ({ data }: MessageEvent<CapturePacket>) => {
      if (!('samples' in data)) return flushes.get(data.id)?.();
      if (data.id !== captureId) return;
      let power = 0;
      for (const value of data.samples) power += value * value;
      document.documentElement.style.setProperty('--level', Math.min(1, Math.sqrt(power / data.samples.length) * 9).toFixed(2));
      sky.audio(data.samples, data.id);
    };
    const start = (id: number) => collector.port.postMessage({ type: 'start', id });
    // Opening the device can outlive the press that requested it.
    if (micState === 'on') start(captureId);
    context.createMediaStreamSource(stream).connect(collector);
    const [track] = stream.getAudioTracks();
    // Unplugging the headset ends the track.
    track?.addEventListener('ended', () => sky.send({ type: 'mic-failed', reason: 'missing' }));
    return {
      start,
      flush: (id: number) => new Promise<void>(resolve => {
        const finish = () => { clearTimeout(timer); flushes.delete(id); resolve(); };
        const timer = setTimeout(finish, 150);
        flushes.set(id, finish);
        collector.port.postMessage({ type: 'flush', id });
      }),
      stop() {
        collector.port.close();
        for (const finish of flushes.values()) finish();
        for (const t of stream?.getTracks() ?? []) t.stop();
        void context.close();
        document.documentElement.style.setProperty('--level', '0');
      },
    };
  } catch (error) {
    for (const t of stream?.getTracks() ?? []) t.stop();
    sky.send({ type: 'mic-failed', reason: error instanceof DOMException && error.name === 'NotAllowedError' ? 'denied' : 'missing' });
    return undefined;
  }
}

let captureId = 0;
let micState: Microphone['state'] = 'off';
async function showMic(mic: Microphone, keepOpen: boolean) {
  if (mic.state === 'on') {
    captureId = mic.id;
    sound?.start(captureId);
  }
  micState = mic.state;
  micNote = mic.state === 'starting' ? text.starting : mic.state === 'downloading' ? fill(text.downloading, { share: Math.floor(mic.share * 100) }) : '';
  openMic = keepOpen;
  card.dataset.mic = mic.state === 'on' ? mic.mode : mic.state;
  micButton.dataset.state = mic.state;
  labelMic();
  if (mic.state === 'flushing') {
    showMood();
    await sound?.flush(mic.id);
    if (!openMic && captureId === mic.id) {
      sound?.stop();
      sound = undefined;
    }
    sky.send({ type: 'ptt-flushed', id: mic.id });
    return;
  }
  if (mic.state !== 'on') {
    sound?.stop();
    sound = undefined;
    open('speech', false);
  } else if (!sound && !opening) {
    showMood();
    opening = listen();
    const started = await opening;
    opening = undefined;
    if (micState === 'on') sound = started;
    else started?.stop();
  }
  showMood();
}

/** Stays the same while the task holds the foreground, whatever each step does. */
function showHold(state: Extract<ToBar, { type: 'hold' }>['hold']) {
  open('hold', Boolean(state));
  if (!state) return;
  hold.dataset.hold = state;
  find('hold-text', HTMLElement).textContent = text.hold[state];
  holdGo.textContent = state === 'ready' ? text.startNow : text.proceed;
  holdGo.hidden = state === 'holding' || state === 'resting';
}

function showReview(words: string, ms: number) {
  find('review-text', HTMLElement).textContent = words;
  open('review', true);
  find('review-meter', HTMLElement).animate([{ transform: 'scaleX(1)' }, { transform: 'scaleX(0)' }], { duration: ms, fill: 'forwards' });
}

sky.on((message: ToBar) => {
  switch (message.type) {
    case 'hello': return hello(message);
    case 'reset':
      modelWait(false);
      steps.replaceChildren();
      find('activity-task', HTMLElement).textContent = '';
      showActivity(false);
      open('speech', false);
      nextForeground = undefined;
      input.value = '';
      showMood();
      if (generation) input.focus();
      return;
    case 'activity': return record(message);
    case 'mood':
      if (!busy && message.busy) {
        steps.replaceChildren();
        find('activity-task', HTMLElement).textContent = message.task ?? '';
        caller = message.from ?? '';
        if (!caller) nextForeground = undefined;
      }
      ({ mood, busy } = message);
      modelWait(busy && mood === 'thinking');
      {
        const location = busy && message.location;
        const name = location ? [fill(text.display, { number: location.screen.replace(/^screen/, '') }), location.app].filter(Boolean).join(' · ') : '';
        if (target.textContent !== name) target.textContent = target.title = name;
        target.hidden = !name;
      }
      activeForeground = Boolean(message.foreground);
      if (!busy) caller = '';
      return showMood();
    case 'words': {
      const speech = find('speech-text', HTMLElement);
      if (message.text) speech.textContent = message.text;
      open('speech', !message.final && Boolean(message.text));
      speech.scrollTop = speech.scrollHeight;
      return;
    }
    case 'mic': void showMic(message.mic, message.open); return;
    case 'hold': return showHold(message.hold);
    case 'review': return showReview(message.text, message.ms);
    case 'reviewed': return open('review', false);
    case 'marks': clear.hidden = message.count === 0; return;
    case 'look': return paint(message.look);
    case 'toggle-mic': micButton.click(); return;
    case 'hidden':
      clearTimeout(idle);
      generation = 0;
      orbMenu.togglePopover(false);
      if (!message.suspended) {
        nextForeground = undefined;
        showActivity(false);
      }
      through = true;
      input.blur();
      return;
    case 'shown':
      if (!generation) card.classList.add('arriving');
      generation = message.generation;
      card.dataset.corner = message.corner;
      showMood();
      if (message.focus) input.focus();
  }
});

card.addEventListener('animationend', event => {
  if (event.animationName === 'arrive') card.classList.remove('arriving');
});
for (const name of ['input', 'focusin', 'keydown', 'pointerdown', 'wheel', 'pointermove']) card.addEventListener(name, activity);
pin.addEventListener('click', () => sky.send({ type: 'pin', pinned: autoHide }));
mode.addEventListener('click', () => {
  nextForeground = !(nextForeground ?? defaultForeground);
  sky.send({ type: 'mode', foreground: nextForeground });
  showMode();
});

form.addEventListener('submit', event => {
  event.preventDefault();
  const words = input.value.trim();
  if (!words) {
    if (busy) sky.send({ type: 'stop' });
    return;
  }
  input.value = '';
  arm();
  sky.send({ type: 'submit', text: words });
});
input.addEventListener('input', arm);
input.addEventListener('keydown', event => {
  // While an input method is composing, Enter and Escape belong to it.
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter') {
    event.preventDefault();
    form.requestSubmit();
  } else if (event.key === 'Escape') {
    if (menuOpen()) orbMenu.togglePopover(false);
    else if (panel.classList.contains('open')) showActivity(false);
    else if (busy) return;
    else if (input.value) input.value = '';
    else sky.send({ type: 'leave' });
    arm();
    activity();
  }
});
addEventListener('keydown', event => {
  if (event.isComposing || event.keyCode === 229 || !(event.ctrlKey || event.metaKey)) return;
  if (event.key.toLowerCase() === 'n' && !event.altKey && !event.shiftKey) {
    event.preventDefault();
    if (!event.repeat) newChat.click();
  } else if (event.key.toLowerCase() === 'd') {
    event.preventDefault();
    micButton.click();
  }
});
micButton.addEventListener('click', () => {
  openMic = !openMic;
  labelMic();
  sky.send({ type: 'mic', on: openMic });
});
const choose = (item: HTMLElement, run: () => void) => item.addEventListener('click', () => {
  orbMenu.togglePopover(false);
  run();
});
choose(find('settings', HTMLElement), () => sky.send({ type: 'settings' }));
choose(newChat, () => sky.send({ type: 'new-chat' }));
choose(clear, () => sky.send({ type: 'clear' }));
choose(find('activity-toggle', HTMLElement), () => showActivity(!panel.classList.contains('open')));
find('activity-close', HTMLElement).addEventListener('click', () => showActivity(false));
holdGo.addEventListener('click', () => sky.send({ type: 'proceed' }));
find('review-cancel', HTMLElement).addEventListener('click', () => sky.send({ type: 'review', go: false }));
find('review-go', HTMLElement).addEventListener('click', () => sky.send({ type: 'review', go: true }));
review.addEventListener('keydown', event => { if (event.key === 'Escape') sky.send({ type: 'review', go: false }); });

const items = () => [...orbMenu.querySelectorAll('button')].filter(item => !item.hidden);

/** Keyboard users go straight to the first item. A click leaves the focus on the button. */
function showMenu(enter: boolean) {
  orb.focus();
  if (!menuOpen()) orbMenu.togglePopover({ source: orb, force: true });
  if (enter) items()[0]?.focus();
}

orbMenu.addEventListener('toggle', event => {
  const opened = event.newState === 'open';
  orb.setAttribute('aria-expanded', String(opened));
  if (opened && !CSS.supports('position-area', 'block-end')) {
    const { left, bottom } = orb.getBoundingClientRect();
    orbMenu.style.left = `${Math.max(8, Math.min(innerWidth - orbMenu.offsetWidth - 8, left))}px`;
    orbMenu.style.top = `${bottom + 8}px`;
  }
  activity();
});
orbMenu.addEventListener('pointermove', event => {
  if (event.target instanceof Element) event.target.closest('button')?.focus();
});
orbMenu.addEventListener('keydown', event => { if (event.key === 'Tab') orbMenu.togglePopover(false); });
addEventListener('blur', () => orbMenu.togglePopover(false));
if (!('focusGroup' in HTMLElement.prototype)) {
  orbMenu.querySelector('[focusgroup]')?.setAttribute('role', 'menu');
  for (const item of orbMenu.querySelectorAll('button:not([role])')) item.setAttribute('role', 'menuitem');
  orbMenu.addEventListener('keydown', event => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const all = items();
    const at = all.findIndex(item => item === document.activeElement);
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? all.length - 1 : (at + (event.key === 'ArrowUp' ? -1 : 1) + all.length) % all.length;
    event.preventDefault();
    all[next]?.focus();
  });
}

// The browser closes an open menu before the click arrives, so a pointer click goes by what was open when it began.
// Enter and Space have no pointer. After a drag, the click goes to the capsule instead.
let pressedOpen = false;
orb.addEventListener('click', event => {
  if (event.detail ? pressedOpen : menuOpen()) orbMenu.togglePopover(false);
  else showMenu(!event.detail);
});
orb.addEventListener('keydown', event => {
  if (event.key === 'ArrowDown') {
    event.preventDefault();
    return showMenu(true);
  }
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  event.preventDefault();
  const side = event.key === 'ArrowLeft' ? 'left' : 'right';
  sky.send({ type: 'dock', corner: card.dataset.corner === 'center' || card.dataset.corner === side ? side : 'center' });
});

// An empty field can be a handle. Don't focus it until a click is distinct from a drag.
let grip: { start: PointerEvent; moving: boolean } | undefined;
capsule.addEventListener('pointerdown', event => {
  const target = event.target;
  if (grip || !event.isPrimary || event.button !== 0 || !(target instanceof Element)) return;
  if (target.closest('button:not(#orb)')) return;
  if (target === input && input.value) return;
  event.preventDefault();
  pressedOpen = menuOpen();
  grip = { start: event, moving: false };
  activity();
});
addEventListener('pointermove', event => {
  if (!grip || grip.start.pointerId !== event.pointerId) return;
  if (!(event.buttons & 1)) return release(event);
  const { start } = grip;
  if (!grip.moving) {
    if (Math.hypot(event.screenX - start.screenX, event.screenY - start.screenY) < 4) return;
    grip.moving = true;
    capsule.setPointerCapture(event.pointerId);
    card.classList.add('dragging');
  }
  sky.send({ type: 'drag', x: Math.round(event.screenX - start.clientX), y: Math.round(event.screenY - start.clientY) });
});
// Capture may be cancelled before it takes effect, in which case there's no lostpointercapture.
function release(event: PointerEvent) {
  if (grip?.start.pointerId !== event.pointerId) return;
  const { start, moving } = grip;
  grip = undefined;
  if (moving) {
    card.classList.remove('dragging');
    sky.send({ type: 'dock' });
  } else if (event.type === 'pointerup' && start.target === input) input.focus();
  activity();
  pass(!solid(document.elementFromPoint(event.clientX, event.clientY)));
}
addEventListener('pointerup', release);
addEventListener('pointercancel', release);
capsule.addEventListener('lostpointercapture', release);

/** Everything around the visible parts belongs to the apps below. */
const solid = (target: EventTarget | null) => target instanceof Element && Boolean(target.closest('#capsule, #orb-menu:popover-open, .float-strip.open'));
let through = true;
const pass = (next: boolean) => {
  if (next === through || grip) return;
  through = next;
  sky.send({ type: 'through', through });
};
addEventListener('mousemove', event => pass(!solid(event.target)));
document.addEventListener('mouseleave', () => pass(true));
sky.send({ type: 'ready' });
