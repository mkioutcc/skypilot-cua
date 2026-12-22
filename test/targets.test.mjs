import test from 'node:test';
import assert from 'node:assert/strict';
import { matchWindows } from '../dist/targets.js';

const open = (pid, id, name, title) => ({ pid, window_id: id, app_name: name, title, is_on_screen: true, minimized: false });
const windows = [
  open(19, 22, 'EXCEL.EXE', '月報.xlsx - Excel'),
  open(23, 13, 'Notepad.exe', '未命名 - 記事本'),
  open(36, 9, 'CalculatorApp.exe', '小算盤'),
];

test('a named task infers Windows app aliases in user order, not desktop order', () => {
  assert.deepEqual(matchWindows('用小算盤計算，將結果填入記事本', undefined, windows), [
    { alias: 'calculatorapp', pid: 36, window: 9 }, { alias: 'notepad', pid: 23, window: 13 },
  ]);
  assert.deepEqual(matchWindows('Read the sheet', [{ app: 'excel.exe' }], windows), [{ alias: 'excel', pid: 19, window: 22 }]);
  assert.throws(() => matchWindows('This is excellent', undefined, windows), /No matching/);
});

test('words to type and ordinary nouns do not select additional programs', () => {
  const apps = [...windows, open(35, 45, 'Code.exe', 'Edit'), open(64, 29, 'WINWORD.EXE', 'Memo'), open(65, 30, 'msedge.exe', 'News')];
  const note = [{ alias: 'notepad', pid: 23, window: 13 }];
  assert.deepEqual(matchWindows('在記事本輸入 word', undefined, apps), note);
  assert.deepEqual(matchWindows('在記事本輸入 Word', undefined, apps), note);
  assert.deepEqual(matchWindows('Type "Excel" in Notepad', undefined, apps), note);
  assert.equal(matchWindows('Use the draft in word', undefined, apps)[0].window, 29);
  assert.deepEqual(matchWindows('將「Word 和 Excel」輸入記事本', undefined, apps), note);
  assert.deepEqual(matchWindows('In Notepad, enter the edge code', undefined, apps), note);
  assert.throws(() => matchWindows('Read the code', undefined, apps), /No matching/);
  assert.equal(matchWindows('用 VS Code 讀取內容', undefined, apps)[0].window, 45);
  assert.equal(matchWindows('讀取 Word 的標題', undefined, apps)[0].window, 29);
  assert.equal(matchWindows('讀取內容', [{ app: 'word' }], apps)[0].window, 29);
});

test('document titles distinguish windows of one process, without silently choosing another', () => {
  const documents = [...windows, open(19, 95, 'EXCEL.EXE', '年報.xlsx - Excel')];
  assert.throws(() => matchWindows('read Excel', undefined, documents), /Multiple/);
  assert.deepEqual(matchWindows('compare', [{ app: 'Excel', title: '年報' }, { app: 'Excel', title: '月報' }], documents), [
    { alias: 'excel', pid: 19, window: 95 }, { alias: 'excel_2', pid: 19, window: 22 },
  ]);
  assert.throws(() => matchWindows('read', [{ app: 'Excel', title: '週報' }], documents), /No visible/);
});
