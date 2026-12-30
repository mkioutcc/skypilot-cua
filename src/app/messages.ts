import type { Point } from '../contract.js';
import type { Hold } from '../lease.js';
import type { Preferences } from '../preferences.js';
import type { Phase } from '../world.js';

export type Look = { background: string; text: string };
export type BarMode = 'visible' | 'hidden';
export type Mood = Exclude<Phase, 'starting' | 'closing'> | 'idle' | 'preparing' | 'typing' | 'pointing' | 'waiting' | 'taken';
export type VoiceMode = 'open' | 'ptt';
export type Microphone =
  | { state: 'off' }
  | { state: 'starting'; mode: VoiceMode }
  | { state: 'on'; mode: VoiceMode; id: number }
  | { state: 'flushing'; id: number }
  | { state: 'downloading'; share: number; mode: VoiceMode }
  | { state: 'failed'; reason: 'denied' | 'missing' | 'download' | 'engine' };

export type ToBar =
  | { type: 'activity'; name: string; returned?: boolean; ms?: number }
  | { type: 'hello'; locale: string; shortcut: string; pushToTalk: string; look: Look; microphone: string; autoHide: boolean; background: boolean }
  | { type: 'mood'; mood: Mood; busy: boolean; task?: string; from?: string; foreground?: boolean; location?: { screen: string; app?: string } }
  /** Who has the mouse and keyboard, while a task needs the real ones. */
  | { type: 'hold'; hold?: Hold }
  | { type: 'review'; text: string; ms: number }
  | { type: 'reviewed' }
  | { type: 'words'; text: string; final: boolean }
  | { type: 'mic'; mic: Microphone; open: boolean }
  | { type: 'marks'; count: number }
  | { type: 'look'; look: Look }
  | { type: 'shown'; focus: boolean; corner: Preferences['corner']; generation: number }
  | { type: 'hidden'; suspended: boolean }
  | { type: 'reset' }
  | { type: 'toggle-mic' };

export type FromBar =
  | { type: 'ready' }
  | { type: 'submit'; text: string }
  | { type: 'stop' } | { type: 'new-chat' } | { type: 'leave' } | { type: 'settings' } | { type: 'clear' }
  | { type: 'proceed' }
  | { type: 'review'; go: boolean }
  | { type: 'mic'; on: boolean }
  | { type: 'ptt-flushed'; id: number }
  | { type: 'mic-failed'; reason: 'denied' | 'missing' }
  | { type: 'standby'; generation: number }
  | { type: 'pin'; pinned: boolean }
  | { type: 'mode'; foreground: boolean }
  | { type: 'through'; through: boolean }
  | { type: 'drag'; x: number; y: number }
  | { type: 'dock'; corner?: Preferences['corner'] };

export type ReplyTone = 'note' | 'reply' | 'answer' | 'question' | 'problem' | 'notice';
/** Overlay geometry is in CSS pixels of the window that shows it. */
export type Drawn =
  | { kind: 'point'; at: Point; label: string }
  | { kind: 'circle' | 'box' | 'arrow'; from: Point; to: Point; label: string }
  | { kind: 'sketch'; path: Point[]; label: string }
  | { kind: 'note'; at?: Point; label: string; tone?: ReplyTone };
export type ToOverlay =
  /** A note without a place goes below the bar, on the side the bar is docked to. */
  | { type: 'draw'; id: number; mark: Drawn; anchor?: { corner: Preferences['corner']; top: number } }
  | { type: 'erase'; id?: number }
  | { type: 'look'; look: Look; locale: string }
  | { type: 'agent'; at?: Point };
export type FromOverlay = { type: 'ready' } | { type: 'erase'; id: number } | { type: 'touch'; on: boolean } | { type: 'copy'; text: string };

export type SettingsState = Omit<Preferences, 'model' | 'welcomed' | 'hidden'> & {
  locale: string; version: string;
  model: { name: string; baseUrl: string; hasKey: boolean; inherited?: { name: string; host: string; effort?: string; chat: boolean } };
};
export type ToMain =
  | { type: 'memory'; action: 'list' | 'on' | 'off' | 'forget' | 'forget-method'; id?: number }
  | { type: 'load' }
  | { type: 'save'; values: Partial<Omit<Preferences, 'model' | 'welcomed' | 'hidden'>> }
  | { type: 'models'; baseUrl: string; key?: string }
  | { type: 'model'; name: string; baseUrl: string; key?: string }
  | { type: 'test' };
export type Reply = { ok: true; state?: SettingsState; models?: string[]; memory?: ReturnType<typeof import('../memory.js').manageMemory>; detail?: string } | { ok: false; detail: string };
