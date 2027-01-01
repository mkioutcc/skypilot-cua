import { efforts } from '../effort.js';
import { historyBudgetNames, historyBudgets } from '../history.js';
import type { ContextBudget, Preferences, SpeechEngine } from '../preferences.js';
import { find } from './bridge.js';
import type { SettingsState, ToMain } from './messages.js';

const zh = {
  settings: '設定', general: '一般', memory: '操作記憶', autoSave: '變更會自動儲存', connection: '模型連線',
  empty: '還沒有記住的路徑', emptyHint: '在同一個背景視窗切換分頁或選取樹狀項目，確認成功後才能記住。一般點擊、繪圖和終端指令不會記錄。',
  offHint: '開啟後才會學習和重用路徑與操作方式。關閉後保留既有記錄。', uses: '路徑重用次數', paths: '已記住的路徑', savedMethods: '已記住的操作方式',
  model: '模型', modelName: '模型名稱', baseUrl: 'API 網址', key: 'API 金鑰', keySaved: '已加密儲存。留空表示不變更。', keyInherit: '留空則使用 Windows 環境變數。金鑰只會加密存在這台電腦。',
  inherited: '環境變數提供的預設值：{name}（{host}）', none: '尚未設定模型。', save: '儲存', forget: '移除金鑰', test: '儲存並測試連線', testing: '測試中…', works: '連線正常，回應 {detail}',
  contextBudget: '上下文壓縮門檻', single: '單次獨立（每次不沿用舊對話）', compact: '精簡（{kb} KB / {messages} 則）', standard: '標準（{kb} KB / {messages} 則）', extended: '長記憶（{kb} KB / {messages} 則）',
  contextNote: '對話超過門檻時，較早的內容會在這台電腦上整理成摘要。門檻越高，記得的細節越多，每次送出的內容也越多。',
  cacheRetention: '快取保留', extended24h: '長效 24 小時',
  cacheNote: '長效會送出 prompt_cache_retention = "24h"，讓服務保留重複內容較久。透過 HTTP 連線時，服務若拒絕會自動略過。',
  transport: '傳輸方式', auto: '自動偵測 WebSocket', http: '僅 HTTP', websocket: '優先 WebSocket',
  apiHint: '預設使用 Responses。若使用 Chat Completions，網址請以 /chat/completions 結尾。',
  chatHint: '這個網址使用 Chat Completions，透過 HTTP 串流回覆。',
  modelSpeed: '模型速度', default: '預設', fastest: '最快', fastestNote: '送出 service_tier = "priority"（優先處理，費用可能較高）。',
  effort: '思考層級', automatic: '自動', automaticNote: '不送出 reasoning.effort，由模型服務決定思考層級。',
  adaptive: '動態調整', adaptiveNote: '規劃與更正用 high。模型可為下一步指定 low、medium 或 high，服務須支援這三種層級。',
  inheritedEffort: '沿用環境變數，送出 reasoning.effort = "{value}"。', effortNote: '送出 reasoning.effort = "{value}"。支援的層級依模型而異。',
  reload: '重新載入', loading: '正在讀取模型清單…', manual: '手動輸入…', customModel: '自訂模型 ID', useDefault: '沿用環境變數 · {name}',
  loadHint: '填好 API 網址和金鑰後，按「重新載入」取得清單。', chooseModel: '請選擇模型或輸入模型 ID。',
  emptyList: '服務沒有列出模型，請手動輸入。', listError: '無法取得模型清單（{reason}）。可手動輸入模型 ID。',
  visualMarks: '截圖顯示控制項編號（Set-of-Mark）', visualMarksNote: '在送給模型的視窗截圖上標出控制項編號，提高小按鈕點擊準確度。使用原生像素定位模型時可關閉。',
  work: '操作', actionSpeed: '動作速度', deliberate: '從容', balanced: '平衡', fast: '快速', quiet: '自動選擇視窗操作方式', quietNote: '打字或點擊遠端畫面時直接使用前景，直到任務結束。可辨識的按鈕能在背景操作。關閉後，手動任務改用整個桌面。', instructions: '自訂指示', instructionsHint: '例如：寄信一律用 Outlook。',
  learning: '記住導覽路徑與操作方式', routes: '導覽路徑（{count}）', removeRoute: '忘記',
  learnHint: '依各程式的驗證結果選擇操作方式，並重用已確認的路徑。記錄只存在本機，不含畫面、輸入內容或指令原文。',
  methods: '各程式的操作方式（{count}）', element: '直接操作元件', point: '定位點選', capture: '快照定位', live: '即時畫面定位',
  methodStats: '已確認 {successes} 次 · 連續未生效 {failures} 次', removedMethod: '已忘記這項操作記錄',
  routeStats: '{steps} 步 · 已重用 {uses} 次', retired: '已停用，等待重新學習', forgotten: '已忘記這組步驟',
  open: '開啟與停止', shortcut: '快捷鍵', press: '請按下新的組合鍵…', startWithWindows: '登入 Windows 時在背景啟動',
  pushToTalk: '按住說話快捷鍵', off: '已停用', pttHint: '按住說話，放開送出。建議用單一功能鍵（預設 F8）。按 Delete 停用。',
  voice: '語音', microphone: '麥克風', systemMic: '系統預設', engine: '辨識引擎', light: '輕量本機', accurate: '高精準本機', cloud: '雲端 API',
  downloaded: '已下載', firstUse: '首次使用時下載', speechSave: '雲端語音需按「儲存」才會套用',
  lightHint: 'SenseVoice-Small + Silero VAD（約 229 MB，{status}）。適用所有 Windows 電腦，錄音不離開本機。',
  accurateHint: 'Qwen3-ASR 0.6B + Silero VAD（約 942 MB，{status}）。支援視窗熱詞，中英混合辨識更準確。建議使用 16 GB 以上記憶體。',
  lowMemory: '這台電腦有 {gb} GB 記憶體，建議選擇「輕量本機」或「雲端 API」。',
  cloudHint: '錄音與最近使用的程式名稱會傳送至你設定的 API 服務，不需下載本機模型。預設沿用「模型連線」。',
  speechModel: '雲端語音模型', enterSpeech: '請輸入雲端語音模型名稱。', testSpeech: '測試語音連線',
  customSpeech: '自訂語音 API 網址與金鑰', separateKey: '使用不同網址時，請提供該服務的金鑰。',
  diagnostics: '診斷', log: '記錄操作 log', logNote: '只在這台電腦記錄程式名稱、動作與輸入方式、終端讀回狀態、耗時和重問原因，不含輸入文字、視窗標題和截圖。檔案在使用者資料夾的 .skypilot\\logs。',
  notes: '螢幕註記', background: '背景', text: '文字', sample: '看這裡', saved: '已儲存', version: '版本 {version}',
};
const en: typeof zh = {
  settings: 'Settings', general: 'General', memory: 'Memory', autoSave: 'Changes save automatically', connection: 'Model connection',
  empty: 'No saved routes yet', emptyHint: 'SkyPilot learns verified tab or tree selections in a single background window. It never records ordinary clicks, drawings or terminal commands.',
  offHint: 'Turn this on to learn and reuse routes and methods. Turning it off keeps existing records.', uses: 'Route reuses', paths: 'Saved routes', savedMethods: 'Saved methods',
  model: 'Model', modelName: 'Model name', baseUrl: 'API address', key: 'API key', keySaved: 'Stored encrypted. Leave empty to keep it.', keyInherit: 'Leave empty to use the Windows environment variables. The key is only stored encrypted on this computer.',
  inherited: 'Environment defaults: {name} ({host})', none: 'No model is set up yet.', save: 'Save', forget: 'Remove key', test: 'Save and test', testing: 'Testing…', works: 'Connected in {detail}',
  contextBudget: 'Context compaction threshold', single: 'Single task (no cross-task memory)', compact: 'Compact ({kb} KB / {messages} messages)', standard: 'Standard ({kb} KB / {messages} messages)', extended: 'Extended ({kb} KB / {messages} messages)',
  contextNote: 'Past this threshold, older turns are summarized on this computer. A higher threshold keeps more detail but sends more with each request.',
  cacheRetention: 'Prompt cache retention', extended24h: 'Extended 24h',
  cacheNote: 'Extended sends prompt_cache_retention = "24h" so the service keeps repeated content longer. Over HTTP it is dropped automatically if the service rejects it.',
  transport: 'Transport', auto: 'Detect WebSocket', http: 'HTTP only', websocket: 'Prefer WebSocket',
  apiHint: 'Defaults to Responses. For Chat Completions, enter the full address ending in /chat/completions.',
  chatHint: 'This address uses Chat Completions with HTTP streaming.',
  modelSpeed: 'Model speed', default: 'Default', fastest: 'Fastest', fastestNote: 'Sends service_tier = "priority" for priority processing. This may cost more.',
  effort: 'Reasoning effort', automatic: 'Automatic', automaticNote: 'Omits reasoning.effort so the service decides how much to reason.',
  adaptive: 'Adaptive', adaptiveNote: 'Planning and corrections use high. The model can choose low, medium or high for the next step. Your provider must support all three.',
  inheritedEffort: 'Sends reasoning.effort = "{value}" from the environment.', effortNote: 'Sends reasoning.effort = "{value}". Supported levels vary by model.',
  reload: 'Reload', loading: 'Loading models…', manual: 'Enter manually…', customModel: 'Custom model ID', useDefault: 'Environment · {name}',
  loadHint: 'Enter the API address and key, then select Reload.', chooseModel: 'Select a model or enter its ID.',
  emptyList: 'No models listed. Enter a model ID manually.', listError: 'Could not load models ({reason}). You can enter a model ID manually.',
  visualMarks: 'Show control numbers on screenshots (Set-of-Mark)', visualMarksNote: 'Overlays numbered badges on window screenshots to improve small-target click accuracy. Turn off for native pixel-grounding models.',
  work: 'Actions', actionSpeed: 'Action speed', deliberate: 'Deliberate', balanced: 'Balanced', fast: 'Fast', quiet: 'Choose how to operate each window automatically', quietNote: 'Typing and remote clicks use the foreground until the task ends. Recognized buttons can work in the background. Turn off to use the whole desktop for manual tasks.', instructions: 'Custom instructions', instructionsHint: 'For example: Always use Outlook for email.',
  learning: 'Remember routes and action methods', routes: 'Saved routes ({count})', removeRoute: 'Forget',
  learnHint: 'Choose methods by their results in each app and reuse verified routes. Records stay on this computer without screenshots, typed values or request text.',
  methods: 'Methods by app ({count})', element: 'Direct control', point: 'Point click', capture: 'Snapshot', live: 'Live view',
  methodStats: '{successes} verified · {failures} consecutive misses', removedMethod: 'Method history removed',
  routeStats: 'Steps: {steps} · Reuses: {uses}', retired: 'Paused until learned again', forgotten: 'Route removed',
  open: 'Open and stop', shortcut: 'Keyboard shortcut', press: 'Press the new shortcut…', startWithWindows: 'Start in the background when you sign in',
  pushToTalk: 'Push-to-talk shortcut', off: 'Off', pttHint: 'Hold to talk, release to send. Use a single function key (default: F8). Press Backspace or Delete to turn off.',
  voice: 'Voice', microphone: 'Microphone', systemMic: 'System default', engine: 'Recognition engine', light: 'Light local', accurate: 'Accurate local', cloud: 'Cloud API',
  downloaded: 'downloaded', firstUse: 'downloads on first use', speechSave: 'Select Save to apply cloud speech settings',
  lightHint: 'SenseVoice-Small + Silero VAD (about 229 MB, {status}). Works on all Windows PCs. Audio stays on this computer.',
  accurateHint: 'Qwen3-ASR 0.6B + Silero VAD (about 942 MB, {status}). Uses app names as hints for mixed Chinese and English. Recommended for PCs with 16 GB of RAM or more.',
  lowMemory: 'This PC has {gb} GB of RAM. Try Light local or Cloud API instead.',
  cloudHint: 'Sends audio and recent app names to your API service. Uses your model connection by default. No local download.',
  speechModel: 'Cloud speech model', enterSpeech: 'Enter a cloud speech model name.', testSpeech: 'Test speech connection',
  customSpeech: 'Custom speech API address and key', separateKey: 'Enter a separate key if you use a different address.',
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
    ...(id === 'model' ? [] : [el('small', {}, id === 'general' ? t.speechSave : t.autoSave)])), ...children);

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

