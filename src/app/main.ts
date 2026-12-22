import { app, BrowserWindow, globalShortcut, ipcMain, Menu, nativeImage, powerMonitor, safeStorage, session, shell, Tray } from 'electron';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { loadModel, responsesUrl, type ModelConfig } from '../config.js';
import { hold } from '../control.js';
import { AgentError } from '../contract.js';
import { manageMemory } from '../memory.js';
import { think } from '../model.js';
import { home, loadPreferences, savePreferences, type Preferences } from '../preferences.js';
import { version } from '../version.js';
import { Conductor } from './conductor.js';
import { page } from './eye.js';
import type { FromBar, FromOverlay, Reply, SettingsState, ToMain } from './messages.js';
import { fill, texts } from './text.js';
import { Voice } from './voice.js';
import { Bar, Overlay } from './windows.js';

const asset = (name: string) => fileURLToPath(new URL(`../../app/${name}`, import.meta.url));
const main = fileURLToPath(import.meta.url);

/** Problems are written down without the user's requests or screen content. */
function log(problem: unknown) {
  try {
    mkdirSync(home, { recursive: true });
    appendFileSync(join(home, 'app.log'), `${new Date().toISOString()} ${problem instanceof Error ? problem.stack ?? problem.message : String(problem)}\n`);
  } catch {
    // Nowhere left to report to.
  }
}
process.on('uncaughtException', log);
process.on('unhandledRejection', log);

const fromBar = z.discriminatedUnion('type', [
  z.object({ type: z.enum(['ready', 'stop', 'leave', 'settings', 'clear']) }),
  z.object({ type: z.literal('fold'), compact: z.boolean() }),
  z.object({ type: z.literal('submit'), text: z.string().trim().min(1).max(8000) }),
  z.object({ type: z.literal('review'), go: z.boolean() }),
  z.object({ type: z.literal('mic'), on: z.boolean() }),
  z.object({ type: z.literal('mic-failed'), reason: z.enum(['denied', 'missing']) }),
  z.object({ type: z.literal('standby'), generation: z.int() }),
  z.object({ type: z.literal('mode'), foreground: z.boolean() }),
  z.object({ type: z.literal('pin'), pinned: z.boolean() }),
  z.object({ type: z.literal('through'), through: z.boolean() }),
  z.object({ type: z.literal('drag'), x: z.int(), y: z.int() }),
  z.object({ type: z.literal('dock'), corner: z.enum(['left', 'center', 'right']).optional() }),
]);
const fromOverlay = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }), z.object({ type: z.literal('erase'), id: z.number() }), z.object({ type: z.literal('touch'), on: z.boolean() }),
]);

