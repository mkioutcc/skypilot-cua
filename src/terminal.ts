import { z } from 'zod';
import { StepError } from './contract.js';

// Routing comes from the user's words and the selected program, never screen content.
const shell = /^(?:windowsterminal|conhost|cmd|powershell|pwsh|putty|wezterm-gui|mintty|mobaxterm|securecrt|termius|tabby|alacritty|kitty|ssh)(?:\.exe)?$/i;
export const nativeConsole = (app: string) => /^(?:windowsterminal|conhost|cmd|powershell|pwsh)(?:\.exe)?$/i.test(app);
export const webRemote = (goal: string) => /\b(?:rdp|guacamole|novnc|webssh|xterm\.js)\b|遠端桌面|远程桌面|網頁(?:版)?終端|瀏覽器.*終端|web (?:console|terminal)/iu.test(goal);
export const isShell = (app: string) => shell.test(app) || /^windows (?:powershell|terminal)$/i.test(app);
export const remoteTask = (goal: string) => webRemote(goal) || /\bssh\b|已連線|已连接|遠端|远程|正式站|正式環境|線上主機|production server|remote host/iu.test(goal);
export function projectLookup(goal: string) {
  return /專案|项目|原始碼|程式碼|源代码|上傳(?:的|資料夾|目錄|檔案)|上传|\buploads?\b|\bsource code\b|\bcodebase\b|[A-Z]:[\\/]/iu.test(goal) &&
    /查|看|找|尋|搜|列出|排查|確認|讀取|有哪些|哪裡|多少|近期|最近|\b(?:check|find|inspect|list|read|search|show|look|locate)\b/iu.test(goal);
}
export function diagnostics(goal: string, app = '') {
  const explicit = /終端|终端|命令提示|命令列|\b(?:terminal|cmd|powershell|pwsh|shell|ssh|webssh|console)\b/iu.test(goal);
  return isShell(app) || explicit || webRemote(goal) || (projectLookup(goal) && (!app || remoteTask(goal)));
}

// Optional convenience action, never a mode or a filter on normal driver input.
const line = z.strictObject({
  terminal: z.string().min(1).regex(/^[^\r\n\t]+$/),
  area: z.tuple([z.int().nonnegative(), z.int().nonnegative(), z.int(), z.int()]).optional(),
  prompt: z.string().trim().min(1).optional(),
});
export type Query = z.infer<typeof line>;
export type TerminalResult = { source: 'uia' | 'ocr'; ready: boolean; waitMs: number };

export function parseQuery(raw: unknown) {
  if (!raw || typeof raw !== 'object' || !('terminal' in raw)) return;
  const q = line.safeParse(raw).data;
  if (!q) throw new StepError('Use terminal for one line or ordinary type and key steps for other input.');
  return q;
}

export const terminalHint = `
Optional shortcut: {"terminal":"one command"} checks an idle prompt and the echo before pressing Enter. You can specify "prompt" or "area":[left,top,right,bottom]. Normal click, type, key, open and switch actions work independently. For remote work use the intended remote session, not a local shell. Access denied is not proof of absence. Choose what fits the screen. If the shortcut is unavailable, use the new screenshot to act normally. Distinguish a draft from a submitted command and check the result before doing anything twice.`;
