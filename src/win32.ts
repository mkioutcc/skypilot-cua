import koffi from 'koffi';
import type { Point, Rect } from './contract.js';
import type { Device } from './hand.js';
import type { Keyboard } from './language.js';
import { NeedsDesktop } from './world.js';

const user32 = koffi.load('user32.dll');
const imm32 = koffi.load('imm32.dll');
const kernel32 = koffi.load('kernel32.dll');
const advapi32 = koffi.load('advapi32.dll');
koffi.struct('SkyPoint', { x: 'long', y: 'long' });
koffi.struct('SkyRect', { left: 'long', top: 'long', right: 'long', bottom: 'long' });
koffi.struct('SkyLastInput', { cbSize: 'uint32', dwTime: 'uint32' });
const guiThread = koffi.struct('SkyGuiThread', {
  cbSize: 'uint32', flags: 'uint32', active: 'intptr_t', focus: 'intptr_t', capture: 'intptr_t',
  menu: 'intptr_t', move: 'intptr_t', caret: 'intptr_t', caretRect: 'SkyRect',
});

const SendInput = user32.func('uint32 __stdcall SendInput(uint32 count, void *inputs, int size)');
const GetCursorPos = user32.func('bool __stdcall GetCursorPos(_Out_ SkyPoint *point)');
const GetSystemMetrics = user32.func('int __stdcall GetSystemMetrics(int index)');
const GetLastInputInfo = user32.func('bool __stdcall GetLastInputInfo(_Inout_ SkyLastInput *info)');
const GetTickCount = kernel32.func('uint32 __stdcall GetTickCount()');
const Sleep = kernel32.func('void __stdcall Sleep(uint32 ms)');
const GetAsyncKeyState = user32.func('int16 __stdcall GetAsyncKeyState(int key)');
const GetKeyState = user32.func('int16 __stdcall GetKeyState(int key)');
const VkKeyScanW = user32.func('int16 __stdcall VkKeyScanW(uint16 character)');
const VkKeyScanExW = user32.func('int16 __stdcall VkKeyScanExW(uint16 character, intptr_t layout)');
const MapVirtualKeyExW = user32.func('uint32 __stdcall MapVirtualKeyExW(uint32 code, uint32 type, intptr_t layout)');
const GetGUIThreadInfo = user32.func('bool __stdcall GetGUIThreadInfo(uint32 thread, _Inout_ SkyGuiThread *info)');
const GetKeyboardLayout = user32.func('intptr_t __stdcall GetKeyboardLayout(uint32 thread)');
const GetKeyboardLayoutList = user32.func('int __stdcall GetKeyboardLayoutList(int count, _Out_ intptr_t *layouts)');
const ImmIsIME = imm32.func('bool __stdcall ImmIsIME(intptr_t layout)');
const ImmGetDefaultIMEWnd = imm32.func('intptr_t __stdcall ImmGetDefaultIMEWnd(intptr_t window)');
const SendMessageTimeoutW = user32.func('intptr_t __stdcall SendMessageTimeoutW(intptr_t window, uint32 message, uintptr_t wParam, intptr_t lParam, uint32 flags, uint32 timeout, _Out_ uintptr_t *result)');
const MapVirtualKeyW = user32.func('uint32 __stdcall MapVirtualKeyW(uint32 code, uint32 type)');
const WindowFromPoint = user32.func('intptr_t __stdcall WindowFromPoint(SkyPoint point)');
const GetAncestor = user32.func('intptr_t __stdcall GetAncestor(intptr_t window, uint32 flags)');
const GetWindow = user32.func('intptr_t __stdcall GetWindow(intptr_t window, uint32 command)');
const GetWindowLongW = user32.func('uint32 __stdcall GetWindowLongW(intptr_t window, int index)');
const GetForegroundWindow = user32.func('intptr_t __stdcall GetForegroundWindow()');
const winEvent = koffi.proto('void __stdcall SkyWinEvent(intptr_t, uint32, intptr_t, int32, int32, uint32, uint32)');
const SetWinEventHook = user32.func('intptr_t __stdcall SetWinEventHook(uint32, uint32, intptr_t, SkyWinEvent *, uint32, uint32, uint32)');
const UnhookWinEvent = user32.func('bool __stdcall UnhookWinEvent(intptr_t)');
const SetForegroundWindow = user32.func('bool __stdcall SetForegroundWindow(intptr_t window)');
const ShowWindow = user32.func('bool __stdcall ShowWindow(intptr_t window, int command)');
const IsIconic = user32.func('bool __stdcall IsIconic(intptr_t window)');
const IsWindow = user32.func('bool __stdcall IsWindow(intptr_t window)');
const IsWindowEnabled = user32.func('bool __stdcall IsWindowEnabled(intptr_t window)');
const IsWindowVisible = user32.func('bool __stdcall IsWindowVisible(intptr_t window)');
const GetLastActivePopup = user32.func('intptr_t __stdcall GetLastActivePopup(intptr_t window)');
const GetWindowRect = user32.func('bool __stdcall GetWindowRect(intptr_t window, _Out_ SkyRect *rect)');
const GetWindowThreadProcessId = user32.func('uint32 __stdcall GetWindowThreadProcessId(intptr_t window, _Out_ uint32 *pid)');
const SetThreadDpiAwarenessContext = user32.func('intptr_t __stdcall SetThreadDpiAwarenessContext(intptr_t context)');
const OpenInputDesktop = user32.func('intptr_t __stdcall OpenInputDesktop(uint32 flags, bool inherit, uint32 access)');
const CloseDesktop = user32.func('bool __stdcall CloseDesktop(intptr_t desktop)');
const OpenProcess = kernel32.func('intptr_t __stdcall OpenProcess(uint32 access, bool inherit, uint32 pid)');
const QueryFullProcessImageNameW = kernel32.func('bool __stdcall QueryFullProcessImageNameW(intptr_t process, uint32 flags, void* path, _Inout_ uint32* size)');
const GetDriveTypeW = kernel32.func('uint32 __stdcall GetDriveTypeW(str16 root)');
const version = koffi.load('version.dll');
const versionSize = version.func('uint32 __stdcall GetFileVersionInfoSizeW(str16 path, void* ignored)');
const versionRead = version.func('int __stdcall GetFileVersionInfoW(str16 path, uint32 ignored, uint32 size, void* buffer)');
const versionValue = version.func('int __stdcall VerQueryValueW(void* buffer, str16 key, _Out_ void** value, _Out_ uint32* count)');
const CloseHandle = kernel32.func('bool __stdcall CloseHandle(intptr_t handle)');
const OpenProcessToken = advapi32.func('bool __stdcall OpenProcessToken(intptr_t process, uint32 access, _Out_ intptr_t *token)');
const GetTokenInformation = advapi32.func('bool __stdcall GetTokenInformation(intptr_t token, int kind, _Out_ uint32 *value, uint32 size, _Out_ uint32 *used)');

