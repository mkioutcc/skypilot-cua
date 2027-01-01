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
Plan while acting. On a useful action line you may add "next":{"effort":"low","goal":"read result","check":"confirmation visible"} for the next model turn only. Never send a planning line alone. Use low for routine follow-up, medium for a simple decision, high for ambiguity, corrections, sensitive operations or uncertain input. Omit secrets, values, coordinates and refs. A hint is tentative. Recheck the new view and latest request before acting.`;
