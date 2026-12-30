import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBlocks, parseInline } from '../dist/app/markdown.js';

test('markdown parses headings, lists, quotes, rules, fenced code, and paragraphs safely', () => {
  const sample = [
    '### 重點整理',
    '',
    '第一段包含 **粗體**、*斜體*、~~刪除~~ 與 `skypilot app`。',
    '同一段的第二行與 [連結](https://example.com) 和 <script>alert(1)</script>。',
    '',
    '- 項目一：**重點**',
    '- 項目二：`config.json`',
    '',
    '2. 第二步',
    '3. 第三步',
    '',
    '> 引用說明',
    '',
    '---',
    '',
    '```ts',
    'const x = 1 < 2;',
    '```',
  ].join('\n');

  const blocks = parseBlocks(sample);
  assert.deepEqual(blocks.map(b => b.kind), ['heading', 'paragraph', 'list', 'list', 'quote', 'rule', 'code']);
  assert.deepEqual(blocks[0], { kind: 'heading', children: [{ kind: 'text', text: '重點整理' }] });
  assert.equal(blocks[2].ordered, false);
  assert.equal(blocks[2].items.length, 2);
  assert.equal(blocks[3].ordered, true);
  assert.equal(blocks[3].start, 2);
  assert.deepEqual(blocks[6], { kind: 'code', text: 'const x = 1 < 2;' });
});

test('inline parser preserves literal math, HTML text, unclosed markers, and blocks non-http links', () => {
  assert.deepEqual(parseInline('2 * 3 * 4 = 24'), [{ kind: 'text', text: '2 * 3 * 4 = 24' }]);
  assert.deepEqual(parseInline('`**literal**`'), [{ kind: 'code', text: '**literal**' }]);
  assert.deepEqual(parseInline('[bad](javascript:alert(1))'), [{ kind: 'text', text: '[bad](javascript:alert(1))' }]);
  assert.deepEqual(parseInline('<img onerror=x>'), [{ kind: 'text', text: '<img onerror=x>' }]);
  assert.deepEqual(parseInline('unclosed **bold and `code'), [{ kind: 'text', text: 'unclosed **bold and `code' }]);
});
