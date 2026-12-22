import type { Message } from './model.js';

/** Keep the serialized prefix stable across adjacent turns. Compact in chunks, not
 * every time a message arrives. Measure UTF-8, not a provider-specific token guess. */
export function trimHistory(talk: Message[]) {
  let bytes = 0;
  for (let i = talk.length - 1; i >= 0; i--) {
    const message = talk[i]!;
    bytes += Buffer.byteLength(message.text);
    if (bytes > 48 * 1024 || talk.length - i > 60) {
      let keep = talk.length;
      let used = 0;
      while (keep && talk.length - keep < 42) {
        used += Buffer.byteLength(talk[keep - 1]!.text);
        if (used > 32 * 1024 && keep < talk.length) break;
        keep--;
      }
      if (keep) talk.splice(0, keep);
      return keep > 0;
    }
  }
  return false;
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
