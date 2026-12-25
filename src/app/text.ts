const zh = {
  activity: '動作紀錄', pending: '執行中', returned: '已回傳', uncertain: '未確認',
  activityHint: '只保留本次任務最近 50 筆。已回傳不代表任務成功。',
  display: '螢幕 {number}',
  placeholder: '想做什麼？打字或直接說', placeholderBusy: '補充或修正…', send: '送出', stop: '停止', mic: '開始聆聽', mute: '關閉麥克風',
  newChat: '新對話 (Ctrl+N)', settings: '設定', hide: '收起', unfold: '展開對話', remove: '從畫面移除', clear: '清除標記', quit: '結束 SkyPilot', open: '開啟 SkyPilot',
  pin: '釘選，閒置時保持顯示', unpin: '取消釘選，閒置 10 秒後隱藏', front: '前景', back: '背景', auto: '自動',
  toFront: '下一項任務改用整個桌面操作', toBack: '下一項任務自動選擇視窗操作方式',
  keepMouse: '目前在背景操作，需要使用滑鼠鍵盤時會切到前景', usingMouse: '前景操作中，會使用你的滑鼠和鍵盤',
  move: '拖曳移動輸入列，或用左右方向鍵調整位置',
  idle: '想做什麼？', listening: '聆聽中', preparing: '正在準備', looking: '正在讀取畫面', zooming: '正在放大檢視',
  settling: '等待畫面更新', thinking: '等待模型回覆', acting: '正在執行操作', paused: '已暫停', reviewing: '即將執行',
  typing: '前景輸入中', pointing: '前景操作中', waiting: '等你操作完再繼續', taken: '已讓出控制', usingKeyboard: '正在使用鍵盤，你可以移動滑鼠',
  hold: {
    ready: '即將使用滑鼠鍵盤，請先停手', holding: '請等 SkyPilot 交還控制權後再使用滑鼠鍵盤', taken: '你正在使用電腦，SkyPilot 已暫停',
    resting: '等待中，可以先使用電腦', waited: '可以繼續了，會切回剛才操作的視窗',
  },
  startNow: '現在開始', proceed: '繼續',
  stopHint: '連按兩下 Esc 停止', goNow: '立即執行', cancel: '取消', from: '來自 {name}',
  stopped: '已停止。', finished: '完成。', downloading: '首次使用，正在下載語音辨識 {share}%', starting: '正在啟動麥克風',
  denied: 'Windows 不允許使用麥克風。請到「設定 › 隱私權與安全性 › 麥克風」開啟。', missing: '找不到麥克風。仍可打字。',
  download: '語音辨識下載失敗。請檢查網路後再按一次麥克風。', engine: '語音辨識無法啟動。仍可打字。',
  welcome: '我看得到螢幕，也能替你操作。試試看：「深色模式要在哪裡開？」\n隨時按 {shortcut} 叫我。',
  noModel: '還沒有設定模型。請在設定中填入模型與金鑰。', keyNeeded: '這個 API 網址需要自己的 API 金鑰。', shortcutTaken: '快捷鍵 {shortcut} 已被其他程式使用，請在設定中換一組。',
  busy: '還有一項工作正在進行。',
};
export type Text = typeof zh;
const en: Text = {
  activity: 'Activity', pending: 'Running', returned: 'Returned', uncertain: 'Unconfirmed',
  activityHint: 'Last 50 calls for this task only. A returned call does not prove task success.',
  display: 'Display {number}',
  placeholder: 'What should we do? Type or just speak', placeholderBusy: 'Add or correct…', send: 'Send', stop: 'Stop', mic: 'Start listening', mute: 'Mute microphone',
  newChat: 'New conversation (Ctrl+N)', settings: 'Settings', hide: 'Collapse', unfold: 'Show conversation', remove: 'Remove from screen', clear: 'Clear marks', quit: 'Quit SkyPilot', open: 'Open SkyPilot',
  pin: 'Pin to keep visible when idle', unpin: 'Unpin to hide after 10 idle seconds', front: 'Foreground', back: 'Background', auto: 'Auto',
  toFront: 'Use the whole desktop for the next task', toBack: 'Choose window input automatically for the next task',
  keepMouse: 'Working in the background. SkyPilot will switch to the foreground for real input.', usingMouse: 'Foreground task. SkyPilot uses the mouse and keyboard.',
  move: 'Drag or use the left and right arrow keys to move the bar',
  idle: 'Ask SkyPilot…', listening: 'Listening', preparing: 'Getting ready', looking: 'Reading screen', zooming: 'Zooming in',
  settling: 'Waiting for app', thinking: 'Waiting for model', acting: 'Taking action', paused: 'Paused', reviewing: 'About to',
  typing: 'Using keyboard', pointing: 'Using pointer', waiting: 'Waiting for you to finish', taken: 'Control returned to you', usingKeyboard: 'Using the keyboard. You can move the mouse.',
  hold: {
    ready: 'Please let go of the mouse and keyboard.', holding: 'Please leave the mouse and keyboard free until SkyPilot returns control.', taken: 'You are using the computer. SkyPilot is paused.',
    resting: 'Waiting. You can use the computer.', waited: 'Ready to go on in the previous window.',
  },
  startNow: 'Start now', proceed: 'Continue',
  stopHint: 'Press Esc twice to stop', goNow: 'Do it now', cancel: 'Cancel', from: 'from {name}',
  stopped: 'Stopped.', finished: 'Done.', downloading: 'First use: downloading speech recognition {share}%', starting: 'Starting microphone',
  denied: 'Windows blocks the microphone. Turn it on in Settings › Privacy & security › Microphone.', missing: 'No microphone found. You can still type.',
  download: 'Speech recognition could not be downloaded. Check the connection and select the microphone again.', engine: 'Speech recognition could not start. You can still type.',
  welcome: 'I can see your screen and work with it. Try: “Where do I turn on dark mode?”\nPress {shortcut} any time.',
  noModel: 'No model is set up yet. Add one in Settings.', keyNeeded: 'This API address needs its own API key.', shortcutTaken: '{shortcut} is used by another app. Choose a different shortcut in Settings.',
  busy: 'Another task is still running.',
};
export const texts = (locale: string): Text => /^zh/i.test(locale) ? zh : en;
export const fill = (text: string, values: Record<string, string | number>) => text.replace(/\{(\w+)\}/g, (whole, key: string) => String(values[key] ?? whole));

