import { find } from './bridge.js';
import type { Look, Microphone, Mood, ToBar } from './messages.js';
import { explain, fill, texts } from './text.js';

const card = find('card', HTMLElement);
const form = find('form', HTMLFormElement);
const input = find('input', HTMLTextAreaElement);
const orb = find('orb', HTMLButtonElement);
const micButton = find('mic', HTMLButtonElement);
const go = find('go', HTMLButtonElement);
const lines = find('lines', HTMLOListElement);
const review = find('review', HTMLElement);
const clear = find('clear', HTMLButtonElement);
const unfold = find('unfold', HTMLButtonElement);
let text = texts(navigator.language);
let busy = false;
let mood: Mood = 'idle';
let microphone = '';
let sound: { stop(): void } | undefined;
let live: HTMLLIElement | undefined;
let compact = true;
let fading: ReturnType<typeof setTimeout> | undefined;

const open = (id: string, on: boolean) => find(id, HTMLElement).classList.toggle('open', on);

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
  peek(kind);
  item.scrollIntoView({ block: 'end' });
  return item;
}

/** The compact row shows the newest message for a moment. Questions and problems stay until the user reacts. */
function peek(kind = '') {
  clearTimeout(fading);
  open('feed', !compact || Boolean(kind));
  if (compact && kind && kind !== 'question' && kind !== 'problem' && kind !== 'you live') fading = setTimeout(fade, 7000, performance.now() + 20000);
}
/** Waits while the pointer rests on the text, but not forever: Windows may never report that it left. */
function fade(latest: number) {
  if (!compact) return;
  if (card.matches(':hover') && performance.now() < latest) fading = setTimeout(fade, 1500, latest);
  else open('feed', false);
}

function shape(next: boolean) {
  compact = next;
  card.classList.toggle('compact', compact);
  peek();
  if (!compact) {
    open('feed', lines.childElementCount > 0);
    lines.lastElementChild?.scrollIntoView({ block: 'end' });
  }
  showMood();
}

function showMood(task?: string, from?: string) {
  card.dataset.mood = mood === 'idle' && sound ? 'listening' : mood;
  card.dataset.busy = String(busy);
  const origin = from ? `${fill(text.from, { name: from })} · ` : '';
  find('mood', HTMLElement).textContent = busy ? `${origin}${text[mood]}` : sound ? text.listening : '';
  find('hint', HTMLElement).textContent = busy ? text.stopHint : '';
  open('status', mood !== 'reviewing' && (busy || Boolean(sound)));
  // The narrow row has space for a few words only.
  const brief = busy ? text[mood].split(/[，.]/)[0] ?? '' : sound ? text.listening : text.idle;
  input.placeholder = compact ? brief : busy ? text.placeholderBusy : text.placeholder;
  if (from && task && lines.lastElementChild?.textContent !== task) line('you', task);
  arm();
}

function arm() {
  const written = Boolean(input.value.trim());
  go.classList.toggle('armed', written);
  const label = !written && busy ? text.stop : text.send;
  go.title = label;
  go.setAttribute('aria-label', label);
}

function paint(look: Look) {
  document.documentElement.style.setProperty('--note', look.background);
  document.documentElement.style.setProperty('--note-text', look.text);
}

function hello(message: Extract<ToBar, { type: 'hello' }>) {
  text = texts(message.locale);
  document.documentElement.lang = message.locale;
  microphone = message.microphone;
  paint(message.look);
  find('input-label', HTMLElement).textContent = text.placeholder;
  orb.title = text.move;
  orb.setAttribute('aria-label', text.move);
  find('settings', HTMLElement).textContent = text.settings;
  find('hide', HTMLElement).textContent = text.hide;
  unfold.title = text.unfold;
  unfold.setAttribute('aria-label', text.unfold);
  find('review-title', HTMLElement).textContent = text.reviewing;
  find('review-cancel', HTMLElement).textContent = text.cancel;
  find('review-go', HTMLElement).textContent = text.goNow;
  clear.textContent = text.clear;
  if (message.welcome && !lines.childElementCount) line('reply', fill(text.welcome, { shortcut: message.shortcut }));
  labelMic(false);
  showMood();
}

function labelMic(on: boolean) {
  micButton.setAttribute('aria-pressed', String(on));
  micButton.title = on ? text.mute : text.mic;
  micButton.setAttribute('aria-label', micButton.title);
}

