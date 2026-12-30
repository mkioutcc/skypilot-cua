import type { Message } from './model.js';

export const historyBudgetNames = ['compact', 'standard', 'extended'] as const;
export type HistoryBudgetName = (typeof historyBudgetNames)[number];
export type HistoryBudget = { maxMessages: number; maxBytes: number; keepMessages: number; keepBytes: number };
export const historyBudgets: Record<HistoryBudgetName, HistoryBudget> = {
  compact: { maxMessages: 20, maxBytes: 24 * 1024, keepMessages: 8, keepBytes: 12 * 1024 },
  standard: { maxMessages: 40, maxBytes: 48 * 1024, keepMessages: 16, keepBytes: 24 * 1024 },
  extended: { maxMessages: 80, maxBytes: 96 * 1024, keepMessages: 32, keepBytes: 48 * 1024 },
};

/** Keep the serialized prefix stable across adjacent turns. Compact in chunks, not
 * every time a message arrives. Measure UTF-8, not a provider-specific token guess. */
export function trimHistory(talk: Message[], evicted?: (messages: Message[]) => void, budget: HistoryBudget = historyBudgets.standard) {
  const total = talk.reduce((bytes, message) => bytes + Buffer.byteLength(message.text), 0);
  if (talk.length <= budget.maxMessages && total <= budget.maxBytes) return false;
  let keep = talk.length;
  let remaining = budget.keepBytes;
  while (keep && talk.length - keep < budget.keepMessages) {
    const size = Buffer.byteLength(talk[keep - 1]!.text);
    if (size > remaining) break;
    remaining -= size;
    keep--;
  }
  const removed = talk.splice(0, keep);
  // Even an oversized single message must leave a usable recent tail.
  if (!talk.length) {
    const last = removed.at(-1)!;
    const data = Buffer.from(last.text);
    let start = data.length - remaining;
    while ((data[start]! & 0xc0) === 0x80) start++;
    talk.push({ role: last.role, text: data.toString('utf8', start) });
  }
  evicted?.(removed);
  return true;
}

/** Goal, later corrections, and findings remain independent of the sliding action log. */
export function context(talk: Message[], goal: string, corrections: string[], reports: string[], view: string) {
  const last = talk.at(-1);
  const restored: Message[] = [];
  if (goal && !talk.some(m => m.role === 'user' && m.text.includes(goal))) {
    restored.push({ role: 'user', text: '[Original request: ' + goal + ']' });
  }
  const evidence = reports.filter(report => !talk.some(m => m.role === 'assistant' && m.text.includes(report)));
  if (evidence.length) restored.push({ role: 'assistant', text: evidence.join('\n') });
  const missing = corrections.filter(c => !talk.some(m => m.role === 'user' && m.text.includes(c)));
  // If any correction has fallen out of the log, preserve their chronological order.
  const reminder = missing.length ? corrections.map(c => '[Later instruction, takes precedence: ' + c + ']').join('\n') + '\n' : '';
  const text = (last?.role === 'user' ? last.text + '\n' : '') + reminder + view;
  return [...restored, ...(last?.role === 'user' ? talk.slice(0, -1) : talk), { role: 'user' as const, text }];
}
