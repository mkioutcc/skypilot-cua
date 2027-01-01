import type { Control } from './controls.js';
import type { Chord, Input } from './contract.js';

export type EgoTarget = { space: string; label: string };
type PageElement = Omit<Control, 'ref'> & { selector: string; value?: string; plainButton?: boolean };
export type PageState = {
  url: string; title: string; document: number; width: number; height: number;
  x: number; y: number; max: number; focus: string; elements: PageElement[]; status?: string[];
};
export type Request = EgoTarget & {
  path?: string; spaceId?: number;
  action?: { step: Input; fill: boolean; element?: PageElement; method?: string;
    expected: Omit<PageState, 'elements' | 'status'>; pixels?: string };
};
type PointerOptions = { label: string; button?: string; clickCount?: number };
type Page = {
  snapshot(): Promise<string>;
  screenshot(options: {path: string}): Promise<string>;
  evaluate<T>(fn: () => T): Promise<T>;
  click(selector: string, options: PointerOptions): Promise<void>;
  fill(selector: string, text: string, options: {clearFirst: boolean}): Promise<void>;
  reload(): Promise<void>;
  mouse: {
    click(x: number, y: number, options: PointerOptions): Promise<void>;
    move(x: number, y: number, options: PointerOptions): Promise<void>;
    wheel(dx: number, dy: number, options: PointerOptions): Promise<void>;
    down(options: PointerOptions): Promise<void>;
    up(options: PointerOptions): Promise<void>;
  };
  keyboard: {
    insertText(text: string): Promise<void>;
    press(key: string): Promise<void>;
    down(key: string): Promise<void>;
    up(key: string): Promise<void>;
  };
};
declare function useTaskSpace(name: string): Promise<{
  spaceId: number; ownership: string;
  tabs(): Promise<{ label?: string; url: string; active: boolean; openedBy: string }[]>;
  page(label: string): Page;
}>;

/** This self-contained function runs inside ego-browser nodejs. Only structured
 * data crosses the boundary. No model-provided script, URL, selector or tab id. */
