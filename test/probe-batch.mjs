import { readFileSync, writeFileSync } from 'node:fs';

const file = 'test/adaptive.test.mjs';
let text = readFileSync(file, 'utf8').replaceAll('\r\n', '\n');
for (const [from, to] of [
  ['assert.ok(requests.length <= 2);', `assert.ok(requests.length <= 2, requests.map(r => JSON.stringify(r.input.slice(1)).replace(/data:image[^"]+/g, '')).join('\\n=====\\n'));`],
  [`  const host = join(home,'Batch.cs')`, `  await writeFile(join(home,'settings.json'), JSON.stringify({log:true}));
  t.after(() => { for (const f of readdirSync(join(home,'logs'))) console.log('LOG ' + readFileSync(join(home,'logs',f),'utf8')); });
  const host = join(home,'Batch.cs')`],
]) {
  if (text.split(from).length !== 2) throw new Error('No single match: ' + from);
  text = text.replace(from, () => to);
}
text = text.replace(`t.after(() => rm(home,{recursive:true,force:true}));`, '');
writeFileSync(file, `import { readdirSync, readFileSync } from 'node:fs';\n` + text);
