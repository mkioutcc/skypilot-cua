import test from 'node:test';
import assert from 'node:assert/strict';
import { Driver, filterPassiveOwnedWindows, LiveWindow } from '../dist/cua.js';
import { Apps, displayLaunch, namedApps, pickWindow, soleTarget, startTarget, wantsNew } from '../dist/targets.js';

const open = (id, name, title, z = id, minimized = false) => ({ pid: id * 10, window_id: id, app_name: name, title, is_on_screen: true, minimized, z_index: z });
const windows = [
  open(22, 'EXCEL.EXE', '月報.xlsx - Excel'), open(13, 'Notepad.exe', '未命名 - 記事本'), open(9, 'CalculatorApp.exe', '小算盤'),
  open(45, 'Code.exe', 'Edit'), open(29, 'WINWORD.EXE', 'Memo'), open(30, 'msedge.exe', 'News'),
];
const apps = goal => namedApps(goal, windows).map(a => a.app);
const pick = (app, goal = '', list = windows) => pickWindow(typeof app === 'string' ? { app } : app, goal, list)?.window_id;

test('a request starts in the exact original window, not a browser brand, a local shell, a different remote tab or another named app', async () => {
  const goal = '打開目前遠端連線rdp的終端 查詢對外IP是多少';
  const original = open(21,'OtherBrowser.exe','lab(user)');
  const shell = open(4,'cmd.exe','Command Prompt');
  const chrome = open(7,'chrome.exe','RDP — server02');
  const rows = [shell,chrome,original,open(8,'OtherBrowser.exe','Other',99)];
  assert.equal(startTarget(goal,rows,original),original);
  for(const title of ['RDP','IP']) {
    const conflict = [original,{...chrome,title}];
    assert.equal(startTarget(goal,conflict,original),original);
    assert.equal(startTarget(`查看目前「${title}」視窗`,conflict,original),undefined);
  }
  for(const text of ['這個頁面在說什麼？','Read this window','再往下捲一點','請輸入「目前」']) assert.equal(startTarget(text,rows,original),original);
  assert.equal(startTarget(goal,rows,shell),undefined);
  assert.equal(startTarget(goal,rows,{...original,pid:999}),undefined);
  assert.equal(startTarget(goal,[{...original,minimized:true}],original),undefined);
  for(const text of ['查看 Chrome 目前的分頁', '查詢目前 RDP server02 的終端','打開小畫家']) {
    assert.equal(startTarget(text,rows,original),undefined);
  }
  const desktop = open(2,'explorer.exe','Program Manager');
  assert.equal(startTarget('再往下捲一點',[desktop],desktop),undefined);
  const apps = new Apps({windows:async()=>rows,call:()=>assert.fail('No launch')});
  apps.bindInitial(original,goal);
  assert.equal(await apps.show('OtherBrowser',{goal,fresh:false,launch:true},never),original);
  await assert.rejects(apps.prepare({app:'Terminal'},goal,true,never),/remote session/);
});

test('the first view follows a unique named app, never a guess between documents or a minimized app', () => {
  assert.equal(soleTarget('查看 Excel',windows)?.window_id,22);
  assert.equal(soleTarget('查看 Excel',[...windows,open(99,'EXCEL.EXE','Other')]),undefined);
  assert.equal(soleTarget('查看 Excel',[open(99,'EXCEL.EXE','Other',1,true)]),undefined);
  assert.equal(soleTarget('開新的 Excel',windows),undefined);
  assert.equal(soleTarget('查看 Word 和 Excel',windows),undefined);
});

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

