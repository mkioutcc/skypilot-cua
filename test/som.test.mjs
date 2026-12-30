import test from 'node:test';
import assert from 'node:assert/strict';
import { crc32, deflateSync } from 'node:zlib';
import { annotateFrame, decodePng, encodePng, WindowPixels } from '../dist/som.js';
import { zoomImage } from '../dist/lens.js';
import { isGuidance, isInput, parseStep, StepError } from '../dist/contract.js';
import { pngGrid } from '../dist/view.js';

function screenshot(width, height, channels = 4) {
  const pixels = Buffer.alloc(width * height * channels, 255);
  // Alternating rows with small, antialiased text-like strokes and flat margins.
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * channels;
      const ink = y % 32 >= 10 && y % 32 < 22 && x % 160 < 83 && x % 7 < 4;
      const light = ink ? (x * 37 ^ y * 13 ^ x * y) % 180 : 248 - (y % 64 < 32 ? 8 : 0);
      pixels[i] = light;
      pixels[i+1] = light+3;
      pixels[i+2] = light+7;
    }
  }
  return encodePng({width,height,pixels,channels});
}

test('verification averages clipped cells after filtering and ignores alpha', () => {
  // 9×9 grayscale + alpha, gray = 2x + 16y, alternating transparent columns.
  // The five PNG filters are mixed across rows and IDAT is split three ways.
  const file = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAkAAAAJCAQAAABKmM6bAAAABElEQVR4Xo2MSKlFwwAAAEpJREFUwQmAMBTF0t8iVkQ6gmM4hiNV' +
    'ERERcePnVetFQo4JYApUqmnU0inhEiZzLxMlvifmOD0NCStw4+flhz8hmVkLqzZ2HZy6uAFmAR+goz3sAAAAAUlEQVRb1IH1lAAAAABJRU5ErkJggg==', 'base64');
  const grid = pngGrid(file);
  assert.deepEqual([grid.columns, grid.rows], [2, 2]);
  assert.deepEqual([...grid.light], [63, 72, 135, 144]);
  // A missing row contributes zero to the clipped bottom cells.
  file.writeUInt32BE(10, 20);
  assert.deepEqual([...pngGrid(file).light], [63, 72, 67, 72]);
  // RGBA8 all-Paeth reconstruction covering flat runs, vertical stripes, gradients and alpha.
  const w = 13, h = 9, ch = 4, stride = w * ch;
  const expected = Buffer.alloc(w * h * ch);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * ch;
    const flat = y < 3, stripe = y >= 3 && y < 6;
    expected[i] = flat ? 200 : stripe ? (x * 41) & 255 : (x * 29 + y * 53) & 255;
    expected[i + 1] = flat ? 200 : stripe ? (x * 17) & 255 : (x * 71 ^ y * 19) & 255;
    expected[i + 2] = flat ? 200 : stripe ? 90 : (255 - x * 13 + y * 11) & 255;
    expected[i + 3] = y === 7 ? (x * 23) & 255 : 255;
  }
  const filtered = Buffer.alloc((stride + 1) * h);
  const predictor = (l, u, c) => {
    const p = l + u - c, a = Math.abs(p - l), b = Math.abs(p - u), d = Math.abs(p - c);
    return a <= b && a <= d ? l : b <= d ? u : c;
  };
  for (let y = 0; y < h; y++) {
    const row = y * (stride + 1);
    filtered[row] = 4;
    for (let x = 0; x < stride; x++) {
      const at = y * stride + x;
      const l = x >= ch ? expected[at - ch] : 0;
      const u = y ? expected[at - stride] : 0;
      const c = y && x >= ch ? expected[at - stride - ch] : 0;
      filtered[row + 1 + x] = (expected[at] - predictor(l, u, c)) & 255;
    }
  }
  const chunk = (type, body) => {
    const out = Buffer.alloc(body.length + 12);
    out.writeUInt32BE(body.length);
    out.write(type, 4);
    body.copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const paethPng = Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(filtered)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
  const decoded = decodePng(paethPng.toString('base64'));
  assert.deepEqual(decoded?.pixels, expected);
});