async function listen() {
  let stream: MediaStream | undefined;
  try {
    const wanted = { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    stream = await navigator.mediaDevices.getUserMedia({ audio: { ...wanted, ...(microphone ? { deviceId: { ideal: microphone } } : {}) } });
    const context = new AudioContext({ sampleRate: 16000 });
    await context.audioWorklet.addModule(new URL('worklet.js', import.meta.url));
    const collector = new AudioWorkletNode(context, 'collector', { numberOfOutputs: 0 });
    collector.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
      let power = 0;
      for (const value of data) power += value * value;
      document.documentElement.style.setProperty('--level', Math.min(1, Math.sqrt(power / data.length) * 9).toFixed(2));
      sky.audio(data);
    };
    context.createMediaStreamSource(stream).connect(collector);
    const [track] = stream.getAudioTracks();
    // Unplugging the headset ends the track.
    track?.addEventListener('ended', () => sky.send({ type: 'mic-failed', reason: 'missing' }));
    return { stop() {
      for (const t of stream?.getTracks() ?? []) t.stop();
      void context.close();
      document.documentElement.style.setProperty('--level', '0');
    } };
  } catch (error) {
    for (const t of stream?.getTracks() ?? []) t.stop();
    sky.send({ type: 'mic-failed', reason: error instanceof DOMException && error.name === 'NotAllowedError' ? 'denied' : 'missing' });
    return undefined;
  }
}

let micState: Microphone['state'] = 'off';
async function showMic(mic: Microphone) {
  micState = mic.state;
  micButton.dataset.state = mic.state;
  labelMic(mic.state === 'on');
  if (mic.state !== 'on') {
    sound?.stop();
    sound = undefined;
    live?.remove();
    live = undefined;
  }
  if (mic.state === 'on' && !sound) {
    const started = await listen();
    if (micState === 'on') sound = started;
    else started?.stop();
  }
  showMood();
  if (mic.state === 'failed') line('problem', text[mic.reason]);
  if (mic.state === 'downloading' || mic.state === 'starting') {
    open('status', true);
    find('mood', HTMLElement).textContent = mic.state === 'starting' ? text.starting : fill(text.downloading, { share: Math.floor(mic.share * 100) });
    if (compact) input.placeholder = find('mood', HTMLElement).textContent;
  }
}

function showReview(words: string, ms: number) {
  find('review-text', HTMLElement).textContent = words;
  open('review', true);
  find('review-meter', HTMLElement).animate([{ transform: 'scaleX(1)' }, { transform: 'scaleX(0)' }], { duration: ms, fill: 'forwards' });
}

sky.on((message: ToBar) => {
  switch (message.type) {
    case 'hello': return hello(message);
    case 'mood':
      ({ mood, busy } = message);
      return showMood(message.task, message.from);
    case 'say': line(message.kind, message.kind === 'problem' || message.kind === 'question' ? explain(text, message.text) : message.text); return;
    case 'words':
      live ??= line('you live', message.text);
      live.textContent = message.text;
      live.scrollIntoView({ block: 'end' });
      if (message.final) {
        live.classList.remove('live');
        live = undefined;
        peek('you');
      }
      return;
    case 'mic': void showMic(message.mic); return;
    case 'review': return showReview(message.text, message.ms);
    case 'reviewed': return open('review', false);
    case 'marks': clear.hidden = message.count === 0; return;
    case 'look': return paint(message.look);
    case 'toggle-mic': micButton.click(); return;
    case 'shown':
      card.dataset.corner = message.corner;
      shape(message.compact);
      if (message.focus) input.focus();
  }
});

form.addEventListener('submit', event => {
  event.preventDefault();
  const words = input.value.trim();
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
    else if (compact) sky.send({ type: 'leave' });
    else sky.send({ type: 'fold', compact: true });
    arm();
  }
});
addEventListener('keydown', event => {
  if (event.key.toLowerCase() === 'd' && (event.ctrlKey || event.metaKey) && !event.isComposing) {
    event.preventDefault();
    micButton.click();
  }
});
micButton.addEventListener('click', () => sky.send({ type: 'mic', on: micState === 'off' || micState === 'failed' }));
find('settings', HTMLElement).addEventListener('click', () => sky.send({ type: 'settings' }));
find('hide', HTMLElement).addEventListener('click', () => sky.send({ type: 'fold', compact: true }));
unfold.addEventListener('click', () => sky.send({ type: 'fold', compact: false }));
lines.addEventListener('click', () => { if (compact && !getSelection()?.toString()) sky.send({ type: 'fold', compact: false }); });
clear.addEventListener('click', () => sky.send({ type: 'clear' }));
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
  if (!target.closest('#form, #status, #tools') || target.closest('button:not(#orb)')) return;
  if (target === input && input.value) return;
  event.preventDefault();
  card.setPointerCapture(event.pointerId);
  grip = { start: event, moving: false };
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
