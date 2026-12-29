import { find } from './bridge.js';
import type { BarMode, Look, Microphone, Mood, ToBar } from './messages.js';
import type { CapturePacket } from './worklet.js';
import { explain, fill, texts } from './text.js';

const card = find('card', HTMLElement);
const form = find('form', HTMLFormElement);
const input = find('input', HTMLTextAreaElement);
const orb = find('orb', HTMLButtonElement);
const micButton = find('mic', HTMLButtonElement);
const go = find('go', HTMLButtonElement);
const mode = find('mode', HTMLButtonElement);
const target = find('target', HTMLElement);
const newChat = find('new-chat', HTMLButtonElement);
const pillLabel = find('pill-label', HTMLElement);
const clocks = document.querySelectorAll<HTMLElement>('.model-elapsed');
const pin = find('pin', HTMLButtonElement);
const lines = find('lines', HTMLOListElement);
const log = find('activity', HTMLDetailsElement);
const steps = find('steps', HTMLElement);
const review = find('review', HTMLElement);
const hold = find('hold', HTMLElement);
const holdGo = find('hold-go', HTMLButtonElement);
const clear = find('clear', HTMLButtonElement);
const unfold = find('unfold', HTMLButtonElement);
let text = texts(navigator.language);
let busy = false;
let mood: Mood = 'idle';
let microphone = '';
let pushToTalk = '';
let openMic = false;
let sound: Awaited<ReturnType<typeof listen>>;
let opening: ReturnType<typeof listen> | undefined;
let live: HTMLLIElement | undefined;
const compact = () => card.classList.contains('compact');
const pill = () => card.classList.contains('pill');
let generation = 0;
let autoHide = true;
let defaultForeground = false;
let nextForeground: boolean | undefined;
let activeForeground = false;
let caller = '';
let idle: ReturnType<typeof setTimeout> | undefined;
let fading: ReturnType<typeof setTimeout> | undefined;
let modelTimer: ReturnType<typeof setTimeout> | undefined;
let slow = false;

const open = (id: string, on: boolean) => find(id, HTMLElement).classList.toggle('open', on);

function record({ name, ms, returned }: Extract<ToBar, { type: 'activity' }>) {
  log.hidden = false;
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
  find('latest', HTMLElement).textContent = `${name} · ${text[state]}`;
  if (pill()) showPill();
  if (follow) steps.scrollTop = steps.scrollHeight;
}
log.addEventListener('toggle', () => { if (log.open) steps.scrollTop = steps.scrollHeight; });