test('browser requests do not select prohibited tools or require a connected host', async () => {
  const local = '請自己在瀏覽器新分頁開啟網頁版貪吃蛇（可用 https://www.google.com/fbx?fbx=snake_arcade ），看著畫面玩。不用程式碼、開發者工具或終端機。';
  const explicit = '在本機使用 Microsoft Edge，不使用任何遠端主機或遠端工作階段。不用程式碼、開發者工具或終端機。確認得分。';
  const sessions = [open(5, 'WindowsTerminal.exe', 'PowerShell'), open(8, 'chrome.exe', 'RDP — Production')];
  assert.deepEqual(namedApps(local, sessions), []);
  assert.deepEqual(namedApps(explicit, sessions), [{ app: 'msedge' }]);
  for (const goal of [local, explicit, 'Use Edge without SSH or a remote host. Do not use a terminal.']) {
    const rows = [];
    const apps = new Apps({ windows: async () => [...rows], call: async name => {
      assert.equal(name, 'launch_app');
      rows.push(open(30, 'msedge.exe', 'New tab'));
      return { structuredContent: { pid: 300 } };
    } });
    assert.equal((await apps.prepare({ app: 'Edge' }, goal, true, never)).window_id, 30);
    assert.equal(rows.length, 1);
  }
});

test('an excluded tool does not cancel the requested remote session', async () => {
  const sessions = [open(5, 'WindowsTerminal.exe', 'PowerShell'), open(8, 'chrome.exe', 'RDP — Production')];
  for (const goal of ['不用本機終端，改用瀏覽器中的終端', '用網頁 RDP，不用 SSH', '透過瀏覽器操作終端']) {
    assert.deepEqual(namedApps(goal, sessions), [{ app: 'chrome', title: 'RDP — Production' }]);
    await assert.rejects(new Apps({ windows: async () => [] }).prepare({ app: 'PowerShell' }, goal, true, never), /remote desktop/);
  }
});

test('an RDP production terminal stays inside the connected desktop even when the caller names a shell', async () => {
  const goal = '在 RDP 正式環境開啟終端機排查問題，不要使用本機 PowerShell。';
  const local = open(1, 'WindowsTerminal.exe', 'PowerShell', 50);
  const staging = open(2, 'mstsc.exe', 'api-test - Remote Desktop Connection');
  for (const [app, title] of [['mstsc','api-prod - 遠端桌面連線'], ['msrdc','api-prod'], ['msedge','RDP — api-prod']]) {
    const prod = open(3, app + '.exe', title);
    const rows = [local, prod];
    const apps = new Apps({ windows: async () => rows, call: async () => assert.fail('Must not launch a local app') });
    const terminal = { app:'Terminal' };
    assert.deepEqual(namedApps(goal, rows), [{app, title}]);
    assert.equal(await apps.prepare(terminal, goal, true, never), prod);
    rows.push(staging);
    await assert.rejects(apps.prepare(terminal, goal, true, never), /remote desktop/);
    assert.equal(await apps.prepare(terminal, goal + ' 使用 api-prod。', true, never), prod);
    rows.splice(1);
    await assert.rejects(apps.prepare(terminal, goal, true, never), /remote desktop/);
  }
});

test('web RDP diagnostics never pick the local terminal or guess between two production sessions', () => {
  const sessions = [open(5, 'WindowsTerminal.exe', 'PowerShell'), open(8, 'chrome.exe', 'RDP — Production')];
  const goal = '在網頁 RDP 終端確認正式站狀態';
  assert.deepEqual(namedApps(goal, sessions), [{app:'chrome',title:'RDP — Production'}]);
  sessions.push(open(7, 'chrome.exe', 'Documentation'));
  assert.equal(pick('Chrome',goal,sessions),8);
  sessions.push(open(9, 'chrome.exe', 'RDP — Staging'));
  assert.deepEqual(namedApps(goal, sessions), []);
  assert.throws(()=>pick('Chrome',goal,sessions),/Several terminal/);
  assert.equal(pick({app:'Chrome',title:'Production'},goal,sessions),8);
});

