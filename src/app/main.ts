import { app, BrowserWindow, clipboard, globalShortcut, ipcMain, Menu, nativeImage, powerMonitor, safeStorage, screen, session, shell, Tray } from 'electron';
import { appendFileSync, mkdirSync } from 'node:fs';
import { totalmem } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { chatEndpoint, loadProvider } from '../config.js';
import { connection, desktopModel, desktopSpeechProvider, listModels, speechConnection } from './provider.js';
import { cloudApiRoot, testCloudSpeech } from './cloud-speech.js';
import { hold } from '../control.js';
import { AgentError } from '../contract.js';
import { manageMemory } from '../memory.js';
import { think } from '../model.js';
import { home, loadPreferences, savePreferences, type Preferences } from '../preferences.js';
import { version } from '../version.js';
import { keysDown, setIgnoredKeys } from '../win32.js';
import { Conductor } from './conductor.js';
import { page } from './eye.js';
import type { FromBar, FromOverlay, Reply, ReplyTone, SettingsState, ToMain } from './messages.js';
import { parseAccelerator, type KeySpec } from './shortcut.js';
import { speechReady } from './speech-model.js';
import { fill, texts } from './text.js';
import { Voice, type SpeechConfig } from './voice.js';
import { Bar, Overlay } from './windows.js';

const asset = (name: string) => fileURLToPath(new URL(`../../app/${name}`, import.meta.url));
const main = fileURLToPath(import.meta.url);
const appId = 'cc.mkiout.skypilot';

function setStartWithWindows(openAtLogin: boolean) {
  // Electron quotes each login argument itself, unlike the shortcut's raw command line.
  app.setLoginItemSettings({ openAtLogin, path: process.execPath, args: [main, '--background'] });
}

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
  z.object({ type: z.enum(['ready', 'stop', 'leave', 'settings', 'clear', 'proceed', 'new-chat']) }),
  z.object({ type: z.literal('ptt-flushed'), id: z.int().positive() }),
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
const speechDraft = z.object({
  cloudModel: z.string().trim().max(180), cloudBaseUrl: z.string().trim().max(500), cloudKey: z.string().trim().max(8000).optional(),
});
const speechSettings = speechDraft.extend({ engine: z.enum(['light', 'accurate', 'cloud']) });
const fromOverlay = z.discriminatedUnion('type', [
  z.object({ type: z.literal('ready') }), z.object({ type: z.literal('erase'), id: z.number().optional() }), z.object({ type: z.literal('touch'), on: z.boolean() }),
  z.object({ type: z.literal('copy'), text: z.string().max(32000) }),
]);

