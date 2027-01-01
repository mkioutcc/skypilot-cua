import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { AgentError, StepError, type App, type Input } from './contract.js';
import { bindPageButton, bindPageField, center, type Control } from './controls.js';
import { browserRound, type EgoTarget, type PageState, type Request } from './ego-round.js';
import { Methods } from './methods.js';
import { isEgo } from './targets.js';
import { pngGrid, type Frame, type Observation } from './view.js';
import { Changed, NeedsDesktop, type Surface, type World } from './world.js';

export function egoTarget(apps?: App[]): EgoTarget | undefined {
  const target = apps?.find(a => isEgo(a.app) && /^space:/i.test(a.title ?? ''));
  if (!target) return;
  const match = /^space:([^\p{C}]+)\/(p[1-9]\d*)$/u.exec(target.title!);
  if (apps?.length !== 1 || !match || match[1]!.trim() !== match[1]) {
    throw new AgentError('請指定單一 ego-lite 工作區與分頁，例如 --title "space:研究/p1"。');
  }
  return {space:match[1]!,label:match[2]!};
}

/** A typed desktop request may name the same explicit scope as CLI/MCP.
 * Bare browser names always stay on the ordinary Windows path. */
export function egoRequest(goal: string, apps?: App[]) {
  const target = egoTarget(apps);
  if (target) return { target, goal };
  const match = /^(?:請)?在\s*(ego(?:[ -]?(?:lite|browser))?)\s*工作區(?:「([^「」\p{C}]{1,180})」|『([^『』\p{C}]{1,180})』)(?:的)?\s*(p[1-9]\d*)[，,\s]+(.+)$/iu.exec(goal);
  if (!match || !isEgo(match[1]!)) return;
  if (apps?.length && (apps.length !== 1 || !isEgo(apps[0]!.app) || apps[0]!.title)) {
    throw new AgentError('工作區與指定的應用程式或視窗不一致，未送出操作。');
  }
  return {target:{space:(match[2] ?? match[3])!,label:match[4]!.toLowerCase()},goal:match[5]!};
}

const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

function executable() {
  const bin = process.platform === 'win32' ? 'ego-browser.exe' : 'ego-browser';
  const found = process.env.PATH?.split(delimiter).filter(isAbsolute).map(dir => join(dir,bin)).find(existsSync);
  if (!found) throw new AgentError('找不到 ego-browser。請確認 ego-lite 的命令列工具已加入 PATH。');
  return found;
}

// Use stdin, never a shell, a command-line argument containing user input or
// an arbitrary JS expression. Neither page content nor CLI diagnostics go to logs.
async function run(bin: string, runtime: string, request: Request, signal: AbortSignal) {
  signal.throwIfAborted();
  const marker = 'sky-' + randomUUID() + '=';
  const payload = Buffer.from(JSON.stringify(request)).toString('base64');
  const code = 'var skyRead=async function(){\nconst req=JSON.parse(Buffer.from("' + payload + '","base64").toString());\n' +
    'const perform=' + browserRound.toString() + ';\nconst result=await perform(req);\n' +
    'return "' + marker + '"+Buffer.from(JSON.stringify(result)).toString("base64");};\nawait skyRead();';
  const output = await new Promise<string>((resolve,reject) => {
    const child = execFile(bin, ['nodejs','--session',runtime,'--timeout-ms','12000'], { encoding:'utf8', windowsHide:true, signal, timeout:13500,
      maxBuffer:4*1024*1024 }, (error, stdout, stderr) => {
      if (error) reject(new NeedsDesktop(request.action ? 'ego-lite 未回傳操作結果，請檢查分頁。' : '無法讀取指定的 ego-lite 工作區或分頁。'));
      else resolve(stdout + '\n' + stderr); // Windows ego-browser writes the result to stderr.
    });
    child.stdin?.on('error', () => {}).end(code);
  });
  signal.throwIfAborted();
  const line = output.split(/\r?\n/).find(l => l.startsWith(marker));
  if (!line) throw new NeedsDesktop('無法核對 ego-lite 回傳的結果。');
  const result = JSON.parse(Buffer.from(line.slice(marker.length),'base64').toString()) as Awaited<ReturnType<typeof browserRound>>;
  if (result.error === 'changed') throw new Changed('ego-lite 的文件、位置或控制項已變更，未送出操作。');
  if (result.error === 'unsupported') throw new StepError('Send one page action per observation.');
  if (result.error) throw new NeedsDesktop('指定分頁未啟用、控制權已移交，或不是可操作的網頁。');
  return result;
}

class EgoPage implements Surface {
  readonly semanticInput = true;
  // The Node runtime is private to a single task. Each call still resolves the
  // active page, ownership and DOM afresh, including after a runtime restart.
  private readonly runtime = 'skypilot-' + randomUUID();
  private readonly bin = executable();
  private readonly methods = new Methods();
  private readonly totals = {captures:0, reusedFrames:0, accessibilityMs:0, decodeMs:0};
  private serial = 0;
  private spaceId?: number;
  private seen?: { frame: Observation; state: PageState; pixels?: string };
  private readonly elements = new WeakMap<Control,PageState['elements'][number]>();
  constructor(private readonly page: EgoTarget) {}