test('verification accepts irregular rows that cannot safely be annotated', () => {
  // A red RGB pixel with an unknown filter, an extra byte, or a missing blue byte.
  for (const data of [
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nPv/n4EBAAb9Af+l5/yeAAAAAElFTkSuQmCC',
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==',
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAAC0lEQVR4nGP4zwAAAgEBADK6K5IAAAAASUVORK5CYII=',
  ]) {
    assert.deepEqual([...pngGrid(Buffer.from(data, 'base64')).light], [76]);
    assert.equal(decodePng(data), undefined);
  }
});

const data = screenshot(1024,768);
const grid = pngGrid(Buffer.from(data, 'base64'));
const frame = {width:1024,height:768,mimeType:'image/png',data,grid};

test('window marks stay on the correct image and never accumulate across observations', () => {
  const source = new WindowPixels();
  const controls = {items:[{ref:'v1.1',rect:{x:20,y:12,width:28,height:18}}]};
  for (const channels of [3,4]) {
    const original = screenshot(80,48,channels);
    const {grid} = source.read(original);
    const seen = {width:80,height:48,mimeType:'image/png',data:original,grid,controls};
    assert.deepEqual(annotateFrame(seen,{source}),annotateFrame(seen));
    const moved = {...seen,controls:{items:[{ref:'v2.1',rect:{x:42,y:30,width:16,height:15}}]}};
    assert.deepEqual(annotateFrame(moved,{source}),annotateFrame(moved));
    assert.deepEqual(grid,pngGrid(Buffer.from(original,'base64')));

    const changed = decodePng(original);
    changed.pixels.fill(0);
    const next = {...seen,grid:source.read(original).grid,data:encodePng(changed)};
    assert.deepEqual(annotateFrame(next,{source}),annotateFrame(next));

    // The verification grid tolerates a missing scanline. Never send a
    // fabricated bottom row to the model just because the grid was usable.
    const short = Buffer.from(original,'base64');
    short.writeUInt32BE(49,20);
    const data = short.toString('base64');
    const partial = source.read(data);
    assert.deepEqual(partial.grid,pngGrid(short));
    assert.equal(annotateFrame({...seen,data,height:49,grid:partial.grid},{source}),undefined);
  }
});

test('60 toolbar and window marks stay legible, bounded and independent of verification pixels', t => {
  const items = Array.from({length:60}, (_,i) => ({ ref:`v17.${i+1}`, rect: i < 30 ?
    {x:i*20,y:0,width:20,height:24} : {x:(i%6)*176,y:128+Math.floor((i-30)/6)*148,width:144,height:48} }));
  const seen = {...frame,controls:{items}};
  const original = structuredClone(seen);
  for (let i=0;i<4;i++) annotateFrame(seen);
  const times = [];
  let output;
  for (let i=0;i<11;i++) {
    const start = performance.now();
    output = annotateFrame(seen);
    times.push(performance.now()-start);
  }
  const median = times.sort((a,b)=>a-b)[5];
  const ratio = output.data.length/data.length;
  t.diagnostic(`warm median ${median.toFixed(2)} ms; PNG ${Buffer.byteLength(data,'base64')} → ${Buffer.byteLength(output.data,'base64')} bytes (${((ratio-1)*100).toFixed(1)}%)`);
  assert.deepEqual(seen,original);
  assert.equal(output.badges.length,60);
  const marked = pngGrid(Buffer.from(output.data,'base64'));
  assert.deepEqual(marked.size, grid.size);
  assert.notDeepEqual(marked.light, grid.light);
  for (const [i,a] of output.badges.entries()) {
    assert.equal(a.index,i+1);
    assert.equal(a.ref,items[i].ref);
    assert.ok(a.x>=0 && a.y>=0 && a.x+a.width<=1024 && a.y+a.height<=768);
    for (const b of output.badges.slice(0,i)) {
      assert.ok(a.x>=b.x+b.width || b.x>=a.x+a.width || a.y>=b.y+b.height || b.y>=a.y+a.height, `overlap: ${a.index}/${b.index}`);
    }
    for (const {rect:r} of items) {
      const x = r.x+r.width/2, y = r.y+r.height/2;
      assert.ok(x<a.x || x>=a.x+a.width || y<a.y || y>=a.y+a.height, `centre hidden by ${a.index}`);
    }
  }
  assert.ok(median<25, `warm median: ${median} ms`);
  assert.ok(ratio<1.25, `PNG size ratio: ${ratio}`);
});