// Physical pixels everywhere, also when the host process is not DPI aware.
const physical = <T>(work: () => T): T => {
  const before: number | bigint = SetThreadDpiAwarenessContext(-4);
  try {
    return work();
  } finally {
    if (before) SetThreadDpiAwarenessContext(before);
  }
};

const size = 40;
const mouse = (flags: number, x = 0, y = 0, data = 0) => {
  const input = Buffer.alloc(size);
  input.writeInt32LE(x, 8);
  input.writeInt32LE(y, 12);
  input.writeInt32LE(data, 16);
  input.writeUInt32LE(flags, 20);
  return input;
};
const keyboard = (code: number, scan: number, flags: number) => {
  const input = Buffer.alloc(size);
  input.writeUInt32LE(1, 0);
  input.writeUInt16LE(code, 8);
  input.writeUInt16LE(scan, 10);
  input.writeUInt32LE(flags, 12);
  return input;
};
const send = (...inputs: Buffer[]) => {
  if (inputs.length && SendInput(inputs.length, Buffer.concat(inputs), size) !== inputs.length) {
    throw new NeedsDesktop('Windows did not accept all input. Inspect the window for any partial result.');
  }
};

const codes: Record<string, number> = {
  backspace: 0x08, tab: 0x09, enter: 0x0d, shift: 0x10, ctrl: 0x11, alt: 0x12, capslock: 0x14, escape: 0x1b, space: 0x20,
  pageup: 0x21, pagedown: 0x22, end: 0x23, home: 0x24, left: 0x25, up: 0x26, right: 0x27, down: 0x28, printscreen: 0x2c,
  insert: 0x2d, delete: 0x2e, meta: 0x5b, menu: 0x5d,
};
const extended = new Set([0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2c, 0x2d, 0x2e, 0x5b, 0x5d]);

function scan(char: string, layout?: number): number {
  return layout ? VkKeyScanExW(char.charCodeAt(0), layout) : VkKeyScanW(char.charCodeAt(0));
}

