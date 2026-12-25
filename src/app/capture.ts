/** Runs in a hidden window. Keeps the newest frame of each screen and notices when it stops changing. */
type Live = { track: MediaStreamTrack; latest?: VideoFrame; small: OffscreenCanvas; width: number; height: number; light: Uint8Array; before: Uint8Array; changedAt: number };
const live = new Map<string, Live>();
const cell = 8;
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function measure(screen: Live, frame: VideoFrame) {
  const { small } = screen;
  const context = small.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('No canvas.');
  context.imageSmoothingQuality = 'medium';
  context.drawImage(frame, 0, 0, small.width, small.height);
  const { data } = context.getImageData(0, 0, small.width, small.height);
  const light = new Uint8Array(small.width * small.height);
  let changed = 0;
  for (let i = 0; i < light.length; i++) {
    const value = ((data[i * 4] ?? 0) * 77 + (data[i * 4 + 1] ?? 0) * 150 + (data[i * 4 + 2] ?? 0) * 29) >> 8;
    if (Math.abs(value - (screen.light[i] ?? 0)) > 9) changed++;
    light[i] = value;
  }
  screen.light = light;
  // A clock or a caret does not keep the view busy.
  if (changed > 12) screen.changedAt = performance.now();
}

/** Whether anything moved since the last step began. */
const answered = ({ light, before }: Live) => light.some((value, i) => Math.abs(value - (before[i] ?? 0)) > 3);

async function follow(screen: Live) {
  const reader = new MediaStreamTrackProcessor({ track: screen.track }).readable.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) return;
    measure(screen, value);
    screen.latest?.close();
    screen.latest = value;
  }
}

const api = {
  async start(name: string, width: number, height: number, longest: number) {
    if (live.has(name)) return;
    const stream = await navigator.mediaDevices.getDisplayMedia({ audio: false, video: { width, height, frameRate: 20, cursor: 'never' } as MediaTrackConstraints });
    const [track] = stream.getVideoTracks();
    if (!track) throw new Error('No screen image.');
    const scale = Math.min(1, longest / Math.max(width, height));
    const image = { width: Math.round(width * scale), height: Math.round(height * scale) };
    const small = new OffscreenCanvas(Math.ceil(image.width / cell), Math.ceil(image.height / cell));
    const screen: Live = { track, small, ...image, light: new Uint8Array(small.width * small.height), before: new Uint8Array(), changedAt: performance.now() };
    track.addEventListener('ended', () => live.delete(name));
    live.set(name, screen);
    void follow(screen).catch(() => {}).finally(() => { if (live.get(name) === screen) live.delete(name); });
  },
  /** Full resolution, local use only. Lossy model previews cannot prove a boundary is closed. */
  async lossless(name: string) {
    const frame = live.get(name)?.latest;
    if (!frame || frame.displayWidth * frame.displayHeight > 16_000_000) return;
    const canvas = new OffscreenCanvas(frame.displayWidth, frame.displayHeight);
    const context = canvas.getContext('2d');
    if (!context) return;
    context.drawImage(frame, 0, 0);
    return new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
  },
  async shoot(name: string, settle: boolean) {
    const screen = live.get(name);
    if (!screen) throw new Error('Screen not captured.');
    const begin = performance.now();
    while (!screen.latest && performance.now() - begin < 4000) await pause(20);
    if (settle) {
      await pause(110);
      while (performance.now() - begin < 1500) {
        const calm = performance.now() - screen.changedAt >= 160;
        // Many apps answer only after a moment. Without any answer yet they get longer.
        if (calm && (answered(screen) || performance.now() - begin > 700)) break;
        await pause(20);
      }
    }
    if (!screen.latest) throw new Error('No screen image yet.');
    const canvas = new OffscreenCanvas(screen.width, screen.height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('No canvas.');
    context.imageSmoothingQuality = 'high';
    context.drawImage(screen.latest, 0, 0, screen.width, screen.height);
    const { light, small } = screen;
    screen.before = light;
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.86 });
    return { width: screen.width, height: screen.height, columns: small.width, rows: small.height, light, jpeg: new Uint8Array(await blob.arrayBuffer()) };
  },
  grid(name: string) {
    const screen = live.get(name);
    if (!screen) throw new Error('Screen not captured.');
    screen.before = screen.light;
    return { columns: screen.small.width, rows: screen.small.height, light: screen.light };
  },
  stop() {
    for (const { track, latest } of live.values()) {
      track.stop();
      latest?.close();
    }
    live.clear();
  },
};
export type CaptureApi = typeof api;
Object.assign(globalThis, { capture: api });

declare global {
  /** Chromium API that TypeScript's DOM library does not describe yet. */
  class MediaStreamTrackProcessor {
    constructor(options: { track: MediaStreamTrack });
    readonly readable: ReadableStream<VideoFrame>;
  }
}
