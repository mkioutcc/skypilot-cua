import type { Preferences } from '../preferences.js';
import { find } from './bridge.js';
import type { SettingsState, ToMain } from './messages.js';

const zh = {
  settings: '設定', general: '一般', memory: '操作記憶', autoSave: '變更會自動儲存', connection: '模型連線',
  empty: '還沒有記住的路徑', emptyHint: '在同一個背景視窗切換分頁或選取樹狀項目，確認成功後才能記住。一般點擊、繪圖和終端指令不會記錄。',
  offHint: '開啟後才會學習和重用路徑與操作方式。關閉後保留既有記錄。', uses: '路徑重用次數', paths: '已記住的路徑',
  model: '模型', modelName: '模型名稱', baseUrl: 'API 網址', key: 'API 金鑰', keySaved: '已加密儲存。留空表示不變更。', keyInherit: '留空則使用 Windows 環境變數。金鑰只會加密存在這台電腦。',
  inherited: '環境變數提供的預設值：{name}（{host}）', none: '尚未設定模型。', save: '儲存', forget: '移除金鑰', test: '儲存並測試連線', testing: '測試中…', works: '連線正常，回應 {detail}',
  modelSpeed: '模型速度', default: '預設', fastest: '最快', fastestNote: '「最快」會要求優先處理並減少思考，費用通常較高。',
  work: '操作', actionSpeed: '動作速度', deliberate: '從容', balanced: '平衡', fast: '快速', quiet: '自動選擇視窗操作方式', quietNote: '打字或點擊遠端畫面時直接使用前景，直到任務結束。可辨識的按鈕能在背景操作。關閉後，手動任務改用整個桌面。', instructions: '自訂指示', instructionsHint: '例如：寄信一律用 Outlook。',
  learning: '記住導覽路徑與操作方式', routes: '導覽路徑（{count}）', removeRoute: '忘記',
  learnHint: '依各程式的驗證結果選擇操作方式，並重用已確認的路徑。記錄只存在本機，不含畫面、輸入內容或指令原文。',
  methods: '各程式的操作方式（{count}）', element: '直接操作元件', point: '定位點選', capture: '快照定位', live: '即時畫面定位',
  methodStats: '已確認 {successes} 次 · 連續未生效 {failures} 次', removedMethod: '已忘記這項操作記錄',
  routeStats: '{steps} 步 · 已重用 {uses} 次', retired: '已停用，等待重新學習', forgotten: '已忘記這組步驟',
  open: '開啟與停止', shortcut: '快捷鍵', press: '請按下新的組合鍵…', startWithWindows: '登入 Windows 時在背景啟動',
  voice: '語音', microphone: '麥克風', systemMic: '系統預設', voiceNote: '語音在這台電腦上辨識，聲音不會上傳。首次使用需下載約 237 MB。',
  diagnostics: '診斷', log: '記錄操作 log', logNote: '只在這台電腦記錄程式名稱、動作與輸入方式、終端讀回狀態、耗時和重問原因，不含輸入文字、視窗標題和截圖。檔案在使用者資料夾的 .skypilot\\logs。',
  notes: '螢幕註記', background: '背景', text: '文字', sample: '看這裡', saved: '已儲存', version: '版本 {version}',
};
const en: typeof zh = {
  settings: 'Settings', general: 'General', memory: 'Memory', autoSave: 'Changes save automatically', connection: 'Model connection',
  empty: 'No saved routes yet', emptyHint: 'SkyPilot learns verified tab or tree selections in a single background window. It never records ordinary clicks, drawings or terminal commands.',
  offHint: 'Turn this on to learn and reuse routes and methods. Turning it off keeps existing records.', uses: 'Route reuses', paths: 'Saved routes',
  model: 'Model', modelName: 'Model name', baseUrl: 'API address', key: 'API key', keySaved: 'Stored encrypted. Leave empty to keep it.', keyInherit: 'Leave empty to use the Windows environment variables. The key is only stored encrypted on this computer.',
  inherited: 'Environment defaults: {name} ({host})', none: 'No model is set up yet.', save: 'Save', forget: 'Remove key', test: 'Save and test', testing: 'Testing…', works: 'Connected in {detail}',
  modelSpeed: 'Model speed', default: 'Default', fastest: 'Fastest', fastestNote: 'Fastest asks for priority processing and less thinking. It usually costs more.',
  work: 'Actions', actionSpeed: 'Action speed', deliberate: 'Deliberate', balanced: 'Balanced', fast: 'Fast', quiet: 'Choose how to operate each window automatically', quietNote: 'Typing and remote clicks use the foreground until the task ends. Recognized buttons can work in the background. Turn off to use the whole desktop for manual tasks.', instructions: 'Custom instructions', instructionsHint: 'For example: Always use Outlook for email.',
  learning: 'Remember routes and action methods', routes: 'Saved routes ({count})', removeRoute: 'Forget',
  learnHint: 'Choose methods by their results in each app and reuse verified routes. Records stay on this computer without screenshots, typed values or request text.',
  methods: 'Methods by app ({count})', element: 'Direct control', point: 'Point click', capture: 'Snapshot', live: 'Live view',
  methodStats: '{successes} verified · {failures} consecutive misses', removedMethod: 'Method history removed',
  routeStats: 'Steps: {steps} · Reuses: {uses}', retired: 'Paused until learned again', forgotten: 'Route removed',
  open: 'Open and stop', shortcut: 'Keyboard shortcut', press: 'Press the new shortcut…', startWithWindows: 'Start in the background when you sign in',
  voice: 'Voice', microphone: 'Microphone', systemMic: 'System default', voiceNote: 'Speech is recognized on this computer and never uploaded. The first use downloads about 237 MB.',
  diagnostics: 'Diagnostics', log: 'Keep an action log', logNote: 'Records app names, actions, input methods, terminal checks, timing and retry reasons on this computer only. Typed text, window titles and screenshots are never included. Files are in .skypilot\\logs in your user folder.',
  notes: 'Notes on the screen', background: 'Background', text: 'Text', sample: 'Look here', saved: 'Saved', version: 'Version {version}',
};
const fill = (text: string, values: Record<string, string>) => text.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? '');

