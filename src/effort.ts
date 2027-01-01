export const efforts = ['', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'adaptive'] as const;

// "adaptive" is a SkyPilot setting. Never send it as a provider-specific level.
export function wireEffort(effort?: string) {
  return effort === 'adaptive' ? 'high' : effort;
}
