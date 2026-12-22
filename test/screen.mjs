import koffi from 'koffi';
export { device } from '../dist/win32.js';

const user = koffi.load('user32.dll');
const FindWindowExW = user.func('intptr_t FindWindowExW(intptr_t, intptr_t, str16, str16)');
const GetWindowThreadProcessId = user.func('uint32_t GetWindowThreadProcessId(intptr_t, _Out_ uint32_t *)');
const GetWindowLongW = user.func('int GetWindowLongW(intptr_t, int)');
const IsWindowVisible = user.func('bool IsWindowVisible(intptr_t)');

const ShowWindow = user.func('bool ShowWindow(intptr_t, int)');
const IsIconic = user.func('bool IsIconic(intptr_t)');

function find(pid, matches) {
  for (let window = 0; (window = FindWindowExW(0, window, null, null));) {
    const owner = [0];
    GetWindowThreadProcessId(window, owner);
    if (owner[0] === pid && IsWindowVisible(window) && matches(window)) return window;
  }
  throw new Error('No such window.');
}
/** Minimizes the window of a process the way the user would, without activating another one. */
export function minimize(pid) {
  const window = find(pid, () => true);
  ShowWindow(window, 7);
  return () => IsIconic(window);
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
