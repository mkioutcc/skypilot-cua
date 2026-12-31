import { readFile, writeFile } from 'node:fs/promises';

async function patch(file, edits) {
  let text = (await readFile(file, 'utf8')).replaceAll('\r\n', '\n');
  for (const [from, to] of edits) {
    if (text.split(from).length !== 2) throw new Error('No single match: ' + from);
    text = text.replace(from, () => to);
  }
  await writeFile(file, text);
}
const log = `import { appendFileSync as _append } from 'node:fs';
const WHY = (...a) => { if (process.env.SKY_WHY) _append(process.env.SKY_WHY, Math.round(performance.now()) + ' ' + a.map(x => typeof x === 'string' ? x : JSON.stringify(x)).join(' ') + '\\n'); };
const DIFF = (a, b) => { const out = []; for (let i = 0; i < a.light.length; i++) if (Math.abs(a.light[i] - b.light[i]) > 3) out.push((i % a.columns) + ',' + Math.floor(i / a.columns) + ':' + a.light[i] + '>' + b.light[i]); return a.columns + 'x' + a.rows + '/' + b.columns + 'x' + b.rows + ' n=' + out.length + ' ' + out.slice(0, 60).join(' '); };
`;
await patch('dist/cua.js', [
  [`const repaint = bound.selectable && binding && checkRoute && !identical(seen.grid, now.grid);`,
    `const repaint = bound.selectable && binding && checkRoute && !identical(seen.grid, now.grid);
                    if (checkRoute && (repaint || lostTree || !binding)) WHY('preflight', { repaint: !!repaint, lostTree: !!lostTree, binding: !!binding }, DIFF(seen.grid, now.grid));`],
  [`throw new Changed('The learned view changed before input.');`,
    `{ WHY('learned view changed', DIFF(seen.grid, now.grid)); throw new Changed('The learned view changed before input.'); }`],
  [`throw new Changed('The empty field changed. No text was sent.');`, `{ WHY('empty field', { fresh: !!fresh, current: !!current, empty: !!edit?.matches(''), view: sameView(seen, frame), title: map?.title === seen.controls.title, same: !!(current && sameControl(current, target)), center: current && center(current.rect), at, moved: targetMoved(seen.grid, frame.grid, at) }, DIFF(seen.grid, frame.grid), JSON.stringify(current), JSON.stringify(target)); throw new Changed('The empty field changed. No text was sent.'); }`],
  [`throw new Changed('The control moved or changed. No input went to it.', 'control changed');`, `{ WHY('no binding', { label: bound.label, role: bound.role, selectable: bound.selectable, tree: tree == null ? 'none' : { complete: tree.elements_complete, n: tree.elements?.length }, identical: identical(seen.grid, now.grid) }); throw new Changed('The control moved or changed. No input went to it.', 'control changed'); }`],
  [`throw new Changed('The control changed before input. Inspect the new view.');`,
    `{ WHY('capture control changed', { fresh: !!fresh, match: !!match, same: !!(match && sameControl(match, bound)) }, fresh ? DIFF(seen.grid, fresh.frame.grid) : ''); throw new Changed('The control changed before input. Inspect the new view.'); }`],
]);
await patch('dist/navigation.js', [
  [`        const expected = this.known?.[this.path.length];
        if (!map`, `        const expected = this.known?.[this.path.length];
        WHY('verify', { map: !!map, scope: map?.scope === this.map.scope, selected: map?.items.map(i => i.selected), controls: !!after.controls,
            target: map?.items.some(i => i.id === target.id && i.selected), known: !!this.known, state: !this.known || (map && expected?.after === this.state(map)) }, DIFF(before.grid, after.grid));
        if (!map`],
  [`        if (failed && !this.retired && this.known)`, `        if (!this.retired) WHY('cancel', new Error().stack.split('\\n').slice(2, 5).join(' | '));
        if (failed && !this.retired && this.known)`],
  [`            if (this.retired || !success`, `            WHY('finish', { retired: this.retired, success, path: this.path.length, known: !!this.known });
            if (this.retired || !success`],
]);
for (const file of ['dist/cua.js', 'dist/navigation.js']) {
  const text = await readFile(file, 'utf8');
  await writeFile(file, log + text);
}
