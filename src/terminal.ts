import { z } from 'zod';
import { StepError } from './contract.js';

// Routing comes from the user's words and the selected program, never screen content.
const shell = /^(?:windowsterminal|conhost|cmd|powershell|pwsh|putty|wezterm-gui|mintty|mobaxterm|securecrt|termius|tabby|alacritty|kitty|ssh)(?:\.exe)?$/i;
export const nativeConsole = (app: string) => /^(?:windowsterminal|conhost|cmd|powershell|pwsh)(?:\.exe)?$/i.test(app);
// Remove only named exclusions and their list continuations. A later positive
// instruction (e.g. use RDP instead) must still prevent a local shell launch.
const exclusion = /(?:不(?:要|需(?:要)?)?|請勿|禁止|避免)(?:使用|用|開啟|開|透過|連接|連線到)|\b(?:without|avoid|no|(?:do not|don't|never) (?:use|open|connect to))\b/iu;
const qualifier = /(?:任何|本機|本地|一個|已連線的|(?:using|any|a|the|local)\b)/iu;
const tool = /程式碼|代码|開發者工具|开发者工具|終端機?|终端机?|命令列|命令提示字元|(?:遠端|远程)(?:主機|主机|桌面|工作階段|会话|連線|连接)?|(?:網頁|网页)(?:版)?(?:終端|终端)|(?:remote (?:host|desktop|session)s?|terminals?|code|developer tools|web (?:terminal|console)|powershell|cmd|shell|ssh|rdp|webssh|guacamole|novnc)\b/iu;
const separator = /、|,|，|或是?|以及|和|與|及|\b(?:or|and)\b/iu;
const item = String.raw`\s*(?:${qualifier.source}\s*)*(?:${tool.source})`;
const exclusions = new RegExp(String.raw`(?:${exclusion.source})${item}(?:\s*(?:${separator.source})${item})*`, 'giu');
export const routingText = (goal: string) => goal.replace(exclusions, ' ');

const webSession = /\b(?:rdp|guacamole|novnc|webssh|xterm\.js)\b|遠端桌面|远程桌面|(?:網頁|网页|瀏覽器|浏览器)(?:版|中|內|裡)?的?\s*(?:操作|使用|連接|開啟)?\s*(?:終端|终端)|web (?:console|terminal)/iu;
export const webRemote = (goal: string) => webSession.test(routingText(goal));
export const isShell = (app: string) => shell.test(app) || /^windows (?:powershell|terminal)$/i.test(app);
export const remoteTask = (text: string) => {
  const goal = routingText(text);
  return webSession.test(goal) || /\bssh\b|已連線|已连接|遠端|远程|正式站|正式環境|線上主機|production server|remote host/iu.test(goal);
};
export function projectLookup(goal: string) {
  return /專案|项目|原始碼|程式碼|源代码|上傳(?:的|資料夾|目錄|檔案)|上传|\buploads?\b|\bsource code\b|\bcodebase\b|(?<![a-z0-9_])[A-Z]:[\\/]/iu.test(goal) &&
    /查|看|找|尋|搜|列出|排查|確認|讀取|有哪些|哪裡|多少|近期|最近|\b(?:check|find|inspect|list|read|search|show|look|locate)\b/iu.test(goal);
}
export function diagnostics(text: string, app = '') {
  const goal = routingText(text);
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
Optional shortcut: {"terminal":"one command"} checks an idle prompt and the echo before pressing Enter. You can specify "prompt" or "area":[left,top,right,bottom]. On a remote desktop give the area of the terminal pane. Normal click, type, key, open and switch actions work independently. For remote work use the intended remote session, not a local shell. Access denied is not proof of absence. Choose what fits the screen. If the shortcut is unavailable, use the new screenshot to act normally. Distinguish a draft from a submitted command and check the result before doing anything twice.`;