test('terminal host names must match whole tokens in exactly one window', () => {
  const sessions = [
    open(1, 'WindowsTerminal.exe', 'ops@api-01.prod_backup — uploads'),
    open(2, 'WindowsTerminal.exe', 'ops@api-01.prod — logs'),
  ];
  assert.equal(pick('Terminal', '查看 ＡＰＩ-01.prod', sessions), 2);
  assert.equal(pick('Terminal', '查看 api-01.prod logs logs uploads', sessions), 2);
  for (const goal of ['api-01', 'ops', 'logs api-01.prod_backup', 'uploads']) {
    assert.throws(() => pick('Terminal', goal, sessions), /Several terminal/);
  }
});

test('a project question can choose a shell without a special instruction or title', {skip:process.platform!=='win32'},()=>{
  assert.deepEqual(namedApps('幫我看看專案上傳資料夾最近有哪些檔案',[]),[{app:'powershell'}]);
  assert.deepEqual(namedApps('用 PowerShell 找專案程式碼',[]),[{app:'powershell'}]);
  assert.deepEqual(namedApps('查看C:/work 內有哪些檔案',[]),[{app:'powershell'}]);
  const sessions=[open(4,'WindowsTerminal.exe','ops@api-prod:~'),open(6,'WindowsTerminal.exe','ops@dev:~')];
  assert.deepEqual(namedApps('在 SSH 的 api-prod 查程式碼',sessions),[{app:'windowsterminal',title:'ops@api-prod:~'}]);
  assert.deepEqual(namedApps('在正式站查上傳資料夾',[]),[]);
});

test('only an explicit wish opens another window', () => {
  assert.equal(wantsNew('打開一個新的小畫家', 'Paint'), true);
  assert.equal(wantsNew('Open a new Paint window', 'mspaint'), true);
  assert.equal(wantsNew('打開小畫家', 'Paint'), false);
  assert.equal(wantsNew('在小畫家輸入「新的小畫家」', 'Paint'), false);
});

/** A computer where every launch opens one more Paint window. */
function computer(open = 0) {
  const rows = Array.from({ length: open }, (_, i) => ({ ...windows[0], app_name: 'mspaint.exe', title: '未命名 - 小畫家', pid: 500 + i, window_id: 900 + i, z_index: i, minimized: false }));
  const driver = {
    windows: async () => [...rows],
    call: async name => {
      assert.equal(name, 'launch_app');
      const i = rows.length;
      rows.push({ ...windows[0], app_name: 'mspaint.exe', title: '未命名 - 小畫家', pid: 500 + i, window_id: 900 + i, z_index: i, minimized: false });
      return { structuredContent: { pid: 500 + i } };
    },
  };
  return { rows, apps: new Apps(driver) };
}
const never = new AbortController().signal;

test('a requested display reuses one launch across aliases, even after a failed move', async () => {
  const screens = [
    {name:'screen1',primary:true,area:{x:0,y:0,width:1920,height:1080}},
    {name:'screen2',primary:false,area:{x:-1280,y:100,width:1280,height:720}},
  ];
  const goal = '打開小畫家在副螢幕畫貓咪';
  const rows = [];
  let bounds = screens[0].area, moves = 0;
  const shell = { area: () => bounds, identify: id => rows.find(w => w.window_id === id) };
  const destination = displayLaunch(goal, rows, screens, shell);
  assert.equal(destination.screen, 'screen2');
  assert.equal(destination.nativeLaunch({name:'Paint'}), true);
  assert.equal(destination.nativeLaunch({path:'C:\\Windows\\System32\\mspaint.exe'}), true);
  assert.equal(destination.nativeLaunch({aumid:'Microsoft.Paint_8wekyb3d8bbwe!App'}), true);
  assert.equal(destination.nativeLaunch({name:'Notepad'}), false);
  for (const text of ['查看副螢幕的小畫家','在記事本輸入「打開小畫家在副螢幕畫貓咪」','不要打開小畫家，查看副螢幕','在副螢幕打開 Word 和 Excel']) {
    assert.equal(displayLaunch(text,rows,screens,shell),undefined);
  }
  const apps = new Apps({
    windows: async () => rows.slice(),
    call: async (tool,args) => {
      if (tool === 'launch_app') {
        rows.push(open(rows.length+21,'mspaint.exe','Untitled'));
        return {structuredContent:{pid:rows.at(-1).pid}};
      }
      assert.equal(tool,'set_window_frame');
      assert.equal(args.pid,210);
      assert.equal(args.window_id,21);
      if (++moves > 1) bounds = args;
      return {};
    },
  }, destination);
  const options = {goal,launch:true,fresh:true};
  await assert.rejects(apps.show('Paint',options,never),/Could not confirm/);
  for (const name of ['小畫家','mspaint.exe','Paint']) assert.equal((await apps.show(name,options,never)).window_id,21);
  assert.equal(rows.length,1);
  assert.equal(moves,2);
  assert.equal(bounds.x,-1280);
  rows[0] = {...rows[0],pid:99};
  await assert.rejects(apps.show('Paint',options,never),/no longer available/);
  assert.equal(rows.length,1);
});