export async function browserRound(request: Request) {
  const { space, label, action, path } = request;
  const task = await useTaskSpace(space);
  const inScope = async () => {
    if (task.ownership !== 'agent' || (request.spaceId !== undefined && request.spaceId !== task.spaceId)) return;
    const tabs = (await task.tabs()).filter(t => t.label === label && t.active && t.openedBy !== 'unknown');
    if (tabs.length !== 1 || !tabs[0]?.url || !URL.canParse(tabs[0].url)) return;
    const url = new URL(tabs[0].url);
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password) return url.href;
  };
  const url = await inScope();
  if (!url) return { error: 'scope' };
  const page = task.page(label);
  const inspect = () => page.evaluate((): PageState => {
    const selector = (e: Element | null) => {
      const parts: string[] = [];
      for (let node = e; node && node.parentElement; node = node.parentElement) {
        parts.unshift(':nth-child(' + (Array.prototype.indexOf.call(node.parentElement.children, node) + 1) + ')');
      }
      return 'html>' + parts.join('>');
    };
    const elements: PageState['elements'] = [];
    const all = document.querySelectorAll<HTMLElement>('input,textarea,button,a[href],[role=button],[role=checkbox],[role=switch],[role=tab]');
    // Never infer uniqueness from a partial list.
    if (all.length <= 250) for (const node of all) {
      const input = node instanceof HTMLInputElement;
      const edit = node instanceof HTMLTextAreaElement || (input && ['text','search','email','url','tel'].includes(node.type));
      const role = node.getAttribute('role');
      if (input && !edit && !['button','checkbox','submit'].includes(node.type)) continue;
      if (node.matches(':disabled,[readonly]') || node.closest('[inert],[aria-hidden=true],[aria-disabled=true]')) continue;
      const isTab = role === 'tab';
      const box = (input && node.type === 'checkbox') || role === 'switch' || role === 'checkbox';
      const state = isTab ? node.getAttribute('aria-selected') : node.getAttribute(box ? 'aria-checked' : 'aria-pressed');
      const selected = input && node.type === 'checkbox' ? (node.indeterminate ? undefined : node.checked) :
        state === 'true' ? true : state === 'false' ? false : undefined;
      const caption = node.getAttribute('aria-label') ||
        node.getAttribute('aria-labelledby')?.split(/\s+/).map(id => document.getElementById(id)?.innerText).join(' ') ||
        ((input || node instanceof HTMLTextAreaElement) && node.labels?.length === 1 && node.labels[0]?.innerText) ||
        (edit ? node.placeholder : input && node.type !== 'checkbox' ? node.value : node.innerText);
      const name = caption?.trim().replace(/\s+/g,' ');
      if (!name || name.length > 160 || (edit && (node.value.length > 1024 ||
        /password|one-time-code|cc-|密碼|驗證碼|安全碼|信用卡|token|secret/i.test(name + ' ' + node.autocomplete)))) continue;
      const {x,y,width,height} = node.getBoundingClientRect();
      if (x < 0 || y < 0 || x+width > innerWidth || y+height > innerHeight || width < 5 || height < 5 ||
          !node.checkVisibility({opacityProperty:true,visibilityProperty:true}) ||
          !node.contains(document.elementFromPoint(x+width/2,y+height/2))) continue;
      const plainButton = node instanceof HTMLButtonElement && (!role || role === 'button') && !node.form &&
        (!node.hasAttribute('type') || node.type === 'button') && !node.matches(
          '[form],[formaction],[aria-haspopup],[aria-expanded],[popovertarget],[commandfor],[aria-pressed]');
      elements.push({role: isTab ? 'TabItem' : box ? 'CheckBox' : edit ? 'Edit' : node.tagName === 'A' ? 'Hyperlink' : 'Button',
        plainButton:plainButton || undefined,
        label:name, rect:{x,y,width,height}, selected, toggle:!isTab && !edit && selected !== undefined || undefined,
        selectable:isTab && selected !== undefined, selector:selector(node), value:edit ? node.value : undefined});
    }
    // Only visible, static status labels. Never inspect field values or infer
    // disappearance from this bounded subset of the page.
    const status: string[] = [];
    const labels = document.querySelectorAll<HTMLElement>('output,[role=status],[role=alert],[aria-live=polite],[aria-live=assertive]');
    if (labels.length <= 32) for (const node of labels) {
      if (node.childElementCount || node.isContentEditable || node.closest('input,textarea,select,button,[inert],[hidden],[aria-hidden=true]')) continue;
      const {x,y,width,height} = node.getBoundingClientRect();
      if (x < 0 || y < 0 || x+width > innerWidth || y+height > innerHeight || width < 5 || height < 5 ||
          !node.checkVisibility({opacityProperty:true,visibilityProperty:true}) ||
          document.elementFromPoint(x+width/2,y+height/2) !== node) continue;
      const text = node.innerText.trim();
      if (text && text.length < 256) status.push(text);
    }
    return { url:location.href, title:document.title.slice(0,512), document:performance.timeOrigin, width:innerWidth, height:innerHeight,
      x:scrollX, y:scrollY, max:Math.max(0,(document.scrollingElement?.scrollHeight ?? 0)-innerHeight),
      focus:selector(document.activeElement), elements, status:labels.length <= 32 ? status : undefined };
  });
  if (!action) {
    const state = await inspect();
    if (state.url !== url) return { error: 'changed' };
    if (path) await page.screenshot({path});
    if (await inScope() !== url || await page.evaluate(() => performance.timeOrigin) !== state.document) return {error:'changed'};
    return { state, spaceId:task.spaceId };
  }
  await page.snapshot();
  if (action.pixels) {
    if (!path) return {error:'changed'};
    await page.screenshot({path});
    const { readFile } = await import('node:fs/promises');
    const { createHash } = await import('node:crypto');
    if (createHash('sha256').update(await readFile(path)).digest('hex') !== action.pixels) return {error:'changed'};
  }
  const { step, element, expected } = action;
  const { elements, status:_, ...current } = await inspect();
  if (url !== current.url || Object.keys(expected).some(k => {
    const key = k as keyof typeof current;
    return expected[key] !== current[key];
  })) return {error:'changed'};
  if (element) {
    const matches = elements.filter(e => e.role === element.role && e.label === element.label);
    if (matches.length !== 1 || JSON.stringify(matches[0]) !== JSON.stringify(element)) return {error:'changed'};
  }
  const target = element && 'loc=css:' + element.selector;
  if (await inScope() !== url) return {error:'scope'};
  const keys: Record<string,string> = {ctrl:'Control',meta:'Meta',shift:'Shift',alt:'Alt',up:'ArrowUp',down:'ArrowDown',
    left:'ArrowLeft',right:'ArrowRight',pageup:'PageUp',pagedown:'PageDown',backspace:'Backspace',capslock:'CapsLock'};
  const key = (k: string) => keys[k] ?? (k.length === 1 ? k : k[0]!.toUpperCase()+k.slice(1));
  const chord = (c: Chord) => [...c.hold.map(key),key(c.key)].join('+');
  const held: string[] = [];
  try {
    if ('hold' in step) for (const m of step.hold) {
      await page.keyboard.down(key(m));
      held.push(key(m));
    }
    if (step.kind === 'type') {
      if (action.fill) {
        if (!target || element?.role !== 'Edit' || element.value !== '') return {error:'changed'};
        await page.fill(target, step.text, {clearFirst:false});
      } else {
        if (target) await page.click(target,{label:'Focus requested text field'});
        else if (step.at) await page.mouse.click(...step.at,{label:'Focus requested text area'});
        await page.keyboard.insertText(step.text);
      }
    } else if (step.kind === 'key') {
      if (chord(step.chord) === 'Control+r' && !step.following?.length) await page.reload();
      else {
        if (step.following?.length) return {error:'unsupported'};
        await page.keyboard.press(chord(step.chord));
      }
    } else if (step.kind === 'scroll') {
      const d = step.amount * 100 * (['left','up'].includes(step.direction) ? -1 : 1);
      const vertical = ['up','down'].includes(step.direction);
      await page.mouse.move(...step.at,{label:'Locate requested scroll area'});
      await page.mouse.wheel(vertical ? 0 : d,vertical ? d : 0,{label:'Scroll requested page area'});
    } else if (step.kind === 'drag') {
      const options = {label:'Drag across page surface'};
      await page.mouse.move(...step.path[0],options);
      await page.mouse.down(options);
      try { for (const p of step.path.slice(1)) await page.mouse.move(...p,options); }
      finally { await page.mouse.up(options); }
    } else if (step.kind === 'hover') {
      await page.mouse.move(...step.at,{label:'Inspect requested page item'});
    } else {
      const options = {button:step.kind === 'right_click' ? 'right':'left',clickCount:step.kind === 'double_click' ? 2:1,
        label:'Activate requested page item'};
      if (target && action.method !== 'point') await page.click(target,options);
      else await page.mouse.click(...step.at,options);
    }
  } finally { for (const k of held.reverse()) await page.keyboard.up(k); }
  return { sent:true };
}