function virtualKey(name: string, layout?: number) {
  const code = codes[name];
  if (code) return code;
  const f = /^f(\d+)$/.exec(name);
  if (f) return 0x6f + Number(f[1]);
  if (/^[a-z0-9]$/.test(name)) return name.toUpperCase().charCodeAt(0);
  const found = scan(name, layout);
  return found === -1 ? 0 : found & 0xff;
}

// TSF-based CJK keyboards need not report themselves to the legacy IMM API.
const usesIme = (layout: number) => [0x04, 0x11, 0x12].includes(layout & 0x3ff) || !!ImmIsIME(layout);
function english() {
  const count = GetKeyboardLayoutList(0, null);
  const result: number[] = Array(count).fill(0);
  const installed = result.slice(0, GetKeyboardLayoutList(count, result)).map(Number);
  return installed.find(id => id === 0x04090409) ?? installed.find(id => (id & 0x3ff) === 9 && !usesIme(id));
}

function focusedControl() {
  const info = { cbSize: koffi.sizeof(guiThread), focus: 0 };
  return GetGUIThreadInfo(0, info) ? Number(info.focus) : 0;
}

function keyboardFor(window: number): Keyboard | undefined {
  const focus = focusedControl();
  if (!focus || Number(GetAncestor(focus, 2)) !== window) return;
  const owner = [0];
  const thread = Number(GetWindowThreadProcessId(focus, owner));
  if (!thread) return;
  const control = () => {
    const pid = [0];
    const same = (hwnd: number) => GetWindowThreadProcessId(hwnd, pid) === thread && pid[0] === owner[0];
    // The original edit control may have been destroyed after submission.
    if (same(focus) && Number(GetAncestor(focus, 2)) === window) return focus;
    return same(window) ? window : 0;
  };
  const ime = (command: number, value = 0) => {
    const hwnd = control();
    const target = hwnd && ImmGetDefaultIMEWnd(hwnd);
    const result = [0];
    if (target && SendMessageTimeoutW(target, 0x0283, command, value, 0x22, 300, result)) return result[0];
  };
  return {
    window, thread, english, usesIme,
    focused: () => focusedControl() === focus,
    current: () => control() && Number(GetKeyboardLayout(thread)),
    // WM_IME_CONTROL on the target's IME window, not this process's context.
    open() {
      const value = ime(0x05);
      return value === undefined ? undefined : !!value;
    },
    setOpen: open => ime(0x06, Number(open)) !== undefined,
    conversion: () => ime(0x01),
    setConversion: mode => ime(0x02, mode) !== undefined,
    // WM_INPUTLANGCHANGEREQUEST may be refused. Bound the wait and check the
    // thread's layout afterward; the message result is not an acknowledgement.
    select(layout) {
      const hwnd = control();
      return !!hwnd && !!SendMessageTimeoutW(hwnd, 0x0050, 0, layout, 0x22, 300, [0]);
    },
  };
}

const ignoredKeys = new Set<number>();
export function setIgnoredKeys(vks: Iterable<number>) {
  ignoredKeys.clear();
  for (const vk of vks) ignoredKeys.add(vk);
}

const down = (vk: number) => (Number(GetAsyncKeyState(vk)) & 0x8000) !== 0;
export function keysDown(vks: readonly (number | readonly [number, number])[]): boolean {
  return vks.length > 0 && vks.every(key => typeof key === 'number' ? down(key) : key.some(down));
}