async function begin(background: boolean) {
  const release = await hold((request, gone) => handle(request, gone));
  await app.whenReady();
  app.setAppUserModelId('cc.mkiout.skypilot');
  Menu.setApplicationMenu(null);
  const locale = process.env.SKYPILOT_LOCALE ?? app.getLocale();
  const text = texts(locale);
  let preferences = loadPreferences();
  let settings: BrowserWindow | undefined;
  let quitting = false;

  const ownPages = (url: string) => url.startsWith(new URL('../../app/', import.meta.url).href);
  session.defaultSession.setPermissionRequestHandler((contents, permission, allow) => allow(ownPages(contents.getURL()) && ['media', 'display-capture'].includes(permission)));
  session.defaultSession.setPermissionCheckHandler((_contents, permission, origin) => origin.startsWith('file:') && permission === 'media');

  const update = (values: Partial<Preferences>) => {
    preferences = { ...preferences, ...values };
    savePreferences(preferences);
  };
  const model = async (): Promise<ModelConfig> => {
    const { name, baseUrl, key } = preferences.model;
    const own = key ? { url: responsesUrl(baseUrl || 'https://api.openai.com/v1'), model: name, apiKey: safeStorage.decryptString(Buffer.from(key, 'base64')) } : await loadModel(name ? { model: name } : {});
    if (!own.model) throw new AgentError(text.noModel);
    return preferences.speed === 'fastest' ? { ...own, priority: true, effort: 'low' } : own;
  };

  const overlay = new Overlay(preferences.note, count => bar.send({ type: 'marks', count }));
  const bar = new Bar(preferences.corner, corner => update({ corner }));
  const conductor = new Conductor({
    bar, overlay, text, model, preferences: () => preferences,
    restyle: look => {
      update({ note: { background: look.background ?? preferences.note.background, text: look.text ?? preferences.note.text } });
      overlay.style(preferences.note);
      bar.send({ type: 'look', look: preferences.note });
    },
  });
  let listening = false;
  const voice = new Voice(/^zh-(tw|hk|mo|hant)/i.test(locale), {
    state: mic => {
      listening = mic.state !== 'off' && mic.state !== 'failed';
      bar.send({ type: 'mic', mic });
    },
    words: (words, final) => conductor.hear(words, final),
  });

  const show = () => {
    conductor.lastUserWindow();
    if (preferences.hidden) update({ hidden: false });
    bar.show(true, false);
  };
  /** Gives the keyboard back to the app the user came from. Work and microphone go on. */
  const fold = () => {
    bar.show(false, true);
    conductor.returnFocus();
  };
  const toggle = () => bar.visible && !bar.compact && bar.window.isFocused() ? fold() : show();
  const remove = () => {
    update({ hidden: true });
    voice.stop();
    conductor.nextForeground = undefined;
    bar.hide();
  };
  const bindShortcut = () => {
    globalShortcut.unregisterAll();
    try {
      return globalShortcut.register(preferences.shortcut, toggle);
    } catch {
      return false;
    }
  };

  async function handle(request: Parameters<Parameters<typeof hold>[0]>[0], gone: AbortSignal): Promise<unknown> {
    switch (request.op) {
      case 'status': return conductor.status();
      case 'stop': conductor.stop(); return { phase: conductor.busy ? 'stopping' : 'idle' };
      case 'steer': conductor.steer(request.text); return { accepted: true };
      case 'show': show(); return { shown: true };
      case 'quit': setTimeout(() => app.quit(), 50); return { closing: true };
      case 'run': return await conductor.delegate(request, gone);
    }
  }

  const openSettings = () => {
    if (settings && !settings.isDestroyed()) return settings.focus();
    settings = new BrowserWindow({
      width: 640, height: 760, minWidth: 460, minHeight: 480, title: `SkyPilot ${text.settings}`, icon: asset('icon.png'), show: false, backgroundColor: '#101114',
      webPreferences: { preload: fileURLToPath(new URL('preload.cjs', import.meta.url)), sandbox: true },
    });
    settings.once('ready-to-show', () => settings?.show());
    void settings.loadFile(page('settings'));
  };

  const state = async (): Promise<SettingsState> => {
    const { model: own, welcomed: _welcomed, hidden: _hidden, ...rest } = preferences;
    const inherited = await loadModel({}).then(m => ({ name: m.model, host: new URL(m.url).host }), () => undefined);
    return { ...rest, locale, version, model: { name: own.name, baseUrl: own.baseUrl, hasKey: Boolean(own.key), inherited } };
  };

  const answer = async (message: ToMain): Promise<Reply> => {
    switch (message.type) {
      case 'memory': {
        const action = z.enum(['list', 'on', 'off', 'forget']).parse(message.action);
        const args = action === 'forget' ? [action, String(z.int().positive().parse(message.id))] : [action];
        return { ok: true, memory: manageMemory(args) };
      }
      case 'load': return { ok: true, state: await state() };
      case 'save': {
        const before = preferences;
        update(message.values);
        if (before.shortcut !== preferences.shortcut && !bindShortcut()) {
          const taken = preferences.shortcut;
          update({ shortcut: before.shortcut });
          bindShortcut();
          return { ok: false, detail: fill(text.shortcutTaken, { shortcut: taken }) };
        }
        if (before.startWithWindows !== preferences.startWithWindows) {
          app.setLoginItemSettings({ openAtLogin: preferences.startWithWindows, path: process.execPath, args: [`"${main}"`, '--background'] });
        }
        overlay.style(preferences.note);
        hello();
        return { ok: true, state: await state() };
      }
      case 'model': {
        const key = message.key === undefined ? preferences.model.key : message.key ? safeStorage.encryptString(message.key).toString('base64') : '';
        if (message.baseUrl) {
          const url = responsesUrl(message.baseUrl);
          // A key from the environment belongs to its own service and is never sent to another address.
          const inherited = key ? undefined : await loadModel({}).catch(() => undefined);
          if (!key && inherited?.url !== url) return { ok: false, detail: text.keyNeeded };
        }
        update({ model: { name: message.name.trim(), baseUrl: message.baseUrl.trim(), key } });
        return { ok: true, state: await state() };
      }
      case 'test': {
        const begin = performance.now();
        const pixel = nativeImage.createFromPath(asset('icon.png')).resize({ width: 64, height: 64 }).toPNG().toString('base64');
        const request = { instructions: 'Reply with exactly {"done":"ok"}', talk: [{ role: 'user' as const, text: 'Test' }], image: { data: pixel, mimeType: 'image/png' } };
        for await (const _step of think(await model(), request, AbortSignal.timeout(40000))) break;
        return { ok: true, detail: `${((performance.now() - begin) / 1000).toFixed(1)} s` };
      }
    }
  };

  const hello = () => bar.send({ type: 'hello', locale, shortcut: preferences.shortcut, look: preferences.note, microphone: preferences.microphone, welcome: !preferences.welcomed, autoHide: preferences.autoHide, background: preferences.background });

  ipcMain.on('sky', (event, raw: unknown) => {
    if (event.sender === bar.window.webContents) {
      const message = fromBar.safeParse(raw).data as FromBar | undefined;
      switch (message?.type) {
        case 'ready': bar.loaded(); break;
        case 'submit':
          if (!preferences.welcomed) update({ welcomed: true });
          void conductor.request(message.text).catch(log);
          break;
        case 'stop': conductor.stop(); break;
        case 'fold': if (message.compact) fold(); else show(); break;
        case 'leave': conductor.returnFocus(); break;
        case 'settings': openSettings(); break;
        case 'clear': overlay.erase(); break;
        case 'review': conductor.answerReview(message.go); break;
        case 'mic': if (message.on) void voice.start().catch(log); else voice.stop(); break;
        case 'mic-failed': voice.fail(message.reason); break;
        case 'standby':
          if (bar.generation === message.generation && !conductor.busy && !listening && preferences.autoHide) {
            conductor.nextForeground = undefined;
            bar.hide();
            overlay.erase();
          }
          break;
        case 'pin':
          update({ autoHide: !message.pinned, hidden: false });
          hello();
          break;
        case 'mode': if (!conductor.busy) conductor.nextForeground = message.foreground; break;
        case 'through': bar.letThrough(message.through); break;
        case 'drag': bar.drag(message.x, message.y); break;
        case 'dock': bar.dock(message.corner); break;
      }
      return;
    }
    const message: FromOverlay | undefined = fromOverlay.safeParse(raw).data;
    if (message?.type === 'erase') overlay.erase(message.id);
    else if (message?.type === 'touch') overlay.touch(event.sender.id, message.on);
  });
  ipcMain.on('audio', (event, samples: unknown) => {
    if (event.sender === bar.window.webContents && samples instanceof Float32Array) voice.hear(samples);
  });
  ipcMain.handle('ask', async (event, message: ToMain): Promise<Reply> => {
    if (event.sender !== settings?.webContents) return { ok: false, detail: 'Not allowed.' };
    try {
      return await answer(message);
    } catch (error) {
      if (!(error instanceof AgentError)) log(error);
      return { ok: false, detail: error instanceof AgentError ? error.message : 'Unexpected problem.' };
    }
  });

  bar.window.on('close', event => {
    if (quitting) return;
    event.preventDefault();
    remove();
  });
  const tray = new Tray(nativeImage.createFromPath(asset('tray.png')));
  tray.setToolTip('SkyPilot');
  tray.on('click', show);
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: text.open, click: show }, { label: text.settings, click: openSettings }, { type: 'separator' },
    { label: text.stop, click: () => conductor.stop() }, { label: text.clear, click: () => overlay.erase() }, { label: text.remove, click: remove }, { type: 'separator' },
    { label: text.quit, click: () => app.quit() },
  ]));
  powerMonitor.on('suspend', () => conductor.stop());
  powerMonitor.on('lock-screen', () => { conductor.stop(); voice.stop(); });

  app.on('before-quit', event => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    // Pointer and microphone events can still be queued when Electron destroys the bar.
    ipcMain.removeAllListeners('sky');
    ipcMain.removeAllListeners('audio');
    globalShortcut.unregisterAll();
    voice.close();
    release();
    void conductor.close().finally(() => {
      tray.destroy();
      app.exit();
    });
  });
  app.on('window-all-closed', () => {});

  hello();
  if (!bindShortcut()) bar.send({ type: 'say', kind: 'problem', text: fill(text.shortcutTaken, { shortcut: preferences.shortcut }) });
  // Lets people start the app like any other, without a terminal.
  const link = join(app.getPath('appData'), 'Microsoft/Windows/Start Menu/Programs/SkyPilot.lnk');
  if (!process.env.SKYPILOT_HOME) shell.writeShortcutLink(link, 'create', { target: process.execPath, args: `"${main}"`, icon: asset('icon.ico'), iconIndex: 0, appUserModelId: 'cc.mkiout.skypilot', description: 'SkyPilot' });
  if (!background) show();
  else if (!preferences.hidden && !preferences.autoHide) bar.show(false, true);
}

const background = process.argv.includes('--background');
begin(background).catch(async error => {
  // A second startup at sign-in must not bring the running copy to the front.
  const { ask } = await import('../control.js');
  const running = await ask(background ? { op: 'status' } : { op: 'show' }).catch(() => undefined);
  if (!running) log(error);
  app.exit();
});
