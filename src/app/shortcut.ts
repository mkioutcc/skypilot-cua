export type KeySpec = number | readonly [number, number];
export type ParsedShortcut = {
  modifiers: readonly ('ctrl' | 'alt' | 'shift' | 'meta')[];
  key: string;
  vks: readonly KeySpec[];
  /** Only a standalone key can be ignored. Modifiers also affect SendInput. */
  nonModifierVk?: number;
};

const codes = { ctrl: 0x11, alt: 0x12, shift: 0x10, meta: [0x5b, 0x5c] } as const;

/** Windows key states corresponding to the accelerators recorded in Settings. */
export function parseAccelerator(accelerator: string): ParsedShortcut | undefined {
  const parts = accelerator.split('+').map(part => part.trim().toLowerCase());
  const last = parts.pop()!;
  const key = last === 'space' ? 'Space' : last.toUpperCase();
  const vk = key === 'Space' ? 0x20 : /^[A-Z0-9]$/.test(key) ? key.charCodeAt(0) :
    /^F(?:[1-9]|1\d|2[0-4])$/.test(key) ? 0x6f + Number(key.slice(1)) : undefined;
  if (!vk) return;
  const modifiers: (keyof typeof codes)[] = [];
  for (const part of parts) {
    const name = part === 'control' || part === 'commandorcontrol' ? 'ctrl' : part === 'super' ? 'meta' : part;
    if (name !== 'ctrl' && name !== 'alt' && name !== 'shift' && name !== 'meta') return;
    if (modifiers.includes(name)) return;
    modifiers.push(name);
  }
  const vks = [...modifiers.map(name => codes[name]), vk];
  return modifiers.length ? { modifiers, key, vks } : { modifiers, key, vks, nonModifierVk: vk };
}