async function begin(background: boolean) {
  const release = await hold((request, gone) => handle(request, gone));
  await app.whenReady();
  app.setAppUserModelId(appId);
  Menu.setApplicationMenu(null);
  const locale = process.env.SKYPILOT_LOCALE ?? app.getLocale();
  const text = texts(locale);
  let preferences = loadPreferences();
  if (process.platform === 'win32' && preferences.startWithWindows && !process.env.SKYPILOT_HOME) {
    // Match only this installation's old double-quoted command, respecting Windows startup settings.
    const legacy = app.getLoginItemSettings({ path: process.execPath, args: [`"${main}"`, '--background'] });
    if (legacy.openAtLogin && legacy.launchItems.some(item => item.name === appId && item.scope === 'user' && item.enabled)) {
      setStartWithWindows(true);
    }
  }
  let settings: BrowserWindow | undefined;
  let quitting = false;

  const ownPages = (url: string) => url.startsWith(new URL('../../app/', import.meta.url).href);
  session.defaultSession.setPermissionRequestHandler((contents, permission, allow) => allow(ownPages(contents.getURL()) && ['media', 'display-capture'].includes(permission)));
  session.defaultSession.setPermissionCheckHandler((_contents, permission, origin) => origin.startsWith('file:') && permission === 'media');

  const update = (values: Partial<Preferences>) => {
    if (values.model || values.transport || values.cacheRetention) conductor.connection.clear();
    preferences = { ...preferences, ...values };
    if (values.contextBudget) conductor.syncContext(preferences.contextBudget);
    savePreferences(preferences);
  };
  const model = () => desktopModel(preferences, text.noModel);

  const bar = new Bar(preferences.corner, corner => update({ corner }));
  const overlay = new Overlay(
    preferences.note, locale,
    () => {
      const display = bar.display ?? screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      return { display, avoid: target => target.id === display.id ? bar.avoidArea(target) : undefined };
    },
    count => bar.send({ type: 'marks', count }), () => bar.raiseAboveReplies(),
  );
  const conductor = new Conductor({
    bar, overlay, text, model, preferences: () => preferences,
    cancelPtt: () => voice.cancelPtt(),
    restyle: look => {
      update({ note: { background: look.background ?? preferences.note.background, text: look.text ?? preferences.note.text } });
      overlay.style(preferences.note);
    },
  });
  const speechConfig = (): SpeechConfig => {
    const { engine } = preferences.speech;
    return engine === 'cloud' ? { engine, connect: () => desktopSpeechProvider(preferences, text.noSpeechModel, text.keyNeeded) } : { engine };
  };
  const voice: Voice = new Voice(/^zh-(tw|hk|mo|hant)/i.test(locale), {
    state: mic => {
      bar.send({ type: 'mic', mic, open: voice.open });
      if (mic.state === 'failed') overlay.reply(text[mic.reason], 'problem');
    },
    words: (words, final, mode) => conductor.hear(words, final, mode),
  }, speechConfig(), () => conductor.recentApps());

  const pendingOnFirstShow: [string, ReplyTone][] = [];
  const show = (force = false) => {
    conductor.captureOrigin();
    if (preferences.hidden) update({ hidden: false });
    bar.show(true, force);
    if (bar.visible) for (const [words, tone] of pendingOnFirstShow.splice(0)) overlay.reply(words, tone);
  };
  /** Gives the keyboard back to the app the user came from. Work and microphone go on. */
  const leave = () => conductor.leave();
  const toggle = () => bar.visible && bar.window.isFocused() ? leave() : show(true);
  const remove = () => {
    update({ hidden: true });
    silence();
    conductor.nextForeground = undefined;
    bar.hide();
  };
  let pttTimer: NodeJS.Timeout | undefined;
  const endPtt = () => {
    clearInterval(pttTimer);
    pttTimer = undefined;
    voice.endPtt();
  };
  const silence = () => {
    clearInterval(pttTimer);
    pttTimer = undefined;
    voice.close();
    bar.send({ type: 'mic', mic: { state: 'off' }, open: false });
  };
  const onPttDown = (vks: readonly KeySpec[]) => {
    if (pttTimer) return;
    conductor.captureOrigin();
    if (!bar.isSuspended && !bar.visible) bar.show(false);
    voice.startPtt();
    pttTimer = setInterval(() => { if (!keysDown(vks)) endPtt(); }, 25);
  };
  const register = (key: string, action: () => void) => {
    try {
      return globalShortcut.register(key, action);
    } catch {
      return false;
    }
  };
  const bindShortcuts = ({ shortcut, pushToTalk }: Preferences) => {
    endPtt();
    globalShortcut.unregisterAll();
    setIgnoredKeys([]);
    const failed: string[] = [];
    if (!register(shortcut, toggle)) failed.push(shortcut);
    if (pushToTalk) {
      const parsed = parseAccelerator(pushToTalk);
      if (!parsed || pushToTalk === shortcut || !register(pushToTalk, () => onPttDown(parsed.vks))) failed.push(pushToTalk);
      else if (parsed.nonModifierVk) setIgnoredKeys([parsed.nonModifierVk]);
    }
    return failed;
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
    bar.suspendForSettings(true);
    if (settings && !settings.isDestroyed()) return settings.focus();
    settings = new BrowserWindow({
      width: 800, height: 704, minWidth: 460, minHeight: 480, title: `SkyPilot ${text.settings}`, icon: asset('icon.png'), show: false, backgroundColor: '#101722',
      webPreferences: { preload: fileURLToPath(new URL('preload.cjs', import.meta.url)), sandbox: true },
    });
    settings.once('closed', () => {
      settings = undefined;
      if (!quitting) bar.suspendForSettings(false);
    });
    settings.once('ready-to-show', () => settings?.show());
    void settings.loadFile(page('settings'));
  };

  const state = async (): Promise<SettingsState> => {
    const { model: own, speech: { cloudKey, ...speech }, welcomed: _welcomed, hidden: _hidden, ...rest } = preferences;
    const inherited = await loadProvider({}).then(m => ({ name: m.model ?? '', host: new URL(m.url).host,
      effort: m.effort, chat:chatEndpoint(m.url) }), () => undefined);
    const [light, accurate] = await Promise.all([speechReady('light'), speechReady('accurate')]);
    return { ...rest, locale, version, totalMemoryGb: Math.round(totalmem() / 1073741824),
      speech: { ...speech, hasCloudKey: Boolean(cloudKey), downloaded: { light, accurate } },
      model: { name: own.name, baseUrl: own.baseUrl, hasKey: Boolean(own.key), inherited } };
  };

  const answer = async (message: ToMain): Promise<Reply> => {
    switch (message.type) {
      case 'memory': {
        const action = z.enum(['list', 'on', 'off', 'forget', 'forget-method']).parse(message.action);
        const args = action.startsWith('forget') ? [action, String(z.int().positive().parse(message.id))] : [action];
        return { ok: true, memory: manageMemory(args) };
      }
      case 'load': return { ok: true, state: await state() };
      case 'save': {
        if ('model' in message.values || 'speech' in message.values || 'hidden' in message.values || 'welcomed' in message.values) {
          return { ok: false, detail: 'Not allowed.' };
        }
        const before = preferences;
        const next = { ...before, ...message.values };
        if (next.shortcut !== before.shortcut || next.pushToTalk !== before.pushToTalk) {
          const [taken] = bindShortcuts(next);
          if (taken !== undefined) {
            bindShortcuts(before);
            return { ok: false, detail: fill(text.shortcutTaken, { shortcut: taken }) };
          }
        }
        update(message.values);
        if (before.startWithWindows !== preferences.startWithWindows) setStartWithWindows(preferences.startWithWindows);
        overlay.style(preferences.note);
        hello();
        return { ok: true, state: await state() };
      }
      case 'speech': {
        const draft = speechSettings.parse(message);
        const saved = preferences.speech;
        const { engine, cloudModel } = draft;
        let cloudBaseUrl = draft.cloudBaseUrl;
        let cloudKey = saved.cloudKey;
        if (cloudBaseUrl) cloudApiRoot(cloudBaseUrl);
        if (draft.cloudKey === '') {
          cloudKey = cloudBaseUrl = '';
        } else {
          if (engine === 'cloud' && !cloudModel) throw new AgentError(text.noSpeechModel);
          if (engine === 'cloud' || draft.cloudKey || cloudBaseUrl !== saved.cloudBaseUrl) {
            const provider = await speechConnection(preferences.model, saved, draft, text.keyNeeded);
            if (draft.cloudKey) {
              cloudBaseUrl ||= provider.baseUrl;
              cloudKey = safeStorage.encryptString(draft.cloudKey).toString('base64');
              if (cloudKey.length > 8000 || cloudBaseUrl.length > 500) throw new AgentError(text.keyNeeded);
            }
          }
        }
        update({ speech: { engine, cloudModel, cloudBaseUrl, cloudKey } });
        voice.configure(speechConfig());
        return { ok: true, state: await state() };
      }
      case 'test-speech': {
        const draft = speechDraft.parse(message);
        if (!draft.cloudModel) throw new AgentError(text.noSpeechModel);
        const provider = await speechConnection(preferences.model, preferences.speech, draft, text.keyNeeded);
        const ms = await testCloudSpeech({ ...provider, model: draft.cloudModel });
        return { ok: true, detail: `${(ms / 1000).toFixed(1)} s` };
      }
      case 'models': {
        const provider = await connection(preferences.model, message, text.keyNeeded);
        return { ok: true, models: await listModels(provider) };
      }
      case 'model': {
        if (message.key !== '') await connection(preferences.model, message, text.keyNeeded);
        const key = message.key === undefined ? preferences.model.key : message.key ? safeStorage.encryptString(message.key).toString('base64') : '';
        update({ model: { name: message.name.trim(), baseUrl: message.baseUrl.trim(), key } });
        if (preferences.speech.engine === 'cloud' && !preferences.speech.cloudKey) voice.configure(speechConfig());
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

  const hello = () => bar.send({ type: 'hello', locale, pushToTalk: preferences.pushToTalk, microphone: preferences.microphone, autoHide: preferences.autoHide, background: preferences.background });

  ipcMain.on('sky', (event, raw: unknown) => {
    if (event.sender === bar.window.webContents) {
      const message = fromBar.safeParse(raw).data as FromBar | undefined;
      switch (message?.type) {
        case 'ready': bar.loaded(); break;
        case 'submit':
          if (!preferences.welcomed) update({ welcomed: true });
          bar.show(false);
          conductor.submitted();
          void conductor.request(message.text).catch(log);
          break;
        case 'stop': conductor.stop('bar'); break;
        case 'leave': leave(); break;
        case 'new-chat': conductor.reset(); break;
        case 'settings': openSettings(); break;
        case 'clear': conductor.acknowledgeBarClick(); overlay.erase(); break;
        case 'proceed': conductor.proceed(); break;
        case 'review': conductor.answerReview(message.go); break;
        case 'mic': if (message.on) voice.start(); else voice.stop(); break;
        case 'ptt-flushed': voice.flushedAudio(message.id); break;
        case 'mic-failed': voice.fail(message.reason); break;
        case 'standby':
          if (bar.generation === message.generation && !conductor.busy && !voice.listening && preferences.autoHide) {
            conductor.nextForeground = undefined;
            leave();
            bar.hide();
          }
          break;
        case 'pin':
          conductor.acknowledgeBarClick();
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
    else if (message?.type === 'copy') clipboard.writeText(message.text);
  });
  ipcMain.on('audio', (event, samples: unknown, id: unknown) => {
    if (event.sender === bar.window.webContents && samples instanceof Float32Array && typeof id === 'number') voice.hear(samples, id);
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
  tray.on('click', () => show());
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: text.open, click: () => show() }, { label: text.settings, click: openSettings }, { type: 'separator' },
    { label: text.stop, click: () => conductor.stop('tray') }, { label: text.clear, click: () => overlay.erase() }, { label: text.remove, click: remove }, { type: 'separator' },
    { label: text.quit, click: () => app.quit() },
  ]));
  const pause = (source: 'suspend' | 'lock') => { conductor.stop(source); conductor.clearFocusHistory(); silence(); };
  powerMonitor.on('suspend', () => pause('suspend'));
  powerMonitor.on('lock-screen', () => pause('lock'));

  app.on('before-quit', event => {
    if (quitting) return;
    event.preventDefault();
    quitting = true;
    // Pointer and microphone events can still be queued when Electron destroys the bar.
    ipcMain.removeAllListeners('sky');
    ipcMain.removeAllListeners('audio');
    globalShortcut.unregisterAll();
    setIgnoredKeys([]);
    clearInterval(pttTimer);
    voice.close();
    release();
    void conductor.close().finally(() => {
      tray.destroy();
      app.exit();
    });
  });
  app.on('window-all-closed', () => {});

  hello();
  if (!preferences.welcomed) pendingOnFirstShow.push([fill(text.welcome, { shortcut: preferences.shortcut }), 'reply']);
  for (const shortcut of bindShortcuts(preferences)) pendingOnFirstShow.push([fill(text.shortcutTaken, { shortcut }), 'problem']);
  // Lets people start the app like any other, without a terminal.
  const link = join(app.getPath('appData'), 'Microsoft/Windows/Start Menu/Programs/SkyPilot.lnk');
  if (!process.env.SKYPILOT_HOME) shell.writeShortcutLink(link, 'create', { target: process.execPath, args: `"${main}"`, icon: asset('icon.ico'), iconIndex: 0, appUserModelId: appId, description: 'SkyPilot' });
  if (!background) show();
  else if (!preferences.hidden && !preferences.autoHide) bar.show(false);
}

const background = process.argv.includes('--background');
begin(background).catch(async error => {
  // A second startup at sign-in must not bring the running copy to the front.
  const { ask } = await import('../control.js');
  const running = await ask(background ? { op: 'status' } : { op: 'show' }).catch(() => undefined);
  if (!running) log(error);
  app.exit();
});