let t = zh;
let state: SettingsState;

type Attributes = Record<string, string | boolean | EventListener>;
function el<K extends keyof HTMLElementTagNameMap>(name: K, attributes: Attributes = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const element = document.createElement(name);
  for (const [key, value] of Object.entries(attributes)) {
    if (typeof value === 'function') element.addEventListener(key, value);
    else if (value === true) element.setAttribute(key, '');
    else if (value !== false) element.setAttribute(key, value);
  }
  element.append(...children);
  return element;
}

let hiding: ReturnType<typeof setTimeout> | undefined;
function toast(message: string, bad = false) {
  const box = find('toast', HTMLElement);
  box.textContent = message;
  box.className = bad ? 'on bad' : 'on';
  clearTimeout(hiding);
  hiding = setTimeout(() => box.classList.remove('on'), bad ? 5000 : 1600);
}

async function ask(message: ToMain) {
  const reply = await sky.ask(message);
  if (reply.ok && reply.state) state = reply.state;
  if (!reply.ok) toast(reply.detail, true);
  return reply;
}
async function save(values: Extract<ToMain, { type: 'save' }>['values']) {
  if ((await ask({ type: 'save', values })).ok) toast(t.saved);
  else render();
}

function field(label: string, control: HTMLElement, note = '') {
  control.id ||= `f${Math.random().toString(36).slice(2)}`;
  const hint = el('small', { id: `${control.id}-hint` }, note);
  if (note) control.setAttribute('aria-describedby', hint.id);
  return el('div', { class: 'field' }, el('label', { for: control.id }, label), control, ...(note ? [hint] : []));
}
function choices<T extends string>(legend: string, name: string, options: [T, string][], current: T, pick: (value: T) => void) {
  return el('fieldset', {}, el('legend', {}, legend), el('div', { class: 'choices' }, ...options.map(([value, label]) =>
    el('label', {}, el('input', { type: 'radio', name, value, checked: value === current, change: () => pick(value) }), label))));
}
const group = (...children: Node[]) => el('div', { class: 'group' }, ...children);
type Page = 'model' | 'work' | 'memory' | 'general';
let current: Page = 'model';
const section = (id: Page, ...children: Node[]) => el('section', { id, 'aria-labelledby': `${id}-heading` },
  el('div', { class: 'heading' }, el('h1', { id: `${id}-heading` }, id === 'model' ? t.connection : t[id]),
    ...(id === 'model' ? [] : [el('small', {}, t.autoSave)])), ...children);

