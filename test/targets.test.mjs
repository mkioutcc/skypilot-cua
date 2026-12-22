import test from 'node:test';
import assert from 'node:assert/strict';
import { namedApps, pickWindow, wantsNew } from '../dist/targets.js';

const open = (id, name, title, z = id, minimized = false) => ({ pid: id * 10, window_id: id, app_name: name, title, is_on_screen: true, minimized, z_index: z });
const windows = [
  open(22, 'EXCEL.EXE', '月報.xlsx - Excel'), open(13, 'Notepad.exe', '未命名 - 記事本'), open(9, 'CalculatorApp.exe', '小算盤'),
  open(45, 'Code.exe', 'Edit'), open(29, 'WINWORD.EXE', 'Memo'), open(30, 'msedge.exe', 'News'),
];
const apps = goal => namedApps(goal, windows).map(a => a.app);
const pick = (app, goal = '', list = windows) => pickWindow(typeof app === 'string' ? { app } : app, goal, list)?.window_id;

test('apps are recognized in the order the user names them', () => {
  assert.deepEqual(apps('用小算盤計算，將結果填入記事本'), ['calculatorapp', 'notepad']);
  assert.deepEqual(apps('打開小畫家畫一隻貓'), ['mspaint']);
  assert.deepEqual(apps('打開設定'), ['systemsettings']);
  assert.deepEqual(apps('用 VS Code 讀取內容'), ['code']);
  assert.deepEqual(apps('Use the draft in word'), ['winword']);
});

test('words to type and ordinary nouns do not select programs', () => {
  assert.deepEqual(apps('在記事本輸入 word'), ['notepad']);
  assert.deepEqual(apps('Type "Excel" in Notepad'), ['notepad']);
  assert.deepEqual(apps('將「Word 和 Excel」輸入記事本'), ['notepad']);
  assert.deepEqual(apps('In Notepad, enter the edge code'), ['notepad']);
  assert.deepEqual(apps('這個設定要怎麼改'), []);
  assert.deepEqual(apps('This is excellent, read the code'), []);
});

test('every common spelling finds the same window', () => {
  const paint = [open(41, 'mspaint.exe', '未命名 - 小畫家')];
  for (const app of ['Paint  小畫家', '小畫家 (Paint)', 'Microsoft Paint', '小畫家', 'MSPaint.exe']) assert.equal(pick(app, '', paint), 41);
  assert.equal(pick('Paint Word', '', paint), undefined);
  assert.equal(pick('設定', '', [open(5, 'ApplicationFrameHost.exe', '設定'), open(6, 'ApplicationFrameHost.exe', '小算盤')]), 5);
});

test('with several windows the named document wins, otherwise the one in front', () => {
  const books = [open(22, 'EXCEL.EXE', '月報.xlsx - Excel', 3), open(95, 'EXCEL.EXE', '年報.xlsx - Excel', 7), open(96, 'EXCEL.EXE', '草稿.xlsx - Excel', 9, true)];
  assert.equal(pick('Excel', '', books), 95);
  assert.equal(pick({ app: 'Excel', title: '月報' }, '', books), 22);
  assert.equal(pick('Excel', '讀取 月報.xlsx - Excel 的合計', books), 22);
  assert.equal(pick({ app: 'Excel', title: '週報' }, '', books), undefined);
});

test('only an explicit wish opens another window', () => {
  assert.equal(wantsNew('打開一個新的小畫家', 'Paint'), true);
  assert.equal(wantsNew('Open a new Paint window', 'mspaint'), true);
  assert.equal(wantsNew('打開小畫家', 'Paint'), false);
  assert.equal(wantsNew('在小畫家輸入「新的小畫家」', 'Paint'), false);
});