// The engine reports to coding agents in English. People see these in their own language.
const problems: [RegExp, string][] = [
  [/HTTP 40[13]/, '模型服務拒絕了金鑰。請到設定檢查 API 金鑰與模型權限。'],
  [/HTTP 429/, '模型服務目前限流，請稍後再試。'],
  [/HTTP 5\d\d|stopped with an error/, '模型服務暫時發生問題，請稍後再試。'],
  [/Cannot reach the model|interrupted|too long to answer|ended without/, '連不上模型服務。請檢查網路與 API 網址。'],
  [/Choose a vision model|Set \w+ in the host|No model is set up/, zh.noModel],
  [/Cua Driver is missing/, '找不到 Cua Driver。請先到 https://cua.ai/docs 安裝。'],
  [/Background task stopped/i, '這個視窗不支援目前的背景操作，已停止。請先查看進度，需要用滑鼠時再切換為「前景」。'],
  [/driver/i, 'Cua Driver 沒有回應。請重新啟動 SkyPilot 再試。'],
  [/administrator window/, 'Windows 不讓一般程式操作系統管理員視窗。請先把那個視窗最小化，再告訴我一次。'],
  [/locked|administrator prompt/, '螢幕已鎖定，或正顯示系統管理員確認視窗。處理後再告訴我一次。'],
  [/screen setup changed|screen image/, '目前取不到螢幕畫面。請確認螢幕已開啟，再試一次。'],
  [/no visible effect/, '操作後畫面沒有反應。程式可能忙碌中，或以系統管理員身分執行。'],
  [/Turn budget/, '步驟已達上限，工作可能還沒完成。要我繼續嗎？'],
  [/The model could not continue/, '模型的回覆無法執行。換個說法或換一個模型再試。'],
];
export const explain = (text: Text, message: string) => text === zh ? problems.find(([pattern]) => pattern.test(message))?.[1] ?? message : message;