function selectPage(page: Page) {
  current = page;
  for (const button of document.querySelectorAll<HTMLButtonElement>('nav button')) {
    const id = button.getAttribute('aria-controls') as Page;
    const active = id === page;
    button.setAttribute('aria-current', active ? 'page' : 'false');
    find(id, HTMLElement).hidden = !active;
  }
  find('form', HTMLElement).scrollTop = 0;
}

function modelSection() {
  const { model } = state;
  const name = el('input', { value: model.name, placeholder: model.inherited?.name ?? 'gpt-6.1-terra', spellcheck: 'false' });
  const url = el('input', { value: model.baseUrl, placeholder: 'https://api.openai.com/v1', spellcheck: 'false', type: 'url' });
  const key = el('input', { type: 'password', autocomplete: 'off', placeholder: model.hasKey ? '••••••••••••' : '' });
  const result = el('div', { class: 'result', role: 'status' });
  const hint = el('small');
  const source = el('small', { class: 'source' });
  const remove = el('button', { class: 'act remove', type: 'button', click: () => void store('') }, t.forget);
  const refresh = () => {
    const { hasKey, inherited } = state.model;
    remove.hidden = hasKey === false;
    key.value = '';
    key.placeholder = hasKey ? '••••••••••••' : '';
    hint.textContent = hasKey ? t.keySaved : t.keyInherit;
    source.hidden = hasKey;
    source.textContent = inherited ? fill(t.inherited, inherited) : t.none;
  };
  refresh();
  const store = async (secret = key.value || undefined) => {
    result.textContent = '';
    const reply = await ask({ type: 'model', name: name.value, baseUrl: url.value, ...(secret === undefined ? {} : { key: secret }) });
    if (reply.ok) {
      refresh();
      toast(t.saved);
    }
    return reply.ok;
  };
  const test = el('button', { class: 'act', type: 'button', click: () => void (async () => {
    test.disabled = true;
    result.className = 'result';
    if (await store()) {
      result.textContent = t.testing;
      const reply = await sky.ask({ type: 'test' });
      result.className = `result ${reply.ok ? 'good' : 'bad'}`;
      result.textContent = reply.ok ? fill(t.works, { detail: reply.detail ?? '' }) : reply.detail;
    } else result.textContent = '';
    test.disabled = false;
  })() }, t.test);
  const credentials = field(t.key, key);
  hint.id = 'key-hint';
  key.setAttribute('aria-describedby', hint.id);
  credentials.append(hint);
  const connection = group(source, field(t.modelName, name), field(t.baseUrl, url), credentials,
    el('div', { class: 'actions' }, el('button', { class: 'act main', type: 'button', click: () => void store() }, t.save), test, remove), result);
  connection.addEventListener('input', () => { result.textContent = ''; });
  return section('model', connection, group(
    choices(t.modelSpeed, 'speed', [['default', t.default], ['fastest', t.fastest]], state.speed, speed => void save({ speed })), el('small', {}, t.fastestNote)));
}