function speedSettings(isChat: () => boolean) {
  const select = el('select', { id: 'effort', name: 'effort', 'aria-describedby': 'effort-note' },
    ...efforts.map(value => el('option', { value }, value === 'adaptive' ? t.adaptive : value || t.automatic)));
  const note = el('small', { id: 'effort-note', role: 'status' });
  select.value = state.effort;
  let speed = state.speed;
  const update = () => {
    const inherited = !state.model.hasKey && state.model.inherited?.effort;
    const effort = (select.value || inherited) === 'adaptive' ? t.adaptiveNote : select.value ? fill(t.effortNote, { value: select.value }) :
      inherited ? fill(t.inheritedEffort, { value: inherited }) : t.automaticNote;
    const detail = speed === 'fastest' ? effort + '\n' + t.fastestNote : effort;
    note.textContent = isChat() ? detail.replace('reasoning.effort', 'reasoning_effort') : detail;
  };
  const mode = choices(t.modelSpeed, 'speed', [['default', t.default], ['fastest', t.fastest]], speed, value => {
    speed = value;
    update();
    void save({ speed });
  });
  select.addEventListener('change', () => {
    update();
    void save({ effort: efforts[select.selectedIndex]! });
  });
  update();
  return { element: group(el('div', { class: 'model-speed' }, mode, field(t.effort, select)), note), update };
}