export const device: Device = {
  keyboard: keyboardFor,
  cursor() {
    return physical(() => {
      const point = { x: 0, y: 0 };
      GetCursorPos(point);
      return [point.x, point.y];
    });
  },
  move([x, y], preserveMove) {
    physical(() => {
      const [left, top, width, height] = [76, 77, 78, 79].map(i => Number(GetSystemMetrics(i)));
      if (!width || !height) return;
      // Windows floors when it maps back, so round up to land on the exact pixel.
      // MOUSEEVENTF_MOVE_NOCOALESCE keeps the corners of a fast ink path.
      const flags = 0xc001 | (preserveMove ? 0x2000 : 0);
      send(mouse(flags, Math.ceil((x - (left ?? 0)) * 65536 / width), Math.ceil((y - (top ?? 0)) * 65536 / height)));
    });
  },
  button(button, down) {
    send(mouse(button === 'left' ? (down ? 0x2 : 0x4) : (down ? 0x8 : 0x10)));
  },
  wheel(amount, horizontal) {
    send(mouse(horizontal ? 0x1000 : 0x800, 0, 0, amount));
  },
  key(name, down, layout) {
    const code = virtualKey(name, layout);
    if (code) send(keyboard(code, Number(layout ? MapVirtualKeyExW(code, 0, layout) : MapVirtualKeyW(code, 0)), (extended.has(code) ? 1 : 0) | (down ? 0 : 2)));
  },
  modifiersHeld() {
    return [0x10,0x11,0x12,0x5b,0x5c].some(vk => (Number(GetAsyncKeyState(vk)) & 0x8000) !== 0);
  },
  printable(char, layout) {
    if (!/^[ -~]$/.test(char) || (Number(GetKeyState(0x14)) & 1)) return;
    const key = scan(char, layout);
    if (key < 0 || key >> 8 > 1 || (key & 0xff) !== virtualKey(char, layout)) return;
    return { key: char, hold: key >> 8 ? ['shift'] : [] };
  },
  text(text) {
    const inputs: Buffer[] = [];
    for (let i = 0; i < text.length; i++) inputs.push(keyboard(0, text.charCodeAt(i), 4), keyboard(0, text.charCodeAt(i), 6));
    send(...inputs);
  },
  idle() {
    const info = { cbSize: 8, dwTime: 0 };
    GetLastInputInfo(info);
    return (Number(GetTickCount()) - info.dwTime) >>> 0;
  },
  pressed() {
    let any = false;
    // Drain latches for ignored keys and raise()'s unassigned 0xfc dummy key.
    for (let code = 1; code < 255; code++) {
      if ((Number(GetAsyncKeyState(code)) & 0x8001) && code !== 0xfc && !ignoredKeys.has(code)) any = true;
    }
    return any;
  },
  held: () => [1, 2, 4, 5, 6, 0x10, 0x11, 0x12, 0x5b, 0x5c].some(vk => (Number(GetAsyncKeyState(vk)) & 0x8000) !== 0),
  owns: belongsTo,
  focus: () => foreground(),
  escapeDown: () => (Number(GetAsyncKeyState(0x1b)) & 0x8000) !== 0,
};

export const foreground = () => Number(GetForegroundWindow());

/** Observe activation on Electron's message loop. No polling, keyboard hook or injected DLL. */
export function watchForeground(observe: (window: number, source: 'foreground' | 'switch') => void) {
  const callback = koffi.register((_handle: number, event: number, window: number) => {
    if (window) observe(Number(window), event === 0x15 ? 'switch' : 'foreground');
  }, koffi.pointer(winEvent));
  // EVENT_SYSTEM_FOREGROUND and EVENT_SYSTEM_SWITCHEND, out of context, skip own process.
  const hooks = [3, 0x15].map(id => SetWinEventHook(id, id, 0, callback, 0, 0, 2)).filter(Boolean);
  return {
    enabled: hooks.length,
    close() {
      // Never free a callback that Windows could still invoke.
      if (hooks.map(handle => UnhookWinEvent(handle)).every(Boolean)) koffi.unregister(callback);
    },
  };
}
export const windowAt = ([x, y]: Point) => physical(() => Number(GetAncestor(WindowFromPoint({ x, y }), 2)));
export const windowExists = (window: number) => Boolean(IsWindow(window));
export const windowVisible = (window: number) => Boolean(IsWindowVisible(window) && !IsIconic(window));
export const nonActivating = (window: number) => !!(GetWindowLongW(window, -20) & 0x08000000); // WS_EX_NOACTIVATE
export const toolWindow = (window: number) => !!(GetWindowLongW(window, -20) & 0x00000080); // WS_EX_TOOLWINDOW

export function identify(window: number) {
  const owner = [0];
  if (window && GetWindowThreadProcessId(window, owner) && owner[0]) return { pid: owner[0], window_id: window };
}

export function belongsTo(window: number, pid: number) {
  return identify(window)?.pid === pid;
}

/** A single-window snapshot must not look through an owned popup or modal dialog. */
export function standaloneWindow(window: number, pid: number) {
  return belongsTo(window, pid) && windowVisible(window) && IsWindowEnabled(window) &&
    Number(GetLastActivePopup(window)) === window;
}

/** GW_OWNER follows top-level dialogs, unlike child control ancestry. */
export function ownedBy(window: number, parent: number, pid: number) {
  for (let depth = 0; window && depth < 16 && belongsTo(window, pid); depth++) {
    if (window === parent) return true;
    window = Number(GetWindow(window, 4));
  }
  return false;
}

