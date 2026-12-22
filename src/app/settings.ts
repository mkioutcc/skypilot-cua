import type { Preferences } from '../preferences.js';
import { find } from './bridge.js';
import type { SettingsState, ToMain } from './messages.js';

const zh = {
  model: '模型', modelName: '模型名稱', baseUrl: 'API 網址', key: 'API 金鑰', keySaved: '已加密儲存。留空表示不變更。', keyInherit: '留空則使用 Windows 環境變數。金鑰只會加密存在這台電腦。',
  inherited: '目前使用環境變數：{name}（{host}）', none: '尚未設定模型。', save: '儲存', forget: '移除金鑰', test: '測試連線', testing: '測試中…', works: '連線正常，回應 {detail}',
  modelSpeed: '模型速度', default: '預設', fastest: '最快', fastestNote: '「最快」會要求優先處理並減少思考，費用通常較高。',
  work: '操作', actionSpeed: '動作速度', deliberate: '從容', balanced: '平衡', fast: '快速', quiet: '手動任務預設在背景執行', quietNote: '背景任務不會自動接管滑鼠或鍵盤。在懸浮列點「背景」可改用前景執行下一項任務。AI 委派的任務另行指定模式。', instructions: '自訂指示', instructionsHint: '例如：寄信一律用 Outlook。',
  open: '開啟與停止', shortcut: '快捷鍵', press: '請按下新的組合鍵…', startWithWindows: '登入 Windows 時在背景啟動',
  voice: '語音', microphone: '麥克風', systemMic: '系統預設', voiceNote: '語音在這台電腦上辨識，聲音不會上傳。首次使用需下載約 237 MB。',
  notes: '螢幕註記', background: '背景', text: '文字', sample: '看這裡', saved: '已儲存', version: '版本 {version}',
};
const en: typeof zh = {
  model: 'Model', modelName: 'Model name', baseUrl: 'API address', key: 'API key', keySaved: 'Stored encrypted. Leave empty to keep it.', keyInherit: 'Leave empty to use the Windows environment variables. The key is only stored encrypted on this computer.',
  inherited: 'From environment variables: {name} ({host})', none: 'No model is set up yet.', save: 'Save', forget: 'Remove key', test: 'Test connection', testing: 'Testing…', works: 'Connected, answered in {detail}',
  modelSpeed: 'Model speed', default: 'Default', fastest: 'Fastest', fastestNote: 'Fastest asks for priority processing and less thinking. It usually costs more.',
  work: 'Actions', actionSpeed: 'Action speed', deliberate: 'Deliberate', balanced: 'Balanced', fast: 'Fast', quiet: 'Run manual tasks in the background by default', quietNote: 'Background tasks never take the pointer or keyboard. Click the mode on the bar to change it for the next task. Delegating agents choose their own mode.', instructions: 'Custom instructions', instructionsHint: 'For example: Always use Outlook for email.',
  open: 'Open and stop', shortcut: 'Keyboard shortcut', press: 'Press the new shortcut…', startWithWindows: 'Start in the background when you sign in',
  voice: 'Voice', microphone: 'Microphone', systemMic: 'System default', voiceNote: 'Speech is recognized on this computer and never uploaded. The first use downloads about 237 MB.',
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
  return el('div', { class: 'field' }, el('label', { for: control.id }, label), control, ...(note ? [el('small', {}, note)] : []));
}
function choices<T extends string>(legend: string, name: string, options: [T, string][], current: T, pick: (value: T) => void) {
  return el('fieldset', {}, el('legend', {}, legend), el('div', { class: 'choices' }, ...options.map(([value, label]) =>
    el('label', {}, el('input', { type: 'radio', name, value, checked: value === current, change: () => pick(value) }), label))));
}
const section = (title: string, ...children: (Node | string)[]) => el('section', {}, el('h2', {}, title), ...children);

function modelSection() {
  const { model } = state;
  const name = el('input', { value: model.name, placeholder: model.inherited?.name ?? 'gpt-6.1-terra', spellcheck: 'false' });
  const url = el('input', { value: model.baseUrl, placeholder: 'https://api.openai.com/v1', spellcheck: 'false', type: 'url' });
  const key = el('input', { type: 'password', autocomplete: 'off', placeholder: model.hasKey ? '••••••••••••' : '' });
  const result = el('span', { class: 'result', role: 'status' });
  const store = async (secret = key.value || undefined) => {
    const reply = await ask({ type: 'model', name: name.value, baseUrl: url.value, ...(secret === undefined ? {} : { key: secret }) });
    if (reply.ok) toast(t.saved);
    return reply.ok;
  };
  const test = el('button', { class: 'act', type: 'button', click: () => void (async () => {
    test.disabled = true;
    result.className = 'result';
    result.textContent = t.testing;
    if (await store()) {
      const reply = await sky.ask({ type: 'test' });
      result.className = `result ${reply.ok ? 'good' : 'bad'}`;
      result.textContent = reply.ok ? fill(t.works, { detail: reply.detail ?? '' }) : reply.detail;
    } else result.textContent = '';
    test.disabled = false;
  })() }, t.test);
  const source = model.hasKey ? [] : [el('small', {}, model.inherited ? fill(t.inherited, model.inherited) : t.none)];
  return section(t.model, ...source, field(t.modelName, name), field(t.baseUrl, url), field(t.key, key, model.hasKey ? t.keySaved : t.keyInherit),
    el('div', { class: 'actions' }, el('button', { class: 'act main', type: 'button', click: () => void store().then(ok => { if (ok) render(); }) }, t.save), test,
      ...(model.hasKey ? [el('button', { class: 'act', type: 'button', click: () => void store('').then(render) }, t.forget)] : []), result),
    choices(t.modelSpeed, 'speed', [['default', t.default], ['fastest', t.fastest]], state.speed, speed => void save({ speed })), el('small', {}, t.fastestNote));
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
  return section(t.notes, el('div', { class: 'colors' }, color(t.background, 'background'), color(t.text, 'text'), sample));
}

function render() {
  const instructions = el('textarea', { placeholder: t.instructionsHint });
  instructions.value = state.instructions;
  instructions.addEventListener('change', () => void save({ instructions: instructions.value }));
  const select = el('select', {}, el('option', { value: '' }, t.systemMic));
  select.addEventListener('change', () => void save({ microphone: select.value }));
  void microphones(select);
  const start = el('input', { type: 'checkbox', checked: state.startWithWindows });
  start.addEventListener('change', () => void save({ startWithWindows: start.checked }));
  const background = el('input', { type: 'checkbox', checked: state.background });
  background.addEventListener('change', () => void save({ background: background.checked }));
  find('form', HTMLElement).replaceChildren(
    modelSection(),
    section(t.work, choices(t.actionSpeed, 'pace', [['deliberate', t.deliberate], ['balanced', t.balanced], ['fast', t.fast]], state.pace, pace => void save({ pace })),
      el('div', { class: 'field' }, el('label', { class: 'switch' }, t.quiet, background), el('small', {}, t.quietNote)), field(t.instructions, instructions)),
    section(t.open, shortcutField(), el('label', { class: 'switch' }, t.startWithWindows, start)),
    section(t.voice, field(t.microphone, select, t.voiceNote)),
    noteSection(),
    el('small', {}, fill(t.version, { version: state.version })),
  );
}

void ask({ type: 'load' }).then(() => {
  t = /^zh/i.test(state.locale) ? zh : en;
  document.documentElement.lang = state.locale;
  render();
});
