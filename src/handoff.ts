import { z } from 'zod';

// Advisory context for one call. Only the normal action parser may authorize input.
const phrase = z.string().trim().min(1).max(96).regex(/^[^\p{Cc}\p{Cf}{}\[\]]+$/u)
  .refine(text => !/\bv\d+\.\d+\b|\d+\s*[,，]\s*\d+/i.test(text));
const handoff = z.strictObject({ effort: z.enum(['low', 'medium', 'high']), goal: phrase, check: phrase });
export type Handoff = z.infer<typeof handoff>;

export function takeHandoff(raw: object & { next: unknown }) {
  const { next, ...action } = raw;
  return { action, hint: handoff.safeParse(next).data };
}

export const handoffGuide = `
Adaptive mode. When the batch needs another observation, include one short "next" on its first useful action, e.g. {"click":{"ref":"v1.2"},"next":{"effort":"low","goal":"verify result","check":"new confirmation"}}. Keep the rest of the batch together. Never emit a separate plan. Omit next on done, ask, review or readNumber.
Choose low for a routine readback or simple continuation, medium for a new choice, high for planning, ambiguity, corrections, sensitive operations or uncertain delivery. Use only short descriptions, without secrets, copied values, coordinates or refs. The hint applies once. Check the latest user request and evidence before acting.`;