test('a display selects the matching existing window, not the highest z-order', async () => {
  const goal = 'Open Notepad on the secondary display';
  const screens = [0,1].map(i=>({name:`screen${i+1}`,primary:i===0,area:{x:i*800,y:0,width:800,height:600}}));
  const rows = [open(1,'Notepad.exe','One',10),open(2,'Notepad.exe','Two',1)];
  const destination = displayLaunch(goal,rows,screens,{area:id=>screens[id-1].area,identify:id=>rows[id-1]});
  const apps = new Apps({windows:async()=>rows,call:async()=>assert.fail('No launch or move')},destination);
  assert.equal((await apps.show('Notepad',{goal,launch:true,fresh:true},never)).window_id,2);
});

test('one request for a new window opens one window, even when the model asks for it again', async () => {
  for (const [open, goal] of [[0, '打開一個新的小畫家，畫一隻貓'], [1, '打開一個新的小畫家，畫一隻貓'], [0, '打開小畫家，畫一隻貓']]) {
    const { rows, apps } = computer(open);
    const first = await apps.prepare({ app: 'mspaint' }, goal, true, never);
    const again = await apps.show('Paint', { goal, fresh: true, launch: true }, never);
    assert.equal(again.window_id, first.window_id, goal);
    assert.equal(rows.length, open + 1, goal);
    // Asking once more is a wish for a second window.
    const second = await apps.show('Paint', { goal, fresh: true, launch: true }, never);
    assert.notEqual(second.window_id, first.window_id);
    assert.equal(rows.length, open + 2);
  }
});

test('a window the user already had is never handed out as a new one', async () => {
  const { rows, apps } = computer(1);
  const users = await apps.prepare({ app: 'Paint' }, '在小畫家畫一隻貓', true, never);
  assert.equal(users.window_id, 900);
  const fresh = await apps.show('Paint', { goal: '', fresh: true, launch: true }, never);
  assert.notEqual(fresh.window_id, 900);
  assert.equal(rows.length, 2);
});

test('concurrent requests share a launch and a late host, even across task boundaries', async () => {
  const rows = [];
  let starts = 0;
  const driver = {
    windows: async () => [...rows],
    call: async () => {
      starts++;
      setTimeout(() => rows.push(open(57,'EditorHost.exe','Draft')),35);
      return {structuredContent:{pid:570}};
    },
  };
  const options = { goal:'', launch:true, fresh:false };
  const apps = new Apps(driver);
  const found = await Promise.all([apps.show('Studio',options,never),new Apps(driver).show('studio.exe',options,never),
    apps.show('EditorHost',options,never)]);
  assert.deepEqual(found.map(w=>w.window_id),[57,57,57]);
  rows[0].title = 'New tab';
  assert.equal((await apps.show('Studio',{...options,existing:true},never)).window_id,57);
  rows[0] = {...rows[0],pid:580};
  await assert.rejects(apps.show('Studio',{...options,existing:true},never),/No open window/);
  assert.equal(starts,1);
});

