import koffi from 'koffi';
import { device } from '../dist/win32.js';

const user = koffi.load('user32.dll');
const FindWindowExW = user.func('intptr_t FindWindowExW(intptr_t, intptr_t, str16, str16)');
const GetWindowThreadProcessId = user.func('uint32_t GetWindowThreadProcessId(intptr_t, _Out_ uint32_t *)');
const GetWindowLongW = user.func('int GetWindowLongW(intptr_t, int)');
const IsWindowVisible = user.func('bool IsWindowVisible(intptr_t)');

const ShowWindow = user.func('bool ShowWindow(intptr_t, int)');
const GetWindowRect = user.func('bool GetWindowRect(intptr_t, _Out_ int32_t *)');
const IsIconic = user.func('bool IsIconic(intptr_t)');

export function find(pid, title = null) {
  for (let window = 0; (window = FindWindowExW(0, window, null, title));) {
    const owner = [0];
    GetWindowThreadProcessId(window, owner);
    if (owner[0] === pid && IsWindowVisible(window)) return window;
  }
  throw new Error('No such window.');
}
/** Whether the real pointer is on a button of the test window. People may move it anywhere else during a test. */
export function pointerOn(pid, { x, y, width, height }) {
  const r = [0, 0, 0, 0];
  GetWindowRect(find(pid), r);
  const [px, py] = device.cursor();
  return px >= r[0] + x && px <= r[0] + x + width && py >= r[1] + y && py <= r[1] + y + height + 40;
}
/** Minimizes the window of a process the way the user would, without activating another one. */
export function minimize(pid) {
  const window = find(pid);
  ShowWindow(window, 7);
  return () => IsIconic(window);
}

/** Keep real mouse moves from cancelling synthetic gestures between press and release. */
export function hideBar(pid) {
  ShowWindow(find(pid, 'SkyPilot'), 0);
}

/** How Windows itself sees the bar of the app with this process id. */
export function ownWindow(pid) {
  for (let window = 0; (window = FindWindowExW(0, window, null, 'SkyPilot'));) {
    const owner = [0];
    GetWindowThreadProcessId(window, owner);
    if (owner[0] === pid) return { visible: IsWindowVisible(window), topmost: Boolean(GetWindowLongW(window, -20) & 8) };
  }
  return undefined;
}
