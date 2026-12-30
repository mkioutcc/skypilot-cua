import test from 'node:test';
import assert from 'node:assert/strict';
import { historyBudgets } from '../dist/history.js';
import { ConversationLedger } from '../dist/ledger.js';

const bytes = turns => turns.reduce((n, m) => n + Buffer.byteLength(m.text), 0);

test('long histories compact deterministically without losing the request, corrections or findings', () => {
  function investigation() {
    const ledger = new ConversationLedger();
    ledger.recordGoal('查詢原因');
    ledger.recordTurn('user', '查詢原因');
    ledger.recordCorrection('只看測試機');
    ledger.recordTurn('user', '只看測試機');
    ledger.recordMilestone('09:12 回傳 503');
    ledger.recordTurn('assistant', '09:12 回傳 503');
    const drag = Array.from({ length: 50 }, (_, i) => [i, i]);
    for (let n = 0; n < 85; n++) {
      ledger.recordTurn('assistant', JSON.stringify({ drag }) + '\n' + JSON.stringify({ key: 'pagedown' }));
      ledger.recordTurn('user', '[Sent: 2 steps, and the view changed. The result is not verified yet.]\n' + n + '：' + '結果🖥'.repeat(110));
      assert.ok(ledger.turns.length <= 40);
      assert.ok(bytes(ledger.turns) <= 48 * 1024);
      assert.ok(Buffer.byteLength(ledger.compactedSummary) <= 4096);
    }
    return ledger;
  }
  const ledger = investigation();
  assert.equal(ledger.rootGoal, '查詢原因');
  assert.equal(ledger.compactedSummary, investigation().compactedSummary);
  assert.match(ledger.compactedSummary, /pagedown/);
  assert.doesNotMatch(ledger.compactedSummary, /\[Sent:|\[0,0\],\[1,1\]|�/);
  assert.doesNotMatch(JSON.stringify(ledger.turns), /查詢原因|只看測試機|503/);
  const messages = ledger.buildMessages('追查', [], [], '新畫面');
  assert.match(messages[0].text, /查詢原因[\s\S]*只看測試機[\s\S]*503/);
  assert.ok(messages.at(-1).text.endsWith('新畫面'));
  ledger.anchoredWindow = { app: 'Notes', title: 'New document' };
  ledger.recordTurn('assistant', 'another action');
  assert.deepEqual(ledger.buildMessages('追查', [], [], 'next')[0], messages[0]);
});

test('only the current observation is transient; adjacent short conversations stay append-only', () => {
  const talk = [];
  const ledger = new ConversationLedger(talk);
  ledger.recordGoal('check');
  ledger.recordTurn('user', 'check');
  ledger.recordTurn('assistant', 'finding');
  ledger.recordMilestone('finding');
  const first = ledger.buildMessages('check', [], [], 'view one');
  const prefix = structuredClone(talk);
  assert.deepEqual(first.slice(0, -1), prefix);
  ledger.recordTurn('assistant', 'another step');
  ledger.recordTurn('user', 'receipt');
  const second = ledger.buildMessages('check', [], [], 'view two');
  assert.deepEqual(second.slice(0, prefix.length), prefix);
  assert.deepEqual(first.slice(0, -1), prefix);
  assert.equal(ledger.compactedSummary, '');
  assert.doesNotMatch(JSON.stringify(second), /view one/);
  assert.equal(second.at(-1).text, 'receipt\nview two');
});

test('message count and byte budgets each trigger chunked compaction, even for one oversized turn', () => {
  const ledger = new ConversationLedger();
  for (let i = 0; i < 41; i++) ledger.recordTurn(i % 2 ? 'assistant' : 'user', 'step ' + i);
  assert.equal(ledger.turns.length, 16);
  assert.equal(ledger.turns[0].text, 'step 25');
  ledger.recordTurn('assistant', '中文🙂'.repeat(6000) + 'end');
  assert.ok(bytes(ledger.turns) <= 24 * 1024);
  assert.match(ledger.turns.at(-1).text, /end$/);
  assert.doesNotMatch(ledger.turns.at(-1).text, /�/);
});

for (const [name, messages, kept, size] of [['compact', 20, 8, 24], ['extended', 80, 32, 96]]) {
  test('the ' + name + ' budget compacts at its own message count and size', () => {
    const fill = (ledger, count) => { for (let i = 0; i < count; i++) ledger.recordTurn(i % 2 ? 'assistant' : 'user', 'step ' + i); };
    const ledger = new ConversationLedger([], historyBudgets[name]);
    fill(ledger, messages);
    assert.equal(ledger.turns.length, messages);
    assert.equal(ledger.compactedSummary, '');
    ledger.recordTurn('user', 'one more');
    assert.equal(ledger.turns.length, kept);
    assert.match(ledger.compactedSummary, /step 0/);
    const large = new ConversationLedger([], historyBudgets[name]);
    large.recordTurn('user', 'a'.repeat(size * 1024));
    assert.equal(bytes(large.turns), size * 1024);
    large.recordTurn('assistant', 'b');
    assert.ok(bytes(large.turns) <= size * 512);
  });
}

test('a new budget applies to a conversation already under way', () => {
  const ledger = new ConversationLedger();
  for (let i = 0; i < 30; i++) ledger.recordTurn(i % 2 ? 'assistant' : 'user', 'step ' + i);
  ledger.setBudget(historyBudgets.compact);
  ledger.recordTurn('user', 'next');
  assert.equal(ledger.turns.length, 8);
  assert.equal(ledger.turns.at(-1).text, 'next');
});

test('recent goals and unique milestones stay bounded, and reset starts an empty conversation with a new key', () => {
  const ledger = new ConversationLedger();
  const id = ledger.id;
  for (let n = 0; n < 30; n++) {
    ledger.recordGoal('goal ' + n);
    ledger.recordMilestone('result ' + n);
    ledger.recordMilestone('result ' + n);
  }
  assert.equal(ledger.goals.length, 12);
  assert.equal(ledger.goals[0], 'goal 0');
  assert.equal(ledger.goals.at(-1), 'goal 29');
  assert.equal(ledger.milestones.length, 24);
  assert.equal(ledger.milestones[0], 'result 6');
  ledger.recordCorrection('different window');
  ledger.anchoredWindow = { app: 'Chat', title: 'Inbox' };
  ledger.recordTurn('user', 'old request');
  ledger.reset();
  assert.notEqual(ledger.id, id);
  assert.equal(ledger.rootGoal, '');
  assert.equal(ledger.anchoredWindow, undefined);
  assert.deepEqual(ledger.buildMessages('', [], [], 'new'), [{ role: 'user', text: 'new' }]);
});
