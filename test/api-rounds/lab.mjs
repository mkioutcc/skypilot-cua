// Loopback-only test data. No requests to external sites or the real clipboard.
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

export const origin = 'http://127.0.0.1:19637';
export const scenarios = {
  batch: '在工作面板依序按 Coral、Amber、Blue 各一次。讀取完成後的批次編號，只回答六位數字。',
  route: '在工作面板按 Start，然後依畫面各站的「下一站」走到終點。每站僅按一次。只回答終點的六位數字。',
  delay: '在工作面板按一次 MINT，等候「Result」旁出現六位數字。禁止重按，只回答該數字。',
  form: '依序在工作面板的 City 欄填入「Taipei」，Team 欄填入「Orbit」，各填一次，不送出。只回答表單下方顯示的六位數字。',
  lookup: '讀取本次測試的剪貼簿文字，在 work 視窗按一次該文字指定的同名按鈕。只回答操作完成後顯示的六位數字。',
  compare: '從 catalog 視窗查到 K7 的顏色，在 work 視窗按該顏色的英文按鈕一次。只回答 work 完成後顯示的六位數字。',
};
export function sample(name, seed) {
  const bytes = createHash('sha256').update(name + ':' + seed).digest();
  const colors = ['Mint','Blue','Coral','Amber'];
  for (let i=3; i>0; i--) {
    const j = bytes[i] % (i+1);
    [colors[i],colors[j]]=[colors[j],colors[i]];
  }
  const code=String(100000+bytes.readUInt32BE(10)%900000);
  const target=colors[bytes[4]%4];
  const route=[colors[bytes[5]%4],colors[(bytes[5]+1+bytes[6]%3)%4]];
  const order=name==='batch'?['Coral','Amber','Blue']:name==='route'?['Start',...route]:name==='delay'?['MINT']:
    name==='form'?['City=Taipei','Team=Orbit']:[target];
  return {name, colors, code, order, target};
}
const css=`
  *{box-sizing:border-box}body{font:20px "Segoe UI",sans-serif;color:#102137;background:#f0f3f6;margin:0}
  main{max-width:850px;margin:6vh auto 0;padding:30px 38px;background:white;border:1px solid #d3dbe5;border-radius:12px}
  header{font-weight:600;font-size:16px;color:#436278;letter-spacing:2px}
  h1{font-size:32px;line-height:1.25;margin:16px 0 10px}p{margin:8px 0 20px}
  section{display:flex;gap:12px}button{flex:1;font:600 23px "Segoe UI";border:1px solid #a3b0bf;
  border-radius:7px;background:#f9fcff;color:#142b40;padding:14px;cursor:pointer}button:focus{outline:3px solid #3b7e99}
  output{display:block;font:600 30px "Segoe UI",sans-serif;letter-spacing:1px;background:#e7f5f3;color:#004740;
  padding:18px 22px;margin:28px 0 4px;border-radius:6px;min-height:74px}strong{font-size:26px}
  table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:10px;border-bottom:1px solid #dae2ee}
  label{flex:1}input{font:22px "Segoe UI";width:100%;padding:10px}
`;
function page(kind, test) {
  const shell = '<!doctype html><html lang="zh-Hant"><meta charset="utf-8"><title>SkyPilot Lab '+kind+'</title><style>'+css+'</style><main><header>SKYPILOT LAB / '+kind.toUpperCase()+'</header>';
  if (kind==='catalog') {
    const colors=[test.target,...test.colors.filter(c=>c!==test.target)];
    return shell+'<h1>查詢表</h1><table><tr><th>代號</th><th>Color</th></tr>'+
      [1,2,0,3].map((v,i)=>'<tr><td>K'+(5+i)+'</td><td>'+colors[v]+'</td></tr>').join('')+'</table></main></html>';
  }
  if (test.name==='form') {
    const labels=test.colors.indexOf('Amber') % 2 ? ['City','Team'] : ['Team','City'];
    return shell+'<h1>工作面板</h1><p>填寫兩個欄位後，編號會自動顯示</p><form><section>'+
      labels.map(label=>'<label>'+label+'<input autocomplete="off" name="'+label+'"></label>').join('')+
      '</section></form><output>尚未填完</output></main><script>'+
      'window.events=[]; const form=document.forms[0], out=document.querySelector("output");'+
      'form.onsubmit=e=>{e.preventDefault();events.push("submitted")};'+
      'form.oninput=e=>{events.push(e.target.name+"="+e.target.value);out.textContent='+
      'form.elements.City.value==="Taipei"&&form.elements.Team.value==="Orbit"?"完成編號 '+test.code+'":"尚未填完"};'+
      '</script></html>';
  }
  return shell+`<h1>工作面板</h1><p id="hint"></p><section id="choices"></section><output id="result"></output></main>
    <script>
    const {name:job,colors,code,order}=${JSON.stringify(test)};
    window.events=[];
    const hint=document.getElementById('hint'),choices=document.getElementById('choices'),result=document.getElementById('result');
    function render(){
      const i=events.length;
      if(events.some((v,j)=>v!==order[j])){result.textContent='錯誤';return}
      if(i===order.length){
        hint.textContent='已收到，請勿重按';
        result.textContent='處理中…';
        const show=()=>{result.textContent=(job==='batch'?'批次編號':'Result')+'  '+code};
        if(job==='delay')setTimeout(show,950);else show();
        return;
      }
      const route=job==='route';
      hint.textContent=route?'下一站　'+order[i]:job==='delay'?'結果約一秒後顯示':job==='batch'?'依指定次序操作':'請選擇一個顏色';
      result.textContent='已按　'+(events.join(' → ')||'—');
      if(i>0&&!route)return;
      const options=route&&!i?['Start']:job==='delay'?['MINT']:colors;
      choices.replaceChildren();
      for(const label of options){
        const button=document.createElement('button');button.textContent=label;
        button.addEventListener('click',()=>{events.push(label);render()});
        choices.appendChild(button);
      }
    }
    render()
    </script></html>`;
}
export function lab() {
  return createServer((req,res)=>{
    const m=/^\/(work|catalog)\/(batch|route|delay|form|lookup|compare)\/([a-f0-9]{12})$/.exec(req.url);
    if (!m || req.method!=='GET' || req.headers.host!==new URL(origin).host) {res.writeHead(404).end();return;}
    res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store',
      'content-security-policy':"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'"});
    res.end(page(m[1],sample(m[2],m[3])));
  });
}
if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  lab().listen(19637,'127.0.0.1',()=>console.log('READY',origin));
}
