// Offline Chromium fixture: like a web RDP display it exposes pixels, not an Edit.
// Only keydown with a real physical code reaches the simulated guest. No commands run.
import { app, BrowserWindow, session } from 'electron';
app.setPath('userData', process.argv[3]);
app.commandLine.appendSwitch('disable-gpu-shader-disk-cache');
app.whenReady().then(async () => {
session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']}, (_, done) => done({cancel:true}));
const title = (process.argv[2] === 'canvas' ? 'Workspace ' : 'Isolated RDP console ') + process.pid;
const win = new BrowserWindow({ width: 900, height: 450, useContentSize: true, show: false, autoHideMenuBar: true,
  title, webPreferences: { backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false } });
const html = '<!doctype html><title>' + title + '</title><style>body{margin:0;background:#101720;overflow:hidden}</style><canvas width=900 height=450></canvas>';
await win.loadURL('data:text/html;charset=UTF-8,' + encodeURIComponent(html));
await win.webContents.executeJavaScript(`(() => {
  const ctx=document.querySelector('canvas').getContext('2d');
  const mode=${JSON.stringify(process.argv[2] ?? 'normal')};
  const prompt='ops@demo:~$';
  let output=['Read-only maintenance console', 'Connected to demo', ''], draft=mode==='occupied'?'pending':'', running=false;
  window.receipts=[];
  let panel=false, selected=mode!=='canvas';
  function draw(){
    ctx.fillStyle='#101720';ctx.fillRect(0,0,900,450);
    // A slow connection repaints a large part of the desktop well after the first echo.
    if(panel){ctx.fillStyle='#35506b';ctx.fillRect(600,0,300,450)}ctx.fillStyle='#ffffff';ctx.font='24px Consolas';
    if(!selected){ctx.fillText('Click to connect',330,230);return}
    if (mode==='area') ctx.fillText('Desktop status bar: 12:34',28,425);
    [...output,...running?[]:[prompt+' '+draft]].forEach((line,i)=>ctx.fillText(line,28,55+i*40));
  }
  draw();
  if(mode==='canvas') window.addEventListener('click',e=>{
    if(document.hasFocus() && e.clientX>300 && e.clientX<600 && e.clientY>175 && e.clientY<275){
      selected=true;draw();
    }
  });
  window.addEventListener('keydown', e=>{
    if(running || !e.code || e.code==='Unidentified')return;
    if(e.key==='Enter'){
      window.receipts.push(draft);output.push(prompt+' '+draft);draft='';running=mode!=='late';draw();
      if(mode==='late'){output=output.slice(-4);setTimeout(()=>{panel=!panel;draw()},600);return;}
      setTimeout(()=>{output.push('Connecting to service');draw()},150);
      setTimeout(()=>{output.push('System running for 42 days');running=mode==='busy';draw()},950);
    }else if(e.key.length===1 && !e.ctrlKey && !e.metaKey && !e.altKey){
      draft+=mode==='lost'&&e.key==='t'?'':e.key;
      if (mode==='switched') document.title='Another session';
      setTimeout(draw, 140);
    }
  });
  window.check=()=>({draft,commands:window.receipts,running,selected});
})()`);
win.showInactive();
console.log('ready '+process.pid+' '+win.getNativeWindowHandle().readUInt32LE(0)+' '+win.isVisible());
const done = () => { win.destroy(); app.quit(); };
process.on('message',async s=>{
  if(s==='check')console.log(JSON.stringify(await win.webContents.executeJavaScript('window.check()')));
  if(s==='stop')done();
});
process.on('disconnect',()=>{if(!win.isDestroyed())done()});
setTimeout(done, 90000).unref();
}).catch(err=>{console.error(err);app.exit(1)});