// Windows Graphics Capture omits the invisible resize border included by GetWindowRect.
const attribute = koffi.load('dwmapi.dll').func('long __stdcall DwmGetWindowAttribute(intptr_t window, uint32 attribute, _Out_ SkyRect *rect, uint32 size)');
export function captureRect(window: number): Rect | undefined {
  const r = { left: 0, top: 0, right: 0, bottom: 0 };
  if (attribute(window, 9, r, 16) !== 0) return;
  return { x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top };
}

export function windowRect(window: number): Rect | undefined {
  return physical(() => {
    const r = { left: 0, top: 0, right: 0, bottom: 0 };
    return GetWindowRect(window, r) ? { x: r.left, y: r.top, width: r.right - r.left, height: r.bottom - r.top } : undefined;
  });
}

/** Shows a minimized window without activating it. */
export function wake(window: number) {
  if (IsIconic(window)) ShowWindow(window, 4);
}

/** Restores and activates a window. Windows may refuse unless recent input came from this process. */
export function raise(window: number) {
  if (IsIconic(window)) ShowWindow(window, 9);
  const before = foreground();
  if (SetForegroundWindow(window) && foreground() === window) return true;
  // An unassigned key counts as input of this process and lifts the refusal.
  send(keyboard(0xfc, 0, 0), keyboard(0xfc, 0, 2));
  // Windows handles that key and the switch itself a little later, with no foreground window in between.
  for (let waited = 0; waited < 150; waited += 5) {
    SetForegroundWindow(window);
    const now = foreground();
    if (now === window) return true;
    // Someone opened another window meanwhile. Leave them there.
    if (now && before && now !== before) return false;
    Sleep(5);
  }
  return foreground() === window;
}

/** False on the lock screen and on administrator prompts, where no app may send input. */
export function desktopReachable() {
  const desktop = Number(OpenInputDesktop(0, false, 0x100));
  if (desktop) CloseDesktop(desktop);
  return desktop !== 0;
}

/** Human-readable identity for opaque process names. Never resolve a document
 * title as a program, load its executable, or follow a network launch path. */
export function productNames(pid: number): string[] {
  const handle = Number(OpenProcess(0x1000, false, pid));
  if (!handle) return [];
  try {
    const bytes = Buffer.alloc(65536), size = [bytes.length / 2];
    if (!QueryFullProcessImageNameW(handle, 0, bytes, size)) return [];
    const path = bytes.toString('utf16le', 0, size[0]! * 2);
    if (!/^[A-Z]:\\/i.test(path) || GetDriveTypeW(path.slice(0,3)) !== 3) return [];
    const length = versionSize(path, null);
    if (!length || length > 1024 * 1024) return [];
    const data = Buffer.alloc(length);
    if (!versionRead(path, 0, length, data)) return [];
    const value = [null], count = [0];
    if (!versionValue(data, '\\VarFileInfo\\Translation', value, count) || count[0]! < 4) return [];
    const locale = koffi.decode.uint32(value[0]);
    const table = ((locale & 0xffff) * 65536 + (locale >>> 16)).toString(16).padStart(8, '0');
    const field = (name: string) => versionValue(data, '\\StringFileInfo\\' + table + '\\' + name, value, count) &&
      count[0]! > 1 && count[0]! < 256 ? koffi.decode.string16(value[0], count[0]! - 1).replace(/[®™]/g,'').trim() : '';
    const company = field('CompanyName').split(' ')[0];
    const names = [field('FileDescription'), field('ProductName')].filter(Boolean);
    return names.flatMap(name => company && name.startsWith(company + ' ') ? [name, name.slice(company.length + 1)] : [name]);
  } catch { return []; } // Optional identity metadata must never prevent normal input.
  finally { CloseHandle(handle); }
}

/** A title containing "Administrator" is not evidence of elevation. */
export function processElevation(pid: number): boolean | undefined {
  const handle = Number(OpenProcess(0x1000, false, pid));
  if (!handle) return;
  const token = [0];
  try {
    if (!OpenProcessToken(handle, 8, token)) return;
    const value = [0];
    if (!GetTokenInformation(token[0], 20, value, 4, [0])) return;
    return value[0] !== 0;
  } finally {
    if (token[0]) CloseHandle(token[0]);
    CloseHandle(handle);
  }
}

const privileged = processElevation(process.pid);

/** Windows silently discards input from normal apps to administrator windows. */
export function refusesInput(window: number) {
  if (privileged || !window) return false;
  const pid = [0];
  GetWindowThreadProcessId(window, pid);
  return !!pid[0] && (processElevation(pid[0]) ?? true);
}
