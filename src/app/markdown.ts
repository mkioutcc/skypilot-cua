export type Inline =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'strong'; children: Inline[] }
  | { kind: 'em'; children: Inline[] }
  | { kind: 'strike'; children: Inline[] }
  | { kind: 'link'; label: string; href: string };

export type Block =
  | { kind: 'heading'; children: Inline[] }
  | { kind: 'paragraph'; children: Inline[] }
  | { kind: 'list'; ordered: boolean; start: number; items: Inline[][] }
  | { kind: 'quote'; children: Inline[] }
  | { kind: 'code'; text: string }
  | { kind: 'rule' };

const inlinePattern = /`([^`\n]+)`|\*\*(?=\S)(.+?)(?<=\S)\*\*|__(?=\S)(.+?)(?<=\S)__|~~(?=\S)(.+?)(?<=\S)~~|\*(?=\S)([^*\n]+?)(?<=\S)\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g;

export function parseInline(text: string): Inline[] {
  const nodes: Inline[] = [];
  let at = 0;
  for (const match of text.matchAll(inlinePattern)) {
    const start = match.index;
    if (start > at) nodes.push({ kind: 'text', text: text.slice(at, start) });
    if (match[1] !== undefined) nodes.push({ kind: 'code', text: match[1] });
    else if (match[2] !== undefined || match[3] !== undefined) nodes.push({ kind: 'strong', children: parseInline(match[2] ?? match[3]!) });
    else if (match[4] !== undefined) nodes.push({ kind: 'strike', children: parseInline(match[4]) });
    else if (match[5] !== undefined) nodes.push({ kind: 'em', children: parseInline(match[5]) });
    else if (match[6] !== undefined && match[7] !== undefined) nodes.push({ kind: 'link', label: match[6], href: match[7] });
    at = start + match[0].length;
  }
  if (at < text.length) nodes.push({ kind: 'text', text: text.slice(at) });
  return nodes;
}

const bullet = /^\s*(?:[-*+•・])\s+(.*)$/;
const numbered = /^\s*(\d+)[.)]\s+(.*)$/;
const heading = /^\s*#{1,6}\s+(.*)$/;
const quote = /^\s*>\s?(.*)$/;
const rule = /^\s*(?:---+|\*\*\*+|___+)\s*$/;
const fence = /^\s*```/;

const isBlockStart = (line: string) =>
  !line.trim() || fence.test(line) || heading.test(line) || rule.test(line) || bullet.test(line) || numbered.test(line) || quote.test(line);

export function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n');
  const blocks: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) { i++; continue; }
    if (fence.test(line)) {
      const body: string[] = [];
      i++;
      while (i < lines.length && !fence.test(lines[i]!)) body.push(lines[i++]!);
      if (i < lines.length) i++;
      blocks.push({ kind: 'code', text: body.join('\n') });
      continue;
    }
    const head = heading.exec(line);
    if (head) {
      blocks.push({ kind: 'heading', children: parseInline(head[1]!.trim()) });
      i++;
      continue;
    }
    if (rule.test(line)) {
      blocks.push({ kind: 'rule' });
      i++;
      continue;
    }
    if (quote.test(line)) {
      const body: string[] = [];
      while (i < lines.length && quote.test(lines[i]!)) body.push(quote.exec(lines[i++]!)![1]!);
      blocks.push({ kind: 'quote', children: parseInline(body.join('\n')) });
      continue;
    }
    const ul = bullet.exec(line);
    const ol = ul ? null : numbered.exec(line);
    if (ul || ol) {
      const ordered = Boolean(ol);
      const start = ol ? Number(ol[1]) : 1;
      const items: Inline[][] = [];
      const pattern = ordered ? numbered : bullet;
      while (i < lines.length) {
        const match = pattern.exec(lines[i]!);
        if (!match) break;
        items.push(parseInline((ordered ? match[2] : match[1])!));
        i++;
      }
      blocks.push({ kind: 'list', ordered, start, items });
      continue;
    }
    const body: string[] = [line];
    i++;
    while (i < lines.length && !isBlockStart(lines[i]!)) body.push(lines[i++]!);
    blocks.push({ kind: 'paragraph', children: parseInline(body.join('\n')) });
  }
  return blocks;
}

function appendInline(parent: Node, nodes: Inline[], doc: Document) {
  for (const node of nodes) {
    switch (node.kind) {
      case 'text': parent.appendChild(doc.createTextNode(node.text)); break;
      case 'code': {
        const el = doc.createElement('code');
        el.textContent = node.text;
        parent.appendChild(el);
        break;
      }
      case 'strong':
      case 'em':
      case 'strike': {
        const el = doc.createElement(node.kind === 'strike' ? 's' : node.kind);
        appendInline(el, node.children, doc);
        parent.appendChild(el);
        break;
      }
      case 'link': {
        const el = doc.createElement('span');
        el.className = 'md-link';
        el.title = node.href;
        el.textContent = node.label;
        parent.appendChild(el);
        break;
      }
    }
  }
}

export function renderMarkdown(source: string, doc: Document = document): DocumentFragment {
  const fragment = doc.createDocumentFragment();
  for (const block of parseBlocks(source)) {
    switch (block.kind) {
      case 'heading': {
        const el = doc.createElement('p');
        el.className = 'md-h';
        appendInline(el, block.children, doc);
        fragment.appendChild(el);
        break;
      }
      case 'paragraph': {
        const el = doc.createElement('p');
        appendInline(el, block.children, doc);
        fragment.appendChild(el);
        break;
      }
      case 'quote': {
        const el = doc.createElement('blockquote');
        appendInline(el, block.children, doc);
        fragment.appendChild(el);
        break;
      }
      case 'list': {
        const list = block.ordered ? doc.createElement('ol') : doc.createElement('ul');
        if (list instanceof HTMLOListElement && block.start !== 1) list.start = block.start;
        for (const item of block.items) {
          const li = doc.createElement('li');
          appendInline(li, item, doc);
          list.appendChild(li);
        }
        fragment.appendChild(list);
        break;
      }
      case 'code': {
        const pre = doc.createElement('pre');
        const code = doc.createElement('code');
        code.textContent = block.text;
        pre.appendChild(code);
        fragment.appendChild(pre);
        break;
      }
      case 'rule':
        fragment.appendChild(doc.createElement('hr'));
        break;
    }
  }
  return fragment;
}