  private project(state: PageState): Observation {
    const {width,height} = state;
    const version = ++this.serial;
    const items = state.elements.map((e,i) => {
      const {selector,plainButton,value,...meta} = e;
      const item = {...meta,ref:'v'+version+'.'+(i+1)};
      this.elements.set(item,e);
      if (plainButton) bindPageButton(item,selector);
      if (value !== undefined) bindPageField(item,text => value === text);
      return item;
    });
    return {width,height,scroll:{y:state.y,max:state.max},document:state.document,
      controls:{app:'ego',title:hash(state.url),width,height,texts:state.status ?? [],pageStatus:!!state.status,items}};
  }

  async readState(signal: AbortSignal) {
    const result = await run(this.bin,this.runtime,{...this.page,spaceId:this.spaceId},signal);
    if (!result.state || !result.spaceId) throw new NeedsDesktop('無法讀取指定分頁。');
    this.spaceId = result.spaceId;
    const frame = this.project(result.state);
    this.seen = {frame,state:result.state};
    return frame;
  }

  private async withScreenshot<T>(signal: AbortSignal, use: (path: string) => Promise<T>) {
    signal.throwIfAborted();
    const dir = await mkdtemp(join(tmpdir(),'skypilot-ego-'));
    try { return await use(join(dir,'page.png').replaceAll('\\','/')); }
    finally { await rm(dir,{recursive:true,force:true}); }
  }

  private async capture(signal: AbortSignal) {
    return this.withScreenshot(signal,async path => {
      const result = await run(this.bin,this.runtime,{...this.page,path,spaceId:this.spaceId},signal);
      if (!result.state || !result.spaceId) throw new NeedsDesktop('無法讀取指定分頁。');
      this.spaceId = result.spaceId;
      const state = result.state;
      const bytes = await readFile(path);
      const start = performance.now();
      const grid = pngGrid(bytes);
      this.totals.captures++;
      this.totals.decodeMs += Math.round(performance.now()-start);
      const {width,height} = grid.size;
      if (width !== state.width || height !== state.height) throw new NeedsDesktop('分頁影像與版面尺寸不符，無法安全定位。');
      const frame: Frame = {...this.project(state),grid,data:bytes.toString('base64'),mimeType:'image/png'};
      return {frame,state,pixels:hash(bytes)};
    });
  }

  counters() { return {...this.totals,...this.methods.counts}; }
  feedback(item: Control, verified: boolean) { this.methods.feedback(item,verified); }
  async observe(signal: AbortSignal) {
    const current = await this.capture(signal);
    this.seen = current;
    return current.frame;
  }
  async peek(signal: AbortSignal) { return (await this.capture(signal)).frame.grid; }

  private async send(step: Input, signal: AbortSignal, target?: Control, fill = false) {
    const seen = this.seen;
    const element = target && this.elements.get(target);
    if (!seen || (target && (!element || !seen.frame.controls?.items.includes(target)))) throw new Changed('分頁控制項已過期。');
    if (!seen.pixels && !(step.kind === 'scroll' || (element?.toggle && step.kind === 'click' && !step.hold.length) ||
        (step.kind === 'key' && step.chord.key === 'r' && step.chord.hold.join() === 'ctrl' && !step.following?.length))) {
      throw new Changed('請重新觀察分頁後再操作。');
    }
    const {elements,status:_,...expected} = seen.state;
    const method = target?.toggle && step.kind === 'click' && !step.hold.length ?
      this.methods.choose(seen.frame.controls!,target,['element','point'],new URL(seen.state.url).origin) : undefined;
    const pixels = !element && step.kind !== 'scroll' && step.kind !== 'key' ? seen.pixels : undefined;
    const focus = step.kind === 'key' && elements.find(e => e.selector === expected.focus);
    const action = {step,element:element || focus || undefined,fill,method,expected,pixels};
    const execute = (path?: string) => run(this.bin,this.runtime,{...this.page,spaceId:this.spaceId,path,action},signal);
    const result = pixels ? await this.withScreenshot(signal,execute) : await execute();
    if (!result.sent) throw new NeedsDesktop('無法核對 ego-lite 的操作回條。');
    if (method && target) this.methods.sent(target);
  }
  async fill(target: Control, value: string, signal: AbortSignal) {
    await this.send({kind:'type', text:value, at:center(target.rect)}, signal,target,true);
  }
  async perform(step: Input, signal: AbortSignal, _checkRoute?: () => void, target?: Control) {
    await this.send(step,signal,target);
  }
  async close() {
    this.methods.close();
    await new Promise<void>(resolve => {
      execFile(this.bin,['nodejs','--session',this.runtime,'-e','process.exit(0)'],
        {windowsHide:true,timeout:1800},()=>resolve());
    });
  }
}

/** Attach only to a caller's existing task. Never claim, navigate another tab,
 * start a browser, take over the desktop or close the caller's workspace. */
export class EgoWorld implements World {
  readonly kind = 'window';
  readonly pageOnly = true;
  readonly views: Map<string,EgoPage>;
  constructor(target: EgoTarget) { this.views = new Map([['ego',new EgoPage(target)]]); }
  async open(): Promise<string> { throw new StepError('Only the selected ego-lite page is available.'); }
  async close() { for (const page of this.views.values()) await page.close(); }
}