function modelSection(speechModels: HTMLDataListElement) {
  const { model } = state;
  const url = el('input', { value: model.baseUrl, placeholder: 'https://api.openai.com/v1', spellcheck: 'false', type: 'url' });
  const key = el('input', { type: 'password', autocomplete: 'off' });
  const address = field(t.baseUrl, url, t.apiHint);
  const isChat = () => url.value.trim() ? /\/chat\/completions\/*$/.test(url.value.trim()) :
    !state.model.hasKey && !key.value && !!state.model.inherited?.chat;
  const speed = speedSettings(isChat);
  const transport = choices<Preferences['transport']>(t.transport, 'transport',
    [['auto', t.auto], ['http', t.http], ['websocket', t.websocket]], state.transport, value => void save({ transport: value }));
  const budgets: [ContextBudget, string][] = [
    ['single', t.single],
    ...historyBudgetNames.map((name): [ContextBudget, string] => [name, fill(t[name], {
      kb: String(historyBudgets[name].maxBytes / 1024),
      messages: String(historyBudgets[name].maxMessages),
    })]),
  ];
  const budget = el('select', { id: 'context-budget', name: 'contextBudget', 'aria-describedby': 'context-budget-note' },
    ...budgets.map(([value, label]) => el('option', { value }, label)));
  budget.value = state.contextBudget;
  budget.addEventListener('change', () => void save({ contextBudget: budgets[budget.selectedIndex]![0] }));
  const contextField = field(t.contextBudget, budget);
  contextField.append(el('small', { id: 'context-budget-note' }, t.contextNote));
  const retention = choices<Preferences['cacheRetention']>(t.cacheRetention, 'cacheRetention',
    [['default', t.default], ['24h', t.extended24h]], state.cacheRetention, value => void save({ cacheRetention: value }));
  retention.setAttribute('aria-describedby', 'cache-retention-note');
  const cacheField = el('div', { class: 'field' }, retention, el('small', { id: 'cache-retention-note' }, t.cacheNote));
  const updateProtocol = () => {
    transport.hidden = cacheField.hidden = isChat();
    address.querySelector('small')!.textContent = isChat() ? t.chatHint : t.apiHint;
    speed.update();
  };
  const result = el('div', { class: 'result', role: 'status' });
  const hint = el('small', { id: 'key-hint' });
  const source = el('small', { class: 'source' });
  const remove = el('button', { class: 'act remove', type: 'button', click: () => void store('') }, t.forget);
  const refresh = () => {
    const { hasKey, inherited } = state.model;
    remove.hidden = !hasKey;
    key.value = '';
    key.placeholder = hasKey ? '••••••••••••' : '';
    hint.textContent = hasKey ? t.keySaved : t.keyInherit;
    source.hidden = hasKey;
    source.textContent = inherited ? fill(t.inherited, { name: inherited.name || '—', host: inherited.host }) : t.none;
    updateProtocol();
  };
  refresh();

  const picker = el('select', { id: 'model-name', name: 'model', 'aria-describedby': 'models-status' });
  const manual = el('option', { value: '' }, t.manual);
  const custom = el('input', { id: 'custom-model', maxlength: '180', spellcheck: 'false', autocomplete: 'off' });
  const customField = field(t.customModel, custom);
  const status = el('small', { id: 'models-status', role: 'status' });
  const reload = el('button', { type: 'button', class: 'act', click: () => void load() }, t.reload);
  const modelName = () => customField.hidden ? picker.value : custom.value.trim();
  const populate = (ids: string[], name: string, editing: boolean) => {
    const inherited = !state.model.hasKey && !key.value && state.model.inherited?.name;
    picker.replaceChildren();
    if (inherited) picker.append(el('option', { value: '' }, fill(t.useDefault, { name: inherited })));
    const candidates = ids.filter(id => /speech|whisper|transcrib|realtime|asr/i.test(id));
    const suggestions = new Set([...candidates, 'gpt-realtime-whisper', 'gpt-4o-mini-transcribe']);
    speechModels.replaceChildren(...Array.from(suggestions, value => el('option', { value })));
    if (name && !ids.includes(name)) ids.unshift(name);
    for (const id of ids) picker.append(el('option', { value: id }, id));
    picker.append(manual);
    picker.value = name;
    if (editing || (!name && !inherited)) manual.selected = true;
    customField.hidden = !manual.selected;
  };
  picker.addEventListener('change', () => {
    customField.hidden = !manual.selected;
    if (manual.selected) custom.focus();
  });
  let revision = 0;
  const load = async () => {
    const request = ++revision;
    reload.disabled = true;
    status.textContent = t.loading;
    const reply = await sky.ask({ type: 'models', baseUrl: url.value, key: key.value || undefined });
    if (request !== revision) return;
    reload.disabled = false;
    if (reply.ok && reply.models?.length) {
      populate(reply.models, modelName(), manual.selected);
      status.textContent = '';
    } else status.textContent = reply.ok ? t.emptyList : fill(t.listError, { reason: reply.detail });
  };
  const reset = (editing: boolean) => {
    ++revision;
    reload.disabled = false;
    status.textContent = t.loadHint;
    populate([], editing ? modelName() : state.model.name, editing && manual.selected);
    if (!editing && (state.model.hasKey || state.model.inherited)) void load();
  };
  reset(false);
  for (const input of [url, key]) input.addEventListener('input', () => { reset(true); updateProtocol(); });

  const store = async (secret = key.value || undefined) => {
    result.textContent = '';
    const name = modelName();
    if (secret !== '' && !name && (manual.selected || secret || state.model.hasKey)) {
      toast(t.chooseModel, true);
      custom.focus();
      return false;
    }
    const changed = secret !== undefined || url.value !== state.model.baseUrl;
    const reply = await ask({ type: 'model', name, baseUrl: secret === '' ? '' : url.value, key: secret });
    if (reply.ok) {
      refresh();
      url.value = state.model.baseUrl;
      if (changed || manual.selected) reset(false);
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
  key.setAttribute('aria-describedby', hint.id);
  credentials.append(hint);
  const models = field(t.modelName, picker);
  models.append(el('div', { class: 'picker-row' }, picker, reload), status);
  const connection = group(source, models, customField, address, credentials,
    el('div', { class: 'actions' }, el('button', { class: 'act main', type: 'button', click: () => void store() }, t.save), test, remove), result);
  connection.addEventListener('input', () => { result.textContent = ''; });
  speed.element.append(transport, contextField, cacheField);
  return section('model', connection, speed.element);
}

/** Electron's names for the pressed keys, once a real shortcut is complete. */
function accelerator(event: KeyboardEvent) {
  const parts = [event.ctrlKey && 'Control', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Super'].filter(Boolean);
  const { code } = event;
  const key = /^Key([A-Z])$/.exec(code)?.[1] ?? /^Digit(\d)$/.exec(code)?.[1] ?? (/^F\d+$/.test(code) ? code : code === 'Space' ? 'Space' : undefined);
  return key && (parts.length || /^F\d/.test(key)) ? [...parts, key].join('+') : undefined;
}

function shortcutField(name: 'shortcut' | 'pushToTalk') {
  const ptt = name === 'pushToTalk';
  const button = el('button', { id: name, type: 'button', class: 'keys' }, state[name] || t.off);
  const end = () => {
    button.classList.remove('recording');
    button.textContent = state[name] || t.off;
  };
  button.addEventListener('click', () => {
    button.classList.add('recording');
    button.textContent = t.press;
  });
  button.addEventListener('blur', end);
  button.addEventListener('keydown', event => {
    if (!button.classList.contains('recording') || event.key === 'Tab') return;
    event.preventDefault();
    if (event.key === 'Escape') return end();
    const key = ptt && (event.key === 'Backspace' || event.key === 'Delete') ? '' : accelerator(event);
    if (key !== undefined && !event.repeat) void save({ [name]: key }).then(end);
  });
  return field(t[name], button, ptt ? t.pttHint : '');
}

async function microphones(select: HTMLSelectElement) {
  const devices = (await navigator.mediaDevices.enumerateDevices().catch(() => [])).filter(d => d.kind === 'audioinput' && !['default', 'communications'].includes(d.deviceId) && d.label);
  for (const { deviceId, label } of devices) select.append(el('option', { value: deviceId, selected: deviceId === state.microphone }, label));
}

function speechSettings(models: HTMLDataListElement) {
  const { speech } = state;
  const hint = el('small', { id: 'speech-hint', role: 'status' });
  const warning = el('small', { class: 'bad' }, fill(t.lowMemory, { gb: String(state.totalMemoryGb) }));
  const model = el('input', { id: 'speech-model', list: models.id, value: speech.cloudModel, maxlength: '180',
    placeholder: 'gpt-4o-mini-transcribe / gpt-realtime-whisper', spellcheck: 'false', autocomplete: 'off' });
  const url = el('input', { id: 'speech-url', type: 'url', value: speech.cloudBaseUrl, maxlength: '500',
    placeholder: 'https://api.openai.com/v1', spellcheck: 'false' });
  const key = el('input', { id: 'speech-key', type: 'password', autocomplete: 'off', 'aria-describedby': 'speech-key-hint' });
  const keyHint = el('small', { id: 'speech-key-hint' });
  const remove = el('button', { class: 'act remove', type: 'button', click: () => void submit('remove') }, t.forget);
  const save = el('button', { class: 'act main', type: 'button', click: () => void submit('save') }, t.save);
  const test = el('button', { class: 'act', type: 'button', click: () => void submit('test') }, t.testSpeech);
  const result = el('div', { class: 'result', role: 'status' });
  const details = el('details', { open: !!speech.cloudBaseUrl || speech.hasCloudKey }, el('summary', {}, t.customSpeech),
    field(t.baseUrl, url), field(t.key, key), el('div', { class: 'actions' }, keyHint, remove));
  const cloud = el('div', { class: 'cloud' }, field(t.speechModel, model), models, details,
    el('div', { class: 'actions' }, save, test), result);
  let engine = speech.engine;
  const picker = choices<SpeechEngine>(t.engine, 'speech-engine', [['light', t.light], ['accurate', t.accurate], ['cloud', t.cloud]], engine, value => {
    engine = value;
    show();
    if (engine !== 'cloud') void submit('local');
  });
  picker.setAttribute('aria-describedby', hint.id);
  const show = () => {
    result.textContent = '';
    cloud.hidden = engine !== 'cloud';
    warning.hidden = engine !== 'accurate' || state.totalMemoryGb >= 12;
    hint.textContent = engine === 'cloud' ? t.cloudHint : fill(engine === 'light' ? t.lightHint : t.accurateHint,
      { status: state.speech.downloaded[engine] ? t.downloaded : t.firstUse });
    remove.hidden = !state.speech.hasCloudKey;
    key.placeholder = remove.hidden ? '' : '••••••••••••';
    keyHint.textContent = remove.hidden ? t.separateKey : t.keySaved;
  };
  const submit = async (action: 'save' | 'remove' | 'test' | 'local') => {
    const saved = state.speech;
    const draft = action === 'local' || action === 'remove'
      ? { cloudModel: saved.cloudModel, cloudBaseUrl: saved.cloudBaseUrl, cloudKey: action === 'remove' ? '' : undefined }
      : { cloudModel: model.value.trim(), cloudBaseUrl: url.value.trim(), cloudKey: key.value.trim() || undefined };
    if (!draft.cloudModel && (action === 'save' || action === 'test')) {
      result.className = 'result bad';
      result.textContent = t.enterSpeech;
      model.focus();
      return;
    }
    const testing = action === 'test';
    result.className = 'result';
    result.textContent = testing ? t.testing : '';
    const selection = picker.querySelector('input:focus');
    picker.disabled = true;
    save.disabled = test.disabled = remove.disabled = true;
    model.readOnly = url.readOnly = key.readOnly = true;
    const reply = await sky.ask(testing ? { type: 'test-speech', ...draft } :
      { type: 'speech', engine: action === 'remove' ? saved.engine : engine, ...draft });
    picker.disabled = save.disabled = test.disabled = remove.disabled = false;
    model.readOnly = url.readOnly = key.readOnly = false;
    if (selection instanceof HTMLInputElement && document.activeElement === document.body) selection.focus({ preventScroll: true });
    if (reply.ok && reply.state) {
      state = reply.state;
      if (action !== 'local') {
        url.value = state.speech.cloudBaseUrl;
        key.value = '';
      }
      show();
    }
    if (action === 'local') {
      if (!reply.ok) render();
      toast(reply.ok ? t.saved : reply.detail, !reply.ok);
    } else {
      result.className = 'result ' + (reply.ok ? 'good' : 'bad');
      result.textContent = !reply.ok ? reply.detail : testing ? fill(t.works, { detail: reply.detail ?? '' }) : t.saved;
    }
  };
  cloud.addEventListener('input', () => { result.textContent = ''; });
  show();
  return [picker, hint, warning, cloud];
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
  const saved = el('strong', {}, '–');
  const stats = el('div', { class: 'stats' }, el('div', {}, count, t.paths), el('div', {}, uses, t.uses), el('div', {}, saved, t.savedMethods));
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
    saved.textContent = String(memory.methods.length);
    empty.hidden = memory.routes.length > 0 || memory.methods.length > 0;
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
  const marks = el('input', { id: 'visual-marks', type: 'checkbox', role: 'switch', checked: state.visualMarks, 'aria-describedby': 'visual-marks-hint' });
  marks.addEventListener('change', () => void save({ visualMarks: marks.checked }));
  const log = el('input', { id: 'keep-log', type: 'checkbox', checked: state.log, 'aria-describedby': 'keep-log-hint' });
  log.addEventListener('change', () => void save({ log: log.checked }));
  const speechModels = el('datalist', { id: 'speech-models' });
  find('form', HTMLElement).replaceChildren(
    modelSection(speechModels),
    section('work', group(choices(t.actionSpeed, 'pace', [['deliberate', t.deliberate], ['balanced', t.balanced], ['fast', t.fast]], state.pace, pace => void save({ pace })),
      el('div', { class: 'field' }, el('label', { class: 'switch' }, t.quiet, background), el('small', { id: 'window-input-hint' }, t.quietNote)),
      el('div', { class: 'field' }, el('label', { class: 'switch' }, t.visualMarks, marks), el('small', { id: 'visual-marks-hint' }, t.visualMarksNote))),
      group(field(t.instructions, instructions))),
    section('memory', memoryField()),
    section('general', group(el('h2', {}, t.open), shortcutField('shortcut'), el('label', { class: 'switch' }, t.startWithWindows, start)),
      group(el('h2', {}, t.voice), ...speechSettings(speechModels), field(t.microphone, select), shortcutField('pushToTalk')), noteSection(),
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