test('a disconnected preview cannot follow a sibling window, a reused handle or a minimized target', async () => {
  const target = open(15,'chrome.exe','New Tab');
  for (const available of [{...target, window_id:16}, {...target, pid:151}, {...target, minimized:true}]) {
    const driver = {windows:async()=>[available]};
    const view = new LiveWindow({pid:target.pid, window:target.window_id, driver});
    await assert.rejects(view.observe(never), available.minimized ? /minimized/ : /No other window/);
    await view.close();
  }
});

test('a lost launch reply is not permission to launch again, and a late window is still usable', async () => {
  const rows = [];
  let starts = 0;
  const driver = {windows:async()=>rows,call:async()=>{ starts++; throw Error('lost reply'); }};
  const options = {goal:'',launch:true,fresh:false};
  await assert.rejects(new Apps(driver).show('TestPad',options,never),/lost reply/);
  const apps = new Apps(driver);
  await assert.rejects(apps.show('TestPad',options,never),/unconfirmed/);
  rows.push(open(85,'TestPad.exe','Test'));
  assert.equal((await apps.show('TestPad',options,never)).window_id,85);
  assert.equal(starts,1);
});

test('a program that is only mentioned is not mistaken for the app to operate', () => {
  assert.deepEqual(namedApps('打開終端幫我檢測cua-driver 版本號', windows).map(a => a.app), ['windowsterminal']);
  assert.deepEqual(namedApps('打開終端機', windows).map(a => a.app), ['windowsterminal']);
});

test('the cursor layer of the driver and SkyPilot itself are never offered as windows', async () => {
  const row = (app_name, title) => ({ pid: 77, window_id: 5, app_name, title, is_on_screen: true, minimized: false, z_index: 1 });
  const driver = new Driver();
  driver.call = async () => ({ structuredContent: { windows: [row('cua-driver.exe', 'Cua cursor'), row('electron.exe', 'SkyPilot'), row('electron.exe', 'My editor'), row('Notepad.exe', 'a.txt')] } });
  assert.deepEqual((await driver.windows(never)).map(w => w.title), ['My editor', 'a.txt']);
});

test('unactivated owned bubbles and tooltips are omitted so open and soleTarget choose the main window', () => {
  const row = (window_id, title, z_index, pid = 58) => ({ pid, window_id, app_name: 'chrome.exe', title, is_on_screen: true, minimized: false, z_index });
  const main = row(55, '2048 - Google Chrome', 12);
  const bubble = row(37, '要翻譯這個網頁嗎？', 13);
  const tooltip = row(38, 'Tooltip', 14);
  const modal = row(39, 'Save As', 15);
  const unownedTool = { ...row(40, 'Floating widget', 16, 99), app_name: 'Widget.exe' };
  const baseWin32 = {
    foreground: () => 1,
    nonActivating: w => w === tooltip.window_id,
    ownedBy: (w, parent, pid) => pid === 58 && parent === main.window_id && [bubble.window_id, tooltip.window_id, modal.window_id].includes(w),
    standaloneWindow: w => w === main.window_id,
    toolWindow: w => w === bubble.window_id || w === unownedTool.window_id,
  };
  const filtered = filterPassiveOwnedWindows([bubble, tooltip, main, unownedTool], baseWin32);
  assert.deepEqual(filtered.map(w => w.window_id), [main.window_id, unownedTool.window_id]);
  assert.equal(soleTarget('打開 chrome 玩 2048', filtered)?.window_id, main.window_id);
  assert.equal(pick('chrome', '打開 chrome 玩 2048', filtered), main.window_id);
  // An activated tool window or a modal dialog that disables its owner stays selectable.
  assert.deepEqual(filterPassiveOwnedWindows([bubble, main], { ...baseWin32, foreground: () => bubble.window_id }).map(w => w.window_id), [bubble.window_id, main.window_id]);
  assert.deepEqual(filterPassiveOwnedWindows([modal, main], { ...baseWin32, standaloneWindow: () => false }).map(w => w.window_id), [modal.window_id, main.window_id]);
});