function activity() {
  clearTimeout(idle);
  card.classList.remove('departing');
  if (!generation || !autoHide || busy || input.value || grip || (micState !== 'off' && micState !== 'failed')) return;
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

/** Only the previous exchange stays, so the card covers little of the screen. */
function tidy() {
  const asked = lines.querySelectorAll('.you');
  const keep = asked[asked.length - 1];
  while (lines.firstElementChild && lines.firstElementChild !== keep) lines.firstElementChild.remove();
}

function line(kind: string, words: string) {
  if (kind.startsWith('you')) tidy();
  const item = document.createElement('li');
  item.className = kind;
  item.textContent = words;
  lines.append(item);
  if (!(compact() && kind === 'you' && caller)) peek(kind);
  lines.scrollTop = lines.scrollHeight;
  activity();
  return item;
}

/** Pinned bars fade the reply independently. In standby mode the whole panel leaves together. */
function peek(kind = '') {
  clearTimeout(fading);
  open('feed', !pill() && (!compact() || Boolean(kind)));
  if (compact() && !autoHide && kind && kind !== 'question' && kind !== 'problem' && kind !== 'you live') fading = setTimeout(fade, 7000, performance.now() + 20000);
}
/** Waits while the pointer rests on the text, but not forever: Windows may never report that it left. */
function fade(latest: number) {
  if (!compact()) return;
  if (card.matches(':hover') && performance.now() < latest) fading = setTimeout(fade, 1500, latest);
  else open('feed', false);
}

function shape(next: BarMode) {
  const wasCompact = compact();
  card.classList.toggle('compact', next === 'compact');
  card.classList.toggle('pill', next === 'pill');
  if (!wasCompact || !compact()) peek(live ? 'you live' : '');
  if (next === 'expanded') {
    open('feed', lines.childElementCount > 0);
    lines.lastElementChild?.scrollIntoView({ block: 'end' });
  }
  showMood();
}

function showPill() {
  const detail = steps.querySelector('[data-state=pending] code')?.textContent || (activeForeground ? text.front : text.back);
  const summary = live?.textContent || pttStatus() || `${slow ? text.modelWait : text[mood]} · ${detail}`;
  if (pillLabel.textContent !== summary) pillLabel.textContent = pillLabel.title = summary;
}

// Leave short waits alone. The clock sits outside the live region so a screen
// reader does not announce each second, and stays put across bar layout changes.
function modelWait(waiting: boolean) {
  if (!waiting) {
    clearTimeout(modelTimer);
    modelTimer = undefined;
    slow = false;
    for (const clock of clocks) clock.hidden = true;
    return;
  }
  if (modelTimer !== undefined) return;
  const started = performance.now();
  const tick = () => {
    const elapsed = performance.now() - started;
    slow = true;
    for (const clock of clocks) {
      clock.textContent = Math.round(elapsed / 1000) + 's';
      clock.hidden = false;
    }
    if (pill()) showPill();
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
  const message = pttStatus() || (busy ? `${origin}${text[mood]}` : sound ? text.listening : '');
  if (status.textContent !== message) status.textContent = message;
  find('hint', HTMLElement).textContent = busy ? text.stopHint : '';
  open('status', mood !== 'reviewing' && Boolean(message));
  // The narrow row has space for a few words only.
  const brief = busy ? text[mood].split(/[，.]/)[0] ?? '' : sound ? text.listening : text.idle;
  input.placeholder = compact() ? pttStatus() || (caller && caller.length <= 8 ? caller + ' · ' : '') + brief : busy ? text.placeholderBusy : text.placeholder;
  showMode();
  if (pill()) showPill();
  arm();
  activity();
}

function arm() {
  const written = !pill() && Boolean(input.value.trim());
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
  pin.setAttribute('aria-pressed', String(!autoHide));
  label(pin, autoHide ? text.pin : text.unpin);
  label(orb, text.move);
  label(newChat, text.newChat);
  label(find('settings', HTMLButtonElement), text.settings);
  find('activity-label', HTMLElement).textContent = text.activity;
  log.title = text.activityHint;
  find('settings-label', HTMLElement).textContent = text.settings;
  label(find('hide', HTMLButtonElement), text.hide);
  label(unfold, text.unfold);
  find('review-title', HTMLElement).textContent = text.reviewing;
  find('review-cancel', HTMLElement).textContent = text.cancel;
  find('review-go', HTMLElement).textContent = text.goNow;
  clear.textContent = text.clear;
  if (message.welcome && !lines.childElementCount) line('reply', fill(text.welcome, { shortcut: message.shortcut }));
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
    live?.remove();
    live = undefined;
  } else if (!sound && !opening) {
    showMood();
    opening = listen();
    const started = await opening;
    opening = undefined;
    if (micState === 'on') sound = started;
    else started?.stop();
  }
  showMood();
  if (mic.state === 'failed') line('problem', text[mic.reason]);
  if (mic.state === 'downloading' || mic.state === 'starting') {
    open('status', true);
    find('mood', HTMLElement).textContent = mic.state === 'starting' ? text.starting : fill(text.downloading, { share: Math.floor(mic.share * 100) });
    if (compact()) input.placeholder = find('mood', HTMLElement).textContent;
  }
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
      clearTimeout(fading);
      lines.replaceChildren();
      open('feed', false);
      steps.replaceChildren();
      find('latest', HTMLElement).textContent = '';
      log.hidden = true;
      log.open = false;
      live = undefined;
      nextForeground = undefined;
      input.value = '';
      showMood();
      if (generation && !pill()) input.focus();
      return;
    case 'activity': return record(message);
    case 'mood':
      if (!busy && message.busy) {
        log.hidden = true;
        steps.replaceChildren();
        caller = message.from ?? '';
        if (caller && message.task) line('you', message.task);
        else nextForeground = undefined;
        if (compact()) peek(live ? 'you live' : '');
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
    case 'say': line(message.kind, message.kind === 'problem' || message.kind === 'question' ? explain(text, message.text) : message.text); return;
    case 'words':
      if (!message.text && message.final) {
        live?.remove();
        live = undefined;
        if (pill()) showPill();
        return;
      }
      live ??= line('you live', message.text);
      live.textContent = message.text;
      if (pill()) showPill();
      live.scrollIntoView({ block: 'end' });
      if (message.final) {
        live.classList.remove('live');
        live = undefined;
        peek('you');
      }
      return;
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
      if (!message.suspended) nextForeground = undefined;
      through = true;
      input.blur();
      return;
    case 'shown':
      if (!generation) card.classList.add('arriving');
      generation = message.generation;
      card.dataset.corner = message.corner;
      shape(message.mode);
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
  const words = pill() ? '' : input.value.trim();
  if (!words) {
    if (busy) sky.send({ type: 'stop' });
    return;
  }
  line('you', words);
  input.value = '';
  arm();
  sky.send({ type: 'submit', text: words });
});
input.addEventListener('input', arm);
input.addEventListener('keydown', event => {
  // While an input method is composing, Enter and Escape belong to it.
  if (event.isComposing || event.keyCode === 229) return;
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    form.requestSubmit();
  } else if (event.key === 'Escape' && !busy) {
    if (input.value) input.value = '';
    else if (compact()) sky.send({ type: 'leave' });
    else sky.send({ type: 'fold' });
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
find('settings', HTMLElement).addEventListener('click', () => sky.send({ type: 'settings' }));
newChat.addEventListener('click', () => sky.send({ type: 'new-chat' }));
find('hide', HTMLElement).addEventListener('click', () => sky.send({ type: 'fold' }));
unfold.addEventListener('click', () => sky.send({ type: 'unfold' }));
lines.addEventListener('click', () => { if (compact() && !getSelection()?.toString()) unfold.click(); });
clear.addEventListener('click', () => sky.send({ type: 'clear' }));
holdGo.addEventListener('click', () => sky.send({ type: 'proceed' }));
find('review-cancel', HTMLElement).addEventListener('click', () => sky.send({ type: 'review', go: false }));
find('review-go', HTMLElement).addEventListener('click', () => sky.send({ type: 'review', go: true }));
review.addEventListener('keydown', event => { if (event.key === 'Escape') sky.send({ type: 'review', go: false }); });

orb.addEventListener('keydown', event => {
  if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
  event.preventDefault();
  const side = event.key === 'ArrowLeft' ? 'left' : 'right';
  sky.send({ type: 'dock', corner: card.dataset.corner === 'center' || card.dataset.corner === side ? side : 'center' });
});

// An empty field can be a handle. Don't focus it (and widen the bar) until a click is distinct from a drag.
let grip: { start: PointerEvent; moving: boolean } | undefined;
card.addEventListener('pointerdown', event => {
  const target = event.target;
  if (grip || !event.isPrimary || event.button !== 0 || !(target instanceof Element)) return;
  if (target.closest('#feed, #hold, #review, #activity, button:not(#orb)')) return;
  if (target === input && input.value) return;
  event.preventDefault();
  card.setPointerCapture(event.pointerId);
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
  } else if (event.type === 'pointerup' && start.target === input && (event.target === card || event.target === input)) {
    input.focus();
  }
  activity();
  pass(!card.matches(':hover'));
}
addEventListener('pointerup', release);
addEventListener('pointercancel', release);
card.addEventListener('lostpointercapture', release);

/** Everything around the card belongs to the apps below it. */
let through = true;
const pass = (next: boolean) => {
  if (next === through || grip) return;
  through = next;
  sky.send({ type: 'through', through });
};
addEventListener('mousemove', event => pass(!(event.target instanceof Element && event.target.closest('#card'))));
document.addEventListener('mouseleave', () => pass(true));
sky.send({ type: 'ready' });
