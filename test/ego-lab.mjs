import http from 'node:http';
const server=http.createServer((req,res)=>{
 if(req.url==='/favicon.ico')return res.writeHead(204).end();
 res.writeHead(200,{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'});
 res.end(`<!doctype html><html lang="zh-Hant"><title>SkyPilot CUA Lab 9217</title><style>body{font:24px system-ui;margin:44px;line-height:2}input{font:inherit}input[type=checkbox]{width:28px;height:28px}label{display:block;}button{font:inherit}#status{background:#ebeffe}</style>
 <h1>SkyPilot CUA Lab 9217</h1>
 <label><input type=checkbox id="preview">顯示預覽</label><label>城市 <input id="city" autocomplete=off></label>
 <output id="status">尚未變更</output><p><button id="swap">調整位置</button></p>
 <div style="height:140vh">頁面內容</div><h2>已到頁尾</h2>
 <script>
 const by=id=>document.getElementById(id);
 let n=0;window.logs=[];
 for(let key of ['preview','city'])by(key).oninput=e=>{window.logs.push(key+':'+(key==='city'?e.target.value:e.target.checked));by('status').textContent=window.logs.join(' ')};
 by('swap').onclick=()=>{const first=document.querySelector('label');first.parentNode.insertBefore(first.nextElementSibling,first)};
 </script></html>`)
});server.listen(19217,'127.0.0.1',()=>console.log('READY'))