test('dense tool palettes keep the original ref numbers and leave even unmarked targets visible', () => {
  const items = Array.from({length:72}, (_,i) => ({ref:`v8.${i+1}`,
    rect:{x:80+i%18*12, y:24+Math.floor(i/18)*12, width:11, height:11}}));
  const {badges} = annotateFrame({...frame,controls:{items}});
  assert.ok(badges.length);
  for (const [i,b] of badges.entries()) {
    assert.equal(b.ref,items[b.index-1].ref);
    for (const a of badges.slice(0,i)) {
      assert.ok(a.x+a.width<=b.x || b.x+b.width<=a.x || a.y+a.height<=b.y || b.y+b.height<=a.y);
    }
    for (const {rect} of items) {
      const x=rect.x+5, y=rect.y+5;
      assert.ok(x<b.x || x>=b.x+b.width || y<b.y || y>=b.y+b.height);
    }
  }
});

test('zoom is read-only, requires visible ordered corners, and allows the bottom and right edges', () => {
  const step = parseStep({zoom:[1000,744,1024,768]},frame);
  assert.deepEqual(step,{kind:'zoom',area:[1000,744,1024,768]});
  assert.equal(isInput(step) || isGuidance(step),false);
  for (const zoom of [[-1,0,24,24],[0,0,23,24],[0,0,24,23],[30,0,20,24],[0,40,24,30],[0,0,1025,24],[0,0,24,769]]) {
    assert.throws(()=>parseStep({zoom},frame),StepError);
  }
});

test('zoom crops the requested pixels and maps every point action back across native and enlarged regions',async()=>{
  const signal = new AbortController().signal;
  for (const [scale,area] of [[1,[0,0,24,24]],[1,[880,601,1024,768]],[1.5,[77,123,548,447]],[2,[50,50,914,664]]]) {
    const [left,top,right,bottom] = area;
    const native = scale===1 ? data : screenshot(frame.width*scale,frame.height*scale,3);
    const seen = {...frame,controls:{width:1024*scale,height:768*scale,items:[]}};
    let reads=0;
    const lens = await zoomImage(seen,area,{native:async(f,s)=>{
      assert.equal(f,seen); assert.equal(s,signal); reads++; return native;
    }},signal);
    assert.equal(reads,scale===1?0:1);
    assert.ok(Math.max(lens.width,lens.height)>=768);
    const image = decodePng(lens.image.data), source = decodePng(native);
    assert.equal(image.width,lens.width);
    assert.equal(image.height,lens.height);
    for(const [x,y] of [[0,0],[lens.width-1,lens.height-1],[Math.floor(lens.width*0.37),Math.floor(lens.height*0.73)]]) {
      const u=left+(x+0.5)*(right-left)/lens.width, v=top+(y+0.5)*(bottom-top)/lens.height;
      const pixel = (img,x,y) => img.pixels.subarray((y*img.width+x)*img.channels,(y*img.width+x+1)*img.channels);
      assert.deepEqual(pixel(image,x,y),pixel(source,Math.floor(u*scale),Math.floor(v*scale)));
      for(const verb of ['click','double_click','right_click','hover','scroll','point','at']) {
        const [a,b]=lens.restore({[verb]:[x,y],...(verb==='at'?{type:'text'}:{})})[verb];
        assert.ok(Math.abs(a-u)<=1 && Math.abs(b-v)<=1 && a<right && b<bottom);
        assert.deepEqual(lens.restore({click:lens.preview([a,b])}).click,[a,b]);
      }
    }
    const from=[1,2], to=[lens.width-3,lens.height-4], place=point=>lens.restore({click:point}).click;
    assert.deepEqual(lens.restore({circle:[...from,...to],label:'x'}),{circle:[...place(from),...place(to)],label:'x'});
    assert.deepEqual(lens.restore({sketch:[from,to]}),{sketch:[place(from),place(to)]});
    assert.throws(()=>lens.restore({click:[lens.width,0]}),StepError);
    assert.deepEqual(lens.restore({click:{ref:'v1.4'}}),{click:{ref:'v1.4'}});
  }
});