/** Electron's names for the pressed keys, once a real shortcut is complete. */
function accelerator(event: KeyboardEvent) {
  const parts = [event.ctrlKey && 'Control', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Super'].filter(Boolean);
  const { code } = event;
  const key = /^Key([A-Z])$/.exec(code)?.[1] ?? /^Digit(\d)$/.exec(code)?.[1] ?? (/^F\d+$/.test(code) ? code : code === 'Space' ? 'Space' : undefined);
  return key && (parts.length || /^F\d/.test(key)) ? [...parts, key].join('+') : undefined;
}

function shortcutField() {
  const button = el('button', { type: 'button', class: 'keys' }, state.shortcut);
  const end = () => {
    button.classList.remove('recording');
    button.textContent = state.shortcut;
  };
  button.addEventListener('click', () => {
    button.classList.add('recording');
    button.textContent = t.press;
  });
  button.addEventListener('blur', end);
  button.addEventListener('keydown', event => {
    if (!button.classList.contains('recording')) return;
    event.preventDefault();
    if (event.key === 'Escape') return end();
    const shortcut = accelerator(event);
    if (shortcut) void save({ shortcut }).then(end);
  });
  return field(t.shortcut, button);
}

async function microphones(select: HTMLSelectElement) {
  const devices = (await navigator.mediaDevices.enumerateDevices().catch(() => [])).filter(d => d.kind === 'audioinput' && !['default', 'communications'].includes(d.deviceId) && d.label);
  for (const { deviceId, label } of devices) select.append(el('option', { value: deviceId, selected: deviceId === state.microphone }, label));
}

function noteSection() {
  const sample = el('span', { class: 'sample' }, t.sample);
  const { note } = state;
  const paint = () => Object.assign(sample.style, { background: note.background, color: note.text });
  const color = (label: string, key: keyof Preferences['note']) => {
    const input = el('input', { type: 'color', value: note[key] });
    input.addEventListener('input', () => {
      note[key] = input.value;
      paint();
    });
    input.addEventListener('change', () => void save({ note }));
    return el('label', {}, input, label);
  };
  paint();
  return group(el('h2', {}, t.notes), el('div', { class: 'colors' }, color(t.background, 'background'), color(t.text, 'text'), sample));
}

function memoryField() {
  const enabled = el('input', { id: 'learn-routes', type: 'checkbox', disabled: true });
  const summary = el('summary');
  const rows = el('div', { class: 'routes' });
  const count = el('strong', {}, '–');
  const uses = el('strong', {}, '–');
  const stats = el('div', { class: 'stats' }, el('div', {}, count, t.paths), el('div', {}, uses, t.uses));
  const empty = el('div', { class: 'empty', hidden: true }, el('h2', {}, t.empty), el('small', {}, t.emptyHint));
  const note = el('small');
  const details = el('details', { hidden: true }, summary, rows);
  const heading = el('summary');
  const methods = el('div', { class: 'routes' });
  const history = el('details', { hidden: true, id: 'method-history' }, heading, methods);
  let revision = 0;
  const update = async (action: Extract<ToMain, {type:'memory'}>['action'], id?: number) => {
    const call = ++revision;
    const reply = await ask({ type: 'memory', action, id });
    if (call !== revision) return;
    if (!reply.ok || !reply.memory) {
      if (action === 'on' || action === 'off') enabled.checked = !enabled.checked;
      return;
    }
    const memory = reply.memory;
    enabled.disabled = false;
    enabled.checked = memory.enabled;
    note.textContent = memory.enabled ? t.learnHint : t.offHint;
    count.textContent = String(memory.routes.length);
    uses.textContent = String(memory.routes.reduce((sum, route) => sum + route.uses, 0));
    empty.hidden = memory.routes.length > 0;
    details.hidden = !memory.routes.length;
    summary.textContent = fill(t.routes, { count: String(memory.routes.length) });
    rows.replaceChildren(...memory.routes.map(route => {
      const name = route.app + ' · #' + route.id;
      const stats = fill(t.routeStats, { steps: String(route.steps), uses: String(route.uses) });
      const forget = el('button', { type: 'button', class: 'act', 'aria-label': t.removeRoute + ' ' + name,
        click: () => void update('forget', route.id) }, t.removeRoute);
      return el('div', { class: 'route' }, el('div', {}, name, el('small', {}, route.failures ? t.retired : stats)), forget);
    }));
    history.hidden = !memory.methods.length;
    heading.textContent = fill(t.methods, { count: String(memory.methods.length) });
    methods.replaceChildren(...memory.methods.map(row => {
      const name = row.app + ' · ' + t[row.method] + ' · #' + row.id;
      const result = fill(t.methodStats, { successes: String(row.successes), failures: String(row.failures) });
      const forget = el('button', { type: 'button', class: 'act', 'aria-label': t.removeRoute + ' ' + name,
        click: () => void update('forget-method', row.id) }, t.removeRoute);
      return el('div', { class: 'method' }, el('div', {}, name, el('small', {}, result)), forget);
    }));
    if (action === 'forget-method') {
      (history.hidden ? enabled : heading).focus();
      toast(t.removedMethod);
    } else if (action === 'forget') {
      (details.hidden ? enabled : summary).focus();
      toast(t.forgotten);
    } else if (action !== 'list') toast(t.saved);
  };
  enabled.addEventListener('change', () => void update(enabled.checked ? 'on' : 'off'));
  const field = group(el('label', { class: 'switch' }, t.learning, enabled), note, stats, details, history, empty);
  void update('list');
  window.onfocus = () => { if (field.isConnected) void update('list'); };
  return field;
}

function render() {
  const instructions = el('textarea', { placeholder: t.instructionsHint, maxlength: '8000' });
  instructions.value = state.instructions;
  instructions.addEventListener('change', () => void save({ instructions: instructions.value }));
  const select = el('select', {}, el('option', { value: '' }, t.systemMic));
  select.addEventListener('change', () => void save({ microphone: select.value }));
  void microphones(select);
  const start = el('input', { type: 'checkbox', checked: state.startWithWindows });
  start.addEventListener('change', () => void save({ startWithWindows: start.checked }));
  const background = el('input', { id: 'window-input', type: 'checkbox', checked: state.background, 'aria-describedby': 'window-input-hint' });
  background.addEventListener('change', () => void save({ background: background.checked }));
  const log = el('input', { id: 'keep-log', type: 'checkbox', checked: state.log, 'aria-describedby': 'keep-log-hint' });
  log.addEventListener('change', () => void save({ log: log.checked }));
  find('form', HTMLElement).replaceChildren(
    modelSection(),
    section('work', group(choices(t.actionSpeed, 'pace', [['deliberate', t.deliberate], ['balanced', t.balanced], ['fast', t.fast]], state.pace, pace => void save({ pace })),
      el('div', { class: 'field' }, el('label', { class: 'switch' }, t.quiet, background), el('small', { id: 'window-input-hint' }, t.quietNote))),
      group(field(t.instructions, instructions))),
    section('memory', memoryField()),
    section('general', group(el('h2', {}, t.open), shortcutField(), el('label', { class: 'switch' }, t.startWithWindows, start)),
      group(el('h2', {}, t.voice), field(t.microphone, select, t.voiceNote)), noteSection(),
      group(el('h2', {}, t.diagnostics), el('label', { class: 'switch' }, t.log, log), el('small', { id: 'keep-log-hint' }, t.logNote))),
  );
  selectPage(current);
}

void ask({ type: 'load' }).then(() => {
  t = /^zh/i.test(state.locale) ? zh : en;
  document.documentElement.lang = state.locale;
  document.title = `SkyPilot · ${t.settings}`;
  find('version', HTMLElement).textContent = fill(t.version, { version: state.version });
  for (const button of document.querySelectorAll<HTMLButtonElement>('nav button')) {
    const page = button.getAttribute('aria-controls') as Page;
    button.querySelector('span')!.textContent = t[page];
    button.addEventListener('click', () => selectPage(page));
  }
  render();
});
